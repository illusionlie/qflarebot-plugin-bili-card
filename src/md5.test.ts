import { describe, expect, it } from 'vitest'
import { md5 } from './md5.js'

// 前六条是 RFC 1321 的标准向量，其余由 `node:crypto` 现算（长度 55~65 是 MD5 补位的分界）
const VECTORS: Array<[string, string]> = [
  ['', 'd41d8cd98f00b204e9800998ecf8427e'],
  ['abc', '900150983cd24fb0d6963f7d28e17f72'],
  ['message digest', 'f96b697d7cb7938d525a2f31aaf161d0'],
  ['abcdefghijklmnopqrstuvwxyz', 'c3fcd3d76192e4007dfb496cca67e13b'],
  ['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', 'd174ab98d277d9f5a5611c2c9f419d9f'],
  ['12345678901234567890123456789012345678901234567890123456789012345678901234567890', '57edf4a22be3c955ac49da2e2107b67a'],
  ['a'.repeat(55), 'ef1772b6dff9a122358552954ad0df65'],
  ['a'.repeat(56), '3b0c8ac703f828b04c6c197006d17218'],
  ['a'.repeat(57), '652b906d60af96844ebd21b674f35e93'],
  ['a'.repeat(63), 'b06521f39153d618550606be297466d5'],
  ['a'.repeat(64), '014842d480b571495a4a0363793f7367'],
  ['a'.repeat(65), 'c743a45e0d2e6a95cb859adae0248435'],
  ['a'.repeat(119), '8a7bd0732ed6a28ce75f6dabc90e1613'],
  ['a'.repeat(120), '5f61c0ccad4cac44c75ff505e1f1e537'],
  ['哔哩哔哩 (゜-゜)つロ 干杯~-bilibili', 'b1b6989d1bc30f79507f429ed87517e0'],
  ['foo=114&bar=514&baz=1919810&wts=1702204169', 'a70c9aeae8786cc6ed2ba6fd7934d351'],
  ['éàüß¡¿€ 你好 🎬', '78f35ea967ea673b88d6028da3fd89ab'],
]

describe('md5', () => {
  for (const [text, digest] of VECTORS) {
    it(`${JSON.stringify(text.length > 24 ? `${text.slice(0, 12)}…(${text.length})` : text)} → ${digest}`, () => {
      expect(md5(text)).toBe(digest)
      // 传字节和传字符串结果一致
      expect(md5(new TextEncoder().encode(text))).toBe(digest)
    })
  }
})
