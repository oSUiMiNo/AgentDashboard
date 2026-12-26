import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type RefObject } from 'react'
import { useKeyboardInUse } from '@/lib/dockKeys'
import { Glyph, type MarkIcon } from './icons'
import { refocusCard } from './refocus'

export type SubAction = {
  icon: 'loop' | 'pen' | 'check'
  label: string
  code?: string
  tail?: string
  testId: string
  onDecide: (from?: Element) => void
  disabled?: boolean
}

export type DecisionSide = {
  label: string
  testId: string
  onDecide: (from?: Element) => void
  disabled?: boolean
  subs?: SubAction[]
  icon?: MarkIcon
  note?: string
}

export type DecisionCursor = 'yes' | 'no' | null | { side: 'yes' | 'no'; sub: number }

type FocusSide = (cursor: 'yes' | 'no' | { side: 'yes' | 'no'; sub: number }) => void

const NARROW_PX = 420
const SAME_WIDTH_PX = 40

function byKey(event: FocusEvent<HTMLElement>): boolean {
  return event.currentTarget.matches(':focus-visible')
}

function Subs({
  side,
  tone,
  data,
  cursor,
  onFocusSide,
}: {
  side: 'yes' | 'no'
  tone: 'accent' | 'deny' | 'plain'
  data: DecisionSide
  cursor: DecisionCursor
  onFocusSide?: FocusSide
}) {
  const onSub = cursor !== null && typeof cursor === 'object' && cursor.side === side ? cursor.sub : -1
  return data.subs?.map((sub, index) => (
    <button
      key={index}
      type="button"
      data-testid={sub.testId}
      data-side={side}
      data-tone={tone}
      data-on={onSub === index}
      disabled={sub.disabled}
      onClick={(event) => sub.onDecide(event.currentTarget)}
      onFocus={(event) => {
        if (byKey(event)) onFocusSide?.({ side, sub: index })
      }}
      className="decision-sub"
    >
      <Glyph name={sub.icon} width={2.2} />
      <span className="decision-sub-text">
        <span>{sub.label}</span>
        {(sub.code || sub.tail) && (
          <span className="decision-sub-target">
            {sub.code && <code>{sub.code}</code>}
            {sub.tail}
          </span>
        )}
      </span>
    </button>
  ))
}

function Column({
  side,
  tone,
  data,
  cursor,
  showSubs,
  lone,
  onFocusSide,
  hideEsc,
}: {
  side: 'yes' | 'no'
  tone: 'accent' | 'deny' | 'plain'
  data: DecisionSide
  cursor: DecisionCursor
  showSubs: boolean
  lone: boolean
  onFocusSide?: FocusSide
  hideEsc?: boolean
}) {
  const onMain = cursor === side
  const keys = cursor === null
    ? []
    : [onMain ? 'Enter' : null, side === 'no' && !hideEsc ? 'Esc' : null].filter((key) => key !== null)
  return (
    <div className="decision-col">
      <button
        type="button"
        data-testid={data.testId}
        data-side={side}
        data-tone={tone}
        data-on={onMain}
        disabled={data.disabled}
        aria-keyshortcuts={keys.length > 0 ? keys.join(' ').replace('Esc', 'Escape') : undefined}
        onClick={(event) => data.onDecide(event.currentTarget)}
        onFocus={(event) => {
          if (byKey(event)) onFocusSide?.(side)
        }}
        className="decision-btn"
      >
        <Glyph name={data.icon ?? (side === 'yes' ? 'ok' : 'no')} width={2.6} />
        <span className="decision-btn-text">
          <span className="decision-btn-label">{data.label}</span>
          {data.note && <span className="decision-btn-note">{data.note}</span>}
        </span>
        {keys.length > 0 && (
          <span aria-hidden className="decision-kbds">
            {keys.map((key) => (
              <kbd key={key} className="decision-kbd">
                {key}
              </kbd>
            ))}
          </span>
        )}
      </button>
      {showSubs && !lone && <Subs side={side} tone={tone} data={data} cursor={cursor} onFocusSide={onFocusSide} />}
    </div>
  )
}

