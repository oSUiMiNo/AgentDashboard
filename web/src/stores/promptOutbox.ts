import { create } from 'zustand'
import type { CardId, PromptAnswer } from '@/lib/protocol'
import { newOpId } from '@/lib/rewind'
import { getSession, setCardError } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'

export const STALL_FIRST_MS = 4_000
export const STALL_MAX_MS = 16_000
export const RESEND_MS = 8_000
export const RESEND_MAX_MS = 30_000
export const RETURNABLE_MS = 20_000
export const RECHECK_MS = 8_000
export const RECHECK_WAIT_MS = 20_000
const REFUSAL_FRESH_MS = 5_000
const LOST_KEPT = 8
const STILL_WAITING = 'まだ答えを待っています。もう一度選んでください'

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
  resent?: boolean
}

export interface Refusal {
  cardId: CardId
  message: string
  draft?: unknown
  until?: number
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
const lost = new Map<string, CardId>()
const rechecks = new Map<string, { timer: ReturnType<typeof setTimeout>; asked: boolean }>()

function forgetRecheck(requestId: string) {
  clearTimeout(rechecks.get(requestId)?.timer)
  rechecks.delete(requestId)
}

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
  const entry = usePromptOutbox.getState().entries[requestId]
  if (entry?.state === 'sent') {
    lost.set(entry.op, entry.cardId)
    if (lost.size > LOST_KEPT) lost.delete(lost.keys().next().value!)
  }
  timings.delete(requestId)
  forgetRecheck(requestId)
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
    const resent = transmit(entry)
    if (resent) {
      timing.wait = Math.min(timing.wait * 2, RESEND_MAX_MS)
      quietSince ??= now
    }
    timing.due = now + timing.wait
    patch(entry.requestId, resent ? { slow: true, resent: true } : { slow: true })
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

function handBack(entry: OutboxEntry, message: string, until?: number) {
  timings.delete(entry.requestId)
  forgetRecheck(entry.requestId)
  usePromptOutbox.setState((state) => ({
    entries: without(state.entries, entry.requestId),
    refusals: {
      ...state.refusals,
      [entry.requestId]: { cardId: entry.cardId, message, draft: entry.draft, ...(until === undefined ? {} : { until }) },
    },
  }))
  arm()
}

function waitingOn(cardId: CardId): string | null | undefined {
  return current.has(cardId) ? current.get(cardId) : getSession(cardId)?.pending_prompt?.request_id
}

function recheck(requestId: string) {
  const asked = rechecks.get(requestId)?.asked === true
  rechecks.delete(requestId)
  const entry = usePromptOutbox.getState().entries[requestId]
  if (entry?.state !== 'done' || waitingOn(entry.cardId) !== requestId) return
  if (asked) {
    handBack(entry, STILL_WAITING)
    return
  }
  rechecks.set(requestId, { timer: setTimeout(() => recheck(requestId), RECHECK_WAIT_MS), asked: true })
  useWsStore.getState().resync()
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
  const entry = usePromptOutbox.getState().entries[requestId]
  if (entry?.state !== 'queued') return
  if (gone(entry.cardId, requestId)) drop(requestId)
  else handBack(entry, '')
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
    put({ ...entry, state: 'sent', resent: entry.resent || entry.state === 'sent' })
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
  if (!entry) {
    const cardId = lost.get(op)
    lost.delete(op)
    if (cardId !== undefined && !ok && message) setCardError(cardId, message)
    return
  }
  if (entry.state === 'done') return
  if (ok) {
    timings.delete(entry.requestId)
    put({ ...entry, state: 'done', slow: false })
    forgetRecheck(entry.requestId)
    rechecks.set(entry.requestId, { timer: setTimeout(() => recheck(entry.requestId), RECHECK_MS), asked: false })
    arm()
    return
  }
  const waiting = waitingOn(entry.cardId)
  if (waiting !== undefined && waiting !== entry.requestId) {
    drop(entry.requestId)
    lost.delete(op)
    if (message) setCardError(entry.cardId, message)
    return
  }
  handBack(entry, message || '答えは受け取られませんでした', Date.now() + REFUSAL_FRESH_MS)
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
  if (requestId !== null && rechecks.get(requestId)?.asked) recheck(requestId)
  const mine = requestsOf(cardId)
  if (mine.length === 0) return
  arm()
  const stale = mine.filter((id) => id !== requestId)
  if (stale.length === 0) return
  const sweep = () => {
    const now = current.get(cardId)
    for (const id of stale) {
      if (id === now) continue
      const refusal = usePromptOutbox.getState().refusals[id]
      if (refusal?.message && (refusal.until ?? 0) > Date.now()) setCardError(cardId, refusal.message)
      drop(id)
    }
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(sweep)
  else sweep()
}

export function forgetPrompts(cardId: CardId) {
  current.delete(cardId)
  for (const id of requestsOf(cardId)) drop(id)
  for (const [op, owner] of lost) if (owner === cardId) lost.delete(op)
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
  lost.clear()
  for (const requestId of [...rechecks.keys()]) forgetRecheck(requestId)
  quietSince = null
  stallWait = STALL_FIRST_MS
  usePromptOutbox.setState({ entries: {}, refusals: {} })
}
