import { describe, expect, it } from 'vitest'
import { findMark, followed, shownIndex, stepFrom } from './relayMark'

const items = [
  { pick: 'a', line: 2 },
  { pick: 'b', line: 3 },
  { pick: 'a', line: 8 },
]

describe('手元の印の計算', () => {
  it('同じ文の行を追い、同じ文が2つあれば近い位置の方にする', () => {
    expect(findMark(items, { pick: 'b', line: 9 })).toBe(1)
    expect(findMark(items, { pick: 'a', line: 7 })).toBe(2)
    expect(findMark(items, { pick: 'a', line: 1 })).toBe(0)
    expect(findMark(items, { pick: 'z', line: 2 })).toBe(-1)
  })

  it('印が無いか、文が画面から消えたら、端末のカーソルに付く', () => {
    expect(shownIndex(items, null, 1)).toBe(1)
    expect(shownIndex(items, { pick: 'z', line: 2 }, 1)).toBe(1)
    expect(shownIndex(items, { pick: 'a', line: 8 }, 1)).toBe(2)
  })

  it('一覧の中は手元で動き、端では先があるときだけ端末へ出る', () => {
    const none = { above: false, below: false }
    expect(stepFrom(1, 'down', 3, none)).toEqual({ index: 2 })
    expect(stepFrom(1, 'up', 3, none)).toEqual({ index: 0 })
    expect(stepFrom(0, 'up', 3, none)).toBeNull()
    expect(stepFrom(2, 'down', 3, none)).toBeNull()
    expect(stepFrom(2, 'down', 3, { above: false, below: true })).toEqual({ edge: 'down' })
    expect(stepFrom(0, 'up', 3, { above: true, below: false })).toEqual({ edge: 'up' })
  })

  it('端から送り出した印は、端末のカーソルが追いつくまで残し、追いついたら手放す', () => {
    const mark = { pick: 'b', line: 3, place: 'p', follow: 'down' as const }
    expect(followed(items, mark, 0)).toBe(false)
    expect(followed(items, mark, 1)).toBe(true)
    expect(followed(items, mark, 2)).toBe(true)
    expect(followed(items, { ...mark, follow: 'up' }, 2)).toBe(false)
    expect(followed(items, { ...mark, follow: null }, 1)).toBe(false)
    expect(followed(items, { ...mark, pick: 'z' }, 0)).toBe(true)
  })
})
