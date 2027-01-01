import { useCallback, useLayoutEffect, useReducer, useRef, type RefObject } from 'react'
import type { Virtualizer } from '@tanstack/react-virtual'
import { cancelFiling, dueAt, limitReady, setBlocker, startFiling } from '@/lib/foldReveal'
import { outerIndexOf, visibleRangeOf, type OuterItem } from '@/lib/foldBody'
import { SETTLE_FRAME_LIMIT, settled } from '@/lib/tailAnchor'
import { registerFoldViewport, scheduleNearestDeadline, type FoldChange } from '@/stores/foldScheduler'
import { commitFoldBatch, foldEpoch, resumeTranscriptView, transcriptRows, type FlatRow } from '@/stores/transcript'
import { useSettingsStore, type MotionQuiet } from '@/stores/settings'
import { foldMotion, renderedRows, type RenderedRow } from './foldMotion'

interface Options {
  cardId: string
  scrollRef: RefObject<HTMLDivElement | null>
  rows: FlatRow[]
  items: readonly OuterItem[]
  virtualizer: Virtualizer<HTMLDivElement, Element>
  suppressed: boolean
  updateTail: () => void
  resetManual: () => void
  placed: RefObject<boolean>
  atEnd: RefObject<boolean>
}

interface Anchor {
  change: FoldChange
  tail: boolean
  old: Map<string, number>
  visible: string[]
}

const place = (event: PointerEvent) => `${event.clientX},${event.clientY}`
// 吹き出しの上下の間は行の器が余白として持つ。そこに当たっている間は、どの行にも触れていない
const rowAt = (at: Element | null) => at?.matches('[data-row-id], [data-fold-motion]') ? null : at?.closest('[data-row-id]') ?? null

function touched(row: HTMLElement, at: Element | null) {
  if (!at || !row.contains(at)) return false
  const bubble = row.querySelector('.speech-bubble')
  return !bubble || at === bubble || !at.contains(bubble)
}

