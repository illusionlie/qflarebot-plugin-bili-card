/**
 * 用 Cloudflare 的 Browser Rendering 打 B 站接口。
 *
 * 为什么非要绕道浏览器：B 站把从 Workers 里发出的请求整类拒了。2026-11-29 在真实出口上实测——
 * 从 Worker 里直接 fetch，api.bilibili.com 的任何接口、连 B 站首页都回 412，换 UA、带 Cookie、补整套浏览器头都没用；
 * 而同一账号的 Browser Rendering 出口同样是 Cloudflare 的 IP，却能通。（它具体认的是哪个请求头还是出口网段，没细分。）
 *
 * 怎么和浏览器说话：向绑定申请一个会话，升级出一条 WebSocket，之后走 Chrome 调试协议（CDP）。
 * 官方的 @cloudflare/puppeteer 做的也是这几步，但它的入口引用了 Node 内置模块，QFlareBot 的插件构建不许带；
 * 而这里用得上的指令只有七八条，犯不着为此拖一个通用浏览器自动化的库进来，就自己写了。
 *
 * 会话怎么管（BrowserPool）：不能每次调用都新开。免费版每 20 秒才许新开一个浏览器、每天只有 10 分钟时长。
 * 而且两条消息多半落在不同的 isolate 里（同一个机房也一样），只在自己内存里留着会话，等于每张卡片各开一个浏览器。
 * 所以开出来的会话登记到 D1（见 store.ts），后来的 isolate 接上去用；用完不马上关，留一小段空闲（默认 20 秒，
 * 正好够下一张卡片赶上来复用），到点由最后一个用的人关掉。没绑 D1 就退回只在本 isolate 里复用。
 */
import type { SessionRow, SessionStore } from './store.js'

/** 调用方只认这几个动作，测试里换成假的 */
export interface JsonPage {
  /** 打开一个返回 JSON 的地址，回状态码和页面上的文字 */
  open(url: string): Promise<{ status: number; text: string }>
  /** 给 .bilibili.com 种 Cookie */
  setCookies(pairs: ReadonlyArray<readonly [name: string, value: string]>): Promise<void>
  /** 我用完了：只断掉自己这条通道，浏览器还活着（别的 isolate 可能正在用） */
  close(): Promise<void>
  /** 关掉整个浏览器会话。管「空闲到点就关」的人用它 */
  shutdown(): Promise<void>
}

/** 打开一个页面；用完必须 close */
export type PageOpener = () => Promise<JsonPage>

/** Browser Run 绑定（插件上下文里的 ctx.browser）在这里只用得到 fetch：申请会话、升级 WebSocket 都走它 */
export interface BrowserBinding {
  fetch(input: string, init?: { method?: string; headers?: Record<string, string> }): Promise<Response>
}

/** 调试通道用的 WebSocket，只列用到的那几个动作，测试里好替 */
export interface CdpSocket {
  accept(): void
  send(message: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void
}

interface CdpMessage {
  id?: number
  sessionId?: string
  method?: string
  params?: Record<string, unknown>
  result?: Record<string, unknown>
  error?: { code?: number; message?: string }
}

type Params = Record<string, unknown>

/** 申请会话的路径。绑定只看路径，主机名随便填——官方包用的就是这个名字 */
const ACQUIRE_PATH = '/v1/devtools/browser'
const FAKE_HOST = 'https://fake.host'
/** 表明自己是哪个客户端；官方包在这一栏填 @cloudflare/puppeteer@版本号 */
const CLIENT = 'qflarebot-plugin-bili-card'
const COMMAND_TIMEOUT_MS = 20_000
const NAVIGATE_TIMEOUT_MS = 15_000
/**
 * 免费版每 20 秒才许新开一个浏览器，超了回 429 并在 Retry-After 里说要等多久。
 * 等一会儿就等（同一个 isolate 里其实等不到：空闲窗口留够了 20 秒；这是给多个 isolate 撞车准备的），太久就不干等了
 */
const MAX_LAUNCH_WAIT_MS = 10_000
/**
 * 接了 D1 时，「用完就关」最少也留这么久。别的 isolate 可能刚接上来正用着（一张卡片两三秒），
 * 这边一说用完就关，等于从人家脚下把浏览器抽走。留 5 秒，比每次空等 20 秒的限流便宜得多
 */
const MIN_SHARED_IDLE_MS = 5_000
/**
 * 服务端说「开得太频繁」时，先等这么久再去 D1 看一眼：别的 isolate 从「申请到会话」到「登记进 D1」之间，
 * 只差接通道那零点几秒
 */
const PEEK_AFTER_BUSY_MS = 1_500
/** 排队等前面那个人用完的上限。调用方用完都会 close，正常轮不到它；真有谁忘了，也不能把后面的人都卡死 */
const LEASE_LIMIT_MS = 60_000
/** 这段脚本在浏览器页面里执行。Chrome 把 JSON 响应的原文放进 <pre>；开了 JSON 查看器的版本前面会多几个字 */
const READ_TEXT = "document.querySelector('pre')?.textContent ?? document.documentElement.innerText"

const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 和浏览器的通道断了，或者浏览器半天不回话。这种页面留着也没用了，得换一个 */
export class BrowserConnectionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BrowserConnectionError'
  }
}

