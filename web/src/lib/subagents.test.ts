import { describe, expect, it } from 'vitest'
import type { Node, NodeId, SubagentProgress, TreeNode } from '@/lib/protocol'
import { deriveSubagents, elapsedMs, formatElapsedShort, orderSubagents } from './subagents'

function item(id: string, parent: string | null, node: Node, ts: number): TreeNode {
  return { id: id as NodeId, parent: parent as NodeId | null, node, ts, branch: 0 }
}

function build(items: TreeNode[]) {
  const nodes = new Map(items.map((one) => [one.id, one]))
  const children = new Map<string, string[]>()
  for (const one of items) {
    const key = one.parent ?? '#root'
    children.set(key, [...(children.get(key) ?? []), one.id])
  }
  return { nodes, children }
}

const launcher = (status: 'pending' | 'ok', description: string | undefined) =>
  ({
    kind: 'tool_call',
    name: 'Agent',
    input: description === undefined ? {} : { description },
    result: null,
    status,
    subagent: null,
  }) as Node

const tool = (name: string): Node => ({
  kind: 'tool_call',
  name,
  input: {},
  result: null,
  status: 'ok',
  subagent: null,
})

describe('deriveSubagents', () => {
  const items = [
    item('t1', null, launcher('pending', '調べ物'), 1_000),
    item('agent:a1', 't1', { kind: 'subagent', agent_type: 'Explore', spawn_depth: 1 }, 1_500),
    item('a1-x', 'agent:a1', tool('Read'), 2_500),
    item('a1-y', 'agent:a1', tool('Grep'), 4_000),
    item('a1-z', 'agent:a1', { kind: 'assistant_text', text: 'ok' }, 5_000),
    item('t2', null, launcher('ok', undefined), 6_000),
    item('agent:a2', 't2', { kind: 'subagent', agent_type: 'Plan', spawn_depth: 1 }, 6_100),
    item('a2-x', 'agent:a2', tool('Bash'), 7_000),
  ]

  it('サブエージェントごとに、種類・名前・ツールの数・最後の動きを引く', () => {
    const { nodes, children } = build(items)
    const found = deriveSubagents(nodes, children)
    expect(found.map((one) => one.id)).toEqual(['agent:a1', 'agent:a2'])
    expect(found[0]).toMatchObject({
      agentType: 'Explore',
      name: '調べ物',
      toolCount: 2,
      startedAt: 1_500,
      lastAt: 5_000,
      depth: 1,
    })
    expect(found[1]).toMatchObject({ agentType: 'Plan', name: null, toolCount: 1 })
  })

  it('起こした側のツールコールが走っている間だけ「実行中」', () => {
    const { nodes, children } = build(items)
    const [first, second] = deriveSubagents(nodes, children)
    expect(first.running).toBe(true)
    expect(second.running).toBe(false)
  })

  it('持っていない値は作らない（名前が無ければ null のまま）', () => {
    const { nodes, children } = build(items)
    expect(deriveSubagents(nodes, children)[1].name).toBeNull()
  })

  it('子の子（入れ子のサブエージェント）のツールも数える', () => {
    const nested = [
      ...items,
      item('t3', 'agent:a1', launcher('ok', '孫'), 4_500),
      item('agent:a3', 't3', { kind: 'subagent', agent_type: 'Explore', spawn_depth: 2 }, 4_600),
      item('a3-x', 'agent:a3', tool('Read'), 4_700),
    ]
    const { nodes, children } = build(nested)
    const found = deriveSubagents(nodes, children)
    expect(found.find((one) => one.id === 'agent:a1')?.toolCount).toBe(4)
    expect(found.find((one) => one.id === 'agent:a3')?.depth).toBe(2)
  })

  it('サブエージェントが無ければ空', () => {
    const { nodes, children } = build([item('u', null, { kind: 'user_message', text: 'a' }, 1)])
    expect(deriveSubagents(nodes, children)).toEqual([])
  })
})

