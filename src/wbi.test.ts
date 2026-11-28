import { describe, expect, it } from 'vitest'
import { getMixinKey, keyFromUrl, signWbi } from './wbi.js'

// B 站 API 文档（bilibili-API-collect）里给的那组示例密钥
const KEYS = { imgKey: '7cd084941338484aae1ad9425b84077c', subKey: '4932caff0ff746eab6f01bf08b70ac45' }

describe('wbi', () => {
  it('混淆表算出的 mixin key 与文档一致', () => {
    expect(getMixinKey(KEYS.imgKey + KEYS.subKey)).toBe('ea1db124af3c7062474693fa704f4ff8')
  })

  it('key 长度不足时不会越界报错', () => {
    expect(getMixinKey('abc')).toBe('')
    expect(getMixinKey('a'.repeat(64))).toBe('a'.repeat(32))
  })

  it('从图片地址里取 key', () => {
    expect(keyFromUrl('https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png')).toBe(KEYS.imgKey)
    expect(keyFromUrl('https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png')).toBe(KEYS.subKey)
  })

  it('按文档算法签名：参数按键名排序，补 wts，末尾接 w_rid（参考值由 node:crypto 独立算出）', () => {
    expect(signWbi({ foo: '114', bar: '514', baz: 1919810 }, KEYS, 1702204169)).toBe(
      'bar=514&baz=1919810&foo=114&wts=1702204169&w_rid=6149fdadf571698ca7e6a567265cd0ee',
    )
  })

  it('中文、空格、括号、感叹号：空格编成 %20，!\'()* 直接丢掉', () => {
    expect(signWbi({ search_type: 'video', keyword: '【4K】Never Gonna Give You Up - Rick Astley (Official Video) - 快乐!', page: 1 }, KEYS, 1702204169)).toBe(
      'keyword=%E3%80%904K%E3%80%91Never%20Gonna%20Give%20You%20Up%20-%20Rick%20Astley%20Official%20Video%20-%20%E5%BF%AB%E4%B9%90&page=1&search_type=video&wts=1702204169&w_rid=4d072c2d59e907893452965d23c0baa2',
    )
  })

  it('不传时间就用当前时间，wts 落在最近一分钟内', () => {
    const wts = Number(/(?:^|&)wts=(\d+)/.exec(signWbi({ keyword: 'x' }, KEYS))![1])
    expect(Math.abs(Date.now() / 1000 - wts)).toBeLessThan(60)
  })
})
