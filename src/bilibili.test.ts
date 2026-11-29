import { describe, expect, it, vi } from 'vitest'
import { createMemoryKV } from '@qqbot/sdk/testing'
import type { ScopedKV } from '@qqbot/sdk'
import { BiliClient, BiliError, parseCookie, type Fetcher } from './bilibili.js'
import { md5 } from './md5.js'

const IMG_URL = 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png'
const SUB_URL = 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png'
/** 上面两把 key 的 mixin key，wbi.test.ts 里对过 */
const MIXIN_KEY = 'ea1db124af3c7062474693fa704f4ff8'
const NOW = 1702204169_000

const NAV = 'https://api.bilibili.com/x/web-interface/nav'
const SPI = 'https://api.bilibili.com/x/frontend/finger/spi'
const ZONE = 'https://api.bilibili.com/x/web-interface/zone'
const SIGNED = 'https://api.bilibili.com/x/web-interface/wbi/search/type'
const ALL = 'https://api.bilibili.com/x/web-interface/search/all/v2'
const VIEW = 'https://api.bilibili.com/x/web-interface/view'

/** 实测拿到的搜索条目形状：标题带高亮标签，时长是不补零的 "m:ss" */
const VIDEO_ROW = {
  type: 'video',
  bvid: 'BV1xx411c7mD',
  aid: 57,
  author: 'UP主',
  pic: '//i1.hdslb.com/bfs/archive/abc.jpg@480w_270h.png',
  title: '<em class="keyword">4K</em> Never Gonna Give You Up',
  duration: '4:6',
  pubdate: 1596034018,
  play: 18482,
  review: 19,
}
const BANGUMI_ROW = { type: 'media_bangumi', season_id: 1, title: '番剧条目，没有 BV 号' }
const SEARCH_RESULT = { code: 0, message: '0', data: { numResults: 2, numPages: 50, result: [VIDEO_ROW, BANGUMI_ROW] } }
const ALL_RESULT = {
  code: 0,
  message: '0',
  data: { numResults: 1, result: [{ result_type: 'video', data: [VIDEO_ROW] }, { result_type: 'bili_user', data: [] }] },
}
const ITEM = {
  bvid: 'BV1xx411c7mD',
  aid: 57,
  author: 'UP主',
  pic: '//i1.hdslb.com/bfs/archive/abc.jpg@480w_270h.png',
  title: '<em class="keyword">4K</em> Never Gonna Give You Up',
  duration: 246,
  pubdate: 1596034018,
  play: 18482,
}
const VIDEO_RESULT = {
  code: 0,
  data: {
    bvid: 'BV1xx411c7mD',
    aid: 57,
    title: '【4K】Never Gonna Give You Up - Rick Astley',
    pic: '//i0.hdslb.com/bfs/archive/abc.jpg',
    pubdate: 1596034018,
    desc: '简介',
    duration: 754,
    owner: { mid: 1, name: 'UP主' },
    stat: { aid: 57, view: 12345678, like: 234567 },
  },
}

interface Call {
  url: string
  headers: Record<string, string>
  redirect: string | undefined
}

type Handler = (call: Call) => Response | undefined | Promise<Response | undefined>
type KV = Pick<ScopedKV, 'getJSON' | 'put'>

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const nav = () => json({ code: -101, message: '账号未登录', data: { wbi_img: { img_url: IMG_URL, sub_url: SUB_URL } } })
const spi = () => json({ code: 0, data: { b_3: 'anon-buvid-3infoc', b_4: 'anon-buvid-4infoc' } })
/** 实测的拦截形态之一：HTTP 412 配一个 HTML 页面 */
const blocked412 = () => new Response('<title>出错啦! - bilibili.com</title>', { status: 412 })
const urls = (calls: Call[]) => calls.map((call) => call.url.split('?')[0] ?? '')
const count = (calls: Call[], url: string) => urls(calls).filter((item) => item === url).length

