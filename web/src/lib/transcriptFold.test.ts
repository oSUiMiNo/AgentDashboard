import type { Node, TreeNode } from '@/lib/protocol'
import {
  type FoldCounts,
  type FoldRun,
  type FoldUnit,
  emptyFoldCounts,
  foldIdOf,
  foldSummary,
  foldSummaryParts,
  isFoldHeld,
  isFoldedBubble,
  talkPlaces,
  projectFoldRun,
  toolKindOf,
} from './transcriptFold'

/**
 * 畳みの土台の純粋な部分（設計§2・§3・§10・§11「土台・集計と開閉」の一部）。
 *
 * 時刻・DOM・React を持たないので、投影と要約の規則をここで機械に見張らせる。
 */

function node(id: string, parent: string | null, inner: Node): TreeNode {
  return { id, parent, node: inner, ts: 0, branch: 0 }
}

function tool(id: string, name = 'Bash', status: 'pending' | 'ok' | 'error' = 'ok'): TreeNode {
  return node(id, null, {
    kind: 'tool_call',
    name,
    input: {},
    result: status === 'ok' ? {} : null,
    status,
    subagent: null,
  })
}

function unit(kind: FoldUnit['kind'], id: string, members: string[]): FoldUnit {
  return { kind, id, branch: 0, depth: 0, members }
}

function run(units: FoldUnit[]): FoldRun {
  return { id: '#fold:run', branch: 0, depth: 0, units }
}

const NODES = new Map<string, TreeNode>([
  ['k1', node('k1', null, { kind: 'thinking', text: '考え' })],
  ['t1', tool('t1', 'Read')],
  ['t2', tool('t2', 'Bash', 'pending')],
  ['e1', tool('e1', 'Edit')],
  ['s1', node('s1', null, { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 })],
])

const read = (id: string) => NODES.get(id)
const noChanges = () => null

describe('畳みのID', () => {
  it('左隣・枝・範囲から決まり、中身のIDを含まない', () => {
    const id = foldIdOf(0, 'main', 'a1')
    expect(id).toBe('#fold:[0,"main","a1"]')
    expect(id).not.toContain('t1')
  })

  it('左隣が無い（null）と、空文字は別のIDになる', () => {
    expect(foldIdOf(0, 'main', null)).not.toBe(foldIdOf(0, 'main', ''))
  })

  it('枝と範囲が違えば別のIDになる', () => {
    const base = foldIdOf(0, 'main', 'a1')
    expect(foldIdOf(1, 'main', 'a1')).not.toBe(base)
    expect(foldIdOf(0, 'rewound:0', 'a1')).not.toBe(base)
  })
})

describe('要約', () => {
  it('語順は固定で、0件の種類は省く', () => {
    const counts: FoldCounts = {
      ...emptyFoldCounts(),
      thinking: 2,
      ran: 1,
      edited: 1,
      subagent: 1,
      used: 0,
      read: 0,
      unknown: 0,
    }
    expect(foldSummary(counts)).toBe('思考 2・コマンド 1・編集 1・サブエージェント 1')
  })

  it('失敗は最後に足し、種類の数へ二重に数えない', () => {
    const counts: FoldCounts = { ...emptyFoldCounts(), ran: 2, failed: 1 }
    const parts = foldSummaryParts(counts)
    expect(parts.map((part) => part.text)).toEqual(['コマンド 2', '失敗 1'])
    expect(foldSummary(counts)).toBe('コマンド 2・失敗 1')
  })

  it('発言は思考のすぐ後ろ、コマンドの前に並ぶ', () => {
    const counts: FoldCounts = { ...emptyFoldCounts(), thinking: 2, remark: 2, ran: 3, subagent: 1 }
    expect(foldSummary(counts)).toBe('思考 2・発言 2・コマンド 3・サブエージェント 1')
  })

  it('吹き出しは発言の後ろ、コマンドの前に並ぶ', () => {
    const counts: FoldCounts = { ...emptyFoldCounts(), remark: 1, bubble: 2, ran: 1 }
    expect(foldSummary(counts)).toBe('発言 1・吹き出し 2・コマンド 1')
  })

  it('何も無ければ「作業の記録」', () => {
    expect(foldSummary(emptyFoldCounts())).toBe('作業の記録')
  })
})

