import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { foldMotion, summary, type RenderedRow } from './foldMotion'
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

describe('しまう写しの要約（summary）', () => {
  const CARD = '11111111-2222-3333-4444-555555555555'
  beforeEach(() => {
    clearAllTranscripts()
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0)
      return 0
    })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    clearAllTranscripts()
  })

  it('発言は「発言」と数え、思考・ツールと同じ語順で並べる', () => {
    appendNodes(CARD, [
      { id: 'k1', parent: null, ts: 0, branch: 0, node: { kind: 'thinking', text: '考え' } },
      { id: 'a1', parent: null, ts: 0, branch: 0, node: { kind: 'assistant_text', text: 'やります' } },
      { id: 'a2', parent: null, ts: 0, branch: 0, node: { kind: 'assistant_text', text: 'もう1つ' } },
      {
        id: 't1', parent: 'a1', ts: 0, branch: 0,
        node: { kind: 'tool_call', name: 'Bash', input: {}, result: {}, status: 'ok', subagent: null },
      },
    ])
    expect(summary(CARD, ['k1', 'a1', 'a2', 't1']).label).toBe('思考・発言 2・コマンド')
    expect(summary(CARD, ['a1']).label).toBe('発言')
  })

  it('機械の吹き出しは「吹き出し」と数え、発言の後ろ・コマンドの前に並べる', () => {
    appendNodes(CARD, [
      { id: 'a1', parent: null, ts: 0, branch: 0, node: { kind: 'assistant_text', text: 'やります' } },
      { id: 'b1', parent: null, ts: 0, branch: 0, node: { kind: 'user_message', text: '通知', origin: { kind: 'task_notification' } } },
      {
        id: 't1', parent: 'a1', ts: 0, branch: 0,
        node: { kind: 'tool_call', name: 'Bash', input: {}, result: {}, status: 'ok', subagent: null },
      },
    ])
    expect(summary(CARD, ['t1', 'b1', 'a1']).label).toBe('発言・吹き出し・コマンド')
  })
})