function viewport(box: HTMLElement, layer: HTMLElement, options: Pick<Options, 'cardId' | 'virtualizer' | 'updateTail' | 'resetManual'>) {
  let quiet: MotionQuiet = 'lively'
  const { cardId, virtualizer, updateTail, resetManual } = options
  const motion = foldMotion(cardId, layer)
  const reduce = matchMedia('(prefers-reduced-motion: reduce)')
  const forced = matchMedia('(forced-colors: active)')
  const mode = () => reduce.matches || forced.matches ? 'still' : quiet
  const doc = box.ownerDocument
  let rendered: RenderedRow[] = []
  let rows: FlatRow[] = []
  let items: readonly OuterItem[] = []
  let suppressed = false
  let navigating = false
  let idleAt = Infinity
  let pageHidden = false
  let disposed = false
  let outside = false
  let deferred = false
  let fresh = true
  let veiled = false
  let atEnd: RefObject<boolean> | undefined
  let returning = false
  let anchor: Anchor | undefined
  let frame = 0
  let revision = 0
  let expectedScroll = -1
  let previousWidth = 0
  let inset = -1
  let local: IntersectionObserver | undefined
  let screen: IntersectionObserver | undefined
  const observed = new Set<HTMLElement>()
  const localVisible = new Set<Element>()
  const screenVisible = new Set<Element>()
  const touches = new Map<number, Element>()
  let pointer: Element | null = null
  let spot = ''
  const current = () => foldEpoch(cardId)
  const busy = () => navigating || suppressed
  const concealed = () => !!box.closest('[hidden],[inert],.hidden') || box.checkVisibility?.({ visibilityProperty: true }) === false
  const disabled = () => pageHidden || doc.hidden || concealed()

  function abortFiling() {
    const now = performance.now()
    for (const e of current()?.entries.values() ?? []) cancelFiling(e, now)
    motion.cancelMotion()
  }

  function lapseFiling() {
    const now = performance.now()
    for (const e of current()?.entries.values() ?? []) {
      if (e.phase !== 'filing') continue
      cancelFiling(e, now)
      e.remainingMs = 0
    }
    motion.cancelMotion()
  }

  function forgetPointer() {
    touches.clear()
    pointer = null
  }

  function back(change: () => void) {
    returning = true
    try {
      change()
    } finally {
      returning = false
    }
  }

  function settle(now = performance.now()) {
    const r = current()
    if (!r || concealed()) return false
    const ids = [...r.entries].filter(([, e]) => dueAt(e) <= now).map(([id]) => id)
    if (!ids.length) return false
    back(() => commitFoldBatch(cardId, r.epoch, ids, 'expired'))
    return true
  }

  function catchUp(placed: boolean) {
    const stale = transcriptRows(cardId) !== rows
    rendered = renderedRows(box, rows)
    const folded = settle()
    if (!folded && stale) back(() => resumeTranscriptView(cardId))
    if (!placed) anchor = undefined
    return folded || stale
  }

  function reset() {
    watch(false)
    revision = 0
    deferred = false
    rows = []
    cancelAnimationFrame(frame)
    frame = 0
    expectedScroll = -1
    anchor = undefined
    navigating = false
    idleAt = Infinity
    forgetPointer()
    resetManual()
    lapseFiling()
    const now = performance.now()
    for (const entry of current()?.entries.values() ?? []) {
      for (const touch of ['pointer', 'focus', 'selection'] as const) setBlocker(entry, touch, false, now)
    }
    local?.disconnect()
    screen?.disconnect()
    local = screen = undefined
    observed.clear()
    localVisible.clear()
    screenVisible.clear()
    rendered = []
  }

  function deadline() {
    let due = Math.min(idleAt, motion.deadline())
    if (busy() || concealed()) return due
    let filing = Infinity
    for (const entry of current()?.entries.values() ?? []) {
      if (entry.phase === 'filing') filing = Math.min(filing, dueAt(entry))
      else due = Math.min(due, dueAt(entry))
    }
    if (Number.isFinite(filing)) return filing
    return due
  }

  function before(change: FoldChange) {
    revision = change.revision
    if (outside && change.reason === 'expired') deferred = false
    if (outside && rows.length && (change.reason === 'append' || change.reason === 'overflow')) {
      deferred = true
      anchor = undefined
      cancelAnimationFrame(frame)
      frame = 0
      return
    }
    if (change.reason === 'manual') {
      abortFiling()
      anchor = undefined
      cancelAnimationFrame(frame)
      return
    }
    if (!box.clientHeight || concealed()) {
      if (change.reason === 'timeout') motion.cancelMotion()
      return
    }
    const tail = !suppressed && ((returning && !!atEnd?.current) || box.scrollHeight - box.scrollTop - box.clientHeight <= 80)
    if (tail && (change.reason !== 'timeout' || !motion.hasFlight())) {
      anchor = { change, tail, old: new Map(), visible: [] }
      return
    }
    const rect = layer.getBoundingClientRect()
    const old = new Map<string, number>()
    const visible: string[] = []
    for (const { row, box: element } of rendered.length ? rendered : renderedRows(box, rows)) {
      const b = element.getBoundingClientRect()
      if (b.bottom <= rect.top || b.top >= rect.bottom) continue
      const inner = !!element.closest('[data-fold-scroll]')
      const range = visibleRangeOf(element, -Infinity, Infinity)
      if (b.bottom <= range.top || b.top >= range.bottom) continue
      old.set(row.id, b.top - rect.top)
      // 開いた畳み・面の中の行は、中の箱が自分で位置を保つ。外を送る目印には使わない
      if (!inner) visible.push(row.id)
    }
    const footer = box.querySelector<HTMLElement>('[data-fold-footer]')
    if (footer) old.set('#footer', footer.getBoundingClientRect().top - rect.top)
    anchor = { change, tail, old, visible }
  }

  function restore(saved: Anchor) {
    const { change, tail, old, visible } = saved
    const fixed = tail ? undefined : visible.find(id => rendered.some(r => r.row.id === id) || rows.some(row => row.id === id))
    let previousHeight = -1, rounds = 0, stable = 0
    cancelAnimationFrame(frame)
    function align() {
      frame = 0
      if (disposed || revision !== change.revision || current()?.epoch !== change.epoch || busy() || concealed()) return
      if (tail) {
        if (Math.abs(box.scrollHeight - box.clientHeight - box.scrollTop) > 1) {
          virtualizer.scrollToEnd({ behavior: 'auto' })
          if (Math.abs(box.scrollHeight - box.clientHeight - box.scrollTop) > 1) box.scrollTop = box.scrollHeight
        }
      } else if (fixed) {
        const rect = layer.getBoundingClientRect()
        const found = rendered.find(({ row }) => row.id === fixed)
        if (found?.box.isConnected) {
          const delta = found.box.getBoundingClientRect().top - rect.top - old.get(fixed)!
          if (Math.abs(delta) > .5) box.scrollTop += delta
        } else if (!rounds) {
          const index = rows.findIndex(row => row.id === fixed)
          const offset = index >= 0 ? virtualizer.getOffsetForIndex(outerIndexOf(items, index), 'start') : undefined
          if (offset) box.scrollTop = offset[0] - old.get(fixed)!
        }
      }
      expectedScroll = box.scrollTop
      updateTail()
      const height = box.scrollHeight
      stable = settled(previousHeight, height, rounds, SETTLE_FRAME_LIMIT) ? stable + 1 : 0
      if (stable >= 2 || rounds >= SETTLE_FRAME_LIMIT) {
        if (!current()?.entries.size) rendered = []
        frame = 0
        return
      }
      previousHeight = height
      rounds++
      frame = requestAnimationFrame(align)
    }
    align()
    if (change.reason === 'timeout') {
      if (!motion.hasFlight()) return motion.cancelMotion()
      const top = layer.getBoundingClientRect().top
      motion.playReceipt(rendered, new Map([...old].map(([id, y]) => [id, y + top])), fixed)
    }
  }

  function observe() {
    const entries = current()?.entries
    const relevant = rendered.filter(row => row.owners.some(id => {
      const e = entries?.get(id)
      return e && (e.phase !== 'held' || !e.entered) && (!e.diff || row.row.kind === 'diff-preview')
    }))
    const next = new Set(relevant.map(row => row.box))
    for (const el of observed) if (!next.has(el)) {
      observed.delete(el)
      localVisible.delete(el)
      screenVisible.delete(el)
      local?.unobserve(el)
      screen?.unobserve(el)
    }
    if (!next.size) {
      local?.disconnect()
      screen?.disconnect()
      local = screen = undefined
      return
    }
    const margin = Math.round(parseFloat(getComputedStyle(box).paddingBottom) || 0)
    if (!local || margin !== inset) {
      local?.disconnect()
      screen?.disconnect()
      observed.clear()
      localVisible.clear()
      screenVisible.clear()
      inset = margin
      const changed = (visible: Set<Element>) => (list: IntersectionObserverEntry[], observer: IntersectionObserver) => {
        if (disposed || (observer !== local && observer !== screen)) return
        for (const hit of list) {
          if (!(hit.target instanceof HTMLElement) || !observed.has(hit.target)) continue
          if (hit.isIntersecting && hit.intersectionRect.height > 0 && hit.intersectionRect.width > 0) visible.add(hit.target)
          else visible.delete(hit.target)
        }
        check()
      }
      local = new IntersectionObserver(changed(localVisible), { root: box, rootMargin: `0px 0px -${inset}px 0px`, threshold: [0, .001] })
      screen = new IntersectionObserver(changed(screenVisible), { threshold: [0, .001] })
    }
    for (const el of next) if (!observed.has(el)) {
      observed.add(el)
      local.observe(el)
      screen!.observe(el)
    }
  }

  const shown = new Set<string>()

  function check(now = performance.now()) {
    if (disposed) return
    shown.clear()
    if (concealed()) veiled = true
    else if (veiled) {
      veiled = false
      settle(now)
    }
    const r = current()
    if (!r || !r.entries.size) {
      if (motion.deadline() !== Infinity && disabled()) motion.cancelMotion()
      if (motion.deadline() === Infinity) watch(false)
      scheduleNearestDeadline()
      return
    }
    const hidden = outside || disabled()
    const rect = layer.getBoundingClientRect()
    const selection = doc.getSelection()
    const ranges = selection && !selection.isCollapsed ? Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i)) : []
    let cancel = false
    const entering = new Set<HTMLElement>()
    for (const [id, entry] of r.entries) {
      if (entry.phase === 'held' && entry.entered) continue
      const own = rendered.filter(row => row.owners.includes(id))
      const main = own.find(({ row }) => !entry.diff || row.kind === 'diff-preview')
      let visible = false
      if (!hidden && main && main.box.isConnected && localVisible.has(main.box) && screenVisible.has(main.box)) {
        const b = main.box.getBoundingClientRect()
        visible = Math.min(b.bottom, rect.bottom, innerHeight) > Math.max(b.top, rect.top, 0) &&
          Math.min(b.right, rect.right, innerWidth) > Math.max(b.left, rect.left, 0)
      }
      if (visible) shown.add(id)
      if (entry.phase === 'held') {
        if (visible) entry.entered = true
        continue
      }
      const filing = entry.phase === 'filing'
      setBlocker(entry, 'focus', own.some(row => row.box.contains(doc.activeElement)), now)
      setBlocker(entry, 'selection', own.some(row => ranges.some(range => range.intersectsNode(row.box))), now)
      setBlocker(entry, 'pointer', own.some(row => touched(row.box, pointer) || [...touches.values()].some(el => row.box.contains(el))), now)
      if (own.length) setBlocker(entry, 'detail', own.some(({ row }) =>
        row.kind === 'activity' ? row.expanded : row.kind === 'diff-preview' ? row.expanded :
          row.kind === 'node' && (row.expanded || row.bodyOpen || row.rawOpen || row.commandOpen)), now)
      if (filing && entry.phase !== 'filing') cancel = true
      if (visible && main && !entry.entered) {
        entry.entered = true
        if (mode() === 'lively') entering.add(main.surface)
      }
    }
    if (hidden && motion.deadline() !== Infinity) lapseFiling()
    else if (cancel) abortFiling()
    for (const el of entering) motion.enter(el)
    if (!busy()) commitFoldBatch(cardId, r.epoch, limitReady(r.entries), 'overflow')
    scheduleNearestDeadline()
  }

  function tick(now: number) {
    if (now >= idleAt) {
      idleAt = Infinity
      navigating = false
    }
    if (now >= motion.deadline()) motion.cancelMotion()
    check(now)
    const r = current()
    if (!r || busy() || concealed()) return
    const due = [...r.entries].filter(([, e]) => dueAt(e) <= now)
    const done = due.filter(([, e]) => e.phase === 'filing').map(([id]) => id)
    if (done.length) {
      commitFoldBatch(cardId, r.epoch, done, 'timeout')
      return
    }
    const ids = due.map(([id]) => id)
    if (!ids.length) return
    const unseen = ids.filter(id => !shown.has(id))
    if (unseen.length) {
      commitFoldBatch(cardId, r.epoch, unseen, 'expired')
      return
    }
    const duration = motion.playGather(rendered, ids, mode(), now)
    for (const [, entry] of due) startFiling(entry, now, duration)
  }

  function sync(next: Options, nextQuiet: MotionQuiet): boolean {
    if (quiet !== nextQuiet) {
      quiet = nextQuiet
      abortFiling()
    }
    suppressed = next.suppressed
    atEnd = next.atEnd
    rows = next.rows
    items = next.items
    if (fresh) {
      fresh = false
      if (catchUp(next.placed.current)) return true
    }
    if (anchor || current()?.entries.size || rendered.length || observed.size) {
      if (current()?.entries.size) watch(true)
      rendered = renderedRows(box, rows)
      if (anchor) {
        const saved = anchor
        anchor = undefined
        if (current()?.epoch === saved.change.epoch && revision === saved.change.revision) restore(saved)
      }
      observe()
      check()
      if (!current()?.entries.size && !frame) rendered = []
    }
    return false
  }

  function rescan() {
    if (!current()?.entries.size && !rendered.length && !observed.size) return
    rendered = renderedRows(box, rows)
    observe()
    check()
    if (!current()?.entries.size && !frame) rendered = []
  }

  function scroll() {
    if (Math.abs(expectedScroll - box.scrollTop) < .5 || frame) return
    if (!navigating && box.scrollHeight - box.clientHeight - box.scrollTop <= 1) return
    interrupt()
  }
  function interrupt() {
    if (!current()?.entries.size && !frame && !anchor && motion.deadline() === Infinity) return
    expectedScroll = -1
    cancelAnimationFrame(frame)
    frame = 0
    anchor = undefined
    navigating = true
    idleAt = performance.now() + 150
    abortFiling()
    check()
  }
  function changeMode() { abortFiling(); check() }
  function hide() { pageHidden = true; forgetPointer(); lapseFiling(); check() }
  function show() { pageHidden = false; settle(); observe(); check() }
  function visibility() { if (doc.hidden) hide(); else show() }
  function update() { check() }
  function pointerChange(event: PointerEvent) {
    if (event.pointerType === 'touch') {
      if (event.type === 'pointerdown' && event.target instanceof Element) touches.set(event.pointerId, event.target)
      else if (event.type === 'pointerup' || event.type === 'pointercancel') touches.delete(event.pointerId)
      else return
    } else {
      const to = event.type === 'pointerout' ? event.relatedTarget : event.target
      const at = to instanceof Element && box.contains(to) ? to : null
      const slid = (event.type === 'pointerover' || event.type === 'pointerout') && (!spot || spot === place(event))
      pointer = !slid || (pointer && at && rowAt(pointer) === rowAt(at)) ? at : null
    }
    check()
  }
  function pointerMove(event: PointerEvent) {
    if (event.pointerType === 'touch' || spot === place(event)) return
    spot = place(event)
    const at = event.target instanceof Element && box.contains(event.target) ? event.target : null
    if (at === pointer) return
    pointer = at
    check()
  }
  const resize = new ResizeObserver(() => {
    if (disposed) return
    if (previousWidth && previousWidth !== box.clientWidth) abortFiling()
    previousWidth = box.clientWidth
    if (current()?.entries.size) { observe(); check() }
  })
  const visibilityWatch = new MutationObserver(() => {
    if (current()?.entries.size) observe()
    check()
  })
  let watching = false
  function watch(active: boolean) {
    if (active === watching) return
    watching = active
    if (!active) {
      resize.disconnect()
      visibilityWatch.disconnect()
      doc.removeEventListener('selectionchange', update)
      return
    }
    doc.addEventListener('selectionchange', update)
    resize.observe(layer)
    for (let parent = box.parentElement; parent && parent !== doc.body; parent = parent.parentElement) {
      visibilityWatch.observe(parent, { attributes: true, attributeFilter: ['inert', 'hidden', 'class'] })
    }
  }
  const events = new AbortController()
  const opts = { signal: events.signal, passive: true }
  doc.addEventListener('visibilitychange', visibility, opts)
  doc.addEventListener('pointermove', pointerMove, opts)
  window.addEventListener('pagehide', hide, opts)
  window.addEventListener('pageshow', show, opts)
  reduce.addEventListener('change', changeMode, opts)
  forced.addEventListener('change', changeMode, opts)
  box.addEventListener('scroll', scroll, opts)
  box.addEventListener('wheel', interrupt, opts)
  box.addEventListener('keydown', interrupt, opts)
  box.addEventListener('pointerdown', () => { if (frame) interrupt() }, opts)
  box.addEventListener('touchmove', interrupt, opts)
  box.addEventListener('focusin', update, opts)
  box.addEventListener('focusout', () => queueMicrotask(update), opts)
  for (const name of ['pointerover', 'pointerout', 'pointerdown', 'pointerup', 'pointercancel'] as const) box.addEventListener(name, pointerChange, opts)
  const pane = box.closest('[data-rail-pane]') && new IntersectionObserver(hits => {
    const hit = hits.at(-1)
    if (disposed || !hit) return
    const away = hit.boundingClientRect.width > 0 && hit.intersectionRect.width <= 0
    if (outside === away) return
    outside = away
    if (outside) {
      lapseFiling()
      check()
      return
    }
    const behind = deferred
    deferred = false
    const folded = settle()
    if (behind) resumeTranscriptView(cardId)
    else if (!folded) check()
  }, { threshold: [0, .001] })
  pane?.observe(box)
  const unregister = registerFoldViewport(cardId, {
    before, reset, tick, deadline, busy, deferredRows: () => deferred ? rows : undefined,
  })
  return {
    sync,
    rescan,
    dispose() {
      disposed = true
      pane?.disconnect()
      events.abort()
      watch(false)
      unregister()
    },
  }
}

export function useFoldReveal(options: Options) {
  const { cardId, scrollRef, virtualizer, updateTail, resetManual } = options
  const quiet = useSettingsStore(s => s.settings.motion_quiet)
  const layer = useRef<HTMLDivElement>(null)
  const view = useRef<ReturnType<typeof viewport> | null>(null)
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  useLayoutEffect(() => {
    if (!scrollRef.current || !layer.current) return
    const instance = viewport(scrollRef.current, layer.current, { cardId, virtualizer, updateTail, resetManual })
    view.current = instance
    return () => { instance.dispose(); view.current = null }
  }, [cardId, scrollRef, virtualizer, updateTail, resetManual])
  useLayoutEffect(() => { if (view.current?.sync(options, quiet)) redraw() })
  const rescan = useCallback(() => view.current?.rescan(), [])
  return { layer, quiet, rescan }
}
