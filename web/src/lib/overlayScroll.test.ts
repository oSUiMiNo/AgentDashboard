import { createScrollLens } from './scrollLens'
import { useSettingsStore } from '@/stores/settings'
import {
  OVERLAY_FLING_GAP_MS,
  OVERLAY_FLING_MAX_MS,
  OVERLAY_INSET_PX,
  OVERLAY_INTENT_MS,
  OVERLAY_SHOW_MS,
  OVERLAY_THICKNESS_PX,
  installOverlayScroll,
  resetOverlayScrollForTest,
} from '@/lib/overlayScroll'

function 箱を置く(
  /*
    `倍率` は `zoom`・変形の倍率（要望73 の 90% を模す）。**矩形だけが縮み、
    client/offset は元の大きさ**という、実測と同じ関係を作る。jsdom の
    `offsetWidth`/`offsetHeight` は既定で窓の大きさ（800×600）を返してしまうので、
    ここで本物の関係（offset = client + 枠）にそろえておく。
  */
  寸法: { 高さ: number; 中身: number; 幅?: number; 中身の幅?: number },
  overflow = 'auto',
  倍率 = 1,
): HTMLDivElement {
  const el = document.createElement('div')
  el.style.overflowY = overflow
  el.style.overflowX = overflow
  document.body.appendChild(el)
  const 幅 = 寸法.幅 ?? 300
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 寸法.高さ })
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 寸法.中身 })
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => 幅 })
  Object.defineProperty(el, 'scrollWidth', { configurable: true, get: () => 寸法.中身の幅 ?? 幅 })
  Object.defineProperty(el, 'offsetWidth', { configurable: true, get: () => 幅 })
  Object.defineProperty(el, 'offsetHeight', { configurable: true, get: () => 寸法.高さ })
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () =>
      ({
        left: 100,
        top: 50,
        right: 100 + 幅 * 倍率,
        bottom: 50 + 寸法.高さ * 倍率,
        width: 幅 * 倍率,
        height: 寸法.高さ * 倍率,
        x: 100,
        y: 50,
        toJSON: () => ({}),
      }) as DOMRect,
  })
  return el
}

function 送る(el: Element, 位置: number): void {
  el.scrollTop = 位置
  el.dispatchEvent(new Event('scroll'))
}

function 枠(): HTMLElement | null {
  return document.querySelector('.overlay-scroll-frame')
}

function つまみ(軸: 'y' | 'x'): HTMLElement | null {
  return document.querySelector(`[data-testid="overlay-scroll-thumb-${軸}"]`)
}

function 場(台: Element): HTMLElement {
  return 台.querySelector(':scope > ad-scroll-lens')!
}

/** 場が使っているフィルタの、波の位置と曲げの強さ */
function 波と曲げ(台: Element): (string | null)[] {
  const id = /#([\w-]+)/.exec(場(台).style.getPropertyValue('backdrop-filter'))![1]
  const 濾し = document.getElementById(id)!
  return [
    濾し.querySelector('feImage[result="w"]')!.getAttribute('y'),
    濾し.querySelector('feDisplacementMap')!.getAttribute('scale'),
  ]
}

function 送り続ける(箱: Element, 回数: number): void {
  for (let i = 1; i <= 回数; i++) {
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 40 }))
    送る(箱, 箱.scrollTop + 40)
    vi.advanceTimersByTime(16)
  }
}

function 矩形を置く(el: Element, 値: () => { left: number; top: number; width: number; height: number }): void {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => {
      const r = 値()
      return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r } as DOMRect
    },
  })
}

