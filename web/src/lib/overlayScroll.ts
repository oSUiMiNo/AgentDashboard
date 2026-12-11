type 軸 = 'y' | 'x'
type 意図の種 = '指' | 'その他'

export const OVERLAY_SHOW_MS = 900
export const OVERLAY_INTENT_MS = 1200
export const OVERLAY_INSET_PX = 1
export const OVERLAY_THICKNESS_PX = 10
export const OVERLAY_MIN_LENGTH_PX = 28
export const OVERLAY_FLING_GAP_MS = 150
export const OVERLAY_FLING_MAX_MS = 3000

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
  前の送り: number
}

let 層: HTMLDivElement | null = null
const 状態たち = new Map<Element, 状態>()
let 意図 = { 時刻: Number.NEGATIVE_INFINITY, 的: null as Node | null, 種: 'その他' as 意図の種 }
let 押している: Node | null = null
let 最後に押した: Node | null = null
let 回している = false
const 端末の時計 = new WeakMap<Element, ReturnType<typeof setTimeout>>()

function 根(): Element {
  return document.scrollingElement ?? document.documentElement
}

function 意図を覚える(的: EventTarget | null, 種: 意図の種 = 'その他'): void {
  意図 = { 時刻: performance.now(), 的: 的 instanceof Node ? 的 : null, 種 }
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
  /*
    **`zoom`・変形の倍率を掛ける。** `clientWidth`/`clientHeight` は倍率の外の値である
    （`zoom: 0.9` を掛けた箱では、矩形は 0.9 倍になるが client は元のまま）。そのまま
    足すと、つまみが箱の外へ出て、枠に切られて見えなくなる（要望73 の 90% で実測）。
    `offsetWidth` も倍率の外なので、矩形との比がそのまま倍率になる。
  */
  const sx = el instanceof HTMLElement && el.offsetWidth > 0 ? r.width / el.offsetWidth : 1
  const sy = el instanceof HTMLElement && el.offsetHeight > 0 ? r.height / el.offsetHeight : 1
  const 左 = r.left + el.clientLeft * sx
  const 上 = r.top + el.clientTop * sy
  return { 左, 上, 右: 左 + el.clientWidth * sx, 下: 上 + el.clientHeight * sy }
}

function 重ね(a: 矩形, b: 矩形): 矩形 {
  return {
    左: Math.max(a.左, b.左),
    上: Math.max(a.上, b.上),
    右: Math.min(a.右, b.右),
    下: Math.min(a.下, b.下),
  }
}

function 下の空き(el: Element): number {
  // **その箱が自分で名乗ったときだけ効かせる。** 継承で子孫の箱（コードの `pre` など）まで
  // 同じ値を受け取ると、そちらのつまみまで入力欄の高さぶん上へずれる（レビュー第1回）。
  //
  // ただし、名乗りは `var(--dock-h, 0px)` の形で来る。**インラインのままでは解決されない**
  // ので、指している変数を同じ箱の計算値から引いてから読む
  if (!(el instanceof HTMLElement)) {
    return 0
  }
  const 名乗り = el.style.getPropertyValue('--overlay-scroll-bottom-inset')
  if (名乗り === '') {
    return 0
  }
  const 参照 = /^var\(\s*(--[\w-]+)\s*(?:,\s*([^)]*))?\)$/.exec(名乗り.trim())
  const 値 = 参照
    ? getComputedStyle(el).getPropertyValue(参照[1]).trim() || (参照[2] ?? '')
    : 名乗り
  const 数 = Number.parseFloat(値)
  return Number.isFinite(数) && 数 > 0 ? 数 : 0
}

