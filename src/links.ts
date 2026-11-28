/**
 * 从卡片的各种字段里把 B 站地址抠出来。
 *
 * 小程序卡片大多不带链接，但偶尔会在某个字段里埋一条：b23 短链、bilibili.com 的网页地址，
 * 或者 QQ 自己的中转页 m.q.qq.com/a/s/…。键名不固定，所以不看键名，把所有字符串值翻一遍。
 * 这些字符串还常被多转义一层（`https:\/\/b23.tv\/abc`、整条 URL 被 urlencode），每种伪装都要还原了再找。
 */

export type BiliRef =
  /** 视频页路径或参数里带着的 BV 号，不用发请求 */
  | { kind: 'bvid'; bvid: string }
  /** av 号，要查一次接口换成 BV 号 */
  | { kind: 'aid'; aid: string }
  /** b23.tv / bili2233.cn 短链，跟一次 302 */
  | { kind: 'short'; url: string }
  /** bilibili.com 下的其它地址，跟一次跳转再看落地页 */
  | { kind: 'url'; url: string }
  /** QQ 小程序中转页，跟进去再从页面里找 */
  | { kind: 'relay'; url: string }

/** 只收 ASCII：中文和全角标点跟在链接后面是聊天里的常态，不能被吞进 URL */
const URL_RE = /https?:\/\/[A-Za-z0-9\-._~%@!$&*+,;=:/?#]+/g
const BARE_BV_RE = /(?<![A-Za-z0-9])BV[0-9A-Za-z]{10}(?![0-9A-Za-z])/g
const BV_IN_PATH_RE = /\/video\/(BV[0-9A-Za-z]{10})(?![0-9A-Za-z])/i
const AV_IN_PATH_RE = /\/video\/av(\d+)(?![0-9A-Za-z])/i
const BV_IN_QUERY_RE = /[?&]bvid=(BV[0-9A-Za-z]{10})(?![0-9A-Za-z])/i
const RELAY_PATH_RE = /^\/a\/s\/[0-9A-Za-z_-]+\/?$/

const SHORT_HOSTS = new Set(['b23.tv', 'bili2233.cn', 'bili.tv'])

/** 多种线索同时出现时取最省事的：不用发请求的 > 短链 > 网页 > 中转页 */
const RANK: Record<BiliRef['kind'], number> = { bvid: 0, aid: 1, short: 2, url: 3, relay: 4 }

export interface FindOptions {
  /**
   * 允许认光秃秃的 BV 号。只有确认过是 B 站卡片才能开：
   * 事件里各种随机 ID 凑出「BV + 10 位字母数字」并不难，认错了就去总结一个不相干的视频
   */
  bare?: boolean
  /** 允许认 QQ 中转页。中转页本身看不出是哪家的，同样要先确认是 B 站卡片 */
  relay?: boolean
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

export function isShortBiliHost(host: string): boolean {
  return SHORT_HOSTS.has(host)
}

export function isBiliHost(host: string): boolean {
  return host === 'bilibili.com' || host.endsWith('.bilibili.com') || isShortBiliHost(host)
}

/** 文本里有没有「哔哩哔哩 / bilibili / b站」字样 */
export function hasBiliWord(text: string): boolean {
  return /哔哩哔哩|bilibili|bili2233/i.test(text) || /(^|[^a-z])b\s*站/i.test(text)
}

function classify(rawUrl: string): BiliRef | null {
  const url = rawUrl.replace(/[.,;:!?]+$/, '')
  const host = hostOf(url)
  if (!host) return null
  if (isBiliHost(host)) {
    const bv = BV_IN_PATH_RE.exec(url) ?? BV_IN_QUERY_RE.exec(url)
    if (bv) return { kind: 'bvid', bvid: bv[1]! }
    const av = AV_IN_PATH_RE.exec(url)
    if (av) return { kind: 'aid', aid: av[1]! }
    if (isShortBiliHost(host)) {
      // 短码 = 路径第一段。分享参数（?share_source=…）一律丢掉，只留纯字母数字的短码
      const code = new URL(url).pathname.split('/')[1] ?? ''
      return /^[0-9A-Za-z]+$/.test(code) ? { kind: 'short', url: `https://${host}/${code}` } : null
    }
    return { kind: 'url', url }
  }
  if (host === 'm.q.qq.com') {
    const { pathname } = new URL(url)
    return RELAY_PATH_RE.test(pathname) ? { kind: 'relay', url: `https://m.q.qq.com${pathname.replace(/\/$/, '')}` } : null
  }
  return null
}

/** 在一段文本里找 B 站线索 */
export function findBiliRef(text: string, options: FindOptions = {}): BiliRef | null {
  let best: BiliRef | null = null
  let bestRank = Infinity
  const offer = (ref: BiliRef | null) => {
    if (ref && RANK[ref.kind] < bestRank) {
      best = ref
      bestRank = RANK[ref.kind]
    }
  }
  for (const match of text.matchAll(URL_RE)) {
    const ref = classify(match[0])
    if (ref && (ref.kind !== 'relay' || options.relay)) offer(ref)
  }
  if (options.bare) for (const match of text.matchAll(BARE_BV_RE)) offer({ kind: 'bvid', bvid: match[0] })
  return best
}

/**
 * 同一个字符串的几种伪装，由「原样」到「还原彻底」依次给出：
 * `https:\/\/b23.tv\/abc`（JSON 转义了一层或几层）、`https%3A%2F%2Fb23.tv%2Fabc`（整条被 urlencode）
 */
export function stringVariants(text: string): string[] {
  const out = [text]
  let current = text
  const unescaped = current.replace(/\\+u002f/gi, '/').replace(/\\+u003a/gi, ':').replace(/\\+\//g, '/')
  if (unescaped !== current) {
    out.push(unescaped)
    current = unescaped
  }
  for (let i = 0; i < 2; i++) {
    let decoded: string
    try {
      decoded = decodeURIComponent(current)
    } catch {
      break
    }
    if (decoded === current) break
    out.push(decoded)
    current = decoded
  }
  return out
}

const MAX_DEPTH = 4
const MAX_STRINGS = 200

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 把对象里所有字符串值摊平；值本身若是 JSON 文本（卡片被序列化了第二遍）就再拆一层 */
export function collectStrings(node: unknown, depth = 0, out: string[] = []): string[] {
  if (out.length >= MAX_STRINGS) return out
  if (typeof node === 'string') {
    out.push(node)
    const trimmed = node.trim()
    const head = trimmed[0]
    if (depth < MAX_DEPTH && trimmed.length > 1 && (head === '{' || head === '[')) {
      try {
        collectStrings(JSON.parse(trimmed), depth + 1, out)
      } catch {
        // 不是 JSON，当普通字符串用
      }
    }
  } else if (Array.isArray(node)) {
    for (const item of node) collectStrings(item, depth, out)
  } else if (isRecord(node)) {
    for (const value of Object.values(node)) collectStrings(value, depth + 1, out)
  }
  return out
}

/** 把一组字符串的所有还原形态拼起来找线索。先拼再找：同一条线索在不同字段里转义程度不同时不会重复算 */
export function findRefInStrings(strings: readonly string[], options: FindOptions = {}): BiliRef | null {
  const blob: string[] = []
  for (const text of strings) blob.push(...stringVariants(text))
  return blob.length > 0 ? findBiliRef(blob.join('\n'), options) : null
}