describe('背景で起こしたサブエージェント（isAsync）の実行中', () => {
  const asyncLauncher = (agentId: string) =>
    ({
      kind: 'tool_call',
      name: 'Agent',
      input: { description: '背景の調べ物' },
      result: { agentId, isAsync: true, status: 'async_launched' },
      status: 'ok',
      subagent: null,
    }) as Node
  const notification = (agentId: string): Node => ({
    kind: 'user_message',
    text: `<task-notification>\n<task-id>${agentId}</task-id>\n<status>completed</status>\n</task-notification>`,
    origin: { kind: 'task_notification' },
  })
  const base = [
    item('t1', null, asyncLauncher('abc'), 1_000),
    item('agent:abc', 't1', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }, 1_100),
    item('abc-x', 'agent:abc', tool('Bash'), 2_000),
  ]

  it('起こした側の結果が先に返っていても、終わりの知らせが来るまでは「実行中」', () => {
    const { nodes, children } = build(base)
    expect(deriveSubagents(nodes, children)[0].running).toBe(true)
  })

  it('終わりの知らせ（task-notification）が届いたら「完了」', () => {
    const { nodes, children } = build([...base, item('n1', null, notification('abc'), 9_000)])
    expect(deriveSubagents(nodes, children)[0].running).toBe(false)
  })

  it('知らせの後にまた動いたら「実行中」に戻る（続きを頼んだとき）', () => {
    const { nodes, children } = build([
      ...base,
      item('n1', null, notification('abc'), 9_000),
      item('abc-y', 'agent:abc', tool('Read'), 12_000),
    ])
    expect(deriveSubagents(nodes, children)[0].running).toBe(true)
  })

  it('ほかのサブエージェントの知らせでは終わらない', () => {
    const { nodes, children } = build([...base, item('n1', null, notification('zzz'), 9_000)])
    expect(deriveSubagents(nodes, children)[0].running).toBe(true)
  })

  it('背景で起こしたのではない（結果に isAsync が無い）ものは、知らせが無くても完了のまま', () => {
    const { nodes, children } = build([
      item('t1', null, launcher('ok', '前景'), 1_000),
      item('agent:abc', 't1', { kind: 'subagent', agent_type: 'Plan', spawn_depth: 1 }, 1_100),
    ])
    expect(deriveSubagents(nodes, children)[0].running).toBe(false)
  })
})

describe('閲覧の一覧で使う欄と順', () => {
  const agent = (id: string, parent: string, input: object, at: number, status: 'ok' | 'pending') => [
    item(`t-${id}`, parent === '' ? null : parent, { kind: 'tool_call', name: 'Agent', input, result: null, status, subagent: null } as Node, at),
    item(`agent:${id}`, `t-${id}`, { kind: 'subagent', agent_type: 'Explore', spawn_depth: 1 }, at + 1),
  ]

  it('起こした呼び出しの指示と、入れ子の親を持つ', () => {
    const { nodes, children } = build([
      ...agent('a', '', { description: '親', prompt: '  調べて  ' }, 100, 'pending'),
      ...agent('b', 'agent:a', { description: '子' }, 200, 'pending'),
    ])
    const found = deriveSubagents(nodes, children)
    expect(found.map((one) => [one.prompt, one.parentId])).toEqual([
      ['調べて', null],
      [null, 'agent:a'],
    ])
  })

  it('実行中が先で、それぞれ新しい順', () => {
    const { nodes, children } = build([
      ...agent('古い完了', '', {}, 100, 'ok'),
      ...agent('古い実行中', '', {}, 200, 'pending'),
      ...agent('新しい完了', '', {}, 300, 'ok'),
      ...agent('新しい実行中', '', {}, 400, 'pending'),
    ])
    expect(orderSubagents(deriveSubagents(nodes, children)).map((one) => one.id)).toEqual([
      'agent:新しい実行中',
      'agent:古い実行中',
      'agent:新しい完了',
      'agent:古い完了',
    ])
  })
})

