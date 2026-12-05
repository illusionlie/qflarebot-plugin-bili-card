/**
 * 哔哩哔哩小程序卡片识别。
 *
 * 群里、单聊里发出来的 B 站视频卡片，机器人自动认出是哪个视频，回一条能直接点开的网页链接和信息。
 *
 * 卡片上拿得到的只有标题（官方渠道不保证给跳转链接，UP 主、时长、播放量连原生卡片里都没有），
 * 所以主路径是「拿标题去 B 站搜，再严格比对标题」；卡片里碰巧埋了 BV 号、b23 短链或 QQ 中转页时，直接跟过去拿。
 */
import { definePlugin } from '@qqbot/sdk'
import type { EventInput, JsonSchema, OutgoingMessage, PluginContext, Session } from '@qqbot/sdk'
import { isCardLike, readCard, readQuotedCard, type CardInfo } from './card.js'
import { findBiliRef, type BiliRef } from './links.js'
import { pickBest, type MatchMode } from './match.js'
import { decodeEntities, formatCount, formatDate, formatDuration, normalizeTitle, searchKeywords, stripTags } from './text.js'
import {
  BILI_BROWSER_BUSY,
  BiliClient,
  BiliError,
  coverUrl,
  type ProbeReport,
  type ProbeStep,
  type SearchItem,
  type VideoInfo,
} from './bilibili.js'
import { BrowserPool, connectSession, launchSession, readBrowserLimits, type BrowserLimits, type BrowserSource } from './browser.js'
import { ensureSessionTable, TableSessionStore, type SessionDb, type SessionStore } from './store.js'

export interface Config {
  /** card = 只认小程序卡片（默认）；card+link = 聊天里直接贴的 B 站链接、b23 短链、BV 号也认 */
  scope: 'card' | 'card+link'
  /** 标题比对的宽严，见 match.ts */
  match: MatchMode
  /** 回复里带不带 UP 主、时长、投稿日期、播放量 */
  detail: boolean
  /** 引用那条消息再回复 */
  quote: boolean
  /** 回复里带不带视频封面（和文字合成一条消息） */
  cover: boolean
  /** 同一个会话里，同一个视频这么多秒内只回一次；0 = 每次都回 */
  cooldownSeconds: number
  /** 认不出来的时候回一句提示（默认沉默） */
  replyOnMiss: boolean
  /** 调试：把收到的卡片原始数据回显到聊天里 */
  debugEcho: boolean
  /** 可选的 B 站 Cookie 整串，带上 SESSDATA 能明显提高搜索成功率 */
  cookie: string
  /** 可选的 User-Agent，留空用浏览器自己报的那串（抹掉 Headless 字样） */
  userAgent: string
  /** 用完浏览器之后再留多少秒接住连着来的卡片；0 = 用完立刻关（有 D1 时最少 5 秒）。见 browser.ts 里的取舍 */
  browserIdleSeconds: number
}

const defaultConfig: Config = {
  scope: 'card',
  match: 'normal',
  detail: true,
  quote: true,
  cover: true,
  cooldownSeconds: 60,
  replyOnMiss: false,
  debugEcho: false,
  cookie: '',
  userAgent: '',
  browserIdleSeconds: 20,
}

