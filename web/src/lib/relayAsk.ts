import type { CardId } from '@/lib/protocol'

export const ASK_BY_COMMAND_MS = 8_000
export const ASK_BY_KEY_MS = 3_000

const asked = new Map<CardId, number>()

export function noteAsk(cardId: CardId, forMs: number) {
  asked.set(cardId, Math.max(asked.get(cardId) ?? 0, performance.now() + forMs))
}

export function noteCommand(cardId: CardId, text: string) {
  if (text.trimStart().startsWith('/')) noteAsk(cardId, ASK_BY_COMMAND_MS)
}

export function askedHere(cardId: CardId): boolean {
  return performance.now() < (asked.get(cardId) ?? 0)
}

export function forgetAsks() {
  asked.clear()
}
