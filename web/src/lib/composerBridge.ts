import type { CardId } from '@/lib/protocol'

export interface ComposerHandle {
  restoreOnEsc: () => boolean
  appendQueued: (texts: readonly string[]) => void
  restoreRewound: (text: string) => boolean
}

const handles = new Map<CardId, Set<ComposerHandle>>()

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
  const first = set.values().next().value
  first?.appendQueued(texts)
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
