import { describe, expect, it } from 'vitest'
import { sameSentText } from './sentText'

describe('送った文と、記録に残った文の突き合わせ', () => {
  it('画像つきで送った文は、記録の [Image #N] を外して同じと見なす', () => {
    expect(sameSentText('[Image #27] 直して', '直して')).toBe(true)
    expect(sameSentText('[Image #1] [Image #2]\n1行目\n2行目', '1行目\n2行目')).toBe(true)
    expect(sameSentText('[Image #3]', '')).toBe(true)
  })

  it('文の途中に画像を入れて記録に空白が足されても、同じと見なす', () => {
    expect(sameSentText('ここの[Image #4] を直して', 'ここのを直して')).toBe(true)
    expect(sameSentText('A[Image #1] B[Image #2] ', 'AB')).toBe(true)
    expect(sameSentText('ここの[Image #4] を直して', 'そこのを直して')).toBe(false)
  })

  it('違う文と、画像の無い文の空白の違いは、同じと見なさない', () => {
    expect(sameSentText('[Image #27] 直して', '消して')).toBe(false)
    expect(sameSentText('直して ', '直して')).toBe(false)
    expect(sameSentText('直して', '')).toBe(false)
  })

  it('本物の claude が改行のある文の途中へ画像を入れた記録と、送った文が一致する', () => {
    expect(
      sameSentText('1行目です。\n一つ目は[Image #1] で、\n二つ目は[Image #2] です。', '1行目です。\n一つ目はで、\n二つ目はです。'),
    ).toBe(true)
  })

  it('画像の印のほかの空白と改行が違えば、別の文と見なす', () => {
    expect(sameSentText('[Image #17] foobar', 'foo bar')).toBe(false)
    expect(sameSentText('[Image #17] foo  bar', 'foo bar')).toBe(false)
    expect(sameSentText('a\n[Image #2] b', 'a b')).toBe(false)
    expect(sameSentText('a\n[Image #2] b', 'a\nb')).toBe(true)
    expect(sameSentText('ここの[Image #4]  を直して', 'ここの を直して')).toBe(true)
  })

  it('送った画像の枚数を渡すと、画像の有無が食い違う記録は別の文と見なす', () => {
    expect(sameSentText('見て', '見て', 1)).toBe(false)
    expect(sameSentText('[Image #3] 見て', '見て', 1)).toBe(true)
    expect(sameSentText('[Image #3] 見て', '見て', 0)).toBe(false)
    expect(sameSentText('[Image #1] の意味', '[Image #1] の意味', 0)).toBe(true)
  })

  it('途中で切られた記録の文は、手前までが送った文の頭と一致すれば同じと見なす', () => {
    expect(sameSentText('あいう…（6バイトを省略）', 'あいうえお')).toBe(true)
    expect(sameSentText('[Image #3] あい[Image #4] う…（6バイトを省略）', 'あいうえお', 2)).toBe(true)
    expect(sameSentText('あい[Ima…（9バイトを省略）', 'あいうえお')).toBe(true)
    expect(sameSentText('かきく…（6バイトを省略）', 'あいうえお')).toBe(false)
  })

  it('人が字として書いた番号は、送った文にも同じ字が在れば一致する', () => {
    expect(sameSentText('[Image #5] [Image #1] の意味', '[Image #1] の意味')).toBe(true)
    expect(sameSentText('[Image #5] これは[Image #1]', 'これは[Image #1]')).toBe(true)
    expect(sameSentText('[Image #5] 前の[Image #1] 後', '前の[Image #2] 後')).toBe(false)
  })
})
