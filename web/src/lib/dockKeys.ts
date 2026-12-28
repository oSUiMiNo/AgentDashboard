import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'

import { visibleElements } from '@/lib/pjtTabScope'
import { useCoarsePointer } from '@/lib/pointer'
import { askedHere } from '@/lib/relayAsk'

export type DockKey = 'up' | 'down' | 'left' | 'right' | 'enter' | 'esc' | 'space' | `digit:${number}`

export const DOCK_GUARD_MS = 800
export const SWAP_ARM_MS = 800
export const SWAP_HOLD_MAX_MS = 2_000
export const HELD_STALE_MS = 3_000
export const FIRST_POINTER_MS = 350
export const HELD_NOTICE_MS = 2_500
const SWAP_WINDOW_MS = 3_000

export const SWAPPED_NOTICE = '次の確認に替わったばかりなので、送っていません。もう一度押すと決まります'
export const FRESH_NOTICE = '出たばかりの確認なので、送っていません。もう一度押すと決まります'

export interface DecisionGate {
  locked: (by?: 'key' | 'pointer', young?: boolean) => boolean
  arming: boolean
  held: string | null
}

interface Lock {
  since: number
  swapped: boolean
  waiting: Map<string, number>
}

const held = new Map<string, number>()
let released: { id: string; at: number } | null = null
const goneAt = new Map<string, number>()
let arrowSeen = false
const keyboardListeners = new Set<() => void>()

function setArrowSeen(seen: boolean) {
  if (arrowSeen === seen) return
  arrowSeen = seen
  for (const listener of keyboardListeners) listener()
}

function press(id: string, repeat = false) {
  released = null
  if (!repeat || !held.has(id)) held.set(id, Date.now())
}

function release(id: string) {
  const at = held.get(id)
  if (at === undefined) return
  held.delete(id)
  if (id.startsWith('p:')) released = { id, at }
}

function ageOf(since: number, now: number): number {
  return now >= since ? now - since : Number.POSITIVE_INFINITY
}

function stillHeld(lock: Lock, now: number): boolean {
  if (ageOf(lock.since, now) >= SWAP_HOLD_MAX_MS) return false
  return [...lock.waiting].some(([id, at]) => held.get(id) === at && ageOf(at, now) < HELD_STALE_MS)
}

function fromBefore(lock: Lock): boolean {
  return released !== null && lock.waiting.get(released.id) === released.at
}

if (typeof window !== 'undefined') {
  window.addEventListener('keydown', (event) => press(`k:${event.code || event.key}`, event.repeat), true)
  window.addEventListener('keyup', (event) => release(`k:${event.code || event.key}`), true)
  window.addEventListener(
    'pointerdown',
    (event) => {
      press(`p:${event.pointerId ?? 0}`)
      if (event.pointerType === 'touch') setArrowSeen(false)
    },
    true,
  )
  window.addEventListener('pointerup', (event) => release(`p:${event.pointerId ?? 0}`), true)
  window.addEventListener('pointercancel', (event) => release(`p:${event.pointerId ?? 0}`), true)
  window.addEventListener('blur', () => held.clear())
}

export function resetDockKeys() {
  held.clear()
  released = null
  goneAt.clear()
  setArrowSeen(false)
}

export function markCardGone(slot: string) {
  goneAt.set(slot, Date.now())
}

function subscribeKeyboard(listener: () => void) {
  keyboardListeners.add(listener)
  return () => {
    keyboardListeners.delete(listener)
  }
}

export function useKeyboardInUse(): boolean {
  const coarse = useCoarsePointer()
  const seen = useSyncExternalStore(subscribeKeyboard, () => arrowSeen)
  return !coarse || seen
}

