import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useCoarsePointer } from '@/lib/pointer'
import { Glyph, type MarkIcon } from './icons'

export type SubAction = {
  icon: 'loop' | 'pen' | 'check'
  label: string
  code?: string
  tail?: string
  testId: string
  onDecide: () => void
  disabled?: boolean
}

export type DecisionSide = {
  label: string
  testId: string
  onDecide: () => void
  disabled?: boolean
  subs?: SubAction[]
  icon?: MarkIcon
}

export type DecisionCursor = 'yes' | 'no' | null | { side: 'yes' | 'no'; sub: number }

function Column({
  side,
  tone,
  data,
  cursor,
}: {
  side: 'yes' | 'no'
  tone: 'accent' | 'deny' | 'plain'
  data: DecisionSide
  cursor: DecisionCursor
}) {
  const onMain = cursor === side
  const onSub = cursor !== null && typeof cursor === 'object' && cursor.side === side ? cursor.sub : -1
  const keys = cursor === null ? [] : [onMain ? 'Enter' : null, side === 'no' ? 'Esc' : null].filter((key) => key !== null)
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
        onClick={data.onDecide}
        className="decision-btn"
      >
        <Glyph name={data.icon ?? (side === 'yes' ? 'ok' : 'no')} width={2.6} />
        <span className="decision-btn-label">{data.label}</span>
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
      {data.subs?.map((sub, index) => (
        <button
          key={index}
          type="button"
          data-testid={sub.testId}
          data-side={side}
          data-tone={tone}
          data-on={onSub === index}
          disabled={sub.disabled}
          onClick={sub.onDecide}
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
      ))}
    </div>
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

export function DecisionPair({
  yes,
  no,
  cursor,
  groupLabel,
}: {
  yes: DecisionSide
  no: DecisionSide & { tone: 'deny' | 'plain' }
  cursor: DecisionCursor
  groupLabel?: string
}) {
  const coarse = useCoarsePointer()
  const shown = coarse ? null : cursor
  const { root, fill } = useFill()
  return (
    <div ref={root} role="group" aria-label={groupLabel} data-no-tone={no.tone} className="decision-pair">
      <span
        aria-hidden
        className="decision-fill"
        data-on={fill.on}
        data-slide={fill.slide}
        style={{ clipPath: fill.clip }}
      />
      <Column side="yes" tone="accent" data={yes} cursor={shown} />
      <Column side="no" tone={no.tone} data={no} cursor={shown} />
    </div>
  )
}
