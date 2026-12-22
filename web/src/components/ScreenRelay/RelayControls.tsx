import type { RelayKeyName } from '@/lib/protocol'
import { supportedByOldHost } from '@/lib/relayKeys'
import type { ParsedRelay } from '@/lib/relayScreen'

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
  children,
}: Sender & {
  relayKey: RelayKeyName
  name: string
  className: string
  typing?: boolean
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      data-testid="relay-key"
      data-key={relayKey}
      data-typing={typing ? '' : undefined}
      aria-label={name}
      disabled={disabled}
      onClick={() => onKey(relayKey)}
      className={`prompt-action ${className}`}
    >
      {children}
    </button>
  )
}

function Adjust({ label, disabled, onKey }: Sender & { label: string }) {
  const side = (key: 'left' | 'right', glyph: string, word: string) => (
    <KeyFace relayKey={key} name={`${label}：${word}へ`} disabled={disabled} onKey={onKey} className="relay-step">
      <span aria-hidden>{glyph}</span>
    </KeyFace>
  )
  return (
    <div data-testid="relay-adjust" className="relay-adjust">
      {side('left', '←', '左')}
      <span className="relay-adjust-label">{label}</span>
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
]

export function RelayControls({
  screen,
  extended,
  coarse,
  disabled,
  searching,
  tabbed,
  onKey,
}: Sender & { screen: ParsedRelay; extended: boolean; coarse: boolean; searching: boolean; tabbed: boolean }) {
  const actions = screen.actions.filter((action) => extended || supportedByOldHost(action.key))
  const padded = coarse && screen.options.length === 0 && screen.slider === null
  return (
    <>
      {screen.adjust && !tabbed && <Adjust label={screen.adjust.label} disabled={disabled} onKey={onKey} />}
      {!coarse && screen.movement.length > 0 && (
        <p data-testid="relay-movement" className="text-muted-foreground text-xs">
          キーボード：{screen.movement.join('、')}
        </p>
      )}
      {actions.length > 0 && (
        <div data-testid="relay-actions" className="relay-actions">
          {actions.map((action) => (
            <KeyFace
              key={action.key}
              relayKey={action.key}
              name={`${action.label}（${action.keyLabel}キー）`}
              disabled={disabled || (searching && action.key === 'text:s')}
              onKey={onKey}
              typing={action.key === 'text:/'}
              className={
                action.key.startsWith('ctrl+')
                  ? 'relay-action relay-minor'
                  : action.key === 'tab' && screen.slider
                    ? 'relay-action relay-toggle'
                    : 'relay-action'
              }
            >
              <span>{action.label}</span>
              <kbd aria-hidden className="relay-kbd">
                {action.keyLabel}
              </kbd>
            </KeyFace>
          ))}
        </div>
      )}
      {padded && (
        <div data-testid="relay-pad" className="relay-pad">
          {PAD.map((entry) => (
            <KeyFace
              key={entry.key}
              relayKey={entry.key}
              name={`${entry.name}キーを送る`}
              disabled={disabled}
              onKey={onKey}
              className="relay-pad-key"
            >
              {entry.glyph}
            </KeyFace>
          ))}
        </div>
      )}
    </>
  )
}
