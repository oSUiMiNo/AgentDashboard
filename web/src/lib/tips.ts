import { isReordering } from '@/stores/reordering'

/**
 * マウスを載せた時の説明（共通の吹き出し）。`main.tsx` で1回だけ据える。
 *
 * | 属性 | 出る物 |
 * |---|---|
 * | `data-tip="文"` | その文 |
 * | `data-tip-keys="Ctrl+F"` | 名前の右に、キーの組を薄く添える（`data-tip` と一緒に使う） |
 * | `data-tip-focus="並べ替え：…"` | **キーで移った時だけ**、下の段に添えるキーの案内。マウスでは出さない（読む物を増やさない） |
 * | `data-tip-cut="全文"` | 名前が切れている時だけ、全文。値を空にすると、その箱の字を使う |
 *
 * **ブラウザ任せの `title` は使わない**（2026-12-28 の利用者の指定）。画面の JSX に `title` を足すと
 * `tips.guard.test.ts` で落ちる。
 */
const GAP = 8
const EDGE = 8
const WAIT = 300
const CHECK = 150
const TIP = '[data-tip], [data-tip-cut], [data-tip-focus]'
const TYPES = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'
const ID = 'app-tip'

type By = 'pointer' | 'focus'

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(value, high))
const elementOf = (target: EventTarget | null) => (target instanceof Element ? target : null)
const tipOf = (target: EventTarget | null) => elementOf(target)?.closest(TIP) ?? null

const isCut = (element: Element) =>
  element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight + 1

export function tipTextOf(element: Element): string {
  const whole = element.getAttribute('data-tip-cut')
  if (whole !== null && isCut(element)) return whole || (element.textContent ?? '').trim()
  return element.getAttribute('data-tip') ?? ''
}

/** 正式な名前。画面に出ている字と同じなら、言い直さない */
export const tipFormal = (formal: string, seen: string) => (formal === seen ? undefined : formal)

/** 長い文の頭だけ。吹き出しは短い物を読む所なので、全文は元の画面で読む */
export function tipExcerpt(text: string, limit = 120): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > limit ? `${line.slice(0, limit)}…` : line
}

const wanted = (element: Element, text: string, how: By) =>
  text !== '' || (how === 'focus' && element.hasAttribute('data-tip-focus'))

function small(tag: 'kbd' | 'p', text: string): HTMLElement {
  const shown = document.createElement(tag)
  shown.textContent = text
  return shown
}

function gone(element: Element): boolean {
  if (!element.isConnected) return true
  return element.checkVisibility
    ? !element.checkVisibility({ visibilityProperty: true })
    : element.getClientRects().length === 0
}