describe('経過の表示', () => {
  it('実行中は今まで、終わったものは最後の動きまで', () => {
    const base = { id: 'a', agentType: 'x', name: null, depth: 1, startedAt: 1_000, lastAt: 6_000, toolCount: 0, model: null, effort: null, prompt: null, parentId: null }
    expect(elapsedMs({ ...base, running: true, outcome: 'running' }, 11_000)).toBe(10_000)
    expect(elapsedMs({ ...base, running: false, outcome: 'completed' }, 11_000)).toBe(5_000)
  })

  it('秒・分・時間で短く書く', () => {
    expect(formatElapsedShort(4_000)).toBe('4秒')
    expect(formatElapsedShort(65_000)).toBe('1分05秒')
    expect(formatElapsedShort(3_660_000)).toBe('1時間01分')
  })
})

describe('終わり方（レビュー対応 C3）', () => {
  const asyncLauncher = (agentId: string) =>
    ({
      kind: 'tool_call',
      name: 'Agent',
      input: { description: '背景' },
      result: { agentId, isAsync: true, status: 'async_launched' },
      status: 'ok',
      subagent: null,
    }) as Node
  const notice = (agentId: string, status: string): Node => ({
    kind: 'user_message',
    text: `<task-notification>\n<task-id>${agentId}</task-id>\n<status>${status}</status>\n</task-notification>`,
    origin: { kind: 'task_notification' },
  })
  const background = (status: string) => {
    const { nodes, children } = build([
      item('t1', null, asyncLauncher('abc'), 1_000),
      item('agent:abc', 't1', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }, 1_100),
      item('abc-x', 'agent:abc', tool('Bash'), 2_000),
      item('n1', null, notice('abc', status), 3_000),
    ])
    return deriveSubagents(nodes, children)[0]
  }

  it.each([
    ['completed', 'completed'],
    ['failed', 'failed'],
    ['cancelled', 'cancelled'],
    ['killed', 'stopped'],
    ['stopped', 'stopped'],
  ])('背景の知らせの status=%s は %s', (status, outcome) => {
    expect(background(status).outcome).toBe(outcome)
    expect(background(status).running).toBe(false)
  })

  it('背景の知らせが来るまでは running', () => {
    const { nodes, children } = build([
      item('t1', null, asyncLauncher('abc'), 1_000),
      item('agent:abc', 't1', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }, 1_100),
    ])
    expect(deriveSubagents(nodes, children)[0].outcome).toBe('running')
  })

  it('手前で終わった呼び出しは、起こした側の結果で完了・失敗が決まる', () => {
    const failedLauncher = { ...(launcher('ok', '失敗した')), status: 'error' } as Node
    const { nodes, children } = build([
      item('t1', null, failedLauncher, 1_000),
      item('agent:a1', 't1', { kind: 'subagent', agent_type: 'Plan', spawn_depth: 1 }, 1_100),
      item('t2', null, launcher('ok', '成功した'), 2_000),
      item('agent:a2', 't2', { kind: 'subagent', agent_type: 'Plan', spawn_depth: 1 }, 2_100),
    ])
    const [first, second] = deriveSubagents(nodes, children)
    expect(first.outcome).toBe('failed')
    expect(second.outcome).toBe('completed')
  })

  it('起こした側が見つからなければ、結果不明', () => {
    const { nodes, children } = build([
      item('agent:a1', null, { kind: 'subagent', agent_type: 'Plan', spawn_depth: 1 }, 1_100),
    ])
    expect(deriveSubagents(nodes, children)[0].outcome).toBe('unknown')
  })
})

