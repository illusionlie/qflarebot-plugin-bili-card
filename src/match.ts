/**
 * 从搜索结果里挑出卡片对应的那条视频。
 *
 * 卡片上只有标题能用来比对（UP 主、时长、播放量连原生卡片里都没有），而 B 站同名的视频不少：
 * 搬运、系列里标题只差集数的那几集。所以宁缺毋滥——对不上就当没搜到，由调用方决定沉默还是提示。
 */
import { compareTitles } from './text.js'
import type { CardInfo } from './card.js'
import type { SearchItem } from './bilibili.js'

/**
 * exact：只认归一化后完全一样的标题（或封面文件名相同）；
 * normal：再认「卡片标题是对方开头」的截断情况（默认）；
 * fuzzy：再放宽到编辑距离很近的标题，且必须是唯一的最优解
 */
export type MatchMode = 'exact' | 'normal' | 'fuzzy'

export interface Candidate extends SearchItem {
  score: number
  exact: boolean
  truncated: boolean
}

export interface MatchResult {
  best: Candidate
  /** 和最佳同分的候选个数（含最佳自己），大于 1 说明有同名视频 */
  ties: number
}

const FUZZY_MIN_SCORE = 0.9
const EPSILON = 1e-9

/** B 站图床上的封面地址形如 `//i0.hdslb.com/bfs/archive/<文件名>.jpg`，文件名相同就是同一张图 */
export function coverKey(url: string): string {
  const match = /bfs\/archive\/([^/?#@]+)/i.exec(url)
  return match ? match[1]! : ''
}

function acceptable(candidate: Candidate, mode: MatchMode): boolean {
  if (candidate.exact) return true
  if (candidate.truncated) return mode !== 'exact'
  return mode === 'fuzzy' && candidate.score >= FUZZY_MIN_SCORE
}

/** 挑出最像的一条；没有够格的返回 null。结果保持 B 站给的排序，同分时取排在前面的 */
export function pickBest(card: CardInfo, items: readonly SearchItem[], mode: MatchMode): MatchResult | null {
  const wantedCover = coverKey(card.cover ?? '')
  let best: Candidate | null = null
  let ties = 0
  for (const item of items) {
    const byCover = wantedCover !== '' && coverKey(item.pic) === wantedCover
    const match = byCover ? { score: 1, exact: true, truncated: false } : compareTitles(card.title, item.title)
    const candidate: Candidate = { ...item, score: match.score, exact: match.exact, truncated: match.truncated }
    if (!acceptable(candidate, mode)) continue
    if (best === null || candidate.score > best.score + EPSILON) {
      best = candidate
      ties = 1
    } else if (Math.abs(candidate.score - best.score) <= EPSILON) {
      ties += 1
    }
  }
  // 只是「很像」却有好几个一样像的，说不准是哪个，不如不说
  if (best !== null && !best.exact && !best.truncated && ties > 1) return null
  return best === null ? null : { best, ties }
}
