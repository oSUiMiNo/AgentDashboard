import { useEffect, useRef } from 'react'
import { CopyMessageButton } from '@/components/TranscriptTree/CopyMessageButton'
import { CloseGlyph } from '@/components/ui/glyphs'
import { RELAY_DIGIT_KEYS } from '@/lib/keys'
import type { CardId, RelayKeyName } from '@/lib/protocol'
import { SCREEN_RELAY_STATUS_LABEL } from '@/lib/protocol'
import { dismissRewindOutcome, useRewindView } from '@/stores/rewind'
import { useSessionPrompt, useSessionRelay } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'
import { cursorLineIndexOf, hasNumberedOptions } from './relayCursor'

export const RELAY_TITLE = 'ターミナルが選択を待っています'
export const STOPPED_TITLE = '巻き戻しを、途中で止めました'
export const STOPPED_RECORD_LABEL = '止めた時点の画面'
export const STOPPED_RECORD_NOTE =
  '止めた時点の記録です。ここからは操作できません。いまの状態はターミナルで見てください'
export const OUTCOME_AUTO_CLOSE_MS = 15_000

interface RelayKey {
  key: RelayKeyName
  label: string
  name: string
}

const CONTROL_KEYS: readonly RelayKey[] = [
  { key: 'up', label: '↑', name: '上' },
  { key: 'down', label: '↓', name: '下' },
  { key: 'left', label: '←', name: '左' },
  { key: 'right', label: '→', name: '右' },
  { key: 'tab', label: 'Tab', name: 'Tab' },
  { key: 'enter', label: 'Enter', name: 'Enter' },
  { key: 'esc', label: 'Esc', name: 'Esc' },
]

const DIGIT_KEYS: readonly RelayKey[] = RELAY_DIGIT_KEYS.map((digit) => ({
  key: digit,
  label: digit,
  name: `数字の ${digit}`,
}))

const KEY_GRID = 'grid grid-cols-[repeat(auto-fill,minmax(2.75rem,1fr))] gap-1'

function bringIntoView(container: HTMLElement, row: HTMLElement) {
  const box = container.getBoundingClientRect()
  const line = row.getBoundingClientRect()
  if (line.top < box.top) {
    container.scrollTop -= box.top - line.top
  } else if (line.bottom > box.bottom) {
    container.scrollTop += line.bottom - box.bottom
  }
}

function KeyButton({
  cardId,
  entry,
  requestedAt,
  fading,
}: {
  cardId: CardId
  entry: RelayKey
  requestedAt: number
  fading: boolean
}) {
  return (
    <button
      type="button"
      data-testid="relay-key"
      data-key={entry.key}
      aria-label={`${entry.name}キーを送る`}
      disabled={fading}
      onClick={() => useWsStore.getState().relayKey(cardId, entry.key, requestedAt)}
      className="prompt-face focus-visible:ring-ring flex min-h-11 min-w-0 items-center justify-center rounded-lg px-1 text-sm font-medium outline-none focus-visible:ring-2 disabled:opacity-40"
    >
      {entry.label}
    </button>
  )
}

function ScreenText({ text, scroller }: { text: string; scroller: React.RefObject<HTMLDivElement | null> }) {
  const cursorRef = useRef<HTMLSpanElement>(null)
  const lines = text.split('\n')
  const cursorIndex = cursorLineIndexOf(lines)
  const cursorKey = cursorIndex < 0 ? `tail:${text}` : `${cursorIndex}:${lines[cursorIndex]}`

  useEffect(() => {
    const container = scroller.current
    const row = cursorRef.current
    if (container && row) {
      bringIntoView(container, row)
    } else if (container) {
      container.scrollTop = container.scrollHeight
    }
  }, [cursorKey, scroller])

  if (cursorIndex < 0) {
    return (
      <pre
        data-testid="relay-screen"
        className="bg-background/60 min-w-0 shrink-0 rounded-lg px-3 py-2 font-mono text-xs wrap-anywhere whitespace-pre-wrap"
      >
        {text}
      </pre>
    )
  }
  const before = lines.slice(0, cursorIndex).map((line) => `${line}\n`).join('')
  const after = lines
    .slice(cursorIndex + 1)
    .map((line) => `\n${line}`)
    .join('')
  return (
    <pre
      data-testid="relay-screen"
      className="bg-background/60 min-w-0 shrink-0 rounded-lg px-3 py-2 font-mono text-xs wrap-anywhere whitespace-pre-wrap"
    >
      {before}
      <span ref={cursorRef} data-testid="relay-cursor-line">
        {lines[cursorIndex]}
      </span>
      {after}
    </pre>
  )
}