/** 浏览器服务这边不给开：新开得太频繁，或者今天的时长额度用完了 */
export class BrowserBusyError extends Error {
  /** 服务端要求再等几秒；拿不到就是 null */
  readonly retryAfterSeconds: number | null

  constructor(message: string, retryAfterSeconds: number | null) {
    super(message)
    this.name = 'BrowserBusyError'
    this.retryAfterSeconds = retryAfterSeconds
  }
}

/** 一串像桌面版 Chrome 的 UA，版本号跟着真实的浏览器走（Browser.getVersion 的 product 形如 `Chrome/152.0.7977.64`） */
export function chromeUserAgent(product: string): string {
  const major = /Chrome\/(\d+)/.exec(product)?.[1] ?? '130'
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
}

/**
 * 浏览器自己报的 UA 最可信（平台、版本都对得上），但无头模式会在里面写 HeadlessChrome，
 * 等于把「我是自动化脚本」写在脑门上，换成普通的 Chrome
 */
export function naturalUserAgent(version: Params): string {
  const reported = str(version.userAgent)
  return reported ? reported.replace('HeadlessChrome/', 'Chrome/') : chromeUserAgent(str(version.product))
}

/** Retry-After 可能是「再等几秒」，也可能是一个 HTTP 日期 */
function retryAfterSeconds(value: string | null): number | null {
  if (value === null || value.trim() === '') return null
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(0, seconds)
  const at = Date.parse(value)
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - Date.now()) / 1000))
}

/** 申请一个全新的浏览器会话，返回会话 id。撞上限流时会按 Retry-After 等一次 */
export async function acquireSession(endpoint: BrowserBinding): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const response = await endpoint.fetch(`${FAKE_HOST}${ACQUIRE_PATH}`, { method: 'POST', headers: { 'cf-brapi-client': CLIENT } })
    if (response.status === 200) {
      const sessionId = str((await response.json() as { sessionId?: unknown }).sessionId)
      if (sessionId) return sessionId
      throw new Error('申请浏览器会话失败：返回里没有 sessionId')
    }
    const text = (await response.text()).slice(0, 200)
    if (response.status !== 429) throw new Error(`申请浏览器会话失败：HTTP ${response.status} ${text}`)

    const wait = retryAfterSeconds(response.headers.get('retry-after'))
    if (attempt === 0 && wait !== null && wait * 1000 <= MAX_LAUNCH_WAIT_MS) {
      await sleep(wait * 1000)
      continue
    }
    if (/limit exceeded for today/i.test(text)) throw new BrowserBusyError('今天的 Browser Rendering 时长额度用完了，明天再试', wait)
    throw new BrowserBusyError(wait === null ? '新开浏览器太频繁，稍后再试' : `新开浏览器太频繁，${wait} 秒后才可以`, wait)
  }
}

interface Watcher {
  sessionId?: string
  method: string
  hit: (params: Params) => void
}

/** 调试通道上的请求编号、回包和事件分发 */
class Cdp {
  private nextId = 1
  private readonly pending = new Map<number, (err: Error | null, result?: Params) => void>()
  private readonly watchers = new Set<Watcher>()
  private broken: BrowserConnectionError | null = null