const configSchema: JsonSchema = {
  type: 'object',
  properties: {
    scope: {
      title: '识别范围',
      description: '默认只认小程序卡片。选「卡片 + 链接」还会认聊天里直接贴出来的 B 站链接、b23 短链和 BV 号（装了别的链接解析插件的话别开，会重复回复）',
      oneOf: [
        { const: 'card', title: '只认小程序卡片' },
        { const: 'card+link', title: '卡片 + 聊天里的 B 站链接 / BV 号' },
      ],
      default: 'card',
    },
    match: {
      title: '标题比对的宽严',
      description:
        '卡片上只有标题能用来比对。「对得上截断的标题」表示卡片标题是视频标题的开头时也算命中；' +
        '「标题相近也算」容易把同系列的不同集认成同一集，不建议开',
      oneOf: [
        { const: 'normal', title: '完全一致，或对得上截断的标题' },
        { const: 'exact', title: '只认完全一致' },
        { const: 'fuzzy', title: '标题相近也算' },
      ],
      default: 'normal',
    },
    detail: { type: 'boolean', title: '附带 UP 主 / 时长 / 投稿日期 / 播放量', default: true },
    quote: {
      type: 'boolean',
      title: '引用那条消息再回复',
      description: '刷屏的时候看得出机器人是在回哪一条；引用发不出去时会自动改成普通回复',
      default: true,
    },
    cover: {
      type: 'boolean',
      title: '回复里带视频封面',
      description:
        '认出来之后，回复文字的同时带上视频封面（同一条消息）。' +
        '图片不经过机器人：把 B 站的封面地址交给 QQ，由它的服务器自己去拉，不花机器人的流量和浏览器额度',
      default: true,
    },
    cooldownSeconds: {
      type: 'integer',
      title: '同一个视频多少秒内只回一次',
      description: '按会话算。几个人接连转发同一张卡片时机器人不会跟着刷屏；0 表示每次都回',
      default: 60,
      minimum: 0,
      maximum: 3600,
    },
    replyOnMiss: {
      type: 'boolean',
      title: '认不出来时回一句提示',
      description: '默认沉默。打开后认不出来会回「没认出这个视频」并说明原因，排查问题时用',
      default: false,
    },
    debugEcho: {
      type: 'boolean',
      title: '调试：把收到的卡片原始数据回显到聊天里',
      description: '用来对照真实的卡片数据校准解析（`auth_token` 会隐去）。平时关着，免得刷屏',
      default: false,
    },
    cookie: {
      type: 'string',
      title: 'B 站 Cookie（可选）',
      description:
        '格式是浏览器 Cookie 请求头那种 `名字=值; 名字=值`（Cookie 编辑器里选 **Header String**），最少只要 `SESSDATA=…`；' +
        '导出的 JSON 和 Netscape 文件也能直接粘。不填就用匿名身份。它相当于账号的登录凭证，建议用小号',
      format: 'textarea',
      writeOnly: true,
    },
    userAgent: {
      type: 'string',
      title: 'User-Agent（可选）',
      description: '留空用浏览器自己报的那串（抹掉 Headless 字样，平台和版本都对得上）。B 站风控认的是「像不像浏览器」，别填成 curl 之类的',
      default: '',
    },
    browserIdleSeconds: {
      type: 'integer',
      title: '用完浏览器后再留多少秒',
      description:
        'B 站接口全部经 Cloudflare 的 Browser Rendering 访问。免费版每 20 秒才许新开一个浏览器、每天共 10 分钟时长，' +
        '而留着的每一秒都算时长。默认留 20 秒：连着来的卡片直接复用、不用等；调小省额度，但隔一小会儿再来的卡片可能要等限流过去才回。' +
        '机器人有 D1 时开着的浏览器全机器人共用一个，最少按 5 秒留；没有 D1 时每条消息各开各的',
      default: 20,
      minimum: 0,
      maximum: 25,
    },
  },
}

/** isolate 级的共享状态：接口客户端（自带缓存）和冷却表。都只是省请求、防刷屏用的，isolate 被回收就没了 */
const client = new BiliClient()
const cooldown = new Map<string, number>()
const COOLDOWN_MAX_ENTRIES = 500
/** 一次事件里留给搜索的时间。所有插件加起来只有 30 秒，别把额度吃光 */
const SEARCH_BUDGET_MS = 15_000
/** QQ 单条消息有长度上限，调试回显按这个切段 */
const ECHO_CHUNK = 900
const ECHO_LIMIT = 1800

/**
 * 这一次请求的浏览器会话池：整个机器人最多留一个浏览器，谁要用都找它（原因见 browser.ts）。
 * 每次请求在 useClient 里新建：页面、D1 绑定、waitUntil 都只属于那一次请求，跨消息的共享靠 D1 里的那一行
 */