export function useDecisionGate(slot: string, requestKey: string | null, invited = askedHere(slot)): DecisionGate {
  const seen = useRef<{ key: string | null; lock: Lock | null }>({ key: null, lock: null })
  const previous = seen.current
  if (previous.key !== requestKey) {
    const now = Date.now()
    const swapped = requestKey !== null &&
      (previous.key !== null || now - (goneAt.get(slot) ?? -Infinity) < SWAP_WINDOW_MS)
    const lock: Lock | null = requestKey === null || (!swapped && invited)
      ? null
      : {
          since: now,
          swapped,
          waiting: new Map(swapped ? [...held].filter(([, at]) => ageOf(at, now) < HELD_STALE_MS) : []),
        }
    seen.current = { key: requestKey, lock }
  }

  const [notice, setNotice] = useState<{ key: string | null; text: string; until: number } | null>(null)
  const [tick, setTick] = useState(0)
  const lock = seen.current.lock
  const armingSince = lock?.swapped && ageOf(lock.since, Date.now()) < SWAP_ARM_MS ? lock.since : null

  useEffect(() => {
    if (requestKey === null) return
    return () => markCardGone(slot)
  }, [slot, requestKey])

  useEffect(() => {
    if (armingSince === null) return
    const timer = setTimeout(() => setTick((count) => count + 1), Math.max(0, armingSince + SWAP_ARM_MS - Date.now()))
    return () => clearTimeout(timer)
  }, [armingSince, tick])

  useEffect(() => {
    if (notice === null) return
    const timer = setTimeout(() => setNotice(null), Math.max(0, notice.until - Date.now()))
    return () => clearTimeout(timer)
  }, [notice])

  if (notice !== null && notice.key !== requestKey) setNotice(null)

  const locked = (by: 'key' | 'pointer' = 'pointer', young = false) => {
    const { key, lock } = seen.current
    const now = Date.now()
    const swapping = lock !== null && lock.swapped &&
      (ageOf(lock.since, now) < SWAP_ARM_MS || stillHeld(lock, now) || (by === 'pointer' && fromBefore(lock)))
    const first = lock !== null && !lock.swapped && by === 'pointer' && ageOf(lock.since, now) < FIRST_POINTER_MS
    const blocked = young || swapping || first
    setNotice(blocked ? { key, text: swapping ? SWAPPED_NOTICE : FRESH_NOTICE, until: now + HELD_NOTICE_MS } : null)
    return blocked
  }

  return {
    locked,
    arming: armingSince !== null,
    held: notice !== null && notice.key === requestKey ? notice.text : null,
  }
}

export function useBornAt(panel: RefObject<HTMLElement | null>): number {
  const [bornAt, setBornAt] = useState(() => (document.hidden ? Number.POSITIVE_INFINITY : Date.now()))
  const shownBefore = useRef(false)
  useEffect(() => {
    const restart = () => {
      if (!document.hidden) setBornAt(Date.now())
    }
    // 裏の PJT タブから戻ると、ここだけがやり直される。見えた瞬間から数え直す
    if (shownBefore.current) restart()
    shownBefore.current = true
    document.addEventListener('visibilitychange', restart)
    window.addEventListener('focus', restart)
    let visible: boolean | null = null
    const element = panel.current
    const observer = element && typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver((entries) => {
          const now = entries.some((entry) => entry.isIntersecting)
          if (now && visible === false) restart()
          visible = now
        })
      : null
    if (element) observer?.observe(element)
    return () => {
      document.removeEventListener('visibilitychange', restart)
      window.removeEventListener('focus', restart)
      observer?.disconnect()
    }
  }, [panel])
  return bornAt
}

export interface DockKeyOptions {
  enabled: boolean
  bornAt: number
  gate?: DecisionGate
  picks?: (key: DockKey) => boolean
  leaveComposerEsc?: boolean
}

type Place = 'panel' | 'composer' | 'body' | 'button'

const OWN_KEYS =
  '[data-arrows], [aria-expanded="true"][aria-haspopup], [role="menu"], [role="listbox"], [role="radiogroup"], [role="tablist"], .viewer, .viewer-picker'

