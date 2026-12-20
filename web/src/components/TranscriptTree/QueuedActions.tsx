import { Button } from '@/components/ui/button'
import type { CardId } from '@/lib/protocol'
import {
  cancelQueuedToComposer,
  SEND_NOW_WARNING,
  sendQueuedNow,
} from '@/lib/queueActions'
import { queuedTexts, useQueuedTail } from '@/stores/transcript'

const BUTTON_CLASS =
  'bg-foreground/10 text-muted-foreground hover:bg-foreground/15 hover:text-foreground h-auto min-h-7 w-full touch-manipulation rounded-lg px-3 py-1 text-xs whitespace-normal'

export function QueuedActions({ cardId, rowId }: { cardId: CardId; rowId: string }) {
  const tail = useQueuedTail(cardId)
  if (tail !== rowId) {
    return null
  }
  return (
    <div
      data-testid="queued-actions"
      className="mt-1 mr-2 ml-auto grid w-full max-w-[24rem] grid-cols-2 items-start gap-x-2"
    >
      <div className="flex flex-col items-end gap-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="queued-cancel"
          className={BUTTON_CLASS}
          onClick={() => cancelQueuedToComposer(cardId, queuedTexts(cardId))}
        >
          取り消して入力欄へ戻す
        </Button>
        <p className="text-muted-foreground w-full text-right text-[11px] leading-snug">
          待っている指示を、まとめて入力欄へ戻します
        </p>
      </div>
      <div className="flex flex-col items-end gap-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="queued-send-now"
          className={BUTTON_CLASS}
          onClick={() => sendQueuedNow(cardId)}
        >
          今すぐ送る
        </Button>
        <p
          data-testid="queued-send-now-warning"
          className="text-muted-foreground w-full text-right text-[11px] leading-snug"
        >
          {SEND_NOW_WARNING}
        </p>
      </div>
    </div>
  )
}
