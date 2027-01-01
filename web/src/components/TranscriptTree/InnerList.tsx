import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { useVirtualizer, type VirtualItem, type Virtualizer } from '@tanstack/react-virtual'
import { innerItemsOf, outerIndexOf, outerKeyOf, paneIdOf, type InnerItem } from '@/lib/foldBody'
import { keepAtEnd } from '@/lib/keepAtEnd'
import type { CardId } from '@/lib/protocol'
import { getNode, type FlatRow, type FoldSpan, type PaneSpan } from '@/stores/transcript'
import { RowShell } from './RowShell'
import { ESTIMATED_ROW, PLANE_STEP_REM, measureShownRow, planesEndingAt } from './rowModel'
import { useToggleAnchor } from './useToggleAnchor'

const PANE_PAD_PX = 8

export interface BodyMemory {
  top: number
  atEnd: boolean
  sizes: VirtualItem[]
}

export interface BodyHandle {
  toRow: (index: number) => void
  reset: () => void
}

interface Shared {
  cardId: CardId
  rows: readonly FlatRow[]
  memory: Map<string, BodyMemory>
  handles: Map<string, BodyHandle>
  onHush: () => void
  onShown: () => void
}

export const estimatedPane = (item: { head: number; to: number }) => ESTIMATED_ROW * Math.min(item.to - item.head, 8)

