import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BrowserBusyError,
  BrowserConnectionError,
  BrowserPool,
  chromeUserAgent,
  naturalUserAgent,
  openBrowserPage,
  type BrowserBinding,
  type CdpSocket,
  type JsonPage,
} from './browser.js'
import type { SessionRow, SessionStore } from './store.js'

interface Command {
  id: number
  sessionId?: string
  method: string
  params: Record<string, unknown>
}

/** 返回 undefined = 回一个空结果；返回对象 = 以它为结果回包；返回 false = 不回 */
type Script = (command: Command, socket: FakeSocket) => Record<string, unknown> | false | undefined

/** 假的调试通道：记下收到的指令，按剧本应答 */
class FakeSocket implements CdpSocket {
  accepted = false
  closeCode: number | undefined
  readonly sent: Command[] = []
  script: Script = () => undefined
  private readonly listeners = new Map<string, Array<(event: { data?: unknown }) => void>>()

  accept(): void {
    this.accepted = true
  }

  send(message: string): void {
    const command = JSON.parse(message) as Command
    this.sent.push(command)
    const reply = this.script(command, this)
    if (reply !== false) this.emit({ id: command.id, result: reply ?? {} })
  }

  close(code = 1000): void {
    this.closeCode = code
  }

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  /** 浏览器那边发来一条消息（指令的回包或事件） */
  emit(message: Record<string, unknown>): void {
    for (const listener of this.listeners.get('message') ?? []) listener({ data: JSON.stringify(message) })
  }

  fire(type: 'close' | 'error'): void {
    for (const listener of this.listeners.get(type) ?? []) listener({})
  }

  methods(): string[] {
    return this.sent.map((command) => command.method)
  }
}

/** 启动阶段那几条指令的标准应答 */
const bootReplies: Record<string, (command: Command) => Record<string, unknown>> = {
  'Target.createTarget': () => ({ targetId: 'page-target' }),
  'Target.attachToTarget': () => ({ sessionId: 'page-session' }),
  'Browser.getVersion': () => ({
    product: 'Chrome/152.0.7977.64',
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/152.0.0.0 Safari/537.36',
  }),
}

/** 假的 Browser Run 绑定：申请会话给一个固定的 id，升级请求交出那条假通道 */
function fakeBrowser(options: { acquire?: () => Response } = {}) {
  const socket = new FakeSocket()
  const calls: string[] = []
  const binding: BrowserBinding = {
    async fetch(input, init) {
      const url = new URL(input)
      calls.push(`${init?.method ?? 'GET'} ${url.pathname}`)
      if (init?.method === 'POST' && url.pathname === '/v1/devtools/browser') return options.acquire ? options.acquire() : Response.json({ sessionId: 'sess-1' })
      if (init?.headers?.Upgrade === 'websocket' && url.pathname === '/v1/devtools/browser/sess-1') {
        // 真实的升级响应是 101，但 Fetch 的 Response 构造器只认 200~599；实现里也不看这个状态码，只看有没有 webSocket
        const response = new Response(null, { status: 200 })
        Object.defineProperty(response, 'webSocket', { value: socket })
        return response
      }
      return new Response('nope', { status: 404 })
    },
  }
  /** 默认剧本：启动指令按标准答，其余回空结果；用例可以往上叠自己的 */
  const use = (script: Script): void => {
    socket.script = (command, sock) => script(command, sock) ?? bootReplies[command.method]?.(command)
  }
  return { binding, calls, socket, use }
}

const page = (sessionId = 'page-session') => ({ sessionId })

afterEach(() => {
  vi.useRealTimers()
})

