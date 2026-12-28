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
  const 番号なし = (count: number) => Array.from({ length: count }, () => ({}))
  const 番号つき = (...numbers: number[]) => numbers.map((number) => ({ number }))

  it('画像の番号が記録に在れば、その番号だけを画像の並びと対応させる', () => {
    expect([...sentMarkImages('[Image #1] を例に、ここ[Image #6] を直す', 番号つき(6))]).toEqual([[6, 0]])
    expect([...sentMarkImages('前の「[Image #99]」とこの[Image #7] を比較', 番号つき(7))]).toEqual([[7, 0]])
    expect([...sentMarkImages('[Image #45] と[Image #44] だ', 番号つき(44, 45))]).toEqual([[44, 0], [45, 1]])
    expect([...sentMarkImages('番号が出てこない', 番号つき(3))]).toEqual([])
  })

  it('番号の無い古い記録は、違う番号の数が画像と同じなら、小さい順に対応させる', () => {
    expect([...sentMarkImages('ここの[Image #8] と[Image #7] だ', 番号なし(2))]).toEqual([[7, 0], [8, 1]])
    expect([...sentMarkImages('[Image #1] と書いただけ', 番号なし(0))]).toEqual([])
  })

  it('番号の無い古い記録は、文の頭に画像と同じ数の番号が並んでいれば、それを対応させる', () => {
    expect([...sentMarkImages('[Image #40] 「[Image #1]」みたいなのは', 番号なし(1))]).toEqual([[40, 0]])
  })

  it('番号の無い古い記録は、どちらでもなければ字のまま残す', () => {
    expect([...sentMarkImages('これは「[Image #1]」の続き [Image #5]', 番号なし(1))]).toEqual([])
    expect([...sentMarkImages('[Image #1] 2枚', 番号なし(2))]).toEqual([])
  })

  it('写す文からは、画像に対応する番号だけを外す', () => {
    const own = sentMarkImages('[Image #40] 「[Image #1]」みたい', 番号つき(40))
    expect(withoutSentMarks('[Image #40] 「[Image #1]」みたい', own)).toBe('「[Image #1]」みたい')
  })
})
