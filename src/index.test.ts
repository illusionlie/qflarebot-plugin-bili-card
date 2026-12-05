import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockContext, createMockSession, runCommand } from '@qqbot/sdk/testing'
import { deliverReply, normalizePlugin } from '@qqbot/sdk'
import type { PluginDefinition } from '@qqbot/sdk'
import type { MockSession, MockSessionOptions } from '@qqbot/sdk/testing'
import type { ScopedDB } from '@qqbot/sdk'
import type { BrowserSession, JsonPage } from './browser.js'
import type { Config } from './index.js'
import { missingDb, sqliteDb } from './test-helpers.js'

// 插件入口自己 new 客户端，没给测试留注入口。这里把构造替换成「请求之间不等间隔」的版本，
// 否则每个走网络的用例都要真等 1.5 秒
vi.mock('./bilibili.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./bilibili.js')>()
  class FastClient extends actual.BiliClient {
    constructor(options?: import('./bilibili.js').BiliOptions) {
      super({ paceMs: 0, ...options })
    }
  }
  return { ...actual, BiliClient: FastClient }
})

/** 浏览器模式的替身：launchSession / connectSession 不去真的起浏览器，只记下开过哪些地址、接过哪些会话 */
const fakeBrowser = {
  opened: [] as string[],
  /** 新开了几次浏览器 */
  sessions: 0,
  /** 接上过哪些会话（别的消息开好、登记在 D1 里的） */
  joins: [] as string[],
  /** 还回去几次（只断通道） */
  closes: 0,
  /** 连浏览器一起关掉几次 */
  shuts: 0,
  /** 浏览器页面的状态码，用例可以改成 412 之类 */
  status: 200,
  /** 每个用例自己决定浏览器页面上是什么 */
  respond: (_url: string): unknown => ({ code: -1, message: '用例没安排这个页面' }),
  page(): JsonPage {
    return {
      async open(url) {
        fakeBrowser.opened.push(url)
        return { status: fakeBrowser.status, text: JSON.stringify(fakeBrowser.respond(url)) }
      },
      async setCookies() {},
      async close() {
        fakeBrowser.closes += 1
      },
      async shutdown() {
        fakeBrowser.shuts += 1
      },
    }
  },
}
// 浏览器模块只替掉「真的去开浏览器 / 接浏览器」的那两个函数；会话池用真的，才能测到「同一件事里复用会话」和 D1 协调
vi.mock('./browser.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./browser.js')>()),
  launchSession: async (): Promise<BrowserSession> => {
    fakeBrowser.sessions += 1
    return { sessionId: `sess-${fakeBrowser.sessions}`, page: fakeBrowser.page() }
  },
  connectSession: async (_binding: unknown, sessionId: string): Promise<JsonPage> => {
    fakeBrowser.joins.push(sessionId)
    return fakeBrowser.page()
  },
  readBrowserLimits: async () => ({ activeSessions: 1, usedSeconds: 123 }),
}))

/** 插件的客户端和冷却表都是模块级单例、自带缓存，所以每个用例都重新加载一遍，拿到干净的状态 */
let plugin: PluginDefinition<Config>
beforeEach(async () => {
  vi.resetModules()
  plugin = (await import('./index.js')).default
})

const NAV = 'https://api.bilibili.com/x/web-interface/nav'
const SPI = 'https://api.bilibili.com/x/frontend/finger/spi'
const ZONE = 'https://api.bilibili.com/x/web-interface/zone'
const SIGNED = 'https://api.bilibili.com/x/web-interface/wbi/search/type'
const ALL = 'https://api.bilibili.com/x/web-interface/search/all/v2'
const VIEW = 'https://api.bilibili.com/x/web-interface/view'

const TITLE = '【4K】Never Gonna Give You Up - Rick Astley'
const VIDEO_ROW = {
  type: 'video',
  bvid: 'BV1xx411c7mD',
  aid: 57,
  author: 'UP主',
  pic: '//i1.hdslb.com/bfs/archive/abc.jpg@480w_270h.png',
  title: '【<em class="keyword">4K</em>】Never Gonna Give You Up - Rick Astley',
  duration: '4:06',
  pubdate: 1596034018,
  play: 18482,
}
const OTHER_ROW = { ...VIDEO_ROW, bvid: 'BV1GJ411x7h7', title: '某某日常 第2话' }
/** 搜索结果给的封面地址。接口里是协议相对地址、还带缩略图后缀，发出去的是原图的完整地址 */
const COVER_URL = 'https://i1.hdslb.com/bfs/archive/abc.jpg'
/** view 接口给的封面（不带后缀） */
const COVER_FROM_VIEW = 'https://i0.hdslb.com/bfs/archive/abc.jpg'
const VIDEO_RESULT = {
  code: 0,
  data: {
    bvid: 'BV1xx411c7mD',
    aid: 57,
    title: TITLE,
    pic: '//i0.hdslb.com/bfs/archive/abc.jpg',
    pubdate: 1596034018,
    desc: '简介',
    duration: 246,
    owner: { mid: 1, name: 'UP主' },
    stat: { aid: 57, view: 18482, like: 234567 },
  },
}