describe('启动序列', () => {
  it('申请会话 → 升级通道 → 建空白页贴上去 → 设 UA → 开网络事件', async () => {
    const browser = fakeBrowser()
    browser.use(() => undefined)
    const opened = await openBrowserPage(browser.binding)
    expect(opened).toBeDefined()

    expect(browser.calls).toEqual(['POST /v1/devtools/browser', 'GET /v1/devtools/browser/sess-1'])
    expect(browser.socket.accepted).toBe(true)
    expect(browser.socket.methods()).toEqual([
      'Target.createTarget',
      'Target.attachToTarget',
      'Browser.getVersion',
      'Emulation.setUserAgentOverride',
      'Network.enable',
    ])
    expect(browser.socket.sent[0]!.params).toEqual({ url: 'about:blank' })
    expect(browser.socket.sent[1]!.params).toEqual({ targetId: 'page-target', flatten: true })
    // 之后发给页面的指令都带着页面会话 id
    expect(browser.socket.sent.slice(3).every((command) => command.sessionId === 'page-session')).toBe(true)
  })

  it('默认 UA 用浏览器自己报的那串，但抹掉 Headless 字样', async () => {
    const browser = fakeBrowser()
    browser.use(() => undefined)
    await openBrowserPage(browser.binding)
    expect(browser.socket.sent[3]!.params).toEqual({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
    })
  })

  it('用户自己填了 UA 就用用户的', async () => {
    const browser = fakeBrowser()
    browser.use(() => undefined)
    await openBrowserPage(browser.binding, 'MyBot/1.0')
    expect(browser.socket.sent[3]!.params).toEqual({ userAgent: 'MyBot/1.0' })
  })

  it('申请会话被拒：把状态码和正文带出来，不去升级通道', async () => {
    const browser = fakeBrowser({ acquire: () => new Response('internal error', { status: 500 }) })
    await expect(openBrowserPage(browser.binding)).rejects.toThrow('申请浏览器会话失败：HTTP 500 internal error')
    expect(browser.calls).toEqual(['POST /v1/devtools/browser'])
  })

  it('申请会话撞上限流：服务端说等几秒、等得起就等一次再试', async () => {
    vi.useFakeTimers()
    let attempts = 0
    const browser = fakeBrowser({
      acquire: () => {
        attempts++
        return attempts === 1 ? new Response('Rate limit exceeded', { status: 429, headers: { 'Retry-After': '4' } }) : Response.json({ sessionId: 'sess-1' })
      },
    })
    browser.use(() => undefined)
    const opening = openBrowserPage(browser.binding)
    const outcome = opening.then(
      () => 'opened',
      (err: Error) => err.message,
    )
    await vi.advanceTimersByTimeAsync(3_999)
    expect(attempts).toBe(1)
    await vi.advanceTimersByTimeAsync(2)
    expect(attempts).toBe(2)
    expect(await outcome).toBe('opened')
    expect(browser.socket.accepted).toBe(true)
  })

  it('要等太久就不干等；今天的额度用完了单独说明', async () => {
    const slow = fakeBrowser({ acquire: () => new Response('Rate limit exceeded', { status: 429, headers: { 'Retry-After': '30' } }) })
    await expect(openBrowserPage(slow.binding)).rejects.toMatchObject({ name: 'BrowserBusyError', message: '新开浏览器太频繁，30 秒后才可以', retryAfterSeconds: 30 })
    expect(slow.calls).toHaveLength(1)

    const quota = fakeBrowser({ acquire: () => new Response('Browser time limit exceeded for today', { status: 429 }) })
    await expect(openBrowserPage(quota.binding)).rejects.toMatchObject({ name: 'BrowserBusyError', message: '今天的 Browser Rendering 时长额度用完了，明天再试' })

    const unknown = fakeBrowser({ acquire: () => new Response('Rate limit exceeded', { status: 429 }) })
    await expect(openBrowserPage(unknown.binding)).rejects.toMatchObject({ name: 'BrowserBusyError', message: '新开浏览器太频繁，稍后再试', retryAfterSeconds: null })
  })

  it('启动到一半出错：会话照样关掉，不留占额度的浏览器', async () => {
    const browser = fakeBrowser()
    browser.use((command) => (command.method === 'Target.attachToTarget' ? {} : undefined))
    await expect(openBrowserPage(browser.binding)).rejects.toThrow('贴不到浏览器页面上')
    expect(browser.socket.methods()).toContain('Browser.close')
    expect(browser.socket.closeCode).toBe(1000)
  })
})

