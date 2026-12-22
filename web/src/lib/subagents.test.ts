import { describe, expect, it } from 'vitest'
import type { Node, NodeId, TreeNode } from '@/lib/protocol'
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
    const base = { id: 'a', agentType: 'x', name: null, depth: 1, startedAt: 1_000, lastAt: 6_000, toolCount: 0, prompt: null, parentId: null }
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
    ['killed', 'unknown'],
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
