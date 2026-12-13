import type { MotionQuiet } from '@/stores/settings'
import type { FlatRow } from '@/stores/transcript'
import { changesOf, getNode } from '@/stores/transcript'
import { foldBudget } from './foldBudget'
import { emptyFoldCounts, foldSummaryParts, toolKindOf } from '@/lib/transcriptFold'

const motion = {
  enter: 160, gather: 96, appear: 48, travel: 192, receive: 152, rise: 60, settle: 96,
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

function summary(card: string, ids: string[]) {
  const tally = emptyFoldCounts()
  let added = 0, removed = 0
  for (const id of ids) {
    const item = getNode(card, id)
    if (!item) continue
    const { node } = item
    const kind = toolKindOf(node) ?? (node.kind === 'thinking' ? 'thinking' : 'subagent')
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
  let flight: { fold: string; top: number; left: number; oldTop?: number; ghost: HTMLElement; old: Map<string, string> } | undefined
  const previous: HTMLElement[] = []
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
    layer.replaceChildren()
    flying.delete(layer)
    flight = undefined
    cleanup = Infinity
  }

  function enter(element: HTMLElement) {
    if (budget.request(layer, 'lively', performance.now(), motion.enter) !== 'lively') return
    play(element, 'enter', [
      { transform: 'translateY(5px) scale(.994)', opacity: .55 },
      { transform: 'none', opacity: 1 },
    ], motion.enter, 0, motion.out)
  }

  function playGather(rendered: RenderedRow[], ids: string[], quiet: MotionQuiet, now: number) {
    const picked = new Set(ids)
    const rows = rendered.filter(r => r.owners.some(id => picked.has(id)))
    const source = rows.find(r => r.owners.every(id => picked.has(id))) ?? rows[0]
    if (flight) cancelMotion()
    const rich = source?.foldId && !!layer.animate && flying.size < 3 &&
      budget.request(layer, quiet, now, motion.gather + motion.receive + motion.rise + motion.settle) === 'lively'
    const duration = rich ? motion.gather : quiet === 'still' ? 80 : 100
    if (rich) {
      const region = layer.getBoundingClientRect()
      const from = source.box.getBoundingClientRect()
      const fold = source.foldId!
      const target = rendered.find(r => r.row.id === fold)?.box.querySelector<HTMLElement>('[data-fold-target]') ?? undefined
      const old = new Map([...counts(target)].map(([kind, el]) => [kind, el.textContent ?? '']))
      const oldTop = target && center(target.getBoundingClientRect())
      const group = rows.filter(r => r.foldId === fold)
      const data = summary(card, ids.filter(id => group.some(r => r.owners.includes(id))))
      const ghost = document.createElement('span')
      ghost.dataset.foldGhost = ''
      ghost.textContent = data.label
      if (data.added || data.removed) {
        for (const [text, color] of [[` +${data.added}`, 'text-emerald-400'], [` −${data.removed}`, 'text-red-400']]) {
          const part = document.createElement('span')
          part.className = color
          part.textContent = text
          ghost.append(part)
        }
      }
      const top = Math.max(region.top + 10, Math.min(region.bottom - 10, from.top + 13))
      const left = from.left + 7 + ('depth' in source.row ? source.row.depth * 18 : 0)
      ghost.style.cssText = `left:${left - region.left}px;top:${top - region.top - 10}px`
      layer.append(ghost)
      flying.add(layer)
      flight = { fold, top, left, oldTop, ghost, old }
      play(ghost, 'condense', [
        { transform: 'translateY(3px) scale(.96)', opacity: 0 },
        { transform: 'none', opacity: .96 },
      ], motion.appear, motion.gather - motion.appear, motion.out, true)
    }
    for (const row of rows) {
      if (!row.owners.every(id => picked.has(id))) continue
      play(row.surface, 'gather', rich ? [
        { opacity: 1, transform: 'none' },
        { opacity: 0, transform: 'translate(5px,-5px) scale(.985,.94)' },
      ] : [{ opacity: 1 }, { opacity: 0 }], duration, 0, rich ? motion.in : quiet === 'still' ? 'linear' : 'ease-out', true)
    }
    cleanup = now + duration + 500
    return duration
  }

  function playReceipt(rows: RenderedRow[], oldTops: Map<string, number>, fixed?: string) {
    if (!flight) {
      cancelMotion()
      return
    }
    const { ghost, fold, old, left, top, oldTop } = flight
    const region = layer.getBoundingClientRect()
    const target = rows.find(r => r.row.id === fold)?.box.querySelector<HTMLElement>('[data-fold-target]') ?? undefined
    const current = counts(target)
    const changes = [...current].filter(([key, el]) => el.textContent !== old.get(key))
    const visible = (y?: number) => y !== undefined && y >= region.top && y <= region.bottom
    const point = changes.find(([, el]) => {
      const right = el.getBoundingClientRect().right
      return right <= (el.closest('.fold-summary-full') ?? layer).getBoundingClientRect().right
    })?.[1] ?? target
    const end = point?.getBoundingClientRect()
    const dx = end ? end.left - left : 0
    const dy = end ? center(end) - top : 0
    const flip = rows.flatMap(({ row, box, surface }) => {
      const prev = oldTops.get(row.id)
      if (prev === undefined || row.id === fixed) return []
      const delta = prev - box.getBoundingClientRect().top
      return Math.abs(delta) < .5 ? [] : [{ surface, delta }]
    })
    const far = !end || !visible(oldTop) || !visible(center(end)) || Math.hypot(dx, dy) > Math.min(180, region.height * .42)
    const footer = layer.parentElement?.querySelector<HTMLElement>('[data-fold-footer]')
    const footerY = oldTops.get('#footer')
    if (footer && footerY !== undefined) {
      const delta = footerY - footer.getBoundingClientRect().top
      if (Math.abs(delta) > .5) flip.push({ surface: footer, delta })
    }
    const numbers = end && visible(center(end)) ? changes.map(([key, el]) => {
      const prior = old.get(key)
      const number = prior ? el.querySelector<HTMLElement>('[data-fold-number]') ?? el : el
      return { el, prior, number, x: prior ? number.offsetLeft : 0, y: prior ? number.offsetTop : 0 }
    }) : []
    const inward = dy > -12
    play(ghost, 'travel', far ? [
      { transform: 'none', opacity: .96 },
      { transform: 'translateY(-12px) scale(.88)', opacity: 0 },
    ] : [
      { transform: 'none', opacity: .96, easing: motion.in },
      { offset: .55, transform: `translate(${.46 * dx + 6}px,${inward ? -12 : .41 * dy}px) scale(.89)`, opacity: .76, easing: motion.out },
      { transform: `translate(${dx}px,${dy}px) scale(.62)`, opacity: 0 },
    ], far ? 160 : motion.travel, 0, far ? motion.out : 'linear', true)
    for (const { surface, delta } of flip) {
      play(surface, 'shift', [{ transform: `translateY(${delta}px)` }, { transform: 'none' }], motion.travel, 0, motion.shift)
    }
    if (end && visible(center(end))) {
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
      for (const { el, prior, number, x, y } of numbers) {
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
        play(number, 'receive', [
          { transform: 'translateY(5px) scale(.95)', opacity: 0, easing: motion.out },
          { offset: motion.rise / (motion.rise + motion.settle), transform: 'translateY(-1px) scale(1.055)', opacity: 1, easing: motion.spring },
          { transform: 'none', opacity: 1 },
        ], motion.rise + motion.settle, motion.receive)
      }
    }
    cleanup = performance.now() + motion.receive + motion.rise + motion.settle + 20
  }

  return { enter, playGather, playReceipt, cancelMotion, hasFlight: () => !!flight, deadline: () => cleanup }
}
