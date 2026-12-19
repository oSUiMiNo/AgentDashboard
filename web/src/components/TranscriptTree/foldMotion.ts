import type { MotionQuiet } from '@/stores/settings'
import type { FlatRow } from '@/stores/transcript'
import { changesOf, getNode } from '@/stores/transcript'
import { foldBudget } from './foldBudget'
import { emptyFoldCounts, foldSummaryParts, toolKindOf } from '@/lib/transcriptFold'

const motion = {
  enter: 208, line: 26, gather: 128, appear: 88, travel: 200, receive: 144, rise: 70, settle: 94,
  light: 120, slide: 112, slideDelay: 90, ghostHeight: 22,
  shift: 'cubic-bezier(.32,.06,.24,1)', out: 'cubic-bezier(.2,.8,.2,1)', in: 'cubic-bezier(.4,0,.2,1)', spring: 'cubic-bezier(.16,1,.3,1)',
}
const flying = new Set<HTMLElement>()

export interface RenderedRow {
  row: FlatRow
  box: HTMLElement
  surface: HTMLElement
  owners: readonly string[]
  foldId?: string
}

export function renderedRows(box: HTMLElement, rows: FlatRow[]) {
  const rendered: RenderedRow[] = []
  for (const el of box.querySelectorAll<HTMLElement>('[data-index][data-row-id]')) {
    const row = rows[Number(el.dataset.index)]
    if (!row || row.id !== el.dataset.rowId) continue
    const surface = el.firstElementChild as HTMLElement
    const binding = row.kind === 'node' || row.kind === 'activity' ? row.fold : undefined
    const owners = row.kind === 'diff-preview' ? [row.ownerId] : binding?.ownerIds ?? []
    const foldId = row.kind === 'diff-preview' ? row.foldId : binding?.foldId
    rendered.push({ row, box: el, surface, owners, foldId })
  }
  return rendered
}

function counts(target?: HTMLElement) {
  const numbers = new Map<string, HTMLElement>()
  if (target) for (const part of target.querySelectorAll<HTMLElement>('[data-fold-count]')) {
    if (part.offsetWidth) numbers.set(part.dataset.foldCount!, part)
  }
  return numbers
}

function slots(target?: HTMLElement) {
  const positions = new Map<string, { el: HTMLElement; left: number }>()
  if (target) for (const el of target.parentElement!.querySelectorAll<HTMLElement>('[data-fold-slot]')) {
    if (el.offsetWidth) positions.set(el.dataset.foldSlot!, { el, left: el.offsetLeft })
  }
  return positions
}

export function summary(card: string, ids: string[]) {
  const tally = emptyFoldCounts()
  let added = 0, removed = 0
  for (const id of ids) {
    const item = getNode(card, id)
    if (!item) continue
    const { node } = item
    const kind = toolKindOf(node) ?? (node.kind === 'thinking' ? 'thinking' : node.kind === 'assistant_text' ? 'remark' : node.kind === 'user_message' ? 'bubble' : 'subagent')
    tally[kind]++
    const patch = changesOf(item)
    if (patch) {
      added += patch.added
      removed += patch.removed
    }
  }
  const parts = foldSummaryParts(tally)
  return { label: parts.map(p => p.count === 1 ? p.text.replace(/ 1$/, '') : p.text).join('・'), added, removed }
}

function center(rect: DOMRect) { return rect.top + rect.height / 2 }

