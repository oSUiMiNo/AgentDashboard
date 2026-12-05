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
})