describe('投影', () => {
  it('閉じていると、しまった分だけを要約へ、残りを外へ出す', () => {
    const r = run([unit('activity', '#activity:t1', ['t1', 't2'])])
    const projection = projectFoldRun(
      r,
      false,
      (id) => (id === 't1' ? 'filed' : 'held'),
      read,
      noChanges,
    )
    expect(projection.header?.filedCount).toBe(1)
    expect(projection.header?.counts.read).toBe(1)
    expect(projection.visible).toHaveLength(1)
    expect(projection.visible[0]?.members).toEqual(['t2'])
  })

  it('開いていると全員を出すが、要約の数は完了分だけ', () => {
    const r = run([unit('activity', '#activity:t1', ['t1', 't2'])])
    const projection = projectFoldRun(
      r,
      true,
      (id) => (id === 't1' ? 'filed' : 'held'),
      read,
      noChanges,
    )
    expect(projection.visible[0]?.members).toEqual(['t1', 't2'])
    expect(projection.header?.counts.read).toBe(1)
    expect(projection.header?.filedCount).toBe(1)
  })

  it('しまえる物が1件も無い間は見出しを作らない', () => {
    const r = run([unit('activity', '#activity:t2', ['t2'])])
    const projection = projectFoldRun(r, false, () => 'held', read, noChanges)
    expect(projection.header).toBeNull()
    expect(projection.visible[0]?.members).toEqual(['t2'])
  })

  it('中身が1つも残らない単位は返さない（空のまとめ行を作らない）', () => {
    const r = run([unit('activity', '#activity:t1', ['t1'])])
    const projection = projectFoldRun(r, false, () => 'filed', read, noChanges)
    expect(projection.visible).toHaveLength(0)
    expect(projection.header?.counts.read).toBe(1)
  })

  it('差分は、しまった分だけを合算する', () => {
    const r = run([unit('activity', '#activity:e1', ['e1', 't2'])])
    const changes = (n: TreeNode) =>
      n.id === 'e1'
        ? { added: 3, removed: 1 }
        : n.id === 't2'
          ? { added: 9, removed: 9 }
          : null
    const projection = projectFoldRun(
      r,
      false,
      (id) => (id === 'e1' ? 'filed' : 'held'),
      read,
      changes,
    )
    expect(projection.header?.diff).toEqual({ added: 3, removed: 1 })
  })

  it('思考とサブエージェントは、それぞれの欄に数える', () => {
    const r = run([unit('thinking', '#unit:thinking:k1', ['k1']), unit('subagent', '#unit:subagent:s1', ['s1'])])
    const projection = projectFoldRun(r, false, () => 'filed', read, noChanges)
    expect(projection.header?.counts).toMatchObject({ thinking: 1, subagent: 1 })
    expect(projection.header?.filedCount).toBe(2)
  })

  it('同じIDを2か所に数えない', () => {
    const r = run([unit('activity', '#activity:t1', ['t1'])])
    const projection = projectFoldRun(r, true, () => 'filed', read, noChanges)
    const ids = projection.visible.flatMap((entry) => entry.members)
    expect(ids.filter((id) => id === 't1')).toHaveLength(1)
    expect(projection.header?.filedCount).toBe(1)
  })

  it('見せている途中・しまう途中も、外に出し、着地点の見出しは先に置く', () => {
    const r = run([unit('activity', '#activity:t1', ['t1'])])
    for (const phase of ['showing', 'filing'] as const) {
      const projection = projectFoldRun(r, false, () => phase, read, noChanges)
      // **まだ数字は無いが、演出の着地点として場所を取る**（設計§3）
      expect(projection.header?.filedCount).toBe(0)
      expect(projection.header?.counts.read).toBe(0)
      expect(projection.visible[0]?.members).toEqual(['t1'])
    }
  })
})

