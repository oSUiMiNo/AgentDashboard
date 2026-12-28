import { useEffect } from 'react'
import { CopyMessageButton } from '@/components/TranscriptTree/CopyMessageButton'
import { CloseGlyph } from '@/components/ui/glyphs'
import { RunningRing } from '@/components/ui/RunningRing'
import type { CardId } from '@/lib/protocol'
import { SCREEN_RELAY_STATUS_LABEL } from '@/lib/protocol'
import { dismissRewindOutcome, useRewindView } from '@/stores/rewind'
import { useSessionPrompt, useSessionRelay } from '@/stores/sessions'
import { LivePanel, RecordPanel } from './RelayPanel'

export {
  PICK_WAIT_MS,
  RELAY_PICK_UNCONFIRMED,
  RELAY_SENT,
  RELAY_SENT_SILENT,
  SYNC_IDLE_MS,
  RELAY_TITLE,
  STOPPED_RECORD_LABEL,
  STOPPED_RECORD_NOTE,
  STOPPED_TITLE,
} from './RelayPanel'
export const OUTCOME_AUTO_CLOSE_MS = 15_000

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
      className="relay-strip bg-popover flex min-w-0 items-start gap-2 rounded-xl px-3 py-2 shadow-[var(--lift-1)]"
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
        <LivePanel
          cardId={cardId}
          relay={relay}
          note={failedNote}
          onClose={failedNote ? () => dismissRewindOutcome(cardId) : undefined}
        />
      )}
      {stoppedText !== null && (
        <RecordPanel text={stoppedText} note={failedNote} onClose={() => dismissRewindOutcome(cardId)} />
      )}
      {view.running && (
        <section
          role="status"
          data-testid="rewind-running"
          className="relay-strip operation-busy bg-popover text-muted-foreground min-w-0 rounded-xl px-3 py-2 text-sm shadow-[var(--lift-1)]"
        >
          <RunningRing />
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
