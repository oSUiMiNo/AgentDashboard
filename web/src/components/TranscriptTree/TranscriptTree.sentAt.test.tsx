import { act, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

/** 畳みを全部開く（作業の行は畳みの一行へ入るため。設計§2）。 */
async function 開く() {
  for (let guard = 0; guard < 10; guard += 1) {
    const fold = document.querySelector(
      '[data-testid="transcript-row"][data-kind="fold"][data-expanded="false"]:not([data-filed-count="0"])',
    )
    if (!fold) {
      return
    }
    const button = fold.querySelector('button')
    if (!button) {
      return
    }
    ;(button as HTMLElement).click()
  }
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
    await act(async () => {
      await 開く()
    })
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
    expect(時刻('user_message')?.getAttribute('data-tip')).toMatch(/\d{4}\/\d{2}\/\d{2}/)
  })

  it('開いたまま日付が変わったら、前の日の発言に日付を付け直す', async () => {
    const 今日 = new Date()
    今日.setHours(23, 59, 58, 0)
    const 昨夜の23時40分 = new Date(今日)
    昨夜の23時40分.setHours(23, 40, 0, 0)
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], shouldAdvanceTime: true })
    try {
      vi.setSystemTime(今日)
      await 置く(行({ kind: 'user_message', text: '指示です' }, 'u1', 昨夜の23時40分.getTime()))
      expect(時刻('user_message')).toHaveTextContent(/^23:40$/)

      act(() => {
        vi.setSystemTime(今日.getTime() + 5_000)
        vi.advanceTimersByTime(1_000)
      })
      const 日付 = `${昨夜の23時40分.getMonth() + 1}/${昨夜の23時40分.getDate()} 23:40`
      expect(時刻('user_message')).toHaveTextContent(日付)
    } finally {
      vi.useRealTimers()
    }
  })

  it('時刻が分からない行には出さない', async () => {
    await 置く(行({ kind: 'user_message', text: '指示です' }, 'u1', 0))
    expect(時刻('user_message')).toBeNull()
  })
})