type Handler = (url: string, init: RequestInit | undefined) => Response | undefined

/** 装上假网络，返回收到的请求地址列表 */
function network(handler: Handler): string[] {
  const urls: string[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    urls.push(url)
    const response = handler(url, init)
    if (!response) throw new Error(`测试里没有安排这个请求：${url}`)
    return response
  })
  return urls
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
/** 冷启动要的两个接口，大部分用例都用得上 */
const bootstrap = (url: string): Response | undefined => {
  if (url === NAV) {
    return json({
      code: -101,
      data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } },
    })
  }
  if (url === SPI) return json({ code: 0, data: { b_3: 'anon-infoc', b_4: 'anon4-infoc' } })
  return undefined
}
const searchHit = () => json({ code: 0, data: { result: [VIDEO_ROW] } })

const EVENTS = {
  'qq.group.message': 'GROUP_MESSAGE_CREATE',
  'qq.group.at_message': 'GROUP_AT_MESSAGE_CREATE',
  'qq.c2c.message': 'C2C_MESSAGE_CREATE',
} as const

/**
 * 以某种事件触发插件的事件处理器，返回记录了出站行为的 session。
 * withBrowser = 机器人绑了 Browser Rendering；db = 注入一个 D1 替身（不给就是没绑 D1）
 */
async function fire(
  event: keyof typeof EVENTS,
  options: MockSessionOptions = {},
  config: Partial<Config> = {},
  withBrowser = false,
  db?: ScopedDB,
): Promise<MockSession> {
  const rule = normalizePlugin(plugin).events.find((item) => item.event.includes(event))
  if (!rule) throw new Error(`插件没有监听 ${event}`)
  const session = createMockSession({ event, rawType: EVENTS[event], content: '', atMe: false, ...options })
  // 替身里的 waitUntil 是空的，「过一会儿再关浏览器」不会被托付出去；所以浏览器模式下默认用完立刻关，断言才落得到实处
  // （有 D1 时最少也留 5 秒，那种情况下的清扫在这里跑不到）
  const ctx = createMockContext(plugin, {
    config: { ...plugin.defaultConfig, ...(withBrowser ? { browserIdleSeconds: 0 } : {}), ...config } as Config,
    ...(withBrowser ? { browser: {} as never } : {}),
    ...(db ? { db } : {}),
  })
  await deliverReply(session, await rule.handler({ session, ctx }))
  return session
}

