/**
 * 从一条消息事件里读出 B 站卡片。
 *
 * 官方渠道把卡片给成两种形态，哪个有用哪个：
 * - 结构化的 `ark_data`（message_type = 3）：`ark_type / ark_name / prompt / fields`。文档只说 fields 的「常见键名」
 *   有 title / desc / preview / source / jump_url，没有按卡片类型细分的结构，所以键名只能挨个试；
 * - 正文 `content` 被平台渲染成一段扁平文字：`[卡片消息] 小程序`，下面逐行 `title: …`、`preview: …`、`source: 哔哩哔哩`。
 *
 * 卡片上拿得到的只有标题、封面、来源名，跳转链接大多数时候没有。这里把能找到的线索全都收进来，先用哪个由调用方定。
 */
import { cleanTitle, isAppName } from './text.js'
import { collectStrings, findRefInStrings, hasBiliWord, hostOf, type BiliRef } from './links.js'

export interface CardInfo {
  /** 卡片上的视频标题，可能被截断 */
  title: string
  /** 来源标记，如「哔哩哔哩」 */
  source: string
  /** 封面地址。多半是 QQ 自己的图床，和 B 站的封面对不上号 */
  cover?: string
  /** 卡片里埋的 B 站线索；没有就是没有，得走标题搜索 */
  ref?: BiliRef
  /** ark = 读的结构化数据，text = 读的平台渲染文本；quoted-* = 读的被引用的那条消息 */
  via: 'ark' | 'text' | 'quoted-ark' | 'quoted-text'
}

const CARD_TEXT_HEAD = /^\[卡片消息\]/
const LINE_RE = /^\s*([A-Za-z_][A-Za-z0-9_]*|摘要|描述|标题|来源)\s*[:：]\s*(.*?)\s*$/
const CHINESE_KEYS: Record<string, string> = { 标题: 'title', 描述: 'desc', 来源: 'source' }
const IMAGE_URL_RE = /^https?:\/\//i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 字符串原样给；字符串数组（tags 之类）拼起来；其余当没有 */
function text(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string').join(' ')
  return ''
}

/** `ark_data` 正常是对象，偶尔被多序列化一层成了 JSON 文本 */
function asRecordLoose(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value
  if (typeof value !== 'string' || value.length < 2) return null
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 平台渲染的卡片文本 → 字段表（键统一成小写英文）。不是卡片文本就返回 null */
export function parseCardText(content: string): Map<string, string> | null {
  const body = content.trim()
  if (!CARD_TEXT_HEAD.test(body)) return null
  const fields = new Map<string, string>()
  for (const line of body.split(/\r?\n/).slice(1)) {
    const match = LINE_RE.exec(line)
    if (!match) continue
    const rawKey = match[1]!
    const key = CHINESE_KEYS[rawKey] ?? rawKey.toLowerCase()
    // 同一个键出现多次只认第一次
    if (!fields.has(key)) fields.set(key, match[2]!)
  }
  return fields
}

function fromContainer(el: Record<string, unknown>, quoted: boolean): CardInfo | null {
  const ark = asRecordLoose(el.ark_data)
  const content = typeof el.content === 'string' ? el.content : ''
  const parsedText = parseCardText(content)
  if (!ark && !parsedText) return null

  const fields = isRecord(ark?.fields) ? ark.fields : null
  const pick = (key: string): string => text(fields?.[key])
  const pickText = (key: string): string => parsedText?.get(key) ?? ''

  // 判断是不是 B 站卡片只看「来源类」字段，不看标题——标题里提到 bilibili 的别的卡片多得是
  const sourceish = [
    pick('source'),
    pick('tag'),
    pick('tags'),
    pickText('source'),
    pickText('tag'),
    text(ark?.ark_name),
    text(ark?.prompt),
    pickText('摘要'),
  ]
  const strings = ark ? [...collectStrings(ark), ...(parsedText?.values() ?? [])] : [...(parsedText?.values() ?? [])]
  const namedAsBili = strings.some((item) => /^(哔哩哔哩|bilibili|b\s*站)$/i.test(item.trim()))

  const cover = [pick('preview'), pickText('preview'), pick('cover'), pick('image')].find((item) => IMAGE_URL_RE.test(item))
  const coverIsBili = cover !== undefined && /(^|\.)hdslb\.com$/i.test(hostOf(cover))

  // 明确的 B 站地址（不含光秃秃的 BV 号和 QQ 中转页，那两个要有别的证据才敢认）
  const link = findRefInStrings(strings)
  if (!sourceish.some((item) => hasBiliWord(item)) && !namedAsBili && !coverIsBili && !link) return null

  // 标题所在的位置随卡片模板变：大多数在 title；原生卡片里 title 是「哔哩哔哩」四个字，视频名在 desc
  let title = ''
  for (const candidate of [pick('title'), pickText('title'), pick('desc'), pickText('desc'), text(ark?.prompt), pickText('摘要')]) {
    const cleaned = cleanTitle(candidate)
    if (cleaned && !isAppName(cleaned) && !IMAGE_URL_RE.test(cleaned)) {
      title = cleaned
      break
    }
  }

  const source = [pick('source'), pickText('source'), pick('tag'), pickText('tag')].find(Boolean) ?? ''
  const ref = link ?? findRefInStrings(strings, { bare: true, relay: true })

  return {
    title,
    source,
    ...(cover ? { cover } : {}),
    ...(ref ? { ref } : {}),
    via: quoted ? (ark ? 'quoted-ark' : 'quoted-text') : ark ? 'ark' : 'text',
  }
}

/** 当前这条消息里的 B 站卡片；不是就返回 null */
export function readCard(raw: unknown): CardInfo | null {
  return isRecord(raw) ? fromContainer(raw, false) : null
}

/** 这条消息引用的那条是 B 站卡片时返回它（引用 + @机器人 问「这是什么视频」） */
export function readQuotedCard(raw: unknown): CardInfo | null {
  if (!isRecord(raw) || !Array.isArray(raw.msg_elements)) return null
  for (const element of raw.msg_elements.slice(0, 5)) {
    if (!isRecord(element)) continue
    const card = fromContainer(element, true)
    if (card) return card
  }
  return null
}

/** 调试回显用：这条消息带卡片（任何一家的）或带 B 站痕迹就值得看一眼原始数据 */
export function isCardLike(raw: unknown): boolean {
  if (!isRecord(raw)) return false
  if (raw.ark_data != null || raw.message_type === 3 || raw.message_type === 103) return true
  return typeof raw.content === 'string' && hasBiliWord(raw.content)
}
