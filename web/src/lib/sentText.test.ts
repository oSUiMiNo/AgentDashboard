import { describe, expect, it } from 'vitest'
import { sameSentText } from './sentText'

describe('送った文と、記録に残った文の突き合わせ', () => {
  it('画像つきで送った文は、記録の [Image #N] を外して同じと見なす', () => {
    expect(sameSentText('[Image #27] 直して', '直して')).toBe(true)
    expect(sameSentText('[Image #1] [Image #2]\n1行目\n2行目', '1行目\n2行目')).toBe(true)
    expect(sameSentText('[Image #3]', '')).toBe(true)
  })

  it('違う文と、画像の無い文の空白の違いは、同じと見なさない', () => {
    expect(sameSentText('[Image #27] 直して', '消して')).toBe(false)
    expect(sameSentText('直して ', '直して')).toBe(false)
    expect(sameSentText('直して', '')).toBe(false)
  })
})