/** 手机端卡片被平台渲染成的文本形态 */
const textCard = (title = TITLE, token = 'SECRET_TOKEN_abc') => ({
  id: 'ROBOT1.0_EXAMPLE',
  author: { id: 'U1', member_openid: 'U1', username: '小明', bot: false },
  content: `[卡片消息] 小程序\n摘要: [QQ小程序]${title}\ntitle: ${title}\npreview: https://qq.ugcimg.cn/v1/abc\nsource: 哔哩哔哩`,
  timestamp: '2026-11-28T12:00:00+08:00',
  message_type: 3,
  message_scene: { source: 'default', ext: ['msg_idx=REFIDX_abc==', `auth_token=${token}`] },
  attachments: [],
  ark_data: null,
  msg_elements: [],
  group_openid: 'GROUP_1',
  group_id: 'GROUP_1',
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('事件：卡片', () => {
  it('群全量消息里的卡片 → 按标题搜 → 引用回复标题、UP、时长、播放量和链接，同一条消息里带封面', async () => {
    const urls = network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    const session = await fire('qq.group.message', { targetId: 'g-card', raw: textCard(), refIndex: 'REFIDX_abc==' })
    // 文字和封面合成一条（和框架作者的 wifepicker、jrys 一个写法），不是两条消息；图片只把地址交给 QQ，机器人不下载
    expect(session.replies).toEqual([
      {
        quote: true,
        text: `🎬 ${TITLE}\nUP：UP主｜4:06｜2020-07-29｜1.8万播放\n🔗 https://www.bilibili.com/video/BV1xx411c7mD`,
        image: { url: COVER_URL },
      },
    ])
    // 搜中就直接用搜索结果，不再查 view
    expect(urls.some((url) => url.startsWith(VIEW))).toBe(false)
    expect(urls.some((url) => url.includes('hdslb.com'))).toBe(false)
  })

  it('关掉详情、引用和封面后只回标题和链接', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    const session = await fire('qq.group.message', { targetId: 'g-plain', raw: textCard() }, { detail: false, quote: false, cover: false })
    expect(session.replies).toEqual([{ text: `🎬 ${TITLE}\n🔗 https://www.bilibili.com/video/BV1xx411c7mD` }])
  })

  it('封面发不出去（QQ 没拉到图）：引用留着，改只发文字；日志里带着 QQ 的错误码', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    const rule = normalizePlugin(plugin).events.find((item) => item.event.includes('qq.group.message'))!
    const session = createMockSession({ event: 'qq.group.message', targetId: 'g-cover-fail', content: '', atMe: false, raw: textCard() })
    const original = session.reply.bind(session)
    const failed: unknown[] = []
    session.reply = async (message) => {
      if (typeof message !== 'string' && message.image) {
        failed.push(message)
        return { ok: false, status: 200, error: '上传富媒体失败', code: 850026, raw: null }
      }
      return original(message)
    }
    const logs: unknown[] = []
    const ctx = createMockContext(plugin)
    ctx.logger.info = (message: string, fields?: unknown) => {
      logs.push({ message, fields })
    }
    await deliverReply(session, await rule.handler({ session, ctx }))
    // 试了「带引用带封面」「不引用带封面」两次都不行，第三次只发文字、引用照带
    expect(failed).toEqual([
      { quote: true, text: expect.stringContaining(`🎬 ${TITLE}`), image: { url: COVER_URL } },
      { text: expect.stringContaining(`🎬 ${TITLE}`), image: { url: COVER_URL } },
    ])
    expect(session.replies).toHaveLength(1)
    expect(session.replies[0]).toMatchObject({ quote: true, text: expect.stringContaining('🔗 https://www.bilibili.com/video/BV1xx411c7mD') })
    expect(logs).toHaveLength(2)
    expect(logs[1]).toEqual({
      message: 'bili-card 封面发不出去，改只发文字',
      fields: {
        cover: COVER_URL,
        failures: [
          { status: 200, error: '上传富媒体失败', code: 850026 },
          { status: 200, error: '上传富媒体失败', code: 850026 },
        ],
      },
    })
  })

  it('引用发不出去：先去掉引用、封面留着，第二次就成了', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    const rule = normalizePlugin(plugin).events.find((item) => item.event.includes('qq.group.message'))!
    const session = createMockSession({ event: 'qq.group.message', targetId: 'g-quote-fail', content: '', atMe: false, raw: textCard(), refIndex: 'REFIDX_x==' })
    const calls: unknown[] = []
    session.reply = async (message) => {
      calls.push(message)
      // 带引用的发不出去（卡片消息不一定能被引用）；不带引用的照常
      return typeof message === 'string' || !message.quote ? { ok: true, status: 200, raw: {} } : { ok: false, status: 400, error: '不支持引用卡片', raw: null }
    }
    const ctx = createMockContext(plugin)
    await deliverReply(session, await rule.handler({ session, ctx }))
    // 封面不能跟着引用一起被丢掉：去引用排在去封面前面
    expect(calls).toEqual([
      { quote: true, text: expect.stringContaining('https://www.bilibili.com/video/BV1xx411c7mD'), image: { url: COVER_URL } },
      { text: expect.stringContaining('https://www.bilibili.com/video/BV1xx411c7mD'), image: { url: COVER_URL } },
    ])
  })

  it('引用和封面都发不出去：一步步退到只要文字，别让人什么都收不到', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    const rule = normalizePlugin(plugin).events.find((item) => item.event.includes('qq.group.message'))!
    const session = createMockSession({ event: 'qq.group.message', targetId: 'g-both-fail', content: '', atMe: false, raw: textCard(), refIndex: 'REFIDX_x==' })
    const calls: unknown[] = []
    session.reply = async (message) => {
      calls.push(message)
      // 既不引用、也不带封面的才发得出去
      const bare = typeof message === 'string' || (!message.quote && !message.image)
      return bare ? { ok: true, status: 200, raw: {} } : { ok: false, status: 400, error: '发不出去', raw: null }
    }
    const ctx = createMockContext(plugin)
    await deliverReply(session, await rule.handler({ session, ctx }))
    expect(calls).toHaveLength(4)
    expect(calls[3]).toEqual({ text: expect.stringContaining('🔗 https://www.bilibili.com/video/BV1xx411c7mD') })
  })

  it('什么形状都发不出去：记一条 warn，不抛错', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    const rule = normalizePlugin(plugin).events.find((item) => item.event.includes('qq.group.message'))!
    const session = createMockSession({ event: 'qq.group.message', targetId: 'g-all-fail', content: '', atMe: false, raw: textCard() })
    let calls = 0
    session.reply = async () => {
      calls += 1
      return { ok: false, status: 500, error: '服务器开小差', raw: null }
    }
    const warnings: unknown[] = []
    const ctx = createMockContext(plugin)
    ctx.logger.warn = (message: string, fields?: unknown) => {
      warnings.push({ message, fields })
    }
    await deliverReply(session, await rule.handler({ session, ctx }))
    expect(calls).toBe(4)
    expect(warnings).toEqual([{ message: 'bili-card 回复发不出去', fields: { status: 500, error: '服务器开小差', code: undefined, attempts: 4 } }])
  })

  it('接口没给封面、或者给了个认不出来的地址：只回文字', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? json({ code: 0, data: { result: [{ ...VIDEO_ROW, pic: 'javascript:alert(1)' }] } }) : undefined))
    const weird = await fire('qq.group.message', { targetId: 'g-cover-weird', raw: textCard() })
    expect(weird.replies).toEqual([{ quote: true, text: expect.stringContaining(`🎬 ${TITLE}`) }])

    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? json({ code: 0, data: { result: [{ ...VIDEO_ROW, pic: '' }] } }) : undefined))
    const none = await fire('qq.group.message', { targetId: 'g-cover-none', raw: textCard() })
    expect(none.replies).toEqual([{ quote: true, text: expect.stringContaining(`🎬 ${TITLE}`) }])
  })

  it('卡片里埋了 b23 短链：跟 302 拿 BV 号再查 view，不走搜索', async () => {
    const urls = network((url) => {
      const boot = bootstrap(url)
      if (boot) return boot
      if (url === 'https://b23.tv/2PFeKuq') return new Response(null, { status: 302, headers: { location: 'https://www.bilibili.com/video/BV1xx411c7mD/?share_source=qq' } })
      if (url.startsWith(VIEW)) return json(VIDEO_RESULT)
      return undefined
    })
    const raw = {
      ...textCard(),
      ark_data: { ark_type: 'miniapp', fields: { title: TITLE, source: '哔哩哔哩', qqdocurl: 'https://b23.tv/2PFeKuq?share_source=qq' } },
    }
    const session = await fire('qq.group.message', { targetId: 'g-b23', raw })
    // 封面取的是 view 接口给的那个
    expect(session.replies).toEqual([{ quote: true, text: expect.stringContaining(`🎬 ${TITLE}\nUP：UP主｜4:06`), image: { url: COVER_FROM_VIEW } }])
    expect(urls.some((url) => url.startsWith(SIGNED))).toBe(false)
  })

  it('搜到的是别的视频（标题对不上）→ 默认沉默；开了提示就回一句原因', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) || url.startsWith(ALL) ? json({ code: 0, data: { result: [OTHER_ROW] } }) : undefined))
    const silent = await fire('qq.group.message', { targetId: 'g-miss', raw: textCard() })
    expect(silent.replies).toEqual([])

    const loud = await fire('qq.group.message', { targetId: 'g-miss-loud', raw: textCard() }, { replyOnMiss: true })
    expect(loud.replies).toEqual(['🤔 没认出这个视频（B 站没搜到标题对得上的视频）'])
  })

  it('同名视频有好几个：取排在前面的并说明', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? json({ code: 0, data: { result: [VIDEO_ROW, { ...VIDEO_ROW, bvid: 'BV1GJ411x7h7' }] } }) : undefined))
    const session = await fire('qq.group.message', { targetId: 'g-ties', raw: textCard() })
    expect(session.replies[0]).toMatchObject({ text: expect.stringContaining('B 站有 2 个同名视频，这是排在最前的') })
  })

  it('同一个会话里同一张卡片冷却期内只回一次；冷却设成 0 就每次都回', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    await fire('qq.group.message', { targetId: 'g-cool', raw: textCard() })
    const again = await fire('qq.group.message', { targetId: 'g-cool', raw: textCard() })
    expect(again.replies).toEqual([])

    await fire('qq.group.message', { targetId: 'g-nocool', raw: textCard() }, { cooldownSeconds: 0 })
    const everyTime = await fire('qq.group.message', { targetId: 'g-nocool', raw: textCard() }, { cooldownSeconds: 0 })
    // 文字和封面是同一条消息
    expect(everyTime.replies).toHaveLength(1)
  })

  it('单聊里的卡片直接认；群里 @机器人 发的也认', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    const c2c = await fire('qq.c2c.message', { scene: 'c2c', targetId: 'u-1', raw: textCard() })
    expect(c2c.replies).toHaveLength(1)
    const at = await fire('qq.group.at_message', { targetId: 'g-at', atMe: true, raw: textCard(TITLE, 't') })
    expect(at.replies).toHaveLength(1)
  })

  it('不是 B 站的卡片、普通聊天都不理', async () => {
    const urls = network((url) => bootstrap(url))
    const other = await fire('qq.group.message', { targetId: 'g-other', raw: { ...textCard(), content: '[卡片消息] 小程序\n摘要: [每日打卡]打卡\nsource: 学习助手' } })
    expect(other.replies).toEqual([])
    const chat = await fire('qq.group.message', { targetId: 'g-chat', content: '今天在哔哩哔哩看了个视频挺好笑', raw: { content: '今天在哔哩哔哩看了个视频挺好笑', message_type: 0, ark_data: null } })
    expect(chat.replies).toEqual([])
    expect(urls).toEqual([])
  })
})