/** 假网络 + 可拨动的时钟。间隔设成 0，测试不用真等 */
function setup(handler: Handler, extra: { kv?: KV; cookie?: string } = {}) {
  const calls: Call[] = []
  const clock = { now: NOW }
  const fetcher: Fetcher = async (url, init) => {
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value
    })
    const call: Call = { url, headers, redirect: init?.redirect }
    calls.push(call)
    const response = await handler(call)
    if (!response) throw new Error(`测试里没有安排这个请求：${url}`)
    return response
  }
  const instance = new BiliClient({ fetch: fetcher, now: () => clock.now, paceMs: 0, kv: extra.kv, cookie: extra.cookie })
  return { instance, calls, clock, fetcher }
}

describe('BiliClient.search', () => {
  it('第一次搜索先拿密钥和 buvid；请求带浏览器 UA、Referer、Cookie 和 wbi 签名', async () => {
    const { instance, calls } = setup((call) => {
      if (call.url === NAV) return nav()
      if (call.url === SPI) return spi()
      if (call.url.startsWith(SIGNED)) return json(SEARCH_RESULT)
    })
    expect(await instance.search('Never')).toEqual([ITEM])

    expect(urls(calls).slice(0, 2).sort()).toEqual([NAV, SPI].sort())
    const search = calls[2]!
    expect(search.url.startsWith(SIGNED)).toBe(true)
    expect(search.headers['user-agent']).toMatch(/^Mozilla\/5\.0 \(Windows NT 10\.0/)
    expect(search.headers.referer).toBe('https://search.bilibili.com/')
    expect(search.headers.origin).toBeUndefined()
    expect(search.headers.cookie).toBe('buvid3=anon-buvid-3infoc; buvid4=anon-buvid-4infoc; b_nut=1702204169')
    expect(search.redirect).toBe('follow')

    // 签名和 wbi.test.ts 里对过文档的那套算法一致
    const query = 'keyword=Never&page=1&search_type=video&wts=1702204169'
    expect(search.url).toBe(`${SIGNED}?${query}&w_rid=${md5(query + MIXIN_KEY)}`)
  })

  it('同样的关键词命中内存缓存，换关键词只多打一次搜索', async () => {
    const { instance, calls } = setup((call) => {
      if (call.url === NAV) return nav()
      if (call.url === SPI) return spi()
      if (call.url.startsWith(SIGNED)) return json(SEARCH_RESULT)
    })
    await instance.search('Never')
    await instance.search('Never')
    await instance.search('Gonna')
    expect(count(calls, SIGNED)).toBe(2)
    expect(count(calls, NAV)).toBe(1)
    expect(count(calls, SPI)).toBe(1)
  })

  it('签名搜索回空列表时会换综合搜索再确认一次；空结果不缓存', async () => {
    const empty = { code: 0, data: { result: [] } }
    const { instance, calls } = setup((call) => {
      if (call.url === NAV) return nav()
      if (call.url === SPI) return spi()
      if (call.url.startsWith(SIGNED) || call.url.startsWith(ALL)) return json(empty)
    })
    expect(await instance.search('查无此物')).toEqual([])
    expect(await instance.search('查无此物')).toEqual([])
    expect(count(calls, SIGNED)).toBe(2)
    expect(count(calls, ALL)).toBe(2)
  })

  it('综合搜索的结果是分组的，只取 video 那一组', async () => {
    const { instance } = setup((call) => {
      if (call.url === NAV) return nav()
      if (call.url === SPI) return spi()
      if (call.url.startsWith(SIGNED)) return json({ code: 0, data: { result: [] } })
      if (call.url.startsWith(ALL)) return json(ALL_RESULT)
    })
    expect(await instance.search('Never')).toEqual([ITEM])
  })

  it('HTTP 200 但 data 里带 v_voucher 也算被拦：换个新 buvid 重试一次', async () => {
    let spiCalls = 0
    let signedCalls = 0
    const { instance, calls } = setup((call) => {
      if (call.url === NAV) return nav()
      if (call.url === SPI) {
        spiCalls++
        return json({ code: 0, data: { b_3: `buvid-${spiCalls}infoc`, b_4: `buvid4-${spiCalls}infoc` } })
      }
      if (call.url.startsWith(SIGNED)) {
        signedCalls++
        return signedCalls === 1 ? json({ code: 0, message: 'OK', data: { v_voucher: 'voucher_4b5fd58b' } }) : json(SEARCH_RESULT)
      }
    })
    expect((await instance.search('Never'))[0]?.bvid).toBe('BV1xx411c7mD')
    expect(signedCalls).toBe(2)
    expect(spiCalls).toBe(2)
    const retry = calls.filter((call) => call.url.startsWith(SIGNED))[1]!
    expect(retry.headers.cookie).toContain('buvid3=buvid-2infoc')
    expect(count(calls, ALL)).toBe(0)
  })

  it('签名搜索一直 412 时退到综合搜索，成功后不留下冷却', async () => {
    const { instance, calls } = setup((call) => {
      if (call.url === NAV) return nav()
      if (call.url === SPI) return spi()
      if (call.url.startsWith(SIGNED)) return blocked412()
      if (call.url.startsWith(ALL)) return json(ALL_RESULT)
    })
    expect((await instance.search('Never'))[0]?.bvid).toBe('BV1xx411c7mD')
    expect((await instance.search('Gonna'))[0]?.bvid).toBe('BV1xx411c7mD')
    expect(count(calls, ALL)).toBe(2)
  })

  it('签名、综合搜索全被拦：抛 -412 并进入冷却，冷却期内一个请求都不发', async () => {
    const { instance, calls, clock } = setup((call) => {
      if (call.url === NAV) return nav()
      if (call.url === SPI) return spi()
      return blocked412()
    })
    await expect(instance.search('Never')).rejects.toMatchObject({ name: 'BiliError', code: -412 })
    const sent = calls.length
    await expect(instance.search('Gonna')).rejects.toMatchObject({ code: -352 })
    await expect(instance.getVideo('BV1xx411c7mD')).rejects.toMatchObject({ code: -352 })
    expect(calls.length).toBe(sent)

    // 第一档冷却 15 秒；到点后恢复
    clock.now = NOW + 16_000
    await expect(instance.search('Gonna')).rejects.toMatchObject({ code: -412 })
    expect(calls.length).toBeGreaterThan(sent)
  })

  it('不是被拦的业务错（如 -101 要登录）不重试签名接口，也不进冷却', async () => {
    const warn = vi.fn()
    const { instance, calls, fetcher } = setup((call) => {
      if (call.url === NAV) return nav()
      if (call.url === SPI) return spi()
      if (call.url.startsWith(SIGNED)) return json({ code: -101, message: '账号未登录' })
      if (call.url.startsWith(ALL)) return json({ code: -101, message: '账号未登录' })
    })
    const logged = new BiliClient({ fetch: fetcher, now: () => NOW, paceMs: 0, logger: { debug: vi.fn(), warn } })
    await expect(logged.search('Never')).rejects.toMatchObject({ code: -101 })
    expect(count(calls, SIGNED)).toBe(1)
    expect(count(calls, ALL)).toBe(1)
    expect(warn).toHaveBeenCalledTimes(1)
    // 没进冷却：换个词还会真的去搜
    await expect(logged.search('Gonna')).rejects.toMatchObject({ code: -101 })
    expect(count(calls, SIGNED)).toBe(2)
  })

  it('拿不到 wbi 密钥时跳过签名接口，直接走综合搜索', async () => {
    const { instance, calls } = setup((call) => {
      if (call.url === NAV) return json({ code: -101, data: { isLogin: false } })
      if (call.url === SPI) return spi()
      if (call.url.startsWith(ALL)) return json(ALL_RESULT)
    })
    expect((await instance.search('Never'))[0]?.bvid).toBe('BV1xx411c7mD')
    expect(count(calls, SIGNED)).toBe(0)
  })
})

describe('BiliClient 的启动数据缓存', () => {
  it('存进 KV；下一个 isolate 直接读 KV，不再打 nav / spi', async () => {
    const kv = createMemoryKV()
    const first = setup((call) => {
      if (call.url === NAV) return nav()
      if (call.url === SPI) return spi()
      if (call.url.startsWith(SIGNED)) return json(SEARCH_RESULT)
    }, { kv })
    await first.instance.search('Never')
    expect(JSON.parse(kv.data.get('bili:boot')!)).toMatchObject({
      imgKey: '7cd084941338484aae1ad9425b84077c',
      subKey: '4932caff0ff746eab6f01bf08b70ac45',
      buvid3: 'anon-buvid-3infoc',
      at: NOW,
    })

    // 同一个 KV，时间往前走一小时（KV 里的数据还在 12 小时保质期内）
    const second = setup((call) => (call.url.startsWith(SIGNED) ? json(SEARCH_RESULT) : undefined), { kv })
    second.clock.now = NOW + 3600_000
    const items = await second.instance.search('Never')
    expect(items.length).toBe(1)
    expect(urls(second.calls)).toEqual([SIGNED])
    expect(second.calls[0]!.headers.cookie).toContain('buvid3=anon-buvid-3infoc')
  })

  it('KV 里的数据过了保质期就重新拿', async () => {
    const kv = createMemoryKV()
    await kv.put('bili:boot', { imgKey: 'a'.repeat(32), subKey: 'b'.repeat(32), buvid3: 'old', buvid4: 'old4', b_nut: 1, at: NOW - 13 * 3600_000 })
    const { instance, calls } = setup((call) => {
      if (call.url === NAV) return nav()
      if (call.url === SPI) return spi()
      if (call.url.startsWith(SIGNED)) return json(SEARCH_RESULT)
    }, { kv })
    await instance.search('Never')
    expect(count(calls, NAV)).toBe(1)
    expect(calls.find((call) => call.url.startsWith(SIGNED))?.headers.cookie).toContain('buvid3=anon-buvid-3infoc')
  })

  it('KV 读写出错不影响使用', async () => {
    const broken: Pick<ScopedKV, 'getJSON' | 'put'> = {
      async getJSON() {
        throw new Error('KV 不可用')
      },
      async put() {
        throw new Error('KV 不可用')
      },
    }
    const debug = vi.fn()
    const base = setup((call) => {
      if (call.url === NAV) return nav()
      if (call.url === SPI) return spi()
      if (call.url.startsWith(SIGNED)) return json(SEARCH_RESULT)
    })
    const instance = new BiliClient({ fetch: base.fetcher, now: () => NOW, paceMs: 0, kv: broken, logger: { debug, warn: vi.fn() } })
    expect((await instance.search('Never')).length).toBe(1)
    expect(debug).toHaveBeenCalledWith('bili-card 启动数据写 KV 失败（不影响使用）', expect.anything())
  })
})

describe('BiliClient.getVideo / resolveRef', () => {
  it('getVideo 解出字段；不存在的视频返回 null；请求前先把 buvid 拿好', async () => {
    const { instance, calls } = setup((call) => {
      if (call.url === NAV) return nav()
      if (call.url === SPI) return spi()
      if (call.url.startsWith(VIEW)) return call.url.includes('BV404') ? json({ code: -404, message: '啥都木有' }) : json(VIDEO_RESULT)
    })
    expect(await instance.getVideo('BV1xx411c7mD')).toEqual({
      bvid: 'BV1xx411c7mD',
      aid: 57,
      title: '【4K】Never Gonna Give You Up - Rick Astley',
      owner: 'UP主',
      duration: 754,
      pubdate: 1596034018,
      view: 12345678,
      pic: '//i0.hdslb.com/bfs/archive/abc.jpg',
      desc: '简介',
    })
    expect(urls(calls).slice(0, 3).map((url) => url.split('?')[0]).sort()).toEqual([NAV, SPI, VIEW].sort())
    expect(calls.find((call) => call.url.startsWith(VIEW))?.headers.cookie).toContain('buvid3=anon-buvid-3infoc')
    expect(await instance.getVideo('BV404')).toBeNull()
  })

  it('BV 号不用发请求；av 号查一次接口', async () => {
    const { instance, calls } = setup((call) => (call.url === NAV ? nav() : call.url === SPI ? spi() : call.url.startsWith(VIEW) ? json(VIDEO_RESULT) : undefined))
    expect(await instance.resolveRef({ kind: 'bvid', bvid: 'BV1xx411c7mD' })).toBe('BV1xx411c7mD')
    expect(calls).toHaveLength(0)
    expect(await instance.resolveRef({ kind: 'aid', aid: '57' })).toBe('BV1xx411c7mD')
    expect(calls.map((call) => call.url.split('?')[0])).toEqual([NAV, SPI, VIEW])
    expect(calls[2]!.url).toBe(`${VIEW}?aid=57`)
  })

  it('b23 短链只跟第一跳的 Location，不读落地页', async () => {
    const { instance, calls } = setup(() => new Response(null, { status: 302, headers: { location: 'https://www.bilibili.com/video/BV1xx411c7mD/?p=1&share_source=qq' } }))
    expect(await instance.resolveRef({ kind: 'short', url: 'https://b23.tv/2PFeKuq' })).toBe('BV1xx411c7mD')
    expect(urls(calls).filter((url) => url === 'https://b23.tv/2PFeKuq')).toHaveLength(1)
    const hop = calls.find((call) => call.url === 'https://b23.tv/2PFeKuq')!
    expect(hop.redirect).toBe('manual')
    expect(hop.headers.referer).toBe('https://www.bilibili.com/')
  })

  it('Location 指向的是另一条短链时继续跟', async () => {
    const { instance, calls } = setup((call) =>
      call.url === 'https://b23.tv/aaa'
        ? new Response(null, { status: 302, headers: { location: 'https://bili2233.cn/bbb' } })
        : new Response(null, { status: 302, headers: { location: 'https://www.bilibili.com/video/BV1GJ411x7h7' } }),
    )
    expect(await instance.resolveRef({ kind: 'short', url: 'https://b23.tv/aaa' })).toBe('BV1GJ411x7h7')
    expect(urls(calls).filter((url) => url.startsWith('https://b'))).toEqual(['https://b23.tv/aaa', 'https://bili2233.cn/bbb'])
  })

  it('拿不到 Location 的 3xx 退回跟到底', async () => {
    const { instance, calls } = setup((call) =>
      call.redirect === 'follow' ? new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } }) : new Response(null, { status: 302 }),
    )
    // 构造出来的 Response 没有最终地址，等于跟到底也没有：返回 null 而不是报错
    expect(await instance.resolveRef({ kind: 'short', url: 'https://b23.tv/aaa' })).toBeNull()
    expect(calls.filter((call) => call.url === 'https://b23.tv/aaa').map((call) => call.redirect)).toEqual(['manual', 'follow'])
  })

  it('QQ 中转页：跟到底后地址栏没变，就从页面里找 BV 号；且不带 B 站 cookie', async () => {
    const { instance, calls } = setup(() => new Response('<script>const d = {"bvid":"BV1xx411c7mD","aid":57};</script>', { headers: { 'content-type': 'text/html; charset=utf-8' } }))
    const relay = { kind: 'relay', url: 'https://m.q.qq.com/a/s/b11e1a2daccea847961f34dfef596b4d' } as const
    expect(await instance.resolveRef(relay)).toBe('BV1xx411c7mD')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.redirect).toBe('follow')
    expect(calls[0]!.headers.cookie).toBeUndefined()
    expect(calls[0]!.headers.referer).toBeUndefined()
  })

  it('页面里没有明确的 BV 号、只有 b23 短链时继续解析', async () => {
    const { instance, calls } = setup((call) => {
      if (call.url === NAV) return nav()
      if (call.url === SPI) return spi()
      if (call.url === 'https://m.q.qq.com/a/s/abc') {
        return new Response('<a href="https://b23.tv/2PFeKuq?share_source=qq">打开</a>', { headers: { 'content-type': 'text/html' } })
      }
      return new Response(null, { status: 302, headers: { location: 'https://www.bilibili.com/video/BV1xx411c7mD' } })
    })
    expect(await instance.resolveRef({ kind: 'relay', url: 'https://m.q.qq.com/a/s/abc' })).toBe('BV1xx411c7mD')
    expect(urls(calls).filter((url) => !url.startsWith('https://api.bilibili.com'))).toEqual(['https://m.q.qq.com/a/s/abc', 'https://b23.tv/2PFeKuq'])
  })
})