/** xterm の帯の形（.xterm > 面 > 帯 > つまみ） */
function 端末を置く(つまみの上 = { 値: 100 }) {
  const 端末 = document.createElement('div')
  端末.className = 'xterm'
  端末.setAttribute('data-edge-y', 'both')
  const 面 = document.createElement('div')
  面.className = 'xterm-scrollable-element'
  const 帯 = document.createElement('div')
  帯.className = 'invisible scrollbar vertical'
  const つまみ = document.createElement('div')
  つまみ.className = 'slider'
  帯.appendChild(つまみ)
  面.appendChild(帯)
  端末.appendChild(面)
  document.body.appendChild(端末)
  矩形を置く(面, () => ({ left: 0, top: 0, width: 400, height: 300 }))
  矩形を置く(帯, () => ({ left: 386, top: 0, width: 14, height: 300 }))
  矩形を置く(つまみ, () => ({ left: 389, top: つまみの上.値, width: 10, height: 60 }))
  const 回す = () => 面.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -50 }))
  return { 端末, つまみ, 回す, 上: つまみの上 }
}

function 端末の土台(): HTMLElement | null {
  return document.querySelector('[data-testid="overlay-scroll-terminal"]')
}

beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  installOverlayScroll()
})

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance', 'Date'],
  })
})

