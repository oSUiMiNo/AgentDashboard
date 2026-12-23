import { afterEach, describe, expect, it, vi } from 'vitest'
import { osc52Text, コピーの合図の扱い, 触った所を見張る, 利用者が触った直後 } from './osc52'

function b64(text: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(text)))
}

describe('OSC 52 の中身を読む（修正ラッシュ_2026-1206-0342 要望9）', () => {
  it('claude が送る形（c;<base64>）から、日本語を含む文を取り出す', () => {
    expect(osc52Text(`c;${b64('選んだ文字 abc')}`)).toBe('選んだ文字 abc')
  })

  it('行き先の欄が空でも、ほかの行き先（p・s・0）でも読む', () => {
    expect(osc52Text(`;${b64('x')}`)).toBe('x')
    expect(osc52Text(`p;${b64('y')}`)).toBe('y')
    expect(osc52Text(`s0;${b64('z')}`)).toBe('z')
  })

  it('読み出しの問い合わせ（?）には何も返さない。クリップボードの中身を端末へ渡さない', () => {
    expect(osc52Text('c;?')).toBeNull()
  })

  it('区切りが無い・中身が空・base64 でない・UTF-8 でないものは捨てる', () => {
    expect(osc52Text('abc')).toBeNull()
    expect(osc52Text('c;')).toBeNull()
    expect(osc52Text('c;###')).toBeNull()
    expect(osc52Text(`c;${btoa('\xff\xfe')}`)).toBeNull()
  })
})

describe('利用者が触った直後か', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('ブラウザの「操作の合図」があればそれに従う', () => {
    vi.stubGlobal('navigator', { ...navigator, userActivation: { isActive: false } })
    expect(利用者が触った直後()).toBe(false)
    vi.stubGlobal('navigator', { ...navigator, userActivation: { isActive: true } })
    expect(利用者が触った直後()).toBe(true)
  })
})

describe('コピーの合図の扱い', () => {
  let いま = 0

  function 並べる(isActive: boolean, 前に出ている = true) {
    いま = 1_000_000
    vi.spyOn(document, 'hasFocus').mockReturnValue(前に出ている)
    vi.spyOn(performance, 'now').mockImplementation(() => いま)
    vi.stubGlobal('navigator', { ...navigator, userActivation: { isActive } })
    触った所を見張る()
    document.body.innerHTML =
      '<section data-card-id="a"><button id="a"></button></section><section data-card-id="b"><button id="b"></button></section><button id="外"></button>'
  }
  const 触る = (id: string, event: Event) => document.getElementById(id)?.dispatchEvent(event)
  const 押す = () => new PointerEvent('pointerdown', { bubbles: true })
  const 離す = () => new PointerEvent('pointerup', { bubbles: true })
  const 打つ = () => new KeyboardEvent('keydown', { bubbles: true })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    document.body.replaceChildren()
  })

  it('いちばん最後にキーかポインタで触った区画のカードだけを写し、ほかのカードの合図には何もしない', () => {
    並べる(true)
    触る('a', 打つ())
    expect(コピーの合図の扱い('a')).toBe('write')
    expect(コピーの合図の扱い('b')).toBe('ignore')

    触る('b', 押す())
    expect(コピーの合図の扱い('a')).toBe('ignore')
    expect(コピーの合図の扱い('b')).toBe('write')

    触る('外', 打つ())
    expect(コピーの合図の扱い('b')).toBe('ignore')
  })

  it('同じカードを開いた別のタブへ移ったときは、少し前に触っていても、後ろのタブでは何もしない', () => {
    並べる(true, false)
    触る('a', 打つ())
    expect(コピーの合図の扱い('a')).toBe('ignore')
  })

  it('長くなぞって選んだとき、押した瞬間から時間が経っていても、離した直後なら写す', () => {
    並べる(false)
    触る('a', 押す())
    いま += 12_000
    触る('外', 離す())
    expect(コピーの合図の扱い('a')).toBe('write')
  })

  it('触ってから少し遅れて届いた合図は勝手に写さず、押して写すかを聞く。もっと後なら何もしない', () => {
    並べる(false)
    触る('a', 打つ())
    いま += 14_000
    expect(コピーの合図の扱い('a')).toBe('ask')
    いま += 2_000
    expect(コピーの合図の扱い('a')).toBe('ignore')
  })
})
