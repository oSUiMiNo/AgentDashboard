import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { useVirtualizer, type VirtualItem, type Virtualizer } from '@tanstack/react-virtual'
import { bodyIdOf } from '@/lib/foldBody'
import { keepAtEnd } from '@/lib/keepAtEnd'
import type { CardId } from '@/lib/protocol'
import type { FlatRow, FoldSpan } from '@/stores/transcript'
import { FoldEnd } from './FoldEnd'
import { RowShell } from './RowShell'
import { ESTIMATED_ROW, PLANE_STEP_REM, measureShownRow } from './rowModel'
import { useToggleAnchor } from './useToggleAnchor'

const ROOM_FOR_FOOT_PX = 80

export interface BodyMemory {
  top: number
  atEnd: boolean
  sizes: VirtualItem[]
}

export interface BodyHandle {
  toRow: (index: number) => void
  reset: () => void
}

export function FoldBody({
  cardId,
  rows,
  spans,
  head,
  to,
  headSize,
  memory,
  handles,
  onHush,
  onClose,
  onShown,
}: {
  cardId: CardId
  rows: readonly FlatRow[]
  spans: readonly FoldSpan[]
  head: number
  to: number
  headSize: number
  memory: Map<string, BodyMemory>
  handles: Map<string, BodyHandle>
  onHush: () => void
  onClose: (row: FlatRow) => void
  onShown: () => void
}) {
  const header = rows[head]!
  const key = bodyIdOf(header.id)
  const end = rows[to]?.kind === 'fold-end' ? rows[to] : undefined
  const from = head + 1
  const last = end ? to - 1 : to
  const bodyRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const virtualizerRef = useRef<Virtualizer<HTMLDivElement, Element> | null>(null)
  const rowsRef = useRef(rows)
  rowsRef.current = rows
  const [saved] = useState(() => memory.get(key))
  const range = useRef({ from, last })
  range.current = { from, last }
  const headOffset = useCallback(
    (index: number) => virtualizerRef.current?.getOffsetForIndex(index - range.current.from, 'center')?.[0],
    [],
  )
  const toggle = useToggleAnchor({ cardId, scrollRef, virtualizerRef, rowsRef, headOffset, onHush })
  const itemKey = useCallback((index: number) => rows[from + index]?.id ?? index, [rows, from])
  const virtualizer = useVirtualizer({
    count: Math.max(0, last - from + 1),
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ESTIMATED_ROW,
    measureElement: measureShownRow,
    getItemKey: itemKey,
    indexAttribute: 'data-body-index',
    overscan: 8,
    initialOffset: saved?.top ?? 0,
    initialMeasurementsCache: saved?.sizes,
  })
  virtualizerRef.current = virtualizer

  const atEnd = useRef(saved?.atEnd ?? false)
  const top = useRef(saved?.top ?? 0)
  const spot = useRef<{ id: string; offset: number } | null>(null)
  const [scrolls, setScrolls] = useState(false)
  const [cramped, setCramped] = useState(false)

  const note = useCallback(() => {
    const box = scrollRef.current
    const list = virtualizerRef.current
    if (!box || !list || box.clientHeight === 0) return
    top.current = box.scrollTop
    atEnd.current = box.scrollHeight - box.clientHeight - box.scrollTop <= 2
    const first = list.getVirtualItems().find((item) => item.end > box.scrollTop)
    spot.current = first ? { id: String(first.key), offset: first.start - box.scrollTop } : null
    memory.set(key, { top: box.scrollTop, atEnd: atEnd.current, sizes: memory.get(key)?.sizes ?? [] })
  }, [key, memory])

  useLayoutEffect(() => {
    const box = scrollRef.current
    if (!box) return
    box.scrollTop = atEnd.current && saved ? box.scrollHeight : top.current
    let hidden = false
    const watch = new ResizeObserver(() => {
      const body = bodyRef.current
      if (body) setCramped(parseFloat(getComputedStyle(body).maxHeight) < ROOM_FOR_FOOT_PX)
      if (box.clientHeight === 0) {
        hidden = true
        return
      }
      if (hidden) {
        hidden = false
        box.scrollTop = atEnd.current ? box.scrollHeight : top.current
      }
      setScrolls(box.scrollHeight - box.clientHeight > 1)
      note()
    })
    watch.observe(box)
    if (contentRef.current) watch.observe(contentRef.current)
    if (bodyRef.current) watch.observe(bodyRef.current)
    return () => {
      watch.disconnect()
      const kept = memory.get(key)
      if (kept) memory.set(key, { ...kept, sizes: virtualizerRef.current?.takeSnapshot() ?? [] })
    }
  }, [key, memory, note, saved])

  const before = useRef({ rows, count: last - from + 1, tail: rows[last]?.id })
  const following = useRef<(() => void) | null>(null)
  useEffect(() => () => following.current?.(), [])
  useLayoutEffect(() => {
    const box = scrollRef.current
    const was = before.current
    const count = last - from + 1
    const tail = rows[last]?.id
    before.current = { rows, count, tail }
    if (!box || box.clientHeight === 0 || was.rows === rows) return
    if (toggle.suppressed) return note()
    if (atEnd.current) {
      if (count > was.count || tail !== was.tail) {
        box.scrollTop = box.scrollHeight
        following.current?.()
        following.current = keepAtEnd(box, () => {
          box.scrollTop = box.scrollHeight
        })
      }
    } else if (spot.current) {
      const { id, offset } = spot.current
      const index = rows.findIndex((row) => row.id === id)
      const item = index >= from && index <= last ? virtualizer.measurementsCache[index - from] : undefined
      if (item && Math.abs(item.start - offset - box.scrollTop) > 0.5) box.scrollTop = item.start - offset
    }
    note()
  })

  const reset = toggle.reset
  useLayoutEffect(() => {
    handles.set(key, {
      reset,
      toRow: (index) => {
        const { from, last } = range.current
        if (index >= from && index <= last) virtualizerRef.current?.scrollToIndex(index - from, { align: 'center' })
      },
    })
    return () => {
      handles.delete(key)
    }
  }, [key, handles, reset])

  const items = virtualizer.getVirtualItems()
  const shown = items.map((item) => item.key).join(' ')
  useLayoutEffect(() => {
    queueMicrotask(onShown)
  }, [shown, onShown])

  return (
    <div ref={bodyRef} data-fold-body={key} style={{ '--fold-head-h': `${headSize}px` } as CSSProperties}>
      <div data-fold-frame="">
        <div ref={scrollRef} data-fold-scroll="" data-edge-fade-y="" onScroll={note}>
          <div ref={contentRef} style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {spans.map(({ from: start, to: stop, level }) => {
              if (level === 0 || start < from || stop > last || start >= stop) return null
              const first = virtualizer.measurementsCache[start - from]
              const final = virtualizer.measurementsCache[stop - from]
              const under = spans.filter((span) => span.to === stop && span.from < span.to && span.level > 0 && span.level < level).length
              return (
                first &&
                final && (
                  <div
                    key={first.key}
                    aria-hidden
                    data-fold-plane={level % 2 === 0 ? 'outer' : 'inner'}
                    style={
                      {
                        top: `${first.start}px`,
                        height: `calc(${final.end - first.start}px - ${under * PLANE_STEP_REM}rem)`,
                        '--plane-level': Math.min(level, 2),
                      } as CSSProperties
                    }
                  />
                )
              )
            })}
            {items.map((item) =>
              rows[from + item.index] ? (
                <RowShell
                  key={item.key}
                  cardId={cardId}
                  rows={rows}
                  spans={spans}
                  index={from + item.index}
                  inBody
                  virtual={{ attribute: 'data-body-index', index: item.index, start: item.start, measure: virtualizer.measureElement }}
                  onToggle={toggle.onToggle}
                  onToggleBody={toggle.onToggleBody}
                />
              ) : null,
            )}
          </div>
        </div>
        <div data-fold-edges="" inert aria-hidden="true" />
      </div>
      {cramped ? null : end ? (
        <RowShell cardId={cardId} rows={rows} spans={spans} index={to} onToggle={onClose} onToggleBody={toggle.onToggleBody} />
      ) : (
        scrolls && <BodyFoot header={header} onClose={onClose} />
      )}
    </div>
  )
}

function BodyFoot({ header, onClose }: { header: FlatRow; onClose: (row: FlatRow) => void }) {
  const depth = 'depth' in header ? header.depth : 0
  const row = { kind: 'fold-end' as const, id: `#fold-end:${header.id}`, foldId: header.id, depth }
  return (
    <div data-inside-fold="end">
      <div data-fold-motion="">
        <div className="transcript-scaled">
          <FoldEnd row={row} label={header.kind === 'rewound' ? '巻き戻し前のやりとりを畳む' : undefined} onToggle={() => onClose(row)} />
        </div>
      </div>
    </div>
  )
}
