import type { CSSProperties } from 'react'
import type { CardId } from '@/lib/protocol'
import type { FlatRow, FoldSpan, NodeRow } from '@/stores/transcript'
import {
  PLANE_STEP_REM,
  bubbleRowOf,
  closedCardOf,
  faceOf,
  foldHeadOf,
  insideFoldOf,
  neighborOf,
  planesEndingAt,
} from './rowModel'
import { TranscriptRow } from './TranscriptRow'

export function RowShell({
  cardId,
  rows,
  spans,
  index,
  virtual,
  inBody = false,
  bounds,
  afterPane = false,
  onToggle,
  onToggleBody,
}: {
  cardId: CardId
  rows: readonly FlatRow[]
  spans: readonly FoldSpan[]
  index: number
  virtual?: { attribute: 'data-outer-index' | 'data-body-index'; index: number; start: number; measure: (element: Element | null) => void }
  inBody?: boolean
  bounds?: { first: number; last: number }
  afterPane?: boolean
  onToggle: (row: FlatRow) => void
  onToggleBody: (row: NodeRow) => void
}) {
  const row = rows[index]!
  const ending = planesEndingAt(spans, index)
  const own = inBody ? ending.filter(({ level }) => level > 0).length : virtual ? ending.length : 0
  const bubble = bubbleRowOf(row)
  const face = faceOf(spans, index, row)
  return (
    <div
      {...(virtual && { [virtual.attribute]: virtual.index })}
      data-index={index}
      /* **動かす相手と測る相手を分ける**（設計§6・§10）。外側は仮想化専用、
         その内側の `data-fold-motion` が演出の対象、さらに内側が今の 0.9 倍 */
      data-row-id={row.id}
      data-node-id={row.kind === 'agent-detail' ? row.ownerId : undefined}
      data-inside-fold={insideFoldOf(spans, index, row)}
      data-fold-head={foldHeadOf(spans, index, row)}
      data-fold-card={closedCardOf(spans, index, row)}
      data-fold-face={face?.face}
      data-bubble-row={bubble}
      data-above={bubble && (!bounds || index > bounds.first) ? (afterPane ? 'face' : neighborOf(rows, spans, index - 1, 'above')) : undefined}
      data-below={bubble && (!bounds || index < bounds.last) ? neighborOf(rows, spans, index + 1, 'below') : undefined}
      ref={virtual?.measure}
      style={{
        ...(bubble &&
          ({
            '--plane-ends': ending.length,
            '--above-ends': planesEndingAt(spans, index - 1).length,
          } as CSSProperties)),
        ...(face && ({ '--plane-level': face.level } as CSSProperties)),
        ...(virtual && {
          position: 'absolute',
          top: 0,
          left: 0,
          width: '100%',
          transform: `translateY(${virtual.start}px)`,
        }),
        paddingBottom: own > 0 ? `${own * PLANE_STEP_REM}rem` : undefined,
      }}
    >
      <div data-fold-motion="">
        {/*
          **縮めるのは、測る器の内側だけ**（要望73。`index.css` の
          `.transcript-scaled` の注を見よ）。ここに掛けると、測った高さも
          0.9 倍になり、下の `translateY` が二重に縮んで行が重なる。
        */}
        <div className="transcript-scaled">
          <TranscriptRow cardId={cardId} row={row} onToggle={onToggle} onToggleBody={onToggleBody} />
        </div>
      </div>
    </div>
  )
}
