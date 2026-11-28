/**
 * 文本归一化与相似度。
 *
 * 卡片上的标题和搜索结果里的标题长得不一样是常态：搜索结果带 `<em class="keyword">` 高亮和 HTML 实体，
 * 两边还可能差在全角半角、emoji、标点上。所以比较之前都先过 normalizeTitle。
 */

/** 去掉 HTML 标签（主要是搜索结果标题里的高亮） */
export function stripTags(text: string): string {
  return text.replace(/<[^>]{1,200}>/g, '')
}

const ENTITY_RE = /&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  middot: '·',
  ensp: ' ',
  emsp: ' ',
}

/** 解**一层** HTML 实体：`&amp;lt;` 应还原成 `&lt;`，不能一路解到 `<` */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(ENTITY_RE, (whole: string, body: string) => {
    if (body.charCodeAt(0) === 35) {
      const code = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10)
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    const named = NAMED_ENTITIES[body.toLowerCase()]
    return named === undefined ? whole : named
  })
}

/**
 * 标题归一化，比较和做缓存键都用它：去标签、解实体、NFKC（全角转半角、① 转 1）、转小写，
 * 最后只留文字、数字和组合符号。标点、空格、emoji 一律丢掉。
 */
export function normalizeTitle(text: string): string {
  return decodeEntities(stripTags(text))
    .normalize('NFKC')
    .toLowerCase()
    // 变体选择符是 Mn（组合符号），不清掉的话同一个 emoji 两种写法会比对不上
    .replace(/[\uFE00-\uFE0F]/g, '')
    .replace(/[^\p{L}\p{N}\p{M}]/gu, '')
}

/** App 名出现在标题位置时不是视频标题（原生卡片里 title 就是「哔哩哔哩」四个字） */
const APP_NAMES = new Set(['哔哩哔哩', 'bilibili', 'b站', 'qq小程序', '微信小程序', '小程序', 'qq'])

export function isAppName(text: string): boolean {
  const key = normalizeTitle(text)
  return key === '' || APP_NAMES.has(key)
}

// JS 正则里字符类内的 `]` 必须转义，否则 `[]` 会被当成空类
const APP_PREFIX_RE = /^\s*[\[【「『(（]\s*(?:QQ\s*)?(?:微信)?小程序\s*[\]】」』)）]\s*/i

/** 去掉「[QQ小程序]」「【QQ小程序】」这类前缀（可能叠着出现），再把空白收拢 */
export function cleanTitle(text: string): string {
  let out = decodeEntities(stripTags(text))
  for (let i = 0; i < 3 && APP_PREFIX_RE.test(out); i++) out = out.replace(APP_PREFIX_RE, '')
  return out.replace(/\s+/g, ' ').trim().slice(0, 200)
}

/** 编辑距离（Levenshtein），按 UTF-16 码元算。归一化后的标题里 BMP 外的字符很少，够用 */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length
  let prev = new Uint16Array(b.length + 1)
  let cur = new Uint16Array(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1
      const up = prev[j] as number
      const left = cur[j - 1] as number
      const diag = prev[j - 1] as number
      cur[j] = Math.min(up + 1, left + 1, diag + cost)
    }
    const swap = prev
    prev = cur
    cur = swap
  }
  return prev[b.length] as number
}

/** 卡片标题至少这么长、且占到对方这么大的比例，才把它当作「被截断的同一个标题」 */
const TRUNCATED_MIN_LENGTH = 10
const TRUNCATED_MIN_RATIO = 0.4

export interface TitleMatch {
  /** 0~1 */
  score: number
  /** 归一化之后完全一样 */
  exact: boolean
  /** 卡片标题是对方的开头（QQ 把长标题截掉了） */
  truncated: boolean
}

export function compareTitles(cardTitle: string, candidateTitle: string): TitleMatch {
  const a = normalizeTitle(cardTitle)
  const b = normalizeTitle(candidateTitle)
  const miss: TitleMatch = { score: 0, exact: false, truncated: false }
  if (a.length === 0 || b.length === 0) return miss
  if (a === b) return { score: 1, exact: true, truncated: false }
  if (b.startsWith(a) && a.length >= TRUNCATED_MIN_LENGTH && a.length / b.length >= TRUNCATED_MIN_RATIO) {
    return { score: 0.9 + 0.1 * (a.length / b.length), exact: false, truncated: true }
  }
  const distance = editDistance(a, b)
  return { score: 1 - distance / Math.max(a.length, b.length), exact: false, truncated: false }
}

/**
 * 搜索用的关键词，从「最像原样」到「最宽松」依次给。搜索结果标题怎么改写不受我们控制，
 * 所以每一种都拿去搜，直到有能对上的为止；打分始终用卡片上的原标题。
 */
export function searchKeywords(title: string): string[] {
  const full = cleanTitle(title)
  if (!full) return []
  const out = [full]
  // 去掉 emoji 和符号（【】、|、# 之类），B 站搜索对它们不总是宽容
  const relaxed = full
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (relaxed && relaxed !== full) out.push(relaxed)
  return out.map((keyword) => keyword.slice(0, 100))
}

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

/** 播放量之类的数字：不足一万原样，过万保留一位小数 */
export function formatCount(count: number): string {
  if (!Number.isFinite(count) || count < 10000) return String(Math.max(0, Math.floor(count || 0)))
  const wan = count / 10000
  return `${wan >= 1000 ? Math.round(wan) : wan.toFixed(1).replace(/\.0$/, '')}万`
}

/** B 站按北京时间显示投稿日期：加 8 小时后取 ISO 的日期部分，不依赖时区库 */
export function formatDate(epochSeconds: number): string {
  return new Date((epochSeconds + 8 * 3600) * 1000).toISOString().slice(0, 10)
}
