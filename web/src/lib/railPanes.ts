/**
 * レール（面を横に並べる入れ物）の面を、キーボードと読み上げで行き来するための純関数と定数。
 *
 * **測る・DOM を触るのは `useRailPanes`。ここは「どの面へ動くか」「何と読ませるか」だけを決める**
 * （`railPan.ts` と `useRailPan.ts` の分け方と同じ）。
 */

export const PANE_ATTR = 'data-rail-pane'

export const PANE_TITLE_ATTR = 'data-rail-title'

export const RAIL_LABEL = '横に並んだ面（面に移って ← → で隣の面へ）'

/** `index` は 0 始まり。表示は 1 始まりへ直す。 */
export function paneLabel(index: number, total: number, title?: string): string {
  const base = `${total}面中の${index + 1}面目`
  return title ? `${base}：${title}` : base
}

/**
 * レールの左端にいちばん近い左端を持つ面の添字。同じ距離なら前の面。
 * 面が無ければ -1。
 */
export function nearestPaneIndex(lefts: number[], railLeft: number): number {
  let best = -1
  let bestDistance = Number.POSITIVE_INFINITY
  for (let i = 0; i < lefts.length; i += 1) {
    const distance = Math.abs(lefts[i]! - railLeft)
    if (distance < bestDistance) {
      best = i
      bestDistance = distance
    }
  }
  return best
}

/**
 * キーが指す面の添字。**動けないとき（端・未知のキー・面が無い）は null。**
 *
 * 端で止まる（回り込まない）。null を返すことで、呼び出し側は
 * `preventDefault` も呼ばずに素通りさせられる。
 */
export function keyTarget(key: string, current: number, total: number): number | null {
  if (total <= 0 || current < 0 || current >= total) {
    return null
  }
  let target: number
  switch (key) {
    case 'ArrowLeft':
      target = current - 1
      break
    case 'ArrowRight':
      target = current + 1
      break
    case 'Home':
      target = 0
      break
    case 'End':
      target = total - 1
      break
    default:
      return null
  }
  if (target < 0 || target >= total || target === current) {
    return null
  }
  return target
}

export function scrollLeftFor(paneLeft: number, railLeft: number, scrollLeft: number): number {
  return paneLeft - railLeft + scrollLeft
}
