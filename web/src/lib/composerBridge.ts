import type { CardId } from '@/lib/protocol'
import { sameSentText } from '@/lib/sentText'

export interface ComposerHandle {
  /** 裏の画面に残してある入力欄か（`lib/pjtTabScope`） */
  parked?: () => boolean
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

export function markComposerRestored(cardId: CardId, text: string, images = 0): void {
  const key = normalized(text)
  if (key === '' && images === 0) {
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
    const at = marks.findIndex((mark) => sameSentText(normalized(text), mark.text))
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

/** 同じカードの入力欄は、表の画面と裏に残した画面の両方に在りうる。表を先に */
function shownFirst(set: Set<ComposerHandle>): ComposerHandle[] {
  return [...set].sort((a, b) => Number(a.parked?.() ?? false) - Number(b.parked?.() ?? false))
}

export function requestEscRestore(cardId: CardId): boolean {
  let restored = false
  for (const handle of handles.get(cardId) ?? []) {
    // 裏の画面の入力欄へ戻しても、利用者には見えない
    if (handle.parked?.()) {
      continue
    }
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
  shownFirst(set)[0]?.appendQueued(rest)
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
  for (const handle of shownFirst(set)) {
    if (handle.restoreRewound(text)) {
      return 'restored'
    }
  }
  return 'in_use'
}
