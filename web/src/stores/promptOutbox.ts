import { create } from 'zustand'
import type { CardId, PromptAnswer } from '@/lib/protocol'
import { newOpId } from '@/lib/rewind'
import { getSession } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'

export const STALL_FIRST_MS = 4_000
export const STALL_MAX_MS = 16_000

export interface OutboxEntry {
  cardId: CardId
  requestId: string
  answer: PromptAnswer
  op: string
  label: string
  title: string
  draft?: unknown
  state: 'queued' | 'sent' | 'done'
  slow: boolean
}

export interface Refusal {
  cardId: CardId
  message: string
  draft?: unknown
}

interface OutboxState {
  entries: Record<string, OutboxEntry>
  refusals: Record<string, Refusal>
}

export const usePromptOutbox = create<OutboxState>(() => ({ entries: {}, refusals: {} }))

const timers = new Map<string, ReturnType<typeof setTimeout>>()
const current = new Map<CardId, string | null>()
let heardCount = 0
let stallWait = STALL_FIRST_MS

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

function put(entry: OutboxEntry) {
  usePromptOutbox.setState((state) => ({ entries: { ...state.entries, [entry.requestId]: entry } }))
}

function drop(requestId: string) {
  clearTimer(requestId)
  usePromptOutbox.setState((state) => ({
    entries: without(state.entries, requestId),
    refusals: without(state.refusals, requestId),
  }))
}

function clearTimer(requestId: string) {
  const timer = timers.get(requestId)
  if (timer !== undefined) clearTimeout(timer)
  timers.delete(requestId)
}

function watch(requestId: string) {
  clearTimer(requestId)
  const seen = heardCount
  timers.set(
    requestId,
    setTimeout(() => {
      timers.delete(requestId)
      const entry = usePromptOutbox.getState().entries[requestId]
      if (!entry || entry.state !== 'sent') return
      if (heardCount !== seen) {
        watch(requestId)
        return
      }
      put({ ...entry, slow: true })
      stallWait = Math.min(stallWait * 2, STALL_MAX_MS)
      useWsStore.getState().reconnectStalled()
    }, stallWait),
  )
}

function transmit(entry: OutboxEntry): boolean {
  return useWsStore.getState().answerPrompt(entry.cardId, entry.requestId, entry.answer, entry.op)
}

export function submitAnswer(input: Pick<OutboxEntry, 'cardId' | 'requestId' | 'answer' | 'label' | 'title' | 'draft'>): boolean {
  const existing = usePromptOutbox.getState().entries[input.requestId]
  if (existing) return false
  const entry: OutboxEntry = { ...input, op: newOpId(), state: 'queued', slow: false }
  usePromptOutbox.setState((state) => ({ refusals: without(state.refusals, input.requestId) }))
  const sent = transmit(entry)
  put({ ...entry, state: sent ? 'sent' : 'queued' })
  if (sent) watch(entry.requestId)
  return true
}

export function cancelAnswer(requestId: string) {
  if (usePromptOutbox.getState().entries[requestId]?.state === 'queued') drop(requestId)
}

export function flushOutbox() {
  for (const entry of Object.values(usePromptOutbox.getState().entries)) {
    if (entry.state === 'done') continue
    if (!transmit(entry)) continue
    put({ ...entry, state: 'sent' })
    watch(entry.requestId)
  }
}

export function outboxHeard() {
  heardCount += 1
  stallWait = STALL_FIRST_MS
}

export function applyOutboxResult(op: string | undefined, ok: boolean, message: string | undefined) {
  if (op === undefined) return
  const entry = Object.values(usePromptOutbox.getState().entries).find((item) => item.op === op)
  if (!entry) return
  clearTimer(entry.requestId)
  if (ok) {
    put({ ...entry, state: 'done', slow: false })
    return
  }
  const waiting = current.has(entry.cardId)
    ? current.get(entry.cardId)
    : getSession(entry.cardId)?.pending_prompt?.request_id
  if (waiting !== undefined && waiting !== entry.requestId) {
    drop(entry.requestId)
    return
  }
  usePromptOutbox.setState((state) => ({
    entries: without(state.entries, entry.requestId),
    refusals: {
      ...state.refusals,
      [entry.requestId]: {
        cardId: entry.cardId,
        message: message || '答えは受け取られませんでした',
        draft: entry.draft,
      },
    },
  }))
}

export function settlePrompt(cardId: CardId, requestId: string | null) {
  current.set(cardId, requestId)
  const { entries, refusals } = usePromptOutbox.getState()
  const stale = [
    ...Object.values(entries).filter((entry) => entry.cardId === cardId).map((entry) => entry.requestId),
    ...Object.entries(refusals).filter(([, refusal]) => refusal.cardId === cardId).map(([id]) => id),
  ].filter((id) => id !== requestId)
  if (stale.length === 0) return
  const sweep = () => {
    for (const id of stale) drop(id)
  }
  for (const id of stale) clearTimer(id)
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(sweep)
  else sweep()
}

export function outboxCards(): CardId[] {
  const { entries, refusals } = usePromptOutbox.getState()
  return [...new Set([...Object.values(entries), ...Object.values(refusals)].map((item) => item.cardId))]
}

export function resetPromptOutbox() {
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
  current.clear()
  heardCount = 0
  stallWait = STALL_FIRST_MS
  usePromptOutbox.setState({ entries: {}, refusals: {} })
}
