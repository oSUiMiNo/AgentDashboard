import { renderHook } from '@testing-library/react'
import { createRef } from 'react'
import { OPS_RESERVE_VAR, opsReserve, useOpsReserve } from './useOpsReserve'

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

describe('useOpsReserve', () => {
  it('操作の群が外れたら、前に測った空きを行から外す', () => {
    const row = document.createElement('div')
    row.style.setProperty(OPS_RESERVE_VAR, '106px')
    const rowRef = { current: row }
    const opsRef = createRef<HTMLElement>()
    renderHook(() => useOpsReserve(rowRef, opsRef, false))
    expect(row.style.getPropertyValue(OPS_RESERVE_VAR)).toBe('')
  })

  it('操作の群が在れば、測った空きを行へ書く', () => {
    const row = document.createElement('div')
    const ops = document.createElement('div')
    renderHook(() => useOpsReserve({ current: row }, { current: ops }, true))
    expect(row.style.getPropertyValue(OPS_RESERVE_VAR)).toMatch(/^\d+px$/)
  })
})
