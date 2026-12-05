import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const PREVIEW = readFileSync(
  resolve(process.cwd(), '../server/crates/server-core/src/preview_scroll.js'),
  'utf8',
)

function 箱を置く(): HTMLDivElement {
  const el = document.createElement('div')
  el.style.overflowY = 'auto'
  el.style.overflowX = 'auto'
  document.body.appendChild(el)
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 200 })
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 800 })
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => 300 })
  Object.defineProperty(el, 'scrollWidth', { configurable: true, get: () => 300 })
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () =>
      ({ left: 100, top: 50, right: 400, bottom: 250, width: 300, height: 200, x: 100, y: 50, toJSON: () => ({}) }) as DOMRect,
  })
  return el
}

function 送る(el: Element, 位置: number): void {
  el.scrollTop = 位置
  el.dispatchEvent(new Event('scroll'))
}

beforeAll(() => {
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
    expect(枠.querySelector('ad-scroll-thumb[data-axis="y"]')!.getAttribute('style')).toContain('opacity:1')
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
})