describe('种 Cookie', () => {
  it('一条一个 Network.setCookie，域是 .bilibili.com', async () => {
    const browser = fakeBrowser()
    browser.use(() => undefined)
    const opened = await openBrowserPage(browser.binding)
    await opened.setCookies([
      ['buvid3', 'abc'],
      ['SESSDATA', 'xyz'],
    ])
    const cookies = browser.socket.sent.filter((command) => command.method === 'Network.setCookie')
    expect(cookies.map((command) => command.params)).toEqual([
      { name: 'buvid3', value: 'abc', domain: '.bilibili.com', path: '/' },
      { name: 'SESSDATA', value: 'xyz', domain: '.bilibili.com', path: '/' },
    ])
  })

  it('浏览器拒收：错误信息里带上 code', async () => {
    const browser = fakeBrowser()
    browser.use((command, socket) => {
      if (command.method !== 'Network.setCookie') return undefined
      socket.emit({ id: command.id, error: { code: -32000, message: 'Invalid cookie fields' } })
      return false
    })
    const opened = await openBrowserPage(browser.binding)
    await expect(opened.setCookies([['buvid3', '']])).rejects.toThrow('Invalid cookie fields（code -32000）')
  })
})

describe('打开地址', () => {
  function openScript(overrides: Script = () => undefined): Script {
    return (command, socket) => {
      const custom = overrides(command, socket)
      if (custom !== undefined) return custom
      if (command.method === 'Page.navigate') {
        // 页面很快：状态码事件和 load 事件比 Page.navigate 的回包还早到
        socket.emit({ ...page(), method: 'Network.responseReceived', params: { type: 'Document', response: { status: 200 } } })
        socket.emit({ ...page(), method: 'Page.loadEventFired', params: { timestamp: 1 } })
        return { frameId: 'frame-1' }
      }
      if (command.method === 'Runtime.evaluate') return { result: { type: 'string', value: '{"code":0,"data":{}}' } }
      return undefined
    }
  }

  it('开 Page → 导航 → 等到 load → 读页面文字；状态码取自主文档响应', async () => {
    const browser = fakeBrowser()
    browser.use(openScript())
    const opened = await openBrowserPage(browser.binding)
    expect(await opened.open('https://api.bilibili.com/x/web-interface/zone')).toEqual({ status: 200, text: '{"code":0,"data":{}}' })
    expect(browser.socket.methods().slice(5)).toEqual(['Page.enable', 'Page.navigate', 'Runtime.evaluate'])
    expect(browser.socket.sent.at(-2)!.params).toEqual({ url: 'https://api.bilibili.com/x/web-interface/zone' })
  })

  it('重定向：取最后一个主文档响应的状态码', async () => {
    const browser = fakeBrowser()
    browser.use(
      openScript((command, socket) => {
        if (command.method !== 'Page.navigate') return undefined
        socket.emit({ ...page(), method: 'Network.responseReceived', params: { type: 'Document', response: { status: 302 } } })
        socket.emit({ ...page(), method: 'Network.responseReceived', params: { type: 'Image', response: { status: 200 } } })
        socket.emit({ ...page(), method: 'Network.responseReceived', params: { type: 'Document', response: { status: 412 } } })
        socket.emit({ ...page(), method: 'Page.loadEventFired', params: {} })
        return { frameId: 'frame-1' }
      }),
    )
    const opened = await openBrowserPage(browser.binding)
    expect((await opened.open('https://b23.tv/abc')).status).toBe(412)
  })

  it('导航本身失败：带着浏览器给的原因抛出去', async () => {
    const browser = fakeBrowser()
    browser.use(openScript((command) => (command.method === 'Page.navigate' ? { frameId: 'f', errorText: 'net::ERR_NAME_NOT_RESOLVED' } : undefined)))
    const opened = await openBrowserPage(browser.binding)
    await expect(opened.open('https://nope.invalid/')).rejects.toThrow('打不开 https://nope.invalid/：net::ERR_NAME_NOT_RESOLVED')
  })

  it('页面上的脚本抛了异常：说清楚，不当成空文字', async () => {
    const browser = fakeBrowser()
    browser.use(openScript((command) =>
      command.method === 'Runtime.evaluate' ? { result: {}, exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: boom' } } } : undefined,
    ))
    const opened = await openBrowserPage(browser.binding)
    await expect(opened.open('https://api.bilibili.com/')).rejects.toThrow('在页面上读文字失败：TypeError: boom')
  })

  it('load 事件一直不来：到点就超时', async () => {
    vi.useFakeTimers()
    const browser = fakeBrowser()
    browser.use((command) => (command.method === 'Page.navigate' ? { frameId: 'frame-1' } : undefined))
    const opened = await openBrowserPage(browser.binding)
    const pending = opened.open('https://slow.example/')
    const outcome = pending.then(
      () => 'resolved',
      (err: Error) => err.message,
    )
    await vi.advanceTimersByTimeAsync(15_001)
    expect(await outcome).toBe('等 Page.loadEventFired 等了 15 秒')
    // 导航失败后「等 load」的监听已经收掉，不会拖到下一次打开
    expect(browser.socket.sent.filter((command) => command.method === 'Runtime.evaluate')).toHaveLength(0)
  })
})

describe('关闭', () => {
  it('shutdown：让浏览器自己退出，再断通道；重复调用不加戏', async () => {
    const browser = fakeBrowser()
    browser.use(() => undefined)
    const opened = await openBrowserPage(browser.binding)
    await opened.shutdown()
    await opened.shutdown()
    expect(browser.socket.methods().at(-1)).toBe('Browser.close')
    expect(browser.socket.sent.filter((command) => command.method === 'Browser.close')).toHaveLength(1)
    expect(browser.socket.closeCode).toBe(1000)
  })

  it('close：只断自己这条通道，浏览器留着（别的 isolate 可能正在用）', async () => {
    const browser = fakeBrowser()
    browser.use(() => undefined)
    const opened = await openBrowserPage(browser.binding)
    await opened.close()
    expect(browser.socket.sent.some((command) => command.method === 'Browser.close')).toBe(false)
    expect(browser.socket.closeCode).toBe(1000)
  })

  it('浏览器不回 Browser.close：照样把通道断掉', async () => {
    vi.useFakeTimers()
    const browser = fakeBrowser()
    browser.use((command) => (command.method === 'Browser.close' ? false : undefined))
    const opened = await openBrowserPage(browser.binding)
    // 期望先挂上：5 秒后那次拒绝不能变成没人接的 rejection
    const closing = expect(opened.shutdown()).rejects.toThrow('Browser.close 等了 5 秒没回')
    await vi.advanceTimersByTimeAsync(5_001)
    await closing
    expect(browser.socket.closeCode).toBe(1000)
  })

  it('通道半路断了：在等的指令全部失败，之后的指令直接失败', async () => {
    const browser = fakeBrowser()
    browser.use((command) => (command.method === 'Page.enable' ? false : undefined))
    const opened = await openBrowserPage(browser.binding)
    const pending = opened.open('https://api.bilibili.com/')
    browser.socket.fire('close')
    await expect(pending).rejects.toThrow('和浏览器的连接断了')
    await expect(opened.setCookies([['a', 'b']])).rejects.toThrow('和浏览器的连接断了')
  })
})

describe('会话池 BrowserPool', () => {
  class FakePage implements JsonPage {
    closes = 0
    shuts = 0
    broken = false

    constructor(readonly id: string) {}

    async open(): Promise<{ status: number; text: string }> {
      if (this.broken) throw new BrowserConnectionError('和浏览器的连接断了')
      return { status: 200, text: '{}' }
    }

    async setCookies(): Promise<void> {}

    async close(): Promise<void> {
      this.closes++
    }

    async shutdown(): Promise<void> {
      this.shuts++
    }
  }

  interface PoolSetup {
    idleMs: number
    launch?: () => Promise<JsonPage>
    join?: (sessionId: string) => Promise<JsonPage>
    store?: SessionStore | Promise<SessionStore | null> | null
  }

  function makePool(setup: PoolSetup) {
    const launched: FakePage[] = []
    const adopted: FakePage[] = []
    const joined: string[] = []
    const held: Promise<unknown>[] = []
    const pool = new BrowserPool({
      idleMs: setup.idleMs,
      hold: (task) => held.push(task),
      store: setup.store ?? null,
      launch: async () => {
        const page = (await setup.launch?.()) ?? new FakePage(`launched-${launched.length + 1}`)
        launched.push(page as FakePage)
        return { sessionId: `sess-${launched.length}`, page }
      },
      join: async (sessionId) => {
        joined.push(sessionId)
        const page = (await setup.join?.(sessionId)) ?? new FakePage(`joined-${adopted.length + 1}`)
        adopted.push(page as FakePage)
        return page
      },
    })
    return { pool, launched, adopted, joined, held }
  }

  /** 内存版的登记处：一行数据，四个动作，和 D1 里那套语义一致 */
  function fakeStore(initial: SessionRow | null = null) {
    const store: SessionStore & { row: SessionRow | null } = {
      row: initial,
      load: async () => store.row,
      save: async (row) => {
        store.row = row
      },
      touch: async (sessionId, usedAt) => {
        if (store.row?.sessionId !== sessionId) return false
        store.row = { sessionId, usedAt }
        return true
      },
      remove: async (sessionId, usedBefore) => {
        if (store.row?.sessionId !== sessionId) return false
        if (usedBefore !== undefined && store.row.usedAt > usedBefore) return false
        store.row = null
        return true
      },
    }
    return store
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })

  // ---------- 没有 D1：只在这条消息里复用 ----------

  it('用完后留够空闲时间才关；关了之后再用就重新开一个', async () => {
    const { pool, launched, held } = makePool({ idleMs: 20_000 })
    const page = await pool.acquire()
    expect(launched).toHaveLength(1)
    expect(pool.alive).toBe(true)

    await page.close()
    expect(held).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(19_999)
    expect(launched[0]!.shuts).toBe(0)
    await vi.advanceTimersByTimeAsync(2)
    expect(launched[0]!.shuts).toBe(1)
    expect(pool.alive).toBe(false)

    await (await pool.acquire()).close()
    expect(launched).toHaveLength(2)
  })

  it('空闲期间又被用上：复用同一个，并且从这次用完开始重新计', async () => {
    const { pool, launched, held } = makePool({ idleMs: 20_000 })
    const first = await pool.acquire()
    await first.close()
    await vi.advanceTimersByTimeAsync(5_000)

    const second = await pool.acquire()
    expect(launched).toHaveLength(1)
    await second.close()
    expect(held).toHaveLength(2)
    // 第一次排的「第 20 秒关」已经作废：到了第 20 秒不该关
    await vi.advanceTimersByTimeAsync(14_999)
    expect(launched[0]!.shuts).toBe(0)
    await vi.advanceTimersByTimeAsync(3)
    expect(launched[0]!.shuts).toBe(0)
    // 从第 5 秒用完时重新计 20 秒：第 25 秒才关
    await vi.advanceTimersByTimeAsync(4_998)
    expect(launched[0]!.shuts).toBe(1)
    expect(pool.alive).toBe(false)
  })

  it('空闲设成 0：用完立刻关', async () => {
    const { pool, launched, held } = makePool({ idleMs: 0 })
    await (await pool.acquire()).close()
    expect(launched[0]!.shuts).toBe(1)
    expect(held).toHaveLength(0)
    expect(pool.alive).toBe(false)
  })

  it('同时来好几个调用：一个用完才轮到下一个，全程只开一个浏览器', async () => {
    const { pool, launched } = makePool({ idleMs: 20_000 })
    const first = await pool.acquire()
    let secondDone = false
    const second = pool.acquire().then((page) => {
      secondDone = true
      return page
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(secondDone).toBe(false)

    await first.close()
    const page = await second
    expect(launched).toHaveLength(1)
    await page.close()
  })

  it('有人借了不还：到点自动放行，后面的人不至于卡死', async () => {
    const { pool, launched } = makePool({ idleMs: 20_000 })
    await pool.acquire()
    const pending = pool.acquire()
    await vi.advanceTimersByTimeAsync(60_000)
    await (await pending).close()
    expect(launched).toHaveLength(1)
  })

  it('通道断了：把手里这份丢掉，下次用时重新开', async () => {
    const { pool, launched } = makePool({ idleMs: 20_000 })
    const page = await pool.acquire()
    launched[0]!.broken = true
    await expect(page.open('https://a')).rejects.toThrow('和浏览器的连接断了')
    expect(pool.alive).toBe(false)
    expect(launched[0]!.closes).toBe(1)

    const fresh = await pool.acquire()
    expect(launched).toHaveLength(2)
    expect(await fresh.open('https://a')).toEqual({ status: 200, text: '{}' })
  })

  it('新开失败不卡死：下次还会再试', async () => {
    let failNext = true
    const { pool, launched } = makePool({
      idleMs: 0,
      launch: async () => {
        if (failNext) {
          failNext = false
          throw new BrowserBusyError('新开浏览器太频繁，稍后再试', null)
        }
        return new FakePage('retry')
      },
    })
    await expect(pool.acquire()).rejects.toThrow('新开浏览器太频繁')
    expect(pool.alive).toBe(false)

    const page = await pool.acquire()
    expect(await page.open('https://a')).toEqual({ status: 200, text: '{}' })
    await page.close()
    expect(launched[0]!.shuts).toBe(1)
  })

  // ---------- 有 D1：各条消息之间共用一个浏览器 ----------

  it('D1 里登记着别的消息开好的会话：接上去用，不自己新开；闲置够了才由自己关掉', async () => {
    const store = fakeStore({ sessionId: 'theirs', usedAt: 0 })
    const { pool, launched, adopted, held } = makePool({ idleMs: 20_000, store })
    const page = await pool.acquire()
    expect(adopted.map((item) => item.id)).toEqual(['joined-1'])
    expect(launched).toHaveLength(0)
    expect(pool.source).toBe('adopted')
    // 接上了先报个到
    expect(store.row).toEqual({ sessionId: 'theirs', usedAt: Date.now() })

    await page.close()
    expect(held).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(19_999)
    expect(adopted[0]!.shuts).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    // 闲置够了：那一行删掉（等于认领了「关浏览器」这件事），浏览器关掉
    expect(store.row).toBeNull()
    expect(adopted[0]!.shuts).toBe(1)
    expect(pool.alive).toBe(false)
  })

  it('同一条消息里再用：复用手里那条通道，但每次都先报到', async () => {
    const store = fakeStore({ sessionId: 'theirs', usedAt: 0 })
    const { pool, adopted } = makePool({ idleMs: 20_000, store })
    await (await pool.acquire()).close()
    await vi.advanceTimersByTimeAsync(10_000)
    const reusedAt = Date.now()
    await (await pool.acquire()).close()
    expect(adopted).toHaveLength(1)
    expect(store.row).toEqual({ sessionId: 'theirs', usedAt: reusedAt })
    // 不报到的话，第一次排的清扫到第 20 秒就会把正在用的浏览器关掉
    await vi.advanceTimersByTimeAsync(9_999)
    expect(adopted[0]!.shuts).toBe(0)
    await vi.advanceTimersByTimeAsync(10_001)
    expect(adopted[0]!.shuts).toBe(1)
  })

  it('登记着的会话已经没了：把那一行清掉，自己新开并登记上', async () => {
    const store = fakeStore({ sessionId: 'gone', usedAt: 5 })
    const { pool, launched, adopted } = makePool({
      idleMs: 20_000,
      store,
      join: async () => {
        throw new Error('连不上浏览器会话：HTTP 404')
      },
    })
    await pool.acquire()
    expect(pool.source).toBe('launched')
    expect(adopted).toHaveLength(0)
    expect(launched).toHaveLength(1)
    expect(store.row).toEqual({ sessionId: 'sess-1', usedAt: Date.now() })
  })

  it('新开撞上限流：等一下再看 D1，接上别的消息刚登记的会话', async () => {
    const store = fakeStore(null)
    const { pool, launched, adopted } = makePool({
      idleMs: 20_000,
      store,
      launch: async () => {
        throw new BrowserBusyError('新开浏览器太频繁，20 秒后才可以', 20)
      },
    })
    const pending = pool.acquire()
    await vi.advanceTimersByTimeAsync(0)
    // 另一条消息这时候才登记上（它从申请到登记之间差一次接通道的工夫）
    store.row = { sessionId: 'theirs', usedAt: Date.now() }
    let done = false
    void pending.then(() => {
      done = true
    })
    await vi.advanceTimersByTimeAsync(1_499)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(pool.source).toBe('adopted')
    expect(launched).toHaveLength(0)
    expect(adopted).toHaveLength(1)
  })

  it('等完还是没有：照实说被限流了', async () => {
    const { pool } = makePool({
      idleMs: 20_000,
      store: fakeStore(null),
      launch: async () => {
        throw new BrowserBusyError('新开浏览器太频繁，20 秒后才可以', 20)
      },
    })
    const pending = pool.acquire()
    const outcome = pending.then(
      () => 'ok',
      (err: Error) => err.message,
    )
    await vi.advanceTimersByTimeAsync(1_500)
    expect(await outcome).toBe('新开浏览器太频繁，20 秒后才可以')
  })

  it('接上了却报不了到（那一行刚被别人认领去关）：这次接入作废，改自己新开', async () => {
    const store = fakeStore({ sessionId: 'closing', usedAt: 0 })
    store.touch = async () => false
    const { pool, launched, adopted } = makePool({ idleMs: 20_000, store })
    await pool.acquire()
    expect(pool.source).toBe('launched')
    expect(adopted[0]!.closes).toBe(1)
    expect(adopted[0]!.shuts).toBe(0)
    expect(launched).toHaveLength(1)
  })

  it('到点时别的消息又用过这个浏览器：不关，留给用它的那个人', async () => {
    const store = fakeStore({ sessionId: 'theirs', usedAt: 0 })
    const { pool, adopted } = makePool({ idleMs: 20_000, store })
    await (await pool.acquire()).close()
    await vi.advanceTimersByTimeAsync(10_000)
    // 另一条消息（在别的 isolate 里）报了「我在用」
    const touchedAt = Date.now()
    store.row = { sessionId: 'theirs', usedAt: touchedAt }
    await vi.advanceTimersByTimeAsync(10_000)
    expect(adopted[0]!.shuts).toBe(0)
    expect(store.row).toEqual({ sessionId: 'theirs', usedAt: touchedAt })
  })

  it('有 D1 时「用完就关」最少也留 5 秒：别的消息可能正用着这个浏览器', async () => {
    const { pool, launched } = makePool({ idleMs: 0, store: fakeStore(null) })
    await (await pool.acquire()).close()
    expect(launched[0]!.shuts).toBe(0)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(launched[0]!.shuts).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(launched[0]!.shuts).toBe(1)
  })

  it('D1 用不了：退回只在这条消息里复用，空闲设 0 就是用完立刻关', async () => {
    const { pool, launched, held } = makePool({ idleMs: 0, store: Promise.resolve(null) })
    await (await pool.acquire()).close()
    expect(launched[0]!.shuts).toBe(1)
    expect(held).toHaveLength(0)
  })

  it('通道断了：D1 里那一行也清掉，别的消息不会白接一次', async () => {
    const store = fakeStore(null)
    const { pool, launched } = makePool({ idleMs: 20_000, store })
    const page = await pool.acquire()
    expect(store.row?.sessionId).toBe('sess-1')
    launched[0]!.broken = true
    await expect(page.open('https://a')).rejects.toThrow('和浏览器的连接断了')
    expect(store.row).toBeNull()
    expect(pool.alive).toBe(false)
  })
})

describe('UA 推导', () => {
  it('chromeUserAgent 跟着真实版本走，认不出就退回一个旧但不离谱的版本', () => {
    expect(chromeUserAgent('Chrome/152.0.7977.64')).toBe(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
    )
    expect(chromeUserAgent('')).toContain('Chrome/130.0.0.0')
  })

  it('naturalUserAgent：有浏览器自报的就用它（抹掉 Headless），没有就现拼', () => {
    expect(naturalUserAgent({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/152.0.0.0 Safari/537.36' })).toBe(
      'Mozilla/5.0 (X11; Linux x86_64) Chrome/152.0.0.0 Safari/537.36',
    )
    expect(naturalUserAgent({ product: 'Chrome/151.0.1.2' })).toContain('Chrome/151.0.0.0')
    expect(naturalUserAgent({})).not.toContain('Headless')
  })
})
