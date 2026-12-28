import { describe, expect, it } from 'vitest'
import { paneZones, panesToDrop } from './nearPanes'

/** 幅672px の区画が 16px の間隔で並ぶ。`scroll` は送った量 */
const row = (count: number, scroll = 0) =>
  Array.from({ length: count }, (_, at) => ({
    id: `p${at}`,
    left: at * 688 - scroll,
    right: at * 688 + 672 - scroll,
  }))
const view = { left: 0, right: 1400 }

describe('paneZones', () => {
  it('窓に掛かる区画と、左右1画面ぶんの隣を分ける', () => {
    expect(paneZones(view, row(10))).toEqual({ visible: ['p0', 'p1', 'p2'], near: ['p3', 'p4'] })
  })

  it('隣は左右の両方を、近い順に並べる', () => {
    const zones = paneZones(view, row(20, 688 * 8))
    expect(zones.visible).toEqual(['p8', 'p9', 'p10'])
    expect(zones.near).toEqual(['p7', 'p11', 'p6', 'p12', 'p5'])
  })

  it('端が触れるだけの区画は、掛かっていないとする', () => {
    expect(paneZones({ left: 0, right: 688 }, row(2)).visible).toEqual(['p0'])
  })
})

describe('panesToDrop', () => {
  const seen = new Map([
    ['a', 5],
    ['b', 1],
    ['c', 3],
    ['d', 2],
  ])

  it('上限までは何も戻さない', () => {
    expect(panesToDrop(['a', 'b'], () => false, new Set(), seen, 2)).toEqual([])
  })

  it('長く見ていない物から戻す', () => {
    expect(panesToDrop(['a', 'b', 'c', 'd'], () => false, new Set(), seen, 2)).toEqual(['b', 'd'])
  })

  it('残す区画は戻さず、隣は後に回す', () => {
    expect(panesToDrop(['a', 'b', 'c', 'd'], (id) => id === 'b', new Set(['d']), seen, 2)).toEqual([
      'c',
      'a',
    ])
  })

  it('残す区画だけで上限を超えるなら、超えたままにする', () => {
    expect(panesToDrop(['a', 'b', 'c'], () => true, new Set(), seen, 1)).toEqual([])
  })
})
