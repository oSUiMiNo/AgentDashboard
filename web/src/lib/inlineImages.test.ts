import { describe, expect, it } from 'vitest'
import {
  insertInlineMark,
  keepNewestMarks,
  orderForSending,
  sentMarkImages,
  splitInlineMarks,
  withoutInlineMarks,
  withoutSentMarks,
} from './inlineImages'

const A = String.fromCodePoint(0xe900)
const B = String.fromCodePoint(0xe901)

describe('入力欄の中の画像の印', () => {
  it('送る順は、文に入れていない画像が付けた順、そのあと文に入れた画像が文の順', () => {
    const images = [{ mark: A }, { mark: null }, { mark: B }, { mark: '\ue902' }]
    expect(orderForSending(`前${B}${A}後`, images).map((one) => one.mark)).toEqual([null, '\ue902', B, A])
  })

  it('送る文から印を外し、画像ごとの位置を文字の数で返す', () => {
    expect(splitInlineMarks(`😀の${B}と${A}だ`, [A, B, '\ue905'])).toEqual({ text: '😀のとだ', at: [3, 2, null] })
    expect(splitInlineMarks('印の無い文', [null])).toEqual({ text: '印の無い文', at: [null] })
  })

  it('もう文の中に在る画像を入れ直すと、移る', () => {
    expect(insertInlineMark(`あ${A}いう`, A, 4)).toEqual({ text: `あいう${A}`, caret: 4 })
    expect(insertInlineMark(`あいう${A}`, A, 1)).toEqual({ text: `あ${A}いう`, caret: 2 })
  })

  it('印を写して貼ると、新しい方だけが残る', () => {
    expect(keepNewestMarks(`${A}あい`, `${A}あい${A}`, 4)).toEqual({ text: `あい${A}`, caret: 3 })
    expect(keepNewestMarks(`あい${A}`, `${A}あい${A}`, 1)).toEqual({ text: `${A}あい`, caret: 1 })
    expect(keepNewestMarks('あ', 'あい', 2)).toEqual({ text: 'あい', caret: 2 })
  })

  it('画像の無い印を消す', () => {
    expect(withoutInlineMarks(`あ${A}い${B}`, [A])).toBe(`あい${B}`)
    expect(withoutInlineMarks(`あ${A}い${B}`, 'all')).toBe('あい')
  })
})

describe('送った文の [Image #N]', () => {
  it('番号の小さい順に、画像の並びと対応させる', () => {
    expect([...sentMarkImages('ここの[Image #8] と[Image #7] だ', 2)]).toEqual([[7, 0], [8, 1]])
  })

  it('人が字として打った番号は、画像と見なさない', () => {
    expect([...sentMarkImages('[Image #40] 「[Image #1]」みたいなのは', 1)]).toEqual([[40, 0]])
    expect([...sentMarkImages('これは「[Image #1]」の続き [Image #5]', 1)]).toEqual([[5, 0]])
    expect([...sentMarkImages('[Image #1] と書いただけ', 0)]).toEqual([])
  })

  it('画像より番号が少ないときは、取り違えないように対応させない', () => {
    expect([...sentMarkImages('[Image #1] 2枚', 2)]).toEqual([])
  })

  it('写す文からは、画像に対応する番号だけを外す', () => {
    const own = sentMarkImages('[Image #40] 「[Image #1]」みたい', 1)
    expect(withoutSentMarks('[Image #40] 「[Image #1]」みたい', own)).toBe('「[Image #1]」みたい')
  })
})
