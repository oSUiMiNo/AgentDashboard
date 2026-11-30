/**
 * 発言のコピーのボタン（`構造化ビューの発言をコピーできるようにする`）。
 *
 * 見るのは出る場所と、写す中身と、写せなかったときの逃げ道。**押せる位置・行の高さ・重なりは
 * jsdom には配置が無いので測れない**——それは画面の試験（`e2e/transcript.spec.ts`）が見る。
 */
import { fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyToClipboard } from '@/lib/clipboard'
import { BODY_FOLD_GRACE_LINES, BODY_FOLD_LINES } from '@/lib/markdown'
import type { TreeNode } from '@/lib/protocol'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'
import { TranscriptTree } from './TranscriptTree'

vi.mock('@/lib/clipboard', () => ({ copyToClipboard: vi.fn() }))

const CARD = '11111111-2222-3333-4444-555555555555'

function 行(node: TreeNode['node'], id: string, ts = 0): TreeNode {
  return { id, parent: null, node, ts, branch: 0 }
}

const 長い本文 = Array.from(
  { length: BODY_FOLD_LINES + BODY_FOLD_GRACE_LINES + 30 },
  (_, i) => `ながい本文の${i}行目`,
).join('\n')

beforeEach(() => {
  clearAllTranscripts()
  useWsStore.setState({ subscribeTranscript: () => () => {} } as never)
  vi.mocked(copyToClipboard).mockReset()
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

const ボタン = (kind: string) =>
  document.querySelector(
    `[data-testid="transcript-row"][data-kind="${kind}"] [data-testid="copy-message"]`,
  ) as HTMLButtonElement | null

describe('どの行に出るか', () => {
  it('利用者の発言とアシスタントの本文に出て、それ以外の行には出ない', async () => {
    await 置く(
      行({ kind: 'user_message', text: '指示です' }, 'u1', 1),
      行({ kind: 'assistant_text', text: '返事です' }, 'a1', 2),
      行({ kind: 'queued_message', text: '待ちです', taken: false }, 'q1', 3),
      行({ kind: 'thinking', text: '考え中' }, 't1', 4),
    )
    expect(ボタン('user_message')).not.toBeNull()
    expect(ボタン('assistant_text')).not.toBeNull()
    expect(ボタン('queued_message')).toBeNull()
    expect(ボタン('thinking')).toBeNull()
  })

  it('本文が空なら出さない', async () => {
    await 置く(行({ kind: 'assistant_text', text: '' }, 'a1'))
    expect(ボタン('assistant_text')).toBeNull()
  })
})

describe('何を写すか', () => {
  it('利用者の発言の本文をそのまま写す', async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(true)
    await 置く(行({ kind: 'user_message', text: '1行目\n2行目' }, 'u1'))
    fireEvent.click(ボタン('user_message')!)
    expect(copyToClipboard).toHaveBeenCalledWith('1行目\n2行目')
  })

  it('畳まれている本文でも、見えているぶんではなく全文を写す', async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(true)
    await 置く(行({ kind: 'assistant_text', text: 長い本文 }, 'a1'))
    const 行の要素 = document.querySelector('[data-testid="transcript-row"][data-kind="assistant_text"]')!
    // 畳まれていること（末尾の行は画面に出ていない）
    expect(行の要素.textContent).not.toContain('ながい本文の104行目')
    expect(行の要素.querySelector('[data-testid="body-toggle"]')?.textContent).toBe('続きを読む')

    fireEvent.click(ボタン('assistant_text')!)

    expect(copyToClipboard).toHaveBeenCalledWith(長い本文)
  })

  it('押しても、畳みの開閉は動かない', async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(true)
    await 置く(行({ kind: 'assistant_text', text: 長い本文 }, 'a1'))
    fireEvent.click(ボタン('assistant_text')!)
    await waitFor(() => expect(ボタン('assistant_text')!.getAttribute('data-state')).toBe('done'))
    const 開閉 = document.querySelector('[data-testid="body-toggle"]')!
    expect(開閉.textContent, '開いていないこと').toBe('続きを読む')
  })
})

describe('写せたとき・写せなかったとき', () => {
  it('写せたら、合図を出して、しばらくして戻す', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      vi.mocked(copyToClipboard).mockResolvedValue(true)
      await 置く(行({ kind: 'user_message', text: '指示' }, 'u1'))
      fireEvent.click(ボタン('user_message')!)
      await waitFor(() => expect(ボタン('user_message')!.getAttribute('data-state')).toBe('done'))
      expect(document.querySelector('[role="status"]')?.textContent).toBe('コピーしました')
      await vi.advanceTimersByTimeAsync(2000)
      await waitFor(() => expect(ボタン('user_message')!.getAttribute('data-state')).toBe('idle'))
    } finally {
      vi.useRealTimers()
    }
  })

  it('写せなかったら、全文を選べる枠を出す（押しても何も起きない形にしない）', async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(false)
    await 置く(行({ kind: 'assistant_text', text: 長い本文 }, 'a1'))
    expect(document.querySelector('[data-testid="copy-message-fallback"]')).toBeNull()

    fireEvent.click(ボタン('assistant_text')!)

    await waitFor(() =>
      expect(document.querySelector('[data-testid="copy-message-fallback"]')).not.toBeNull(),
    )
    const 枠 = document.querySelector('[data-testid="copy-message-fallback-text"]') as HTMLTextAreaElement
    expect(枠.value, '畳まれている本文も全文が入っていること').toBe(長い本文)
    expect(枠.readOnly).toBe(true)
  })
  it('枠が開いている間にボタンを押すと、写し直さず枠を閉じて、焦点をボタンへ戻す', async () => {
    vi.mocked(copyToClipboard).mockReset()
    vi.mocked(copyToClipboard).mockResolvedValue(false)
    await 置く(行({ kind: 'assistant_text', text: 長い本文 }, 'a1'))
    fireEvent.click(ボタン('assistant_text')!)
    await waitFor(() =>
      expect(document.querySelector('[data-testid="copy-message-fallback"]')).not.toBeNull(),
    )
    expect(copyToClipboard).toHaveBeenCalledTimes(1)

    fireEvent.click(ボタン('assistant_text')!)

    await waitFor(() =>
      expect(document.querySelector('[data-testid="copy-message-fallback"]')).toBeNull(),
    )
    expect(copyToClipboard).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(document.activeElement).toBe(ボタン('assistant_text')))
  })

  it('枠を Esc で閉じたとき、焦点をボタンへ戻す', async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(false)
    await 置く(行({ kind: 'assistant_text', text: 長い本文 }, 'a1'))
    fireEvent.click(ボタン('assistant_text')!)
    await waitFor(() =>
      expect(document.querySelector('[data-testid="copy-message-fallback"]')).not.toBeNull(),
    )

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })

    await waitFor(() =>
      expect(document.querySelector('[data-testid="copy-message-fallback"]')).toBeNull(),
    )
    await waitFor(() => expect(document.activeElement).toBe(ボタン('assistant_text')))
  })
})
