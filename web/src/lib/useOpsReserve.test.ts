import { opsReserve } from './useOpsReserve'

describe('opsReserve', () => {
  it('行の右端が操作の群の下へ潜るぶんに、隙間を足した幅を返す', () => {
    // 行の右端 315・群の左端 217：98px 潜る。隙間 8px を足して 106
    expect(opsReserve(315, 217)).toBe(106)
  })

  it('小数は切り上げる', () => {
    expect(opsReserve(315.2, 217)).toBe(107)
  })

  it('潜らなければ空けない', () => {
    expect(opsReserve(200, 217)).toBe(0)
    expect(opsReserve(217, 217)).toBe(0)
  })

  it('まだ測れていない（どちらも 0）ときは空けない', () => {
    expect(opsReserve(0, 0)).toBe(0)
  })
})