describe('Cookie 合并', () => {
  it('用户填的 Cookie 和匿名 buvid 合并，重名时用户填的优先', async () => {
    const { instance, calls } = setup((call) => (call.url === NAV ? nav() : call.url === SPI ? spi() : call.url.startsWith(VIEW) ? json(VIDEO_RESULT) : undefined), {
      cookie: 'SESSDATA=abc123; buvid3=user-buvid; b_nut=1',
    })
    await instance.getVideo('BV1xx411c7mD')
    expect(calls.find((call) => call.url.startsWith(VIEW))?.headers.cookie).toBe(
      'buvid3=user-buvid; buvid4=anon-buvid-4infoc; b_nut=1; SESSDATA=abc123',
    )
  })

  it('用户填的 Cookie 只发给 bilibili.com；b23 短链域名只带匿名 buvid', async () => {
    const { instance, calls } = setup((call) => {
      if (call.url === NAV) return nav()
      if (call.url === SPI) return spi()
      if (call.url === 'https://b23.tv/aaa') return new Response(null, { status: 302, headers: { location: 'https://www.bilibili.com/video/BV1xx411c7mD' } })
      return call.url.startsWith(VIEW) ? json(VIDEO_RESULT) : undefined
    }, { cookie: 'SESSDATA=abc123' })
    await instance.resolveRef({ kind: 'short', url: 'https://b23.tv/aaa' })
    expect(calls.find((call) => call.url === 'https://b23.tv/aaa')?.headers.cookie).toBe('buvid3=anon-buvid-3infoc; buvid4=anon-buvid-4infoc; b_nut=1702204169')
    await instance.getVideo('BV1xx411c7mD')
    expect(calls.find((call) => call.url.startsWith(VIEW))?.headers.cookie).toContain('SESSDATA=abc123')
  })

  it('面板里改了 Cookie，下一次请求就用新的', async () => {
    const { calls, fetcher } = setup((call) => (call.url.startsWith(VIEW) ? json(VIDEO_RESULT) : undefined), { cookie: 'SESSDATA=old' })
    const instance = new BiliClient({ fetch: fetcher, now: () => NOW, paceMs: 0 })
    instance.update({ cookie: 'SESSDATA=old' })
    await instance.getVideo('BV1xx411c7mD')
    expect(calls.find((call) => call.url.startsWith(VIEW))?.headers.cookie).toContain('SESSDATA=old')

    instance.update({ cookie: '{"SESSDATA":"new"}' })
    await instance.getVideo('BV1GJ411x7h7')
    expect(calls.filter((call) => call.url.startsWith(VIEW)).at(-1)?.headers.cookie).toContain('SESSDATA=new')
  })

  it('可以换 User-Agent', async () => {
    const { instance, calls, fetcher } = setup((call) => (call.url.startsWith(VIEW) ? json(VIDEO_RESULT) : undefined))
    const custom = new BiliClient({ fetch: fetcher, now: () => NOW, paceMs: 0, userAgent: 'MyBot/1.0', cookie: 'buvid3=x' })
    await custom.getVideo('BV1xx411c7mD')
    expect(calls[0]!.headers['user-agent']).toBe('MyBot/1.0')
  })
})