function 置く(s: 状態): void {
  const el = s.el
  const 箱 = 箱の矩形(el)
  const 空き = 下の空き(el)
  let 見える = 重ね(箱, { 左: 0, 上: 0, 右: window.innerWidth, 下: window.innerHeight })
  for (const 祖先 of s.切る) {
    見える = 重ね(見える, 箱の矩形(祖先))
  }
  見える = { ...見える, 下: Math.max(見える.上, 見える.下 - 空き) }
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
  const 高さ = Math.max(0, 箱.下 - 箱.上 - 空き)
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
    // **見えている長さで割る**（レビュー第3回）。下の空き（入力欄のぶん）を引かずに
    // 割ると、実際より長いつまみになる
    const 見長 = 軸 === 'y' ? Math.max(0, el.clientHeight - 空き) : el.clientWidth
    const 位置 = 軸 === 'y' ? el.scrollTop : el.scrollLeft
    const 線 = Math.max(0, (軸 === 'y' ? 高さ : 幅) - OVERLAY_INSET_PX * 2 - (軸 === 'y' ? (横に ? 角 : 0) : 縦に ? 角 : 0))
    const 長さ = Math.min(線, Math.max(OVERLAY_MIN_LENGTH_PX, (線 * 見長) / 全長))
    const 道 = Math.max(0, 線 - 長さ)
    const 進み = 全長 - 見長 > 0 ? Math.min(1, Math.max(0, 位置 / (全長 - 見長))) : 0
    s.道[軸] = 道
    const x = 軸 === 'y' ? 箱.右 - OVERLAY_INSET_PX - OVERLAY_THICKNESS_PX : 箱.左 + OVERLAY_INSET_PX + 道 * 進み
    const y = 軸 === 'y' ? 箱.上 + OVERLAY_INSET_PX + 道 * 進み : 見える.下 - OVERLAY_INSET_PX - OVERLAY_THICKNESS_PX
    書く(s, つまみ, 'width', `${軸 === 'y' ? OVERLAY_THICKNESS_PX : 長さ}px`)
    書く(s, つまみ, 'height', `${軸 === 'y' ? 長さ : OVERLAY_THICKNESS_PX}px`)
    書く(s, つまみ, 'transform', `translate(${x - 見える.左}px, ${y - 見える.上}px)`)
    if (s.掴み === null) {
      const 出る = 重ね(見える, {
        左: x,
        上: y,
        右: x + (軸 === 'y' ? OVERLAY_THICKNESS_PX : 長さ),
        下: y + (軸 === 'y' ? 長さ : OVERLAY_THICKNESS_PX),
      })
      if (覆われている(el, 出る)) {
        つまみ.removeAttribute('data-active')
      }
    }
  }
}

function 覆われている(el: Element, 出る: 矩形): boolean {
  if (el === 根() || 出る.右 - 出る.左 < 1 || 出る.下 - 出る.上 < 1 || typeof document.elementsFromPoint !== 'function') {
    return false
  }
  for (const 上 of document.elementsFromPoint((出る.左 + 出る.右) / 2, (出る.上 + 出る.下) / 2)) {
    if (層 !== null && 層.contains(上)) {
      continue
    }
    return !el.contains(上)
  }
  return false
}

function 余りがある(el: Element, 軸: 軸, 量: number): boolean {
  if (量 === 0 || !許す軸(el).has(軸)) {
    return false
  }
  const 位置 = 軸 === 'y' ? el.scrollTop : el.scrollLeft
  const 最大 = 軸 === 'y' ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth
  return 量 > 0 ? 位置 < 最大 - 0.5 : 位置 > 0.5
}

function 連鎖を止める(el: Element, 横: number, 縦: number): boolean {
  if (el === 根() || 許す軸(el).size === 0) {
    return false
  }
  const 様 = getComputedStyle(el)
  const 止め = (値: string) => 値 === 'contain' || 値 === 'none'
  return (縦 !== 0 && 止め(様.overscrollBehaviorY)) || (横 !== 0 && 止め(様.overscrollBehaviorX))
}

function 連鎖で送る(始め: Element, 横: number, 縦: number): void {
  for (let el: Element | null = 始め; el !== null; el = el.parentElement) {
    if (余りがある(el, 'y', 縦) || 余りがある(el, 'x', 横)) {
      el.scrollBy({ left: 横, top: 縦 })
      return
    }
    if (連鎖を止める(el, 横, 縦)) {
      return
    }
  }
}

