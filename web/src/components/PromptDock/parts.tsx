import { createContext, useContext, useEffect, useRef, useState } from 'react'
import type { KeyboardEventHandler, ReactNode, RefObject } from 'react'
import type { CardId, PendingPrompt, PromptAnswer } from '@/lib/protocol'
import { promptStatusLabel } from '@/lib/protocol'
import { newOpId } from '@/lib/rewind'
import { watchPromptReply, type PromptReply } from '@/stores/promptReplies'
import { pushCardNotice } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'

export type PendingReply = { cardId: CardId; answer: PromptAnswer }
export const OutgoingAnswer = createContext<RefObject<PendingReply | null> | null>(null)

export const ANSWER_UNCONFIRMED_NOTICE =
  '送れたか確かめられませんでした。まだ待っていれば、もう一度答えられます'

export const ANSWER_RESULT_WAIT_MS = 20_000

export function usePromptSender(cardId: CardId, prompt: PendingPrompt) {
  const outgoing = useContext(OutgoingAnswer)
  const [sending, setSending] = useState(false)
  const unwatch = useRef<(() => void) | null>(null)

  useEffect(
    () => () => {
      unwatch.current?.()
      unwatch.current = null
    },
    [],
  )

  const send = (answer: PromptAnswer) => {
    if (sending) {
      return
    }
    const op = newOpId()
    unwatch.current?.()
    const settle = (reply: PromptReply) => {
      unwatch.current?.()
      unwatch.current = null
      if (reply.kind === 'delivered') {
        if (outgoing) outgoing.current = { cardId, answer }
        return
      }
      if (outgoing) outgoing.current = null
      setSending(false)
      pushCardNotice(cardId, reply.kind === 'refused' ? reply.message : ANSWER_UNCONFIRMED_NOTICE)
    }
    const stopWatching = watchPromptReply(op, settle)
    const timer = setTimeout(() => settle({ kind: 'unconfirmed' }), ANSWER_RESULT_WAIT_MS)
    unwatch.current = () => {
      clearTimeout(timer)
      stopWatching()
    }
    const sent = useWsStore.getState().answerPrompt(cardId, prompt.request_id, answer, op)
    if (!sent) {
      unwatch.current?.()
      unwatch.current = null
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
  titleLead,
  sending,
  children,
  footer,
  onKeyDown,
}: {
  onKeyDown?: KeyboardEventHandler<HTMLElement>
  prompt: PendingPrompt
  title: string
  titleLead?: string
  sending: boolean
  children: ReactNode
  footer: ReactNode
}) {
  const label = promptStatusLabel(prompt.kind)
  const frame = useRef<HTMLElement>(null)
  useEffect(() => {
    const element = frame.current
    if (prompt.kind !== 'question' || !element || document.activeElement !== document.body) return
    if (document.querySelectorAll('[data-testid="session-view"]').length > 1) return
    if (document.querySelector('[role="dialog"]')) return
    element.focus({ preventScroll: true })
  }, [prompt.kind])
  return (
    <section
      ref={frame}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      data-testid="prompt-dock"
      data-kind={prompt.kind}
      data-sending={sending}
      aria-label={label}
      aria-busy={sending}
      className="prompt-dock bg-popover flex max-h-[min(58dvh,30rem)] min-w-0 flex-col gap-2 rounded-xl p-3 shadow-[var(--lift-1)]"
    >
      <header className="flex min-w-0 shrink-0 items-center gap-2">
        <span className="prompt-state">{label}</span>
        {titleLead === undefined ? (
          <h2 data-testid="prompt-title" className="min-w-0 flex-1 truncate text-sm font-semibold">
            {title}
          </h2>
        ) : (
          <h2 data-testid="prompt-title" className="flex min-w-0 flex-1 flex-col text-sm font-semibold">
            <span data-testid="prompt-title-lead" className="text-muted-foreground text-xs font-normal break-all">
              {titleLead}
            </span>
            <span data-testid="prompt-title-main" className="break-all">
              {title}
            </span>
          </h2>
        )}
        {sending && (
          <p role="status" data-testid="prompt-sending" className="operation-busy shrink-0 text-xs">
            送っています…
          </p>
        )}
      </header>
      <div data-edge-fade="" className="prompt-body flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
        {children}
      </div>
      <footer className="prompt-actions flex flex-col gap-2">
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
        if (event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat) return
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault()
          onSubmit()
        }
      }}
      className="bg-input/30 focus-visible:ring-ring max-h-40 min-h-16 w-full resize-none rounded-lg px-3 py-2 text-sm outline-none focus-visible:ring-2"
    />
  )
}