describe('BiliClient.probe', () => {
  it('四步都通的时候每步都记下结果', async () => {
    const { instance } = setup((call) => {
      if (call.url === ZONE) return json({ code: 0, data: { addr: '104.21.5.9', country: '日本', province: '东京都', city: '东京', isp: 'Cloudflare' } })
      if (call.url === NAV) return nav()
      if (call.url === SPI) return spi()
      if (call.url.startsWith(SIGNED)) return json(SEARCH_RESULT)
      if (call.url.startsWith(VIEW)) return json(VIDEO_RESULT)
    })
    const report = await instance.probe()
    expect(report.egress).toMatchObject({ ok: true, ip: '104.21.5.9', region: '日本 东京都 东京' })
    expect(report.boot).toMatchObject({ ok: true, keys: true, buvid: true })
    expect(report.search).toMatchObject({ ok: true, count: 1, path: 'wbi/search/type' })
    expect(report.view).toMatchObject({ ok: true, title: '【4K】Never Gonna Give You Up - Rick Astley' })
    for (const step of [report.egress, report.boot, report.search, report.view]) expect(typeof step.ms).toBe('number')
  })

  it('哪一步断了就记在哪一步，后面的照常测，不受冷却影响', async () => {
    const { instance } = setup((call) => {
      if (call.url === ZONE) return blocked412()
      if (call.url === NAV) return nav()
      if (call.url === SPI) return spi()
      if (call.url.startsWith(SIGNED) || call.url.startsWith(ALL)) return blocked412()
      if (call.url.startsWith(VIEW)) return json(VIDEO_RESULT)
    })
    const report = await instance.probe()
    expect(report.egress.ok).toBe(false)
    expect(report.egress.error).toContain('412')
    expect(report.search).toMatchObject({ ok: false })
    expect(String(report.search.error)).toContain('412')
    expect(report.view.ok).toBe(true)
  })
})

