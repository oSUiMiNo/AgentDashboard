import { Button } from '@/components/ui/button'
import type { CardId } from '@/lib/protocol'
import { cancelQueuedToComposer, sendQueuedNow, useQueueOp } from '@/lib/queueActions'
import { useQueuedTail } from '@/stores/transcript'

const BUTTON_CLASS =
  'bg-foreground/10 text-muted-foreground hover:bg-foreground/15 hover:text-foreground h-auto min-h-7 relative min-w-[5.25rem]! touch-manipulation rounded-lg px-3.5 py-1 text-xs touch:after:absolute touch:after:inset-x-0 touch:after:-inset-y-1'

export function QueuedActions({ cardId, rowId }: { cardId: CardId; rowId: string }) {
  const tail = useQueuedTail(cardId)
  const op = useQueueOp(cardId)
  if (tail !== rowId) {
    return null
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
