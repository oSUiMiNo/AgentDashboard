import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

import { visibleElements } from '@/lib/pjtTabScope'

export type DockKey = 'up' | 'down' | 'left' | 'right' | 'enter' | 'esc' | 'space' | `digit:${number}`

export const DOCK_GUARD_MS = 800
export const SWAP_SETTLE_MS = 600
export const SWAP_ENTER_MS = 200
const SWAP_WINDOW_MS = 3_000

const held = new Set<string>()
let releasedAt = 0

interface Lock {
  since: number
  armed: boolean
}

const locks = new Set<Lock>()
const goneAt = new Map<string, number>()

function settle(lock: Lock, now: number) {
  if (!lock.armed && held.size === 0 && now >= Math.max(lock.since + SWAP_ENTER_MS, releasedAt) + SWAP_SETTLE_MS) {
    lock.armed = true
    locks.delete(lock)
  }
}

function press(id: string) {
  const now = Date.now()
  for (const lock of [...locks]) settle(lock, now)
  held.add(id)
}

function release(id: string) {
  if (held.delete(id)) releasedAt = Date.now()
}

function releaseAll() {
  if (held.size === 0) return
  held.clear()
  releasedAt = Date.now()
}

if (typeof window !== 'undefined') {
  window.addEventListener('keydown', (event) => press(`k:${event.code || event.key}`), true)
  window.addEventListener('keyup', (event) => release(`k:${event.code || event.key}`), true)
  window.addEventListener('pointerdown', (event) => press(`p:${event.pointerId ?? 0}`), true)
  window.addEventListener('pointerup', (event) => release(`p:${event.pointerId ?? 0}`), true)
  window.addEventListener('pointercancel', (event) => release(`p:${event.pointerId ?? 0}`), true)
  window.addEventListener('blur', releaseAll)
}

export function resetDockKeys() {
  held.clear()
  releasedAt = 0
  locks.clear()
  goneAt.clear()
}

export function markCardGone(slot: string) {
  goneAt.set(slot, Date.now())
}

export function useDecisionGate(slot: string, requestKey: string | null): () => boolean {
  const seen = useRef<{ key: string | null; lock: Lock | null }>({ key: null, lock: null })
  const previous = seen.current
  if (previous.key !== requestKey) {
    const swapped = requestKey !== null &&
      (previous.key !== null || Date.now() - (goneAt.get(slot) ?? -Infinity) < SWAP_WINDOW_MS)
    let lock: Lock | null = null
    if (swapped) {
      lock = { since: Date.now(), armed: false }
      locks.add(lock)
    }
    seen.current = { key: requestKey, lock }
  }

  useEffect(() => {
    if (requestKey === null) return
    return () => markCardGone(slot)
  }, [slot, requestKey])

  return () => {
    const lock = seen.current.lock
    if (!lock) return false
    settle(lock, Date.now())
    return !lock.armed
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
  locked?: () => boolean
  leaveComposerEsc?: boolean
}

type Place = 'panel' | 'composer' | 'body'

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
  return target.closest('input, textarea, select, button, a, summary, [contenteditable="true"], [role="button"], [role="menu"], [role="listbox"]')
    ? null
    : 'body'
}

export function useDockKeys(
  panel: RefObject<HTMLElement | null>,
  onKey: (key: DockKey, event: KeyboardEvent) => boolean,
  options: DockKeyOptions,
): void {
  const latest = useRef({ onKey, options })
  useLayoutEffect(() => {
    latest.current = { onKey, options }
  })

  useEffect(() => {
    const listen = (event: KeyboardEvent) => {
      const { onKey, options } = latest.current
      const element = panel.current
      if (!element || !options.enabled || event.defaultPrevented) return
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (event.isComposing || event.keyCode === 229) return
      const key = keyOf(event)
      if (key === null) return
      if (!(event.target instanceof HTMLElement) || visibleElements('[role="dialog"]').length > 0) return
      const place = placeOf(element, event.target)
      if (place === null) return
      if (place === 'composer') {
        if (key === 'space' || key.startsWith('digit:')) return
        if (key === 'esc' && options.leaveComposerEsc) return
      }
      const control = place === 'panel' ? event.target.closest('button, a, summary') : null
      const native = control !== null && !control.classList.contains('decision-opt')
      const decides = key === 'enter' || key === 'esc' || key === 'space' || key.startsWith('digit:')
      const early = decides && (Date.now() - options.bornAt < DOCK_GUARD_MS || options.locked?.() === true)
      const stop = () => {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
      if (decides && event.repeat && (key === 'enter' || key === 'esc')) {
        if (place === 'panel' || key === 'esc') stop()
        return
      }
      if (early) {
        if (key === 'esc' || (place === 'panel' && (key === 'enter' || key === 'space'))) stop()
        return
      }
      if (native && (key === 'enter' || key === 'space')) return
      if (!onKey(key, event)) return
      stop()
      if (control !== null && (key === 'up' || key === 'down' || key === 'left' || key === 'right')) {
        element.focus({ preventScroll: true })
      }
    }
    window.addEventListener('keydown', listen, true)
    return () => window.removeEventListener('keydown', listen, true)
  }, [panel])
}