let browserPool: BrowserPool | null = null
/** 那张登记浏览器会话的表在不在：每个 isolate 只确认一次。没绑 D1 的机器人上 ctx.db 的方法个个都抛，所以这也顺带回答了「D1 能不能用」 */
let tableReady: Promise<void> | null = null

/** D1 能不能用。探针报告里写一句，省得让人猜 */
function dbUsable(): Promise<boolean> {
  return tableReady ? tableReady.then(() => true, () => false) : Promise.resolve(false)
}

/** 这一次请求的会话登记处；D1 用不了就回 null（会话池退回只在这条消息里复用） */
function sessionStoreFor(db: SessionDb): Promise<SessionStore | null> {
  const ready = (tableReady ??= ensureSessionTable(db).catch((err: unknown) => {
    // 这次没确认成（D1 抽风之类），下一条消息再试
    tableReady = null
    throw err
  }))
  return ready.then(
    // 绑死这一次请求的 ctx.db：清扫在这次请求的 waitUntil 里跑，得用它自己的那一份
    () => new TableSessionStore(db, ready),
    () => null,
  )
}

/** 回复时用得上的视频信息：查接口拿到的，或退而求其次从搜索结果里拿的 */
interface VideoSummary {
  bvid: string
  title: string
  owner: string
  duration: number
  pubdate: number
  view: number | null
  /** 封面的完整 https 地址；拿不到或者认不出来时是空串 */
  cover: string
}

interface Resolved {
  video: VideoSummary
  /** link = 卡片里带着线索跟过去的；search = 按标题搜出来的；command = /bili 按关键词搜的 */
  how: 'link' | 'search' | 'command'
  /** 同名视频的个数（含自己） */
  ties: number
  /** search 时的命中方式 */
  match?: { exact: boolean; truncated: boolean }
  /** B 站已经查不到这个视频（稿件删了或不可见），只有链接能给 */
  gone?: boolean
  /** 给用户看的补充说明，比如「链接是准的，但视频信息没查到」 */
  note?: string
}

type Outcome = { ok: true; resolved: Resolved } | { ok: false; reason: string; detail?: string }

function summaryFromVideo(video: VideoInfo): VideoSummary {
  return {
    bvid: video.bvid,
    title: video.title,
    owner: video.owner,
    duration: video.duration,
    pubdate: video.pubdate,
    view: video.view,
    cover: coverUrl(video.pic),
  }
}

function summaryFromItem(item: SearchItem): VideoSummary {
  return {
    bvid: item.bvid,
    title: decodeEntities(stripTags(item.title)),
    owner: item.author,
    duration: item.duration,
    pubdate: item.pubdate,
    view: item.play,
    cover: coverUrl(item.pic),
  }
}

/** 只有 BV 号，别的都没查到 */
function bareVideo(bvid: string): VideoSummary {
  return { bvid, title: '', owner: '', duration: 0, pubdate: 0, view: null, cover: '' }
}

function describeError(err: unknown): string {
  if (err instanceof BiliError) return err.message
  return err instanceof Error ? err.message : String(err)
}

function describeRef(ref: BiliRef): string {
  switch (ref.kind) {
    case 'bvid':
      return `BV ${ref.bvid}`
    case 'aid':
      return `av${ref.aid}`
    case 'short':
      return `短链 ${ref.url}`
    case 'url':
      return ref.url
    case 'relay':
      return `QQ 中转页 ${ref.url}`
  }
}

/** 每次处理事件前把这次请求的上下文同步给客户端：配置、KV、浏览器绑定都是按请求注入的 */
function useClient(ctx: PluginContext<Config>): Config {
  const browser = ctx.browser
  browserPool = null
  // 绑了 Browser Rendering 就经浏览器访问 B 站——Workers 直接 fetch 会被 B 站整个拒掉
  if (browser) {
    const userAgent = ctx.config.userAgent
    browserPool = new BrowserPool({
      idleMs: Math.max(0, ctx.config.browserIdleSeconds) * 1000,
      // 「过一会儿再关浏览器」要托付给运行时：响应回去之后，普通的定时器不保证还会执行
      hold: (task) => ctx.waitUntil(task),
      store: sessionStoreFor(ctx.db),
      launch: () => launchSession(browser, userAgent),
      join: (sessionId) => connectSession(browser, sessionId, userAgent),
    })
  }
  const pool = browserPool
  client.update({
    cookie: ctx.config.cookie,
    userAgent: ctx.config.userAgent,
    kv: ctx.kv,
    logger: ctx.logger,
    openPage: pool ? () => pool.acquire() : undefined,
  })
  return ctx.config
}

