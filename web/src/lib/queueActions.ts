import type { CardId } from '@/lib/protocol'
import { requestQueueFill } from '@/lib/composerBridge'
import { sendTerminalKey } from '@/lib/terminalBridge'

export const SEND_NOW_WARNING =
  '作業中の返答は、途中で打ち切られます'

export function cancelQueuedToComposer(
  cardId: CardId,
  texts: readonly string[],
): void {
  sendTerminalKey(cardId, 'up')
  requestQueueFill(cardId, texts)
}

export function sendQueuedNow(cardId: CardId): void {
  sendTerminalKey(cardId, 'ctrl-x')
  sendTerminalKey(cardId, 'ctrl-s')
}