describe('状態はパーサが決めた物を正とする（progress）', () => {
  const sub = (progress?: SubagentProgress, depth = 1): Node => ({
    kind: 'subagent',
    agent_type: 'general-purpose',
    spawn_depth: depth,
    ...(progress ? { progress } : {}),
  })
  const progress = (outcome: SubagentProgress['outcome'], tool_count = 0, started_at = 1_100, last_at = 2_000): SubagentProgress => ({
    outcome,
    tool_count,
    started_at,
    last_at,
  })

  it('呼び出しが保留中でも、progress が終わりなら終わり。時刻とツールの数も progress の値', () => {
    const { nodes, children } = build([
      item('t1', null, launcher('pending', '調べ物'), 1_000),
      item('agent:a1', 't1', sub(progress('completed', 30, 500, 9_000)), 1_000),
      item('a1-x', 'agent:a1', tool('Read'), 20_000),
    ])
    expect(deriveSubagents(nodes, children)[0]).toMatchObject({
      running: false,
      outcome: 'completed',
      startedAt: 500,
      lastAt: 9_000,
      toolCount: 30,
    })
  })

  it('知らせより progress を正とする', () => {
    const { nodes, children } = build([
      item('t1', null, launcher('ok', '調べ物'), 1_000),
      item('agent:a1', 't1', sub(progress('running')), 1_000),
      item(
        'n1',
        null,
        {
          kind: 'user_message',
          text: '<task-notification><task-id>a1</task-id><status>completed</status></task-notification>',
          origin: { kind: 'task_notification' },
        },
        9_000,
      ),
    ])
    expect(deriveSubagents(nodes, children)[0]).toMatchObject({ running: true, outcome: 'running' })
  })

  it('ツールの数は、自分の分と入れ子の分の合計', () => {
    const { nodes, children } = build([
      item('t1', null, launcher('pending', '親'), 1_000),
      item('agent:a1', 't1', sub(progress('running', 10)), 1_000),
      item('a1-say', 'agent:a1', { kind: 'assistant_text', text: '起こす' }, 1_500),
      item('t2', 'a1-say', launcher('pending', '子'), 1_600),
      item('agent:a2', 't2', sub(progress('running', 5), 2), 1_600),
      item('t3', 'agent:a2', launcher('pending', '孫'), 1_700),
      item('agent:a3', 't3', sub(undefined, 3), 1_700),
      item('a3-x', 'agent:a3', tool('Read'), 1_800),
    ])
    const found = new Map(deriveSubagents(nodes, children).map((one) => [one.id, one]))
    expect(found.get('agent:a3')?.toolCount).toBe(1)
    expect(found.get('agent:a2')).toMatchObject({ toolCount: 6, parentId: 'agent:a1' })
    expect(found.get('agent:a1')?.toolCount).toBe(16)
  })

  it('知らない結果の言葉は「結果不明」', () => {
    const { nodes, children } = build([item('agent:a1', null, sub(progress('paused' as never)), 1_000)])
    expect(deriveSubagents(nodes, children)[0]).toMatchObject({ running: false, outcome: 'unknown' })
  })

  it('セッションが終わっていれば、実行中は「停止」になる（progress が無い相手は終わり方が分からないので「結果不明」）', () => {
    const { nodes, children } = build([
      item('t1', null, launcher('pending', '新'), 1_000),
      item('agent:a1', 't1', sub(progress('running')), 1_000),
      item('t2', null, launcher('pending', '旧'), 2_000),
      item('agent:a2', 't2', sub(), 2_000),
      item('t3', null, launcher('ok', '済'), 3_000),
      item('agent:a3', 't3', sub(progress('completed')), 3_000),
    ])
    const found = deriveSubagents(nodes, children, { ended: true })
    expect(found.map((one) => [one.id, one.running, one.outcome]).sort()).toEqual([
      ['agent:a1', false, 'stopped'],
      ['agent:a2', false, 'unknown'],
      ['agent:a3', false, 'completed'],
    ])
  })

  it('手元に無い古い相手は一覧の材料（roster）から出し、両方に有る相手は手元を使う', () => {
    const { nodes, children } = build([
      item('t2', null, launcher('pending', '手元の呼び出し'), 5_000),
      item('agent:new', 't2', sub(progress('completed', 3, 5_000)), 5_000),
      item('agent:live', 't-old-2', sub(progress('completed', 8, 600)), 600),
    ])
    const roster = new Map(
      [
        item('t-old', null, launcher('ok', '古い相手'), 100),
        item('agent:old', 't-old', sub(progress('running', 40, 100)), 100),
        item('agent:new', 't2', sub(progress('running', 1, 5_000)), 5_000),
        item('t-old-2', null, launcher('ok', '後から届いた相手'), 600),
        item('agent:live', 't-old-2', sub(progress('running', 2, 600)), 600),
      ].map((one) => [one.id, one]),
    )
    const found = deriveSubagents(nodes, children, { roster })
    expect(found.map((one) => [one.id, one.name, one.outcome, one.toolCount])).toEqual([
      ['agent:old', '古い相手', 'running', 40],
      ['agent:live', '後から届いた相手', 'completed', 8],
      ['agent:new', '手元の呼び出し', 'completed', 3],
    ])
  })

  it('手元に無く状態も載っていない古い相手は、背景で起こした印があっても「実行中」と推測せず「結果不明」にする。状態が届けばそれを出す', () => {
    const { nodes, children } = build([])
    const launch = { kind: 'tool_call', name: 'Agent', input: {}, result: { isAsync: true, agentId: 'old' }, status: 'ok', subagent: null } as Node
    const outcomes = (node: Node) =>
      deriveSubagents(nodes, children, {
        roster: new Map([item('t-old', null, launch, 100), item('agent:old', 't-old', node, 101)].map((one) => [one.id, one])),
      }).map((one) => [one.outcome, one.running])
    expect(outcomes(sub())).toEqual([['unknown', false]])
    expect(outcomes(sub(progress('running')))).toEqual([['running', true]])
  })
})