export function installTips(): () => void {
  const face = document.createElement('div')
  face.id = ID
  face.className = 'app-tip'
  face.hidden = true
  face.setAttribute('role', 'tooltip')
  document.body.append(face)
  const layered = typeof face.showPopover === 'function'
  if (layered) face.popover = 'manual'

  let at: Element | null = null
  let by: By = 'pointer'
  let pending: Element | null = null
  let pressed: Element | null = null
  let quiet = false
  let warmAt = -WAIT
  let waiting = 0
  let checking = 0
  let frame = 0
  let x = 0
  let y = 0

  const forget = () => {
    window.clearTimeout(waiting)
    pending = null
  }

  const describe = (element: Element, on: boolean) => {
    const ids = (element.getAttribute('aria-describedby') ?? '').split(/\s+/).filter((id) => id && id !== ID)
    if (on) ids.push(ID)
    if (ids.length > 0) element.setAttribute('aria-describedby', ids.join(' '))
    else element.removeAttribute('aria-describedby')
  }

  const hide = (warm = false) => {
    forget()
    if (!at) return
    describe(at, false)
    at = null
    window.clearInterval(checking)
    if (layered && face.matches(':popover-open')) face.hidePopover()
    face.hidden = true
    face.replaceChildren()
    warmAt = warm ? performance.now() : -WAIT
  }

  const write = (element: Element, text: string) => {
    const keys = element.getAttribute('data-tip-keys')
    const guide = by === 'focus' ? element.getAttribute('data-tip-focus') : null
    const whole = JSON.stringify([text, keys, guide])
    if (face.dataset.whole === whole && face.childNodes.length > 0) return
    face.dataset.whole = whole
    face.replaceChildren(text)
    if (keys) face.append(small('kbd', keys))
    if (guide) face.append(small('p', guide))
    const name = element.getAttribute('aria-label') ?? (element.textContent ?? '').trim()
    describe(element, Boolean(keys ?? guide) || text !== name)
  }

  const place = (element: Element) => {
    const box = element.getBoundingClientRect()
    const { offsetWidth: width, offsetHeight: height } = face
    const view = document.documentElement.clientWidth
    const middle = box.left + box.width / 2
    const left = clamp(middle - width / 2, EDGE, Math.max(EDGE, view - EDGE - width))
    const below = box.top - GAP - height < 0
    face.dataset.side = below ? 'bottom' : 'top'
    face.style.left = `${left}px`
    face.style.top = `${below ? box.bottom + GAP : box.top - GAP - height}px`
    face.style.setProperty('--tip-arrow-x', `${clamp(middle - left, 12, Math.max(12, width - 12))}px`)
  }

  /** 載せた物が、まだマウスの下に在るか。会話が流れて動いた時に、違う物の説明を出し続けない */
  const under = (element: Element) => {
    if (!document.elementFromPoint) return true
    const top = document.elementFromPoint(x, y)
    return top !== null && element.contains(top)
  }

  const allowed = (element: Element) =>
    !gone(element) && element.getAttribute('aria-expanded') !== 'true' && !isReordering()

  const show = (element: Element, how: By) => {
    forget()
    const text = tipTextOf(element)
    if (!wanted(element, text, how) || !allowed(element) || (how === 'pointer' && !under(element))) return hide()
    if (at && at !== element) describe(at, false)
    if (at !== element) face.replaceChildren()
    at = element
    by = how
    write(element, text)
    face.hidden = false
    if (layered && !face.matches(':popover-open')) face.showPopover()
    face.style.left = '0px'
    face.style.top = '0px'
    place(element)
    window.clearInterval(checking)
    checking = window.setInterval(check, CHECK)
  }

  /** 出している間だけ、相手が消えた・動いた・文が変わったのを追う */
  function check() {
    if (!at) return
    const text = tipTextOf(at)
    if (!wanted(at, text, by) || !allowed(at) || (by === 'pointer' && !under(at))) return hide()
    write(at, text)
    place(at)
  }

  const onOver = (event: PointerEvent) => {
    x = event.clientX
    y = event.clientY
    const element = tipOf(event.target)
    if (event.pointerType === 'touch' || !element) return
    if (element === pressed || element === at || element === pending) return
    forget()
    if (at || performance.now() - warmAt < WAIT) return show(element, 'pointer')
    pending = element
    waiting = window.setTimeout(show, WAIT, element, 'pointer')
  }

  const onMove = (event: PointerEvent) => {
    x = event.clientX
    y = event.clientY
  }

  const onOut = (event: PointerEvent) => {
    const element = tipOf(event.target)
    if (!element || (event.relatedTarget instanceof Node && element.contains(event.relatedTarget))) return
    if (element === pressed) pressed = null
    if (element === pending) forget()
    if (element === at) hide(true)
  }

  const onDown = (event: PointerEvent) => {
    quiet = true
    pressed = tipOf(event.target)
    hide()
  }

  const onKey = (event: KeyboardEvent) => {
    quiet = event.key === 'Enter' || event.key === ' ' || event.key === 'Escape'
    if (quiet) hide()
  }

  const onFocus = (event: FocusEvent) => {
    const target = elementOf(event.target)
    if (!target || quiet || target.matches(TYPES) || !target.matches(':focus-visible')) return
    const element = target.closest(TIP) ?? target.querySelector('[data-tip-cut]')
    if (!element) return
    window.requestAnimationFrame(() => {
      if (document.activeElement === target) show(element, 'focus')
    })
  }

  const onBlur = (event: FocusEvent) => {
    if (at && by === 'focus' && event.target instanceof Node && event.target.contains(at)) hide()
  }

  const onScroll = (event: Event) => {
    if (!at || frame || !(event.target instanceof Node) || !event.target.contains(at)) return
    frame = window.requestAnimationFrame(() => {
      frame = 0
      check()
    })
  }

  const onLeave = () => {
    hide()
    quiet = true
  }
  const onResize = () => hide()

  const ears = new AbortController()
  const capture = { capture: true, passive: true, signal: ears.signal }
  window.addEventListener('pointerover', onOver, capture)
  window.addEventListener('pointermove', onMove, capture)
  window.addEventListener('pointerout', onOut, capture)
  window.addEventListener('pointerdown', onDown, capture)
  window.addEventListener('keydown', onKey, capture)
  window.addEventListener('focusin', onFocus, { signal: ears.signal })
  window.addEventListener('focusout', onBlur, { signal: ears.signal })
  window.addEventListener('scroll', onScroll, capture)
  window.addEventListener('resize', onResize, { signal: ears.signal })
  window.addEventListener('blur', onLeave, { signal: ears.signal })

  return () => {
    ears.abort()
    window.cancelAnimationFrame(frame)
    hide()
    face.remove()
  }
}
