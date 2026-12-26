import type { CardId } from '@/lib/protocol'

export const ASK_BY_COMMAND_MS = 8_000
export const ASK_BY_KEY_MS = 3_000

const asked = new Map<CardId, number>()

export function noteAsk(cardId: CardId, forMs: number) {
  asked.set(cardId, Math.max(asked.get(cardId) ?? 0, performance.now() + forMs))
}

const WINDOW_COMMANDS = new Set(
  ('model config settings effort theme resume continue permissions allowed-tools mcp memory hooks skills plugin plugins marketplace ' +
    'tasks bashes workflows rewind checkpoint undo chrome add-dir export fast sandbox help mobile agents status usage cost stats ' +
    'login logout output-style statusline terminal-setup vim ide privacy-settings doctor branch').split(' '),
)

export function noteCommand(cardId: CardId, text: string) {
  const command = /^\/([a-z-]+)(?:\s|$)/u.exec(text.trimStart())
  if (command && WINDOW_COMMANDS.has(command[1])) noteAsk(cardId, ASK_BY_COMMAND_MS)
}

export function askedHere(cardId: CardId): boolean {
  return performance.now() < (asked.get(cardId) ?? 0)
}

export function forgetAsks() {
  asked.clear()
}