describe('事件：链接与引用', () => {
  it('聊天里直接贴的 b23 链接：识别范围选「卡片 + 链接」时才认，默认不管', async () => {
    network((url) => {
      const boot = bootstrap(url)
      if (boot) return boot
      if (url === 'https://b23.tv/2PFeKuq') return new Response(null, { status: 302, headers: { location: 'https://www.bilibili.com/video/BV1xx411c7mD' } })
      if (url.startsWith(VIEW)) return json(VIDEO_RESULT)
      return undefined
    })
    const link = '看看这个 https://b23.tv/2PFeKuq?share_source=copy_web 挺好笑'
    const yes = await fire('qq.group.message', { targetId: 'g-link', content: link, raw: { content: link, message_type: 0, ark_data: null } }, { scope: 'card+link' })
    expect(yes.replies).toHaveLength(1)
    const no = await fire('qq.group.message', { targetId: 'g-link-only-card', content: link, raw: { content: link, message_type: 0, ark_data: null } })
    expect(no.replies).toEqual([])
  })

  it('引用一张卡片并 @机器人 → 认被引用的那张；没 @机器人 就当普通聊天', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    const quoted = {
      id: 'ROBOT1.0_QUOTE',
      content: '这是什么视频',
      message_type: 103,
      msg_elements: [{ message_type: 3, content: `[卡片消息] 小程序\n摘要: [QQ小程序]${TITLE}`, ark_data: { ark_type: 'miniapp', fields: { title: TITLE, source: '哔哩哔哩' } } }],
      message_scene: { source: 'default', ext: ['msg_idx=REFIDX_q==', 'ref_msg_idx=REFIDX_abc=='] },
      group_openid: 'GROUP_1',
    }
    const asked = await fire('qq.group.message', { targetId: 'g-quote', content: '这是什么视频', atMe: true, raw: quoted })
    expect(asked.replies).toMatchObject([{ quote: true, text: expect.stringContaining('BV1xx411c7mD'), image: { url: COVER_URL } }])

    const chatter = await fire('qq.group.message', { targetId: 'g-quote-2', content: '笑死', atMe: false, raw: quoted })
    expect(chatter.replies).toEqual([])
  })
})

