import type { TreeNode, Node } from './protocol'
import { cancelFiling, dueAt, held, limitReady, newFoldEpoch, reconcileReveal, resolveHeld, setBlocker, startFiling, type RevealEntry, type Source } from './foldReveal'
import { registerFoldViewport, scheduleNearestDeadline } from '@/stores/foldScheduler'

function example() {
  const clock = { now: 0 }
  const tree = { byId: new Map<string, TreeNode>(), children: new Map<string, string[]>(), reveal: newFoldEpoch(1, 10) }
  function put(id: string, node: Node, source: Source = 'stream', parent: string | null = null) {
    const next = { id, node, branch: 0, ts: 11, parent }
    const old = tree.byId.get(id)
    tree.byId.set(id, next)
    if (!old && parent) tree.children.set(parent, [...(tree.children.get(parent) ?? []), id])
    reconcileReveal(tree, next, old, source)
    resolveHeld(tree, clock.now)
    return tree.reveal.entries.get(id)
  }
  return { tree, put, r: tree.reveal, clock }
}

const thinking: Node = { kind: 'thinking', text: '検討' }
const pending: Extract<Node, { kind: 'tool_call' }> = { kind: 'tool_call', name: 'Edit', status: 'pending', result: null, input: {}, subagent: null }
const patch = { filePath: 'a.ts', structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }] }

it.each(['思考', '編集の差分'])('%s は、しまえるようになった時から 4000 ms、収納の96msとは別に数える', kind => {
  const duration = 4000
  const { put, r, clock } = example()
  clock.now = 1000
  const item = put('a', kind === '思考' ? thinking : pending)!
  if (kind === '編集の差分') {
    expect(item.phase).toBe('held')
    expect(dueAt(item)).toBe(Infinity)
    clock.now = 60000
    put('a', { ...pending, result: patch, status: 'ok' })
  }
  const e = r.entries.get('a')!
  const from = clock.now
  expect(e.remainingMs).toBe(duration)
  expect(dueAt(e)).toBe(from + duration)
  startFiling(e, from + duration - 1, 96)
  expect(e.phase).toBe('showing')
  startFiling(e, from + duration, 96)
  expect(e.phase).toBe('filing')
  expect(dueAt(e)).toBe(from + duration + 96)
  setBlocker(e, 'selection', true, from + duration + 95)
  expect(e.phase).toBe('showing')
  expect(e.remainingMs).toBe(600)
})

it('人が触っている理由がすべて消えるまで進めず、仮想化で外れても数え直さない', () => {
  const e = example().put('a', thinking)!
  expect(dueAt(e)).toBe(4000)
  setBlocker(e, 'pointer', true, 1700)
  for (const b of ['focus', 'selection', 'detail'] as const) setBlocker(e, b, true, 2000)
  for (const b of ['focus', 'selection', 'pointer'] as const) setBlocker(e, b, false, 7000)
  expect(dueAt(e)).toBe(Infinity)
  setBlocker(e, 'detail', false, 10000)
  expect(dueAt(e)).toBe(12300)
  startFiling(e, 12300, 96)
  cancelFiling(e, 12321)
  expect(dueAt(e)).toBe(12921)
})

it('待ちの間に開いていた行は、待ちが解けても触っている間は時計が始まらない', () => {
  const { put, r, tree } = example()
  r.status = { kind: 'waiting_permission' }
  const ask = { ...pending, name: 'AskUserQuestion' }
  put('ask', ask)
  const e = put('ask', { ...ask, status: 'ok' })!
  setBlocker(e, 'detail', true, 100)
  r.status = { kind: 'working' }
  resolveHeld(tree, 500)
  expect(e.phase).toBe('showing')
  expect(dueAt(e)).toBe(Infinity)
  setBlocker(e, 'detail', false, 9000)
  expect(dueAt(e)).toBe(13000)
})

it('裏で20件完了、直近4件と読んでいるものと待ちだけを残す', () => {
  const { put, r } = example()
  put('pending', pending)
  for (let i = 0; i < 20; i++) put(String(i), thinking)
  expect(limitReady(r.entries)).toHaveLength(16)
  setBlocker(r.entries.get('1')!, 'pointer', true, 0)
  expect(limitReady(r.entries).sort()).toEqual(Array.from({ length: 16 }, (_, i) => String(i)).filter(s => s !== '1').sort())
})