  constructor(private readonly socket: CdpSocket) {
    socket.addEventListener('message', (event) => this.dispatch(event.data))
    socket.addEventListener('close', () => this.drop('和浏览器的连接断了'))
    socket.addEventListener('error', () => this.drop('和浏览器的连接出错'))
  }

  /** 发一条指令，等它带着同一个编号回来。浏览器拒绝这条指令是普通错误；通道断了、迟迟不回才是连接问题 */
  send(sessionId: string | undefined, method: string, params: Params = {}, timeoutMs = COMMAND_TIMEOUT_MS): Promise<Params> {
    if (this.broken) return Promise.reject(this.broken)
    const id = this.nextId++
    return new Promise<Params>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new BrowserConnectionError(`${method} 等了 ${Math.round(timeoutMs / 1000)} 秒没回`))
      }, timeoutMs)
      // settle 自己会清掉定时器
      this.pending.set(id, (err, result) => {
        clearTimeout(timer)
        if (err) reject(err)
        else resolve(result ?? {})
      })
      try {
        this.socket.send(JSON.stringify({ id, ...(sessionId ? { sessionId } : {}), method, params }))
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(new BrowserConnectionError(`发不出 ${method}：${String(err)}`))
      }
    })
  }

  /** 盯一个事件，返回取消盯的函数 */
  on(sessionId: string, method: string, hit: (params: Params) => void): () => void {
    const watcher: Watcher = { sessionId, method, hit }
    this.watchers.add(watcher)
    return () => this.watchers.delete(watcher)
  }

  /**
   * 等一个事件。要在触发它的指令发出去**之前**登记——页面快的话，事件比那条指令的回包还早到。
   * 用完要 cancel：导航半路失败时把它收掉，别留一个空等到超时的定时器。
   * 超时会 reject；但没人等它的时候超时不能变成未处理的 rejection，所以先给它挂一个空的 catch。
   */
  waitFor(sessionId: string, method: string, timeoutMs: number): { promise: Promise<void>; cancel: () => void } {
    let stop = (): void => undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const promise = new Promise<void>((resolve, reject) => {
      stop = this.on(sessionId, method, () => {
        cancel()
        resolve()
      })
      timer = setTimeout(() => {
        stop()
        reject(new BrowserConnectionError(`等 ${method} 等了 ${Math.round(timeoutMs / 1000)} 秒`))
      }, timeoutMs)
    })
    const cancel = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      stop()
    }
    promise.catch(() => undefined)
    return { promise, cancel }
  }

  /** 通道要关了：在等的指令全部结掉，别留着定时器 */
  forget(reason: string): void {
    this.drop(reason)
  }

  private drop(reason: string): void {
    this.broken = new BrowserConnectionError(reason)
    for (const settle of this.pending.values()) settle(this.broken)
    this.pending.clear()
    this.watchers.clear()
  }

  private dispatch(raw: unknown): void {
    if (typeof raw !== 'string') return
    let message: CdpMessage
    try {
      message = JSON.parse(raw) as CdpMessage
    } catch {
      return
    }
    if (message.id !== undefined) {
      const settle = this.pending.get(message.id)
      if (!settle) return
      this.pending.delete(message.id)
      if (message.error) {
        const detail = message.error.message ?? '浏览器拒绝了这条指令'
        settle(new Error(message.error.code === undefined ? detail : `${detail}（code ${message.error.code}）`))
      } else {
        settle(null, message.result)
      }
      return
    }
    for (const watcher of this.watchers) {
      if (watcher.method === message.method && (watcher.sessionId === undefined || watcher.sessionId === message.sessionId)) {
        watcher.hit(message.params ?? {})
      }
    }
  }
}

/** 在页面里跑一段脚本，取它返回的字符串 */
async function readText(cdp: Cdp, page: string): Promise<string> {
  const result = await cdp.send(page, 'Runtime.evaluate', { expression: READ_TEXT, returnByValue: true })
  const exception = result.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined
  if (exception) throw new Error(`在页面上读文字失败：${exception.exception?.description ?? exception.text ?? '未知错误'}`)
  const value = (result.result as { value?: unknown } | undefined)?.value
  return typeof value === 'string' ? value : ''
}