/** 接口出错时给用户看的一句话。被 B 站拦、浏览器限流是最常见的两种，直接说该怎么办 */
function failure(err: unknown): { reason: string; detail?: string } {
  const detail = describeError(err)
  if (err instanceof BiliError && err.code === BILI_BROWSER_BUSY) return { reason: err.detail, detail }
  if (err instanceof BiliError && (err.code === -412 || err.code === -352)) {
    return client.mode === 'browser'
      ? { reason: '被 B 站风控拦了，过一会儿再试', detail }
      : { reason: '被 B 站拦了：机器人没有绑定 Browser Rendering，而 Workers 直接访问 B 站会被整个拒掉（见插件 README）', detail }
  }
  return { reason: '查询 B 站接口失败', detail }
}

/** 顺着卡片里的线索拿视频：BV 号、短链、网页、中转页 */
async function resolveByRef(ref: BiliRef): Promise<Outcome> {
  let bvid: string | null
  try {
    bvid = await client.resolveRef(ref)
  } catch (err) {
    return { ok: false, ...failure(err) }
  }
  if (!bvid) return { ok: false, reason: '链接里跟不到 B 站视频' }

  // BV 号已经到手，查详情只是锦上添花：查不到也把链接给出去，别让人空手而归
  try {
    const video = await client.getVideo(bvid)
    if (!video) return { ok: true, resolved: { video: bareVideo(bvid), how: 'link', ties: 1, gone: true } }
    return { ok: true, resolved: { video: summaryFromVideo(video), how: 'link', ties: 1 } }
  } catch (err) {
    const { detail } = failure(err)
    return { ok: true, resolved: { video: bareVideo(bvid), how: 'link', ties: 1, note: `链接是准的，但视频信息没查到（${detail}）` } }
  }
}

/** 认卡片：先试卡片里埋的线索，没有或跟不通再按标题搜 */
async function resolveCard(card: CardInfo, mode: MatchMode, startedAt: number): Promise<Outcome> {
  if (card.ref) {
    const byRef = await resolveByRef(card.ref)
    // 线索跟不通不算完，标题还能搜
    if (byRef.ok) return byRef
  }
  if (!card.title) return { ok: false, reason: '卡片上既没有标题，也没有能用的链接' }

  try {
    for (const keyword of searchKeywords(card.title)) {
      if (Date.now() - startedAt > SEARCH_BUDGET_MS) return { ok: false, reason: '搜索超时了', detail: keyword }
      const picked = pickBest(card, await client.search(keyword), mode)
      if (picked === null) continue
      // 搜索结果里标题、UP 主、时长、播放量都有，不用再查一次 view：省一次请求，也省一笔浏览器额度
      return {
        ok: true,
        resolved: {
          video: summaryFromItem(picked.best),
          how: 'search',
          ties: picked.ties,
          match: { exact: picked.best.exact, truncated: picked.best.truncated },
        },
      }
    }
    return { ok: false, reason: 'B 站没搜到标题对得上的视频', detail: card.title }
  } catch (err) {
    return { ok: false, ...failure(err) }
  }
}

