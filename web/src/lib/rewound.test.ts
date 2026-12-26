import { describe, expect, it } from 'vitest'
import type { Node, NodeId, TreeNode } from './protocol'
import { computeRewindTargets } from './rewind'
import { effectiveBranch, rewoundIdsOf } from './rewound'

let tick = 0

function node(id: string, parent: string | null, body: Node, branch = 0): TreeNode {
  tick += 1
  return { id, parent, node: body, ts: tick * 1000, branch }
}

function human(id: string, text: string, supersedes?: string): TreeNode {
  return node(id, null, {
    kind: 'user_message',
    text,
    origin: { kind: 'human' },
    ...(supersedes ? { supersedes } : {}),
  })
}

function reply(id: string): TreeNode {
  return node(id, null, { kind: 'assistant_text', text: '返事' })
}

function mapOf(nodes: TreeNode[]): Map<NodeId, TreeNode> {
  return new Map(nodes.map((item) => [item.id, item]))
}

describe('巻き戻しの跡の範囲', () => {
  it('印が1つも無ければ何も畳まない', () => {
    const byId = mapOf([human('u1.0', '一つ目'), reply('a1.0'), human('u2.0', '二つ目')])
    expect(rewoundIdsOf(byId).size).toBe(0)
  })

  it('言い直した発言の手前まで、巻き戻された側の先頭から畳む', () => {
    const byId = mapOf([
      human('u1.0', '最初'),
      reply('a1.0'),
      human('u2.0', '古い言い方'),
      reply('a2.0'),
      human('u3.0', '言い直し', 'u2.0'),
      reply('a3.0'),
    ])
    expect([...rewoundIdsOf(byId)]).toEqual(['u2.0', 'a2.0'])
  })

  it('指す先がまだ届いていなければ、手元の先頭から畳む', () => {
    const byId = mapOf([reply('a1.0'), human('u2.0', '古い'), human('u3.0', '言い直し', 'ほかの.0')])
    expect([...rewoundIdsOf(byId)]).toEqual(['a1.0', 'u2.0'])
  })

  it('画像が先に出る言い直しでも、同じ記録の最初のノードの手前までで止める', () => {
    const image = node('u3.0', null, { kind: 'user_message', text: '', origin: { kind: 'human' }, supersedes: 'u2.0' })
    const text = node('u3.1', null, { kind: 'user_message', text: '本文', origin: { kind: 'human' }, supersedes: 'u2.0' })
    const byId = mapOf([human('u2.0', '古い'), reply('a2.0'), image, text])
    expect([...rewoundIdsOf(byId)]).toEqual(['u2.0', 'a2.0'])
  })

  it('入れ子の分かれ目は、内側も外側も畳み、新しい側は残す', () => {
    const byId = mapOf([
      human('p.0', '前置き'),
      human('c1.0', '外の古い枝'),
      reply('a1.0'),
      human('d1.0', '内の古い枝'),
      human('d2.0', '内の言い直し', 'd1.0'),
      reply('a2.0'),
      human('c2.0', '外の言い直し', 'c1.0'),
      reply('a3.0'),
    ])
    expect([...rewoundIdsOf(byId)].sort()).toEqual(['a1.0', 'a2.0', 'c1.0', 'd1.0', 'd2.0'].sort())
  })

  it('3つ目の子も最初の子を指す：間の兄弟ごと畳まれる', () => {
    const byId = mapOf([
      human('u1.0', '最初'),
      human('u2.0', '1つ目'),
      human('u3.0', '2つ目', 'u2.0'),
      human('u4.0', '3つ目', 'u2.0'),
    ])
    expect([...rewoundIdsOf(byId)]).toEqual(['u2.0', 'u3.0'])
  })

  it('巻き戻された側の枝の番号は、同じ枝の中で半歩だけ古くなる', () => {
    const rewound = new Set<NodeId>(['u2.0'])
    expect(effectiveBranch({ id: 'u2.0', branch: 1 }, rewound)).toBe(0.5)
    expect(effectiveBranch({ id: 'u3.0', branch: 1 }, rewound)).toBe(1)
  })
})

