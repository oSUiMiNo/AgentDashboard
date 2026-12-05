type 軸 = 'y' | 'x'

export const OVERLAY_SHOW_MS = 900
export const OVERLAY_INTENT_MS = 1200
export const OVERLAY_INSET_PX = 2
export const OVERLAY_THICKNESS_PX = 8
export const OVERLAY_MIN_LENGTH_PX = 28

const 送りのキー = new Set([
  'PageUp',
  'PageDown',
  'Home',
  'End',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  ' ',
])

const 軸たち: readonly 軸[] = ['y', 'x']

interface 掴み {
  指: number
  始め: number
  元: number
  比: number
}

interface 矩形 {
  左: number
  上: number
  右: number
  下: number
}

interface 状態 {
  el: Element
  枠: HTMLDivElement
  つまみ: Record<軸, HTMLDivElement>
  切る: Element[]
  許す: Set<軸>
  道: Record<軸, number>
  見えている: boolean
  載っている: boolean
  掴み: 掴み | null
  時計: ReturnType<typeof setTimeout> | null
  書いた: Map<HTMLElement, Map<string, string>>
}

let 層: HTMLDivElement | null = null
const 状態たち = new Map<Element, 状態>()
let 意図 = { 時刻: Number.NEGATIVE_INFINITY, 的: null as Node | null }
let 押している: Node | null = null
let 回している = false
const 端末の時計 = new WeakMap<Element, ReturnType<typeof setTimeout>>()

function 根(): Element {
  return document.scrollingElement ?? document.documentElement
}

function 意図を覚える(的: EventTarget | null): void {
  意図 = { 時刻: performance.now(), 的: 的 instanceof Node ? 的 : null }
}

function 意図がある(el: Element): boolean {
  if (押している !== null && el.contains(押している)) {
    return true
  }
  if (意図.的 === null || performance.now() - 意図.時刻 > OVERLAY_INTENT_MS) {
    return false
  }
  return el.contains(意図.的)
}

function 送れる(値: string): boolean {
  return 値 === 'auto' || 値 === 'scroll' || 値 === 'overlay'
}

function 許す軸(el: Element): Set<軸> {
  const 許す = new Set<軸>()
  if (el === 根()) {
    const 様 = getComputedStyle(document.body)
    const 根様 = getComputedStyle(el)
    if (根様.overflowY !== 'hidden' && 様.overflowY !== 'hidden') 許す.add('y')
    if (根様.overflowX !== 'hidden' && 様.overflowX !== 'hidden') 許す.add('x')
    return 許す
  }
  const 様 = getComputedStyle(el)
  if (送れる(様.overflowY)) 許す.add('y')
  if (送れる(様.overflowX)) 許す.add('x')
  return 許す
}

function 切る祖先(el: Element): Element[] {
  const 祖先: Element[] = []
  if (el === 根()) {
    return 祖先
  }
  for (let p = el.parentElement; p && p !== document.documentElement && p !== document.body; p = p.parentElement) {
    const 様 = getComputedStyle(p)
    if (様.overflowX !== 'visible' || 様.overflowY !== 'visible') {
      祖先.push(p)
    }
  }
  return 祖先
}

function 層を用意する(): HTMLDivElement {
  if (層 && 層.isConnected) {
    return 層
  }
  層 = document.createElement('div')
  層.className = 'overlay-scroll-layer'
  層.setAttribute('aria-hidden', 'true')
  層.setAttribute('data-testid', 'overlay-scroll-layer')
  document.body.appendChild(層)
  return 層
}

function 書く(s: 状態, el: HTMLElement, 名前: string, 値: string): void {
  let 控え = s.書いた.get(el)
  if (控え === undefined) {
    控え = new Map()
    s.書いた.set(el, 控え)
  }
  if (控え.get(名前) === 値) {
    return
  }
  控え.set(名前, 値)
  el.style.setProperty(名前, 値)
}

function 箱の矩形(el: Element): 矩形 {
  if (el === 根()) {
    return { 左: 0, 上: 0, 右: el.clientWidth, 下: el.clientHeight }
  }
  const r = el.getBoundingClientRect()
  const 左 = r.left + el.clientLeft
  const 上 = r.top + el.clientTop
  return { 左, 上, 右: 左 + el.clientWidth, 下: 上 + el.clientHeight }
}

function 重ね(a: 矩形, b: 矩形): 矩形 {
  return {
    左: Math.max(a.左, b.左),
    上: Math.max(a.上, b.上),
    右: Math.min(a.右, b.右),
    下: Math.min(a.下, b.下),
  }
}