function formatReply(resolved: Resolved, fallbackTitle: string, config: Config): string {
  const { video } = resolved
  const lines = [video.title ? `🎬 ${video.title}` : `🎬 ${fallbackTitle || `BV ${video.bvid}`}`]
  if (config.detail && (video.owner || video.duration > 0)) {
    const meta = [`UP：${video.owner || '（未知）'}`, formatDuration(video.duration), formatDate(video.pubdate)]
    if (video.view !== null) meta.push(`${formatCount(video.view)}播放`)
    lines.push(meta.join('｜'))
  }
  lines.push(`🔗 https://www.bilibili.com/video/${video.bvid}`)

  const notes: string[] = []
  if (resolved.gone) notes.push('B 站已经查不到这个视频的信息，稿件可能没了')
  if (resolved.note) notes.push(resolved.note)
  if (resolved.match?.truncated) notes.push('卡片上的标题不完整，是按开头对上的')
  if (resolved.match && !resolved.match.exact && !resolved.match.truncated) notes.push('只是标题相近，可能不准')
  if (resolved.ties > 1) notes.push(`B 站有 ${resolved.ties} 个同名视频，这是排在最前的；不对的话把链接发我`)
  if (notes.length > 0) lines.push(`（${notes.join('；')}）`)
  return lines.join('\n')
}

/** 同一个会话里同一个 key 在冷却期内 → true。第一次见到的 key 会被记下 */
function inCooldown(session: Session, key: string, seconds: number): boolean {
  if (seconds <= 0) return false
  const now = Date.now()
  if (cooldown.size > COOLDOWN_MAX_ENTRIES) {
    for (const [id, at] of cooldown) if (now - at > 3600_000) cooldown.delete(id)
    if (cooldown.size > COOLDOWN_MAX_ENTRIES) cooldown.clear()
  }
  const id = `${session.scene}:${session.targetId}:${key}`
  const last = cooldown.get(id)
  if (last !== undefined && now - last < seconds * 1000) return true
  cooldown.set(id, now)
  return false
}

/**
 * 发回复：文字和封面合成一条消息（开了封面、也拿得到的时候）。QQ 的富媒体消息可以带文字，
 * 框架作者的 wifepicker、jrys 就是 `{ text, image }` 这么发的；图片不经过机器人，只把地址交给 QQ，由它的服务器自己去拉。
 *
 * 发不出去就一步步退让，文字一定要送到。次序有讲究：
 * 1. 完整的（文字 + 封面 + 引用）
 * 2. 去掉引用，封面留着——有些消息引用不了
 * 3. 去掉封面，引用留着——QQ 那边可能拉不到图
 * 4. 只要文字
 * 「去引用」要排在「去封面」前面：万一是引用发不出去，第二步就把封面丢了的话，封面永远发不出来，还没人发现
 *
 * quote 默认跟着配置；命令那种「一问一答」的场合传 false，引用用户自己刚打的命令是多余的
 */
async function send(session: Session, ctx: PluginContext<Config>, text: string, cover = '', quote = ctx.config.quote): Promise<void> {
  // 面板里关了封面就不带
  if (!ctx.config.cover) cover = ''
  const attempts: Exclude<OutgoingMessage, string>[] = []
  const push = (message: Exclude<OutgoingMessage, string>): void => {
    // 没有封面、或者不引用的时候，有几种写法会重合，重合的只试一次
    if (!attempts.some((tried) => JSON.stringify(tried) === JSON.stringify(message))) attempts.push(message)
  }
  const withCover = (message: { text: string; quote?: true }): Exclude<OutgoingMessage, string> =>
    cover ? { ...message, image: { url: cover } } : message

  push(withCover({ text, ...(quote ? { quote: true } : {}) }))
  push(withCover({ text }))
  if (quote) push({ text, quote: true })
  push({ text })

  const failures: Array<{ status: number; error?: string; code?: number }> = []
  let result = await session.reply(attempts[0]!)
  for (const next of attempts.slice(1)) {
    if (result.ok) break
    failures.push({ status: result.status, error: result.error, code: result.code })
    result = await session.reply(next)
  }
  if (!result.ok) {
    ctx.logger.warn('bili-card 回复发不出去', { status: result.status, error: result.error, code: result.code, attempts: attempts.length })
    return
  }
  const delivered = attempts[failures.length]!
  // 引用被去掉了：只是少了个样式，照旧只记 debug
  if (quote && !('quote' in delivered)) {
    ctx.logger.debug('bili-card 引用回复失败，改普通回复', { status: failures[0]?.status, error: failures[0]?.error, code: failures[0]?.code })
  }
  // 封面被去掉了：值得让人在日志里看得见。QQ 返回的错误码就在 failures 里（850026 = 平台没拉到图）
  if (cover && !('image' in delivered)) ctx.logger.info('bili-card 封面发不出去，改只发文字', { cover, failures })
}