describe('progress が無い古い記録の推測', () => {
  const notice = (body: string): Node => ({
    kind: 'user_message',
    text: `<task-notification>\n${body}\n</task-notification>`,
    origin: { kind: 'task_notification' },
  })
  const agent = (id: string, result: unknown, status: 'ok' | 'pending', at: number) => [
    item(`t-${id}`, null, { kind: 'tool_call', name: 'Agent', input: {}, result, status, subagent: null } as Node, at),
    item(`agent:${id}`, `t-${id}`, { kind: 'subagent', agent_type: 'Explore', spawn_depth: 1 }, at + 1),
  ]
  const running = (items: TreeNode[]) => {
    const { nodes, children } = build(items)
    return deriveSubagents(nodes, children).map((one) => one.running)
  }

  it('1通に番号が複数入る知らせは、全部の相手を終わりにする', () => {
    const { nodes, children } = build([
      ...agent('a', { agentId: 'a', isAsync: true }, 'ok', 100),
      ...agent('b', { agentId: 'b', isAsync: true }, 'ok', 200),
      item('n1', null, notice('<task-id>a</task-id>\n<task-id>b</task-id>\n<status>stopped</status>'), 900),
    ])
    expect(deriveSubagents(nodes, children).map((one) => one.outcome)).toEqual(['stopped', 'stopped'])
  })

  it('知らせが来ていれば、呼び出しの結果が無くても終わり', () => {
    expect(
      running([...agent('a', null, 'pending', 100), item('n1', null, notice('<task-id>a</task-id><status>completed</status>'), 900)]),
    ).toEqual([false])
  })

  it('状態の無い知らせ（途中の知らせ）では終わりにしない', () => {
    expect(
      running([
        ...agent('a', { agentId: 'a', isAsync: true }, 'ok', 100),
        item('n1', null, notice('<task-id>a</task-id><summary>Monitor event</summary><event>動いた</event>'), 900),
      ]),
    ).toEqual([true])
  })

  it.each([
    ['文字列', 'Async agent launched successfully.\nagentId: a'],
    ['文の塊の並び', [{ type: 'text', text: 'Async agent launched successfully.\nagentId: a' }]],
  ])('背景で起こした印が文だけ（%s）でも、実行中', (_name, result) => {
    expect(running(agent('a', result, 'ok', 100))).toEqual([true])
  })

  it('文が別のことを言っている結果は、背景の印にしない', () => {
    expect(running(agent('a', '調べた。Async agent launched という文があった', 'ok', 100))).toEqual([false])
  })
})
