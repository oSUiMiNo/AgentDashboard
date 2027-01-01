import { createScrollLens, type ScrollLens } from '@/lib/scrollLens'
import { useSettingsStore } from '@/stores/settings'

type 軸 = 'y' | 'x'
type 意図の種 = '指' | 'その他'

export const OVERLAY_SHOW_MS = 900
export const OVERLAY_INTENT_MS = 1200
export const OVERLAY_INSET_PX = 1
export const OVERLAY_THICKNESS_PX = 10
export const OVERLAY_MIN_LENGTH_PX = 28
export const OVERLAY_FLING_GAP_MS = 150
export const OVERLAY_FLING_MAX_MS = 3000
const 消えたとみなす濃さ = 0.01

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

interface 動き {
  場: ScrollLens
  長さ: number
  /** つまみの両端から、見えている枠の端まで。場はここで止める（はみ出して切られると、後ろの絵がずれる） */
  手前: number
  奥: number
  /** つまみのある端から、見えている枠の向かいの端まで */
  広さ: number
  前: number | null
  速さ: number
  強さ: number
  勢い: number
  濃さ: number
  流れ: number
}

interface 控え {
  書いた: Map<HTMLElement, Map<string, string>>
}

interface 状態 extends 控え {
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
  前の送り: number
  動き: Record<軸, 動き>
  回っている: boolean
  時刻: number
}

/** xterm の帯へ重ねる場。xterm の帯は自分の箱で中身を切るので、中へは入れられない */
interface 端末の帯 extends 控え {
  端末: Element
  枠: HTMLDivElement
  土台: HTMLDivElement
  切る: Element[]
  動き: 動き
  回っている: boolean
  時刻: number
}

let 層: HTMLDivElement | null = null
const 状態たち = new Map<Element, 状態>()
let 意図 = { 時刻: Number.NEGATIVE_INFINITY, 的: null as Node | null, 種: 'その他' as 意図の種 }
let 押している: Node | null = null
let 最後に押した: Node | null = null
let 回している = false
const 端末の時計 = new WeakMap<Element, ReturnType<typeof setTimeout>>()
const 端末たち = new Map<Element, 端末の帯>()
let 場の元: ReturnType<typeof createScrollLens> | null = null

function 新しい動き(台: HTMLElement, 軸: 軸): 動き {
  場の元 ??= createScrollLens(document)
  return { 場: 場の元.attach(台, 軸), 長さ: 0, 手前: 0, 奥: 0, 広さ: 0, 前: null, 速さ: 0, 強さ: 0, 勢い: 0, 濃さ: 0, 流れ: 0 }
}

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

function 書く(s: 控え, el: HTMLElement, 名前: string, 値: string): void {
  let 値たち = s.書いた.get(el)
  if (値たち === undefined) {
    値たち = new Map()
    s.書いた.set(el, 値たち)
  }
  if (値たち.get(名前) === 値) {
    return
  }
  値たち.set(名前, 値)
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
    s.動き[軸].長さ = 長さ
    const x = 軸 === 'y' ? 箱.右 - OVERLAY_INSET_PX - OVERLAY_THICKNESS_PX : 箱.左 + OVERLAY_INSET_PX + 道 * 進み
    const y = 軸 === 'y' ? 箱.上 + OVERLAY_INSET_PX + 道 * 進み : 見える.下 - OVERLAY_INSET_PX - OVERLAY_THICKNESS_PX
    書く(s, つまみ, 'width', `${軸 === 'y' ? OVERLAY_THICKNESS_PX : 長さ}px`)
    書く(s, つまみ, 'height', `${軸 === 'y' ? 長さ : OVERLAY_THICKNESS_PX}px`)
    書く(s, つまみ, 'transform', `translate(${x - 見える.左}px, ${y - 見える.上}px)`)
    s.動き[軸].手前 = 軸 === 'y' ? y - 見える.上 : x - 見える.左
    s.動き[軸].奥 = 軸 === 'y' ? 見える.下 - y - 長さ : 見える.右 - x - 長さ
    s.動き[軸].広さ = OVERLAY_THICKNESS_PX + OVERLAY_INSET_PX + (軸 === 'y' ? x - 見える.左 : y - 見える.上)
    if (s.掴み === null) {
      const 出る = 重ね(見える, {
        左: x,
        上: y,
        右: x + (軸 === 'y' ? OVERLAY_THICKNESS_PX : 長さ),
        下: y + (軸 === 'y' ? 長さ : OVERLAY_THICKNESS_PX),
      })
      if (覆われている(el, 出る, 軸)) {
        つまみ.removeAttribute('data-active')
      }
    }
  }
}

