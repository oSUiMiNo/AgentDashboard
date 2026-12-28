import { describe, expect, it } from 'vitest'
import { 控えを持つ長さ } from '@/lib/sendRestoreWindow'

const MIB = 1024 * 1024

describe('控えを持つ長さ', () => {
  it('画像が無ければ基本の長さのまま', () => {
    expect(控えを持つ長さ(20_000, 0)).toBe(20_000)
  })

  it('画像の合計 1 MiB あたり 0.1 秒伸ばす', () => {
    expect(控えを持つ長さ(20_000, 10 * MIB)).toBe(21_000)
    expect(控えを持つ長さ(20_000, 100 * MIB)).toBe(30_000)
  })

  it('伸ばすのは最大 60 秒まで', () => {
    expect(控えを持つ長さ(20_000, 1024 * MIB)).toBe(80_000)
  })

  it('文の中へ画像を貼る1回につき 5 秒足す', () => {
    expect(控えを持つ長さ(20_000, 0, 5)).toBe(45_000)
  })

  it('1 MiB 未満は切り捨てて伸ばさない', () => {
    expect(控えを持つ長さ(20_000, 500 * 1024)).toBe(20_000)
  })
})
