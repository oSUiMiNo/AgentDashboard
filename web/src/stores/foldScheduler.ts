import type { CardId, NodeId } from '@/lib/protocol'
import type { FlatRow } from './transcript'

export interface FoldChange {
  epoch: number
  revision: number
  ownerIds: readonly NodeId[]
  reason: 'timeout' | 'expired' | 'overflow' | 'manual' | 'reset' | 'append'
}

export interface FoldViewport {
  deadline(): number
  tick(now: number): void
  before(change: FoldChange): void
  reset(): void
  busy(): boolean
  deferredRows?(): FlatRow[] | undefined
}

const views = new Map<CardId, FoldViewport>()
let timer: ReturnType<typeof setTimeout> | undefined
let scheduledAt = Infinity
let ticking = false

export function scheduleNearestDeadline() {
  if (ticking) return
  let next = Infinity
  for (const view of views.values()) next = Math.min(next, view.deadline())
  if (scheduledAt === next) return
  if (timer !== undefined) clearTimeout(timer)
  scheduledAt = next
  timer = undefined
  if (!Number.isFinite(next)) return
  timer = setTimeout(() => {
    scheduledAt = Infinity
    timer = undefined
    const now = performance.now()
    ticking = true
    try {
      for (const view of views.values()) if (view.deadline() <= now) view.tick(now)
    } finally {
      ticking = false
      scheduleNearestDeadline()
    }
  }, Math.max(0, Math.ceil(next - performance.now())))
}

export function registerFoldViewport(card: CardId, viewport: FoldViewport) {
  views.get(card)?.reset()
  views.set(card, viewport)
  scheduleNearestDeadline()
  return () => {
    if (views.get(card) !== viewport) return
    views.delete(card)
    viewport.reset()
    scheduleNearestDeadline()
  }
}

export function disposeEpoch(card: CardId) {
  views.get(card)?.reset()
  scheduleNearestDeadline()
}

export function foldViewport(card: CardId) {
  return views.get(card)
}
