import { afterEach, describe, expect, it, vi } from 'vitest'
import { osc52Text, このカードを触った直後, 触った所を見張る, 利用者が触った直後 } from './osc52'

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

describe('このカードを触った直後か', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.replaceChildren()
  })

  it('いちばん最後にキーかポインタで触った区画のカードだけを、触った直後と見る', () => {
    vi.stubGlobal('navigator', { ...navigator, userActivation: { isActive: true } })
    触った所を見張る()
    document.body.innerHTML =
      '<section data-card-id="a"><button id="a"></button></section><section data-card-id="b"><button id="b"></button></section><button id="外"></button>'

    document.getElementById('a')?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }))
    expect(このカードを触った直後('a')).toBe(true)
    expect(このカードを触った直後('b')).toBe(false)

    document.getElementById('b')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    expect(このカードを触った直後('a')).toBe(false)
    expect(このカードを触った直後('b')).toBe(true)

    document.getElementById('外')?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }))
    expect(このカードを触った直後('b')).toBe(false)
  })

  it('ブラウザの操作の合図が切れていれば、同じカードでも写さない', () => {
    vi.stubGlobal('navigator', { ...navigator, userActivation: { isActive: false } })
    触った所を見張る()
    document.body.innerHTML = '<section data-card-id="a"><button id="a"></button></section>'
    document.getElementById('a')?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }))
    expect(このカードを触った直後('a')).toBe(false)
  })
})
