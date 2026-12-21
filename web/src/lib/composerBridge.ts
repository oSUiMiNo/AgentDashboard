import type { CardId } from '@/lib/protocol'

export interface ComposerHandle {
  restoreOnEsc: () => boolean
  appendQueued: (texts: readonly string[]) => void
  restoreRewound: (text: string) => boolean
}

const handles = new Map<CardId, Set<ComposerHandle>>()

const RESTORED_MARK_MS = 30_000

const restoredMarks = new Map<CardId, { text: string; at: number }[]>()

function normalized(text: string): string {
  return text.trim()
}

export function markComposerRestored(cardId: CardId, text: string): void {
  const key = normalized(text)
  if (key === '') {
    return
  }
  const now = Date.now()
  const fresh = (restoredMarks.get(cardId) ?? []).filter((mark) => now - mark.at < RESTORED_MARK_MS)
  fresh.push({ text: key, at: now })
  restoredMarks.set(cardId, fresh)
}

function takeUnrestored(cardId: CardId, texts: readonly string[]): string[] {
  const now = Date.now()
  const marks = (restoredMarks.get(cardId) ?? []).filter((mark) => now - mark.at < RESTORED_MARK_MS)
  const rest: string[] = []
  for (const text of texts) {
    const at = marks.findIndex((mark) => mark.text === normalized(text))
    if (at >= 0) {
      marks.splice(at, 1)
    } else {
      rest.push(text)
    }
  }
  if (marks.length === 0) {
    restoredMarks.delete(cardId)
  } else {
    restoredMarks.set(cardId, marks)
  }
  return rest
}

export function resetComposerRestoredMarks(): void {
  restoredMarks.clear()
}

export function registerComposer(
  cardId: CardId,
  handle: ComposerHandle,
): () => void {
  let set = handles.get(cardId)
  if (!set) {
    set = new Set()
    handles.set(cardId, set)
  }
  set.add(handle)
  return () => {
    set.delete(handle)
    if (set.size === 0 && handles.get(cardId) === set) {
      handles.delete(cardId)
    }
  }
}

export function requestEscRestore(cardId: CardId): boolean {
  let restored = false
  for (const handle of handles.get(cardId) ?? []) {
    restored = handle.restoreOnEsc() || restored
  }
  return restored
}

export function requestQueueFill(
  cardId: CardId,
  texts: readonly string[],
): boolean {
  const set = handles.get(cardId)
  if (!set || set.size === 0) {
    return false
  }
  const rest = takeUnrestored(cardId, texts)
  if (rest.length === 0) {
    return true
  }
  const first = set.values().next().value
  first?.appendQueued(rest)
  return true
}

export type RewoundTextResult = 'restored' | 'in_use' | 'no_composer'

export function requestRewoundTextRestore(
  cardId: CardId,
  text: string,
): RewoundTextResult {
  const set = handles.get(cardId)
  if (!set || set.size === 0) {
    return 'no_composer'
  }
  for (const handle of set) {
    if (handle.restoreRewound(text)) {
      return 'restored'
    }
  }
  return 'in_use'
}