/** 一次新开的结果：会话 id（登记到 D1，别的 isolate 凭它接上来）和包好的页面 */
export interface BrowserSession {
  sessionId: string
  page: JsonPage
}

/** 新开一个浏览器会话并接上。binding 是插件上下文里的 ctx.browser。一般不直接调它，交给 BrowserPool 管 */
export async function launchSession(binding: unknown, userAgent = ''): Promise<BrowserSession> {
  const endpoint = asBinding(binding)
  const sessionId = await acquireSession(endpoint)
  return { sessionId, page: await connectSession(endpoint, sessionId, userAgent, true) }
}

/** 新开一个浏览器会话并接上，只回页面 */
export async function openBrowserPage(binding: unknown, userAgent = ''): Promise<JsonPage> {
  return (await launchSession(binding, userAgent)).page
}

function asBinding(binding: unknown): BrowserBinding {
  const endpoint = binding as BrowserBinding | undefined
  if (!endpoint || typeof endpoint.fetch !== 'function') throw new Error('没有可用的 Browser Run 绑定')
  return endpoint
}

/**
 * 接上一个会话（刚申请的，或者别的 isolate 开好、登记在 D1 里的），包成 JsonPage。
 * close 只断自己这条通道，浏览器留给别人用；要把浏览器关掉得明说 shutdown。
 * fresh：这个会话是不是刚为自己申请的。是的话，万一启动到一半失败，顺手把浏览器关掉——
 * 没人再接它了，留着只是白占时长（接别人的会话失败就只断通道：别人可能正用着）
 */
export async function connectSession(binding: unknown, sessionId: string, userAgent = '', fresh = false): Promise<JsonPage> {
  const endpoint = asBinding(binding)

  // 升级出一条调试通道
  const upgraded = await endpoint.fetch(`${FAKE_HOST}${ACQUIRE_PATH}/${encodeURIComponent(sessionId)}`, {
    headers: { Upgrade: 'websocket', 'cf-brapi-client': CLIENT },
  })
  const socket = (upgraded.webSocket ?? undefined) as CdpSocket | undefined
  if (!socket) throw new Error(`连不上浏览器会话：HTTP ${upgraded.status} ${(await upgraded.text()).slice(0, 200)}`)
  socket.accept()
  const cdp = new Cdp(socket)

  let disconnected = false
  let shut = false
  const disconnect = async (): Promise<void> => {
    if (disconnected) return
    disconnected = true
    cdp.forget('和浏览器的连接已经关了')
    try {
      socket.close(1000, 'done')
    } catch {
      // 通道已经断了
    }
  }
  /** 让浏览器自己退出（会话就此释放），再断通道。浏览器不回话也照样断 */
  const shutdown = async (): Promise<void> => {
    if (shut) return
    shut = true
    try {
      await cdp.send(undefined, 'Browser.close', {}, 5_000)
    } finally {
      await disconnect()
    }
  }

  try {
    // 开一个空白页并贴上去：之后的指令都通过 page 这个会话 id 发给这一页
    const target = await cdp.send(undefined, 'Target.createTarget', { url: 'about:blank' })
    const attached = await cdp.send(undefined, 'Target.attachToTarget', { targetId: str(target.targetId), flatten: true })
    const page = str(attached.sessionId)
    if (!page) throw new Error('贴不到浏览器页面上')
    const version = await cdp.send(undefined, 'Browser.getVersion')
    await cdp.send(page, 'Emulation.setUserAgentOverride', { userAgent: userAgent || naturalUserAgent(version) })
    // 要靠网络事件拿主文档的状态码（页面上的脚本读不到它），导航之前就得开着
    await cdp.send(page, 'Network.enable')

    return {
      async setCookies(pairs) {
        for (const [name, value] of pairs) {
          const { success } = await cdp.send(page, 'Network.setCookie', { name, value, domain: '.bilibili.com', path: '/' })
          if (success === false) throw new Error(`Cookie ${name} 种不进去`)
        }
      },
      async open(url) {
        let status = 0
        // 重定向会有好几个主文档响应，留最后一个就是落地页的
        const stopWatching = cdp.on(page, 'Network.responseReceived', (params) => {
          if (params.type === 'Document') status = Number((params.response as { status?: number } | undefined)?.status ?? 0)
        })
        const loaded = cdp.waitFor(page, 'Page.loadEventFired', NAVIGATE_TIMEOUT_MS)
        try {
          await cdp.send(page, 'Page.enable')
          const navigation = await cdp.send(page, 'Page.navigate', { url })
          if (navigation.errorText) throw new Error(`打不开 ${url}：${String(navigation.errorText)}`)
          await loaded.promise
          return { status, text: await readText(cdp, page) }
        } finally {
          stopWatching()
          loaded.cancel()
        }
      },
      close: disconnect,
      shutdown,
    }
  } catch (err) {
    if (fresh) await shutdown().catch(() => undefined)
    else await disconnect()
    throw err
  }
}

