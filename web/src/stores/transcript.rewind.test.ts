import { afterEach, describe, expect, it } from 'vitest'
import { waitFor } from '@testing-library/react'
import type { Node, TreeNode } from '@/lib/protocol'
import { appendNodes, clearAllTranscripts, getNode, getRewindTargets } from './transcript'

const CARD = '11111111-2222-3333-4444-555555555555'

let ts = 0
function row(id: string, parent: string | null, node: Node): TreeNode {
  ts += 1000
  return { id, parent, node, ts, branch: 0 }
}

afterEach(() => {
  clearAllTranscripts()
})

describe('ストアが出す巻き戻す先', () => {
  it('届いた履歴から、最新を 0 とした順番と編集の有無が引ける', async () => {
    ts = 0
    appendNodes(CARD, [
      row('u1', null, { kind: 'user_message', text: '一つ目', origin: { kind: 'human' } }),
      row('a1', 'u1', { kind: 'assistant_text', text: '返事' }),
      row('t1', 'a1', { kind: 'tool_call', name: 'Edit', input: {}, result: null, status: 'ok', subagent: null }),
      row('u2', 'a1', { kind: 'user_message', text: '二つ目', origin: { kind: 'human' } }),
    ])
    await waitFor(() => expect(getRewindTargets(CARD).size).toBe(2))
    expect(getRewindTargets(CARD).get('u1')).toMatchObject({
      hasEdits: true,
      target: { nth_from_latest: 1, text_head: '一つ目' },
    })
    expect(getRewindTargets(CARD).get('u2')).toMatchObject({
      hasEdits: false,
      target: { nth_from_latest: 0 },
    })
  })

  it('発言が増えると順番が1つずつずれ、変わらない行は同じ参照のまま', async () => {
    ts = 0
    appendNodes(CARD, [
      row('u1', null, { kind: 'user_message', text: '一つ目', origin: { kind: 'human' } }),
      row('a1', 'u1', { kind: 'assistant_text', text: '返事' }),
    ])
    await waitFor(() => expect(getRewindTargets(CARD).size).toBe(1))
    const before = getRewindTargets(CARD).get('u1')
    appendNodes(CARD, [row('a2', 'a1', { kind: 'assistant_text', text: '追記' })])
    await waitFor(() => expect(getNode(CARD, 'a2')).toBeDefined())
    expect(getRewindTargets(CARD).get('u1')).toBe(before)
    appendNodes(CARD, [row('u2', 'a2', { kind: 'user_message', text: '二つ目', origin: { kind: 'human' } })])
    await waitFor(() => expect(getRewindTargets(CARD).get('u1')?.target.nth_from_latest).toBe(1))
    expect(getRewindTargets(CARD).get('u2')?.target.nth_from_latest).toBe(0)
  })

  it('知らないカードは空', () => {
    expect(getRewindTargets('00000000-0000-0000-0000-000000000000').size).toBe(0)
  })
})
