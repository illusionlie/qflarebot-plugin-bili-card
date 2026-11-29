import { describe, expect, it } from 'vitest'
import { ensureSessionTable, TableSessionStore, type SessionDb } from './store.js'
import { missingDb, sqliteDb } from './test-helpers.js'

describe('会话登记处（D1 里那一行）', () => {
  it('没登记过：load 回 null', async () => {
    const store = new TableSessionStore(sqliteDb())
    expect(await store.load()).toBeNull()
  })

  it('save 登记一行；再 save 覆盖成新的会话（永远只有一行）', async () => {
    const db = sqliteDb()
    const store = new TableSessionStore(db)
    await store.save({ sessionId: 'first', usedAt: 100 })
    await store.save({ sessionId: 'second', usedAt: 200 })
    expect(await store.load()).toEqual({ sessionId: 'second', usedAt: 200 })
    expect(await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM {browser}')).toEqual({ n: 1 })
  })

  it('touch：把「有人在用」记到当前登记的会话上；会话对不上（或者行已经没了）回 false', async () => {
    const store = new TableSessionStore(sqliteDb())
    expect(await store.touch('nobody', 1)).toBe(false)
    await store.save({ sessionId: 'first', usedAt: 100 })
    expect(await store.touch('first', 150)).toBe(true)
    expect(await store.load()).toEqual({ sessionId: 'first', usedAt: 150 })
    expect(await store.touch('second', 150)).toBe(false)
  })

  it('remove 不带条件：这一行指向这个会话就删', async () => {
    const store = new TableSessionStore(sqliteDb())
    await store.save({ sessionId: 'first', usedAt: 100 })
    expect(await store.remove('second')).toBe(false)
    expect(await store.remove('first')).toBe(true)
    expect(await store.load()).toBeNull()
    // 已经没了就删不成——几个 isolate 同时到点，只有第一个算数
    expect(await store.remove('first')).toBe(false)
  })

  it('remove 带「闲置到这个时间为止」：只删确实闲置够了的', async () => {
    const store = new TableSessionStore(sqliteDb())
    await store.save({ sessionId: 'first', usedAt: 1_000 })
    // 最后一次用是第 1000 毫秒，空闲窗口 5 秒：第 5999 毫秒时（- 5000 = 999）还没闲置够
    expect(await store.remove('first', 999)).toBe(false)
    expect(await store.load()).not.toBeNull()
    // 第 6000 毫秒（- 5000 = 1000）刚好够，<= 就删得成
    expect(await store.remove('first', 1_000)).toBe(true)
    expect(await store.load()).toBeNull()
  })

  it('表是 onInstall 建的；没建过也能用——用之前自己补建，之后不再重复建', async () => {
    const db = sqliteDb()
    const execs: string[] = []
    const counting: SessionDb = {
      exec: async (sql) => {
        execs.push(sql)
        await db.exec(sql)
      },
      run: db.run.bind(db),
      first: db.first.bind(db),
    }
    const store = new TableSessionStore(counting)
    await store.save({ sessionId: 'first', usedAt: 1 })
    await store.load()
    expect(execs).toHaveLength(1)
    expect(execs[0]).toContain('CREATE TABLE IF NOT EXISTS {browser}')
    expect(await store.load()).toEqual({ sessionId: 'first', usedAt: 1 })

    // 已经确认过表在了（这个 isolate 之前问过）：直接用，不再跑一遍 DDL
    const ready = ensureSessionTable(counting)
    const again = new TableSessionStore(counting, ready)
    await ready
    execs.length = 0
    await again.load()
    expect(execs).toHaveLength(0)
  })

  it('D1 没绑：第一次用就失败，不吞错', async () => {
    const store = new TableSessionStore(missingDb())
    await expect(store.load()).rejects.toThrow('未绑定 D1')
  })
})
