import { useLayoutEffect, useRef, useState } from 'react'
import { Glyph } from '@/components/DecisionCard/icons'
import { useKeyboardInUse } from '@/lib/dockKeys'
import { useCoarsePointer } from '@/lib/pointer'
import type { RelayKeyName } from '@/lib/protocol'
import type { RelayAction } from '@/lib/relayScreen'
import { actionWordsOf, adjustWordsOf } from './relayWords'

interface Sender {
  disabled: boolean
  onKey: (key: RelayKeyName) => void
}

function KeyFace({
  relayKey,
  name,
  disabled,
  onKey,
  className,
  typing = false,
  tone,
  children,
}: Sender & {
  relayKey: RelayKeyName
  name: string
  className: string
  typing?: boolean
  tone?: 'plain'
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      data-testid="relay-key"
      data-key={relayKey}
      data-typing={typing ? '' : undefined}
      data-tone={tone}
      aria-label={name}
      disabled={disabled}
      onClick={() => onKey(relayKey)}
      className={className}
    >
      {children}
    </button>
  )
}

export function RelayAdjust({ label, disabled, onKey }: Sender & { label: string }) {
  const { name: shown, badge } = adjustWordsOf(label)
  const side = (key: 'left' | 'right', glyph: string, word: string) => (
    <KeyFace relayKey={key} name={`${shown}：${word}へ`} disabled={disabled} onKey={onKey} className="relay-step">
      <span aria-hidden>{glyph}</span>
    </KeyFace>
  )
  return (
    <div data-testid="relay-adjust" className="relay-adjust decision-plane">
      {side('left', '←', '左')}
      <span className="relay-adjust-label">
        {shown}
        {badge && <span className="relay-badge">{badge}</span>}
      </span>
      {side('right', '→', '右')}
    </div>
  )
}

const PAD: readonly { key: RelayKeyName; glyph: string; name: string }[] = [
  { key: 'left', glyph: '←', name: '左' },
  { key: 'up', glyph: '↑', name: '上' },
  { key: 'down', glyph: '↓', name: '下' },
  { key: 'right', glyph: '→', name: '右' },
  { key: 'tab', glyph: 'Tab', name: 'Tab' },
  { key: 'enter', glyph: '決定', name: '決定' },
]

const FOLD_AFTER = 3
const FOLDED_SHOWN = 2
const TALL_ROWS = 4

export function RelayControls({
  actions,
  movement,
  padded,
  padDecides,
  padTurns,
  paired,
  disabled,
  searching,
  onKey,
  onPad,
  testId = 'relay-actions',
  windowKey,
}: Sender & {
  windowKey: string
  onPad?: (key: RelayKeyName) => void
  testId?: string
  actions: RelayAction[]
  movement: string[]
  padded: boolean
  padDecides: boolean
  padTurns: boolean
  paired: boolean
  searching: boolean
}) {
  const close = paired ? undefined : actions.find((action) => action.key === 'esc')
  const chips = actions.filter((action) => action !== close)
  const keyboard = useKeyboardInUse()
  const coarse = useCoarsePointer()
  const row = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [tall, setTall] = useState(false)
  const [seen, setSeen] = useState(windowKey)
  if (seen !== windowKey) {
    setSeen(windowKey)
    setOpen(false)
    setTall(false)
  }
  useLayoutEffect(() => {
    const element = row.current
    if (tall || !element) return
    if (new Set([...element.children].map((child) => (child as HTMLElement).offsetTop)).size >= TALL_ROWS) setTall(true)
  })
  const foldable = chips.length > FOLD_AFTER && (coarse || tall)
  const shown = foldable && !open ? chips.slice(0, FOLDED_SHOWN) : chips
  return (
    <>
      {padded && (
        <div data-testid="relay-pad" className="relay-pad">
          {PAD.filter(({ key }) => (padDecides || key !== 'enter') && (padTurns || (key !== 'left' && key !== 'right'))).map((entry) => (
            <KeyFace
              key={entry.key}
              relayKey={entry.key}
              name={`${entry.name}キーを送る`}
              disabled={disabled}
              onKey={onPad ?? onKey}
              className="relay-pad-key"
            >
              {entry.glyph}
            </KeyFace>
          ))}
        </div>
      )}
      {close && (
        <KeyFace
          relayKey={close.key}
          name={`${close.label}（${close.keyLabel}キー）`}
          disabled={disabled}
          onKey={onKey}
          tone="plain"
          className="decision-btn"
        >
          <Glyph name="no" width={2.6} />
          <span className="decision-btn-label">{close.label}</span>
          {keyboard && (
            <span aria-hidden className="decision-kbds">
              <kbd className="decision-kbd">{close.keyLabel}</kbd>
            </span>
          )}
        </KeyFace>
      )}
      {(chips.length > 0 || movement.length > 0) && (
        <div ref={row} data-testid={testId} className="relay-actions">
          {shown.map((action) => {
            const { name, state } = actionWordsOf(action.label)
            return (
              <KeyFace
                key={action.key}
                relayKey={action.key}
                name={`${name}${state === undefined ? '' : `、${state}`}（${action.keyLabel}キー）`}
                disabled={disabled || (searching && action.key === 'text:s')}
                onKey={onKey}
                typing={action.key === 'text:/'}
                className="relay-action"
              >
                <span>{name}</span>
                {state && <span className="relay-badge">{state}</span>}
                {keyboard && (
                  <kbd aria-hidden className="decision-kbd">
                    {action.keyLabel}
                  </kbd>
                )}
              </KeyFace>
            )
          })}
          {foldable && (
            <button
              type="button"
              data-testid="relay-more-actions"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
              className="relay-action"
            >
              {open ? 'たたむ' : 'ほかの操作'}
            </button>
          )}
          {movement.length > 0 && (
            <span data-testid="relay-movement" className="relay-movement">
              キーボード：{movement.join('、')}
            </span>
          )}
        </div>
      )}
    </>
  )
}
