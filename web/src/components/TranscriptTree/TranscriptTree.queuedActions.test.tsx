import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionMeta, TreeNode } from '@/lib/protocol'
import * as bridge from '@/lib/composerBridge'
import * as terminal from '@/lib/terminalBridge'
import { TranscriptTree } from './TranscriptTree'
import { resetQueueOps, QUEUE_CONFIRM_MS, CANCEL_TIMEOUT_MESSAGE } from '@/lib/queueActions'
import { applySessionSnapshot, clearSessions } from '@/stores/sessions'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'

const CARD = '11111111-2222-3333-4444-555555555555'

function 待ち(text: string, index: number, taken = false): TreeNode {
  return {
    id: `queue:s1:${index}`,
    parent: null,
    node: { kind: 'queued_message', text, taken },
    ts: 0,
    branch: 0,
  }
}

const 完了の知らせ =
  '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<summary>Agent "調べる" completed</summary>\n</task-notification>'

const 発言: TreeNode = {
  id: 'u1',
  parent: null,
  node: { kind: 'user_message', text: 'はじめの発言' },
  ts: 1,
  branch: 0,
}

let keys: ReturnType<typeof vi.fn<typeof terminal.sendTerminalKey>>
let fill: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  clearAllTranscripts()
  useWsStore.setState({ subscribeTranscript: () => () => {} } as never)
  keys = vi.fn(() => true)
  vi.spyOn(terminal, 'sendTerminalKey').mockImplementation(keys)
  fill = vi.spyOn(bridge, 'requestQueueFill').mockReturnValue(true)
})