function withdrawnHuman(id: string, text: string): TreeNode {
  return node(id, null, { kind: 'user_message', text, origin: { kind: 'human' }, cancelled: true })
}

function interrupted(id: string): TreeNode {
  return node(id, null, {
    kind: 'user_message',
    text: '[Request interrupted by user]',
    origin: { kind: 'interrupted' },
  })
}

describe('読まれる前に取り消した発言', () => {
  it('その発言だけを畳み、間の要約と次の発言は残す', () => {
    const summary = node('s.0', null, {
      kind: 'user_message',
      text: '要約',
      origin: { kind: 'compact_summary' },
    })
    const byId = mapOf([
      human('u1.0', '最初'),
      reply('a1.0'),
      withdrawnHuman('h.0', '取り消した'),
      summary,
      human('n.0', '次'),
    ])
    expect([...rewoundIdsOf(byId)]).toEqual(['h.0'])
  })

  it('同じ記録の画像も一緒に畳む', () => {
    const image = node('h.0', null, { kind: 'user_message', text: '', origin: { kind: 'human' } })
    const byId = mapOf([image, withdrawnHuman('h.1', '本文'), human('n.0', '次')])
    expect([...rewoundIdsOf(byId)]).toEqual(['h.0', 'h.1'])
  })

  it('中断の行が直後にある取り消しは、取り消し線のまま残す', () => {
    const image = node('h.0', null, { kind: 'user_message', text: '', origin: { kind: 'human' } })
    const companion = node('m.0', null, {
      kind: 'user_message',
      text: '[Image: source: /tmp/a.png]',
      origin: { kind: 'injected' },
    })
    const byId = mapOf([image, withdrawnHuman('h.1', '本文'), companion, interrupted('i.0')])
    expect(rewoundIdsOf(byId).size).toBe(0)
  })

  it('中断の行との間に待ちの行・作業役の子・知らない記録が挟まっても、取り消し線のまま残す', () => {
    const queued = node('queue:s:0', null, { kind: 'queued_message', text: '次', taken: true })
    const child = node('c.0', 'ag.0', { kind: 'tool_call', name: 'Bash', input: {}, status: 'pending' } as unknown as Node)
    const unknown = node('syn-1', null, { kind: 'unknown', record_type: 'new-thing', raw: {} } as unknown as Node)
    const byId = mapOf([withdrawnHuman('h.0', '最初の発言'), queued, child, unknown, interrupted('i.0'), human('u2.0', '次')])
    expect([...rewoundIdsOf(byId)]).toEqual([])
  })

  it('取り消した発言は、巻き戻す先の番号付きの対象から外れる', () => {
    const byId = mapOf([human('u1.0', '最初'), reply('a1.0'), withdrawnHuman('h.0', '取り消した')])
    const targets = computeRewindTargets({ byId, rewound: rewoundIdsOf(byId) })
    expect([...targets.keys()]).toEqual(['u1.0'])
  })
})

describe('巻き戻す先の一覧', () => {
  it('始め直した枝の発言が全部畳まれた時に、その発言を巻き戻す先にしない', () => {
    const restarted = node('r.0', null, { kind: 'user_message', text: '始め直し', origin: { kind: 'human' } }, 1)
    const byId = mapOf([human('u1.0', '最初'), reply('a1.0'), restarted])
    const targets = computeRewindTargets({ byId, rewound: new Set(['r.0']) })
    expect([...targets.keys()]).toEqual([])
  })

  it('巻き戻した側の発言は、番号付きの対象から外れる', () => {
    const nodes = [
      human('u1.0', '最初'),
      reply('a1.0'),
      human('u2.0', '古い言い方'),
      reply('a2.0'),
      human('u3.0', '言い直し', 'u2.0'),
      reply('a3.0'),
    ]
    const byId = mapOf(nodes)
    const targets = computeRewindTargets({ byId, rewound: rewoundIdsOf(byId) })
    expect([...targets.keys()]).toEqual(['u1.0', 'u3.0'])
    expect(targets.get('u3.0')?.target.nth_from_latest).toBe(0)
    expect(targets.get('u1.0')?.target.nth_from_latest).toBe(1)
  })
})
