import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { CardId, PendingPrompt, PromptAnswer } from '@/lib/protocol'
import { promptStatusLabel } from '@/lib/protocol'
import { pushCardNotice, useCardNotices } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'

export function usePromptSender(cardId: CardId, prompt: PendingPrompt) {
  const [sending, setSending] = useState(false)
  const notices = useCardNotices(cardId)
  const newestOf = (list: typeof notices) => list.reduce((max, notice) => Math.max(max, notice.seq), 0)
  const lastSeq = useRef<number>(newestOf(notices))

  useEffect(() => {
    const newest = newestOf(notices)
    if (newest > lastSeq.current) {
      lastSeq.current = newest
      setSending(false)
    }
  }, [notices])

  const send = (answer: PromptAnswer) => {
    if (sending) {
      return
    }
    const sent = useWsStore.getState().answerPrompt(cardId, prompt.request_id, answer)
    if (!sent) {
      pushCardNotice(cardId, 'サーバへ繋がっていないので、答えを送れませんでした')
      return
    }
    setSending(true)
  }

  return { sending, send }
}

export function PromptFrame({
  prompt,
  title,
  sending,
  children,
  footer,
}: {
  prompt: PendingPrompt
  title: string
  sending: boolean
  children: ReactNode
  footer: ReactNode
}) {
  const label = promptStatusLabel(prompt.kind)
  return (
    <section
      data-testid="prompt-dock"
      data-kind={prompt.kind}
      data-sending={sending}
      aria-label={label}
      aria-busy={sending}
      className="prompt-dock bg-popover flex max-h-[min(58dvh,30rem)] min-w-0 flex-col gap-2 rounded-xl p-3 shadow-[var(--lift-1)]"
    >
      <header className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 text-xs font-medium text-[var(--accent-solid)]">{label}</span>
        <h2 data-testid="prompt-title" className="min-w-0 flex-1 truncate text-sm font-medium">
          {title}
        </h2>
      </header>
      <div data-edge-fade="" className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
        {children}
      </div>
      <footer className="flex flex-col gap-2">
        {sending && (
          <p role="status" data-testid="prompt-sending" className="text-muted-foreground text-xs">
            送っています…
          </p>
        )}
        {footer}
      </footer>
    </section>
  )
}

export function ChoiceFace({
  role,
  on,
  label,
  description,
  onToggle,
  disabled,
}: {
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
    </button>
  )
}

export function ActionButton({
  children,
  onClick,
  disabled,
  tone = 'plain',
  expanded,
  testId,
}: {
  children: ReactNode
  onClick: () => void
  disabled?: boolean
  tone?: 'plain' | 'accent'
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
      className={`${face} focus-visible:ring-ring flex min-h-10 w-full items-center justify-center rounded-lg px-3 py-2 text-center text-sm font-medium break-words outline-none transition-colors focus-visible:ring-2 active:translate-y-px disabled:pointer-events-none disabled:opacity-50`}
    >
      {children}
    </button>
  )
}

export function VariantRow({
  children,
  detail,
  onClick,
  disabled,
  expanded,
  testId,
}: {
  children: ReactNode
  detail?: string | null
  onClick: () => void
  disabled?: boolean
  expanded?: boolean
  testId?: string
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-expanded={expanded}
      disabled={disabled}
      onClick={onClick}
      className="prompt-face focus-visible:ring-ring flex min-h-10 w-full flex-col items-start justify-center rounded-lg px-3 py-1.5 text-left outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50"
    >
      <span className="text-sm break-words">{children}</span>
      {detail && (
        <span className="text-muted-foreground font-mono text-xs break-all">{detail}</span>
      )}
    </button>
  )
}

export function MessageBox({
  value,
  onChange,
  onSubmit,
  placeholder,
  label,
  testId,
}: {
  value: string
  onChange: (value: string) => void
  onSubmit: () => void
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
      placeholder={placeholder}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault()
          onSubmit()
        }
      }}
      className="bg-input/30 focus-visible:ring-ring max-h-40 min-h-16 w-full resize-none rounded-lg px-3 py-2 text-sm outline-none focus-visible:ring-2"
    />
  )
}
