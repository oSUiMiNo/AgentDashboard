import { Button } from '@/components/ui/button'
import type { CardId } from '@/lib/protocol'
import { requestSentRestore } from '@/lib/composerBridge'
import { cancelQueuedToComposer, sendQueuedNow, useQueueOp } from '@/lib/queueActions'
import { useSentEchoStale } from '@/stores/sentEcho'
import { useSessionEnded } from '@/stores/sessions'
import { ownerCardOf, useQueuedTail } from '@/stores/transcript'

const BUTTON_CLASS =
  'bg-foreground/10 text-muted-foreground hover:bg-foreground/15 hover:text-foreground h-auto min-h-7 relative min-w-[5.25rem]! touch-manipulation rounded-lg px-3.5 py-1 text-xs touch:after:absolute touch:after:inset-x-0 touch:after:-inset-y-1'

export function QueuedActions({ cardId, rowId }: { cardId: CardId; rowId: string }) {
  const tail = useQueuedTail(cardId)
  const op = useQueueOp(cardId)
  const ended = useSessionEnded(ownerCardOf(cardId))
  if (tail !== rowId) {
    return null
  }
  if (ended) {
    return (
      <p data-testid="queued-undelivered" className="text-muted-foreground mt-1 mr-2 ml-auto text-right text-xs">
        読まれる前に止まりました
      </p>
    )
  }
  return (
    <div
      data-testid="queued-actions"
      className="mt-1 mr-2 ml-auto flex w-full max-w-[24rem] flex-col items-end"
    >
      <div className="grid grid-cols-2 gap-x-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="queued-cancel"
          className={BUTTON_CLASS}
          disabled={op.busy !== null}
          aria-busy={op.busy === 'cancel'}
          onClick={() => cancelQueuedToComposer(cardId)}
        >
          {op.busy === 'cancel' ? '取消中…' : '取消'}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="queued-send-now"
          className={BUTTON_CLASS}
          disabled={op.busy !== null}
          aria-busy={op.busy === 'send-now'}
          onClick={() => sendQueuedNow(cardId)}
        >
          {op.busy === 'send-now' ? '送信中…' : '今送る'}
        </Button>
      </div>
      {op.error !== null && (
        <p
          role="alert"
          data-testid="queued-action-error"
          className="mt-1.5 text-xs leading-snug break-words text-amber-300"
        >
          {op.error}
        </p>
      )}
    </div>
  )
}

/** 送った控えが、しばらくたっても記録に現れない時の行。 */
export function SentEchoActions({ cardId, rowId }: { cardId: CardId; rowId: string }) {
  const echo = useSentEchoStale(cardId, rowId)
  if (echo === null) {
    return null
  }
  return (
    <div
      data-testid="sent-echo-actions"
      className="mt-1 mr-2 ml-auto flex w-full max-w-[24rem] flex-col items-end"
    >
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="sent-echo-restore"
        className={BUTTON_CLASS}
        onClick={() => requestSentRestore(cardId, echo)}
      >
        入力欄へ戻す
      </Button>
      <p role="status" className="mt-1.5 text-xs leading-snug break-words text-amber-300">
        まだ届いていないようです
      </p>
    </div>
  )
}