describe('事件：调试回显', () => {
  it('开着时把原始数据贴回聊天里，auth_token 隐去', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    const session = await fire('qq.group.message', { targetId: 'g-echo', raw: textCard() }, { debugEcho: true, quote: false })
    const echoed = session.replies.map((reply) => String(reply)).join('\n')
    expect(echoed).toContain('【bili-card 调试】认出卡片（text）')
    expect(echoed).toContain('source: 哔哩哔哩')
    expect(echoed).toContain('auth_token=<已隐去>')
    expect(echoed).not.toContain('SECRET_TOKEN_abc')
    // 正常的回复照发：最后一条是「文字 + 封面」
    expect(session.replies.at(-1)).toMatchObject({ text: expect.stringContaining('🔗 https://www.bilibili.com/video/BV1xx411c7mD'), image: { url: COVER_URL } })
  })

  it('没认出的卡片也回显，方便对照真实样子校准', async () => {
    network((url) => bootstrap(url))
    const session = await fire('qq.group.message', { targetId: 'g-echo-unknown', raw: { ...textCard(), content: '[卡片消息] 小程序\n摘要: 打卡', ark_data: { ark_type: 'miniapp', fields: { title: '打卡' } } } }, { debugEcho: true })
    expect(String(session.replies[0])).toContain('没认出 B 站卡片')
  })
})

