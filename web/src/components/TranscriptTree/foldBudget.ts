import type { MotionQuiet } from '@/stores/settings'

const MAX_MOVING_PANES = 3
const LATE_FRAME_MS = 28
const RECOVERY_MS = 650

export function createFoldBudget() {
  const moving = new Map<HTMLElement, number>()
  let frame: number | undefined
  let previous: number | undefined
  let late = false
  let calmUntil = -Infinity

  function expire(now: number) {
    for (const [pane, until] of moving) if (now >= until) moving.delete(pane)
    if (!moving.size) {
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = undefined
      previous = undefined
      late = false
    }
  }

  function sample(now: number) {
    frame = undefined
    const delayed = previous !== undefined && now - previous > LATE_FRAME_MS
    if (late && delayed) calmUntil = now + RECOVERY_MS
    late = delayed
    previous = now
    expire(now)
    if (moving.size) frame = requestAnimationFrame(sample)
  }

  function request(pane: HTMLElement, quiet: MotionQuiet, now: number, duration: number): MotionQuiet {
    if (quiet !== 'lively') return quiet
    expire(now)
    if (now < calmUntil) return 'calm'
    if (!moving.has(pane) && moving.size >= MAX_MOVING_PANES) {
      calmUntil = now + RECOVERY_MS
      return 'calm'
    }
    moving.set(pane, Math.max(moving.get(pane) ?? 0, now + duration))
    if (frame === undefined) frame = requestAnimationFrame(sample)
    return 'lively'
  }

  function cancel(pane: HTMLElement) {
    moving.delete(pane)
    expire(performance.now())
  }

  return { request, cancel }
}

const budgets = new WeakMap<Document, ReturnType<typeof createFoldBudget>>()

export function foldBudget(doc: Document) {
  let budget = budgets.get(doc)
  if (!budget) {
    budget = createFoldBudget()
    budgets.set(doc, budget)
  }
  return budget
}
