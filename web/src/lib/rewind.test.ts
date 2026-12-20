import { describe, expect, it } from 'vitest'
import type { MessageOrigin, Node, NodeId, SessionStatus, TreeNode } from './protocol'
import {
  REWIND_OPTIONS,
  computeRewindTargets,
  optionsFor,
  rewindBlockOf,
  textHeadOf,
  type RewindSource,
} from './rewind'

let tick = 0

function node(
  id: string,
  parent: string | null,
  body: Node,
  extra: Partial<Pick<TreeNode, 'branch' | 'ts'>> = {},
): TreeNode {
  tick += 1
  return { id, parent, node: body, ts: extra.ts ?? tick * 1000, branch: extra.branch ?? 0 }
}

function human(id: string, parent: string | null, text: string, extra = {}): TreeNode {
  return node(id, parent, { kind: 'user_message', text, origin: { kind: 'human' } }, extra)
}

function assistant(id: string, parent: string | null): TreeNode {
  return node(id, parent, { kind: 'assistant_text', text: '返事' })
}

function tool(id: string, parent: string | null, name: string): TreeNode {
  return node(id, parent, {
    kind: 'tool_call',
    name,
    input: {},
    result: null,
    status: 'ok',
    subagent: null,
  })
}

function sourceOf(nodes: TreeNode[]): RewindSource {
  const byId = new Map<NodeId, TreeNode>()
  for (const item of nodes) {
    byId.set(item.id, item)
  }
  return { byId }
}

describe('巻き戻す先の数え方', () => {
  it('人の発言を最新から数え、最新が 0 になる', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '一つ目'),
        assistant('a1', null),
        human('u2', null, '二つ目'),
        assistant('a2', null),
        human('u3', null, '三つ目'),
      ]),
    )
    expect([...targets.values()].map((info) => [info.nodeId, info.target.nth_from_latest])).toEqual([
      ['u1', 2],
      ['u2', 1],
      ['u3', 0],
    ])
    expect(targets.get('u2')?.target.text_head).toBe('二つ目')
  })

  it('人以外の発言・スラッシュコマンド・サブエージェントへの指示は数えない', () => {
    tick = 0
    const machine = (id: string, parent: string, origin: MessageOrigin) =>
      node(id, parent, { kind: 'user_message', text: '機械の文', origin })
    const slash = node('u-cmd', 'a1', {
      kind: 'user_message',
      text: '',
      origin: { kind: 'human' },
      command: { typed: '/context' },
    })
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '一つ目'),
        assistant('a1', null),
        machine('m1', 'a1', { kind: 'task_notification' }),
        machine('m2', 'a1', { kind: 'subagent_prompt' }),
        machine('m3', 'a1', { kind: 'peer', name: 'x' }),
        slash,
        human('u2', null, '二つ目'),
      ]),
    )
    expect([...targets.keys()]).toEqual(['u1', 'u2'])
    expect(targets.get('u1')?.target.nth_from_latest).toBe(1)
  })

  it('名乗りの無い発言は人の発言として数える', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([node('u1', null, { kind: 'user_message', text: '名乗り無し' })]),
    )
    expect(targets.get('u1')?.target.nth_from_latest).toBe(0)
  })

  it('実物の履歴と同じく、親が全部空の平らな並びでも、時刻の順に数える', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '一つ目'),
        assistant('a1', null),
        human('u2', null, '二つ目'),
        assistant('a2', null),
        human('u3', null, '三つ目'),
      ]),
    )
    expect([...targets.values()].map((info) => [info.nodeId, info.target.nth_from_latest])).toEqual([
      ['u1', 2],
      ['u2', 1],
      ['u3', 0],
    ])
  })

  it('最新の枝より前の根は数えない', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '前の枝', { branch: 0 }),
        human('u2', null, '今の枝', { branch: 1 }),
      ]),
    )
    expect([...targets.keys()]).toEqual(['u2'])
  })

  it('本文の先頭は 60 文字までで切る', () => {
    expect(textHeadOf('あ'.repeat(100))).toBe('あ'.repeat(60))
    expect(textHeadOf('短い')).toBe('短い')
    expect(textHeadOf('😀'.repeat(70))).toBe('😀'.repeat(60))
  })

  it('発言が無ければ空', () => {
    expect(computeRewindTargets(sourceOf([assistant('a', null)])).size).toBe(0)
  })
})

