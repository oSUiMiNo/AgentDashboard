import type { FlatRow, FoldSpan } from '@/stores/transcript'

export type OuterItem = { kind: 'row'; index: number } | { kind: 'body'; head: number; to: number }

export const bodyIdOf = (headId: string) => `${headId}#body`

export function outerItemsOf(rows: readonly FlatRow[], spans: readonly FoldSpan[]): OuterItem[] {
  const ends = new Map<number, number>()
  for (const { from, to, level } of spans) {
    if (level === 0 && from < to) ends.set(from, to)
  }
  const items: OuterItem[] = []
  for (let index = 0; index < rows.length; index += 1) {
    items.push({ kind: 'row', index })
    const to = ends.get(index)
    if (to !== undefined) {
      items.push({ kind: 'body', head: index, to })
      index = to
    }
  }
  return items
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
  const row = rows[item.index]!
  return (row.kind === 'node' ? row.key : undefined) ?? row.id
}