afterEach(() => {
  resetOverlayScrollForTest()
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('スクロールしている間だけ、場所を取らないつまみを重ねる（修正ラッシュ_2026-1206-0342 要望20）', () => {
  it('ホイールで送ると、箱の右端の内側につまみが出て、止めてしばらくすると消える', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    const 中 = document.createElement('p')
    箱.appendChild(中)
    中.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 100 }))
    送る(箱, 100)

    expect(枠()).toHaveAttribute('data-shown')
    const y = つまみ('y')!
    expect(y).toHaveAttribute('data-active')
    expect(つまみ('x')).not.toHaveAttribute('data-active')
    const 線 = 200 - OVERLAY_INSET_PX * 2
    expect(y.style.height).toBe(`${(線 * 200) / 800}px`)
    expect(y.style.width).toBe(`${OVERLAY_THICKNESS_PX}px`)
    const 道 = 線 - (線 * 200) / 800
    expect(y.style.transform).toBe(
      `translate(${300 - OVERLAY_INSET_PX - OVERLAY_THICKNESS_PX}px, ${OVERLAY_INSET_PX + (道 * 100) / 600}px)`,
    )
    expect(枠()!.style.left).toBe('100px')
    expect(枠()!.style.top).toBe('50px')

    vi.advanceTimersByTime(OVERLAY_SHOW_MS + 10)
    expect(枠()).not.toHaveAttribute('data-shown')
  })

  it('zoom で縮んだ箱でも、つまみは縮んだ箱の中に収まる（要望73）', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 }, 'auto', 0.9)
    const 中 = document.createElement('p')
    箱.appendChild(中)
    中.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 100 }))
    送る(箱, 100)

    const y = つまみ('y')!
    expect(y).toHaveAttribute('data-active')
    // `clientHeight` は 200 のまま（倍率の外）。つまみは**画面上の 180px**で計算する
    const 線 = 180 - OVERLAY_INSET_PX * 2
    expect(y.style.height).toBe(`${(線 * 200) / 800}px`)
    // 箱の右端は 100 + 300 × 0.9 = 370。その内側に置く
    const 道 = 線 - (線 * 200) / 800
    expect(y.style.transform).toBe(
      `translate(${270 - OVERLAY_INSET_PX - OVERLAY_THICKNESS_PX}px, ${OVERLAY_INSET_PX + (道 * 100) / 600}px)`,
    )
    // 枠も縮んだ箱に一致する
    expect(枠()!.style.width).toBe('270px')
    expect(枠()!.style.height).toBe('180px')
  })

  it('人が送っていないスクロール（自動で末尾へ追う等）では出さない', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    送る(箱, 300)
    expect(枠()).toBeNull()
  })

  it('ポインタを載せただけでは出さない', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    箱.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
    箱.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }))
    expect(枠()).toBeNull()
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 50)
    expect(枠()).toHaveAttribute('data-shown')
  })

  it('別の箱でホイールを回した直後に、その外の箱が自動で動いても出さない', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    const 隣 = document.createElement('div')
    document.body.appendChild(隣)
    隣.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 50)
    expect(枠()).toBeNull()
  })

  it('ホイールの後、しばらく経ってからの自動のスクロールでは出さない', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 50)
    expect(枠()).toHaveAttribute('data-shown')
    vi.advanceTimersByTime(OVERLAY_INTENT_MS + 10)
    expect(枠()).not.toHaveAttribute('data-shown')
    送る(箱, 400)
    expect(枠()).not.toHaveAttribute('data-shown')
  })

  it('送れない向き（overflow: hidden）の箱には出さない', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 }, 'hidden')
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 50)
    expect(枠()).toBeNull()
  })

  it('縦と横の両方に送れるときは、2本が角で重ならない', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800, 幅: 300, 中身の幅: 900 })
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 0)
    const 線 = 200 - OVERLAY_INSET_PX * 2 - (OVERLAY_THICKNESS_PX + OVERLAY_INSET_PX)
    expect(つまみ('y')!.style.height).toBe(`${(線 * 200) / 800}px`)
    expect(つまみ('x')).toHaveAttribute('data-active')
  })

  it('つまみを掴んで動かすと、その分だけ箱が送られる', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 0)
    const y = つまみ('y')!
    Object.defineProperty(y, 'setPointerCapture', { configurable: true, value: () => {} })
    y.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientY: 60 }))
    y.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientY: 90 }))
    const 線 = 200 - OVERLAY_INSET_PX * 2
    const 道 = 線 - (線 * 200) / 800
    expect(箱.scrollTop).toBeCloseTo((30 * 600) / 道, 5)
    expect(y).toHaveAttribute('data-dragging', 'true')
    y.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }))
    expect(y).not.toHaveAttribute('data-dragging')
  })

  it('つまみを押しても、外を押したことにならず、焦点も動かない', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 0)
    const y = つまみ('y')!
    Object.defineProperty(y, 'setPointerCapture', { configurable: true, value: () => {} })
    const 外 = vi.fn()
    document.addEventListener('pointerdown', 外)
    const 押す = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 2 })
    y.dispatchEvent(押す)
    document.removeEventListener('pointerdown', 外)
    expect(外).not.toHaveBeenCalled()
    expect(押す.defaultPrevented).toBe(true)
  })

  it('端末（xterm）の中でホイールを回すと、端末に印が付き、しばらくすると外れる', () => {
    const 端末 = document.createElement('div')
    端末.className = 'xterm'
    const 画面 = document.createElement('div')
    端末.appendChild(画面)
    document.body.appendChild(端末)
    画面.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -50 }))
    expect(端末).toHaveAttribute('data-overlay-scrolling')
    vi.advanceTimersByTime(OVERLAY_SHOW_MS + 10)
    expect(端末).not.toHaveAttribute('data-overlay-scrolling')
  })

  it('つまみの上でホイールを回すと、下にある物へ渡し、それが受け止めたら箱は送らない', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    const 帯 = document.createElement('div')
    箱.appendChild(帯)
    const 送った = vi.fn()
    Object.defineProperty(箱, 'scrollBy', { configurable: true, value: 送った })
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 0)
    const y = つまみ('y')!
    Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [y, 帯, 箱] })
    try {
      const 受けた = vi.fn((event: WheelEvent) => event.preventDefault())
      帯.addEventListener('wheel', 受けた)
      y.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 30, clientX: 390, clientY: 80 }))
      expect(受けた).toHaveBeenCalledTimes(1)
      expect(受けた.mock.calls[0][0].deltaY).toBe(30)
      expect(送った).not.toHaveBeenCalled()

      帯.removeEventListener('wheel', 受けた)
      y.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 30, clientX: 390, clientY: 80 }))
      expect(送った).toHaveBeenCalledWith({ left: 0, top: 30 })
    } finally {
      Reflect.deleteProperty(document, 'elementsFromPoint')
    }
  })

  it('右ボタンで押してメニューが開いたまま離れなくても、後の自動のスクロールでは出さない', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    const 中 = document.createElement('p')
    箱.appendChild(中)
    中.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 2 }))
    vi.advanceTimersByTime(OVERLAY_INTENT_MS + 10)
    送る(箱, 300)
    expect(枠()).toBeNull()
  })

  it('中ボタンで押したままの自動スクロールでは、つまみを出す', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    const 中 = document.createElement('p')
    箱.appendChild(中)
    中.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 1 }))
    vi.advanceTimersByTime(OVERLAY_INTENT_MS + 10)
    送る(箱, 300)
    expect(枠()).toHaveAttribute('data-shown')
  })

  it('左ボタンで押した後にメニューが開いて離した知らせが来なくても、押したままとは見なさない', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    const 中 = document.createElement('p')
    箱.appendChild(中)
    中.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    中.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    vi.advanceTimersByTime(OVERLAY_INTENT_MS + 10)
    送る(箱, 300)
    expect(枠()).toBeNull()
  })

  it('指で弾いた後の惰性のスクロールが続いている間は、つまみを出したままにする', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 4000 })
    const 中 = document.createElement('p')
    箱.appendChild(中)
    中.dispatchEvent(new TouchEvent('touchend', { bubbles: true }))
    expect(OVERLAY_INTENT_MS + OVERLAY_SHOW_MS + 500).toBeLessThan(OVERLAY_FLING_MAX_MS)
    let 位置 = 0
    for (let 経った = 0; 経った < OVERLAY_INTENT_MS + OVERLAY_SHOW_MS + 500; 経った += 100) {
      位置 += 20
      送る(箱, 位置)
      vi.advanceTimersByTime(100)
    }
    送る(箱, 位置 + 20)
    expect(枠()).toHaveAttribute('data-shown')

    vi.advanceTimersByTime(OVERLAY_SHOW_MS + 10)
    expect(枠()).not.toHaveAttribute('data-shown')
    送る(箱, 位置 + 40)
    expect(枠()).not.toHaveAttribute('data-shown')
  })

  it('指で触った後でも、惰性の上限を過ぎた自動のスクロールでは出したままにしない', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 40000 })
    const 中 = document.createElement('p')
    箱.appendChild(中)
    中.dispatchEvent(new TouchEvent('touchend', { bubbles: true }))
    let 位置 = 0
    const 刻み = OVERLAY_FLING_GAP_MS - 50
    for (let 経った = 0; 経った < OVERLAY_FLING_MAX_MS + OVERLAY_SHOW_MS + 200; 経った += 刻み) {
      位置 += 5
      送る(箱, 位置)
      vi.advanceTimersByTime(刻み)
    }
    expect(枠()).not.toHaveAttribute('data-shown')
  })

  it('焦点が body のままキーで送っても、最後に押した箱につまみを出す', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    const 中 = document.createElement('p')
    箱.appendChild(中)
    中.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    中.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }))
    vi.advanceTimersByTime(OVERLAY_INTENT_MS + 10)
    document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'PageDown' }))
    送る(箱, 200)
    expect(枠()).toHaveAttribute('data-shown')
  })

  it('吹き出しなど別の物が箱の上に重なっている所では、つまみを出さない', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    const 中 = document.createElement('p')
    箱.appendChild(中)
    const 吹き出し = document.createElement('div')
    document.body.appendChild(吹き出し)
    let 上にある: Element[] = [吹き出し, 箱]
    Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => 上にある })
    try {
      中.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
      送る(箱, 100)
      expect(つまみ('y')).not.toHaveAttribute('data-active')
      上にある = [中, 箱]
      中.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
      送る(箱, 150)
      expect(つまみ('y')).toHaveAttribute('data-active')
    } finally {
      Reflect.deleteProperty(document, 'elementsFromPoint')
    }
  })

  it('隣の面が箱の端へ少し重なっているだけなら、つまみを出す', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    const 隣 = document.createElement('div')
    document.body.appendChild(隣)
    const 右端 = 箱.getBoundingClientRect().left + 箱.clientWidth
    // 右端から 8px だけ、隣の面が上に載っている
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: (x: number) => (x > 右端 - 8 ? [隣, 箱] : [箱]),
    })
    try {
      箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
      送る(箱, 100)
      expect(つまみ('y')).toHaveAttribute('data-active')
    } finally {
      Reflect.deleteProperty(document, 'elementsFromPoint')
    }
  })

  it('Ctrl を押したままのホイール（拡大・ピンチ）は、つまみの上でも横取りしない', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    const 送った = vi.fn()
    Object.defineProperty(箱, 'scrollBy', { configurable: true, value: 送った })
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 0)
    const 回す = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 30, ctrlKey: true })
    つまみ('y')!.dispatchEvent(回す)
    expect(回す.defaultPrevented).toBe(false)
    expect(送った).not.toHaveBeenCalled()
  })

  it('渡したホイールは、連鎖を止める箱（overscroll-behavior: contain）の外へは送らない', () => {
    const 外 = 箱を置く({ 高さ: 200, 中身: 200, 幅: 300, 中身の幅: 900 })
    const 帯 = document.createElement('div')
    帯.style.overflowX = 'auto'
    外.appendChild(帯)
    Object.defineProperty(帯, 'clientWidth', { configurable: true, get: () => 300 })
    Object.defineProperty(帯, 'scrollWidth', { configurable: true, get: () => 600 })
    帯.scrollLeft = 300
    const 外へ送った = vi.fn()
    Object.defineProperty(外, 'scrollBy', { configurable: true, value: 外へ送った })
    const 本物 = window.getComputedStyle.bind(window)
    const 様を見る = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, 擬似) => {
      const 様 = 本物(el, 擬似)
      return el === 帯
        ? new Proxy(様, { get: (t, k) => (k === 'overscrollBehaviorX' ? 'contain' : Reflect.get(t, k)) })
        : 様
    })
    try {
      外.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaX: 50 }))
      外.scrollLeft = 10
      外.dispatchEvent(new Event('scroll'))
      const x = つまみ('x')!
      Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [x, 帯, 外] })
      x.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: 40 }))
      expect(外へ送った).not.toHaveBeenCalled()
    } finally {
      様を見る.mockRestore()
      Reflect.deleteProperty(document, 'elementsFromPoint')
    }
  })

  it('書く欄の中の矢印・スペースでは送る意図と見なさず、PageDown は見なす', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    const 欄 = document.createElement('textarea')
    箱.appendChild(欄)
    欄.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }))
    欄.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: ' ' }))
    送る(箱, 100)
    expect(枠()).toBeNull()
    欄.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'PageDown' }))
    送る(箱, 300)
    expect(枠()).toHaveAttribute('data-shown')
  })

  it('つまみを掴んで離した後の、焦点が body のままのキーでも、その箱につまみを出す', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 0)
    const y = つまみ('y')!
    Object.defineProperty(y, 'setPointerCapture', { configurable: true, value: () => {} })
    y.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 3 }))
    y.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 3 }))
    vi.advanceTimersByTime(OVERLAY_INTENT_MS + OVERLAY_SHOW_MS + 10)
    expect(枠()).not.toHaveAttribute('data-shown')
    document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'PageDown' }))
    送る(箱, 200)
    expect(枠()).toHaveAttribute('data-shown')
  })

  it('つまみの層が外されても、次に送ったときに付け直して出す', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 0)
    document.querySelector('.overlay-scroll-layer')!.remove()
    vi.advanceTimersByTime(OVERLAY_INTENT_MS + OVERLAY_SHOW_MS + 10)
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 100)
    expect(枠()!.isConnected).toBe(true)
    expect(枠()).toHaveAttribute('data-shown')
  })

  it('後から送れなくなった向き（overflow: hidden）には、つまみを出さない', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 0)
    expect(つまみ('y')).toHaveAttribute('data-active')
    vi.advanceTimersByTime(OVERLAY_SHOW_MS + 10)
    箱.style.overflowY = 'hidden'
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 100)
    expect(つまみ('y')).not.toHaveAttribute('data-active')
  })

  it('端末の上でポインタを動かしただけでは、印を付けない', () => {
    const 端末 = document.createElement('div')
    端末.className = 'xterm'
    document.body.appendChild(端末)
    端末.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
    expect(端末).not.toHaveAttribute('data-overlay-scrolling')
  })
})

