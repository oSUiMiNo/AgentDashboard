/**
 * 吹き出しとアシスタントの本文に、送られた時刻を出す（修正ラッシュ_2026-1206 要望16）。
 *
 * 出すのは発言（利用者の吹き出し・機械が入れた吹き出し・アシスタントの本文）だけで、
 * 思考やツールの行には出さない。位置と見た目は画面の試験と撮影で見る。
 */
import { render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TreeNode } from '@/lib/protocol'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'
import { TranscriptTree } from './TranscriptTree'

const CARD = '11111111-2222-3333-4444-555555555555'
const 今日の9時5分 = (() => {
  const d = new Date()
  d.setHours(9, 5, 0, 0)
  return d.getTime()
})()

function 行(node: TreeNode['node'], id: string, ts = 今日の9時5分): TreeNode {
  return { id, parent: null, node, ts, branch: 0 }
}

beforeEach(() => {
  clearAllTranscripts()
  useWsStore.setState({ subscribeTranscript: () => () => {} } as never)
})

afterEach(() => {
  clearAllTranscripts()
})

async function 置く(...nodes: TreeNode[]) {
  appendNodes(CARD, nodes)
  render(<TranscriptTree cardId={CARD} />)
  await waitFor(() =>
    expect(document.querySelectorAll('[data-testid="transcript-row"]').length).toBe(nodes.length),
  )
}

const 時刻 = (kind: string) =>
  document.querySelector(`[data-testid="transcript-row"][data-kind="${kind}"] [data-testid="sent-at"]`)

describe('送られた時刻', () => {
  it('利用者の吹き出しとアシスタントの本文に出て、思考には出ない', async () => {
    await 置く(
      行({ kind: 'user_message', text: '指示です' }, 'u1'),
      行({ kind: 'assistant_text', text: '返事です' }, 'a1'),
      行({ kind: 'thinking', text: '考え中' }, 't1'),
    )
    expect(時刻('user_message')).toHaveTextContent('09:05')
    expect(時刻('assistant_text')).toHaveTextContent('09:05')
    expect(時刻('thinking')).toBeNull()
  })

  it('機械が入れた吹き出し（中断・差し込まれた文）にも出る', async () => {
    await 置く(
      行({ kind: 'user_message', text: '[Request interrupted by user]', origin: { kind: 'interrupted' } }, 'i1'),
    )
    expect(時刻('user_message')).toHaveTextContent('09:05')
  })

  it('マウスを載せると、日付つきの時刻が出る', async () => {
    await 置く(行({ kind: 'user_message', text: '指示です' }, 'u1'))
    expect(時刻('user_message')?.getAttribute('title')).toMatch(/\d{4}\/\d{2}\/\d{2}/)
  })

  it('時刻が分からない行には出さない', async () => {
    await 置く(行({ kind: 'user_message', text: '指示です' }, 'u1', 0))
    expect(時刻('user_message')).toBeNull()
  })
})
