import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installArrowFocus, moveInTree, nearestInDirection } from './arrowFocus'

const at = (left: number, top: number, width = 100, height = 40) => ({ left, top, right: left + width, bottom: top + height })

describe('矢印の向きに在る、いちばん近い物', () => {
  const grid = [at(0, 0), at(110, 0), at(0, 50), at(110, 50)]

  it('2列の並びで、上下は同じ列、左右は同じ段へ動く', () => {
    expect(nearestInDirection(grid[0], grid, 'ArrowDown')).toBe(2)
    expect(nearestInDirection(grid[0], grid, 'ArrowRight')).toBe(1)
    expect(nearestInDirection(grid[3], grid, 'ArrowUp')).toBe(1)
    expect(nearestInDirection(grid[3], grid, 'ArrowLeft')).toBe(2)
  })

  it('その向きに何も無ければ動かない。左右は、段の違う物へ飛ばない', () => {
    expect(nearestInDirection(grid[0], grid, 'ArrowUp')).toBe(-1)
    expect(nearestInDirection(grid[1], grid, 'ArrowRight')).toBe(-1)
    expect(nearestInDirection(at(0, 0), [at(110, 100)], 'ArrowRight')).toBe(-1)
  })
})

describe('小窓とカードの一覧の矢印', () => {
  let remove: () => void
  beforeEach(() => {
    remove = installArrowFocus()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const [left, top, width, height] = (this.dataset.at ?? '0,0,400,400').split(',').map(Number)
      return new DOMRect(left, top, width, height)
    })
  })
  afterEach(() => {
    remove()
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })
  const put = (html: string) => { document.body.innerHTML = html }
  const get = (id: string) => document.getElementById(id)!
  const press = (key: string, more: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more })
    document.activeElement!.dispatchEvent(event)
    return event.defaultPrevented
  }

  it('小窓では、矢印で隣の押せる物へ焦点が動く。押せない物は飛ばす', () => {
    put('<div role="dialog"><button id="a" data-at="0,0,100,40"></button><button id="b" disabled data-at="0,50,100,40"></button><button id="c" data-at="0,100,100,40"></button></div>')
    get('a').focus()
    expect(press('ArrowDown')).toBe(true)
    expect(document.activeElement).toBe(get('c'))
    expect(press('ArrowDown')).toBe(false)
    expect(document.activeElement).toBe(get('c'))
  })

  it('1つだけ選ぶ並びでは、動いた先を選ぶ', () => {
    put('<div role="dialog"><div role="radiogroup"><button role="radio" id="a" data-at="0,0,100,40"></button><button role="radio" id="b" data-at="0,50,100,40"></button></div></div>')
    const picked = vi.fn()
    get('b').addEventListener('click', picked)
    get('a').focus()
    press('ArrowDown')
    expect(picked).toHaveBeenCalledTimes(1)
  })

  it('字を打つ欄・変換中・修飾キーつき・もう受け取られたキー・小窓の外では、何もしない', () => {
    put('<button id="out" data-at="0,200,100,40"></button><button data-at="0,250,100,40"></button><div role="dialog"><input id="text" data-at="0,0,100,40"><button id="a" data-at="0,50,100,40"></button><button id="b" data-at="0,100,100,40"></button></div>')
    for (const id of ['text', 'out']) {
      get(id).focus()
      expect(press('ArrowDown')).toBe(false)
      expect(document.activeElement).toBe(get(id))
    }
    get('a').focus()
    expect(press('ArrowDown', { shiftKey: true })).toBe(false)
    expect(press('ArrowDown', { isComposing: true })).toBe(false)
    get('a').addEventListener('keydown', (event) => event.preventDefault(), { once: true })
    press('ArrowDown')
    expect(document.activeElement).toBe(get('a'))
  })

  it('一覧の上に在る探す欄からは、↓ で一覧へ抜けて ↑ で戻れる。←→ は字の中に残す', () => {
    put('<div role="dialog"><input id="text" data-arrows-out data-at="0,0,100,40"><button id="a" data-at="0,50,100,40"></button><button data-at="120,0,40,40"></button></div>')
    get('text').focus()
    expect(press('ArrowRight')).toBe(false)
    expect(press('ArrowDown')).toBe(true)
    expect(document.activeElement).toBe(get('a'))
    expect(press('ArrowUp')).toBe(true)
    expect(document.activeElement).toBe(get('text'))
  })

  it('動く先を絞った範囲では、中のほかのボタンに止まらない。枠から押すと、中の最初の1つへ入る', () => {
    put('<div data-arrows=".tile"><section id="frame" tabindex="0" data-at="0,0,300,100"><button data-at="250,0,20,20"></button><button class="tile" id="a" data-at="0,30,100,40"></button><button class="tile" id="b" data-at="110,30,100,40"></button></section></div>')
    get('frame').focus()
    press('ArrowDown')
    expect(document.activeElement).toBe(get('a'))
    press('ArrowRight')
    expect(document.activeElement).toBe(get('b'))
    expect(press('ArrowRight')).toBe(false)
  })

  it('長い文の先に在る遠いボタンへは飛ばず、ふつうの送りに任せる', () => {
    put('<div role="dialog" data-at="0,0,400,300"><button id="a" data-at="0,0,100,40"></button><button data-at="0,900,100,40"></button></div>')
    get('a').focus()
    expect(press('ArrowDown')).toBe(false)
  })
})

describe('フォルダの一覧の矢印', () => {
  const entry = (id: string, opened?: boolean) =>
    `<button data-testid="folder-entry" id="${id}"${opened === undefined ? '' : ` aria-expanded="${opened}"`}></button>`
  let tree: HTMLElement
  beforeEach(() => {
    document.body.innerHTML = `<ul id="tree"><li>${entry('src', true)}<ul><li>${entry('lib', false)}</li><li>${entry('main')}</li></ul></li><li>${entry('readme')}</li></ul>`
    tree = document.getElementById('tree')!
    tree.addEventListener('keydown', (event) => moveInTree(tree, event))
  })
  const go = (from: string, key: string) => {
    const row = document.getElementById(from)!
    const pressed = vi.fn()
    row.addEventListener('click', pressed, { once: true })
    row.focus()
    row.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    return pressed.mock.calls.length > 0 ? '押す' : document.activeElement!.id
  }

  it('↑↓ は見えている行を1つずつ、Home と End は端へ動く', () => {
    expect(go('src', 'ArrowDown')).toBe('lib')
    expect(go('main', 'ArrowDown')).toBe('readme')
    expect(go('readme', 'ArrowUp')).toBe('main')
    expect(go('main', 'Home')).toBe('src')
    expect(go('src', 'End')).toBe('readme')
  })

  it('→ は閉じたフォルダを開き、開いていれば中へ入る。← は開いていれば閉じ、閉じていれば親へ戻る', () => {
    expect(go('lib', 'ArrowRight')).toBe('押す')
    expect(go('src', 'ArrowRight')).toBe('lib')
    expect(go('src', 'ArrowLeft')).toBe('押す')
    expect(go('lib', 'ArrowLeft')).toBe('src')
    expect(go('main', 'ArrowLeft')).toBe('src')
    expect(go('main', 'ArrowRight')).toBe('main')
  })
})