function RelayPanel({
  cardId,
  title,
  text,
  note,
  onClose,
  testId,
  record = false,
  requestedAt = 0,
  fading = false,
}: {
  cardId: CardId
  title: string
  text: string
  note?: string
  onClose?: () => void
  testId: string
  record?: boolean
  requestedAt?: number
  fading?: boolean
}) {
  const scroller = useRef<HTMLDivElement>(null)
  return (
    <section
      data-testid={testId}
      data-fading={fading}
      aria-label={record ? STOPPED_RECORD_LABEL : SCREEN_RELAY_STATUS_LABEL}
      className="prompt-dock bg-popover flex max-h-[min(58dvh,30rem)] min-w-0 flex-col gap-2 rounded-xl p-3 shadow-[var(--lift-1)]"
    >
      <header className="flex min-w-0 shrink-0 items-center gap-2">
        <span className="prompt-state">
          {record ? STOPPED_RECORD_LABEL : SCREEN_RELAY_STATUS_LABEL}
        </span>
        <h2 data-testid="relay-title" className="min-w-0 flex-1 truncate text-sm font-medium">
          {title}
        </h2>
        {onClose && (
          <button
            type="button"
            data-testid="relay-close"
            aria-label="閉じる"
            onClick={onClose}
            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex size-6 shrink-0 items-center justify-center rounded-sm outline-none focus-visible:ring-2"
          >
            <CloseGlyph className="size-3.5" />
          </button>
        )}
      </header>
      <div
        ref={scroller}
        data-edge-fade=""
        className="prompt-body flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-y-auto"
      >
        {note && (
          <p data-testid="relay-note" className="text-xs break-words text-amber-300">
            {note}
          </p>
        )}
        <ScreenText text={text} scroller={scroller} />
      </div>
      {record ? (
        <p data-testid="relay-record-note" className="text-muted-foreground text-xs break-words">
          {STOPPED_RECORD_NOTE}
        </p>
      ) : (
        <div className="prompt-actions flex flex-col gap-1.5">
          <div data-testid="relay-keys-control" className={KEY_GRID}>
            {CONTROL_KEYS.map((entry) => (
              <KeyButton key={entry.key} cardId={cardId} entry={entry} requestedAt={requestedAt} fading={fading} />
            ))}
          </div>
          {hasNumberedOptions(text) && (
            <div data-testid="relay-keys-digit" className={KEY_GRID}>
              {DIGIT_KEYS.map((entry) => (
                <KeyButton key={entry.key} cardId={cardId} entry={entry} requestedAt={requestedAt} fading={fading} />
              ))}
            </div>
          )}
          <p className="text-muted-foreground text-xs break-words">
            {fading
              ? 'ターミナルの選択が消えたようです。画面が変わるまで、キーは押せません'
              : '押したキーは、そのままターミナルへ届きます。画面が変わると上の文字も新しくなります'}
          </p>
        </div>
      )}
    </section>
  )
}

function NoticeStrip({
  cardId,
  tone,
  children,
  testId,
}: {
  cardId: CardId
  tone: 'plain' | 'warn'
  children: React.ReactNode
  testId: string
}) {
  return (
    <section
      data-testid={testId}
      data-tone={tone}
      className="prompt-dock bg-popover flex min-w-0 items-start gap-2 rounded-xl px-3 py-2 shadow-[var(--lift-1)]"
    >
      {tone === 'plain' && <span aria-hidden className="operation-done mt-0.5" />}
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">{children}</div>
      <button
        type="button"
        data-testid="rewind-outcome-close"
        aria-label="閉じる"
        onClick={() => dismissRewindOutcome(cardId)}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex size-6 shrink-0 items-center justify-center rounded-sm outline-none focus-visible:ring-2"
      >
        <CloseGlyph className="size-3.5" />
      </button>
    </section>
  )
}