describe('命令', () => {
  it('/bili <BV号> 直接认：文字和封面一条消息，不引用命令本身', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(VIEW) ? json(VIDEO_RESULT) : undefined))
    const session = await runCommand(plugin, 'bili', 'BV1xx411c7mD')
    expect(session.replies).toEqual([{ text: expect.stringContaining('🔗 https://www.bilibili.com/video/BV1xx411c7mD'), image: { url: COVER_FROM_VIEW } }])
  })

  it('/bili <标题> 取 B 站排第一的', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    const session = await runCommand(plugin, 'b站', 'never gonna give you up')
    expect(session.replies).toEqual([{ text: `🎬 ${TITLE}\nUP：UP主｜4:06｜2020-07-29｜1.8万播放\n🔗 https://www.bilibili.com/video/BV1xx411c7mD`, image: { url: COVER_URL } }])
  })

  it('/bili 拉不到封面：退到只发文字', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    const command = normalizePlugin(plugin).commands.find((item) => item.name === 'bili')!
    const session = createMockSession({ content: '/bili never gonna give you up' })
    const original = session.reply.bind(session)
    session.reply = async (message) =>
      typeof message !== 'string' && message.image ? { ok: false, status: 200, error: '上传富媒体失败', code: 850026, raw: null } : original(message)
    const ctx = createMockContext(plugin)
    await deliverReply(
      session,
      await command.handler({ session, ctx, command: 'bili', args: ['never gonna give you up'], argText: 'never gonna give you up' }),
    )
    expect(session.replies).toEqual([{ text: expect.stringContaining('🔗 https://www.bilibili.com/video/BV1xx411c7mD') }])
  })

  it('/bili 不带参数、也没引用卡片 → 用法提示；引用了卡片 → 交给事件处理器，不重复回', async () => {
    const urls = network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    const help = await runCommand(plugin, 'bili', '')
    expect(help.replies[0]).toEqual(expect.stringContaining('把 B 站链接、BV 号或视频标题发我'))
    expect(urls).toEqual([])

    const quoted = { message_type: 103, msg_elements: [{ message_type: 3, ark_data: { fields: { title: TITLE, source: '哔哩哔哩' } } }] }
    const silent = await runCommand(plugin, 'bili', '', { session: { raw: quoted } })
    expect(silent.replies).toEqual([])
  })

  it('/bili test 探针只给 Bot 管理员用，但别人发它也能得到一句提示，不是彻底没反应；报告里四步都有', async () => {
    const urls = network((url) => {
      const boot = bootstrap(url)
      if (boot) return boot
      if (url === ZONE) return json({ code: 0, data: { addr: '104.21.5.9', country: '日本', province: '东京都', city: '东京', isp: 'Cloudflare' } })
      if (url.startsWith(SIGNED)) return searchHit()
      if (url.startsWith(VIEW)) return json(VIDEO_RESULT)
      return undefined
    })
    const command = normalizePlugin(plugin).commands.find((item) => item.name === 'bili test')!
    // 权限不写在 permission 上：框架对权限不足的命令是静默跳过的，连 /bili 都会跟着被丢掉
    expect(command.permission).toBeUndefined()
    expect(command.panelOnlyAdmin).toBe(true)

    const outsider = await runCommand(plugin, 'bili test', '')
    expect(outsider.replies).toHaveLength(1)
    expect(String(outsider.replies[0])).toContain('面板「设置 → 权限」')
    expect(urls).toEqual([])

    const session = await runCommand(plugin, 'bili test', '', { session: { isBotAdmin: true } })
    const report = String(session.replies[0])
    expect(report).toContain('🩺 bili-card 探针')
    expect(report).toContain('B 站看到的出口：✓ ip=104.21.5.9  region=日本 东京都 东京')
    expect(report).toContain('搜索：✓ path=wbi/search/type')
    expect(report).toContain('查视频：✓')
  })
})

