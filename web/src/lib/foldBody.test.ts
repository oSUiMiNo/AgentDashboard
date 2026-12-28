import type { FlatRow } from '@/stores/transcript'
import { bodyIdOf, outerIndexOf, outerItemsOf, outerKeyOf } from './foldBody'

const rows = Array.from({ length: 10 }, (_, i) => ({ id: `r${i}` }) as unknown as FlatRow)
const spans = [
  { from: 1, to: 4, level: 0 },
  { from: 2, to: 4, level: 1 },
  { from: 6, to: 6, level: 0 },
  { from: 7, to: 9, level: 0 },
]

describe('開いた範囲の中身を1項目にまとめる', () => {
  it('いちばん外の範囲だけを1項目にし、行の番号と外の項目の番号を対応づける', () => {
    const items = outerItemsOf(rows, spans)
    expect(items).toEqual([
      { kind: 'row', index: 0 },
      { kind: 'row', index: 1 },
      { kind: 'body', head: 1, to: 4 },
      { kind: 'row', index: 5 },
      { kind: 'row', index: 6 },
      { kind: 'row', index: 7 },
      { kind: 'body', head: 7, to: 9 },
    ])
    expect(rows.map((_, i) => outerIndexOf(items, i))).toEqual([0, 1, 2, 2, 2, 3, 4, 5, 6, 6])
    expect(outerIndexOf(items, 10)).toBe(-1)
    expect(items.map((item) => outerKeyOf(rows, item))).toEqual(['r0', 'r1', bodyIdOf('r1'), 'r5', 'r6', 'r7', bodyIdOf('r7')])
  })

  it('開いた範囲が無ければ、行と外の項目は1対1', () => {
    expect(outerItemsOf(rows.slice(0, 3), []).map((item) => item.kind)).toEqual(['row', 'row', 'row'])
  })
})

it('送った直後の控えと入れ替わった行は、控えの鍵のまま並ぶ', () => {
  const rows = [{ kind: 'node', id: 'u1', key: '#sent-echo:1' }, { kind: 'node', id: 'u2' }] as unknown as FlatRow[]
  expect(outerItemsOf(rows, []).map((item) => outerKeyOf(rows, item))).toEqual(['#sent-echo:1', 'u2'])
})