async function answer(
  session: Session,
  ctx: PluginContext<Config>,
  outcome: Outcome,
  fallbackTitle: string,
  fields: Record<string, unknown>,
): Promise<void> {
  if (!outcome.ok) {
    ctx.logger.info('bili-card 没认出来', { ...fields, reason: outcome.reason, detail: outcome.detail })
    if (ctx.config.replyOnMiss) await session.reply(`🤔 没认出这个视频（${outcome.reason}）`)
    return
  }
  ctx.logger.info('bili-card 认出来了', { ...fields, how: outcome.resolved.how, bvid: outcome.resolved.video.bvid, ties: outcome.resolved.ties })
  await send(session, ctx, formatReply(outcome.resolved, fallbackTitle, ctx.config), outcome.resolved.video.cover)
}

/** 调试回显：把这次收到的原始数据贴回聊天里，用来对照真实卡片长什么样 */
async function echoDebug(session: Session, card: CardInfo | null): Promise<void> {
  // ext 里的 auth_token 是平台下发给这条消息的凭证，不该原样贴回群里
  const raw = JSON.stringify(session.raw).replace(/("auth_token=)[^"]*/g, '$1<已隐去>')
  const head = card
    ? `【bili-card 调试】认出卡片（${card.via}）\n标题：${card.title || '（无）'}\n来源：${card.source || '（无）'}\n线索：${card.ref ? describeRef(card.ref) : '（无）'}`
    : '【bili-card 调试】没认出 B 站卡片，原始数据如下'
  await session.reply(head)
  const body = raw.length > ECHO_LIMIT ? `${raw.slice(0, ECHO_LIMIT)}…（共 ${raw.length} 字，已截断）` : raw
  for (let offset = 0; offset < body.length; offset += ECHO_CHUNK) await session.reply(body.slice(offset, offset + ECHO_CHUNK))
}

async function onMessage({ session, ctx }: EventInput<Config>): Promise<void> {
  const config = useClient(ctx)
  const startedAt = Date.now()
  const card = readCard(session.raw)
  // 引用一张卡片来问，只在叫了机器人时才算；否则每条「引用卡片吐嘈」都会被当成提问
  const addressed = session.scene === 'c2c' || session.atMe
  const quoted = card === null && addressed ? readQuotedCard(session.raw) : null
  // 命令消息交给 /bili 自己处理，免得同一条消息回两次
  const isCommand = session.content.startsWith('/')
  const link = card === null && quoted === null && !isCommand && config.scope === 'card+link'
    ? findBiliRef(session.content, { bare: true })
    : null

  if (config.debugEcho && (card !== null || quoted !== null || link !== null || isCardLike(session.raw))) {
    await echoDebug(session, card ?? quoted)
  }

  if (card !== null) {
    const key = card.ref ? `ref:${describeRef(card.ref)}` : `title:${normalizeTitle(card.title)}`
    if (inCooldown(session, key, config.cooldownSeconds)) return
    await answer(session, ctx, await resolveCard(card, config.match, startedAt), card.title, { via: card.via, title: card.title })
    return
  }
  if (quoted !== null) {
    // 点名问的，不受冷却限制
    await answer(session, ctx, await resolveCard(quoted, config.match, startedAt), quoted.title, {
      via: quoted.via,
      title: quoted.title,
    })
    return
  }
  if (link !== null) {
    if (inCooldown(session, `ref:${describeRef(link)}`, config.cooldownSeconds)) return
    await answer(session, ctx, await resolveByRef(link), '', { ref: describeRef(link) })
  }
}

