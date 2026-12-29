import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installTips, tipExcerpt } from './tips'
import { lowerReordering, raiseReordering } from '@/stores/reordering'

let off: () => void
/** jsdom は「マウスの下に在る物」を答えないので、最後に載せた物を答えさせる */
let below: Element | null = null
const face = () => document.getElementById('app-tip')!
const shown = () => !face().hidden

function put(html: string): HTMLElement {
  const box = document.createElement('div')
  box.innerHTML = html
  document.body.append(box)
  return box
}

function pointer(type: string, target: Element, more: PointerEventInit = {}) {
  if (type === 'pointerover') below = target
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse', ...more }))
}

/** jsdom は大きさを持たないので、切れているかどうかは自分で決める */
function widths(element: Element, scroll: number, client: number) {
  Object.defineProperty(element, 'scrollWidth', { configurable: true, value: scroll })
  Object.defineProperty(element, 'clientWidth', { configurable: true, value: client })
}

beforeEach(() => {
  vi.useFakeTimers()
  Element.prototype.checkVisibility ??= () => true
  vi.spyOn(Element.prototype, 'checkVisibility').mockReturnValue(true)
  vi.spyOn(document, 'elementFromPoint').mockImplementation(() => (below?.isConnected ? below : null))
  off = installTips()
})

