import { useSyncExternalStore } from 'react'
import { requestRewoundTextRestore } from '@/lib/composerBridge'
import type { CardId, RewindOutcome } from '@/lib/protocol'

export const REWIND_RESULT_WAIT_MS = 120_000

export const OUTCOME_LOST_MESSAGE =
  '巻き戻しの結果が届きませんでした。ターミナルの画面を確かめてください'

export type RewoundTextState = 'none' | 'restored' | 'kept'

export interface RewindView {
  running: boolean
  outcome: RewindOutcome | null
  rewoundText: RewoundTextState
}

const IDLE: RewindView = { running: false, outcome: null, rewoundText: 'none' }

const views = new Map<CardId, RewindView>()
const exactTexts = new Map<CardId, string>()
const timers = new Map<CardId, ReturnType<typeof setTimeout>>()
const listeners = new Map<CardId, Set<() => void>>()

function notify(cardId: CardId) {
  for (const listener of listeners.get(cardId) ?? []) {
    listener()
  }
}

function subscribe(cardId: CardId, listener: () => void): () => void {
  let set = listeners.get(cardId)
  if (!set) {
    set = new Set()
    listeners.set(cardId, set)
  }
  set.add(listener)
  return () => {
    set.delete(listener)
    if (set.size === 0 && listeners.get(cardId) === set) {
      listeners.delete(cardId)
    }
  }
}

function clearTimer(cardId: CardId) {
  const timer = timers.get(cardId)
  if (timer !== undefined) {
    clearTimeout(timer)
    timers.delete(cardId)
  }
}

export function markRewindRunning(cardId: CardId, exactText?: string) {
  clearTimer(cardId)
  if (exactText === undefined) {
    exactTexts.delete(cardId)
  } else {
    exactTexts.set(cardId, exactText)
  }
  views.set(cardId, { running: true, outcome: null, rewoundText: 'none' })
  timers.set(
    cardId,
    setTimeout(() => {
      timers.delete(cardId)
      if (views.get(cardId)?.running) {
        views.set(cardId, {
          running: false,
          outcome: { ok: false, message: OUTCOME_LOST_MESSAGE, restored_text: null, stopped_screen: null },
          rewoundText: 'none',
        })
        notify(cardId)
      }
    }, REWIND_RESULT_WAIT_MS),
  )
  notify(cardId)
}

function withoutSpaces(text: string): string {
  return text.replace(/\s+/g, '')
}

export function exactRestoredText(restored: string, exact: string | undefined): string {
  if (exact !== undefined && withoutSpaces(exact) === withoutSpaces(restored)) {
    return exact
  }
  return restored
}

export function applyRewindOutcome(cardId: CardId, outcome: RewindOutcome) {
  clearTimer(cardId)
  const exact = exactTexts.get(cardId)
  exactTexts.delete(cardId)
  let rewoundText: RewoundTextState = 'none'
  if (outcome.ok && outcome.restored_text !== null && outcome.restored_text !== '') {
    const text = exactRestoredText(outcome.restored_text, exact)
    rewoundText = requestRewoundTextRestore(cardId, text) === 'restored' ? 'restored' : 'kept'
  }
  views.set(cardId, { running: false, outcome, rewoundText })
  notify(cardId)
}

export function dismissRewindOutcome(cardId: CardId) {
  clearTimer(cardId)
  exactTexts.delete(cardId)
  if (views.delete(cardId)) {
    notify(cardId)
  }
}

export function getRewindView(cardId: CardId): RewindView {
  return views.get(cardId) ?? IDLE
}

export function useRewindView(cardId: CardId): RewindView {
  return useSyncExternalStore(
    (listener) => subscribe(cardId, listener),
    () => getRewindView(cardId),
    () => IDLE,
  )
}

export function resetRewindViews() {
  for (const timer of timers.values()) {
    clearTimeout(timer)
  }
  timers.clear()
  exactTexts.clear()
  views.clear()
}