/** /bili <标题>：没有卡片标题可比对，直接取 B 站排在最前面的那个。回 string = 只回这一句文字；回 undefined = 已经自己发过了（文字 + 封面） */
async function searchByKeyword(session: Session, ctx: PluginContext<Config>, keyword: string): Promise<string | undefined> {
  try {
    const top = (await client.search(keyword.slice(0, 100)))[0]
    if (!top) return `B 站没搜到「${keyword}」`
    const video = summaryFromItem(top)
    await send(session, ctx, formatReply({ video, how: 'command', ties: 1 }, '', ctx.config), video.cover, false)
    return undefined
  } catch (err) {
    return `❌ 查询 B 站失败：${describeError(err)}`
  }
}

/** 探针里关于浏览器的几句题外话：这次是怎么拿到会话的、今天的额度用了多少 */
interface BrowserNotes {
  limits: BrowserLimits | null
  /** 这条消息的浏览器是接了别的消息开好的，还是新开的 */
  source: BrowserSource | null
  /** D1 接上了没有：接上了浏览器会话才能在各条消息之间共用 */
  shared: boolean
}

/** 免费版 Browser Rendering 每天的浏览器时长，全机器人共用 */
const FREE_BROWSER_SECONDS = 600

/** 探针之外再带上浏览器的信息：额度、会话来源、D1 接没接上。出问题时先看这几行 */
async function browserNotes(ctx: PluginContext<Config>): Promise<BrowserNotes> {
  const pool = browserPool
  if (!pool || !ctx.browser) return { limits: null, source: null, shared: false }
  const [limits, shared] = await Promise.all([readBrowserLimits(ctx.browser).catch(() => null), dbUsable()])
  return { limits, shared, source: pool.source }
}

/** 探针报告 → 聊天里看得懂的一段话。哪一步断了就标在哪一步 */
function formatProbe(report: ProbeReport, browser: BrowserNotes): string {
  const line = (label: string, step: ProbeStep): string => {
    if (!step.ok) return `${label}：✗ ${step.error ?? '失败'}（${step.ms}ms）`
    const detail = Object.entries(step)
      .filter(([key]) => key !== 'ok' && key !== 'error' && key !== 'ms')
      .map(([key, value]) => `${key}=${typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value)}`)
      .join('  ')
    return `${label}：✓ ${detail}（${step.ms}ms）`
  }
  const lines = [
    `🩺 bili-card 探针（${report.time}）`,
    report.mode === 'browser'
      ? '访问方式：经 Browser Rendering（浏览器）'
      : '访问方式：直接 fetch——Workers 上这样会被 B 站整个拒掉，需要给机器人绑定 Browser Rendering',
  ]
  if (report.mode === 'browser') {
    const from =
      browser.source === 'adopted' ? '接上了别的消息开好的浏览器' : browser.source === 'launched' ? '这次新开的' : '没拿到浏览器'
    lines.push(`浏览器会话：${from}；${browser.shared ? '开着的那一个全机器人共用（D1 已接上）' : '没有 D1，每条消息各开各的，连着来会撞限流'}`)
    lines.push(
      browser.limits
        ? `Browser Rendering 额度：今天已用 ${browser.limits.usedSeconds ?? '?'} 秒（免费版每天 ${FREE_BROWSER_SECONDS} 秒，全机器人共用），此刻开着 ${browser.limits.activeSessions} 个浏览器`
        : 'Browser Rendering 额度：读不到',
    )
  }
  // 经浏览器时把「直接 fetch」的结果摆在旁边，一眼看明白为什么要绕浏览器
  if (report.direct) lines.push(line('对照：直接 fetch', report.direct))
  lines.push(line('B 站看到的出口', report.egress), line('Cookie', report.boot), line('搜索', report.search), line('查视频', report.view))
  if (report.mode === 'fetch') {
    lines.push('机器人的 wrangler 配置里加上 `[browser] binding = "BROWSER"`，重新部署后再跑一次。')
  } else if (!report.search.ok || !report.view.ok) {
    lines.push('经浏览器还是不通：先看上面的额度是不是用完了，过一会儿再试。')
  }
  return lines.join('\n')
}