afterEach(() => {
  off()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('共通の吹き出し', () => {
  it('少し待ってから出て、離れたら消える', () => {
    const button = put('<button data-tip="保存する" aria-label="保存する"></button>').firstElementChild!
    pointer('pointerover', button)
    vi.advanceTimersByTime(250)
    expect(shown()).toBe(false)
    vi.advanceTimersByTime(100)
    expect(shown()).toBe(true)
    expect(face().textContent).toBe('保存する')
    pointer('pointerout', button)
    expect(shown()).toBe(false)
    expect(face().textContent).toBe('')
  })

  it('続けて隣へ移ったら、待たずに出る', () => {
    const box = put('<button data-tip="前へ"></button><button data-tip="次へ"></button>')
    const [first, second] = [...box.children] as [Element, Element]
    pointer('pointerover', first)
    vi.advanceTimersByTime(350)
    pointer('pointerout', first, { relatedTarget: second })
    pointer('pointerover', second)
    expect(shown()).toBe(true)
    expect(face().textContent).toBe('次へ')
  })

  it('キーの組は、名前と分けて添える', () => {
    const button = put('<button data-tip="送信" data-tip-keys="Ctrl+Enter" aria-label="送信"></button>').firstElementChild!
    pointer('pointerover', button)
    vi.advanceTimersByTime(350)
    expect(face().querySelector('kbd')?.textContent).toBe('Ctrl+Enter')
    expect(button.getAttribute('aria-describedby')).toBe('app-tip')
  })

  it('キーの案内は、キーで移った時だけ添える', () => {
    const button = put('<button data-tip="/w/app" data-tip-focus="閉じる：Delete">app</button>').firstElementChild as HTMLElement
    pointer('pointerover', button)
    vi.advanceTimersByTime(350)
    expect(face().textContent).toBe('/w/app')
    pointer('pointerout', button)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }))
    button.focus()
    vi.advanceTimersByTime(50)
    expect(face().querySelector('p')?.textContent).toBe('閉じる：Delete')
    expect(button.getAttribute('aria-describedby')).toBe('app-tip')
    button.blur()
    expect(shown()).toBe(false)
  })

  it('切れていない名前の上では、外側の部品の説明を出し、部品から出たら消える', () => {
    const box = put('<button data-tip="claude-opus-9"><span data-tip-cut="">Opus 9</span><i></i></button><p></p>')
    const [button, name, mark] = [box.querySelector('button')!, box.querySelector('span')!, box.querySelector('i')!]
    pointer('pointerover', name)
    vi.advanceTimersByTime(350)
    expect(face().textContent).toBe('claude-opus-9')
    pointer('pointerout', name, { relatedTarget: mark })
    expect(shown()).toBe(true)
    pointer('pointerout', mark, { relatedTarget: box.querySelector('p')! })
    expect(shown()).toBe(false)
    expect(button.hasAttribute('aria-describedby')).toBe(false)
  })

  it('説明が外側の箱に付いたボタンでも、キーで次へ移ったら消え、読み上げは本人に付く', () => {
    const box = put('<span data-tip="VSCode で開く"><button aria-label="VSCode で開く：app"></button></span><button id="next"></button>')
    const button = box.querySelector('button')!
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }))
    button.focus()
    vi.advanceTimersByTime(50)
    expect(face().textContent).toBe('VSCode で開く')
    expect(button.getAttribute('aria-describedby')).toBe('app-tip')
    box.querySelector<HTMLElement>('#next')!.focus()
    vi.advanceTimersByTime(50)
    expect(shown()).toBe(false)
    expect(button.hasAttribute('aria-describedby')).toBe(false)
  })

  it('開いている折り畳みの見出しでも、キーの案内と、切れた名前の全文を出す', () => {
    const box = put('<button aria-expanded="true" data-tip-focus="移動：Alt+↑↓"><span data-tip-cut="長いグループの名前">長い…</span></button>')
    widths(box.querySelector('span')!, 200, 80)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }))
    box.querySelector('button')!.focus()
    vi.advanceTimersByTime(50)
    expect(face().firstChild?.textContent).toBe('長いグループの名前')
    expect(face().querySelector('p')?.textContent).toBe('移動：Alt+↑↓')
  })

  it('長すぎる文は頭だけにし、窓の外へ出さない', () => {
    const line = put(`<span data-tip="${'x'.repeat(3000)}">x</span>`).firstElementChild!
    vi.spyOn(line, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 300, 100, 20))
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(600)
    vi.spyOn(face(), 'offsetHeight', 'get').mockReturnValue(400)
    pointer('pointerover', line)
    vi.advanceTimersByTime(350)
    expect(face().textContent).toHaveLength(401)
    expect(face().style.top).toBe('0px')
  })

  it('名前と同じ文は、読み上げに2回言わせない。前から在る説明は残す', () => {
    const button = put('<button data-tip="閉じる" aria-label="閉じる" aria-describedby="前の説明"></button>').firstElementChild!
    pointer('pointerover', button)
    vi.advanceTimersByTime(350)
    expect(shown()).toBe(true)
    expect(button.getAttribute('aria-describedby')).toBe('前の説明')
  })

  it('切れている時だけ、全文を出す', () => {
    const name = put('<span data-tip-cut="とても長い名前">とても長い名前</span>').firstElementChild!
    widths(name, 100, 100)
    pointer('pointerover', name)
    vi.advanceTimersByTime(350)
    expect(shown()).toBe(false)
    pointer('pointerout', name)
    widths(name, 200, 100)
    pointer('pointerover', name)
    vi.advanceTimersByTime(350)
    expect(face().textContent).toBe('とても長い名前')
  })

  it('押したら消え、載せたままでは出直さない', () => {
    const button = put('<button data-tip="終了"></button>').firstElementChild!
    pointer('pointerover', button)
    vi.advanceTimersByTime(350)
    pointer('pointerdown', button)
    expect(shown()).toBe(false)
    pointer('pointerover', button)
    vi.advanceTimersByTime(350)
    expect(shown()).toBe(false)
  })

  it('指で触った時・開いているメニューの上・並べ替えている間は出ない', () => {
    const box = put('<button data-tip="指"></button><button data-tip="開いている" aria-haspopup="menu" aria-expanded="true"></button><button data-tip="運んでいる"></button>')
    const [finger, open, moving] = [...box.children] as [Element, Element, Element]
    pointer('pointerover', finger, { pointerType: 'touch' })
    vi.advanceTimersByTime(350)
    expect(shown()).toBe(false)
    pointer('pointerover', open)
    vi.advanceTimersByTime(350)
    expect(shown()).toBe(false)
    const who = {}
    raiseReordering(who)
    pointer('pointerover', moving)
    vi.advanceTimersByTime(350)
    expect(shown()).toBe(false)
    lowerReordering(who)
  })

  it('出している間に相手が消えたら、残らない', () => {
    const box = put('<button data-tip="外す"></button>')
    pointer('pointerover', box.firstElementChild!)
    vi.advanceTimersByTime(350)
    expect(shown()).toBe(true)
    box.remove()
    vi.advanceTimersByTime(200)
    expect(shown()).toBe(false)
  })

  it('会話が流れて、マウスの下が別の物になったら消える', () => {
    const button = put('<button data-tip="コピー"></button>').firstElementChild!
    pointer('pointerover', button)
    vi.advanceTimersByTime(350)
    expect(shown()).toBe(true)
    below = document.body
    vi.advanceTimersByTime(200)
    expect(shown()).toBe(false)
  })

  it('出している間に文が変わったら、付いていく', () => {
    const button = put('<button data-tip="列を隠す"></button>').firstElementChild!
    pointer('pointerover', button)
    vi.advanceTimersByTime(350)
    button.setAttribute('data-tip', '列を出す')
    vi.advanceTimersByTime(200)
    expect(face().textContent).toBe('列を出す')
  })
})

it('長い文は、頭だけにする', () => {
  expect(tipExcerpt('短い\n 文')).toBe('短い 文')
  expect(tipExcerpt('あ'.repeat(200))).toBe(`${'あ'.repeat(120)}…`)
})