function Chevron() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className="decision-more-mark">
      <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function useFill() {
  const root = useRef<HTMLDivElement>(null)
  const [fill, setFill] = useState<{ clip: string; on: boolean; slide: boolean }>({
    clip: 'inset(0 100% 100% 0)',
    on: false,
    slide: false,
  })
  const [, setSize] = useState('')

  useLayoutEffect(() => {
    const box = root.current
    if (!box) return
    const target = box.querySelector<HTMLElement>('button[data-on="true"]')
    if (!target) {
      setFill((before) => (before.on ? { ...before, on: false } : before))
      return
    }
    const top = target.offsetTop
    const left = target.offsetLeft
    const right = Math.max(0, box.offsetWidth - left - target.offsetWidth)
    const bottom = Math.max(0, box.offsetHeight - top - target.offsetHeight)
    const radius = target.classList.contains('decision-btn') ? 11 : 9
    const clip = `inset(${top}px ${right}px ${bottom}px ${left}px round ${radius}px)`
    setFill((before) => (before.on && before.clip === clip ? before : { clip, on: true, slide: before.on }))
  })

  useEffect(() => {
    const box = root.current
    if (!box || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setSize(`${box.offsetWidth}x${box.offsetHeight}`))
    observer.observe(box)
    return () => observer.disconnect()
  }, [])

  return { root, fill }
}

function useCrowdedCard(root: RefObject<HTMLElement | null>, shape: string): boolean {
  const [crowded, setCrowded] = useState(false)
  const around = useRef<{ shape: string; width: number; height: number } | null>(null)
  const measure = useCallback(() => {
    const card = root.current?.closest<HTMLElement>('.decision-card')
    if (!card) return
    const body = card.querySelector<HTMLElement>('.decision-body')
    const folded = card.querySelector('.decision-more') !== null
    if (!folded) around.current = { shape, width: card.offsetWidth, height: card.offsetHeight - (body?.clientHeight ?? 0) }
    const full = around.current
    const max = getComputedStyle(card).maxHeight
    const limit = max.endsWith('px') ? parseFloat(max) : Infinity
    const known = full !== null && full.shape === shape && Math.abs(full.width - card.offsetWidth) <= SAME_WIDTH_PX
    setCrowded(limit < NARROW_PX && known && full.height + (body?.scrollHeight ?? 0) > limit + 1)
  }, [root, shape])

  useLayoutEffect(() => measure())

  useEffect(() => {
    window.addEventListener('resize', measure)
    const card = root.current?.closest('.decision-card')
    const observer = card && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
    if (card) observer?.observe(card)
    return () => {
      window.removeEventListener('resize', measure)
      observer?.disconnect()
    }
  }, [root, measure])

  return crowded
}

export function DecisionPair({
  yes,
  no,
  cursor,
  groupLabel,
  onFocusSide,
  hideEsc,
}: {
  yes: DecisionSide
  no: DecisionSide & { tone: 'deny' | 'plain' }
  cursor: DecisionCursor
  groupLabel?: string
  onFocusSide?: FocusSide
  hideEsc?: boolean
}) {
  const shown = useKeyboardInUse() ? cursor : null
  const { root, fill } = useFill()
  const crowded = useCrowdedCard(root, `${yes.subs?.length ?? 0}/${no.subs?.length ?? 0}`)
  const [open, setOpen] = useState(false)
  const inSub = shown !== null && typeof shown === 'object'
  if (inSub && !open) setOpen(true)
  const foldable = crowded && (yes.subs?.length ?? 0) + (no.subs?.length ?? 0) > 0
  const showSubs = !foldable || open || inSub
  const lone = (yes.subs?.length ?? 0) === 0 ? 'no' : (no.subs?.length ?? 0) === 0 ? 'yes' : null
  return (
    <div ref={root} role="group" aria-label={groupLabel} data-no-tone={no.tone} className="decision-pair">
      <span
        aria-hidden
        className="decision-fill"
        data-on={fill.on}
        data-slide={fill.slide}
        style={{ clipPath: fill.clip }}
      />
      <Column side="yes" tone="accent" data={yes} cursor={shown} showSubs={showSubs} lone={lone !== null} onFocusSide={onFocusSide} />
      <Column side="no" tone={no.tone} data={no} cursor={shown} showSubs={showSubs} lone={lone !== null} onFocusSide={onFocusSide} hideEsc={hideEsc} />
      {lone !== null && showSubs && ((lone === 'yes' ? yes : no).subs?.length ?? 0) > 0 && (
        <div data-side={lone} className="decision-col decision-lone">
          <Subs
            side={lone}
            tone={lone === 'yes' ? 'accent' : no.tone}
            data={lone === 'yes' ? yes : no}
            cursor={shown}
            onFocusSide={onFocusSide}
          />
        </div>
      )}
      {foldable && (
        <button
          type="button"
          data-testid="decision-more"
          aria-expanded={showSubs}
          onClick={(event) => {
            refocusCard(event)
            setOpen(!open)
          }}
          className="decision-more"
        >
          <span>ほかの答え方</span>
          <Chevron />
        </button>
      )}
    </div>
  )
}
