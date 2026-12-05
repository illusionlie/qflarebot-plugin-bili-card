/**
 * B 站接口客户端：wbi 密钥、buvid、搜索、视频信息、短链与中转页解析、出口探针。
 *
 * 跑在 Cloudflare Workers 的海外机房出口上，没有登录态，风控比家里严格得多。下面每条规则都对应一次实测
 * （2026-11-28，海外机房 IP、无登录 cookie）：
 * - `wbi/search/type` 必须「wbi 签名 + buvid3 + 浏览器 UA + Referer」四样齐全，这样 22/22 通过；少任何一样都会被拦；
 * - 机房 IP 上「浏览器 UA 却不带 buvid3」查 view 是必拦的，所以任何接口请求之前都先把 buvid 拿到手；
 * - 被拦有两种样子：HTTP 412 配一个 HTML 页面，或者 HTTP 200 但 `data.v_voucher`。两种都要当成失败；
 * - 被拦之后 IP 会「发热」，十几分钟内匿名请求都过不了——所以被拦后要退避，别接着敲；
 * - 实在不行退到不签名的综合搜索 `search/all/v2`（实测裸请求头 18/18）。
 *
 *
 * 以上是直接请求那一套，现在只在开发机上用得着：2026-11-29 实测，从 Cloudflare Worker 里直接请求 B 站，
 * 任何接口都回 412，换 UA、带 Cookie 都没用。所以绑了 Browser Rendering 时全部走浏览器页面（见 browser.ts），
 * 这里的签名、buvid 只留给「没有浏览器绑定」的场合兜底。装上之后先跑一次 probe()，别假设它一定通。
 */
import type { Logger, ScopedKV } from '@qqbot/sdk'
import type { JsonPage, PageOpener } from './browser.js'
import { findBiliRef, hostOf, isBiliHost, type BiliRef } from './links.js'
import { keyFromUrl, signWbi, type WbiKeys } from './wbi.js'

const API = 'https://api.bilibili.com'
const ZONE_URL = `${API}/x/web-interface/zone`
const NAV_URL = `${API}/x/web-interface/nav`
const SPI_URL = `${API}/x/frontend/finger/spi`
const SIGNED_SEARCH_URL = `${API}/x/web-interface/wbi/search/type`
const ALL_SEARCH_URL = `${API}/x/web-interface/search/all/v2`
const VIEW_URL = `${API}/x/web-interface/view`
const PAGE_REFERER = 'https://www.bilibili.com/'
const SEARCH_REFERER = 'https://search.bilibili.com/'

/** 实测通过的那一串桌面 Chrome UA。风控认的是「像不像浏览器」，curl 的 UA 一定被拦 */
export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'

const REQUEST_TIMEOUT_MS = 6_000
/** 同一个 isolate 里两次请求至少隔这么久。实测 2.5 秒一次连发 10 次没问题，更密的没测过 */
const DEFAULT_PACE_MS = 1_500
/** 内存里的启动数据这么久内直接用；过期或被拦时才刷新 */
const BOOT_MEMORY_TTL = 6 * 3600_000
/** KV 里的启动数据超过这个岁数就不信了（密钥按文档每天换） */
const BOOT_KV_MAX_AGE = 12 * 3600_000
const BOOT_KV_KEY = 'bili:boot'
const BOOT_KV_TTL = 2 * 24 * 3600
/** KV 每天只有 1000 次写额度，同一个 isolate 至少隔这么久才写一次 */
const KV_WRITE_GAP = 10 * 60_000
/** 被拦后「换一个新身份重试」至多这么久一次，免得在被拦的 IP 上连环换 buvid */
const FORCED_REFRESH_GAP = 5 * 60_000
/** 连续被拦后的退避时长，逐级加长；成功一次就清零 */
const BREAKER_DELAYS = [15_000, 60_000, 300_000]
const TTL_SEARCH = 30 * 60_000
const TTL_VIDEO = 30 * 60_000
const TTL_REF = 60 * 60_000
const MAX_CACHE_ENTRIES = 300
/** 跟进中转页时最多读这么多字节去找 BV 号 */
const PAGE_SCAN_BYTES = 200_000

/** 业务码：HTTP 412（openresty 层拦的）折成这个 */
const BLOCKED_HTTP = -412
/** 业务码：返回体里带 v_voucher（应用层拦的，要过人机验证）。Workers 过不了极验，只能当失败 */
const BLOCKED_VOUCHER = -352
/** 业务码：Browser Rendering 不给开浏览器（新开太频繁，或今天的时长额度用完了），错误信息里写明了是哪种 */
export const BILI_BROWSER_BUSY = -429