describe('Browser Rendering 模式', () => {
  const spiPage = { code: 0, data: { b_3: 'browser-infoc', b_4: 'browser4-infoc' } }
  const allPage = { code: 0, data: { result: [{ result_type: 'video', data: [VIDEO_ROW] }] } }
  const zonePage = { code: 0, data: { addr: '104.28.163.51', country: '香港', city: '', isp: 'cloudflare.com' } }
  /** 实测：Workers 直接 fetch B 站，任何接口都是这个 412 页面 */
  const blockedPage = () => new Response('<title>出错啦! - bilibili.com</title>', { status: 412 })
  const noDirectFetch = () => {
    throw new Error('浏览器模式下不该直接 fetch B 站接口')
  }

  beforeEach(() => {
    fakeBrowser.opened = []
    fakeBrowser.sessions = 0
    fakeBrowser.joins = []
    fakeBrowser.closes = 0
    fakeBrowser.shuts = 0
    fakeBrowser.status = 200
    fakeBrowser.respond = () => ({ code: -1, message: '用例没安排这个页面' })
  })

  it('机器人绑了浏览器：卡片 → 经浏览器搜综合搜索 → 回复；全程不直接 fetch B 站接口', async () => {
    const urls = network(noDirectFetch)
    fakeBrowser.respond = (url) => (url === SPI ? spiPage : url.startsWith(ALL) ? allPage : { code: -1 })
    const session = await fire('qq.group.message', { targetId: 'g-browser', raw: textCard() }, {}, true)
    expect(session.replies).toEqual([{ quote: true, text: expect.stringContaining(`🎬 ${TITLE}\nUP：UP主｜4:06`), image: { url: COVER_URL } }])
    expect(fakeBrowser.opened).toEqual([SPI, `${ALL}?keyword=${encodeURIComponent(TITLE)}`])
    // 用完（这里设成不留空闲）就把浏览器关掉
    expect(fakeBrowser).toMatchObject({ sessions: 1, shuts: 1 })
    expect(urls).toEqual([])
  })

  it('没绑浏览器、直接 fetch 被拦：默认沉默；开了提示就说清楚要绑 Browser Rendering', async () => {
    network(blockedPage)
    const silent = await fire('qq.group.message', { targetId: 'g-412', raw: textCard() })
    expect(silent.replies).toEqual([])
    const loud = await fire('qq.group.message', { targetId: 'g-412-loud', raw: textCard() }, { replyOnMiss: true })
    expect(loud.replies).toEqual(['🤔 没认出这个视频（被 B 站拦了：机器人没有绑定 Browser Rendering，而 Workers 直接访问 B 站会被整个拒掉（见插件 README））'])
  })

  it('绑了浏览器但被拦、进入冷却：默认沉默；开了提示就说「过一会儿再试」，冷却期内不再开浏览器', async () => {
    network(noDirectFetch)
    fakeBrowser.status = 412
    const silent = await fire('qq.group.message', { targetId: 'g-browser-412', raw: textCard() }, {}, true)
    expect(silent.replies).toEqual([])
    expect(fakeBrowser).toMatchObject({ sessions: 1, shuts: 1 })

    const loud = await fire('qq.group.message', { targetId: 'g-browser-412-loud', raw: textCard() }, { replyOnMiss: true }, true)
    expect(loud.replies).toEqual(['🤔 没认出这个视频（被 B 站风控拦了，过一会儿再试）'])
    expect(fakeBrowser.sessions).toBe(1)
  })

  it('绑了浏览器也有 D1：第二条消息接上第一条开好的浏览器，不新开（各条消息多半落在不同的 isolate 里）', async () => {
    network(noDirectFetch)
    const OTHER = '另一个完全不同的视频标题'
    // 搜什么词就回一条同名的结果：两张卡片的标题不同，第二条消息才不会吃客户端的搜索缓存
    fakeBrowser.respond = (url) => {
      if (url === SPI) return spiPage
      if (!url.startsWith(ALL)) return { code: -1 }
      const keyword = decodeURIComponent(url.slice(url.indexOf('keyword=') + 'keyword='.length))
      return { code: 0, data: { result: [{ result_type: 'video', data: [{ ...VIDEO_ROW, title: keyword }] }] } }
    }
    const db = sqliteDb()
    const first = await fire('qq.group.message', { targetId: 'g-d1-1', raw: textCard() }, {}, true, db)
    expect(first.replies).toHaveLength(1)
    expect(fakeBrowser.sessions).toBe(1)
    // 开出来的会话登记进了 D1
    expect(await db.first('SELECT session_id FROM {browser}')).toEqual({ session_id: 'sess-1' })

    const second = await fire('qq.group.message', { targetId: 'g-d1-2', raw: textCard(OTHER) }, {}, true, db)
    expect(second.replies).toHaveLength(1)
    expect(fakeBrowser).toMatchObject({ sessions: 1, joins: ['sess-1'] })
    // 有 D1 时不清扫就不关浏览器（替身的 waitUntil 是空的，清扫跑不到）：留给下一条消息接
    expect(fakeBrowser.shuts).toBe(0)
  })

  it('/bili test：写明访问方式、额度，把直接 fetch 的对照结果摆在最前面', async () => {
    network(blockedPage)
    fakeBrowser.respond = (url) => (url === SPI ? spiPage : url === ZONE ? zonePage : url.startsWith(ALL) ? allPage : VIDEO_RESULT)
    const session = await runCommand(plugin, 'bili test', '', {
      session: { isBotAdmin: true },
      ctx: { browser: {} as never, config: { ...plugin.defaultConfig, browserIdleSeconds: 0 } as Config },
    })
    const report = String(session.replies[0])
    expect(report).toContain('访问方式：经 Browser Rendering（浏览器）')
    expect(report).toContain('浏览器会话：这次新开的；没有 D1，每条消息各开各的，连着来会撞限流')
    expect(report).toContain('Browser Rendering 额度：今天已用 123 秒（免费版每天 600 秒，全机器人共用），此刻开着 1 个浏览器')
    expect(report).toContain('对照：直接 fetch：✗')
    expect(report).toContain('B 站看到的出口：✓ ip=104.28.163.51')
    expect(report).toContain('搜索：✓ path=search/all/v2（经浏览器）')
    expect(report).toContain('查视频：✓')
  })

  it('/bili test 有 D1：写明全机器人共用一个浏览器', async () => {
    network(blockedPage)
    fakeBrowser.respond = (url) => (url === SPI ? spiPage : url === ZONE ? zonePage : url.startsWith(ALL) ? allPage : VIDEO_RESULT)
    const session = await runCommand(plugin, 'bili test', '', {
      session: { isBotAdmin: true },
      ctx: { browser: {} as never, db: sqliteDb(), config: { ...plugin.defaultConfig, browserIdleSeconds: 0 } as Config },
    })
    expect(String(session.replies[0])).toContain('浏览器会话：这次新开的；开着的那一个全机器人共用（D1 已接上）')
  })

  it('BV 号到手但视频信息查不到：链接照样给，并说明详情没查到', async () => {
    network(noDirectFetch)
    fakeBrowser.respond = (url) => (url === SPI ? spiPage : { code: -412, message: '请求被拦截' })
    const session = await fire(
      'qq.group.message',
      { targetId: 'g-view-fail', raw: { ...textCard(), ark_data: { ark_type: 'miniapp', fields: { title: TITLE, source: '哔哩哔哩', bvid: 'BV1xx411c7mD' } } } },
      { quote: false },
      true,
    )
    expect(session.replies).toHaveLength(1)
    // 没有视频信息，也就没有封面：只有文字
    const reply = String((session.replies[0] as { text: string }).text)
    expect(reply).toContain(`🎬 ${TITLE}`)
    expect(reply).toContain('🔗 https://www.bilibili.com/video/BV1xx411c7mD')
    expect(reply).toContain('链接是准的，但视频信息没查到')
    expect(fakeBrowser.shuts).toBe(1)
  })
})

