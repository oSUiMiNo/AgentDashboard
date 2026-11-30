import { describe, expect, it } from 'vitest'
import { keyTarget, nearestPaneIndex, paneLabel, scrollLeftFor } from '@/lib/railPanes'

describe('paneLabel', () => {
  it('0 始まりの添字を「N面中のM面目」へ直す', () => {
    expect(paneLabel(0, 3, 'ファイル')).toBe('3面中の1面目：ファイル')
    expect(paneLabel(2, 3, 'セッション')).toBe('3面中の3面目：セッション')
  })

  it('名前が無いときは「：」以降を付けない', () => {
    expect(paneLabel(1, 4)).toBe('4面中の2面目')
    expect(paneLabel(1, 4, '')).toBe('4面中の2面目')
  })
})

describe('nearestPaneIndex', () => {
  it('レールの左端にいちばん近い左端を持つ面を返す', () => {
    expect(nearestPaneIndex([0, 688, 1376], 0)).toBe(0)
    expect(nearestPaneIndex([-688, 0, 688], 0)).toBe(1)
    expect(nearestPaneIndex([-1000, -312, 376], 0)).toBe(1)
  })

  it('左へはみ出した面と右の面が同じ距離なら、前の面', () => {
    expect(nearestPaneIndex([-344, 344], 0)).toBe(0)
  })

  it('面が無ければ -1', () => {
    expect(nearestPaneIndex([], 0)).toBe(-1)
  })

  it('レールの左端が 0 でなくても、差で測る', () => {
    expect(nearestPaneIndex([112, 800], 100)).toBe(0)
    expect(nearestPaneIndex([-576, 112], 100)).toBe(1)
  })
})

describe('keyTarget', () => {
  it('← は 1 つ前、→ は 1 つ次', () => {
    expect(keyTarget('ArrowLeft', 2, 4)).toBe(1)
    expect(keyTarget('ArrowRight', 1, 4)).toBe(2)
  })

  it('Home は最初、End は最後', () => {
    expect(keyTarget('Home', 2, 4)).toBe(0)
    expect(keyTarget('End', 1, 4)).toBe(3)
  })

  it('端で止まる（回り込まない）', () => {
    expect(keyTarget('ArrowLeft', 0, 4)).toBeNull()
    expect(keyTarget('ArrowRight', 3, 4)).toBeNull()
  })

  it('もう最初・最後にいる Home・End は動かない', () => {
    expect(keyTarget('Home', 0, 4)).toBeNull()
    expect(keyTarget('End', 3, 4)).toBeNull()
  })

  it('別のキー・面が無い・起点が範囲外なら null', () => {
    expect(keyTarget('ArrowUp', 1, 4)).toBeNull()
    expect(keyTarget('Enter', 1, 4)).toBeNull()
    expect(keyTarget('ArrowRight', 0, 0)).toBeNull()
    expect(keyTarget('ArrowRight', -1, 4)).toBeNull()
    expect(keyTarget('ArrowRight', 4, 4)).toBeNull()
  })

  it('面が 1 つだけなら、どのキーでも動かない', () => {
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
      expect(keyTarget(key, 0, 1)).toBeNull()
    }
  })
})

describe('scrollLeftFor', () => {
  it('面の左端をレールの左端へ合わせる送り量を返す', () => {
    expect(scrollLeftFor(688, 0, 0)).toBe(688)
    expect(scrollLeftFor(100, 0, 300)).toBe(400)
    expect(scrollLeftFor(-100, 0, 300)).toBe(200)
  })

  it('レールの左端が 0 でなくても、差で測る', () => {
    expect(scrollLeftFor(812, 12, 0)).toBe(800)
  })

  it('すでに揃っていれば今の位置のまま', () => {
    expect(scrollLeftFor(12, 12, 340)).toBe(340)
  })
})