function 置く(s: 状態): void {
  const el = s.el
  const 箱 = 箱の矩形(el)
  let 見える = 重ね(箱, { 左: 0, 上: 0, 右: window.innerWidth, 下: window.innerHeight })
  for (const 祖先 of s.切る) {
    見える = 重ね(見える, 箱の矩形(祖先))
  }
  const 空 = 見える.右 - 見える.左 < 1 || 見える.下 - 見える.上 < 1
  書く(s, s.枠, 'display', 空 ? 'none' : 'block')
  if (空) {
    return
  }
  書く(s, s.枠, 'left', `${見える.左}px`)
  書く(s, s.枠, 'top', `${見える.上}px`)
  書く(s, s.枠, 'width', `${見える.右 - 見える.左}px`)
  書く(s, s.枠, 'height', `${見える.下 - 見える.上}px`)

  const 幅 = 箱.右 - 箱.左
  const 高さ = 箱.下 - 箱.上
  const 縦に = s.許す.has('y') && el.scrollHeight - el.clientHeight > 1
  const 横に = s.許す.has('x') && el.scrollWidth - el.clientWidth > 1
  const 角 = OVERLAY_THICKNESS_PX + OVERLAY_INSET_PX

  for (const 軸 of 軸たち) {
    const つまみ = s.つまみ[軸]
    const 要る = 軸 === 'y' ? 縦に : 横に
    if (!要る) {
      つまみ.removeAttribute('data-active')
      s.道[軸] = 0
      continue
    }
    つまみ.setAttribute('data-active', '')
    const 全長 = 軸 === 'y' ? el.scrollHeight : el.scrollWidth
    const 見長 = 軸 === 'y' ? el.clientHeight : el.clientWidth
    const 位置 = 軸 === 'y' ? el.scrollTop : el.scrollLeft
    const 線 = Math.max(0, (軸 === 'y' ? 高さ : 幅) - OVERLAY_INSET_PX * 2 - (軸 === 'y' ? (横に ? 角 : 0) : 縦に ? 角 : 0))
    const 長さ = Math.min(線, Math.max(OVERLAY_MIN_LENGTH_PX, (線 * 見長) / 全長))
    const 道 = Math.max(0, 線 - 長さ)
    const 進み = 全長 - 見長 > 0 ? Math.min(1, Math.max(0, 位置 / (全長 - 見長))) : 0
    s.道[軸] = 道
    const x = 軸 === 'y' ? 箱.右 - OVERLAY_INSET_PX - OVERLAY_THICKNESS_PX : 箱.左 + OVERLAY_INSET_PX + 道 * 進み
    const y = 軸 === 'y' ? 箱.上 + OVERLAY_INSET_PX + 道 * 進み : 箱.下 - OVERLAY_INSET_PX - OVERLAY_THICKNESS_PX
    書く(s, つまみ, 'width', `${軸 === 'y' ? OVERLAY_THICKNESS_PX : 長さ}px`)
    書く(s, つまみ, 'height', `${軸 === 'y' ? 長さ : OVERLAY_THICKNESS_PX}px`)
    書く(s, つまみ, 'transform', `translate(${x - 見える.左}px, ${y - 見える.上}px)`)
  }
}

function 時計を止める(s: 状態): void {
  if (s.時計 !== null) {
    clearTimeout(s.時計)
    s.時計 = null
  }
}

function 隠すのを予約(s: 状態): void {
  時計を止める(s)
  if (s.掴み !== null || s.載っている) {
    return
  }
  s.時計 = setTimeout(() => {
    s.時計 = null
    s.見えている = false
    s.枠.removeAttribute('data-shown')
  }, OVERLAY_SHOW_MS)
}

function 回す(): void {
  if (回している) {
    return
  }
  回している = true
  const 一コマ = () => {
    let 残り = 0
    for (const s of 状態たち.values()) {
      if (!s.el.isConnected) {
        捨てる(s)
        continue
      }
      if (s.見えている || s.時計 !== null) {
        置く(s)
        残り += 1
      }
    }
    if (残り > 0) {
      requestAnimationFrame(一コマ)
    } else {
      回している = false
    }
  }
  requestAnimationFrame(一コマ)
}

function 見せる(s: 状態): void {
  置く(s)
  if (!s.見えている) {
    s.見えている = true
    s.枠.setAttribute('data-shown', '')
  }
  隠すのを予約(s)
  回す()
}

function 捨てる(s: 状態): void {
  時計を止める(s)
  s.枠.remove()
  状態たち.delete(s.el)
}

function 行の高さ(el: Element): number {
  const 値 = parseFloat(getComputedStyle(el).lineHeight)
  return Number.isFinite(値) ? 値 : 16
}

