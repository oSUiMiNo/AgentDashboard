import { useLayoutEffect, useRef } from 'react'
import { Glyph, Spinner } from '@/components/DecisionCard/icons'
import { cancelAnswer, returnToCard, type OutboxEntry } from '@/stores/promptOutbox'
import { useWsStore } from '@/stores/ws'

export interface Fold {
  requestId: string
  height: number
  mark: { left: number; top: number; html: string } | null
}

const EASE = 'cubic-bezier(.2,.8,.2,1)'

export function SentStrip({ entry, fold, passed }: { entry: OutboxEntry; fold: Fold | null; passed: string | null }) {
  const closed = useWsStore((state) => state.status === 'closed')
  const root = useRef<HTMLDivElement>(null)
  const ghost = useRef<HTMLSpanElement>(null)
  const mark = useRef<HTMLSpanElement>(null)
  const flying = useRef<HTMLSpanElement>(null)
  const offline = closed || entry.state === 'queued'
  const poor = passed === null && (entry.slow || closed)

  useLayoutEffect(() => {
    const box = root.current
    if (!box || !fold || box.closest('[data-quiet]') || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const running: Animation[] = []
    const face = ghost.current
    const extra = fold.height - box.offsetHeight
    if (face?.animate && extra > 0) {
      face.hidden = false
      face.style.height = `${fold.height}px`
      const shrink = face.animate(
        [{ clipPath: 'inset(0 round 16px)' }, { clipPath: `inset(${extra}px 0 0 0 round 13px)` }],
        { duration: 220, easing: EASE },
      )
      shrink.onfinish = () => {
        face.hidden = true
      }
      running.push(shrink)
    }
    const slot = mark.current
    const glyph = flying.current
    if (slot && glyph?.animate && fold.mark) {
      const to = slot.getBoundingClientRect()
      glyph.innerHTML = fold.mark.html
      slot.dataset.flying = 'true'
      const fly = glyph.animate(
        [{ transform: `translate(${fold.mark.left - to.left}px, ${fold.mark.top - to.top}px)` }, { transform: 'none' }],
        { duration: 220, easing: EASE },
      )
      const land = () => {
        delete slot.dataset.flying
        glyph.innerHTML = ''
      }
      fly.onfinish = land
      running.push(fly)
    }
    return () => {
      for (const animation of running) animation.cancel()
    }
  }, [fold])

  return (
    <div ref={root} data-testid="prompt-sent" data-state={entry.state} data-request={entry.requestId} className="decision-sent">
      <span ref={ghost} aria-hidden hidden className="decision-ghost" />
      <span ref={mark} aria-hidden className="decision-sent-mark">
        {passed === null ? (
          <Spinner />
        ) : (
          <span className="decision-done">
            <Glyph name="ok" width={2.6} />
          </span>
        )}
        <span ref={flying} className="decision-flying" />
      </span>
      <b>{passed ?? `${entry.label}を送っています`}</b>
      <span className="decision-sent-title" data-poor={poor}>
        {!poor
          ? entry.title
          : offline
            ? '回線が不安定です。つながりしだい届けます'
            : `返事が遅れています${entry.resent ? '。もう一度送っています' : ''}`}
      </span>
      {passed === null && entry.returnable && (
        <button type="button" data-testid="prompt-return" onClick={() => returnToCard(entry.requestId)} className="decision-chip">
          カードに戻す
        </button>
      )}
      {entry.state === 'queued' && (
        <button type="button" data-testid="prompt-cancel" onClick={() => cancelAnswer(entry.requestId)} className="decision-chip">
          取り消す
        </button>
      )}
    </div>
  )
}
