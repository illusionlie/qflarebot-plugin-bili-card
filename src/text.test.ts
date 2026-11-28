import { describe, expect, it } from 'vitest'
import {
  cleanTitle,
  compareTitles,
  decodeEntities,
  formatCount,
  formatDate,
  formatDuration,
  isAppName,
  normalizeTitle,
  searchKeywords,
} from './text.js'

describe('decodeEntities', () => {
  it('解一层命名实体与数字实体', () => {
    expect(decodeEntities('&quot;a&quot; &amp; &lt;b&gt; &#39;c&#39; &#x1f600;&nbsp;x')).toBe(`"a" & <b> 'c' 😀 x`)
  })

  it('只解一层', () => {
    expect(decodeEntities('&amp;lt;')).toBe('&lt;')
  })

  it('不认识的实体原样保留，没有 & 的串直接返回', () => {
    expect(decodeEntities('&foobar; a&#xZZ;')).toBe('&foobar; a&#xZZ;')
    expect(decodeEntities('plain')).toBe('plain')
  })
})

describe('normalizeTitle', () => {
  it('丢标点和空格，转小写', () => {
    expect(normalizeTitle('【4K】Never Gonna Give You Up - Rick Astley')).toBe('4knevergonnagiveyouuprickastley')
  })

  it('去掉搜索结果的高亮标签并解实体', () => {
    expect(normalizeTitle('<em class="keyword">洛克</em>王国&amp;Friends')).toBe('洛克王国friends')
  })

  it('全角转半角，圈码数字转阿拉伯数字', () => {
    expect(normalizeTitle('第①话　Ｔｅｓｔ！')).toBe('第1话test')
  })

  it('丢 emoji，带不带变体选择符结果一样', () => {
    expect(normalizeTitle('🎬 标题 ❤️')).toBe('标题')
    expect(normalizeTitle('🎬 标题 ❤')).toBe('标题')
  })
})

describe('cleanTitle / isAppName', () => {
  it('去掉小程序前缀并收拢空白', () => {
    expect(cleanTitle('[QQ小程序]某某视频')).toBe('某某视频')
    expect(cleanTitle('【QQ小程序】 某某  视频')).toBe('某某 视频')
    expect(cleanTitle('[QQ小程序][小程序]x')).toBe('x')
    expect(cleanTitle('[微信小程序]打卡')).toBe('打卡')
  })

  it('认得 App 名', () => {
    for (const name of ['哔哩哔哩', 'QQ小程序', 'B站', '【哔哩哔哩】', '']) expect(isAppName(name)).toBe(true)
    expect(isAppName('某某视频')).toBe(false)
    expect(isAppName('b站Up主的日常')).toBe(false)
  })
})

describe('compareTitles', () => {
  it('写法不同但归一化后一样 → 精确命中', () => {
    expect(
      compareTitles('【4K】Never Gonna Give You Up - Rick Astley', '<em class="keyword">4K</em> Never GONNA give you up｜Rick Astley'),
    ).toEqual({ score: 1, exact: true, truncated: false })
  })

  it('卡片标题被截断 → 按前缀命中', () => {
    const match = compareTitles('Never Gonna Give You Up - Rick', 'Never Gonna Give You Up - Rick Astley')
    expect(match.truncated).toBe(true)
    expect(match.exact).toBe(false)
    expect(match.score).toBeGreaterThan(0.9)
    expect(match.score).toBeLessThan(1)
  })

  it('太短的前缀不算命中，防止「【钢琴】」配到一切', () => {
    expect(compareTitles('【钢琴】演奏', '【钢琴】演奏肖邦夜曲第一首完整版')).toMatchObject({ truncated: false, exact: false })
  })

  it('同一系列的不同集不算命中', () => {
    const match = compareTitles('某某日常 第1话', '某某日常 第2话')
    expect(match).toMatchObject({ exact: false, truncated: false })
    expect(match.score).toBeCloseTo(1 - 1 / 7, 10)
  })

  it('有一边是空的 → 0 分', () => {
    expect(compareTitles('', 'x')).toEqual({ score: 0, exact: false, truncated: false })
    expect(compareTitles('x', '【】')).toEqual({ score: 0, exact: false, truncated: false })
  })
})

describe('searchKeywords', () => {
  it('先给原标题，再给去掉符号的宽松版', () => {
    expect(searchKeywords('【4K】Never Gonna Give You Up｜Rick Astley')).toEqual([
      '【4K】Never Gonna Give You Up｜Rick Astley',
      '4K Never Gonna Give You Up Rick Astley',
    ])
  })

  it('没有符号时不重复，空标题给空数组', () => {
    expect(searchKeywords('普通标题而已')).toEqual(['普通标题而已'])
    expect(searchKeywords('[QQ小程序]')).toEqual([])
  })
})

describe('格式化', () => {
  it('时长', () => {
    expect(formatDuration(0)).toBe('0:00')
    expect(formatDuration(754)).toBe('12:34')
    expect(formatDuration(3661)).toBe('1:01:01')
  })

  it('数字过万折算', () => {
    expect(formatCount(9999)).toBe('9999')
    expect(formatCount(10000)).toBe('1万')
    expect(formatCount(12345)).toBe('1.2万')
    expect(formatCount(123456789)).toBe('12346万')
  })

  it('投稿日期按北京时间', () => {
    // 2024-12-31 23:59:59 UTC，在北京已经是元旦
    expect(formatDate(1735689599)).toBe('2025-01-01')
    expect(formatDate(1735660800)).toBe('2025-01-01')
    expect(formatDate(1735747200)).toBe('2025-01-02')
  })
})