describe('parseCookie', () => {
  it('请求头格式（Cookie 编辑器里的 Header String）', () => {
    expect(parseCookie('SESSDATA=abc%2C123; bili_jct=xyz; DedeUserID=42')).toEqual([
      ['SESSDATA', 'abc%2C123'],
      ['bili_jct', 'xyz'],
      ['DedeUserID', '42'],
    ])
    expect(parseCookie('  SESSDATA=abc  ')).toEqual([['SESSDATA', 'abc']])
    expect(parseCookie('')).toEqual([])
  })

  it('Cookie 编辑器导出的 JSON：数组或对象都行', () => {
    expect(
      parseCookie('[{"domain":".bilibili.com","name":"SESSDATA","value":"abc","httpOnly":true},{"name":"bili_jct","value":"xyz"}]'),
    ).toEqual([['SESSDATA', 'abc'], ['bili_jct', 'xyz']])
    expect(parseCookie('{"SESSDATA":"abc","DedeUserID":42}')).toEqual([['SESSDATA', 'abc'], ['DedeUserID', '42']])
  })

  it('Netscape 文件：HttpOnly 的行以 #HttpOnly_ 开头，不能当注释滤掉', () => {
    const netscape = [
      '# Netscape HTTP Cookie File',
      '#HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t1919991199\tSESSDATA\tabc%2C123',
      '.bilibili.com\tTRUE\t/\tFALSE\t1919991199\tbili_jct\txyz',
    ].join('\n')
    expect(parseCookie(netscape)).toEqual([['SESSDATA', 'abc%2C123'], ['bili_jct', 'xyz']])
  })

  it('长得像 JSON 但解不动 → 当作没填，不把乱码当 Cookie 发出去', () => {
    expect(parseCookie('[{"name": "SESSDATA", ')).toEqual([])
  })
})

describe('BiliError', () => {
  it('带业务码', () => {
    const err = new BiliError(-412, '请求被拦截')
    expect(err).toBeInstanceOf(Error)
    expect(err.code).toBe(-412)
    expect(err.message).toBe('B 站接口 code=-412：请求被拦截')
  })
})
