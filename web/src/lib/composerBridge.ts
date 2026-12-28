import type { Attachment } from '@/lib/attachments'
import type { CardId, QueuedImage } from '@/lib/protocol'
import { sameSentText } from '@/lib/sentText'
import type { SentEcho } from '@/stores/sentEcho'

export interface ComposerHandle {
  /** 裏の画面に残してある入力欄か（`lib/pjtTabScope`） */
  parked?: () => boolean
  restoreOnEsc: () => boolean
  appendQueued: (texts: readonly string[], images?: QueuedImages) => void
  /** 届いていない控えを入力欄へ戻す */
  restoreSent?: (echo: SentEcho) => void
  /** 送れなかった文と画像を入力欄へ戻す */
  takeReturned?: (draft: string, attachments: readonly Attachment[]) => void
  restoreRewound: (text: string) => boolean
}

/** 待ちの文ごとの絵。並びは文と同じ */
export type QueuedImages = readonly (readonly QueuedImage[] | undefined)[]

const handles = new Map<CardId, Set<ComposerHandle>>()

const RESTORED_MARK_MS = 30_000

const restoredMarks = new Map<CardId, { text: string; images: number; at: number }[]>()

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
  fresh.push({ text: key, images, at: now })
  restoredMarks.set(cardId, fresh)
}

function takeUnrestored(cardId: CardId, texts: readonly string[]): number[] {
  const now = Date.now()
  const marks = (restoredMarks.get(cardId) ?? []).filter((mark) => now - mark.at < RESTORED_MARK_MS)
  const rest: number[] = []
  for (const [index, text] of texts.entries()) {
    const at = marks.findIndex((mark) => sameSentText(normalized(text), mark.text, mark.images))
    if (at >= 0) {
      marks.splice(at, 1)
    } else {
      rest.push(index)
    }
  }
  if (marks.length === 0) {
    restoredMarks.delete(cardId)
  } else {
    restoredMarks.set(cardId, marks)
  }
  return rest
}

export function forgetComposerRestored(cardId: CardId, text: string): void {
  const key = normalized(text)
  const rest = (restoredMarks.get(cardId) ?? []).filter((mark) => mark.text !== key)
  if (rest.length === 0) restoredMarks.delete(cardId)
  else restoredMarks.set(cardId, rest)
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
  images?: QueuedImages,
): boolean {
  const set = handles.get(cardId)
  if (!set || set.size === 0) {
    return false
  }
  const rest = takeUnrestored(cardId, texts)
  if (rest.length === 0) {
    return true
  }
  const handle = shownFirst(set)[0]
  const kept = rest.map((index) => texts[index]!)
  if (images?.some((one) => one && one.length > 0)) {
    handle?.appendQueued(kept, rest.map((index) => images[index]))
  } else {
    handle?.appendQueued(kept)
  }
  return true
}

export function requestSentRestore(cardId: CardId, echo: SentEcho): void {
  const set = handles.get(cardId)
  if (set) shownFirst(set)[0]?.restoreSent?.(echo)
}

export function requestReturn(cardId: CardId, draft: string, attachments: readonly Attachment[]): boolean {
  const set = handles.get(cardId)
  const handle = set ? shownFirst(set).find((one) => one.takeReturned) : undefined
  handle?.takeReturned!(draft, attachments)
  return handle !== undefined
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