/** Browser Rendering 报的用量：此刻活着的浏览器数、今天已经用掉的浏览器时长（秒） */
export interface BrowserLimits {
  activeSessions: number
  usedSeconds: number | null
}

/** 问 Browser Rendering 要用量和限额。接口不花钱，探针用它告诉用户今天的额度还剩多少 */
export async function readBrowserLimits(binding: unknown): Promise<BrowserLimits> {
  const response = await asBinding(binding).fetch(`${FAKE_HOST}/v1/limits`)
  if (!response.ok) throw new Error(`读 Browser Rendering 的用量失败：HTTP ${response.status}`)
  const data = (await response.json()) as { activeSessions?: unknown; usedBrowserTimeSeconds?: unknown }
  return {
    activeSessions: Array.isArray(data.activeSessions) ? data.activeSessions.length : 0,
    usedSeconds: typeof data.usedBrowserTimeSeconds === 'number' ? data.usedBrowserTimeSeconds : null,
  }
}

export interface BrowserPoolOptions {
  /**
   * 最后一次用完之后再把浏览器留多久（毫秒），0 = 用完立刻关。
   * 留着的每一秒都算 Browser Rendering 的时长额度（免费版全机器人每天 10 分钟）；但不留够 20 秒，紧接着来的下一张卡片就得新开浏览器，
   * 而免费版每 20 秒才许新开一个。默认 20 秒：宁可多花额度，不让人干等。
   * 有 D1 时最少按 MIN_SHARED_IDLE_MS 留，见那里的说明
   */
  idleMs: number
  /**
   * 把「过一会儿再关浏览器」托付给谁。响应返回之后普通的定时器不保证还会执行，
   * 所以要交给运行时（插件的 ctx.waitUntil）；不交也行，那样浏览器会挂到不活动超时（60 秒）才被回收
   */
  hold?: (task: Promise<unknown>) => void
  /**
   * 会话登记在哪。有了它，开出来的会话登记到 D1，别的 isolate 接着用；没有（或者它最后给出 null，比如机器人没绑 D1）
   * 就只在这条消息里复用。可以是个还没问完的 Promise：D1 到底能不能用，得真问一句才知道
   */
  store?: SessionStore | Promise<SessionStore | null> | null
  /** 新开一个浏览器会话并接上 */
  launch?: () => Promise<BrowserSession>
  /** 接上一个已经开着的会话 */
  join?: (sessionId: string) => Promise<JsonPage>
}

/** 这次请求的浏览器是哪来的 */
export type BrowserSource = 'adopted' | 'launched'

function noBrowser(): Promise<never> {
  return Promise.reject(new Error('没有可用的 Browser Run 绑定'))
}

/**
 * 浏览器会话池：整个机器人最多留一个会话，谁要用都找它。
 *
 * 一次请求建一个，用完就扔：页面（WebSocket）、D1 绑定、waitUntil 在 Workers 里都属于创建它的那次请求，
 * 请求结束就不能再碰，所以「跨消息留着连接」在真机上走不通。一条消息里的几次调用共用一条通道；跨消息的复用全靠 D1 里那一行。
 * - 同一次请求里一次只借给一个人：一条通道只开一个页面，两个人同时用会互相导航
 * - 有 D1：先接别人开好的，接不上才自己开，开出来的登记上。用完不马上关，留一段空闲，到点由「最后一个用的人」关
 * - 没 D1：只在这条消息里复用，用完按 idleMs 关
 * 页面坏掉就丢掉，下次用时重新找
 */