function つまみを繋ぐ(s: 状態, 軸: 軸): void {
  const t = s.つまみ[軸]
  t.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    t.setPointerCapture(event.pointerId)
    const el = s.el
    const 送り = 軸 === 'y' ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth
    s.掴み = {
      指: event.pointerId,
      始め: 軸 === 'y' ? event.clientY : event.clientX,
      元: 軸 === 'y' ? el.scrollTop : el.scrollLeft,
      比: s.道[軸] > 0 ? 送り / s.道[軸] : 0,
    }
    t.setAttribute('data-dragging', 'true')
    見せる(s)
  })
  t.addEventListener('pointermove', (event) => {
    const 掴み = s.掴み
    if (掴み === null || 掴み.指 !== event.pointerId) {
      return
    }
    const 動き = (軸 === 'y' ? event.clientY : event.clientX) - 掴み.始め
    if (軸 === 'y') {
      s.el.scrollTop = 掴み.元 + 動き * 掴み.比
    } else {
      s.el.scrollLeft = 掴み.元 + 動き * 掴み.比
    }
  })
  const 離す = (event: PointerEvent) => {
    if (s.掴み === null || s.掴み.指 !== event.pointerId) {
      return
    }
    s.掴み = null
    t.removeAttribute('data-dragging')
    隠すのを予約(s)
  }
  t.addEventListener('pointerup', 離す)
  t.addEventListener('pointercancel', 離す)
  t.addEventListener('lostpointercapture', 離す)
  t.addEventListener('click', (event) => event.stopPropagation())
  t.addEventListener('pointerenter', () => {
    s.載っている = true
    時計を止める(s)
  })
  t.addEventListener('pointerleave', () => {
    s.載っている = false
    if (s.見えている) {
      隠すのを予約(s)
    }
  })
  t.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault()
      const 倍 =
        event.deltaMode === 1 ? 行の高さ(s.el) : event.deltaMode === 2 ? (軸 === 'y' ? s.el.clientHeight : s.el.clientWidth) : 1
      意図を覚える(s.el)
      s.el.scrollBy({ left: event.deltaX * 倍, top: event.deltaY * 倍 })
    },
    { passive: false },
  )
}

function 状態を作る(el: Element): 状態 | null {
  const 許す = 許す軸(el)
  if (許す.size === 0) {
    return null
  }
  const 枠 = document.createElement('div')
  枠.className = 'overlay-scroll-frame'
  const つまみ = {} as Record<軸, HTMLDivElement>
  for (const 軸 of 軸たち) {
    const t = document.createElement('div')
    t.className = 'overlay-scroll-thumb'
    t.setAttribute('data-axis', 軸)
    t.setAttribute('data-testid', `overlay-scroll-thumb-${軸}`)
    枠.appendChild(t)
    つまみ[軸] = t
  }
  層を用意する().appendChild(枠)
  const s: 状態 = {
    el,
    枠,
    つまみ,
    切る: 切る祖先(el),
    許す,
    道: { y: 0, x: 0 },
    見えている: false,
    載っている: false,
    掴み: null,
    時計: null,
    書いた: new Map(),
  }
  for (const 軸 of 軸たち) {
    つまみを繋ぐ(s, 軸)
  }
  状態たち.set(el, s)
  return s
}

function 送られた(event: Event): void {
  const 的 = event.target === document ? 根() : event.target
  if (!(的 instanceof Element)) {
    return
  }
  const 既に = 状態たち.get(的)
  if (既に && 既に.掴み !== null) {
    見せる(既に)
    return
  }
  if (!意図がある(的)) {
    if (既に && 既に.見えている) {
      回す()
    }
    return
  }
  const s = 既に ?? 状態を作る(的)
  if (s) {
    if (既に) {
      s.切る = 切る祖先(的)
    }
    見せる(s)
  }
}

function 端末に印す(的: EventTarget | null): void {
  const 要素 = 的 instanceof Element ? 的 : 的 instanceof Node ? 的.parentElement : null
  const 端末 = 要素?.closest('.xterm')
  if (!端末) {
    return
  }
  端末.setAttribute('data-overlay-scrolling', '')
  const 前 = 端末の時計.get(端末)
  if (前 !== undefined) {
    clearTimeout(前)
  }
  端末の時計.set(
    端末,
    setTimeout(() => {
      端末.removeAttribute('data-overlay-scrolling')
      端末の時計.delete(端末)
    }, OVERLAY_SHOW_MS),
  )
}

export function markScrollIntent(target: Element): void {
  意図を覚える(target)
}

export function installOverlayScroll(): void {
  const 指で = { capture: true, passive: true } as const
  document.addEventListener(
    'wheel',
    (event) => {
      意図を覚える(event.target)
      端末に印す(event.target)
    },
    指で,
  )
  document.addEventListener(
    'touchmove',
    (event) => {
      意図を覚える(event.target)
      端末に印す(event.target)
    },
    指で,
  )
  document.addEventListener('touchend', (event) => 意図を覚える(event.target), 指で)
  document.addEventListener(
    'keydown',
    (event) => {
      if (送りのキー.has(event.key)) {
        意図を覚える(event.target)
      }
    },
    { capture: true },
  )
  document.addEventListener(
    'pointerdown',
    (event) => {
      押している = event.target instanceof Node ? event.target : null
      意図を覚える(event.target)
    },
    指で,
  )
  const 離した = () => {
    押している = null
  }
  document.addEventListener('pointerup', 離した, 指で)
  document.addEventListener('pointercancel', 離した, 指で)
  document.addEventListener('scroll', 送られた, 指で)
}

export function resetOverlayScrollForTest(): void {
  for (const s of [...状態たち.values()]) {
    捨てる(s)
  }
  層?.remove()
  層 = null
  意図 = { 時刻: Number.NEGATIVE_INFINITY, 的: null }
  押している = null
  回している = false
}