export default definePlugin<Config>({
  name: 'bili-card',
  // 4：要有 ctx.browser（机器人 0.6.0 起）。Workers 直接访问 B 站是被拒掉的，没有浏览器绑定这个插件基本干不了活，
  // 老机器人上不如装的时候就拦下来提示升级；session.isBotAdmin 也是同一批才有的
  apiVersion: 4,
  displayName: '哔哩哔哩卡片识别',
  description: '自动认出聊天里的哔哩哔哩小程序卡片是哪个视频，回复能直接点开的链接和视频信息；也认 B 站链接和 BV 号',
  permissions: ['net', 'kv', 'db'],

  configSchema,
  defaultConfig,

  commands: {
    bili: {
      description: '认B站视频：链接/BV号/标题',
      usage: '/bili <链接|BV号|标题>',
      aliases: ['b站'],
      async handler({ session, ctx, argText }) {
        const config = useClient(ctx)
        const arg = argText.trim()
        const ref = arg ? findBiliRef(arg, { bare: true, relay: true }) : null
        if (ref === null && readQuotedCard(session.raw) !== null) {
          // 引用卡片又不带链接：事件处理器（它先跑）已经按那张卡片回过了，这里不重复
          return undefined
        }
        if (ref !== null) {
          const outcome = await resolveByRef(ref)
          if (!outcome.ok) return `❌ ${outcome.reason}`
          // 自己发、不靠返回值：带封面的消息发不出去时得有退路（QQ 拉不到图就只发文字），send 里管这件事
          await send(session, ctx, formatReply(outcome.resolved, '', config), outcome.resolved.video.cover, false)
          return undefined
        }
        if (!arg) return '把 B 站链接、BV 号或视频标题发我；或者引用一张哔哩哔哩卡片再发 /bili'
        return searchByKeyword(session, ctx, arg)
      },
    },

    // 出口探针：装上之后先跑一次。Cloudflare 的真实出口到 B 站通不通，只有部署后才测得到
    'bili test': {
      description: '探针：测到B站通不通',
      usage: '/bili test',
      // QQ 指令面板里只给管理员点
      panelOnlyAdmin: true,
      // 权限不写在 permission 上、在这里自己判断：框架对权限不足的命令是静默跳过的，而且「权限不足的子命令也参与最长匹配」，
      // 连 /bili 都会跟着被丢掉——不在管理员名单里的人发 /bili test，看到的就是彻底没反应，完全不知道为什么（2026-11-29 实际发生过）
      async handler({ session, ctx }) {
        if (!session.isBotAdmin) {
          return '探针只有 Bot 管理员能跑：先发 /sid 查自己的 openid，到面板「设置 → 权限」里加进名单。想看某个视频认不认得，直接发 /bili <链接>'
        }
        useClient(ctx)
        const report = await client.probe()
        return formatProbe(report, await browserNotes(ctx))
      },
    },
  },

  // 优先级给高一点，赶在那些按优先级 0 监听全量消息的插件前面处理；不 block，别的插件照常收到这条消息
  events: {
    'qq.group.message': { priority: 10, handler: onMessage },
    'qq.group.at_message': { priority: 10, handler: onMessage },
    'qq.c2c.message': { priority: 10, handler: onMessage },
  },

  routes: [
    {
      method: 'GET',
      path: '/probe',
      auth: 'admin',
      // 和 /bili test 是同一份探针，这里是 JSON 版：贴出来方便别人帮着看
      async handler({ ctx }) {
        useClient(ctx)
        const report = await client.probe()
        return Response.json({ ...report, browser: await browserNotes(ctx) })
      },
    },
  ],

  hooks: {
    // 建那张登记浏览器会话的表。每个版本装完跑一次；平时用之前还会再确认一遍（见 store.ts）。
    // 没绑 D1 的机器人上这一步会抛，不抛上去：没有 D1 插件照常能用，只是浏览器会话没法在各条消息之间共用
    async onInstall({ db }) {
      await ensureSessionTable(db).catch(() => undefined)
    },
  },
})
