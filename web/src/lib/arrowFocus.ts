const SCOPE = '[data-arrows], [role="dialog"]'

const FOCUSABLE =
  'a[href], button, summary, input, select, textarea, [role="button"], [role="radio"], [role="checkbox"], [role="option"], [role="tab"], [role="treeitem"], [tabindex]'
const LEAVES_BY_UP_DOWN = '[data-arrows-out]'
const OWN_ARROWS =
  'input:not([type="checkbox"]):not([type="button"]), textarea, select, [contenteditable="true"], [role="slider"], [role="separator"], [role="menuitem"], [role="tab"], [role="textbox"]'
const AHEAD_PX = 2
const SIDE_WEIGHT = 2
const SCROLL_FIRST = 0.6

export type Arrow = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight'

export interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

const gapOf = (a: number, b: number, c: number, d: number) => Math.max(0, c - b, a - d)

function costOf(from: Box, to: Box, key: Arrow): number | null {
  const beside = gapOf(from.left, from.right, to.left, to.right)
  const above = gapOf(from.top, from.bottom, to.top, to.bottom)
  switch (key) {
    case 'ArrowLeft':
      return to.right <= from.left + AHEAD_PX && above === 0 ? from.left - to.right : null
    case 'ArrowRight':
      return to.left >= from.right - AHEAD_PX && above === 0 ? to.left - from.right : null
    case 'ArrowUp':
      return to.bottom <= from.top + AHEAD_PX ? from.top - to.bottom + beside * SIDE_WEIGHT : null
    case 'ArrowDown':
      return to.top >= from.bottom - AHEAD_PX ? to.top - from.bottom + beside * SIDE_WEIGHT : null
  }
}

export function nearestInDirection(from: Box, boxes: readonly Box[], key: Arrow): number {
  let best = -1
  let least = Infinity
  boxes.forEach((box, at) => {
    const cost = costOf(from, box, key)
    if (cost === null || cost >= least) return
    least = cost
    best = at
  })
  return best
}

function reachable(element: HTMLElement): boolean {
  if (element.matches(':disabled, [aria-disabled="true"]') || element.closest('[inert], [hidden]')) return false
  if (element.tabIndex < 0 && !element.matches('[role="radio"], [role="option"], [role="treeitem"]')) return false
  const box = element.getBoundingClientRect()
  return box.width > 0 && box.height > 0 && element.checkVisibility?.({ visibilityProperty: true }) !== false
}

export function moveFocusByArrow(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return false
  if (!/^Arrow(Up|Down|Left|Right)$/u.test(event.key)) return false
  const from = event.target
  if (!(from instanceof HTMLElement)) return false
  const leaving = from.matches(LEAVES_BY_UP_DOWN) && /Up|Down/u.test(event.key)
  if (from.matches(OWN_ARROWS) && !leaving) return false
  const scope = from.closest<HTMLElement>(SCOPE)
  if (!scope) return false
  const key = event.key as Arrow
  const all = [...scope.querySelectorAll<HTMLElement>(scope.dataset.arrows || FOCUSABLE)].filter(
    (element) => element !== from && !element.contains(from) && element.closest(SCOPE) === scope && reachable(element),
  )
  const inside = all.filter((element) => from.contains(element))
  if (inside.length > 0) {
    if (from !== scope && (key === 'ArrowUp' || key === 'ArrowLeft')) return false
    event.preventDefault()
    ;(key === 'ArrowUp' || key === 'ArrowLeft' ? inside.at(-1)! : inside[0]).focus()
    return true
  }
  const others = all
  const at = nearestInDirection(from.getBoundingClientRect(), others.map((element) => element.getBoundingClientRect()), key)
  if (at < 0) return false
  const target = others[at]
  const view = scope.getBoundingClientRect()
  const box = target.getBoundingClientRect()
  const past = Math.max(box.top - view.bottom, view.top - box.bottom)
  if (past > view.height * SCROLL_FIRST) return false
  event.preventDefault()
  target.focus()
  const group = target.closest('[role="radiogroup"]')
  if (target.matches('[role="radio"]') && group !== null && group === from.closest('[role="radiogroup"]')) target.click()
  return true
}

const TREE_ROW = '[data-testid="folder-entry"]'

export function moveInTree(tree: HTMLElement, event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return false
  const row = event.target
  if (!(row instanceof HTMLElement) || !row.matches(TREE_ROW)) return false
  const rows = [...tree.querySelectorAll<HTMLElement>(TREE_ROW)].filter((element) => !element.matches(':disabled'))
  const at = rows.indexOf(row)
  const opened = row.getAttribute('aria-expanded')
  const parent = () => row.closest('li')?.parentElement?.closest('li')?.querySelector<HTMLElement>(TREE_ROW)
  const go = (target: HTMLElement | null | undefined) => {
    event.preventDefault()
    target?.focus()
    return true
  }
  switch (event.key) {
    case 'ArrowDown':
      return go(rows[at + 1])
    case 'ArrowUp':
      return go(rows[at - 1])
    case ' ':
      if (!row.matches('a')) return false
      row.click()
      return go(null)
    case 'Home':
      return go(rows[0])
    case 'End':
      return go(rows.at(-1))
    case 'ArrowRight':
      if (opened === 'true') return go(rows[at + 1])
      if (opened === 'false') row.click()
      return go(null)
    case 'ArrowLeft':
      if (opened === 'true') row.click()
      return go(opened === 'true' ? null : parent())
    default:
      return false
  }
}

export function installArrowFocus(root: Document = document): () => void {
  root.addEventListener('keydown', moveFocusByArrow)
  return () => root.removeEventListener('keydown', moveFocusByArrow)
}
