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

describe('巻き戻す先の一覧', () => {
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