export function foldMotion(card: string, layer: HTMLElement) {
  const budget = foldBudget(layer.ownerDocument)
  const animations = new Set<Animation>()
  let flight: { fold: string; top: number; left: number; ghost: HTMLElement; old: Map<string, string>; positions: ReturnType<typeof slots> } | undefined
  const previous: HTMLElement[] = []
  const lit: HTMLElement[] = []
  let cleanup = Infinity

  function play(element: HTMLElement, id: string, frames: Keyframe[], duration: number, delay = 0, easing = 'linear', persist = false) {
    if (!element.animate) return
    let a: Animation
    try {
      a = element.animate(frames, { duration, delay, easing, fill: persist ? 'both' : 'backwards', id: `fold-${id}` })
    } catch {
      return
    }
    animations.add(a)
    a.onfinish = () => {
      if (!persist) animations.delete(a)
    }
    a.oncancel = () => animations.delete(a)
  }

  function cancelMotion() {
    budget.cancel(layer)
    for (const animation of animations) {
      try { animation.cancel() } catch { continue }
    }
    animations.clear()
    for (const el of previous.splice(0)) el.remove()
    for (const el of lit.splice(0)) delete el.dataset.foldLit
    layer.replaceChildren()
    flying.delete(layer)
    flight = undefined
    cleanup = Infinity
  }

  function enter(element: HTMLElement) {
    if (budget.request(layer, 'lively', performance.now(), motion.enter) !== 'lively') return
    const lines = element.querySelector<HTMLElement>('.diff-preview-lines')
    play(element, 'enter', [
      { transform: 'translateY(8px) scale(.986)', opacity: .25 },
      { transform: 'none', opacity: 1 },
    ], motion.enter, 0, motion.out)
    if (lines) {
      const duration = Math.min(motion.enter, Math.max(80, lines.childElementCount * motion.line))
      play(lines, 'unveil', [
        { clipPath: 'inset(0 0 100% 0 round 4px)' },
        { clipPath: 'inset(0 0 0% 0 round 4px)' },
      ], duration)
    }
  }

  function playGather(rendered: RenderedRow[], ids: string[], quiet: MotionQuiet, now: number) {
    const picked = new Set(ids)
    const rows = rendered.filter(r => r.owners.some(id => picked.has(id)))
    const whole = rows.filter(r => r.owners.every(id => picked.has(id)))
    const source = whole.find(r => r.row.kind === 'diff-preview') ?? whole[0] ?? rows[0]
    if (flight) cancelMotion()
    const rich = source?.foldId && !!layer.animate && flying.size < 3 &&
      budget.request(layer, quiet, now, motion.gather + motion.receive + motion.rise + motion.settle) === 'lively'
    const duration = rich ? motion.gather : quiet === 'still' ? 80 : 100
    const surfaces = rich ? whole.map(r => r.row.kind === 'diff-preview' ? r.surface.getBoundingClientRect() : undefined) : []
    if (rich) {
      const region = layer.getBoundingClientRect()
      const from = surfaces[whole.indexOf(source)] ?? source.box.getBoundingClientRect()
      const fold = source.foldId!
      const target = rendered.find(r => r.row.id === fold)?.box.querySelector<HTMLElement>('[data-fold-target]') ?? undefined
      const old = new Map([...counts(target)].map(([kind, el]) => [kind, el.textContent ?? '']))
      const positions = slots(target)
      const group = rows.filter(r => r.foldId === fold)
      const data = summary(card, ids.filter(id => group.some(r => r.owners.includes(id))))
      const ghost = document.createElement('span')
      ghost.dataset.foldGhost = ''
      const label = document.createElement('span')
      label.textContent = data.label
      ghost.append(label)
      if (data.added || data.removed) {
        ghost.dataset.foldPatch = data.added && data.removed ? 'both' : data.added ? 'insert' : 'delete'
        for (const [text, color] of [[` +${data.added}`, 'text-emerald-400'], [` −${data.removed}`, 'text-red-400']]) {
          const part = document.createElement('span')
          part.className = color
          part.textContent = text
          ghost.append(part)
        }
      }
      const half = motion.ghostHeight / 2
      const top = Math.max(region.top + half, Math.min(region.bottom - half, from.top + Math.min(motion.ghostHeight, from.height / 2)))
      const inset = ('depth' in source.row ? source.row.depth * 18 : 0) + (source.row.kind === 'diff-preview' ? 86 : 54)
      const left = Math.min(region.right - region.width * .65, from.left + inset)
      ghost.style.cssText = `left:${left - region.left}px;top:${top - region.top - half}px`
      layer.append(ghost)
      flying.add(layer)
      flight = { fold, top, left, ghost, old, positions }
      const appear = whole.length ? motion.appear : motion.gather
      play(ghost, 'condense', [
        { transform: `translate(-12px,${Math.min(42, from.height * .4)}px) scale(1.28,.32)`, opacity: 0 },
        { offset: .5, transform: 'translate(-2px,3px) scale(1.06,.88)', opacity: .92 },
        { transform: 'none', opacity: 1 },
      ], appear, motion.gather - appear, whole.length ? motion.out : 'linear', true)
    }
    for (const [index, row] of whole.entries()) {
      const rect = surfaces[index]
      const scale = rect?.height ? Math.min(1, motion.ghostHeight / rect.height) : 1
      const end = rect && flight
        ? `translate(${flight.left - rect.left}px,${flight.top - motion.ghostHeight / 2 - rect.top}px) scale(.16,${scale})`
        : 'translate(46px,-1px) scale(.54,.24)'
      play(row.surface, 'gather', rich ? [
        { opacity: 1, transform: 'none', easing: motion.in },
        { offset: .67, opacity: .7, transform: rect ? 'translate(20px,7px) scale(.72,.44)' : 'translate(16px,-2px) scale(.93,.8)', easing: motion.in },
        { opacity: 0, transform: end },
      ] : [{ opacity: 1 }, { opacity: 0 }], duration, 0, rich || quiet === 'still' ? 'linear' : 'ease-out', true)
    }
    cleanup = now + duration + 500
    return duration
  }

  function playReceipt(rows: RenderedRow[], oldTops: Map<string, number>, fixed?: string) {
    if (!flight) {
      cancelMotion()
      return
    }
    const { ghost, fold, old, left, top, positions } = flight
    const region = layer.getBoundingClientRect()
    const target = rows.find(r => r.row.id === fold)?.box.querySelector<HTMLElement>('[data-fold-target]') ?? undefined
    const current = counts(target)
    const changes = [...current].filter(([key, el]) => el.textContent !== old.get(key))
    const slides = positions.size ? [...slots(target)].flatMap(([key, { el, left }]) => {
      const delta = (positions.get(key)?.left ?? left) - left
      return delta ? [{ el, delta }] : []
    }) : []
    const visible = (x: number, y: number) => x >= Math.max(0, region.left) && x <= Math.min(innerWidth, region.right) &&
      y >= Math.max(0, region.top) && y <= Math.min(innerHeight, region.bottom)
    const limit = target?.querySelector('.fold-summary-full')?.getBoundingClientRect().right ?? region.right
    const kinds = changes.filter(([key]) => key !== 'added' && key !== 'removed')
    const preferred = kinds.find(([key]) => key === 'edited')
    const numberRect = ([key, el]: [string, HTMLElement]) => {
      const rect = (el.querySelector('[data-fold-number]') ?? el).getBoundingClientRect()
      const truncated = el.closest('.fold-summary-full') ? rect.right > limit : false
      return key === 'total' || !truncated ? rect : undefined
    }
    const end = (preferred && numberRect(preferred)) ?? kinds.map(numberRect).find(Boolean) ??
      changes.find(([key]) => key === 'added' || key === 'removed')?.[1].getBoundingClientRect() ?? target?.getBoundingClientRect()
    const dx = end ? end.left - left : 0
    const dy = end ? center(end) - top : 0
    const flip = rows.flatMap(({ row, box, surface }) => {
      const prev = oldTops.get(row.id)
      if (prev === undefined || row.id === fixed) return []
      const delta = prev - box.getBoundingClientRect().top
      return Math.abs(delta) < .5 ? [] : [{ surface, delta }]
    })
    const landing = end && visible(end.left, center(end))
    const far = !landing || !visible(left, top) || Math.abs(dy) > Math.min(180, region.height * .42)
    const footer = layer.parentElement?.querySelector<HTMLElement>('[data-fold-footer]')
    const footerY = oldTops.get('#footer')
    if (footer && footerY !== undefined) {
      const delta = footerY - footer.getBoundingClientRect().top
      if (Math.abs(delta) > .5) flip.push({ surface: footer, delta })
    }
    const numbers = landing ? changes.map(([key, el]) => {
      const prior = old.get(key)
      const number = prior ? el.querySelector<HTMLElement>('[data-fold-number]') ?? el : el
      const receiver = !prior && el.parentElement?.hasAttribute('data-fold-slot') && el.parentElement.dataset.foldSlot === key ? el.parentElement : number
      return { el, prior, number, receiver, x: prior ? number.offsetLeft : 0, y: prior ? number.offsetTop : 0 }
    }) : []
    const up = far ? -32 : Math.min(dy, -14)
    const across = far ? Math.sign(dx) * 16 : dx
    play(ghost, 'travel', [
      { transform: 'none', opacity: 1, easing: motion.in },
      { offset: .7, transform: `translate(${.55 * across + 5}px,${.96 * up}px) scale(.9,.85)`, opacity: .92, easing: motion.out },
      { transform: `translate(${across}px,${far ? up : dy}px) scale(.34,.22)`, opacity: 0 },
    ], motion.travel, 0, 'linear', true)
    for (const { surface, delta } of flip) {
      play(surface, 'shift', [{ transform: `translateY(${delta}px)` }, { transform: 'none' }], motion.travel, 0, motion.shift)
    }
    if (landing) {
      for (const { el, delta } of slides) {
        play(el, 'slide', [{ transform: `translateX(${delta}px)` }, { transform: 'none' }], motion.slide, motion.slideDelay, motion.shift)
      }
      if (target && numbers.length) {
        const light = document.createElement('span')
        light.dataset.foldLight = ''
        light.setAttribute('aria-hidden', 'true')
        light.inert = true
        previous.push(light)
        target.prepend(light)
        play(light, 'highlight', [
          { transform: 'scale(.32,.65)', opacity: 0, easing: motion.out },
          { offset: .35, transform: 'scale(1,1)', opacity: 1, easing: motion.in },
          { transform: 'scale(1.08,.96)', opacity: 0 },
        ], motion.receive + motion.rise + motion.settle - motion.light, motion.light, 'linear', true)
      }
      if (!old.size && target) {
        const placeholder = document.createElement('span')
        placeholder.textContent = '作業の記録'
        placeholder.dataset.foldPrevious = ''
        placeholder.setAttribute('aria-hidden', 'true')
        placeholder.inert = true
        placeholder.className = 'text-fold-muted'
        previous.push(placeholder)
        target.append(placeholder)
        play(placeholder, 'previous', [
          { transform: 'none', opacity: 1 }, { transform: 'translateY(-4px)', opacity: 0 },
        ], motion.rise, motion.receive - 35, motion.out, true)
      }
      for (const { el, prior, number, receiver, x, y } of numbers) {
        if (prior) {
          const before = document.createElement('span')
          before.textContent = number === el ? prior : prior.replace(/.*?([0-9]+)\D*$/, '$1')
          before.dataset.foldPrevious = ''
          if (number === el) before.className = el.className
          before.setAttribute('aria-hidden', 'true')
          before.inert = true
          const holder = number.parentElement!
          before.style.left = `${x}px`
          before.style.top = `${y}px`
          previous.push(before)
          holder.append(before)
          play(before, 'previous', [
            { transform: 'none', opacity: 1 }, { transform: 'translateY(-4px)', opacity: 0 },
          ], motion.rise, motion.receive, motion.out, true)
        }
        lit.push(number)
        number.dataset.foldLit = ''
        play(receiver, 'receive', [
          { transform: 'translateY(6px) scale(.84)', opacity: 0, easing: motion.out },
          { offset: motion.rise / (motion.rise + motion.settle), transform: 'translateY(-1px) scale(1.18)', opacity: 1, easing: motion.spring },
          { transform: 'none', opacity: 1 },
        ], motion.rise + motion.settle, motion.receive)
      }
    }
    cleanup = performance.now() + motion.receive + motion.rise + motion.settle
  }

  return { enter, playGather, playReceipt, cancelMotion, hasFlight: () => !!flight, deadline: () => cleanup }
}
