import { describe, expect, it } from 'vitest'
import { collectStrings, findBiliRef, findRefInStrings, hasBiliWord, hostOf, isBiliHost, stringVariants } from './links.js'

describe('findBiliRef', () => {
  it('视频页地址里的 BV 号，后面跟中文和全角标点也不会吞进去', () => {
    expect(findBiliRef('看这个 https://www.bilibili.com/video/BV1xx411c7mD/?p=1，好笑')).toEqual({ kind: 'bvid', bvid: 'BV1xx411c7mD' })
    expect(findBiliRef('https://m.bilibili.com/video/BV1GJ411x7h7。')).toEqual({ kind: 'bvid', bvid: 'BV1GJ411x7h7' })
  })

  it('bvid 参数与 av 号', () => {
    expect(findBiliRef('https://www.bilibili.com/medialist/play/1?bvid=BV1xx411c7mD')).toEqual({ kind: 'bvid', bvid: 'BV1xx411c7mD' })
    expect(findBiliRef('http://www.bilibili.com/video/av170001')).toEqual({ kind: 'aid', aid: '170001' })
  })

  it('b23 短链只留短码，丢掉分享参数和尾巴上的句号', () => {
    expect(findBiliRef('https://b23.tv/2PFeKuq?share_medium=android&share_source=qq.')).toEqual({
      kind: 'short',
      url: 'https://b23.tv/2PFeKuq',
    })
    expect(findBiliRef('https://bili2233.cn/abc123')).toEqual({ kind: 'short', url: 'https://bili2233.cn/abc123' })
  })

  it('bilibili.com 下的其它地址', () => {
    expect(findBiliRef('https://www.bilibili.com/list/123?sid=456')).toEqual({ kind: 'url', url: 'https://www.bilibili.com/list/123?sid=456' })
  })

  it('光秃秃的 BV 号默认不认，开了才认；贴着字母数字的不算', () => {
    expect(findBiliRef('av123 BV1xx411c7mD')).toBeNull()
    expect(findBiliRef('av123 BV1xx411c7mD', { bare: true })).toEqual({ kind: 'bvid', bvid: 'BV1xx411c7mD' })
    expect(findBiliRef('xBV1xx411c7mDx BV1xx411c7mDx', { bare: true })).toBeNull()
  })

  it('QQ 中转页默认不认，开了才认', () => {
    const relay = 'https://m.q.qq.com/a/s/b11e1a2daccea847961f34dfef596b4d'
    expect(findBiliRef(relay)).toBeNull()
    expect(findBiliRef(`${relay}?x=1`, { relay: true })).toEqual({ kind: 'relay', url: relay })
    expect(findBiliRef('https://m.q.qq.com/other/path', { relay: true })).toBeNull()
  })

  it('多种线索并存时取最省事的：BV 号 > av 号 > 短链 > 网页', () => {
    expect(findBiliRef('https://b23.tv/abc https://www.bilibili.com/video/BV1xx411c7mD', { relay: true })).toEqual({
      kind: 'bvid',
      bvid: 'BV1xx411c7mD',
    })
    expect(findBiliRef('https://m.q.qq.com/a/s/abc https://b23.tv/abc', { relay: true })).toEqual({ kind: 'short', url: 'https://b23.tv/abc' })
  })

  it('不是 B 站的地址不认', () => {
    expect(findBiliRef('https://qq.ugcimg.cn/v1/abc https://example.com/bilibili.com/video/BV1xx411c7mD')).toBeNull()
  })
})

describe('stringVariants', () => {
  it('还原 JSON 转义的斜杠（一层或几层）', () => {
    expect(stringVariants('https:\\/\\/b23.tv\\/abc')).toEqual(['https:\\/\\/b23.tv\\/abc', 'https://b23.tv/abc'])
    expect(stringVariants('https:\\\\/\\\\/b23.tv')).toEqual(['https:\\\\/\\\\/b23.tv', 'https://b23.tv'])
    expect(stringVariants('https:\\u002F\\u002Fb23.tv')).toEqual(['https:\\u002F\\u002Fb23.tv', 'https://b23.tv'])
  })

  it('还原被 urlencode 的整条地址，最多两层', () => {
    expect(stringVariants('u=https%3A%2F%2Fb23.tv%2Fabc')).toEqual([
      'u=https%3A%2F%2Fb23.tv%2Fabc',
      'u=https://b23.tv/abc',
    ])
    expect(stringVariants('https%253A%252F%252Fb23.tv%252Fabc').at(-1)).toBe('https://b23.tv/abc')
  })

  it('没有伪装或解不动时只有原样', () => {
    expect(stringVariants('plain text')).toEqual(['plain text'])
    expect(stringVariants('100% 确定')).toEqual(['100% 确定'])
  })
})

describe('findRefInStrings', () => {
  it('卡片被序列化了两遍也能找到', () => {
    const strings = collectStrings({
      fields: { jump_url: '{"url":"https:\\/\\/b23.tv\\/2PFeKuq?share_source=qq"}' },
    })
    expect(findRefInStrings(strings)).toEqual({ kind: 'short', url: 'https://b23.tv/2PFeKuq' })
  })

  it('值是 JSON 文本时会被拆开', () => {
    expect(collectStrings({ a: '{"b":["x","y"]}', c: 'not json {' , d: ['z'] })).toEqual(['{"b":["x","y"]}', 'x', 'y', 'not json {', 'z'])
  })
})

describe('hostOf / isBiliHost / hasBiliWord', () => {
  it('主机名小写化，坏地址给空串', () => {
    expect(hostOf('HTTPS://B23.TV/x')).toBe('b23.tv')
    expect(hostOf('not a url')).toBe('')
  })

  it('只认 bilibili.com 本身和它的子域', () => {
    expect(isBiliHost('bilibili.com')).toBe(true)
    expect(isBiliHost('www.bilibili.com')).toBe(true)
    expect(isBiliHost('b23.tv')).toBe(true)
    expect(isBiliHost('notbilibili.com')).toBe(false)
    expect(isBiliHost('bilibili.com.evil.example')).toBe(false)
  })

  it('认得出 B 站的各种叫法', () => {
    expect(hasBiliWord('哔哩哔哩')).toBe(true)
    expect(hasBiliWord('BiliBili 干杯')).toBe(true)
    expect(hasBiliWord('来源：B站')).toBe(true)
    expect(hasBiliWord('b 站')).toBe(true)
    expect(hasBiliWord('腾讯视频')).toBe(false)
  })
})