it('回答待ち、承認待ちでは結果が来ても再開せず、待ち解除後に空の結果も完了にする', () => {
  const { put, r, tree } = example()
  r.status = { kind: 'waiting_permission' }
  const ask = { ...pending, name: 'AskUserQuestion' }
  put('ask', ask)
  expect(put('ask', { ...ask, status: 'ok' })?.phase).toBe('held')
  r.status = { kind: 'working' }
  resolveHeld(tree)
  expect(r.entries.get('ask')?.phase).toBe('showing')
})

it('非同期の子2人のうち機械の終了通知と一致した子と親だけを解く', () => {
  const { tree, put, r } = example()
  r.status = { kind: 'waiting_subagents' }
  r.active = 2
  for (const id of ['x', 'y']) {
    put(id, { ...pending, name: 'Agent', status: 'ok', result: { status: 'async_launched', agentId: id } })
    put(`agent:${id}`, { kind: 'subagent', agent_type: 'test', spawn_depth: 1 }, 'stream', id)
  }
  r.active = 0
  resolveHeld(tree)
  const text = '<task-notification><task-id>x</task-id><status>completed</status></task-notification>'
  put('quote', { kind: 'user_message', origin: { kind: 'human' }, text })
  expect([...r.entries.values()].every(e => e.phase === 'held')).toBe(true)
  put('event', { kind: 'user_message', origin: { kind: 'task_notification' }, text })
  expect(r.entries.get('x')?.phase).toBe('showing')
  expect(r.entries.get('agent:x')?.phase).toBe('showing')
  expect(r.entries.get('y')?.phase).toBe('held')
  expect(r.entries.get('agent:y')?.phase).toBe('held')
  r.status = { kind: 'waiting_input' }
  resolveHeld(tree)
  expect(r.entries.get('y')?.phase).toBe('showing')
})

it('1通で複数の番号を止める知らせは、全部の子を解く', () => {
  const { tree, put, r } = example()
  r.status = { kind: 'waiting_subagents' }
  r.active = 2
  for (const id of ['x', 'y']) {
    put(id, { ...pending, name: 'Agent', status: 'ok', result: { status: 'async_launched', agentId: id } })
    put(`agent:${id}`, { kind: 'subagent', agent_type: 'test', spawn_depth: 1 }, 'stream', id)
  }
  r.active = 0
  resolveHeld(tree)
  const text = '<task-notification><task-id>x</task-id><task-id>y</task-id><status>stopped</status></task-notification>'
  put('event', { kind: 'user_message', origin: { kind: 'task_notification' }, text })
  for (const id of ['x', 'y', 'agent:x', 'agent:y']) expect(r.entries.get(id)?.phase).toBe('showing')
})

it('知らせの行が無くても、パーサが終わったと決めた子は解き、実行中の子は解かない', () => {
  const { tree, put, r } = example()
  r.status = { kind: 'waiting_subagents' }
  r.active = 2
  const child = (id: string, outcome: 'running' | 'stopped') =>
    put(`agent:${id}`, { kind: 'subagent', agent_type: 'test', spawn_depth: 1, progress: { outcome, started_at: 1, last_at: 2, tool_count: 0 } }, 'stream', id)
  for (const id of ['x', 'y']) {
    put(id, { ...pending, name: 'Agent', status: 'ok', result: { status: 'async_launched', agentId: id } })
    child(id, 'running')
  }
  resolveHeld(tree)
  child('x', 'stopped')
  resolveHeld(tree)
  for (const id of ['x', 'agent:x']) expect(r.entries.get(id)?.phase).toBe('showing')
  for (const id of ['y', 'agent:y']) expect(r.entries.get(id)?.phase).toBe('held')
})

it('2区画の期限は1本、同時満期をまとめて進め、破棄してタイマーが残らない', () => {
  vi.useFakeTimers()
  const remove: (() => void)[] = []
  try {
    const received: string[] = []
    for (const card of ['a', 'b']) {
      let deadline = performance.now() + 4000
      remove.push(registerFoldViewport(card, {
        before: vi.fn(), reset: vi.fn(), busy: () => false, deadline: () => deadline,
        tick: now => { received.push(card); deadline = now + 96 },
      }))
    }
    scheduleNearestDeadline()
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(3999)
    expect(received).toEqual([])
    vi.advanceTimersByTime(1)
    expect(received).toEqual(['a', 'b'])
    remove[0]()
    vi.advanceTimersByTime(96)
    expect(received).toEqual(['a', 'b', 'b'])
    remove[1]()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    remove.forEach(stop => stop())
    vi.useRealTimers()
  }
})