export function useInnerList({
  cardId,
  rows,
  spans,
  panes,
  from,
  last,
  listKey,
  inPane,
  wrapperRef,
  memory,
  handles,
  onHush,
  onShown,
  onResize,
}: Shared & {
  spans: readonly FoldSpan[]
  panes: readonly PaneSpan[]
  from: number
  last: number
  listKey: string
  inPane: boolean
  wrapperRef: RefObject<HTMLElement | null>
  onResize?: () => void
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const virtualizerRef = useRef<Virtualizer<HTMLDivElement, Element> | null>(null)
  const rowsRef = useRef(rows)
  rowsRef.current = rows
  const [saved] = useState(() => memory.get(listKey))
  const items = useMemo(() => innerItemsOf(from, last, panes), [from, last, panes])
  const latest = useRef({ items, rows })
  latest.current = { items, rows }
  const headOffset = useCallback(
    (index: number) => virtualizerRef.current?.getOffsetForIndex(outerIndexOf(latest.current.items, index), 'center')?.[0],
    [],
  )
  const toggle = useToggleAnchor({ cardId, scrollRef, virtualizerRef, rowsRef, headOffset, onHush })
  const suppressed = useRef(toggle.suppressed)
  suppressed.current = toggle.suppressed
  const keyOf = useCallback(
    (item: InnerItem) => (item.kind === 'pane' ? outerKeyOf(rows, item) : (rows[item.index]?.id ?? item.index)),
    [rows],
  )
  const itemKey = useCallback((index: number) => (items[index] ? keyOf(items[index]) : index), [items, keyOf])
  const pad = inPane ? PANE_PAD_PX : 0
  const tail = rows[last]
  const padEnd = tail?.kind === 'node' && tail.node.kind === 'assistant_text' ? 0 : pad
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const item = items[index]
      return item?.kind === 'pane' ? estimatedPane(item) : ESTIMATED_ROW
    },
    measureElement: measureShownRow,
    getItemKey: itemKey,
    indexAttribute: 'data-body-index',
    overscan: 8,
    paddingStart: pad,
    paddingEnd: padEnd,
    initialOffset: saved?.top ?? 0,
    initialMeasurementsCache: saved?.sizes,
  })
  virtualizerRef.current = virtualizer

  const atEnd = useRef(saved?.atEnd ?? inPane)
  const top = useRef(saved?.top ?? 0)
  const spot = useRef<{ id: string; offset: number } | null>(null)
  const [scrolls, setScrolls] = useState(false)

  const note = useCallback(() => {
    const box = scrollRef.current
    const list = virtualizerRef.current
    if (!box || !list || box.clientHeight === 0) return
    top.current = box.scrollTop
    atEnd.current = box.scrollHeight - box.clientHeight - box.scrollTop <= 2
    const first = list.getVirtualItems().find((item) => item.end > box.scrollTop)
    spot.current = first ? { id: String(first.key), offset: first.start - box.scrollTop } : null
    memory.set(listKey, { top: box.scrollTop, atEnd: atEnd.current, sizes: memory.get(listKey)?.sizes ?? [] })
  }, [listKey, memory])

  const following = useRef<(() => void) | null>(null)
  useEffect(() => () => following.current?.(), [])
  const follow = useCallback((box: HTMLElement) => {
    box.scrollTop = box.scrollHeight
    following.current?.()
    following.current = keepAtEnd(box, () => {
      box.scrollTop = box.scrollHeight
    })
  }, [])

  useLayoutEffect(() => {
    const box = scrollRef.current
    if (!box) return
    if (!atEnd.current) box.scrollTop = top.current
    else if (inPane) follow(box)
    else box.scrollTop = box.scrollHeight
    let hidden = false
    const watch = new ResizeObserver(() => {
      onResize?.()
      if (box.clientHeight === 0) {
        hidden = true
        return
      }
      if (hidden) {
        hidden = false
        box.scrollTop = atEnd.current ? box.scrollHeight : top.current
      } else if (inPane && atEnd.current && !suppressed.current && box.scrollHeight - box.clientHeight - box.scrollTop > 1) {
        box.scrollTop = box.scrollHeight
      }
      setScrolls(box.scrollHeight - box.clientHeight > 1)
      note()
    })
    watch.observe(box)
    if (contentRef.current) watch.observe(contentRef.current)
    if (wrapperRef.current) watch.observe(wrapperRef.current)
    return () => {
      watch.disconnect()
      const kept = memory.get(listKey)
      if (kept) memory.set(listKey, { ...kept, sizes: virtualizerRef.current?.takeSnapshot() ?? [] })
    }
  }, [listKey, memory, note, inPane, follow, wrapperRef, onResize])

  const count = last - from + 1
  const before = useRef({ rows, count, tail: rows[last]?.id })
  useLayoutEffect(() => {
    const box = scrollRef.current
    const was = before.current
    const tail = rows[last]?.id
    before.current = { rows, count, tail }
    if (!box || box.clientHeight === 0 || was.rows === rows) return
    if (toggle.suppressed) return note()
    if (atEnd.current) {
      if (count > was.count || tail !== was.tail) follow(box)
    } else if (spot.current) {
      const { id, offset } = spot.current
      const index = items.findIndex((item) => String(keyOf(item)) === id)
      const item = index >= 0 ? virtualizer.measurementsCache[index] : undefined
      if (item && Math.abs(item.start - offset - box.scrollTop) > 0.5) box.scrollTop = item.start - offset
    }
    note()
  })

  const reset = toggle.reset
  useLayoutEffect(() => {
    handles.set(listKey, {
      reset,
      toRow: (index) => {
        const { items, rows } = latest.current
        const at = outerIndexOf(items, index)
        const item = items[at]
        if (!item) return
        virtualizerRef.current?.scrollToIndex(at, { align: 'center' })
        if (item.kind === 'pane') handles.get(paneIdOf(rows[item.head]!.id))?.toRow(index)
      },
    })
    return () => {
      handles.delete(listKey)
    }
  }, [listKey, handles, reset])

  const shownItems = virtualizer.getVirtualItems()
  const shown = shownItems.map((item) => item.key).join(' ')
  useLayoutEffect(() => {
    queueMicrotask(onShown)
  }, [shown, onShown])

  const planeFrom = inPane ? 0 : 1
  const frame = (
    <div data-fold-frame="">
      <div ref={scrollRef} data-fold-scroll="" data-edge-fade-y="" onScroll={note}>
        <div ref={contentRef} style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {spans.map(({ from: start, to: stop, level }) => {
            if (level < planeFrom || start < from || stop > last || start >= stop) return null
            const first = virtualizer.measurementsCache[outerIndexOf(items, start)]
            const final = virtualizer.measurementsCache[outerIndexOf(items, stop)]
            const under = spans.filter((span) => span.to === stop && span.from < span.to && span.level >= planeFrom && span.level < level).length
            const lead = level === 0 ? PLANE_STEP_REM : 0
            return (
              first &&
              final && (
                <div
                  key={first.key}
                  aria-hidden
                  data-fold-plane={level % 2 === 0 ? 'outer' : 'inner'}
                  style={
                    {
                      top: lead ? `calc(${first.start}px + ${lead}rem)` : `${first.start}px`,
                      height: `calc(${final.end - first.start}px - ${under * PLANE_STEP_REM + lead}rem)`,
                      '--plane-level': Math.min(level, 2),
                    } as CSSProperties
                  }
                />
              )
            )
          })}
          {shownItems.map((shownItem) => {
            const item = items[shownItem.index]
            if (!item) return null
            if (item.kind === 'pane') {
              return (
                <PaneSlot
                  key={shownItem.key}
                  attribute="data-body-index"
                  index={shownItem.index}
                  start={shownItem.start}
                  measure={virtualizer.measureElement}
                  ends={planesEndingAt(spans, item.to).filter(({ level }) => level >= planeFrom).length}
                  inPlane={!inPane || spans.some((span) => span.from <= item.head && span.to >= item.to)}
                >
                  <AgentPane
                    cardId={cardId}
                    rows={rows}
                    pane={item.pane}
                    memory={memory}
                    handles={handles}
                    onHush={toggle.hush}
                    onShown={onShown}
                  />
                </PaneSlot>
              )
            }
            return rows[item.index] ? (
              <RowShell
                key={shownItem.key}
                cardId={cardId}
                rows={rows}
                spans={spans}
                index={item.index}
                inBody={!inPane}
                bounds={inPane ? { first: from, last } : undefined}
                afterPane={items[shownItem.index - 1]?.kind === 'pane'}
                virtual={{ attribute: 'data-body-index', index: shownItem.index, start: shownItem.start, measure: virtualizer.measureElement }}
                onToggle={toggle.onToggle}
                onToggleBody={toggle.onToggleBody}
              />
            ) : null
          })}
        </div>
      </div>
      <div data-fold-edges="" inert aria-hidden="true" />
    </div>
  )

  return { frame, scrolls, toggle }
}