function 下の要素(x: number, y: number, 外: Element): Element {
  const 並び = typeof document.elementsFromPoint === 'function' ? document.elementsFromPoint(x, y) : []
  for (const el of 並び) {
    if (層 !== null && 層.contains(el)) {
      continue
    }
    return 外.contains(el) ? el : 外
  }
  return 外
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
  if (!s.枠.isConnected) {
    層を用意する().appendChild(s.枠)
  }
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
      if (event.ctrlKey) {
        return
      }
      event.preventDefault()
      const 下 = 下の要素(event.clientX, event.clientY, s.el)
      意図を覚える(下)
      const 写し = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        composed: true,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        deltaZ: event.deltaZ,
        deltaMode: event.deltaMode,
        clientX: event.clientX,
        clientY: event.clientY,
        screenX: event.screenX,
        screenY: event.screenY,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
      })
      if (!下.dispatchEvent(写し)) {
        return
      }
      const 行 = event.deltaMode === 1 ? 行の高さ(下) : 1
      let 横 = event.deltaMode === 2 ? event.deltaX * s.el.clientWidth : event.deltaX * 行
      let 縦 = event.deltaMode === 2 ? event.deltaY * s.el.clientHeight : event.deltaY * 行
      if (event.shiftKey && 横 === 0) {
        横 = 縦
        縦 = 0
      }
      連鎖で送る(下, 横, 縦)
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
    前の送り: performance.now(),
  }
  for (const 軸 of 軸たち) {
    つまみを繋ぐ(s, 軸)
  }
  状態たち.set(el, s)
  return s
}

function 外れたものを捨てる(): void {
  for (const s of [...状態たち.values()]) {
    if (!s.el.isConnected) {
      捨てる(s)
    }
  }
}

function 指の続き(s: 状態, 前: number, 今: number): boolean {
  return (
    s.見えている &&
    意図.種 === '指' &&
    意図.的 !== null &&
    s.el.contains(意図.的) &&
    今 - 意図.時刻 <= OVERLAY_FLING_MAX_MS &&
    今 - 前 <= OVERLAY_FLING_GAP_MS
  )
}

function 送られた(event: Event): void {
  const 的 = event.target === document ? 根() : event.target
  if (!(的 instanceof Element)) {
    return
  }
  外れたものを捨てる()
  const 今 = performance.now()
  const 既に = 状態たち.get(的)
  const 前 = 既に?.前の送り ?? Number.NEGATIVE_INFINITY
  if (既に) {
    既に.前の送り = 今
  }
  if (既に && 既に.掴み !== null) {
    見せる(既に)
    return
  }
  if (既に && 指の続き(既に, 前, 今)) {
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
    if (既に && !既に.見えている) {
      s.切る = 切る祖先(的)
      s.許す = 許す軸(的)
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

function 書く欄(的: EventTarget | null): boolean {
  return (
    的 instanceof HTMLElement &&
    (的.isContentEditable || 的.tagName === 'INPUT' || 的.tagName === 'TEXTAREA' || 的.tagName === 'SELECT')
  )
}

function 層の外へ(的: EventTarget | null): EventTarget | null {
  if (層 === null || !(的 instanceof Node) || !層.contains(的)) {
    return 的
  }
  for (const s of 状態たち.values()) {
    if (s.枠.contains(的)) {
      return s.el
    }
  }
  return null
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
      意図を覚える(event.target, '指')
      端末に印す(event.target)
    },
    指で,
  )
  document.addEventListener('touchend', (event) => 意図を覚える(event.target, '指'), 指で)
  document.addEventListener(
    'keydown',
    (event) => {
      if (!送りのキー.has(event.key)) {
        return
      }
      if (書く欄(event.target) && event.key !== 'PageUp' && event.key !== 'PageDown') {
        return
      }
      const 素通り = event.target === document.body || event.target === document.documentElement
      意図を覚える(素通り && 最後に押した !== null && 最後に押した.isConnected ? 最後に押した : event.target)
    },
    { capture: true },
  )
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (event.button !== 0 && event.button !== 1) {
        return
      }
      const 的 = 層の外へ(event.target)
      押している = 的 instanceof Node ? 的 : null
      最後に押した = 押している
      意図を覚える(的)
    },
    指で,
  )
  const 離した = () => {
    押している = null
  }
  document.addEventListener('pointerup', 離した, 指で)
  document.addEventListener('pointercancel', 離した, 指で)
  document.addEventListener('contextmenu', 離した, 指で)
  window.addEventListener('blur', 離した)
  document.addEventListener('scroll', 送られた, 指で)
}

export function resetOverlayScrollForTest(): void {
  for (const s of [...状態たち.values()]) {
    捨てる(s)
  }
  層?.remove()
  層 = null
  意図 = { 時刻: Number.NEGATIVE_INFINITY, 的: null, 種: 'その他' }
  押している = null
  最後に押した = null
  回している = false
}