export class BrowserPool {
  private page: JsonPage | null = null
  private session: { id: string } | null = null
  /** 排队的队尾 */
  private tail: Promise<unknown> = Promise.resolve()
  /** 每借出去一次、每排一次清扫都加一：到点时编号对不上，说明之后又有人用过，这次就不用管了 */
  private epoch = 0
  private idleMs: number
  private hold: (task: Promise<unknown>) => void
  private store: SessionStore | Promise<SessionStore | null> | null
  private launch: () => Promise<BrowserSession>
  private join: (sessionId: string) => Promise<JsonPage>
  private firstSource: BrowserSource | null = null

  constructor(options: BrowserPoolOptions) {
    this.idleMs = options.idleMs
    this.hold = options.hold ?? ((task) => void task)
    this.store = options.store ?? null
    this.launch = options.launch ?? noBrowser
    this.join = options.join ?? noBrowser
  }

  /** 现在手里有没有活着的浏览器 */
  get alive(): boolean {
    return this.page !== null
  }

  /** 这次请求的浏览器是哪来的（第一次拿到时的来源，之后的调用都是复用） */
  get source(): BrowserSource | null {
    return this.firstSource
  }

  /** 这次用的登记处；null = 没有，只在这条消息里复用 */
  private async storeOf(): Promise<SessionStore | null> {
    if (!this.store) return null
    return await this.store
  }

  /** 空闲窗口：有 D1 时「用完就关」最少也留 MIN_SHARED_IDLE_MS */
  private idleFor(store: SessionStore | null): number {
    return store ? Math.max(this.idleMs, MIN_SHARED_IDLE_MS) : this.idleMs
  }

  /** 拿一个可用的页面。调用方用完要 close——对池子来说那只表示「我用完了」 */
  async acquire(): Promise<JsonPage> {
    // 同一次请求里一次只借一个人：大家共用一条通道、一个页面，两个人同时导航会互相打断
    const previous = this.tail
    let unlock = (): void => undefined
    this.tail = new Promise<void>((resolve) => {
      unlock = resolve
    })
    await previous
    // 调用方忘了 close 也不能把后面的人都卡死
    const lease = setTimeout(unlock, LEASE_LIMIT_MS)
    const free = (): void => {
      clearTimeout(lease)
      unlock()
    }
    let page: JsonPage
    try {
      page = await this.ensure()
      this.epoch++
    } catch (err) {
      free()
      throw err
    }
    return this.wrap(page, free)
  }

  /** 手里有活着的就用手里的，没有就找一个：先接别人开好的，接不上才自己开 */
  private async ensure(): Promise<JsonPage> {
    const store = await this.storeOf()
    if (this.page && this.session) {
      // 先报个到，也算「有人在用」：不然到点的清扫不知道这边正用着，会把浏览器关掉。
      // 报不上说明那一行已经没了（别的 isolate 正在关它），手里这份不能再用了
      const kept = store ? await store.touch(this.session.id, Date.now()).catch(() => true) : true
      if (kept) return this.page
      await this.forget()
    }
    return this.open(store)
  }

  private async open(store: SessionStore | null): Promise<JsonPage> {
    if (store) {
      // 先看别的 isolate 是不是已经开了一个：接上去只要零点几秒，自己开要一两秒，还受限流
      const row = await store.load().catch(() => null)
      if (row) {
        const adopted = await this.adopt(store, row).catch(() => null)
        if (adopted) return adopted
        // 接不上：那个会话已经没了。把行清掉再自己开，免得每个 isolate 都来白接一次
        await store.remove(row.sessionId).catch(() => undefined)
      }
    }
    try {
      return await this.start(store)
    } catch (err) {
      // 服务端说开得太频繁：多半是别的 isolate 刚开了一个、只是还没登记上，等一下再看一眼
      if (store && err instanceof BrowserBusyError) {
        await sleep(PEEK_AFTER_BUSY_MS)
        const row = await store.load().catch(() => null)
        const adopted = row ? await this.adopt(store, row).catch(() => null) : null
        if (adopted) return adopted
      }
      throw err
    }
  }

