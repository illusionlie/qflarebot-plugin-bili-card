/**
 * 各个 isolate 之间靠什么知道「现在有没有开着的浏览器」：D1 里的一行。
 *
 * 为什么要它：处理两张卡片的两条消息，多半落在不同的 isolate 里——2026-11-29 实测，同一个机房（NRT）也一样。
 * 各人手里的浏览器会话互相看不见，结果就是一人开一个，而免费版每 20 秒才许新开一个，第二张卡片直接吃 429。
 * 把会话 id 登记在大家都看得见的地方：谁先开出来谁登记，后来的接上去用（接上去只要零点几秒）。
 *
 * 为什么是 D1 不是 KV：KV 写进去，别处可能要一分钟才看得到，拿来协调「谁去开浏览器」照样会开重；D1 写完就能读到。
 * 机器人没绑 D1 也不耽误：会话池会退回「只在单个 isolate 里复用」。
 *
 * 表里只有一行（id 固定），两个字段各管一件事：
 *   session_id  接哪个会话
 *   used_at     最后一次有人说「我在用 / 我用完了」的时间（毫秒）。过了空闲窗口没人再碰，就该关了
 */
import type { PluginDB } from '@qqbot/sdk'

export interface SessionRow {
  sessionId: string
  usedAt: number
}

export interface SessionStore {
  load(): Promise<SessionRow | null>
  /** 登记一个新开的会话，覆盖原来那行 */
  save(row: SessionRow): Promise<void>
  /**
   * 记一笔「我在用」。回 false 说明这一行已经不在了（别的 isolate 到点把它关了），这次接入作废
   */
  touch(sessionId: string, usedAt: number): Promise<boolean>
  /**
   * 把这一行删掉，回 true 才算删成。带上 usedBefore 就只删「确实闲置够了」的：
   * 判断和删除是同一条语句，几个 isolate 同时到点，只有第一个删得成——关浏览器的活儿就归它
   */
  remove(sessionId: string, usedBefore?: number): Promise<boolean>
}

/** 这里只用得到 D1 的这三个动作；传 ctx.db 就行 */
export type SessionDb = Pick<PluginDB, 'exec' | 'run' | 'first'>

const ID = 'shared'
const TABLE_SQL = 'CREATE TABLE IF NOT EXISTS {browser} (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, used_at INTEGER NOT NULL)'

/** 建表。表已经在了就是空操作；onInstall 里跑，平时用之前也会确认一遍 */
export function ensureSessionTable(db: SessionDb): Promise<void> {
  return db.exec(TABLE_SQL)
}

/**
 * D1 里那一行。
 *
 * 每次请求 new 一个，绑死那一次请求的 ctx.db：Workers 里的 I/O 对象只属于创建它的那次请求，
 * 存下第一回的那个再去用，等于拿着上一条消息的绑定干活
 */
export class TableSessionStore implements SessionStore {
  private ready: Promise<void> | null

  /**
   * @param ready 这次 isolate 已经确认过「表在」的话就传进来，省一次往返
   */
  constructor(
    private readonly db: SessionDb,
    ready?: Promise<void>,
  ) {
    this.ready = ready ?? null
  }

  /**
   * 用之前先确认表在。插件是从老版本升上来的话，装插件那会儿还没有这张表，不能只指望 onInstall；
   * 这里只真跑一次，之后就是一条空操作。失败了不留着这个 Promise，下次再试
   */
  prepare(): Promise<void> {
    this.ready ??= ensureSessionTable(this.db).catch((err: unknown) => {
      this.ready = null
      throw err
    })
    return this.ready
  }

  async load(): Promise<SessionRow | null> {
    await this.prepare()
    const row = await this.db.first<{ session_id: unknown; used_at: unknown }>(
      'SELECT session_id, used_at FROM {browser} WHERE id = ?',
      ID,
    )
    if (!row || typeof row.session_id !== 'string' || typeof row.used_at !== 'number') return null
    return { sessionId: row.session_id, usedAt: row.used_at }
  }

  async save(row: SessionRow): Promise<void> {
    await this.prepare()
    await this.db.run('INSERT OR REPLACE INTO {browser} (id, session_id, used_at) VALUES (?, ?, ?)', ID, row.sessionId, row.usedAt)
  }

  async touch(sessionId: string, usedAt: number): Promise<boolean> {
    await this.prepare()
    const { changes } = await this.db.run('UPDATE {browser} SET used_at = ? WHERE id = ? AND session_id = ?', usedAt, ID, sessionId)
    return changes > 0
  }

  async remove(sessionId: string, usedBefore?: number): Promise<boolean> {
    await this.prepare()
    const db = this.db
    const { changes } =
      usedBefore === undefined
        ? await db.run('DELETE FROM {browser} WHERE id = ? AND session_id = ?', ID, sessionId)
        : await db.run('DELETE FROM {browser} WHERE id = ? AND session_id = ? AND used_at <= ?', ID, sessionId, usedBefore)
    return changes > 0
  }
}