describe('終わっていない物を残す判定', () => {
  const byId = new Map<string, TreeNode>()
  const children = new Map<string, string[]>()
  function add(n: TreeNode) {
    byId.set(n.id, n)
    if (n.parent !== null) {
      const list = children.get(n.parent) ?? []
      list.push(n.id)
      children.set(n.parent, list)
    }
  }
  add(tool('t1', 'Read', 'ok'))
  add(tool('t2', 'Bash', 'pending'))
  add(node('s1', 't2', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }))
  add(node('s2', null, { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }))
  add(node('st1', 's2', tool('st1', 'Read', 'ok').node))

  it('結果待ちのツールは残す', () => {
    expect(isFoldHeld({ node: byId.get('t2')!, byId, children })).toBe(true)
    expect(isFoldHeld({ node: byId.get('t1')!, byId, children })).toBe(false)
  })

  it('起動ツールが待ちのサブエージェントは残す', () => {
    expect(isFoldHeld({ node: byId.get('s1')!, byId, children })).toBe(true)
  })

  it('中のツールが終わっていれば、サブエージェントはしまえる', () => {
    expect(isFoldHeld({ node: byId.get('s2')!, byId, children })).toBe(false)
  })

  it('終了を確認済みなら、中の待ちがあってもしまえる', () => {
    expect(
      isFoldHeld({
        node: byId.get('s1')!,
        byId,
        children,
        finished: new Set(['s1']),
      }),
    ).toBe(false)
  })

  it('思考と未知のレコードは、完成した塊としてしまう', () => {
    const k = node('k1', null, { kind: 'thinking', text: '考え' })
    const x = node('x1', null, { kind: 'unknown', record_type: 'mystery', raw: {} })
    expect(isFoldHeld({ node: k, byId, children })).toBe(false)
    expect(isFoldHeld({ node: x, byId, children })).toBe(false)
  })
})

describe('ツールの分類', () => {
  it('見出しと要約で同じ分類を使う', () => {
    expect(toolKindOf(tool('a', 'Edit').node)).toBe('edited')
    expect(toolKindOf(tool('b', 'Write').node)).toBe('edited')
    expect(toolKindOf(tool('c', 'NotebookEdit').node)).toBe('edited')
    expect(toolKindOf(tool('d', 'Bash').node)).toBe('ran')
    expect(toolKindOf(tool('e', 'Read').node)).toBe('read')
    expect(toolKindOf(tool('f', 'Agent').node)).toBe('used')
    expect(toolKindOf(node('x', null, { kind: 'unknown', record_type: 'x', raw: {} }).node)).toBe(
      'unknown',
    )
    expect(toolKindOf(node('k', null, { kind: 'thinking', text: 'x' }).node)).toBeNull()
  })
})

