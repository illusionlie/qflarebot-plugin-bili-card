/**
 * wbi 签名。B 站一部分接口（搜索、wbi/view）要求查询参数带 `wts`（秒级时间戳）和 `w_rid`（MD5 签名），
 * 密钥每天换，从 nav 接口里那两张图片的文件名取。
 */
import { md5 } from './md5.js'

/** 混淆表：把 img_key + sub_key 拼成的 64 个字符按这张表打乱，取前 32 位当签名密钥 */
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
]

export interface WbiKeys {
  imgKey: string
  subKey: string
}

/** 两把 key 拼起来必须是 64 个字符，否则表里的下标会越界——这种残缺 key 签出来的签名必然被拒，直接当无效 */
export function getMixinKey(raw: string): string {
  if (raw.length < 64) return ''
  let key = ''
  for (const index of MIXIN_KEY_ENC_TAB) key += raw[index]
  return key.slice(0, 32)
}

/** nav 接口给的图片地址形如 `https://i0.hdslb.com/bfs/wbi/<key>.png`，key 就是去掉扩展名的文件名 */
export function keyFromUrl(url: string): string {
  return url.slice(url.lastIndexOf('/') + 1).replace(/\.[^.]*$/, '')
}

/**
 * 给查询参数补上签名，返回排好序、可直接拼进地址的查询串。
 * 参数按键名排序，值里滤掉 `!'()*`，按 encodeURIComponent 编码（空格编成 %20）后用 & 连起来，末尾接上密钥做 MD5。
 * 编码方式跟着 API 文档的参考实现走，别换成 URLSearchParams（它把空格编成 +）——签出来对不对只有线上说了算。
 */
export function signWbi(
  params: Record<string, string | number>,
  keys: WbiKeys,
  now: number = Math.round(Date.now() / 1000),
): string {
  const mixinKey = getMixinKey(keys.imgKey + keys.subKey)
  const query = Object.entries({ ...params, wts: now })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value).replace(/[!'()*]/g, ''))}`)
    .join('&')
  return `${query}&w_rid=${md5(query + mixinKey)}`
}
