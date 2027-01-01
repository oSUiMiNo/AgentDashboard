import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const 読む = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8')
// サーバ（hosts.rs）と同じ継ぎ方：場の部品を即時関数の中へ入れ、`export` を外す
const PREVIEW = 読む('../server/crates/server-core/src/preview_scroll.js').replace('/*SCROLL_LENS*/', () =>
  読む('src/lib/scrollLens.js').replace('export function ', 'function '),
)

function 最後のつまみ(軸: 'y' | 'x' = 'y'): HTMLElement {
  return [...document.querySelectorAll<HTMLElement>(`ad-scroll-thumb[data-axis="${軸}"]`)].at(-1)!
}

function 場(つまみ: HTMLElement): HTMLElement {
  return つまみ.querySelector('ad-scroll-lens')!
}

function 濾し(つまみ: HTMLElement): Element {
  const id = /#([\w-]+)/.exec(場(つまみ).style.getPropertyValue('backdrop-filter'))![1]
  return document.getElementById(id)!
}

function 送り続ける(el: Element, 回数: number): void {
  for (let i = 1; i <= 回数; i++) {
    el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 40 }))
    送る(el, el.scrollTop + 40)
    vi.advanceTimersByTime(16)
  }
}

function 箱を置く(倍率 = 1): HTMLDivElement {
  const el = document.createElement('div')
  el.style.overflowY = 'auto'
  el.style.overflowX = 'auto'
  document.body.appendChild(el)
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 200 })
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 800 })
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => 300 })
  Object.defineProperty(el, 'scrollWidth', { configurable: true, get: () => 300 })
  // jsdom の offset は窓の大きさ（800×600）になるので、本物の関係にそろえる
  Object.defineProperty(el, 'offsetWidth', { configurable: true, get: () => 300 })
  Object.defineProperty(el, 'offsetHeight', { configurable: true, get: () => 200 })
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () =>
      ({ left: 100, top: 50, right: 100 + 300 * 倍率, bottom: 50 + 200 * 倍率, width: 300 * 倍率, height: 200 * 倍率, x: 100, y: 50, toJSON: () => ({}) }) as DOMRect,
  })
  return el
}

function 送る(el: Element, 位置: number): void {
  el.scrollTop = 位置
  el.dispatchEvent(new Event('scroll'))
}

beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  new Function(PREVIEW)()
})

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'Date'],
  })
})

afterEach(() => {
  vi.advanceTimersByTime(5000)
  for (const el of [...document.body.children]) {
    if (el.tagName !== 'AD-SCROLL-LAYER') el.remove()
  }
  Reflect.deleteProperty(document, 'elementsFromPoint')
  vi.useRealTimers()
})

