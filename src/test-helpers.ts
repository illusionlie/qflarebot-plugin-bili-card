/**
 * 只给测试用：拿 Node 自带的 SQLite 当 D1 的替身，让插件写的 SQL 真跑一遍（语法、changes 计数都骗不了人）。
 * 不装 @types/node——插件本身一点都用不着 Node——所以按运行时取模块，类型自己写个最小的
 */
import { tablePrefix } from '@qqbot/sdk/sqlScope'
import type { ScopedDB } from '@qqbot/sdk'

interface Statement {
  run(...params: unknown[]): { changes: number | bigint }
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

interface Database {
  exec(sql: string): void
  prepare(sql: string): Statement
}

const nodeSqlite: string = 'node:sqlite'
const { DatabaseSync } = (await import(nodeSqlite)) as { DatabaseSync: new (path: string) => Database }

/** 线上的前缀和插件名走同一套规则（bili-card → p_bili_card_，连字符会被换成下划线） */
const PREFIX = tablePrefix('bili-card')

const expand = (sql: string): string => sql.replace(/\{(\w+)\}/g, `${PREFIX}$1`)

export function sqliteDb(): ScopedDB {
  const db = new DatabaseSync(':memory:')
  return {
    table: (name) => PREFIX + name,
    async exec(sql) {
      db.exec(expand(sql))
    },
    async run(sql, ...params) {
      return { changes: Number(db.prepare(expand(sql)).run(...params).changes) }
    },
    async all<T>(sql: string, ...params: unknown[]): Promise<T[]> {
      return db.prepare(expand(sql)).all(...params) as T[]
    },
    async first<T>(sql: string, ...params: unknown[]): Promise<T | null> {
      return (db.prepare(expand(sql)).get(...params) as T | undefined) ?? null
    },
  }
}

/** 什么都没绑的 D1：和线上没配 d1_databases 时一样，每个方法都抛 */
export function missingDb(): ScopedDB {
  const missing = async (): Promise<never> => {
    throw new Error('未绑定 D1（wrangler.jsonc 的 d1_databases），插件无法使用 ctx.db')
  }
  return { table: (name) => PREFIX + name, exec: missing, run: missing, all: missing, first: missing }
}
