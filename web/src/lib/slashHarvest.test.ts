import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as slashCandidates from './slashCandidates'
import { collectCandidates, forgetHarvests, keptHarvest } from './slashHarvest'

const EMPTY = { candidates: [], hidden: 0, unreadable: 0, truncated: false }

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  forgetHarvests()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('同じ PC・同じ PJT の画面が何枚開いても、読みに行くのは1回だけ', async () => {
  const harvest = vi.spyOn(slashCandidates, 'harvestCandidates').mockResolvedValue(EMPTY)
  await Promise.all([collectCandidates('local', '/p'), collectCandidates('local', '/p'), collectCandidates('local', '/p')])
  await collectCandidates('local', '/p')
  expect(harvest).toHaveBeenCalledTimes(1)
  await collectCandidates('local', '/q')
  await collectCandidates('pc2', '/p')
  expect(harvest).toHaveBeenCalledTimes(3)
})

it('時間がたったら集め直す。その間も、前に集めたものを返せる', async () => {
  const harvest = vi.spyOn(slashCandidates, 'harvestCandidates').mockResolvedValue(EMPTY)
  expect(keptHarvest('local', '/p')).toBeNull()
  await collectCandidates('local', '/p')
  vi.advanceTimersByTime(60_000)
  expect(keptHarvest('local', '/p')).toEqual(EMPTY)
  await collectCandidates('local', '/p')
  expect(harvest).toHaveBeenCalledTimes(2)
})

it('つながらず1件も読めなかった回は残さず、次に開いたときに読み直す', async () => {
  const harvest = vi.spyOn(slashCandidates, 'harvestCandidates').mockResolvedValue({ ...EMPTY, unreadable: 1 })
  await collectCandidates('local', '/p')
  expect(keptHarvest('local', '/p')).toBeNull()
  await collectCandidates('local', '/p')
  expect(harvest).toHaveBeenCalledTimes(2)
})

it('失敗は残さず、次に開いたときに読み直す', async () => {
  const harvest = vi.spyOn(slashCandidates, 'harvestCandidates').mockRejectedValueOnce(new Error('x')).mockResolvedValue(EMPTY)
  await expect(collectCandidates('local', '/p')).rejects.toThrow('x')
  expect(keptHarvest('local', '/p')).toBeNull()
  await collectCandidates('local', '/p')
  expect(harvest).toHaveBeenCalledTimes(2)
})