afterEach(() => {
  resetQueueOps()
  clearAllTranscripts()
  clearSessions()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function 描く(nodes: TreeNode[], 行の数: number) {
  render(<TranscriptTree cardId={CARD} />)
  appendNodes(CARD, nodes)
  await waitFor(() =>
    expect(screen.getByTestId('transcript-status').dataset.rowCount).toBe(String(行の数)),
  )
}

describe('待ちの行の操作（構造化ビュー強化 設計§4-1）', () => {
  it('待ちが無ければ操作は出ない', async () => {
    await 描く([発言], 1)
    expect(screen.queryByTestId('queued-actions')).toBeNull()
  })

  it('待ちが1件なら、その行の下に「取消」「今送る」だけが出て、説明の文は出ない', async () => {
    await 描く([発言, 待ち('あとで頼む', 0)], 2)
    const 操作 = screen.getByTestId('queued-actions')
    expect(within(操作).getAllByRole('button').map((button) => button.textContent)).toEqual(['取消', '今送る'])
    expect(操作).toHaveTextContent(/^取消今送る$/)
  })

  it('セッションが止まった後は、待っているとも送れるとも言わず、読まれる前に止まったと言う', async () => {
    applySessionSnapshot([{ card_id: CARD, status: { kind: 'ended', ok: true }, agent_connected: false } as SessionMeta])
    await 描く([発言, 待ち('あとで頼む', 0)], 2)
    expect(screen.queryByTestId('queued-actions')).toBeNull()
    expect(screen.getByTestId('queued-undelivered')).toHaveTextContent('読まれる前に止まりました')
    act(() => applySessionSnapshot([{ card_id: CARD, status: { kind: 'working' }, agent_connected: true } as SessionMeta]))
    expect(screen.getByTestId('queued-actions')).toBeInTheDocument()
  })

  it('待っているのがサブエージェントの完了の知らせだけなら、操作は出ない。人の指示が混ざれば出る', async () => {
    await 描く([発言, 待ち(完了の知らせ, 0)], 2)
    expect(screen.queryByTestId('queued-actions')).toBeNull()
    appendNodes(CARD, [待ち('あとで頼む', 1), 待ち(完了の知らせ, 2)])
    await waitFor(() => expect(screen.getAllByTestId('queued-actions')).toHaveLength(1))
  })

  it('自分の指示の後ろに完了の知らせが待っていても、操作は自分の指示のすぐ下に付く', async () => {
    await 描く([発言, 待ち('あとで頼む', 0), 待ち(完了の知らせ, 1)], 3)
    const 行 = screen.getAllByTestId('transcript-row').filter((row) => row.dataset.kind === 'queued_message')
    expect(within(行[0]).queryByTestId('queued-actions')).not.toBeNull()
    expect(within(行[1]).queryByTestId('queued-actions')).toBeNull()
  })

  it('知らせが上限を超えて待っていても、自分の指示は「ほか N 件」に隠れず、操作はその下に付く', async () => {
    await 描く([発言, ...[0, 1, 2, 3].map((n) => 待ち(完了の知らせ, n)), 待ち('あとで頼む', 4)], 5)
    const 行 = screen.getAllByTestId('transcript-row')
    expect(行.map((row) => row.dataset.kind).slice(1)).toEqual(['queued_message', 'queued_message', 'queued_message', 'queued-more'])
    expect(within(行[3]).queryByTestId('queued-actions')).not.toBeNull()
    expect(行[3]).toHaveTextContent('あとで頼む')
    expect(within(行[4]).queryByTestId('queued-actions')).toBeNull()
  })

  it('待ちが複数でも、操作は1か所だけ（いちばん下の待ちの行）', async () => {
    await 描く([発言, 待ち('一つ目', 0), 待ち('二つ目', 1)], 3)
    expect(screen.getAllByTestId('queued-actions')).toHaveLength(1)
    const 行 = screen.getAllByTestId('transcript-row').filter((row) => row.dataset.kind === 'queued_message')
    expect(within(行[行.length - 1]).queryByTestId('queued-actions')).not.toBeNull()
    expect(within(行[0]).queryByTestId('queued-actions')).toBeNull()
  })

  it('待ちが上限を超えて「ほか N 件」に畳まれても、操作はその行にだけ出る', async () => {
    const 待ちたち = ['a', 'b', 'c', 'd', 'e'].map((text, index) => 待ち(text, index))
    render(<TranscriptTree cardId={CARD} />)
    appendNodes(CARD, [発言, ...待ちたち])
    await waitFor(() => expect(screen.getByTestId('queued-actions')).toBeInTheDocument())
    expect(screen.getAllByTestId('queued-actions')).toHaveLength(1)
    const もっと = screen
      .getAllByTestId('transcript-row')
      .find((row) => row.dataset.kind === 'queued-more')
    expect(もっと).toBeDefined()
    expect(within(もっと as HTMLElement).queryByTestId('queued-actions')).not.toBeNull()
  })

  it('取り消して入力欄へ戻す：端末へ ↑ を送り、待ちが読まれた知らせが来てから、読まれていない待ち全部を入力欄へ渡す', async () => {
    await 描く([発言, 待ち('一つ目', 0), 待ち('読まれた', 1, true), 待ち('三つ目', 2)], 3)
    await userEvent.click(screen.getByTestId('queued-cancel'))
    expect(keys.mock.calls).toEqual([[CARD, 'up']])
    expect(fill).not.toHaveBeenCalled()
    appendNodes(CARD, [待ち('一つ目', 0, true), 待ち('三つ目', 2, true)])
    await waitFor(() => expect(fill).toHaveBeenCalledWith(CARD, ['一つ目', '三つ目']))
    expect(fill).toHaveBeenCalledTimes(1)
  })

  it('取り消し：続けて2回押しても、戻すのは1回。処理中は2つのボタンとも押せない', async () => {
    await 描く([発言, 待ち('一つ目', 0)], 2)
    const user = userEvent.setup()
    await user.dblClick(screen.getByTestId('queued-cancel'))
    expect(keys.mock.calls).toEqual([[CARD, 'up']])
    expect(screen.getByTestId('queued-cancel')).toBeDisabled()
    expect(screen.getByTestId('queued-send-now')).toBeDisabled()
    appendNodes(CARD, [待ち('一つ目', 0, true)])
    await waitFor(() => expect(fill).toHaveBeenCalledTimes(1))
  })

  it('取り消し：待ちが消えなければ、入力欄へは戻さず、理由を出してボタンを戻す', async () => {
    await 描く([発言, 待ち('一つ目', 0)], 2)
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByTestId('queued-cancel'))
    await act(async () => {
      vi.advanceTimersByTime(QUEUE_CONFIRM_MS)
    })
    expect(screen.getByTestId('queued-action-error')).toHaveTextContent(CANCEL_TIMEOUT_MESSAGE)
    expect(screen.getByTestId('queued-cancel')).toBeEnabled()
    expect(fill).not.toHaveBeenCalled()
  })

  it('今すぐ送る：端末へ Ctrl+X のあと Ctrl+S を送る。入力欄へは何も渡さない', async () => {
    await 描く([発言, 待ち('急ぎ', 0)], 2)
    await userEvent.dblClick(screen.getByTestId('queued-send-now'))
    expect(keys.mock.calls).toEqual([
      [CARD, 'ctrl-x'],
      [CARD, 'ctrl-s'],
    ])
    expect(fill).not.toHaveBeenCalled()
  })

  it('読まれて消えたら、操作も消える', async () => {
    await 描く([発言, 待ち('消える', 0)], 2)
    expect(screen.getByTestId('queued-actions')).toBeInTheDocument()
    appendNodes(CARD, [待ち('消える', 0, true)])
    await waitFor(() => expect(screen.queryByTestId('queued-actions')).toBeNull())
  })
})