export function PaneSlot({
  attribute,
  index,
  start,
  measure,
  ends,
  inPlane,
  children,
}: {
  attribute: 'data-outer-index' | 'data-body-index'
  index: number
  start: number
  measure: (element: Element | null) => void
  ends: number
  inPlane: boolean
  children: ReactNode
}) {
  return (
    <div
      {...{ [attribute]: index }}
      data-pane-slot=""
      data-in-plane={inPlane || undefined}
      ref={measure}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        transform: `translateY(${start}px)`,
        paddingBottom: ends > 0 ? `calc(0.125rem + ${ends * PLANE_STEP_REM}rem)` : undefined,
      }}
    >
      {children}
    </div>
  )
}

function paneLabel(cardId: CardId, head: FlatRow): string {
  const parent = getNode(cardId, head.id)?.parent
  const call = parent ? getNode(cardId, parent)?.node : undefined
  const input = call?.kind === 'tool_call' ? (call.input as { description?: unknown } | null) : null
  const description = input?.description
  const type = head.kind === 'node' && head.node.kind === 'subagent' ? head.node.agent_type : ''
  const name = typeof description === 'string' && description !== '' ? description : type
  return `サブエージェント「${name}」の会話`
}

export function AgentPane({ pane, ...shared }: Shared & { pane: PaneSpan }) {
  const head = shared.rows[pane.from]!
  const key = paneIdOf(head.id)
  const paneRef = useRef<HTMLElement>(null)
  const { frame } = useInnerList({
    ...shared,
    spans: pane.spans,
    panes: pane.panes,
    from: pane.from + 1,
    last: pane.to,
    listKey: key,
    inPane: true,
    wrapperRef: paneRef,
  })
  return (
    <section
      ref={paneRef}
      data-agent-pane={key}
      data-testid="agent-pane"
      role="region"
      aria-label={paneLabel(shared.cardId, head)}
      style={{ '--pane-nest': pane.nest } as CSSProperties}
    >
      {frame}
    </section>
  )
}