/**
 * 吹き出しなどが、つまみの所で箱に重なっているか。
 *
 * つまみの真ん中と、箱の内側の縁の両方が塞がっている時だけ「覆われている」とする。隣の面が
 * 箱の端へ数 px だけ重なる並べ方がある（ファイルのタブの帯の下端 8px）ので、真ん中だけで決めない
 */
function 覆われている(el: Element, 出る: 矩形, 軸: 軸): boolean {
  if (el === 根() || 出る.右 - 出る.左 < 1 || 出る.下 - 出る.上 < 1 || typeof document.elementsFromPoint !== 'function') {
    return false
  }
  const 中x = (出る.左 + 出る.右) / 2
  const 中y = (出る.上 + 出る.下) / 2
  const 縁 = 軸 === 'y' ? ([出る.左 + 0.5, 中y] as const) : ([中x, 出る.上 + 0.5] as const)
  return [[中x, 中y] as const, 縁].every(([x, y]) => {
    const 上 = document.elementsFromPoint(x, y).find((候補) => 層 === null || !層.contains(候補))
    return 上 !== undefined && !el.contains(上)
  })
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

function 動きを止めるか(el: Element): boolean {
  if (useSettingsStore.getState().settings.motion_quiet === 'still' || el.closest('[data-quiet="still"]') !== null) {
    return true
  }
  return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
}

/** 1コマ分だけ場を進める。返すのは「まだ描き続けるか」 */
function 進める(m: 動き, 出る: boolean, 送り: number, dt: number, 熱い: boolean, 静か: boolean): boolean {
  if (!出る && m.濃さ === 0) {
    return false
  }
  const 今の速さ = Math.abs(送り) / Math.max(dt, 1)
  m.速さ += (今の速さ - m.速さ) * (1 - Math.exp(-dt / (今の速さ > m.速さ ? 40 : 180)))
  m.濃さ += ((出る ? 1 : 0) - m.濃さ) * (1 - Math.exp(-dt / (出る ? 45 : 110)))
  if (静か) {
    m.強さ = 1
    m.勢い = 0
  } else {
    const 行き先 = 出る ? 1 + Math.min(1, m.速さ / 2.5) : 0
    m.勢い += ((行き先 - m.強さ) * 0.00022 - m.勢い * 0.019) * dt
    m.強さ += m.勢い * dt
    m.流れ += -送り * 0.22 + dt * 0.014
  }
  const 残る = 出る || m.濃さ >= 消えたとみなす濃さ
  if (!残る) {
    m.濃さ = 0
    m.速さ = 0
    m.強さ = 0
    m.勢い = 0
  }
  m.場.update({
    長さ: m.長さ,
    手前: m.手前,
    奥: m.奥,
    広さ: m.広さ,
    流れ: m.流れ,
    強さ: Math.max(0, m.強さ),
    光: 静か ? 0.75 : 熱い ? 1 : 0.5 + 0.5 * Math.min(1, m.速さ / 1.2),
    濃さ: m.濃さ,
  })
  return 残る
}

function 経った(s: { 時刻: number }, 今: number): number {
  const dt = Math.min(50, Math.max(0, 今 - s.時刻))
  s.時刻 = 今
  return dt
}

function 描く(s: 状態, 今: number): boolean {
  const dt = 経った(s, 今)
  const 静か = 動きを止めるか(s.el)
  let 残る = s.見えている
  for (const 軸 of 軸たち) {
    const m = s.動き[軸]
    const 位置 = 軸 === 'y' ? s.el.scrollTop : s.el.scrollLeft
    const 送り = m.前 === null ? 0 : 位置 - m.前
    m.前 = 位置
    const 出る = s.見えている && s.つまみ[軸].hasAttribute('data-active')
    if (進める(m, 出る, 送り, dt, s.載っている || s.掴み !== null, 静か)) {
      残る = true
    }
  }
  return 残る
}

function 端末の部品(端末: Element): { 面: Element; 帯: Element; つまみ: Element } | null {
  const 面 = 端末.querySelector('.xterm-scrollable-element')
  const 帯 = 面?.querySelector(':scope > .scrollbar.vertical')
  const つまみ = 帯?.querySelector(':scope > .slider')
  return 面 && 帯 && つまみ ? { 面, 帯, つまみ } : null
}

/** 帯の中でのつまみの位置（画面の px） */
function 端末の位置(部品: { 帯: Element; つまみ: Element }): number {
  return 部品.つまみ.getBoundingClientRect().top - 部品.帯.getBoundingClientRect().top
}

function 端末の矩形(el: Element): 矩形 {
  const r = el.getBoundingClientRect()
  return { 左: r.left, 上: r.top, 右: r.right, 下: r.bottom }
}

function 端末を描く(t: 端末の帯, 今: number): boolean {
  const dt = 経った(t, 今)
  const 送り中 = t.端末.hasAttribute('data-overlay-scrolling')
  const m = t.動き
  const 部品 = 端末の部品(t.端末)
  let 出る = false
  let 熱い = false
  let 送り = 0
  if (部品) {
    const r = 端末の矩形(部品.つまみ)
    const 帯 = 部品.帯.getBoundingClientRect()
    let 見える = 重ね(端末の矩形(部品.面), { 左: 0, 上: 0, 右: window.innerWidth, 下: window.innerHeight })
    for (const 祖先 of t.切る) {
      見える = 重ね(見える, 箱の矩形(祖先))
    }
    const 高さ = r.下 - r.上
    const 空 = 見える.右 - 見える.左 < 1 || 見える.下 - 見える.上 < 1 || 高さ < 1
    書く(t, t.枠, 'display', 空 ? 'none' : 'block')
    const 位置 = 端末の位置(部品)
    // つまみの1px は帯の（帯の長さ/つまみの長さ）行ぶん。中身が流れた量に寄せる
    送り = m.前 === null || 高さ < 1 ? 0 : (位置 - m.前) * (帯.height / 高さ)
    m.前 = 位置
    if (!空) {
      書く(t, t.枠, 'left', `${見える.左}px`)
      書く(t, t.枠, 'top', `${見える.上}px`)
      書く(t, t.枠, 'width', `${見える.右 - 見える.左}px`)
      書く(t, t.枠, 'height', `${見える.下 - 見える.上}px`)
      書く(t, t.土台, 'width', `${OVERLAY_THICKNESS_PX}px`)
      書く(t, t.土台, 'height', `${高さ}px`)
      書く(t, t.土台, 'transform', `translate(${r.右 - OVERLAY_THICKNESS_PX - 見える.左}px, ${r.上 - 見える.上}px)`)
      m.長さ = 高さ
      m.手前 = r.上 - 見える.上
      m.奥 = 見える.下 - r.下
      m.広さ = r.右 + OVERLAY_INSET_PX - 見える.左
      const 掴んでいる = 部品.つまみ.classList.contains('active')
      const 載っている = 部品.帯.matches(':hover')
      熱い = 掴んでいる || 載っている
      出る =
        t.端末.hasAttribute('data-edge-y') &&
        (送り中 || 熱い) &&
        (掴んでいる || !覆われている(t.端末, 重ね(見える, r), 'y'))
    }
  }
  return 進める(m, 出る, 送り, dt, 熱い, 動きを止めるか(t.端末)) || 送り中
}

function 端末の帯を用意する(端末: Element): void {
  let t = 端末たち.get(端末)
  if (t === undefined) {
    const 枠 = document.createElement('div')
    枠.className = 'overlay-scroll-frame'
    const 土台 = document.createElement('div')
    土台.className = 'overlay-scroll-terminal'
    土台.setAttribute('data-testid', 'overlay-scroll-terminal')
    枠.appendChild(土台)
    t = { 端末, 枠, 土台, 切る: [], 動き: 新しい動き(土台, 'y'), 回っている: false, 時刻: 0, 書いた: new Map() }
    端末たち.set(端末, t)
  }
  if (!t.枠.isConnected) {
    層を用意する().appendChild(t.枠)
  }
  if (!t.回っている) {
    t.回っている = true
    t.時刻 = performance.now()
    const 部品 = 端末の部品(端末)
    t.切る = 部品 ? 切る祖先(部品.面) : []
    // この知らせは xterm が送る前に届く。今の位置を控えると、最初の送りも速さに入る
    t.動き.前 = 部品 ? 端末の位置(部品) : null
  }
  回す()
}

function 端末を捨てる(t: 端末の帯): void {
  t.動き.場.remove()
  t.枠.remove()
  端末たち.delete(t.端末)
}

function 回す(): void {
  if (回している) {
    return
  }
  回している = true
  const 一コマ = () => {
    let 残り = 0
    const 今 = performance.now()
    for (const s of 状態たち.values()) {
      if (!s.el.isConnected) {
        捨てる(s)
        continue
      }
      if (s.回っている) {
        置く(s)
        s.回っている = 描く(s, 今)
        if (s.回っている) 残り += 1
      }
    }
    for (const t of 端末たち.values()) {
      if (!t.端末.isConnected) {
        端末を捨てる(t)
        continue
      }
      if (t.回っている) {
        t.回っている = 端末を描く(t, 今)
        if (t.回っている) 残り += 1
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
  if (!s.回っている) {
    s.回っている = true
    s.時刻 = performance.now()
    s.動き.y.前 = s.el.scrollTop
    s.動き.x.前 = s.el.scrollLeft
  }
  回す()
}

function 捨てる(s: 状態): void {
  時計を止める(s)
  for (const 軸 of 軸たち) {
    s.動き[軸].場.remove()
  }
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
  const 動き = {} as Record<軸, 動き>
  for (const 軸 of 軸たち) {
    const t = document.createElement('div')
    t.className = 'overlay-scroll-thumb'
    t.setAttribute('data-axis', 軸)
    t.setAttribute('data-testid', `overlay-scroll-thumb-${軸}`)
    枠.appendChild(t)
    つまみ[軸] = t
    動き[軸] = 新しい動き(t, 軸)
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
    動き,
    回っている: false,
    時刻: 0,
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
  for (const t of [...端末たち.values()]) {
    if (!t.端末.isConnected) {
      端末を捨てる(t)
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
  端末の帯を用意する(端末)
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
  // 絵の用意は数十 ms 掛かる。最初に送った瞬間ではなく、手の空いた時に1本ずつ済ませる
  const 手が空いたら = globalThis.requestIdleCallback ?? ((する: () => void) => setTimeout(する, 500))
  場の元 ??= createScrollLens(document)
  const 元 = 場の元
  手が空いたら(() => {
    元.prepare('y')
    手が空いたら(() => 元.prepare('x'))
  })
}

export function resetOverlayScrollForTest(): void {
  for (const s of [...状態たち.values()]) {
    捨てる(s)
  }
  for (const t of [...端末たち.values()]) {
    端末を捨てる(t)
  }
  層?.remove()
  層 = null
  意図 = { 時刻: Number.NEGATIVE_INFINITY, 的: null, 種: 'その他' }
  押している = null
  最後に押した = null
  回している = false
}
