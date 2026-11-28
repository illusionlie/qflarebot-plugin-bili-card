import { describe, expect, it } from 'vitest'
import { coverKey, pickBest } from './match.js'
import type { SearchItem } from './bilibili.js'

function item(bvid: string, title: string, pic = ''): SearchItem {
  return { bvid, aid: 1, title, author: 'UP', pic, duration: 100, pubdate: 0, play: null }
}

const card = (title: string, cover?: string) => ({ title, source: '哔哩哔哩', via: 'text' as const, ...(cover ? { cover } : {}) })

describe('pickBest', () => {
  it('搜索结果带着高亮标签和全角竖线，照样认出同名的那条', () => {
    const result = pickBest(card('【4K】Never Gonna Give You Up - Rick Astley'), [
      item('BV1GJ411x7h7', 'Never Gonna Give You Up (Live 1987)'),
      item('BV1xx411c7mD', '<em class="keyword">4K</em> Never Gonna Give You Up｜Rick Astley'),
    ], 'exact')
    expect(result?.best.bvid).toBe('BV1xx411c7mD')
    expect(result?.best).toMatchObject({ exact: true, truncated: false, score: 1 })
    expect(result?.ties).toBe(1)
  })

  it('有好几个同名视频时取排在前面的，并报出同数', () => {
    const result = pickBest(card('某视频'), [item('BVAAAAAAAAAA', '某视频'), item('BVBBBBBBBBB', '某视频')], 'exact')
    expect(result?.best.bvid).toBe('BVAAAAAAAAAA')
    expect(result?.ties).toBe(2)
  })

  it('卡片标题被截断：默认模式认，严格模式不认', () => {
    const items = [item('BV1xx411c7mD', 'Never Gonna Give You Up - Rick Astley')]
    const truncated = card('Never Gonna Give You Up - Rick')
    expect(pickBest(truncated, items, 'exact')).toBeNull()
    expect(pickBest(truncated, items, 'normal')?.best).toMatchObject({ bvid: 'BV1xx411c7mD', truncated: true })
    expect(pickBest(truncated, items, 'fuzzy')?.best).toMatchObject({ bvid: 'BV1xx411c7mD', truncated: true })
  })

  it('只是很像的标题：只在 fuzzy 模式下、且是唯一最优解时才认', () => {
    const items = [item('BV1xx411c7mD', 'Never Gonna Give You Lyric HD')]
    const near = card('Never Gonna Give You lyrics HD')
    expect(pickBest(near, items, 'exact')).toBeNull()
    expect(pickBest(near, items, 'normal')).toBeNull()
    expect(pickBest(near, items, 'fuzzy')?.best).toMatchObject({ bvid: 'BV1xx411c7mD', exact: false, truncated: false })
    // 两个一样像的 → 说不准，不认
    expect(pickBest(near, [...items, item('BVCCCCCCCCC', 'Never Gonna Give You Lyric HD')], 'fuzzy')).toBeNull()
  })

  it('系列里只差集数的几集不会被认成同一集', () => {
    expect(pickBest(card('某某日常 第2话'), [item('BV1GJ411x7h7', '某某日常 第1话'), item('BV1xx411c7mD', '某某日常 第3话')], 'fuzzy')).toBeNull()
  })

  it('封面文件名对得上就算精确命中，@ 后面的缩略参数不算', () => {
    expect(coverKey('//i0.hdslb.com/bfs/archive/7cd084941338484aae1ad9425b84077c.jpg@480w_270h_1c.webp')).toBe('7cd084941338484aae1ad9425b84077c.jpg')
    expect(coverKey('https://qq.ugcimg.cn/v1/abc')).toBe('')
    const result = pickBest(card('完全不一样的标题', 'https://i0.hdslb.com/bfs/archive/7cd084941338484aae1ad9425b84077c.jpg'), [
      item('BV1xx411c7mD', '另一个标题', '//i0.hdslb.com/bfs/archive/7cd084941338484aae1ad9425b84077c.jpg@480w_270h_1c.webp'),
    ], 'exact')
    expect(result?.best).toMatchObject({ bvid: 'BV1xx411c7mD', exact: true })
  })

  it('标题是空的、结果是空的、都对不上 → null', () => {
    expect(pickBest(card(''), [item('BV1xx411c7mD', 'x')], 'fuzzy')).toBeNull()
    expect(pickBest(card('某视频'), [], 'fuzzy')).toBeNull()
    expect(pickBest(card('毫不相干'), [item('BV1xx411c7mD', '某某日常 第1话')], 'fuzzy')).toBeNull()
  })
})