  /** 接上别的 isolate 开好的会话。接上了先报个到；报不上说明这一行刚被别人认领去关了，这个浏览器正在关，不能用 */
  private async adopt(store: SessionStore, row: SessionRow): Promise<JsonPage | null> {
    const page = await this.join(row.sessionId)
    if (!(await store.touch(row.sessionId, Date.now()))) {
      await page.close().catch(() => undefined)
      return null
    }
    this.page = page
    this.session = { id: row.sessionId }
    this.firstSource ??= 'adopted'
    return page
  }

  /** 自己开一个并登记上 */
  private async start(store: SessionStore | null): Promise<JsonPage> {
    const { sessionId, page } = await this.launch()
    this.page = page
    this.session = { id: sessionId }
    this.firstSource ??= 'launched'
    // 登记不上也不耽误用，只是别的 isolate 看不见它、可能再去开一个
    if (store) await store.save({ sessionId, usedAt: Date.now() }).catch(() => undefined)
    return page
  }

  /** 调用方说用完了：不留就现在关，要留就排一次清扫 */
  private async release(page: JsonPage, free: () => void): Promise<void> {
    try {
      if (this.page !== page || !this.session) {
        // 这份已经被换掉了（通道断过）：把它自己关掉就行，别碰现在手里那份
        await page.close().catch(() => undefined)
        return
      }
      const store = await this.storeOf()
      if (store) {
        // 报一声「我用完了」，顺便重新计一段空闲。报不上（行已经没了）说明别的 isolate 正在关它，不用自己管
        if (await store.touch(this.session.id, Date.now()).catch(() => true)) this.scheduleSweep(this.session.id, store)
      } else if (this.idleMs <= 0) {
        await this.retire()
      } else {
        this.scheduleSweep(this.session.id, null)
      }
    } finally {
      free()
    }
  }

  /** 过一段空闲再回头看一眼：没人再用就把浏览器关掉 */
  private scheduleSweep(sessionId: string, store: SessionStore | null): void {
    const epoch = ++this.epoch
    const idle = this.idleFor(store)
    this.hold(
      sleep(idle).then(async () => {
        // 之后又有人用过的话编号会变，这次就不用管了
        if (epoch !== this.epoch) return
        // 有 D1：只有「确实闲置够了」才轮到自己关，判断和删除是同一条语句
        if (store && !(await store.remove(sessionId, Date.now() - idle).catch(() => false))) return
        if (this.session?.id === sessionId) await this.retire()
      }),
    )
  }

  /** 关掉浏览器会话并忘掉它 */
  private async retire(): Promise<void> {
    const page = this.page
    this.page = null
    this.session = null
    this.epoch++
    if (page) await page.shutdown().catch(() => undefined)
  }

  /**
   * 这份页面的通道断了：浏览器多半已经没了。忘掉它、放开排队、D1 里那行也清掉，
   * 别让别的 isolate 白接一次，也别让重试的那位排在它后面干等
   */
  private async evict(page: JsonPage, free: () => void): Promise<void> {
    const id = this.page === page ? this.session?.id : undefined
    if (this.page === page) await this.forget()
    free()
    const store = await this.storeOf()
    if (id && store) await store.remove(id).catch(() => undefined)
  }

  /** 忘掉手里的这份，只断自己这条通道（浏览器不归自己关） */
  private async forget(): Promise<void> {
    const page = this.page
    this.page = null
    this.session = null
    this.epoch++
    if (page) await page.close().catch(() => undefined)
  }

  /** 把真实的页面再包一层：通道断了就把它丢掉；close 变成「用完了」 */
  private wrap(page: JsonPage, free: () => void): JsonPage {
    const guard = async <T>(run: () => Promise<T>): Promise<T> => {
      try {
        return await run()
      } catch (err) {
        if (err instanceof BrowserConnectionError) await this.evict(page, free)
        throw err
      }
    }
    return {
      open: (url) => guard(() => page.open(url)),
      setCookies: (pairs) => guard(() => page.setCookies(pairs)),
      close: () => this.release(page, free),
      shutdown: () => page.shutdown(),
    }
  }
}
