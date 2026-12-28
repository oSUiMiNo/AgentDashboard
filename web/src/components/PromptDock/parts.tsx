import { useEffect, useRef, type ReactNode } from 'react'
import type { ArgEntry } from './promptModel'

const LONG_VALUE_CHARS = 120

function isLong(text: string): boolean {
  return text.length > LONG_VALUE_CHARS || text.includes('\n')
}

export function ArgList({ entries, testId }: { entries: readonly ArgEntry[]; testId: string }) {
  return (
    <dl data-testid={testId} className="decision-plane decision-kv">
      {entries.length === 0 && <dt>引数はありません</dt>}
      {entries.map((entry) => (
        <div key={entry.name} className="contents">
          <dt>{entry.name}</dt>
          <dd>
            {isLong(entry.text) ? (
              <details>
                <summary className="cursor-pointer break-all">
                  {entry.text.split('\n')[0].slice(0, 60)}…　{entry.text.length} 文字・開くと全文
                </summary>
                <pre className="mt-1 break-words whitespace-pre-wrap">{entry.text}</pre>
              </details>
            ) : (
              <span className="break-all">{entry.text}</span>
            )}
          </dd>
        </div>
      ))}
    </dl>
  )
}

export function ExtraArgs({ entries }: { entries: readonly ArgEntry[] }) {
  if (entries.length === 0) {
    return null
  }
  return (
    <div className="flex flex-col gap-1">
      <p className="decision-note">ほかの引数</p>
      <ArgList entries={entries} testId="prompt-extra-args" />
    </div>
  )
}

export function ChoiceFace({
  role,
  on,
  label,
  description,
  onToggle,
  disabled,
  shortcut,
}: {
  shortcut?: string
  role: 'radio' | 'checkbox'
  on: boolean
  label: string
  description?: string
  onToggle: () => void
  disabled: boolean
}) {
  return (
    <button
      type="button"
      role={role}
      aria-checked={on}
      data-testid="prompt-choice"
      aria-keyshortcuts={shortcut}
      data-on={on}
      disabled={disabled}
      onClick={onToggle}
      className="prompt-face focus-visible:ring-ring flex min-h-11 w-full items-start gap-2.5 rounded-lg px-3 py-2 text-left outline-none focus-visible:ring-2 disabled:opacity-60"
    >
      <span
        aria-hidden
        className="prompt-mark mt-0.5"
        data-shape={role === 'radio' ? 'round' : 'square'}
        data-on={on}
      />
      <span className="flex min-w-0 flex-col">
        <span className="text-sm font-medium break-words">{label}</span>
        {description && (
          <span className="text-muted-foreground text-xs break-words whitespace-pre-wrap">
            {description}
          </span>
        )}
      </span>
      {shortcut && <kbd aria-hidden className="prompt-shortcut">{shortcut}</kbd>}
    </button>
  )
}

export function ActionButton({
  children,
  onClick,
  disabled,
  tone = 'plain',
  shortcut,
  expanded,
  testId,
}: {
  shortcut?: string
  children: ReactNode
  onClick: () => void
  disabled?: boolean
  tone?: 'plain' | 'accent' | 'allow' | 'deny'
  expanded?: boolean
  testId?: string
}) {
  const face =
    tone === 'accent'
      ? 'bg-[var(--accent-solid)] text-neutral-900 hover:bg-[color-mix(in_srgb,var(--accent-solid)_85%,white)]'
      : 'bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_8%)]'
  return (
    <button
      type="button"
      data-testid={testId}
      aria-expanded={expanded}
      disabled={disabled}
      onClick={onClick}
      data-tone={tone}
      aria-keyshortcuts={disabled ? undefined : shortcut}
      className={`prompt-action ${face} focus-visible:ring-ring relative flex min-h-11 w-full items-center justify-center rounded-lg px-3 py-2 text-center text-sm font-semibold break-words outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50`}
    >
      {children}
      {shortcut && !disabled && <kbd aria-hidden className="prompt-shortcut">{shortcut}</kbd>}
    </button>
  )
}

export function MessageBox({
  value,
  onChange,
  onSubmit,
  onBack,
  placeholder,
  label,
  testId,
  readOnly,
}: {
  readOnly?: boolean
  value: string
  onChange: (value: string) => void
  onSubmit: () => void
  onBack: () => void
  placeholder: string
  label: string
  testId: string
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    ref.current?.focus()
  }, [])
  return (
    <textarea
      ref={ref}
      data-testid={testId}
      aria-label={label}
      value={value}
      rows={3}
      readOnly={readOnly}
      placeholder={placeholder}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat) return
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault()
          onSubmit()
          return
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onBack()
        }
      }}
      className="decision-input"
    />
  )
}
