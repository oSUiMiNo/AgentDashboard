/**
 * PJT の状態の印（`DESIGN.md` §63.1）。字は出さず、動く絵で示す。
 *
 * 動かす部品を1枚ずつの要素に分けてあるのは、描き直しをさせずに重ねるだけで動かすため。
 */

import type { ReactNode } from 'react'

import { STATE_WORD, type PjtTabState } from './tabState'

function Layer({ name, children }: { name: string; children: ReactNode }) {
  return (
    <span className={`mark-${name}`}>
      <svg viewBox="0 0 24 24" fill="none" strokeLinecap="round" strokeLinejoin="round">
        {children}
      </svg>
    </span>
  )
}

const ART: Record<PjtTabState, ReactNode> = {
  ask: (
    <>
      <Layer name="ink">
        <ellipse cx="12" cy="21.4" rx="7.6" ry="1.6" fill="currentColor" />
      </Layer>
      <Layer name="hit">
        <path
          d="M3.6 17.2 1.4 15.4M20.4 17.2l2.2-1.8M2.8 20.6H.4M21.2 20.6h2.4"
          stroke="currentColor"
          strokeWidth="1.8"
        />
      </Layer>
      <Layer name="stamp">
        <path
          fill="currentColor"
          d="M12 2.2a4 4 0 0 1 4 4c0 1.5-.8 2.5-1.4 3.6-.4.8-.5 1.7-.4 2.7h2.9a2.5 2.5 0 0 1 2.5 2.5v2.2H4.4V15a2.5 2.5 0 0 1 2.5-2.5h2.9c.1-1 0-1.9-.4-2.7C8.8 8.7 8 7.7 8 6.2a4 4 0 0 1 4-4Z"
        />
        <path
          fill="currentColor"
          opacity=".62"
          d="M5.4 18.1h13.2v1.2a.8.8 0 0 1-.8.8H6.2a.8.8 0 0 1-.8-.8Z"
        />
      </Layer>
    </>
  ),
  new: (
    <>
      <Layer name="bubble">
        <path
          fill="currentColor"
          d="M6 5h11.5A3.5 3.5 0 0 1 21 8.5v6a3.5 3.5 0 0 1-3.5 3.5H11l-4.6 3.7c-.5.4-1.2 0-1.2-.6V18a3.5 3.5 0 0 1-2.7-3.5v-6A3.5 3.5 0 0 1 6 5Z"
        />
        <path d="M7 10h9M7 13.4h5.6" stroke="var(--deep)" strokeWidth="1.8" />
      </Layer>
      <Layer name="spark">
        <path
          fill="currentColor"
          stroke="var(--deep)"
          strokeWidth="1"
          d="m19.5.2 1.3 3.3 3.3 1.3-3.3 1.3-1.3 3.3-1.3-3.3-3.3-1.3 3.3-1.3Z"
        />
      </Layer>
    </>
  ),
  error: (
    <>
      <Layer name="ripple">
        <path d="M12 4 21.5 20.5h-19Z" stroke="currentColor" strokeWidth="1.5" />
      </Layer>
      <Layer name="alarm">
        <path
          fill="currentColor"
          stroke="currentColor"
          strokeWidth="2.6"
          d="M12 4.6 20.6 19.6H3.4Z"
        />
        <path d="M12 9.6v4.6" stroke="var(--deep)" strokeWidth="2.4" />
        <circle cx="12" cy="17.5" r="1.45" fill="var(--deep)" />
      </Layer>
    </>
  ),
  running: <span className="mark-ring" />,
}

export function StateMark({ state }: { state: PjtTabState }) {
  return (
    <span className="state-mark" data-mark={state} data-tip={STATE_WORD[state]}>
      <span aria-hidden className="mark-art">
        {ART[state]}
      </span>
      <span className="sr-only">{STATE_WORD[state]}</span>
    </span>
  )
}