describe('插件定义', () => {
  it('名字、权限、事件与路由都登记了', () => {
    expect(plugin.name).toBe('bili-card')
    expect(plugin.permissions).toEqual(['net', 'kv', 'db'])
    expect(plugin.apiVersion).toBe(4)
    expect(normalizePlugin(plugin).events.map((rule) => rule.event)).toEqual([
      ['qq.group.message'],
      ['qq.group.at_message'],
      ['qq.c2c.message'],
    ])
    expect(plugin.routes).toEqual([expect.objectContaining({ method: 'GET', path: '/probe', auth: 'admin' })])
  })

  it('探针路由返回 JSON 报告', async () => {
    network((url) => bootstrap(url) ?? (url === ZONE ? json({ code: 0, data: { addr: '1.2.3.4', country: '美国' } }) : url.startsWith(SIGNED) ? searchHit() : url.startsWith(VIEW) ? json(VIDEO_RESULT) : undefined))
    const route = plugin.routes![0]!
    const ctx = createMockContext(plugin)
    const response = await route.handler({ ctx, request: new Request('https://bot.example.com/p/bili-card/probe'), params: {}, authenticated: true })
    const report = (await response.json()) as { egress: { ip: string; ok: boolean }; search: { ok: boolean } }
    expect(report).toMatchObject({ egress: { ip: '1.2.3.4', ok: true }, search: { ok: true } })
  })

  it('onInstall 建那张登记浏览器会话的表；机器人没绑 D1 也不算装失败', async () => {
    const db = sqliteDb()
    await plugin.hooks!.onInstall!(createMockContext(plugin, { db }))
    expect(await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'p_bili_card_browser'")).toEqual([{ name: 'p_bili_card_browser' }])
    // 再装一次（升级）也是空操作
    await plugin.hooks!.onInstall!(createMockContext(plugin, { db }))

    const broken = createMockContext(plugin, { db: missingDb() })
    await expect(plugin.hooks!.onInstall!(broken)).resolves.toBeUndefined()
  })

  it('默认配置和 schema 对得上，每个配置项都有默认值', () => {
    const properties = Object.keys(plugin.configSchema?.properties ?? {})
    expect(properties.sort()).toEqual(Object.keys(plugin.defaultConfig ?? {}).sort())
    for (const [key, value] of Object.entries(plugin.defaultConfig ?? {})) expect(value, key).not.toBeUndefined()
  })
})
