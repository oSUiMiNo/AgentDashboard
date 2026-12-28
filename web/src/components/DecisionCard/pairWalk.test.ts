import { describe, expect, it } from 'vitest'
import { walkPair, type PairChoice } from './pairWalk'

const subs = { yes: 2, no: 1 }
const at = (side: 'yes' | 'no', sub = -1): PairChoice => ({ side, sub })

describe('大きい2つのボタンの歩き方', () => {
  it('← は左、→ は右の大きいボタンへ。もう居れば動かない', () => {
    expect(walkPair(at('no', 0), 'left', subs)).toEqual(at('yes'))
    expect(walkPair(at('yes'), 'left', subs)).toEqual(at('yes'))
    expect(walkPair(at('yes', 1), 'right', subs)).toEqual(at('no'))
    expect(walkPair(at('no'), 'right', subs)).toEqual(at('no'))
  })

  it('↑↓ は 左 → 左の下 → 右 → 右の下 の順に1つずつ。端で止まる', () => {
    const down = [at('yes'), at('yes', 0), at('yes', 1), at('no'), at('no', 0)]
    let now = at('yes')
    for (const next of down.slice(1)) {
      now = walkPair(now, 'down', subs)!
      expect(now).toEqual(next)
    }
    expect(walkPair(now, 'down', subs)).toEqual(at('no', 0))
    for (const next of down.slice(0, -1).reverse()) {
      now = walkPair(now, 'up', subs)!
      expect(now).toEqual(next)
    }
    expect(walkPair(now, 'up', subs)).toEqual(at('yes'))
  })

  it('左の下に何も無ければ、↓ は右へ移る', () => {
    expect(walkPair(at('yes'), 'down', { yes: 0, no: 1 })).toEqual(at('no'))
    expect(walkPair(at('no'), 'down', { yes: 0, no: 1 })).toEqual(at('no', 0))
  })

  it('印の場所が分からなければ、← ↑ ↓ は左、→ は右', () => {
    expect(walkPair(null, 'down', subs)).toEqual(at('yes'))
    expect(walkPair(null, 'right', subs)).toEqual(at('no'))
  })

  it('小さい選択肢が2つのボタンの下に並ぶ幅では、どちらのボタンからも ↓ で下へ、↑ で上のボタンへ戻る', () => {
    const one = { yes: 2, no: 0 }
    const below = () => true
    expect(walkPair(at('yes'), 'down', one, below)).toEqual(at('yes', 0))
    expect(walkPair(at('no'), 'down', one, below)).toEqual(at('yes', 0))
    expect(walkPair(at('yes', 0), 'down', one, below)).toEqual(at('yes', 1))
    expect(walkPair(at('yes', 1), 'down', one, below)).toEqual(at('yes', 1))
    expect(walkPair(at('yes', 0), 'up', one, below)).toEqual(at('yes'))
    expect(walkPair(at('no'), 'up', one, below)).toEqual(at('no'))
    expect(walkPair(at('yes'), 'down', { yes: 0, no: 1 }, below)).toEqual(at('no', 0))
    expect(walkPair(at('no'), 'down', { yes: 0, no: 0 }, below)).toEqual(at('no'))
  })

  it('両側に小さい選択肢があれば、狭い幅でも左から順に通る', () => {
    expect(walkPair(at('yes', 1), 'down', subs, () => true)).toEqual(at('no'))
  })

  it('矢印ではないキーは null', () => {
    expect(walkPair(at('yes'), 'enter', subs)).toBeNull()
  })
})
