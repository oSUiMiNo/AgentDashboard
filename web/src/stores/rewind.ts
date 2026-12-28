import { useSyncExternalStore } from 'react'
import { requestRewoundTextRestore } from '@/lib/composerBridge'
import { withoutSentMarks } from '@/lib/inlineImages'
import type { CardId, NodeId, RewindAction, RewindOutcome } from '@/lib/protocol'
import { markRewoundPending, quotedRewindTarget, sentImageNumbers } from '@/stores/transcript'

export const REWIND_RESULT_WAIT_MS = 210_000

export const OUTCOME_LOST_MESSAGE =
  '巻き戻しの結果を確かめられませんでした。終わっているかもしれないので、ターミナルの画面を見てください'

export type RewoundTextState = 'none' | 'restored' | 'kept'

export interface RewindView {
  running: boolean
  outcome: RewindOutcome | null
  rewoundText: RewoundTextState
}

export interface RewindScope {
  action: RewindAction
  nodeId: NodeId
}

export interface RelayRewind {
  action: RewindAction
  quote: string
  ago: { seconds: number; unit: number } | null
}

export const RELAY_REWIND_WAIT_MS = 30_000

const RELAY_ACTIONS: Record<string, { action: RewindAction; message: string }> = {
  'Restore code and conversation': {
    action: 'restore_both',
    message: '会話とコードを、その発言の前の状態へ巻き戻しました',
  },
  'Restore conversation': {
    action: 'restore_conversation',
    message: '会話を、その発言の前の状態へ巻き戻しました',
  },
}

const CONVERSATION_ACTIONS: ReadonlySet<RewindAction> = new Set(['restore_both', 'restore_conversation'])

const IDLE: RewindView = { running: false, outcome: null, rewoundText: 'none' }

const views = new Map<CardId, RewindView>()
const exactTexts = new Map<CardId, string>()
const ops = new Map<CardId, string>()
const scopes = new Map<CardId, RewindScope>()
const timers = new Map<CardId, ReturnType<typeof setTimeout>>()
const listeners = new Map<CardId, Set<() => void>>()
const relayed = new Map<CardId, RelayRewind & { at: number }>()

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

export function markRewindRunning(
  cardId: CardId,
  exactText?: string,
  op?: string,
  scope?: RewindScope,
) {
  clearTimer(cardId)
  if (scope === undefined) {
    scopes.delete(cardId)
  } else {
    scopes.set(cardId, scope)
  }
  if (exactText === undefined) {
    exactTexts.delete(cardId)
  } else {
    exactTexts.set(cardId, exactText)
  }
  if (op === undefined) {
    ops.delete(cardId)
  } else {
    ops.set(cardId, op)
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

function isMine(cardId: CardId, answered: string | undefined): boolean {
  if (answered !== undefined) {
    return ops.get(cardId) === answered
  }
  return views.get(cardId)?.running === true
}

export function applyRewindOutcome(cardId: CardId, outcome: RewindOutcome, answered?: string) {
  if (!isMine(cardId, answered)) {
    return
  }
  clearTimer(cardId)
  ops.delete(cardId)
  const exact = exactTexts.get(cardId)
  exactTexts.delete(cardId)
  const scope = scopes.get(cardId)
  scopes.delete(cardId)
  finish(cardId, outcome, exact, scope)
}

export function relayRewindAction(option: string): RewindAction | null {
  return Object.hasOwn(RELAY_ACTIONS, option) ? RELAY_ACTIONS[option].action : null
}

export function noteRelayRewind(cardId: CardId, chosen: RelayRewind | null) {
  if (chosen === null) {
    relayed.delete(cardId)
  } else {
    relayed.set(cardId, { ...chosen, at: performance.now() })
  }
}

export function settleRelayRewind(cardId: CardId) {
  const chosen = relayed.get(cardId)
  relayed.delete(cardId)
  if (chosen === undefined || performance.now() - chosen.at > RELAY_REWIND_WAIT_MS) {
    return
  }
  const target = quotedRewindTarget(cardId, chosen.quote, chosen.ago)
  const message = Object.values(RELAY_ACTIONS).find((entry) => entry.action === chosen.action)!.message
  clearTimer(cardId)
  finish(
    cardId,
    { ok: true, message, restored_text: target?.text ?? (chosen.quote.endsWith('…') ? null : chosen.quote), stopped_screen: null },
    undefined,
    target === undefined ? undefined : { action: chosen.action, nodeId: target.nodeId },
  )
}

function finish(cardId: CardId, outcome: RewindOutcome, exact: string | undefined, scope: RewindScope | undefined) {
  let rewoundText: RewoundTextState = 'none'
  let shown = outcome
  if (outcome.ok && outcome.restored_text !== null && outcome.restored_text !== '') {
    const whole = exactRestoredText(outcome.restored_text, exact)
    const text = scope === undefined ? whole : withoutSentMarks(whole, sentImageNumbers(cardId, scope.nodeId))
    shown = { ...outcome, restored_text: text }
    if (text !== '') {
      rewoundText = requestRewoundTextRestore(cardId, text) === 'restored' ? 'restored' : 'kept'
    }
  }
  if (outcome.ok && scope !== undefined && CONVERSATION_ACTIONS.has(scope.action)) {
    markRewoundPending(cardId, scope.nodeId)
  }
  views.set(cardId, { running: false, outcome: shown, rewoundText })
  notify(cardId)
}

export function dismissRewindOutcome(cardId: CardId) {
  clearTimer(cardId)
  exactTexts.delete(cardId)
  ops.delete(cardId)
  scopes.delete(cardId)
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
  ops.clear()
  scopes.clear()
  relayed.clear()
  views.clear()
}
