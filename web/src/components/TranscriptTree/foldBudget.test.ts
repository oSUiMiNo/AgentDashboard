import { createFoldBudget, foldBudget } from './foldBudget'

function clock() {
  const frames = new Map<number, FrameRequestCallback>()
  let id = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
  return {
    frames,
    advance(now: number) {
      const next = [...frames.values()]
      frames.clear()
      for (const callback of next) callback(now)
    },
  }
}

afterEach(() => vi.unstubAllGlobals())

it('同じ文書の同じ区画は重複して数えず、4区画目以降は薄れだけにする', () => {
  const { frames, advance } = clock()
  const doc = document.implementation.createHTMLDocument()
  const budget = foldBudget(doc)
  const panes = Array.from({ length: 4 }, () => doc.createElement('div'))
  for (const pane of panes.slice(0, 3)) {
    expect(foldBudget(doc).request(pane, 'lively', 0, 160)).toBe('lively')
    expect(budget.request(pane, 'lively', 10, 160)).toBe('lively')
  }
  expect(frames.size).toBe(1)
  expect(budget.request(panes[3], 'lively', 20, 160)).toBe('calm')
  expect(budget.request(panes[3], 'still', 20, 160)).toBe('still')
  advance(180)
  expect(frames.size).toBe(0)
  expect(budget.request(panes[3], 'lively', 700, 160)).toBe('lively')
  budget.cancel(panes[3])
  expect(frames.size).toBe(0)
})

it('遅いフレーム1回は許し、続けて遅れたら一時的に薄れへ落とす', () => {
  const { frames, advance } = clock()
  const budget = createFoldBudget()
  const pane = document.createElement('div')
  expect(budget.request(pane, 'lively', 0, 160)).toBe('lively')
  advance(16)
  advance(50)
  expect(budget.request(pane, 'lively', 50, 160)).toBe('lively')
  advance(67)
  advance(100)
  advance(133)
  expect(budget.request(pane, 'lively', 134, 160)).toBe('calm')
  advance(211)
  expect(frames.size).toBe(0)
  expect(budget.request(pane, 'lively', 1000, 160)).toBe('lively')
  budget.cancel(pane)
  expect(frames.size).toBe(0)
})

it('静止と控えめでは監視を始めず、別の文書とは枠を共有しない', () => {
  const { frames } = clock()
  const budget = foldBudget(document)
  expect(budget).not.toBe(foldBudget(document.implementation.createHTMLDocument()))
  for (const mode of ['calm', 'still'] as const) {
    expect(budget.request(document.body, mode, 0, 160)).toBe(mode)
  }
  expect(frames.size).toBe(0)
})