describe('プレビュー（iframe）の中のつまみの係（preview_scroll.js）', () => {
  it('つまみの上でホイールを回すと、下にある物へ渡し、受け止めなければ箱を送る', () => {
    const 箱 = 箱を置く()
    const 中 = document.createElement('p')
    箱.appendChild(中)
    const 送った = vi.fn()
    Object.defineProperty(箱, 'scrollBy', { configurable: true, value: 送った })
    中.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 0)
    const つまみ = document.querySelector('ad-scroll-thumb[data-axis="y"]')!
    expect(つまみ).not.toBeNull()
    Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [つまみ, 中, 箱] })

    const 受けた = vi.fn((event: WheelEvent) => event.preventDefault())
    中.addEventListener('wheel', 受けた)
    expect(() =>
      つまみ.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 30, clientX: 390, clientY: 80 })),
    ).not.toThrow()
    expect(受けた).toHaveBeenCalledTimes(1)
    expect(送った).not.toHaveBeenCalled()

    中.removeEventListener('wheel', 受けた)
    つまみ.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 30, clientX: 390, clientY: 80 }))
    expect(送った).toHaveBeenCalledWith(0, 30)
  })

  it('zoom で縮んだ箱でも、つまみは箱の中に収まる（要望73）', () => {
    const 箱 = 箱を置く(0.9)
    const 中 = document.createElement('p')
    箱.appendChild(中)
    中.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 100)

    const つまみ = [...document.querySelectorAll('ad-scroll-thumb[data-axis="y"]')].at(-1) as HTMLElement
    const 枠 = つまみ.parentElement as HTMLElement
    expect(つまみ.getAttribute('style')).not.toContain('display:none')
    // 見えている箱は 300×0.9 = 270、200×0.9 = 180
    expect(枠.getAttribute('style')).toContain('width:270px')
    expect(枠.getAttribute('style')).toContain('height:180px')
    // 右端は縮んだ箱の内側（270 − 余1 − 太10）
    expect(つまみ.getAttribute('style')).toContain('translate(259px')
  })

  it('プレビュー文書全体が zoom でも、つまみが箱の右端に合う（要望73）', () => {
    const 箱 = 箱を置く()
    const 中 = document.createElement('p')
    箱.appendChild(中)
    中.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 100)

    // 層（body の中の fixed）が 0.9 倍になっている状況を作る
    const 層 = document.querySelector('ad-scroll-layer') as HTMLElement
    Object.defineProperty(層, 'offsetWidth', { configurable: true, get: () => 100 })
    Object.defineProperty(層, 'offsetHeight', { configurable: true, get: () => 100 })
    Object.defineProperty(層, 'getBoundingClientRect', {
      configurable: true,
      value: () =>
        ({ left: 0, top: 0, right: 90, bottom: 90, width: 90, height: 90, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect,
    })

    // もう一度送って、層の倍率を通した座標で置き直させる
    送る(箱, 120)
    const つまみ = [...document.querySelectorAll('ad-scroll-thumb[data-axis="y"]')].at(-1) as HTMLElement
    const 枠 = つまみ.parentElement as HTMLElement
    // 画面の 100px は、層の座標では 100 / 0.9 = 111.1px
    expect(parseFloat(枠.style.left)).toBeCloseTo(100 / 0.9, 2)
    expect(parseFloat(枠.style.width)).toBeCloseTo(300 / 0.9, 2)
  })

  it('右ボタンで押してメニューが開いたまま離れなくても、後の自動のスクロールではつまみを作らない', () => {
    const 箱 = 箱を置く()
    const 中 = document.createElement('p')
    箱.appendChild(中)
    中.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 2 }))
    vi.advanceTimersByTime(1300)
    送る(箱, 300)
    expect(document.querySelectorAll('ad-scroll-frame')).toHaveLength(0)
  })

  it('別の物が箱の上に重なっている所では、つまみを出さない', () => {
    const 箱 = 箱を置く()
    const 中 = document.createElement('p')
    箱.appendChild(中)
    const 上の物 = document.createElement('nav')
    document.body.appendChild(上の物)
    Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [上の物, 箱] })
    中.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 100)
    const つまみ = [...document.querySelectorAll('ad-scroll-thumb[data-axis="y"]')].at(-1)!
    expect(つまみ.getAttribute('style')).toContain('display:none')
  })

  it('Ctrl を押したままのホイールは、つまみの上でも横取りしない', () => {
    const 箱 = 箱を置く()
    const 送った = vi.fn()
    Object.defineProperty(箱, 'scrollBy', { configurable: true, value: 送った })
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 0)
    const つまみ = [...document.querySelectorAll('ad-scroll-thumb[data-axis="y"]')].at(-1)!
    const 回す = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 30, ctrlKey: true })
    つまみ.dispatchEvent(回す)
    expect(回す.defaultPrevented).toBe(false)
    expect(送った).not.toHaveBeenCalled()
  })

  it('文書の中で層が外されても、次に送ったときに付け直して出す', () => {
    const 箱 = 箱を置く()
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 0)
    const 枠 = [...document.querySelectorAll('ad-scroll-frame')].at(-1)!
    document.querySelector('ad-scroll-layer')!.remove()
    vi.advanceTimersByTime(2500)
    箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 }))
    送る(箱, 100)
    expect(枠.isConnected).toBe(true)
    const つまみ = 枠.querySelector('ad-scroll-thumb[data-axis="y"]')!.getAttribute('style')!
    expect(つまみ).not.toContain('display:none')
    expect(つまみ).toContain('pointer-events:auto')
  })

  it('書く欄の中の矢印では送る意図と見なさない', () => {
    const 箱 = 箱を置く()
    const 欄 = document.createElement('textarea')
    箱.appendChild(欄)
    vi.advanceTimersByTime(1300)
    欄.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }))
    送る(箱, 100)
    expect(document.querySelectorAll('ad-scroll-frame')).toHaveLength(0)
  })

  it('つまみの中に曲げる場が入り、場の上の物には後ろを隠す指定が付かない', () => {
    const 箱 = 箱を置く()
    送り続ける(箱, 10)
    const つまみ = 最後のつまみ()
    expect(場(つまみ).style.getPropertyValue('backdrop-filter')).toMatch(/^url\(/)
    expect(場(つまみ).style.getPropertyValue('pointer-events')).toBe('none')
    expect(濾し(つまみ).querySelector('feDisplacementMap')).not.toBeNull()
    for (let el: HTMLElement | null = つまみ; el && el !== document.body; el = el.parentElement) {
      expect(el.getAttribute('style') ?? '').not.toMatch(/opacity|filter|mask|clip-path/)
    }
  })

  it('止めた後は場が薄れてからつまみを畳み、輪も止まる', () => {
    const 箱 = 箱を置く()
    送り続ける(箱, 10)
    const つまみ = 最後のつまみ()
    expect(Number(場(つまみ).style.opacity)).toBeGreaterThan(0.9)
    vi.advanceTimersByTime(900)
    expect(つまみ.getAttribute('style'), '薄れている間は畳まない').not.toContain('display:none')
    expect(つまみ.getAttribute('style')).toContain('pointer-events:none')
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    vi.advanceTimersByTime(2000)
    expect(つまみ.getAttribute('style')).toContain('display:none')
    expect(場(つまみ).style.opacity).toBe('0')
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    [false, '糸と波が流れる'],
    [true, '流れず、曲げの強さも変わらない'],
  ])('動きを減らす設定（%s）では、%s', (減らす) => {
    const 元 = window.matchMedia
    window.matchMedia = ((query: string) => ({
      matches: 減らす && query.includes('prefers-reduced-motion'),
    })) as unknown as typeof window.matchMedia
    try {
      const 箱 = 箱を置く()
      送り続ける(箱, 3)
      const つまみ = 最後のつまみ()
      const 姿 = () => [
        濾し(つまみ).querySelector('feImage[result="w"]')!.getAttribute('y'),
        濾し(つまみ).querySelector('feDisplacementMap')!.getAttribute('scale'),
      ]
      const 前 = 姿()
      送り続ける(箱, 5)
      if (減らす) expect(姿()).toEqual(前)
      else expect(姿()[0]).not.toBe(前[0])
    } finally {
      window.matchMedia = 元
    }
  })

  it('親から「静止」の知らせが来たら流れず、解けたらまた流れる', () => {
    const 波の位置 = (つまみ: HTMLElement) => 濾し(つまみ).querySelector('feImage[result="w"]')!.getAttribute('y')
    const 知らせる = (still: boolean) =>
      window.dispatchEvent(new MessageEvent('message', { data: { __scrollStill: still } }))
    const 箱 = 箱を置く()
    送り続ける(箱, 3)
    const つまみ = 最後のつまみ()
    知らせる(true)
    送り続ける(箱, 1)
    const 前 = 波の位置(つまみ)
    送り続ける(箱, 5)
    expect(波の位置(つまみ)).toBe(前)
    知らせる(false)
    送り続ける(箱, 5)
    expect(波の位置(つまみ)).not.toBe(前)
  })
})
