import { useCallback, useRef, useState, type CSSProperties } from 'react'
import { bodyIdOf } from '@/lib/foldBody'
import type { CardId } from '@/lib/protocol'
import type { FlatRow, FoldSpan, PaneSpan } from '@/stores/transcript'
import { FoldEnd } from './FoldEnd'
import { useInnerList, type BodyHandle, type BodyMemory } from './InnerList'
import { RowShell } from './RowShell'

const ROOM_FOR_FOOT_PX = 80

export function FoldBody({
  cardId,
  rows,
  spans,
  panes,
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
  panes: readonly PaneSpan[]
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
  const bodyRef = useRef<HTMLDivElement>(null)
  const [cramped, setCramped] = useState(false)
  const sizeUp = useCallback(() => {
    const body = bodyRef.current
    if (body) setCramped(parseFloat(getComputedStyle(body).maxHeight) < ROOM_FOR_FOOT_PX)
  }, [])
  const { frame, scrolls, toggle } = useInnerList({
    cardId,
    rows,
    spans,
    panes,
    from: head + 1,
    last: end ? to - 1 : to,
    listKey: key,
    inPane: false,
    wrapperRef: bodyRef,
    memory,
    handles,
    onHush,
    onShown,
    onResize: sizeUp,
  })

  return (
    <div ref={bodyRef} data-fold-body={key} style={{ '--fold-head-h': `${headSize}px` } as CSSProperties}>
      {frame}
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
