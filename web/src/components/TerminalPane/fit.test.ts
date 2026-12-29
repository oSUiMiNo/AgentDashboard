import { describe, expect, it, vi } from 'vitest'
import {
  availableWidth,
  CONTAINER_PADDING,
  DEFAULT_ROWS,
  FONT_DEBOUNCE_MS,
  fontSizeFor,
  GRID_COLS,
  MAX_FONT_SIZE,
  measureCharWidth,
  MIN_FONT_SIZE,
  ROWS_DEBOUNCE_MS,
  MIN_ROWS,
  rowsFor,
  steadyRows,
  WIDTH_SLACK,
} from './fit'

/**
 * 端末の格子を入れ物に合わせる規則（テスト計画 TP1・設計§3）。
 *
 * DOM は読まない。文字の幅は字で渡す。`measureCharWidth` だけは canvas が要るので、
 * 2D 文脈を偽の物に差し替えて確かめる（jsdom の素の `getContext('2d')` は null）。
 */

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('availableWidth', () => {
  it('区画 672px から余白と端数の余裕を引く', () => {
    expect(availableWidth(672)).toBe(672 - CONTAINER_PADDING * 2 - WIDTH_SLACK)
    expect(availableWidth(672)).toBe(662)
  })

  it('狭い入れ物でも余白のぶんを引く', () => {
    expect(availableWidth(100)).toBe(90)
  })

  it('0 は 0', () => {
    expect(availableWidth(0)).toBe(0)
  })

  it('負の幅は 0 で止まる', () => {
    expect(availableWidth(-5)).toBe(0)
  })

  it('壊れた値（NaN）は 0 に倒す', () => {
    expect(availableWidth(Number.NaN)).toBe(0)
  })
})

describe('fontSizeFor', () => {
  it('十分に広ければ上限 10px のまま', () => {
    expect(fontSizeFor(1000, 6.0)).toBe(MAX_FONT_SIZE)
  })

  it('区画 672px・1文字 6.0px なら 9.0px', () => {
    expect(fontSizeFor(654, 6.0)).toBe(9.0)
  })

  it('幅390px 相当なら 5.1px（切り下げた値）', () => {
    expect(fontSizeFor(372, 6.0)).toBe(5.1)
  })

  it('極端に狭ければ下限 4px で止まる', () => {
    expect(fontSizeFor(10, 6.0)).toBe(MIN_FONT_SIZE)
  })

  it('1文字の幅が測れていない（0・負・NaN）ときは縮めない', () => {
    expect(fontSizeFor(654, 0)).toBe(MAX_FONT_SIZE)
    expect(fontSizeFor(654, -1)).toBe(MAX_FONT_SIZE)
    expect(fontSizeFor(654, Number.NaN)).toBe(MAX_FONT_SIZE)
  })

  it('四捨五入・切り上げではなく 0.1px 切り下げになる', () => {
    expect(fontSizeFor(659.5, 6.0)).toBe(9.1)
  })

  it('1文字 5.5px の環境（Consolas 相当）なら 9.9px', () => {
    expect(fontSizeFor(654, 5.5)).toBe(9.9)
  })

  it('使える幅が壊れていても縮めない', () => {
    expect(fontSizeFor(Number.NaN, 6.0)).toBe(MAX_FONT_SIZE)
  })
})

describe('steadyRows', () => {
  it('10行以上入るなら、入る行数にする', () => {
    expect(steadyRows(32, 40)).toBe(32)
    expect(steadyRows(MIN_ROWS, 40)).toBe(MIN_ROWS)
  })

  it('10行も入らない高さに押し縮められたら、いまの行数を変えない', () => {
    expect(steadyRows(9, 21)).toBe(21)
    expect(steadyRows(1, 21)).toBe(21)
  })

  it('いまの行数が下限より少なくても、下限までは戻す', () => {
    expect(steadyRows(1, 1)).toBe(MIN_ROWS)
  })
})

describe('rowsFor', () => {
  it('高さ1420px・行の高さ12px なら 117行', () => {
    expect(rowsFor(1420, 12)).toBe(117)
  })

  it('高さ400px・行の高さ12px なら 32行', () => {
    expect(rowsFor(400, 12)).toBe(32)
  })

  it('窓が高い（1580px）なら 130行', () => {
    expect(rowsFor(1580, 12)).toBe(131)
  })

  it('入れ物が行の高さより小さくても最低1行', () => {
    expect(rowsFor(5, 12)).toBe(1)
  })

  it('行の高さが測れていない（0・負）ときは既定の 40', () => {
    expect(rowsFor(400, 0)).toBe(DEFAULT_ROWS)
    expect(rowsFor(400, -1)).toBe(DEFAULT_ROWS)
  })

  it('高さが壊れている（NaN）ときは既定の 40', () => {
    expect(rowsFor(Number.NaN, 12)).toBe(DEFAULT_ROWS)
  })
})

describe('定数', () => {
  it('決めた値のまま', () => {
    expect(GRID_COLS).toBe(120)
    expect(DEFAULT_ROWS).toBe(40)
    expect(MIN_FONT_SIZE).toBe(4)
    expect(MAX_FONT_SIZE).toBe(10)
    expect(CONTAINER_PADDING).toBe(4)
    expect(WIDTH_SLACK).toBe(2)
    expect(FONT_DEBOUNCE_MS).toBe(100)
    expect(ROWS_DEBOUNCE_MS).toBe(150)
  })
})

describe('measureCharWidth', () => {
  function stubContext(width: number) {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () =>
        ({
          font: '',
          measureText: () => ({ width }),
        }) as unknown as CanvasRenderingContext2D,
    )
  }

  it('120文字ぶんの幅から1文字の幅を出す', () => {
    stubContext(120 * 6.02)
    expect(measureCharWidth('monospace', 10)).toBeCloseTo(6.02, 5)
  })

  it('devicePixelRatio を変えても値は変わらない', () => {
    stubContext(120 * 6.02)
    vi.stubGlobal('devicePixelRatio', 2)
    expect(measureCharWidth('monospace', 10)).toBeCloseTo(6.02, 5)
  })

  it('2D 文脈が取れなければ -1', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    expect(measureCharWidth('monospace', 10)).toBe(-1)
  })

  it('幅が 0 なら -1', () => {
    stubContext(0)
    expect(measureCharWidth('monospace', 10)).toBe(-1)
  })

  it('document が無ければ -1', () => {
    vi.stubGlobal('document', undefined)
    expect(measureCharWidth('monospace', 10)).toBe(-1)
  })
})