describe('つまみは、後ろの映像を曲げる透明な「場」で見せる（修正ラッシュ_2026-1218-0925 問題23）', () => {
  it('つまみの中に場が1つずつ入り、場の上の物には後ろを見えなくする指定が付かない', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    送り続ける(箱, 10)
    for (const 軸 of ['y', 'x'] as const) {
      expect(つまみ(軸)!.querySelectorAll('ad-scroll-lens')).toHaveLength(1)
    }
    expect(場(つまみ('y')!).style.getPropertyValue('backdrop-filter')).toMatch(/^url\(/)
    expect(場(つまみ('y')!).style.getPropertyValue('pointer-events')).toBe('none')
    for (let el: HTMLElement | null = つまみ('y'); el && el !== document.body; el = el.parentElement) {
      expect(el.getAttribute('style') ?? '').not.toMatch(/opacity|filter|mask|clip-path/)
    }
    expect(Number(場(つまみ('y')!).style.opacity)).toBeGreaterThan(0.9)
    expect(場(つまみ('x')!).style.opacity, '送れない向きの場は出さない').toBe('0')
  })

  it('画面の倍率が1を下回る時と、縮めて見せる枠の中だけ、場の中を小さく作って拡大する', () => {
    const 姿 = { 長さ: 100, 流れ: 0, 強さ: 1, 光: 1, 濃さ: 1 }
    const 測る = (軸: 'y' | 'x', 決めた倍?: number) => {
      const 台 = document.createElement('div')
      const 場 = createScrollLens(document).attach(台, 軸, 決めた倍)
      場.update(姿)
      const 長 = Number.parseFloat(軸 === 'y' ? 場.el.style.height : 場.el.style.width)
      const 結果 = { 変形: 場.el.style.transform, 基点: 場.el.style.transformOrigin, 長 }
      場.remove()
      return 結果
    }
    expect(測る('y')).toEqual({ 変形: 'none', 基点: '100% 0', 長: 116 })
    expect(測る('y', 4)).toEqual({ 変形: 'scale(4)', 基点: '100% 0', 長: 29 })
    expect(測る('x', 4)).toEqual({ 変形: 'scale(4)', 基点: '0 100%', 長: 29 })
    vi.stubGlobal('devicePixelRatio', 0.8)
    expect(測る('y')).toEqual({ 変形: 'scale(1.25)', 基点: '100% 0', 長: 92.8 })
    vi.unstubAllGlobals()
  })

  it('一番上・一番下まで送っても、場は見えている枠からはみ出さない', () => {
    const 場 = createScrollLens(document).attach(document.createElement('div'), 'y')
    const 姿 = { 長さ: 100, 流れ: 0, 強さ: 1, 光: 1, 濃さ: 1 }
    場.update({ ...姿, 手前: 1, 奥: 300 })
    expect([場.el.style.top, 場.el.style.height]).toEqual(['-1px', '109px'])
    場.update({ ...姿, 手前: 300, 奥: 1 })
    expect([場.el.style.top, 場.el.style.height]).toEqual(['-8px', '109px'])
    // つまみの半分が枠の外（窓の下へはみ出した箱）
    場.update({ ...姿, 手前: 300, 奥: -40 })
    expect([場.el.style.top, 場.el.style.height]).toEqual(['-8px', '68px'])
    場.remove()
  })

  it('タブの帯のように薄い箱では、曲げの幅を箱の厚みに合わせる', () => {
    const 場 = createScrollLens(document).attach(document.createElement('div'), 'x')
    const 姿 = { 長さ: 100, 流れ: 0, 強さ: 1, 光: 1, 濃さ: 1 }
    場.update({ ...姿, 広さ: 400 })
    expect(場.el.style.height).toBe('60px')
    場.update({ ...姿, 広さ: 32 })
    expect(場.el.style.height).toBe('32px')
    const 糸 = (場.el.firstElementChild as HTMLElement).style
    expect(糸.backgroundSize, '糸は縮めない').toContain('60px')
    expect(糸.getPropertyValue('background-position-y'), '糸は箱の端にそろえる').toBe('100%')
    場.remove()
  })

  it('消えた後は場が薄れきるまで描き、そこで輪が止まる', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 800 })
    送り続ける(箱, 10)
    vi.advanceTimersByTime(OVERLAY_SHOW_MS)
    expect(枠()).not.toHaveAttribute('data-shown')
    expect(Number(場(つまみ('y')!).style.opacity), 'すぐには消さない').toBeGreaterThan(0)
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    vi.advanceTimersByTime(2000)
    expect(場(つまみ('y')!).style.opacity).toBe('0')
    expect(vi.getTimerCount(), '止まった後に次のコマを予約しない').toBe(0)
  })

  it('速く送るほど強く曲げ、止まると静まる', () => {
    const 箱 = 箱を置く({ 高さ: 200, 中身: 40000 })
    const 曲げ = () => Number(波と曲げ(つまみ('y')!)[1])
    送り続ける(箱, 40)
    const 速い = 曲げ()
    箱.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 1 }))
    vi.advanceTimersByTime(800)
    expect(速い).toBeGreaterThan(曲げ())
  })

  it('動きを減らす設定では流れず、曲げの強さも変わらない', () => {
    const 元 = window.matchMedia
    window.matchMedia = ((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
    })) as unknown as typeof window.matchMedia
    try {
      const 箱 = 箱を置く({ 高さ: 200, 中身: 40000 })
      送り続ける(箱, 3)
      const 前 = 波と曲げ(つまみ('y')!)
      送り続ける(箱, 10)
      expect(波と曲げ(つまみ('y')!)).toEqual(前)
      vi.advanceTimersByTime(OVERLAY_SHOW_MS + 2000)
      expect(場(つまみ('y')!).style.opacity, '出入りは残す').toBe('0')
    } finally {
      window.matchMedia = 元
    }
  })

  it('静かにした区画（data-quiet="still"）の中の箱でも流れない。外の箱は流れる', () => {
    const 区画 = document.createElement('div')
    区画.setAttribute('data-quiet', 'still')
    document.body.appendChild(区画)
    const 中の箱 = 箱を置く({ 高さ: 200, 中身: 40000 })
    区画.appendChild(中の箱)
    const 外の箱 = 箱を置く({ 高さ: 200, 中身: 40000 })
    const 姿 = (el: Element) => {
      送り続ける(el, 3)
      const 台 = [...document.querySelectorAll('[data-testid="overlay-scroll-thumb-y"]')].at(-1)!
      const 前 = 波と曲げ(台)[0]
      送り続ける(el, 5)
      return [前, 波と曲げ(台)[0]]
    }
    const [静か前, 静か後] = 姿(中の箱)
    expect(静か後).toBe(静か前)
    const [前, 後] = 姿(外の箱)
    expect(後).not.toBe(前)
  })

  it('設定の「静止」なら、印の無い面（ファイルの欄など）の箱でも流れない', () => {
    const 元 = useSettingsStore.getState().settings
    useSettingsStore.setState({ settings: { ...元, motion_quiet: 'still' } })
    try {
      const 箱 = 箱を置く({ 高さ: 200, 中身: 40000 })
      送り続ける(箱, 3)
      const 前 = 波と曲げ(つまみ('y')!)
      送り続ける(箱, 10)
      expect(波と曲げ(つまみ('y')!)).toEqual(前)
    } finally {
      useSettingsStore.setState({ settings: 元 })
    }
  })

  it('場が枠や窓の端で切られている間は曲げず、全部見えたら戻す', () => {
    let 知らせる: (便り: unknown[]) => void = () => {}
    const 外した = vi.fn()
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(受ける: typeof 知らせる) {
          知らせる = 受ける
        }
        observe() {}
        disconnect = 外した
      },
    )
    try {
      const 場 = createScrollLens(document).attach(document.createElement('div'), 'y')
      const 曲げ方 = () => 場.el.style.getPropertyValue('backdrop-filter')
      const 便り = (出る幅: number) => [
        { boundingClientRect: { width: 60, height: 200 }, intersectionRect: { width: 出る幅, height: 200 } },
      ]
      expect(曲げ方()).toMatch(/^url\(/)
      知らせる(便り(55))
      expect(曲げ方()).toBe('none')
      知らせる(便り(60))
      expect(曲げ方()).toMatch(/^url\(/)
      場.remove()
      expect(外した).toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('端末では xterm のつまみの上へ場を重ね、追いかけ、止めると消えて輪も止まる', () => {
    const { 回す, 上 } = 端末を置く()
    回す()
    vi.advanceTimersByTime(200)
    const 台 = 端末の土台()!
    expect(台).not.toBeNull()
    expect(Number(場(台).style.opacity)).toBeGreaterThan(0.9)
    expect(台.style.width).toBe(`${OVERLAY_THICKNESS_PX}px`)
    expect(台.style.height).toBe('60px')
    expect(台.style.transform).toBe('translate(389px, 100px)')
    const 前 = 波と曲げ(台)[0]
    回す()
    上.値 = 40
    vi.advanceTimersByTime(16)
    expect(台.style.transform).toBe('translate(389px, 40px)')
    expect(波と曲げ(台)[0]).not.toBe(前)
    vi.advanceTimersByTime(OVERLAY_SHOW_MS + 2000)
    expect(場(台).style.opacity).toBe('0')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('端末のつまみを掴んでいる間は、印が外れた後も場を出し続ける', () => {
    const { つまみ: 帯のつまみ, 回す } = 端末を置く()
    回す()
    vi.advanceTimersByTime(100)
    帯のつまみ.classList.add('active')
    vi.advanceTimersByTime(OVERLAY_SHOW_MS + 2000)
    expect(場(端末の土台()!).style.opacity).toBe('1')
    帯のつまみ.classList.remove('active')
    vi.advanceTimersByTime(2000)
    expect(場(端末の土台()!).style.opacity).toBe('0')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('遡れる中身が無い端末（端の印が無い）では、場を見せない', () => {
    const { 端末, 回す } = 端末を置く()
    端末.removeAttribute('data-edge-y')
    回す()
    vi.advanceTimersByTime(200)
    expect(場(端末の土台()!).style.opacity).toBe('0')
  })

  it('端末が画面から外れたら、重ねた場とフィルタも片付ける', () => {
    const { 端末, 回す } = 端末を置く()
    回す()
    vi.advanceTimersByTime(100)
    const id = /#([\w-]+)/.exec(場(端末の土台()!).style.getPropertyValue('backdrop-filter'))![1]
    端末.remove()
    vi.advanceTimersByTime(100)
    expect(端末の土台()).toBeNull()
    expect(document.getElementById(id)).toBeNull()
  })
})
