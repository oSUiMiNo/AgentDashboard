import { foldMotion, type RenderedRow } from './foldMotion'
import { foldBudget } from './foldBudget'

it('3区画が動いている間は差分の開きと写しと光を省き、100msの薄れだけを再生する', () => {
  const doc = document.implementation.createHTMLDocument()
  const layers = Array.from({ length: 4 }, () => doc.createElement('div'))
  const budget = foldBudget(doc)
  const layer = layers[3]
  const motion = foldMotion('sample', layer)
  const surface = doc.createElement('div')
  const lines = doc.createElement('div')
  lines.className = 'diff-preview-lines'
  for (let i = 0; i < 16; i++) lines.append(doc.createElement('div'))
  surface.append(lines)
  const animate = vi.fn(() => ({ cancel: vi.fn() } as unknown as Animation))
  layer.animate = lines.animate = surface.animate = animate
  const rendered: RenderedRow[] = [{
    box: surface, surface, foldId: 'f', owners: ['edit'],
    row: { kind: 'diff-preview', id: 'line', ownerId: 'edit', activityId: 'a', foldId: 'f', depth: 0, expanded: false },
  }]
  try {
    motion.enter(surface)
    expect(animate).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ id: 'fold-unveil', duration: 208 }))
    motion.cancelMotion()
    animate.mockClear()
    const now = performance.now()
    for (const other of layers.slice(0, 3)) expect(budget.request(other, 'lively', now, 436)).toBe('lively')
    motion.enter(surface)
    expect(motion.playGather(rendered, ['edit'], 'lively', now)).toBe(100)
    expect(motion.hasFlight()).toBe(false)
    motion.playReceipt([], new Map())
    expect(animate).toHaveBeenCalledExactlyOnceWith([{ opacity: 1 }, { opacity: 0 }],
      expect.objectContaining({ id: 'fold-gather', duration: 100, easing: 'ease-out' }))
    expect(layer.childElementCount).toBe(0)
  } finally {
    motion.cancelMotion()
    for (const pane of layers) budget.cancel(pane)
  }
})
