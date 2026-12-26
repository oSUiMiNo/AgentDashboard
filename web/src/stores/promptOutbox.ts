import { create } from 'zustand'
import type { CardId, PromptAnswer } from '@/lib/protocol'
import { newOpId } from '@/lib/rewind'
import { getSession } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'

export const STALL_FIRST_MS = 4_000
export const STALL_MAX_MS = 16_000
export const RESEND_MS = 8_000
export const RESEND_MAX_MS = 30_000
export const RETURNABLE_MS = 20_000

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
  returnable: boolean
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

interface Timing {
  since: number
  wait: number
  due: number
}

const timings = new Map<string, Timing>()
const current = new Map<CardId, string | null>()
let clock: ReturnType<typeof setTimeout> | undefined
let quietSince: number | null = null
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

function patch(requestId: string, change: Partial<OutboxEntry>) {
  const entry = usePromptOutbox.getState().entries[requestId]
  if (entry) put({ ...entry, ...change })
}

function drop(requestId: string) {
  timings.delete(requestId)
  usePromptOutbox.setState((state) => ({
    entries: without(state.entries, requestId),
    refusals: without(state.refusals, requestId),
  }))
  arm()
}

function gone(cardId: CardId, requestId: string): boolean {
  return current.has(cardId) && current.get(cardId) !== requestId
}

function watched(): OutboxEntry[] {
  return Object.values(usePromptOutbox.getState().entries).filter(
    (entry) => entry.state === 'sent' && !gone(entry.cardId, entry.requestId),
  )
}

function arm() {
  if (clock !== undefined) clearTimeout(clock)
  clock = undefined
  const due: number[] = []
  for (const entry of watched()) {
    const timing = timings.get(entry.requestId)
    if (!timing) continue
    due.push(timing.due)
    if (!entry.returnable) due.push(timing.since + RETURNABLE_MS)
  }
  if (due.length === 0) {
    quietSince = null
    return
  }
  if (quietSince !== null) due.push(quietSince + stallWait)
  clock = setTimeout(tick, Math.max(0, Math.min(...due) - Date.now()))
}

function tick() {
  clock = undefined
  const now = Date.now()
  if (quietSince !== null && now - quietSince >= stallWait && watched().length > 0) {
    quietSince = now
    for (const entry of watched()) patch(entry.requestId, { slow: true })
    if (useWsStore.getState().reconnectStalled()) stallWait = Math.min(stallWait * 2, STALL_MAX_MS)
  }
  for (const entry of watched()) {
    const timing = timings.get(entry.requestId)
    if (!timing) continue
    if (now - timing.since >= RETURNABLE_MS) patch(entry.requestId, { returnable: true })
    if (now < timing.due) continue
    if (transmit(entry)) {
      timing.wait = Math.min(timing.wait * 2, RESEND_MAX_MS)
      quietSince ??= now
    }
    timing.due = now + timing.wait
    patch(entry.requestId, { slow: true })
  }
  arm()
}

function transmit(entry: OutboxEntry): boolean {
  return useWsStore.getState().answerPrompt(entry.cardId, entry.requestId, entry.answer, entry.op)
}

function transmitted(requestId: string) {
  const now = Date.now()
  const timing = timings.get(requestId) ?? { since: now, wait: RESEND_MS, due: now }
  timing.due = now + timing.wait
  timings.set(requestId, timing)
  quietSince ??= now
}

function handBack(entry: OutboxEntry, message: string) {
  timings.delete(entry.requestId)
  usePromptOutbox.setState((state) => ({
    entries: without(state.entries, entry.requestId),
    refusals: {
      ...state.refusals,
      [entry.requestId]: { cardId: entry.cardId, message, draft: entry.draft },
    },
  }))
  arm()
}

export function submitAnswer(input: Pick<OutboxEntry, 'cardId' | 'requestId' | 'answer' | 'label' | 'title' | 'draft'>): boolean {
  const existing = usePromptOutbox.getState().entries[input.requestId]
  if (existing) return false
  const entry: OutboxEntry = { ...input, op: newOpId(), state: 'queued', slow: false, returnable: false }
  current.set(input.cardId, input.requestId)
  usePromptOutbox.setState((state) => ({ refusals: without(state.refusals, input.requestId) }))
  const sent = transmit(entry)
  if (sent) transmitted(entry.requestId)
  put({ ...entry, state: sent ? 'sent' : 'queued' })
  arm()
  return true
}

export function cancelAnswer(requestId: string) {
  if (usePromptOutbox.getState().entries[requestId]?.state === 'queued') drop(requestId)
}

export function returnToCard(requestId: string): void {
  const entry = usePromptOutbox.getState().entries[requestId]
  if (!entry || entry.state === 'done') return
  if (gone(entry.cardId, requestId)) {
    drop(requestId)
    return
  }
  handBack(entry, 'まだ返事がありません。もう一度答えられます')
}

export function flushOutbox() {
  quietSince = null
  for (const entry of Object.values(usePromptOutbox.getState().entries)) {
    if (entry.state === 'done') continue
    if (!transmit(entry)) continue
    transmitted(entry.requestId)
    put({ ...entry, state: 'sent' })
  }
  arm()
}

export function outboxHeard() {
  quietSince = null
  stallWait = STALL_FIRST_MS
}

export function applyOutboxResult(op: string | undefined, ok: boolean, message: string | undefined) {
  if (op === undefined) return
  const entry = Object.values(usePromptOutbox.getState().entries).find((item) => item.op === op)
  if (!entry || entry.state === 'done') return
  if (ok) {
    timings.delete(entry.requestId)
    put({ ...entry, state: 'done', slow: false })
    arm()
    return
  }
  const waiting = current.has(entry.cardId)
    ? current.get(entry.cardId)
    : getSession(entry.cardId)?.pending_prompt?.request_id
  if (waiting !== undefined && waiting !== entry.requestId) {
    drop(entry.requestId)
    return
  }
  handBack(entry, message || '答えは受け取られませんでした')
  if (waiting === entry.requestId) useWsStore.getState().resync()
}

function requestsOf(cardId: CardId): string[] {
  const { entries, refusals } = usePromptOutbox.getState()
  return [
    ...Object.values(entries).filter((entry) => entry.cardId === cardId).map((entry) => entry.requestId),
    ...Object.entries(refusals).filter(([, refusal]) => refusal.cardId === cardId).map(([id]) => id),
  ]
}

export function settlePrompt(cardId: CardId, requestId: string | null) {
  current.set(cardId, requestId)
  const mine = requestsOf(cardId)
  if (mine.length === 0) return
  arm()
  const stale = mine.filter((id) => id !== requestId)
  if (stale.length === 0) return
  const sweep = () => {
    const now = current.get(cardId)
    for (const id of stale) if (id !== now) drop(id)
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(sweep)
  else sweep()
}

export function forgetPrompts(cardId: CardId) {
  current.delete(cardId)
  for (const id of requestsOf(cardId)) drop(id)
}

export function outboxCards(): CardId[] {
  const { entries, refusals } = usePromptOutbox.getState()
  return [...new Set([...Object.values(entries), ...Object.values(refusals)].map((item) => item.cardId))]
}

export function resetPromptOutbox() {
  if (clock !== undefined) clearTimeout(clock)
  clock = undefined
  timings.clear()
  current.clear()
  quietSince = null
  stallWait = STALL_FIRST_MS
  usePromptOutbox.setState({ entries: {}, refusals: {} })
}