describe('途中の発言の判定（talkPlaces）', () => {
  const said = (id: string) => node(id, null, { kind: 'assistant_text', text: id })
  const think = (id: string) => node(id, null, { kind: 'thinking', text: id })
  const user = (id: string) => node(id, null, { kind: 'user_message', text: id })
  const unknown = (id: string) => node(id, null, { kind: 'unknown', record_type: 'mystery', raw: {} })
  const image = (id: string) => node(id, null, { kind: 'image', path: null, media_type: null, file_name: 'a.png' })
  const child = (id: string, parent: string, status: 'pending' | 'ok' | 'error' = 'ok') => ({
    ...tool(id, 'Bash', status),
    parent,
  })

  function run(order: string[], nodes: TreeNode[]): string[] {
    const byId = new Map(nodes.map((item) => [item.id, item]))
    const children = new Map<string, string[]>()
    for (const item of nodes) {
      if (item.parent) {
        children.set(item.parent, [...(children.get(item.parent) ?? []), item.id])
      }
    }
    return [...talkPlaces(order, byId, children).mid].sort()
  }

  it('自分の直接の子にツールがある発言は途中の発言', () => {
    expect(run(['a1'], [said('a1'), child('t1', 'a1')])).toEqual(['a1'])
  })

  it('子にサブエージェントがある発言も途中の発言', () => {
    const sub = node('s1', 'a1', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 })
    expect(run(['a1'], [said('a1'), sub])).toEqual(['a1'])
  })

  it('後ろの兄弟にツールがあれば途中の発言で、間の思考は関係しない', () => {
    expect(run(['a1', 'k1', 't1'], [said('a1'), think('k1'), tool('t1')])).toEqual(['a1'])
  })

  it('後ろの兄弟が、直接の子にツールを持つ発言でも数える', () => {
    expect(run(['a1', 'a2'], [said('a1'), said('a2'), child('t1', 'a2')])).toEqual(['a1', 'a2'])
  })

  it('利用者の発言・画像より後ろのツールは数えない', () => {
    expect(run(['a1', 'u1', 't1'], [said('a1'), user('u1'), tool('t1')])).toEqual([])
    expect(run(['a1', 'i1', 't1'], [said('a1'), image('i1'), tool('t1')])).toEqual([])
  })

  it('後ろに未知のレコードと思考だけがあっても最終回答のまま', () => {
    expect(run(['a1', 'x1', 'k1'], [said('a1'), unknown('x1'), think('k1')])).toEqual([])
  })

  it('最終回答の前の発言だけが途中になる', () => {
    const order = ['u1', 'k1', 'a1', 'k2', 'a2', 'a3']
    const nodes = [
      user('u1'),
      think('k1'),
      said('a1'),
      child('t1', 'a1'),
      think('k2'),
      said('a2'),
      child('t2', 'a2'),
      said('a3'),
    ]
    expect(run(order, nodes)).toEqual(['a1', 'a2'])
  })
})

describe('畳みへ入れる吹き出しの判定（isFoldedBubble）', () => {
  const said = (origin?: Extract<Node, { kind: 'user_message' }>['origin'], command?: { typed: string }): Node => ({
    kind: 'user_message',
    text: 'x',
    ...(origin ? { origin } : {}),
    ...(command ? { command } : {}),
  })

  it.each([
    [{ kind: 'peer', name: null }],
    [{ kind: 'task_notification' }],
    [{ kind: 'injected' }],
    [{ kind: 'compact_summary' }],
    [{ kind: 'other', name: 'x' }],
  ] as const)('名乗り %j は畳みへ入る', (origin) => {
    expect(isFoldedBubble(said(origin))).toBe(true)
  })

  it.each([
    [{ kind: 'human' }],
    [{ kind: 'unmarked' }],
    [{ kind: 'sdk' }],
    [{ kind: 'subagent_prompt' }],
    [{ kind: 'interrupted' }],
    [undefined],
  ] as const)('名乗り %j は外に残る（欄が無いときも）', (origin) => {
    expect(isFoldedBubble(said(origin))).toBe(false)
  })

  it('利用者が打ったコマンドの実行結果（/context の報告・コマンドの標準出力）は、差し込みでも外に残る', () => {
    const injected = { kind: 'injected' } as const
    expect(isFoldedBubble({ kind: 'user_message', text: '## Context Usage\n\n**Tokens:** 1k / 1m', origin: injected })).toBe(false)
    expect(isFoldedBubble({ kind: 'user_message', text: '<local-command-stdout>Login ok</local-command-stdout>', origin: injected })).toBe(false)
    expect(isFoldedBubble({ kind: 'user_message', text: '## Context Usage\n', origin: { kind: 'peer', name: null } })).toBe(true)
  })

  it('スラッシュコマンドと、利用者の発言以外は入れない', () => {
    expect(isFoldedBubble(said({ kind: 'injected' }, { typed: '/context' }))).toBe(false)
    expect(isFoldedBubble({ kind: 'assistant_text', text: 'x' })).toBe(false)
  })
})