it('結果だけで非同期か分からない子は、別の子が動く間は保護し、入力待ち後は復活させない', () => {
  const { tree, put, r } = example()
  r.status = { kind: 'waiting_subagents' }
  r.active = 1
  put('run', { ...pending, name: 'Agent', status: 'ok' })
  expect(r.entries.get('run')?.phase).toBe('held')
  r.active = 0
  resolveHeld(tree)
  expect(r.entries.get('run')?.phase).toBe('held')
  r.status = { kind: 'waiting_input' }
  resolveHeld(tree)
  expect(r.entries.get('run')?.phase).toBe('showing')
  r.status = { kind: 'working' }
  r.active = 1
  resolveHeld(tree)
  expect(r.entries.get('run')?.phase).toBe('showing')
})

it('親を開いていなくても中の処理の終了まで保護する', () => {
  const { put, r } = example()
  put('parent', { ...pending, name: 'Agent' })
  put('agent:s', { kind: 'subagent', agent_type: 'test', spawn_depth: 1 }, 'stream', 'parent')
  put('worker', pending, 'stream', 'agent:s')
  put('parent', { ...pending, name: 'Agent', status: 'ok' })
  expect(r.entries.get('parent')?.phase).toBe('held')
  put('worker', { ...pending, status: 'error' }, 'stream', 'agent:s')
  expect(r.entries.get('parent')?.phase).toBe('showing')
})

it('機械の吹き出しは、どんなに長くても、思考やコマンドと同じ 4000 ms だけ見せる', () => {
  for (const length of [0, 50, 500]) {
    const { put } = example()
    const entry = put('b', { kind: 'user_message', text: 'あ'.repeat(length), origin: { kind: 'peer', name: null } })
    expect(entry).toMatchObject({ phase: 'showing', remainingMs: 4000 })
  }
})

it('途中の発言の控えは、溜まった分を押し出す数にも押し出される相手にも入らない', () => {
  const { put, r } = example()
  for (let i = 0; i < 4; i++) put(String(i), thinking)
  const remark = (readyOrder: number): RevealEntry => ({
    phase: 'showing', remainingMs: 6000, runningSince: null, readyOrder, entered: true,
    blockers: new Set(), epoch: r.epoch, eligible: true, diff: false, remark: true,
  })
  for (let i = 0; i < 6; i++) r.entries.set(`r${i}`, remark(100 + i))
  expect(limitReady(r.entries)).toEqual([])
  for (let i = 4; i < 8; i++) put(String(i), thinking)
  expect(limitReady(r.entries)).toHaveLength(4)
  expect(limitReady(r.entries).some(id => id.startsWith('r'))).toBe(false)
})

it('直接の子のツールが結果待ちの間だけ、その親の発言も保護される', () => {
  const { tree, put } = example()
  put('a', { kind: 'assistant_text', text: 'やります' })
  expect(held(tree, tree.byId.get('a')!)).toBe(false)
  put('t', pending, 'stream', 'a')
  expect(held(tree, tree.byId.get('a')!)).toBe(true)
  put('t', { ...pending, status: 'ok', result: {} }, 'stream', 'a')
  expect(held(tree, tree.byId.get('a')!)).toBe(false)
})

it('ストリームで新しく届いた発言だけを控えへ入れ、履歴の発言は入れない', () => {
  const { put, r } = example()
  put('a', { kind: 'assistant_text', text: 'やります' })
  expect(r.texts.has('a')).toBe(true)
  put('b', { kind: 'assistant_text', text: '履歴の発言' }, 'snapshot')
  expect(r.texts.has('b')).toBe(false)
  expect(r.entries.size).toBe(0)
})

it('ストリームで届いた機械の吹き出しは控えを作り、直接の子のツールが結果待ちの間は保護され、人の吹き出しには作らない', () => {
  const { tree, put, r } = example()
  put('h', { kind: 'user_message', text: '人', origin: { kind: 'human' } })
  expect(r.entries.has('h')).toBe(false)
  const entry = put('b', { kind: 'user_message', text: 'ほかのセッション', origin: { kind: 'peer', name: null } })
  expect(entry).toMatchObject({ remark: true, eligible: true, entered: false })
  expect(entry?.remainingMs).toBe(4000)
  put('t', pending, 'stream', 'b')
  expect(held(tree, tree.byId.get('b')!)).toBe(true)
  expect(r.entries.get('b')?.phase).toBe('held')
  put('n', { kind: 'user_message', text: '履歴', origin: { kind: 'injected' } }, 'snapshot')
  expect(r.entries.has('n')).toBe(false)
})