describe('編集がある発言の判定', () => {
  it('次の人の発言までの間に、編集の道具の呼び出しがあれば真', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '編集あり'),
        assistant('a1', null),
        tool('t1', 'a1', 'Edit'),
        human('u2', null, '編集なし'),
        assistant('a2', null),
        tool('t2', 'a2', 'Read'),
        tool('t3', 'a2', 'Bash'),
        human('u3', null, 'Write あり'),
        tool('t4', null, 'Write'),
      ]),
    )
    expect(targets.get('u1')?.hasEdits).toBe(true)
    expect(targets.get('u2')?.hasEdits).toBe(false)
    expect(targets.get('u3')?.hasEdits).toBe(true)
  })

  it('4つの編集の道具（Edit・Write・NotebookEdit・MultiEdit）のどれでも真', () => {
    for (const name of ['Edit', 'Write', 'NotebookEdit', 'MultiEdit']) {
      tick = 0
      const targets = computeRewindTargets(
        sourceOf([human('u1', null, '文'), assistant('a1', null), tool('t1', 'a1', name)]),
      )
      expect(targets.get('u1')?.hasEdits, name).toBe(true)
    }
  })

  it('サブエージェントの中の編集も、起こした発言の編集として数える', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '委任'),
        assistant('a1', null),
        tool('t-agent', 'a1', 'Agent'),
        node('sub', 't-agent', { kind: 'subagent', agent_type: 'general', spawn_depth: 1 }),
        tool('t-in', 'sub', 'Edit'),
      ]),
    )
    expect(targets.get('u1')?.hasEdits).toBe(true)
  })

  it('親が空の平らな履歴では、編集は直前の人の発言のものになる', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '一つ目'),
        tool('t1', null, 'Edit'),
        assistant('a1', null),
        human('u2', null, '二つ目'),
        assistant('a2', null),
      ]),
    )
    expect(targets.get('u1')?.hasEdits).toBe(true)
    expect(targets.get('u2')?.hasEdits).toBe(false)
  })

  it('最新の枝より前の発言の編集は、数えない', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('old', null, '前の枝', { branch: 0 }),
        tool('t-old', null, 'Edit'),
        human('new', null, '今の枝', { branch: 1 }),
      ]),
    )
    expect([...targets.keys()]).toEqual(['new'])
    expect(targets.get('new')?.hasEdits).toBe(false)
  })
})

describe('選択肢の出し分けと断る理由', () => {
  it('編集の無い発言では、コードに触る2つを出さない', () => {
    expect(optionsFor(false).map((option) => option.action)).toEqual([
      'restore_conversation',
      'summarize_from',
      'summarize_up_to',
    ])
    expect(optionsFor(true)).toEqual(REWIND_OPTIONS)
    expect(REWIND_OPTIONS.map((option) => option.action)).toEqual([
      'restore_both',
      'restore_conversation',
      'restore_code',
      'summarize_from',
      'summarize_up_to',
    ])
  })

  it('コードを戻す選択肢の説明に、戻る範囲の限りを書く', () => {
    for (const option of REWIND_OPTIONS.filter((one) => one.touchesCode)) {
      expect(option.description).toContain('Bash')
    }
  })

  const idle: SessionStatus = { kind: 'waiting_input' }
  const base = { status: idle, hasPrompt: false, hasRelay: false, rewinding: false }

  it('止める理由は優先の順に1つだけ返る', () => {
    expect(rewindBlockOf(base)).toBeNull()
    expect(rewindBlockOf({ ...base, status: { kind: 'working' } })).toBe('running')
    expect(rewindBlockOf({ ...base, hasPrompt: true })).toBe('prompt')
    expect(rewindBlockOf({ ...base, hasRelay: true })).toBe('relay')
    expect(rewindBlockOf({ ...base, rewinding: true })).toBe('rewinding')
    expect(rewindBlockOf({ ...base, status: { kind: 'ended', ok: true } as SessionStatus })).toBe('ended')
    expect(rewindBlockOf({ ...base, hasPrompt: true, hasRelay: true })).toBe('prompt')
  })
})
