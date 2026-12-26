import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Node, TreeNode } from '@/lib/protocol'
import { appendNodes, clearAllTranscripts, getRows, toggleRewound } from './transcript'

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

function node(id: string, parent: string | null, inner: Node, branch = 0): TreeNode {
  return { id, parent, node: inner, ts: 0, branch }
}

function human(id: string, text: string, supersedes?: string, branch = 0): TreeNode {
  return node(
    id,
    null,
    { kind: 'user_message', text, origin: { kind: 'human' }, ...(supersedes ? { supersedes } : {}) },
    branch,
  )
}

function reply(id: string, branch = 0): TreeNode {
  return node(id, null, { kind: 'assistant_text', text: `返事 ${id}` }, branch)
}

function visibleIds(): string[] {
  return getRows(CARD)
    .filter((row) => row.kind === 'node')
    .map((row) => row.id)
}

describe('同じ親からの言い直し（/rewind）の畳み', () => {
  it('巻き戻された側だけが畳まれ、共通の手前と新しい側は残る', () => {
    appendNodes(CARD, [
      human('u1.0', '最初'),
      reply('a1.0'),
      human('u2.0', '古い言い方'),
      reply('a2.0'),
      human('u3.0', '言い直し', 'u2.0'),
      reply('a3.0'),
    ])

    const rows = getRows(CARD)
    const header = rows.find((row) => row.kind === 'rewound')
    expect(header).toMatchObject({ kind: 'rewound', count: 2, expanded: false })
    expect(visibleIds()).toEqual(['u1.0', 'a1.0', 'u3.0', 'a3.0'])

    toggleRewound(CARD)
    expect(visibleIds()).toEqual(['u2.0', 'a2.0', 'u1.0', 'a1.0', 'u3.0', 'a3.0'])
  })

  it('言い直した発言が後から届いたとき、はじめて畳まれる', () => {
    appendNodes(CARD, [human('u1.0', '最初'), reply('a1.0'), human('u2.0', '古い言い方'), reply('a2.0')])
    expect(getRows(CARD).some((row) => row.kind === 'rewound')).toBe(false)
    expect(visibleIds()).toEqual(['u1.0', 'a1.0', 'u2.0', 'a2.0'])

    appendNodes(CARD, [human('u3.0', '言い直し', 'u2.0'), reply('a3.0')])
    expect(getRows(CARD).find((row) => row.kind === 'rewound')).toMatchObject({ count: 2 })
    expect(visibleIds()).toEqual(['u1.0', 'a1.0', 'u3.0', 'a3.0'])
  })

  it('印が無い会話では見出しを出さない', () => {
    appendNodes(CARD, [human('u1.0', '最初'), reply('a1.0'), human('u2.0', '二つ目'), reply('a2.0')])
    expect(getRows(CARD).some((row) => row.kind === 'rewound')).toBe(false)
  })

  it('入れ子の分かれ目：内側の古い枝も外側の古い枝も、新しい枝だけが主役になる', () => {
    appendNodes(CARD, [
      human('p.0', '前置き'),
      human('c1.0', '外の古い枝'),
      reply('a1.0'),
      human('d1.0', '内の古い枝'),
      human('d2.0', '内の言い直し', 'd1.0'),
      reply('a2.0'),
      human('c2.0', '外の言い直し', 'c1.0'),
      reply('a3.0'),
    ])
    expect(getRows(CARD).find((row) => row.kind === 'rewound')).toMatchObject({ count: 5 })
    expect(visibleIds()).toEqual(['p.0', 'c2.0', 'a3.0'])
  })

  it('根の枝分かれ（番号が進む）と混ざっても、新しい根の側が主役のまま', () => {
    appendNodes(CARD, [
      human('r1.0', '1つ目の根', undefined, 0),
      reply('b0.0', 0),
      human('r2.0', '2つ目の根', undefined, 1),
      reply('b1.0', 1),
      human('c1.0', '古い言い方', undefined, 1),
      reply('b2.0', 1),
      human('c2.0', '言い直し', 'c1.0', 1),
      reply('b3.0', 1),
    ])
    expect(getRows(CARD).find((row) => row.kind === 'rewound')).toMatchObject({ count: 4 })
    expect(visibleIds()).toEqual(['r2.0', 'b1.0', 'c2.0', 'b3.0'])
  })
})

describe('読まれる前に取り消した発言の畳み', () => {
  it('取り消した発言だけが畳まれ、後から届いた取り消しの印でも畳み直す', () => {
    appendNodes(CARD, [human('u1.0', '最初'), reply('a1.0'), human('h.0', '取り消した'), human('n.0', '次')])
    expect(visibleIds()).toEqual(['u1.0', 'a1.0', 'h.0', 'n.0'])

    appendNodes(CARD, [
      node('h.0', null, { kind: 'user_message', text: '取り消した', origin: { kind: 'human' }, cancelled: true }),
    ])

    expect(getRows(CARD).find((row) => row.kind === 'rewound')).toMatchObject({ count: 1 })
    expect(visibleIds()).toEqual(['u1.0', 'a1.0', 'n.0'])
  })
})
