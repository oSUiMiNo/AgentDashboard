export interface MarkItem {
  pick: string
  line: number
}

export interface LocalMark extends MarkItem {
  place: string
  follow: 'up' | 'down' | null
}

export type Step = { index: number } | { edge: 'up' | 'down' } | null

export function findMark(items: readonly MarkItem[], mark: MarkItem): number {
  return items.reduce(
    (best, item, index) =>
      item.pick === mark.pick && (best < 0 || Math.abs(item.line - mark.line) < Math.abs(items[best].line - mark.line))
        ? index
        : best,
    -1,
  )
}

export function shownIndex(items: readonly MarkItem[], mark: MarkItem | null, cursor: number): number {
  if (mark === null) return cursor
  const found = findMark(items, mark)
  return found < 0 ? cursor : found
}

export function stepFrom(
  index: number,
  direction: 'up' | 'down',
  count: number,
  more: { above: boolean; below: boolean },
): Step {
  const next = index + (direction === 'up' ? -1 : 1)
  if (next >= 0 && next < count) return { index: next }
  return (direction === 'up' ? more.above : more.below) ? { edge: direction } : null
}

export function followed(items: readonly MarkItem[], mark: LocalMark, cursor: number): boolean {
  if (mark.follow === null) return false
  const found = findMark(items, mark)
  if (found < 0) return true
  if (cursor < 0) return false
  return mark.follow === 'down' ? cursor >= found : cursor <= found
}