function keyOf(event: KeyboardEvent): DockKey | null {
  switch (event.key) {
    case 'ArrowUp':
      return 'up'
    case 'ArrowDown':
      return 'down'
    case 'ArrowLeft':
      return 'left'
    case 'ArrowRight':
      return 'right'
    case 'Enter':
      return 'enter'
    case 'Escape':
      return 'esc'
    case ' ':
      return 'space'
    default:
      return /^[1-9]$/.test(event.key) ? `digit:${Number(event.key)}` : null
  }
}

function placeOf(panel: HTMLElement, target: HTMLElement): Place | null {
  const section = panel.closest('[data-testid="session-view"]')
  if (panel.contains(target)) {
    return target.closest('input, textarea, select, [contenteditable="true"]') ? null : 'panel'
  }
  if (target === document.body || target === document.documentElement) {
    return visibleElements('[data-testid="session-view"]').length <= 1 ? 'body' : null
  }
  if (section && !section.contains(target)) return null
  if (target.matches('[data-testid="composer-input"]')) {
    if ((target as HTMLTextAreaElement).value !== '') return null
    const scope = section ?? document
    return scope.querySelector('[data-testid="composer-attachment"]') ? null : 'composer'
  }
  if (!section) return null
  if (target.closest('input, textarea, select, [contenteditable="true"], [role="menu"], [role="listbox"]')) return null
  if (!target.closest('button, a, summary, [role="button"]')) return 'body'
  return target.closest(OWN_KEYS) ? null : 'button'
}

export function useDockKeys(
  panel: RefObject<HTMLElement | null>,
  onKey: (key: DockKey, event: KeyboardEvent) => boolean,
  options: DockKeyOptions,
): void {
  const coarse = useCoarsePointer()
  const latest = useRef({ onKey, options, coarse })
  useLayoutEffect(() => {
    latest.current = { onKey, options, coarse }
  })

  useEffect(() => {
    const listen = (event: KeyboardEvent) => {
      const { onKey, options, coarse } = latest.current
      const element = panel.current
      if (!element || !options.enabled || event.defaultPrevented) return
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (event.isComposing || event.keyCode === 229) return
      const key = keyOf(event)
      if (key === null) return
      if (!(event.target instanceof HTMLElement) || visibleElements('[role="dialog"]').length > 0) return
      const place = placeOf(element, event.target)
      if (place === null || (place === 'button' && (key === 'enter' || key === 'space' || key === 'esc'))) return
      const control = place === 'panel' || place === 'button' ? event.target.closest('button, a, summary, [role="button"]') : null
      const arrow = key === 'up' || key === 'down' || key === 'left' || key === 'right'
      const stop = () => {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
      if (coarse && !arrowSeen) {
        if (!arrow) return
        setArrowSeen(true)
        stop()
        if (control !== null) element.focus({ preventScroll: true })
        return
      }
      if (place === 'composer') {
        if (key === 'space' || key.startsWith('digit:')) return
        if (key === 'esc' && options.leaveComposerEsc) return
      }
      const native = control !== null && !control.classList.contains('decision-opt')
      const decides = !arrow
      if (decides && event.repeat && (key === 'enter' || key === 'esc')) {
        if (place !== 'body' || key === 'esc') stop()
        return
      }
      const young = Date.now() - options.bornAt < DOCK_GUARD_MS
      const selects = options.picks?.(key) === true && !(native && key === 'space')
      const early = decides && !selects && (options.gate ? options.gate.locked('key', young) : young)
      if (early) {
        if (key === 'esc' || (place === 'panel' && (key === 'enter' || key === 'space')) || (place === 'composer' && key === 'enter')) stop()
        return
      }
      if (native && (key === 'enter' || key === 'space')) return
      if (!onKey(key, event)) return
      stop()
      if (control !== null && (arrow || key.startsWith('digit:'))) {
        element.focus({ preventScroll: true })
      }
    }
    window.addEventListener('keydown', listen, true)
    return () => window.removeEventListener('keydown', listen, true)
  }, [panel])
}