export function ScreenRelayDock({ cardId }: { cardId: CardId }) {
  const prompt = useSessionPrompt(cardId) ?? null
  const relay = useSessionRelay(cardId) ?? null
  const view = useRewindView(cardId)
  const outcome = view.outcome

  const autoClose = outcome !== null && outcome.ok && view.rewoundText !== 'kept'
  useEffect(() => {
    if (!autoClose) {
      return
    }
    const timer = setTimeout(() => dismissRewindOutcome(cardId), OUTCOME_AUTO_CLOSE_MS)
    return () => clearTimeout(timer)
  }, [autoClose, cardId, outcome])

  const failedNote = outcome !== null && !outcome.ok ? outcome.message : undefined
  const liveRelay = prompt === null && relay !== null
  const stoppedText =
    prompt === null && relay === null && outcome !== null && !outcome.ok
      ? (outcome.stopped_screen ?? null)
      : null

  const staleRecord =
    prompt !== null && outcome !== null && !outcome.ok && outcome.stopped_screen !== null
  useEffect(() => {
    if (staleRecord) {
      dismissRewindOutcome(cardId)
    }
  }, [staleRecord, cardId])

  return (
    <>
      <div role="status" aria-live="polite" data-testid="relay-live" className="sr-only">
        {liveRelay ? `${SCREEN_RELAY_STATUS_LABEL}：ターミナルが選択を待っています` : ''}
        {view.running ? '巻き戻しています' : ''}
      </div>
      {liveRelay && (
        <RelayPanel
          testId="screen-relay"
          cardId={cardId}
          title={RELAY_TITLE}
          text={relay.text}
          requestedAt={relay.requested_at}
          fading={relay.fading === true}
          note={failedNote}
          onClose={failedNote ? () => dismissRewindOutcome(cardId) : undefined}
        />
      )}
      {stoppedText !== null && (
        <RelayPanel
          testId="screen-relay-stopped"
          cardId={cardId}
          title={STOPPED_TITLE}
          text={stoppedText}
          note={failedNote}
          onClose={() => dismissRewindOutcome(cardId)}
          record
        />
      )}
      {view.running && (
        <section
          role="status"
          data-testid="rewind-running"
          className="prompt-dock operation-busy bg-popover text-muted-foreground min-w-0 rounded-xl px-3 py-2 text-sm shadow-[var(--lift-1)]"
        >
          巻き戻しています…
        </section>
      )}
      {outcome !== null && outcome.ok && (
        <NoticeStrip cardId={cardId} tone="plain" testId="rewind-outcome">
          <p data-testid="rewind-outcome-message" className="text-sm break-words">
            {outcome.message}
          </p>
          {view.rewoundText === 'restored' && (
            <p className="text-muted-foreground text-xs">この発言を、入力欄へ戻しました</p>
          )}
          {view.rewoundText === 'kept' && outcome.restored_text !== null && (
            <div className="flex items-center gap-2">
              <p data-testid="rewind-kept-note" className="text-xs break-words text-amber-300">
                入力欄は使用中なので、戻していません
              </p>
              <CopyMessageButton
                text={outcome.restored_text}
                label="戻るはずだった本文をコピー"
                testId="rewind-copy-text"
              />
            </div>
          )}
        </NoticeStrip>
      )}
      {outcome !== null && !outcome.ok && stoppedText === null && !liveRelay && !staleRecord && (
        <NoticeStrip cardId={cardId} tone="warn" testId="rewind-outcome">
          <p data-testid="rewind-outcome-message" className="text-sm break-words text-amber-300">
            {outcome.message}
          </p>
        </NoticeStrip>
      )}
    </>
  )
}
