import type { FlatRow, FoldSpan, PaneSpan } from '@/stores/transcript'

export type InnerItem = { kind: 'row'; index: number } | { kind: 'pane'; head: number; to: number; pane: PaneSpan }
export type OuterItem = InnerItem | { kind: 'body'; head: number; to: number }

export const bodyIdOf = (headId: string) => `${headId}#body`
export const paneIdOf = (headId: string) => `${headId}#pane`

const NO_BODIES: ReadonlyMap<number, number> = new Map()

function itemsOf(from: number, last: number, bodies: ReadonlyMap<number, number>, panes: readonly PaneSpan[]): OuterItem[] {
  const heads = new Map(panes.map((pane) => [pane.from, pane]))
  const items: OuterItem[] = []
  for (let index = from; index <= last; index += 1) {
    items.push({ kind: 'row', index })
    const to = bodies.get(index)
    const pane = heads.get(index)
    if (to !== undefined) {
      items.push({ kind: 'body', head: index, to })
      index = to
    } else if (pane) {
      items.push({ kind: 'pane', head: index, to: pane.to, pane })
      index = pane.to
    }
  }
  return items
}

export function outerItemsOf(rows: readonly FlatRow[], spans: readonly FoldSpan[], panes: readonly PaneSpan[] = []): OuterItem[] {
  const ends = new Map<number, number>()
  for (const { from, to, level } of spans) {
    if (level === 0 && from < to) ends.set(from, to)
  }
  return itemsOf(0, rows.length - 1, ends, panes)
}

/** 畳みの箱・面の中の項目（行か面）。 */
export function innerItemsOf(from: number, last: number, panes: readonly PaneSpan[]): InnerItem[] {
  return itemsOf(from, last, NO_BODIES, panes) as InnerItem[]
}

export function outerIndexOf(items: readonly OuterItem[], index: number): number {
  let low = 0
  let high = items.length - 1
  while (low <= high) {
    const middle = (low + high) >> 1
    const item = items[middle]!
    const first = item.kind === 'row' ? item.index : item.head + 1
    const last = item.kind === 'row' ? item.index : item.to
    if (index < first) high = middle - 1
    else if (index > last) low = middle + 1
    else return middle
  }
  return -1
}

export function outerKeyOf(rows: readonly FlatRow[], item: OuterItem): string {
  if (item.kind === 'body') return bodyIdOf(rows[item.head]!.id)
  if (item.kind === 'pane') return paneIdOf(rows[item.head]!.id)
  const row = rows[item.index]!
  return (row.kind === 'node' ? row.key : undefined) ?? row.id
}

/** 送る箱（畳みの中・面の中）を先祖まで全部重ねた、縦に見える範囲。 */
export function visibleRangeOf(element: Element, top: number, bottom: number): { top: number; bottom: number } {
  for (let box = element.closest('[data-fold-scroll]'); box; box = box.parentElement?.closest('[data-fold-scroll]') ?? null) {
    const rect = box.getBoundingClientRect()
    top = Math.max(top, rect.top)
    bottom = Math.min(bottom, rect.bottom)
  }
  return { top, bottom }
}
