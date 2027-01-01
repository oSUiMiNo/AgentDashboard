import { waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Node, TreeNode } from '@/lib/protocol'
import { appendNodes, clearAllTranscripts, getNode, getRows, type NodeRow } from '@/stores/transcript'
import { revealNode } from './historyReveal'

const CARD = '99999999-aaaa-bbbb-cccc-000000000001'

function node(id: string, parent: string | null, inner: Node, ts: number, branch = 0): TreeNode {
  return { id, parent, node: inner, ts, branch }
}

const bash = (output: string): Node => ({
  kind: 'tool_call',
  name: 'Bash',
  input: { command: 'echo' },
  result: { stdout: output },
  status: 'ok',
  subagent: null,
})

async function 届ける(nodes: TreeNode[]): Promise<void> {
  appendNodes(CARD, nodes)
  await waitFor(() => expect(getNode(CARD, nodes[nodes.length - 1]!.id)).toBeDefined())
}

function rowOf(id: string): NodeRow | undefined {
  return getRows(CARD).find((row): row is NodeRow => row.kind === 'node' && row.id === id)
}

beforeEach(() => {
  clearAllTranscripts()
})

afterEach(() => {
  clearAllTranscripts()
})

function 作業つきの会話(): TreeNode[] {
  return [
    node('u1', null, { kind: 'user_message', text: '調べて' }, 1_000),
    node('a1', null, { kind: 'assistant_text', text: '調べます' }, 2_000),
    node('t1', 'a1', bash('畳みの奥の出力'), 3_000),
    node('t2', 'a1', bash('もう1つの出力'), 3_100),
    node('a2', null, { kind: 'assistant_text', text: '終わりました' }, 4_000),
  ]
}

describe('revealNode', () => {
  it('畳みとまとめ行の中のツール呼び出しを、行として出して詳細まで開く', async () => {
    await 届ける(作業つきの会話())
    expect(rowOf('t1')).toBeUndefined()

    expect(revealNode(CARD, 't1')).toBe(true)

    const row = rowOf('t1')
    expect(row).toBeDefined()
    expect(row!.expanded).toBe(true)
  })

  it('もう出ている行はそのまま使い、開き方を変えない', async () => {
    await 届ける(作業つきの会話())
    expect(revealNode(CARD, 'u1')).toBe(true)
    expect(rowOf('u1')).toBeDefined()
  })

  it('知らないノードは断る', async () => {
    await 届ける(作業つきの会話())
    expect(revealNode(CARD, 'nothing')).toBe(false)
  })

  it('巻き戻し前の枝の中の発言も、枝を開いて出す', async () => {
    await 届ける([
      node('old-u', null, { kind: 'user_message', text: '巻き戻す前の発言' }, 1_000, 0),
      node('old-a', null, { kind: 'assistant_text', text: '巻き戻す前の返答' }, 1_500, 0),
      node('new-u', null, { kind: 'user_message', text: '巻き戻した後の発言' }, 2_000, 1),
    ])
    expect(rowOf('old-u')).toBeUndefined()

    expect(revealNode(CARD, 'old-u')).toBe(true)

    expect(rowOf('old-u')).toBeDefined()
  })

  it('巻き戻した後の枝が同じ番号(0)でも、巻き戻し前の発言を枝を開いて出す', async () => {
    await 届ける([
      node('old-u', null, { kind: 'user_message', text: '巻き戻す前の発言' }, 1_000, 0),
      node('old-a', 'old-u', { kind: 'assistant_text', text: '巻き戻す前の返答' }, 1_500, 0),
      node('new-u', null, { kind: 'user_message', text: '巻き戻した後の発言', supersedes: 'old-u' }, 2_000, 0),
    ])
    expect(rowOf('old-u')).toBeUndefined()

    expect(revealNode(CARD, 'old-u')).toBe(true)
    expect(rowOf('old-u')).toBeDefined()

    expect(revealNode(CARD, 'old-a')).toBe(true)
    expect(rowOf('old-a')).toBeDefined()
  })

  it('サブエージェントの中の本文と、呼び出しの入力の言葉の両方へ届く', async () => {
    await 届ける([
      node('u1', null, { kind: 'user_message', text: '子に任せて' }, 1_000),
      node('a1', null, { kind: 'assistant_text', text: '任せます' }, 2_000),
      node('call', 'a1', { kind: 'tool_call', name: 'Agent', input: { description: '調査' }, result: 'done', status: 'ok', subagent: null }, 3_000),
      node('agent:1', 'call', { kind: 'subagent', agent_type: 'Explore', spawn_depth: 1 }, 3_100),
      node('inner-a', 'agent:1', { kind: 'assistant_text', text: '子の中の返答' }, 3_200),
      node('inner-t', 'agent:1', bash('子の中のツールの出力'), 3_300),
      node('a2', null, { kind: 'assistant_text', text: '終わりました' }, 5_000),
    ])
    expect(rowOf('inner-t')).toBeUndefined()

    expect(revealNode(CARD, 'inner-t')).toBe(true)
    expect(rowOf('inner-t')).toBeDefined()

    expect(revealNode(CARD, 'inner-a')).toBe(true)
    expect(rowOf('inner-a')).toBeDefined()

    // 呼び出し自体に当たった時は、入力の言葉が見えるように「入力・結果」も開く
    expect(getRows(CARD).find((row) => row.kind === 'agent-detail')).toMatchObject({ expanded: false })
    expect(revealNode(CARD, 'call')).toBe(true)
    expect(getRows(CARD).find((row) => row.kind === 'agent-detail')).toMatchObject({ ownerId: 'call', expanded: true })
  })
})
