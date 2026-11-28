import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockContext, createMockSession, runCommand } from '@qqbot/sdk/testing'
import { deliverReply, normalizePlugin } from '@qqbot/sdk'
import type { PluginDefinition } from '@qqbot/sdk'
import type { MockSession, MockSessionOptions } from '@qqbot/sdk/testing'
import type { Config } from './index.js'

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

/** 以某种事件触发插件的事件处理器，返回记录了出站行为的 session */
async function fire(event: keyof typeof EVENTS, options: MockSessionOptions = {}, config: Partial<Config> = {}): Promise<MockSession> {
  const rule = normalizePlugin(plugin).events.find((item) => item.event.includes(event))
  if (!rule) throw new Error(`插件没有监听 ${event}`)
  const session = createMockSession({ event, rawType: EVENTS[event], content: '', atMe: false, ...options })
  const ctx = createMockContext(plugin, { config: { ...plugin.defaultConfig, ...config } as Config })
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
  it('群全量消息里的卡片 → 按标题搜 → 引用回复标题、UP、时长、播放量和链接', async () => {
    const urls = network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    const session = await fire('qq.group.message', { targetId: 'g-card', raw: textCard(), refIndex: 'REFIDX_abc==' })
    expect(session.replies).toEqual([
      {
        quote: true,
        text: `🎬 ${TITLE}\nUP：UP主｜4:06｜2020-07-29｜1.8万播放\n🔗 https://www.bilibili.com/video/BV1xx411c7mD`,
      },
    ])
    // 搜中就直接用搜索结果，不再查 view
    expect(urls.some((url) => url.startsWith(VIEW))).toBe(false)
  })

  it('关掉详情和引用后只回标题和链接', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    const session = await fire('qq.group.message', { targetId: 'g-plain', raw: textCard() }, { detail: false, quote: false })
    expect(session.replies).toEqual([`🎬 ${TITLE}\n🔗 https://www.bilibili.com/video/BV1xx411c7mD`])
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
    expect(session.replies[0]).toMatchObject({ quote: true, text: expect.stringContaining(`🎬 ${TITLE}\nUP：UP主｜4:06`) })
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
    expect(asked.replies).toMatchObject([{ quote: true, text: expect.stringContaining('BV1xx411c7mD') }])

    const chatter = await fire('qq.group.message', { targetId: 'g-quote-2', content: '笑死', atMe: false, raw: quoted })
    expect(chatter.replies).toEqual([])
  })

  it('引用回复发不出去时改用普通回复，保证对方收得到', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    const rule = normalizePlugin(plugin).events.find((item) => item.event.includes('qq.group.message'))!
    const session = createMockSession({ event: 'qq.group.message', targetId: 'g-quote-fail', content: '', atMe: false, raw: textCard(), refIndex: 'REFIDX_x==' })
    const calls: unknown[] = []
    session.reply = async (message) => {
      calls.push(message)
      return typeof message === 'string' ? { ok: true, status: 200, raw: {} } : { ok: false, status: 400, error: '不支持引用卡片', raw: null }
    }
    const ctx = createMockContext(plugin)
    await deliverReply(session, await rule.handler({ session, ctx }))
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual(expect.stringContaining('https://www.bilibili.com/video/BV1xx411c7mD'))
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
    // 正常的回复照发
    expect(session.replies.at(-1)).toEqual(expect.stringContaining('🔗 https://www.bilibili.com/video/BV1xx411c7mD'))
  })

  it('没认出的卡片也回显，方便对照真实样子校准', async () => {
    network((url) => bootstrap(url))
    const session = await fire('qq.group.message', { targetId: 'g-echo-unknown', raw: { ...textCard(), content: '[卡片消息] 小程序\n摘要: 打卡', ark_data: { ark_type: 'miniapp', fields: { title: '打卡' } } } }, { debugEcho: true })
    expect(String(session.replies[0])).toContain('没认出 B 站卡片')
  })
})

describe('命令', () => {
  it('/bili <BV号> 直接认', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(VIEW) ? json(VIDEO_RESULT) : undefined))
    const session = await runCommand(plugin, 'bili', 'BV1xx411c7mD')
    expect(session.replies).toEqual([expect.stringContaining('🔗 https://www.bilibili.com/video/BV1xx411c7mD')])
  })

  it('/bili <标题> 取 B 站排第一的', async () => {
    network((url) => bootstrap(url) ?? (url.startsWith(SIGNED) ? searchHit() : undefined))
    const session = await runCommand(plugin, 'b站', 'never gonna give you up')
    expect(session.replies).toEqual([`🎬 ${TITLE}\nUP：UP主｜4:06｜2020-07-29｜1.8万播放\n🔗 https://www.bilibili.com/video/BV1xx411c7mD`])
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

  it('/bili test 探针只给 Bot 管理员用，报告里四步都有', async () => {
    network((url) => {
      const boot = bootstrap(url)
      if (boot) return boot
      if (url === ZONE) return json({ code: 0, data: { addr: '104.21.5.9', country: '日本', province: '东京都', city: '东京', isp: 'Cloudflare' } })
      if (url.startsWith(SIGNED)) return searchHit()
      if (url.startsWith(VIEW)) return json(VIDEO_RESULT)
      return undefined
    })
    expect(normalizePlugin(plugin).commands.find((command) => command.name === 'bili test')?.permission).toBe('bot_admin')
    const session = await runCommand(plugin, 'bili test', '', { session: { isBotAdmin: true } })
    const report = String(session.replies[0])
    expect(report).toContain('🩺 bili-card 探针')
    expect(report).toContain('B 站看到的出口：✓ ip=104.21.5.9  region=日本 东京都 东京')
    expect(report).toContain('搜索：✓ path=wbi/search/type')
    expect(report).toContain('查视频：✓')
  })
})

describe('插件定义', () => {
  it('名字、权限、事件与路由都登记了', () => {
    expect(plugin.name).toBe('bili-card')
    expect(plugin.permissions).toEqual(['net', 'kv'])
    expect(plugin.apiVersion).toBe(1)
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

  it('默认配置和 schema 对得上，每个配置项都有默认值', () => {
    const properties = Object.keys(plugin.configSchema?.properties ?? {})
    expect(properties.sort()).toEqual(Object.keys(plugin.defaultConfig ?? {}).sort())
    for (const [key, value] of Object.entries(plugin.defaultConfig ?? {})) expect(value, key).not.toBeUndefined()
  })
})