const BV_RE = /^BV[0-9A-Za-z]{10}$/
const DURATION_RE = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})$/
/** 落地页里只认「明确指向某个视频」的写法，否则首页推荐位里一堆 BV 号，捡到哪个都是错的 */
const BV_IN_PAGE_RE = /(?:\/video\/|"bvid"\s*:\s*"|bvid=|bvid%22%3A%22)(BV[0-9A-Za-z]{10})(?![0-9A-Za-z])/i

export interface SearchItem {
  bvid: string
  aid: number
  /** 原样带着 `<em>` 高亮标签 */
  title: string
  author: string
  /** 协议相对地址 `//i0.hdslb.com/…`，主机名在 i0/i1/i2 之间漂移，比对时只看路径 */
  pic: string
  /** 秒 */
  duration: number
  /** 投稿时间，秒级时间戳 */
  pubdate: number
  /** 播放量；B 站没给数字时为 null */
  play: number | null
}

export interface VideoInfo {
  bvid: string
  aid: number
  title: string
  owner: string
  duration: number
  pubdate: number
  view: number | null
  pic: string
  desc: string
}

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>

/** fetch 的 redirect 取值；workers-types 没有把它单独导出成全局类型 */
type Redirect = NonNullable<RequestInit['redirect']>

export interface BiliOptions {
  /** 面板里填的整串 Cookie（可以带 SESSDATA），和匿名 buvid 合并，用户填的优先 */
  cookie?: string
  /** 请求头的 User-Agent，默认是实测通过的那串桌面 Chrome */
  userAgent?: string
  /** 插件作用域的 KV；没绑定就不传，只用 isolate 内存缓存 */
  kv?: Pick<ScopedKV, 'getJSON' | 'put'>
  logger?: Pick<Logger, 'debug' | 'warn'>
  /** 测试用：替换网络请求 */
  fetch?: Fetcher
  /** 测试用：当前时间（毫秒） */
  now?: () => number
  /** 两次请求之间的最小间隔，默认 1500 毫秒；测试里设成 0 */
  paceMs?: number
  /**
   * 打开 Cloudflare 浏览器页面的工厂。给了它，B 站接口就全部经浏览器访问——
   * Workers 直接 fetch 会被 B 站整个拒掉（见 browser.ts）。不给就是直接 fetch，只适合本机开发
   */
  openPage?: PageOpener
}

/** 插件用什么方式访问 B 站 */
export type AccessMode = 'browser' | 'fetch'

/** 探针里的一步：成了 ok=true，没成带 error，其余是这一步顺手记下的东西 */
export interface ProbeStep {
  ok: boolean
  error?: string
  ms: number
  [key: string]: unknown
}

/** 探针报告，每一步单独记成败，哪一步断了一眼能看出来 */
export interface ProbeReport {
  time: string
  mode: AccessMode
  /** 经浏览器访问时，顺便记一下直接 fetch 的结果（Workers 上应当是被拦），给人对照用 */
  direct: ProbeStep | null
  egress: ProbeStep
  boot: ProbeStep
  search: ProbeStep
  view: ProbeStep
}

/** B 站接口报的错。code 是业务码；HTTP 层出错时是状态码取负。detail 是不带前缀的说明，给用户看的 */
export class BiliError extends Error {
  readonly code: number
  readonly detail: string

  constructor(code: number, detail: string) {
    super(`B 站接口 code=${code}：${detail}`)
    this.name = 'BiliError'
    this.code = code
    this.detail = detail
  }
}

/** 搜索结果为空：只是用来跳过缓存，不往外抛 */
class EmptyResult extends Error {
  constructor() {
    super('empty')
  }
}

/**
 * 退避冷却中。这是插件自己在节流，不是 B 站新给的拒绝——
 * 所以 isBlocked 不认它，否则冷却期内来的请求会把冷却一档一档叠上去
 */
class CoolingDown extends BiliError {
  constructor(waitSeconds: number) {
    super(BLOCKED_VOUCHER, `风控冷却中，${waitSeconds} 秒后再试`)
  }
}

/** 一次启动拿到的身份材料：wbi 密钥 + 匿名 buvid */
interface Boot {
  imgKey: string
  subKey: string
  buvid3: string
  buvid4: string
  /** buvid 的下发时间（秒），之后不要再变 */
  b_nut: number
  /** 这份数据的生成时间（毫秒） */
  at: number
}

interface ApiEnvelope<T> {
  code?: number
  message?: string
  data?: T
}

interface CacheEntry {
  at: number
  value: unknown
}

interface RequestOptions {
  /** 启动数据自己的那两个请求不排队、也不要求先有 buvid（那时还没有） */
  bootstrap?: boolean
}

type Json = Record<string, unknown>

const defaultFetch: Fetcher = (url, init) => fetch(url, init)
const defaultNow = () => Date.now()

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 被拦、被限流，总之是「现在别再敲了」的那一类错。退避靠它识别 */
function isBlocked(err: unknown): boolean {
  if (!(err instanceof BiliError) || err instanceof CoolingDown) return false
  return err.code === BLOCKED_HTTP || err.code === BLOCKED_VOUCHER || err.code === BILI_BROWSER_BUSY
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** B 站缺数字时拿别的东西顶替，转不成有限数字的一律当 0 */
function num(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (typeof value !== 'string' || value.trim() === '') return 0
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/** 可空的数字：B 站没给数字（缺失，或拿 "--" 顶替）时为 null，调用方据此决定显示不显示 */
function optionalNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 搜索结果里的时长是 `"4:6"` 这种不补零的字符串（偶有 `"1:02:03"`），view 接口里才是秒 */
function seconds(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  const match = typeof value === 'string' ? DURATION_RE.exec(value.trim()) : null
  if (!match) return 0
  return Number(match[1] ?? 0) * 3600 + Number(match[2]) * 60 + Number(match[3])
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.message
  return typeof err === 'object' && err !== null && 'message' in err ? String((err as { message: unknown }).message) : String(err)
}

/** 只有 bilibili.com 及其子域才配收到用户填的 Cookie。b23.tv 这类短链域名同属 B 站，但解析短链用不着登录态，浏览器也不会把 Cookie 送过去 */
function isApiHost(host: string): boolean {
  return host === 'bilibili.com' || host.endsWith('.bilibili.com')
}

type CookiePair = [name: string, value: string]

/**
 * 解析用户填的 Cookie。默认是请求头格式（`a=1; b=2`），Cookie 编辑器里的「Header String」就是这种；
 * 也认同一类工具导出的 JSON（`[{name, value}]` 或 `{名字: 值}`）和 Netscape 文件——
 * 格式粘错时如果直接忽略，面板里照样显示「已设置」，发出去的却是匿名身份，很难察觉。
 */
export function parseCookie(input: string): CookiePair[] {
  const text = input.trim()
  if (text === '') return []

  if (text[0] === '{' || text[0] === '[') {
    try {
      const parsed: unknown = JSON.parse(text)
      const pairs: CookiePair[] = []
      const add = (name: unknown, value: unknown): void => {
        if (typeof name === 'string' && (typeof value === 'string' || typeof value === 'number')) pairs.push([name, String(value)])
      }
      if (isRecord(parsed)) {
        for (const [name, value] of Object.entries(parsed)) add(name, value)
      } else if (Array.isArray(parsed)) {
        for (const entry of parsed) if (isRecord(entry)) add(entry.name, entry.value)
      }
      return pairs
    } catch {
      // 长得像 JSON 但解不动：当作没填，总比把一串乱码当 Cookie 发出去强
      return []
    }
  }

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    // `#HttpOnly_` 开头的是 HttpOnly 的 Cookie（SESSDATA 就是），只滤掉真正的注释行
    .filter((line) => line !== '' && !(line.startsWith('#') && !line.startsWith('#HttpOnly_')))
  // Netscape：每行 7 个制表符分隔的字段，第 6、7 个是名字和值
  if (lines.every((line) => line.split('\t').length >= 7)) {
    return lines.map((line) => {
      const fields = line.split('\t')
      return [fields[5] ?? '', fields[6] ?? '']
    })
  }

  return text.split(';').map((pair) => {
    const index = pair.indexOf('=')
    return index > 0 ? [pair.slice(0, index).trim(), pair.slice(index + 1).trim()] : ['', '']
  })
}

/**
 * 接口给的封面地址（`//i0.hdslb.com/bfs/archive/…jpg`，偶有带缩略图后缀的 `…jpg@480w_270h.png`）整理成
 * 一个完整的 https 地址，交给 QQ 去拉图；认不出来的回空串，调用方就不发封面。
 * 缩略图后缀去掉就是原图：那张图只是图床按需缩出来的，原图一直都在，发原图清楚
 */
export function coverUrl(pic: string): string {
  let url = pic.trim()
  if (url.startsWith('//')) url = `https:${url}`
  else if (url.startsWith('http://')) url = `https://${url.slice('http://'.length)}`
  const match = /^https:\/\/([^\s/?#]+)(\S*)$/i.exec(url)
  if (!match) return ''
  const host = match[1]!.toLowerCase()
  const path = match[2]!
  // `@` 只在 B 站图床上是「处理后缀」，别的域名上可能是文件名的一部分，不动
  const cut = host === 'hdslb.com' || host.endsWith('.hdslb.com') ? path.indexOf('@') : -1
  return `https://${host}${cut < 0 ? path : path.slice(0, cut)}`
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined)
}

/** 只读响应体的前 maxBytes 字节：中转页可能有几百 KB，读多了白耗流量和 CPU */
async function readPrefix(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let received = 0
  while (received < maxBytes) {
    const { done, value } = await reader.read()
    if (done || value === undefined) break
    chunks.push(value)
    received += value.byteLength
  }
  await reader.cancel().catch(() => undefined)
  const merged = new Uint8Array(Math.min(received, maxBytes))
  let offset = 0
  for (const chunk of chunks) {
    if (offset >= merged.length) break
    const slice = chunk.subarray(0, merged.length - offset)
    merged.set(slice, offset)
    offset += slice.length
  }
  return new TextDecoder().decode(merged)
}

/**
 * 搜索结果 → 统一的视频条目。普通搜索的 result 直接是条目，综合搜索的 result 是分组
 * （`{ result_type, data[] }`，视频在 `"video"` 那组）。番剧、直播、课堂没有 BV 号，不要。
 */
function toItems(data: unknown): SearchItem[] {
  if (!isRecord(data) || !Array.isArray(data.result)) return []
  const rows: unknown[] = []
  for (const entry of data.result) {
    if (isRecord(entry) && typeof entry.result_type === 'string') {
      if (entry.result_type === 'video' && Array.isArray(entry.data)) rows.push(...entry.data)
    } else {
      rows.push(entry)
    }
  }
  const items: SearchItem[] = []
  for (const row of rows) {
    if (!isRecord(row)) continue
    const bvid = str(row.bvid)
    if (!BV_RE.test(bvid)) continue
    items.push({
      bvid,
      aid: num(row.aid),
      title: str(row.title),
      author: str(row.author),
      pic: str(row.pic),
      duration: seconds(row.duration),
      pubdate: num(row.pubdate),
      play: optionalNumber(row.play),
    })
  }
  return items
}

function toVideo(data: Json): VideoInfo {
  const owner = isRecord(data.owner) ? data.owner : {}
  const stat = isRecord(data.stat) ? data.stat : {}
  return {
    bvid: str(data.bvid),
    aid: num(data.aid),
    title: str(data.title),
    owner: str(owner.name),
    duration: num(data.duration),
    pubdate: num(data.pubdate),
    view: optionalNumber(stat.view),
    pic: str(data.pic),
    desc: str(data.desc),
  }
}

export class BiliClient {
  private readonly options: BiliOptions
  private readonly cache = new Map<string, CacheEntry>()
  private readonly flying = new Map<string, Promise<unknown>>()
  private bootData: Boot | null = null
  private lastKvWrite = 0
  private lastRequestAt = 0
  private lastForcedRefresh = 0
  private blockedUntil = 0
  private blockLevel = 0
  /** 探针运行期间不受退避限制：它就是为了把每一步的真实结果测出来 */
  private probing = false
  /** 上一次搜索最终走哪条路成功的，探针用 */
  private lastSearchPath = ''
  /** 用户填的 Cookie 拆好的名字/值对 */
  private userCookie: CookiePair[] = []

  constructor(options: BiliOptions = {}) {
    this.options = options
    this.userCookie = parseCookie(options.cookie ?? '')
  }

  /** 面板配置每次请求都可能变，由插件在处理事件前同步进来 */
  update(options: Pick<BiliOptions, 'cookie' | 'userAgent' | 'kv' | 'logger' | 'openPage'>): void {
    this.options.cookie = options.cookie
    this.userCookie = parseCookie(options.cookie ?? '')
    this.options.userAgent = options.userAgent
    this.options.kv = options.kv
    this.options.logger = options.logger
    this.options.openPage = options.openPage
  }

  private get now(): number {
    return (this.options.now ?? defaultNow)()
  }

  /** 现在是经浏览器访问，还是直接 fetch */
  get mode(): AccessMode {
    return this.options.openPage ? 'browser' : 'fetch'
  }

  // ---------- 对外 ----------

  /** 搜视频。搜不到给空数组；被拦或接口出错抛 BiliError */
  async search(keyword: string, page = 1): Promise<SearchItem[]> {
    try {
      return await this.cached(
        `search:${page}:${keyword}`,
        TTL_SEARCH,
        async () => {
          const items = this.options.openPage ? await this.browserSearch(keyword) : await this.searchWithFallback(keyword, page)
          // 空结果不缓存：万一哪天 B 站被拦时也回空列表，缓存了就是半小时都搜不出来
          if (items.length === 0) throw new EmptyResult()
          return items
        },
      )
    } catch (err) {
      if (err instanceof EmptyResult) return []
      throw err
    }
  }

  /** 按 BV 号取视频信息；视频不存在（已删除 / 稿件不可见）返回 null */
  async getVideo(bvid: string): Promise<VideoInfo | null> {
    return this.cached(`video:${bvid}`, TTL_VIDEO, () => this.fetchVideo(bvid))
  }

  /**
   * 把卡片里的线索换成 BV 号，换不到返回 null。
   * 短链、网页、中转页各跟一次跳转；中转页不跳的话再读它的页面找。
   */
  async resolveRef(ref: BiliRef): Promise<string | null> {
    let current: BiliRef | null = ref
    for (let hop = 0; hop < 3 && current !== null; hop++) {
      // 显式标类型：循环里的收窄依赖下面的赋值，不标的话 TS 推不出来
      const step: BiliRef = current
      if (step.kind === 'bvid') return step.bvid
      if (step.kind === 'aid') return (await this.fetchVideo(step.aid, 'aid'))?.bvid ?? null
      const redirect: Redirect = step.kind === 'relay' ? 'follow' : 'manual'
      current = await this.cached<BiliRef | null>(`ref:${step.url}`, TTL_REF, () => this.bvidBehind(step.url, redirect))
    }
    return null
  }

  /**
   * 出口探针：从这只 Worker 所在的网络位置依次试「B 站看到的出口 IP → 拿密钥和 buvid → 搜索 → 查视频」，
   * 每一步单独记结果。Cloudflare 的真实出口只有部署之后才测得到，装上先跑一次这个。
   *
   * 查视频默认拿 BV1xx411c7mD（B 站自己的老视频，哪儿都看得到）。别用 Never Gonna Give You Up 那条 BV1GJ411x7h7：
   * 2026-11-29 实测，Cloudflare 的出口在日本，那条视频因为版权地区限制回 -404，拿它当探针会误报「查视频不通」
   */
  async probe(keyword = 'Never Gonna Give You Up Rick Astley', bvid = 'BV1xx411c7mD'): Promise<ProbeReport> {
    const step = async (run: (out: ProbeStep) => Promise<void>): Promise<ProbeStep> => {
      const out: ProbeStep = { ok: false, ms: 0 }
      const startedAt = Date.now()
      try {
        await run(out)
        out.ok = true
      } catch (err) {
        out.error = describe(err)
      } finally {
        out.ms = Date.now() - startedAt
      }
      return out
    }
    this.probing = true
    this.blockLevel = 0
    this.blockedUntil = 0
    try {
      // 经浏览器时顺手测一下直接 fetch：Workers 上它一定被拦，摆在报告里让人看明白为什么要绕浏览器
      let direct: ProbeStep | null = null
      if (this.options.openPage) {
        direct = await step(async (out) => {
          await this.plainJson<Json>(ZONE_URL, PAGE_REFERER, { bootstrap: true })
          out.note = '居然通了'
        })
      }
      const egress = await step(async (out) => {
        const zone = await this.apiJson<Json>(ZONE_URL, PAGE_REFERER)
        if (zone.code !== 0 || !isRecord(zone.data)) throw new BiliError(zone.code ?? -1, zone.message ?? '')
        out.ip = zone.data.addr
        out.region = [str(zone.data.country), str(zone.data.province), str(zone.data.city)].filter(Boolean).join(' ')
        out.isp = zone.data.isp
      })
      const viaBrowser = this.options.openPage !== undefined
      const boot = await step(async (out) => {
        if (!viaBrowser) {
          const fresh = await this.boot(true)
          out.keys = fresh.imgKey !== ''
          out.buvid = fresh.buvid3 !== ''
          if (!fresh.buvid3) throw new BiliError(-1, '拿不到 buvid')
          return
        }
        // 经浏览器时上一步已经顺路取过 buvid（取不到的话上一步就断了），这里只报一下会种哪些 Cookie
        out.buvid = this.bootData?.buvid3 !== undefined && this.bootData.buvid3 !== ''
        out.cookies = ['buvid3', 'buvid4', 'b_nut', ...this.userCookie.map(([name]) => name)].join(' ')
        if (!out.buvid) throw new BiliError(-1, '拿不到 buvid')
      })
      const search = await step(async (out) => {
        const items = viaBrowser ? await this.browserSearch(keyword) : await this.searchWithFallback(keyword, 1)
        out.path = this.lastSearchPath
        out.count = items.length
        out.first = items[0] ? { bvid: items[0].bvid, title: items[0].title, author: items[0].author } : null
        if (items.length === 0) throw new BiliError(-1, '搜索返回 0 条')
      })
      const view = await step(async (out) => {
        const video = await this.fetchVideo(bvid)
        if (!video) throw new BiliError(-404, '查不到这个视频')
        out.title = video.title
        out.owner = video.owner
      })
      return { time: new Date(this.now).toISOString(), mode: this.mode, direct, egress, boot, search, view }
    } finally {
      this.probing = false
    }
  }

  // ---------- 搜索 ----------

  /** 主路径签名的 `wbi/search/type`；被拦就换个身份重来一次；还不行退到不签名的综合搜索 */
  private async searchWithFallback(keyword: string, page: number): Promise<SearchItem[]> {
    // 冷却中就直接失败，别再进降级链：链上每一步都会再撞一次冷却
    this.assertNotBlocked()
    this.lastSearchPath = ''
    let failure: unknown = null
    try {
      const items = await this.signedSearch(keyword, page)
      if (items.length > 0) {
        this.searchSucceeded('wbi/search/type')
        return items
      }
    } catch (err) {
      if (!(err instanceof BiliError)) throw err
      failure = err
      if (isBlocked(err)) {
        await this.refreshIdentity()
        try {
          const retry = await this.signedSearch(keyword, page)
          if (retry.length > 0) {
            this.searchSucceeded('wbi/search/type（换身份重试）')
            return retry
          }
        } catch (again) {
          if (!(again instanceof BiliError)) throw again
          failure = again
        }
      }
    }
    try {
      // 签名搜索回了空列表也走到这里：分不清是真没有，还是被软拦，换个接口再确认一次
      const items = await this.allSearch(keyword)
      this.searchSucceeded('search/all/v2')
      return items
    } catch (err) {
      // 只有确认是被拦才退避：参数错（-400）之类是我们的问题，冷却也没用
      if (isBlocked(failure) || isBlocked(err)) this.tripBreaker()
      this.options.logger?.warn('bili-card 搜索失败', { signed: describe(failure), all: describe(err) })
      throw failure ?? err
    }
  }

  private async signedSearch(keyword: string, page: number): Promise<SearchItem[]> {
    const boot = await this.boot()
    if (!boot.imgKey) throw new BiliError(-1, '没有 wbi 密钥，签不了名')
    const query = signWbi({ search_type: 'video', keyword, page }, boot, Math.floor(this.now / 1000))
    const json = await this.apiJson<Json>(`${SIGNED_SEARCH_URL}?${query}`, SEARCH_REFERER)
    if (json.code !== 0) throw new BiliError(json.code ?? -1, json.message ?? '')
    return toItems(json.data)
  }

  private async allSearch(keyword: string): Promise<SearchItem[]> {
    await this.boot().catch(() => null)
    const query = new URLSearchParams({ keyword })
    const json = await this.apiJson<Json>(`${ALL_SEARCH_URL}?${query}`, SEARCH_REFERER)
    if (json.code !== 0) throw new BiliError(json.code ?? -1, json.message ?? '')
    return toItems(json.data)
  }

  /**
   * 经浏览器时的搜索：不签名的综合搜索就够用，签名、密钥、换身份重试那一套都用不着。
   * 每次调用开一个浏览器会话（约 5 秒，占 Browser Rendering 的时长额度），结果靠上层的缓存省着用。
   */
  private async browserSearch(keyword: string): Promise<SearchItem[]> {
    this.assertNotBlocked()
    this.lastSearchPath = ''
    try {
      // 空格编成 %20：真实出口上验证通过的就是这种写法，别换成 URLSearchParams（它编成 +）
      const query = `keyword=${encodeURIComponent(keyword)}`
      const json = await this.browserJson<Json>(`${ALL_SEARCH_URL}?${query}`)
      if (json.code !== 0) throw new BiliError(json.code ?? -1, json.message ?? '')
      this.searchSucceeded('search/all/v2（经浏览器）')
      return toItems(json.data)
    } catch (err) {
      if (isBlocked(err)) this.tripBreaker()
      this.options.logger?.warn('bili-card 经浏览器搜索失败', { error: describe(err) })
      throw err
    }
  }

  /** 按当前的方式（浏览器或直接 fetch）打一个 B 站接口，顺带把 v_voucher 这种软拦截识别出来 */
  private async apiJson<T>(url: string, referer: string): Promise<ApiEnvelope<T>> {
    const json = this.options.openPage ? await this.browserJson<T>(url) : await this.plainJson<T>(url, referer)
    // 应用层的拦截长这样：HTTP 200、code 0，但 data 里只有一张「验证码」
    if (isRecord(json.data) && typeof json.data.v_voucher === 'string') {
      throw new BiliError(BLOCKED_VOUCHER, '被风控拦下，要求过人机验证')
    }
    return json
  }

  private async fetchVideo(id: string, by: 'bvid' | 'aid' = 'bvid'): Promise<VideoInfo | null> {
    const json = await this.apiJson<Json>(`${VIEW_URL}?${by}=${encodeURIComponent(id)}`, PAGE_REFERER)
    if (json.code === -404) return null
    const data = json.data
    if (json.code !== 0 || !isRecord(data) || typeof data.bvid !== 'string') {
      throw new BiliError(json.code ?? -1, json.message ?? '')
    }
    return toVideo(data)
  }

  /**
   * 经浏览器打一个接口：拿页面 → 种 Cookie（匿名 buvid + 用户填的）→ 导航到接口地址读 JSON → 还回去。
   * Cookie 每次都现种：页面可能是刚接上别的 isolate 开的浏览器（那边的 Cookie 不知道还在不在），也可能是全新的浏览器。
   *
   * 中途和浏览器断开（别的 isolate 到点把共享的浏览器关了、平台把会话收走了）时从头再来一遍：
   * 会话池已经把坏的那个换掉了，第二遍接上的就是新的
   */
  private async browserJson<T>(url: string): Promise<ApiEnvelope<T>> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.browserJsonOnce<T>(url)
      } catch (err) {
        if (attempt === 0 && err instanceof Error && err.name === 'BrowserConnectionError') continue
        // 浏览器会话起不来、超时之类都折成 BiliError，调用方只认这一种错。
        // 浏览器服务限流单列一个业务码：它和被 B 站拦截一样要退避，但该跟用户说清楚是额度的事
        if (err instanceof BiliError) throw err
        if (err instanceof Error && err.name === 'BrowserBusyError') throw new BiliError(BILI_BROWSER_BUSY, err.message)
        throw new BiliError(-1, describe(err))
      }
    }
  }

  private async browserJsonOnce<T>(url: string): Promise<ApiEnvelope<T>> {
    const open = this.options.openPage
    if (!open) throw new BiliError(-1, '没有可用的浏览器')
    this.assertNotBlocked()
    let page: JsonPage | null = null
    try {
      page = await open()
      const buvid = await this.browserBuvid(page)
      await page.setCookies([
        ['buvid3', buvid.buvid3],
        ['buvid4', buvid.buvid4],
        ['b_nut', String(buvid.b_nut)],
        ...this.userCookie,
      ])
      const { status, text } = await page.open(url)
      if (status === 412) throw new BiliError(BLOCKED_HTTP, 'HTTP 412')
      if (status < 200 || status >= 300) throw new BiliError(-status, `HTTP ${status}`)
      const start = text.indexOf('{')
      if (start < 0) throw new BiliError(-1, '浏览器页面上没有 JSON')
      try {
        return JSON.parse(text.slice(start)) as ApiEnvelope<T>
      } catch {
        throw new BiliError(-1, '浏览器页面上的 JSON 解析不了')
      }
    } finally {
      // 先把页面还回去再谈重试：会话池一次只借一个人，攥着旧页面去要新的会自己等自己
      await page?.close()
    }
  }

  /**
   * 浏览器会话要用的匿名 buvid。它只是个 Cookie 值，拿一次就能反复用：
   * 先看内存、再看 KV，都没有才在当前会话里导航到 spi 取一次（所以偶尔会多一次导航）
   */
  private async browserBuvid(page: JsonPage): Promise<Pick<Boot, 'buvid3' | 'buvid4' | 'b_nut'>> {
    if (this.bootData === null) {
      const stored = await this.readBoot(this.now)
      if (stored) this.bootData = stored
    }
    const cached = this.bootData
    if (cached && cached.buvid3 && this.now - cached.at < BOOT_MEMORY_TTL) return cached

    const { status, text } = await page.open(SPI_URL)
    if (status !== 200) throw new BiliError(status === 412 ? BLOCKED_HTTP : -status, `取 buvid 时 HTTP ${status}`)
    const start = text.indexOf('{')
    if (start < 0) throw new BiliError(-1, 'spi 页面上没有 JSON')
    const data = (JSON.parse(text.slice(start)) as ApiEnvelope<Json>).data
    const buvid3 = str(data?.b_3)
    if (!buvid3) throw new BiliError(-1, 'spi 里没有 buvid3')
    const fresh: Boot = { imgKey: '', subKey: '', buvid3, buvid4: str(data?.b_4), b_nut: Math.floor(this.now / 1000), at: this.now }
    this.bootData = fresh
    await this.saveBoot(fresh)
    return fresh
  }

  // ---------- 被拦之后 ----------

  private assertNotBlocked(): void {
    if (!this.probing && this.now < this.blockedUntil) {
      throw new CoolingDown(Math.ceil((this.blockedUntil - this.now) / 1000))
    }
  }

  private tripBreaker(): void {
    this.blockLevel = Math.min(this.blockLevel + 1, BREAKER_DELAYS.length)
    this.blockedUntil = this.now + (BREAKER_DELAYS[this.blockLevel - 1] as number)
  }

  private searchSucceeded(path: string): void {
    this.lastSearchPath = path
    this.blockLevel = 0
    this.blockedUntil = 0
  }

  /** 被拦之后换一份新身份（新 buvid + 新密钥）。有限流，免得在被拦的 IP 上连环换 buvid */
  private async refreshIdentity(): Promise<void> {
    const now = this.now
    if (now - this.lastForcedRefresh < FORCED_REFRESH_GAP) return
    this.lastForcedRefresh = now
    try {
      await this.boot(true)
    } catch {
      // 换不到就算了，接着走降级
    }
  }

  // ---------- 启动数据：wbi 密钥 + buvid ----------

  private async boot(forceRefresh = false): Promise<Boot> {
    const now = this.now
    if (!forceRefresh && this.bootData && now - this.bootData.at < BOOT_MEMORY_TTL) return this.bootData

    // 强制刷新时连 KV 也不信：KV 里那份正是刚被拒的
    let stored: Boot | null = null
    if (!forceRefresh && !this.bootData) stored = await this.readBoot(now)
    if (stored) {
      this.bootData = stored
      return stored
    }

    // 强制刷新就是换身份，buvid 也重新拿；普通刷新时 buvid 留着不动（b_nut 才对得上）
    const previous = forceRefresh ? null : this.bootData
    const [keys, buvid] = await Promise.all([
      this.fetchKeys().catch(() => null),
      previous
        ? Promise.resolve({ buvid3: previous.buvid3, buvid4: previous.buvid4, b_nut: previous.b_nut })
        : this.fetchBuvid().catch(() => null),
    ])
    const fresh: Boot = {
      imgKey: keys?.imgKey ?? previous?.imgKey ?? '',
      subKey: keys?.subKey ?? previous?.subKey ?? '',
      buvid3: buvid?.buvid3 ?? '',
      buvid4: buvid?.buvid4 ?? '',
      b_nut: buvid?.b_nut ?? 0,
      at: now,
    }
    this.bootData = fresh
    // 缺了密钥或 buvid 也还有一部分接口能用（view 和综合搜索不签名）；只是这份残缺数据不往 KV 里放
    if (fresh.imgKey && fresh.buvid3) await this.saveBoot(fresh)
    return fresh
  }

  /** nav 在未登录时回 code=-101，但 wbi_img 照样给，所以不看 code */
  private async fetchKeys(): Promise<WbiKeys | null> {
    const json = await this.plainJson<Json>(NAV_URL, PAGE_REFERER, { bootstrap: true })
    const wbi = json.data?.wbi_img
    if (!isRecord(wbi)) return null
    const img = keyFromUrl(str(wbi.img_url))
    const sub = keyFromUrl(str(wbi.sub_url))
    return img && sub ? { imgKey: img, subKey: sub } : null
  }

  private async fetchBuvid(): Promise<Pick<Boot, 'buvid3' | 'buvid4' | 'b_nut'> | null> {
    const json = await this.plainJson<Json>(SPI_URL, PAGE_REFERER, { bootstrap: true })
    const buvid3 = str(json.data?.b_3)
    if (!buvid3) return null
    return { buvid3, buvid4: str(json.data?.b_4), b_nut: Math.floor(this.now / 1000) }
  }

  private async readBoot(now: number): Promise<Boot | null> {
    if (!this.options.kv) return null
    try {
      const stored = await this.options.kv.getJSON<Partial<Boot>>(BOOT_KV_KEY)
      if (!stored || typeof stored.imgKey !== 'string' || typeof stored.buvid3 !== 'string' || typeof stored.at !== 'number') return null
      if (now - stored.at > BOOT_KV_MAX_AGE) return null
      return {
        imgKey: stored.imgKey,
        subKey: str(stored.subKey),
        buvid3: stored.buvid3,
        buvid4: str(stored.buvid4),
        b_nut: num(stored.b_nut),
        at: stored.at,
      }
    } catch {
      // KV 不可用就当没有，只靠内存缓存
      return null
    }
  }

  private async saveBoot(boot: Boot): Promise<void> {
    const kv = this.options.kv
    const now = this.now
    // 写之前先占住名额，并发的两次保存只会写一次
    if (!kv || now - this.lastKvWrite < KV_WRITE_GAP) return
    this.lastKvWrite = now
    try {
      await kv.put(BOOT_KV_KEY, boot, { ttl: BOOT_KV_TTL })
    } catch (err) {
      this.options.logger?.debug('bili-card 启动数据写 KV 失败（不影响使用）', { error: describe(err) })
    }
  }

  // ---------- 跟跳转 ----------

  /**
   * 跟一条地址找 BV 号。manual：只看第一跳的 Location，拿不到再读落地页；
   * follow：一路跟到底看最终地址（QQ 中转页靠脚本跳转，地址栏不变，还得读页面）。
   */
  private async bvidBehind(url: string, redirect: Redirect, depth = 0): Promise<BiliRef | null> {
    const first = await this.request(url, PAGE_REFERER, redirect)
    const location = first.headers.get('location')
    if (location) {
      await discard(first)
      const next = new URL(location, url).toString()
      if (depth >= 2) return findBiliRef(next)
      return findBiliRef(next) ?? this.bvidBehind(next, 'follow', depth + 1)
    }
    // 拿不到 Location 的 3xx：运行时把跳转藏起来了，那就老老实实跟到底
    if (first.status >= 300 && first.status < 400) {
      await discard(first)
      return depth < 2 ? this.bvidBehind(url, 'follow', depth + 1) : null
    }
    const direct = findBiliRef(first.url)
    if (direct) {
      await discard(first)
      return direct
    }
    return this.bvidInPage(first)
  }

  private async bvidInPage(response: Response): Promise<BiliRef | null> {
    const type = response.headers.get('content-type') ?? ''
    if (!/text\/html|application\/json|text\/plain/i.test(type)) {
      await discard(response)
      return null
    }
    const page = await readPrefix(response, PAGE_SCAN_BYTES)
    const bv = BV_IN_PAGE_RE.exec(page)
    if (bv) return { kind: 'bvid', bvid: bv[1]! }
    return findBiliRef(page)
  }

  // ---------- 请求 ----------

  /**
   * 直接 fetch 拿 JSON。Workers 上 B 站会整个拒掉这种方式（见 browser.ts），
   * 所以它只在两种场合出场：本机开发（没有浏览器绑定时），以及经浏览器时的探针对照
   */
  private async plainJson<T>(url: string, referer: string, options?: RequestOptions): Promise<ApiEnvelope<T>> {
    const response = await this.request(url, referer, 'follow', options)
    if (!response.ok) {
      await discard(response)
      // 412 是 openresty 层的风控拦截，回的是 HTML 页面，折成业务码统一处理
      throw new BiliError(response.status === 412 ? BLOCKED_HTTP : -response.status, `HTTP ${response.status}`)
    }
    const text = await response.text()
    try {
      return JSON.parse(text) as ApiEnvelope<T>
    } catch {
      throw new BiliError(-1, '返回的不是 JSON')
    }
  }

  private async request(url: string, referer: string, redirect: Redirect, options: RequestOptions = {}): Promise<Response> {
    const host = hostOf(url)
    const toBili = isBiliHost(host)
    // 经浏览器时这里只剩短链解析之类的杂活：不碰启动数据，也不受接口的退避影响
    if (toBili && !options.bootstrap && !this.options.openPage) {
      this.assertNotBlocked()
      // 机房 IP 上「浏览器 UA 却不带 buvid3」是必拦的：先确保 buvid 到手（拿不到也照发，聊胜于无）
      if (this.bootData === null) await this.boot().catch(() => null)
      await this.pace()
    }
    // QQ 的域名不是 B 站的，别把 B 站的 cookie 和 Referer 送过去
    const headers: Record<string, string> = {
      'User-Agent': this.options.userAgent || DEFAULT_USER_AGENT,
      Accept: toBili
        ? 'application/json, text/plain, */*'
        : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    }
    if (toBili) {
      headers.Referer = referer
      // 用户填的 Cookie 只发给 bilibili.com；短链域名只带匿名 buvid
      const cookie = this.cookieHeader(isApiHost(host))
      if (cookie) headers.Cookie = cookie
    }
    const fetcher = this.options.fetch ?? defaultFetch
    this.lastRequestAt = this.now
    return fetcher(url, { headers, redirect, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  }

  /** 同一个 isolate 里两次请求之间留点空隙。时间可注入，测试里把间隔设成 0 */
  private async pace(): Promise<void> {
    const gap = this.options.paceMs ?? DEFAULT_PACE_MS
    if (this.lastRequestAt <= 0 || gap <= 0) return
    const wait = this.lastRequestAt + gap - this.now
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
  }

  /** 匿名 buvid 和用户填的 Cookie 合并，重名时用户填的优先 */
  private cookieHeader(includeUserCookie: boolean): string {
    const merged = new Map<string, string>()
    if (this.bootData) {
      merged.set('buvid3', this.bootData.buvid3)
      merged.set('buvid4', this.bootData.buvid4)
      merged.set('b_nut', String(this.bootData.b_nut))
    }
    if (includeUserCookie) {
      for (const [name, value] of this.userCookie) if (name && value) merged.set(name, value)
    }
    return [...merged].filter(([, value]) => value !== '').map(([name, value]) => `${name}=${value}`).join('; ')
  }

  // ---------- 缓存 ----------

  /** isolate 内存缓存，带并发合并；加载失败不缓存。只是省请求用的，isolate 随时可能被回收，不放必须准的状态 */
  private cached<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key)
    if (hit && this.now - hit.at < ttl) return Promise.resolve(hit.value as T)
    const running = this.flying.get(key)
    if (running) return running as Promise<T>
    const task = (async () => {
      try {
        const value = await load()
        this.cache.set(key, { at: this.now, value })
        if (this.cache.size > MAX_CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value as string)
        return value
      } finally {
        this.flying.delete(key)
      }
    })()
    this.flying.set(key, task)
    return task
  }
}
