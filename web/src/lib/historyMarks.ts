/**
 * 履歴の検索で見つけた語の印（操作の強化 設計§4-7）。
 *
 * ファイルビュアの検索（`lib/fileSearch.ts`）と同じく、**DOM を書き換えず**、`Range` へ名前を付けて
 * 塗る（CSS Custom Highlight API）。構造化ビューは行を仮想化して `react-markdown` で組むので、
 * `<mark>` を差し込むと再描画と取り合う。
 *
 * # 横並びの区画が同時に開いても取り合わない
 *
 * PJT 専用画面では複数のセッションが並び、それぞれが検索を開ける。印の名前は全体で1組なので、
 * 持ち主（区画）ごとの範囲を表へ置き、**塗るときに全部を合わせる**。1つの区画が閉じても、
 * ほかの区画の印は消えない。
 *
 * 印が描けない環境（jsdom・古いブラウザ）では黙って何もしない。件数と送りはそのまま動く。
 */

import { supportsHighlight } from '@/lib/fileSearch'

const ALL = 'history-find'
const CURRENT = 'history-find-current'

interface Marks {
  ranges: Range[]
  current: Range | null
}

const owners = new Map<string, Marks>()

function paint(): void {
  if (!supportsHighlight()) {
    return
  }
  const all = new Highlight()
  const current = new Highlight()
  for (const marks of owners.values()) {
    for (const range of marks.ranges) {
      if (range !== marks.current) {
        all.add(range)
      }
    }
    if (marks.current) {
      current.add(marks.current)
    }
  }
  if (all.size === 0) {
    CSS.highlights.delete(ALL)
  } else {
    CSS.highlights.set(ALL, all)
  }
  if (current.size === 0) {
    CSS.highlights.delete(CURRENT)
  } else {
    CSS.highlights.set(CURRENT, current)
  }
}

export function setMarks(owner: string, ranges: Range[], current: Range | null): void {
  owners.set(owner, { ranges, current })
  paint()
}

export function clearMarks(owner: string): void {
  if (owners.delete(owner)) {
    paint()
  }
}

export function currentMarkOf(owner: string): Range | null {
  return owners.get(owner)?.current ?? null
}

export function rowIdOfRange(range: Range): string | null {
  const start = range.startContainer
  const element = start instanceof Element ? start : start.parentElement
  const row = element?.closest<HTMLElement>('[data-row-id]')
  return row?.dataset.nodeId ?? row?.dataset.rowId ?? null
}

function isScrollable(element: HTMLElement): boolean {
  if (element.scrollHeight <= element.clientHeight + 1) {
    return false
  }
  const overflow = getComputedStyle(element).overflowY
  return overflow === 'auto' || overflow === 'scroll'
}

export interface VisibleBand {
  top: number
  bottom: number
}

/**
 * いま見ている当たりを、入れ子のスクロール箱の中と履歴の窓の中の両方で見える位置へ運ぶ。
 * すでに見えていれば動かさない。見えたら `true`。
 */
export function bringRangeIntoView(range: Range, tree: HTMLElement, band: VisibleBand): boolean {
  const start = range.startContainer
  let element: HTMLElement | null = start instanceof HTMLElement ? start : start.parentElement
  while (element && element !== tree) {
    if (isScrollable(element)) {
      const box = element.getBoundingClientRect()
      const rect = range.getBoundingClientRect()
      if (rect.top < box.top || rect.bottom > box.bottom) {
        element.scrollTop += rect.top - box.top - (box.height - rect.height) / 2
      }
    }
    element = element.parentElement
  }
  const rect = range.getBoundingClientRect()
  if (rect.height === 0 && rect.width === 0) {
    return false
  }
  if (rect.top >= band.top && rect.bottom <= band.bottom) {
    return true
  }
  tree.scrollTop += rect.top - band.top - (band.bottom - band.top - rect.height) / 2
  return false
}

export function visibleBandOf(
  treeTop: number,
  treeBottom: number,
  bottomInset: number,
  barBottom: number | null,
): VisibleBand {
  const top = Math.max(treeTop + 8, barBottom === null ? Number.NEGATIVE_INFINITY : barBottom + 8)
  return { top, bottom: treeBottom - bottomInset - 8 }
}
