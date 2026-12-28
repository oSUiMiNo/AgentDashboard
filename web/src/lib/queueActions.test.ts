import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CardId, TreeNode } from '@/lib/protocol'
import * as bridge from '@/lib/composerBridge'
import { dropDraft, readDraft } from '@/lib/drafts'
import { clearSessions, getCardNotices } from '@/stores/sessions'
import * as terminal from '@/lib/terminalBridge'
import { appendNodes, clearAllTranscripts, queuedItems, resetTranscript } from '@/stores/transcript'
import {
  ALREADY_READ_MESSAGE,
  CANCEL_TIMEOUT_MESSAGE,
  cancelQueuedToComposer,
  NO_TERMINAL_MESSAGE,
  QUEUE_CONFIRM_MS,
  resetQueueOps,
  sendQueuedNow,
  SEND_NOW_TIMEOUT_MESSAGE,
  useQueueOp,
} from './queueActions'
import { act, renderHook } from '@testing-library/react'

const CARD = 'card-q' as CardId

function 待ち(text: string, index: number, taken = false, ended?: 'read' | 'withdrawn'): TreeNode {
  return {
    id: `queue:s1:${index}`,
    parent: null,
    node: { kind: 'queued_message', text, taken, ended },
    ts: 0,
    branch: 0,
  }
}

let keys: ReturnType<typeof vi.fn<typeof terminal.sendTerminalKey>>
let fill: ReturnType<typeof vi.spyOn>

async function 待ちを入れる(...texts: string[]) {
  appendNodes(CARD, texts.map((text, index) => 待ち(text, index)))
  await vi.waitFor(() => expect(queuedItems(CARD)).toHaveLength(texts.length))
}

async function 読まれたことにする(...texts: string[]) {
  appendNodes(CARD, texts.map((text, index) => 待ち(text, index, true)))
  await vi.waitFor(() => expect(queuedItems(CARD)).toHaveLength(0))
}

beforeEach(() => {
  clearAllTranscripts()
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

describe('待ちの行の操作', () => {
  it('取り消して入力欄へ戻す：↑ を送り、待ちが消えたと分かってから、その本文を入力欄へ渡す', async () => {
    await 待ちを入れる('一つ目', '二つ目')
    cancelQueuedToComposer(CARD)
    expect(keys.mock.calls).toEqual([[CARD, 'up']])
    expect(fill).not.toHaveBeenCalled()

    await 読まれたことにする('一つ目', '二つ目')

    expect(fill).toHaveBeenCalledTimes(1)
    expect(fill).toHaveBeenCalledWith(CARD, ['一つ目', '二つ目'])
  })

  it('取り消し：戻る先の入力欄が画面に無いときは、本文を下書きへ置く', async () => {
    fill.mockReturnValue(false)
    await 待ちを入れる('一つ目', '二つ目')
    cancelQueuedToComposer(CARD)
    await 読まれたことにする('一つ目', '二つ目')
    expect(readDraft(CARD, null)).toBe('一つ目\n二つ目')
    dropDraft(CARD, null)
  })

  it('取り消し：読まれた文は入力欄へ戻さず、1つも取り消せなければそう出す', async () => {
    await 待ちを入れる('一つ目', '二つ目')
    cancelQueuedToComposer(CARD)
    appendNodes(CARD, [待ち('一つ目', 0, true, 'read'), 待ち('二つ目', 1, true, 'withdrawn')])
    await vi.waitFor(() => expect(fill).toHaveBeenCalledWith(CARD, ['二つ目']))
    expect(getCardNotices(CARD)).toEqual([])

    fill.mockClear()
    appendNodes(CARD, [待ち('三つ目', 2)])
    await vi.waitFor(() => expect(queuedItems(CARD)).toHaveLength(1))
    cancelQueuedToComposer(CARD)
    appendNodes(CARD, [待ち('三つ目', 2, true, 'read')])
    await vi.waitFor(() => expect(getCardNotices(CARD).map((notice) => notice.message)).toEqual([ALREADY_READ_MESSAGE]))
    expect(fill).not.toHaveBeenCalled()
  })

  it('取り消し：サブエージェントの完了の知らせも待っているときは、人の指示だけを入力欄へ渡し、知らせが読まれるのを待たない', async () => {
    const 知らせ =
      '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<summary>Agent "調べる" completed</summary>\n</task-notification>'
    appendNodes(CARD, [待ち('一つ目', 0), 待ち(知らせ, 1)])
    await vi.waitFor(() => expect(queuedItems(CARD).map((item) => item.text)).toEqual(['一つ目']))
    cancelQueuedToComposer(CARD)
    appendNodes(CARD, [待ち('一つ目', 0, true)])
    await vi.waitFor(() => expect(fill).toHaveBeenCalledWith(CARD, ['一つ目']))
  })

  it('取り消し：続けて押しても、↑ は1回・入力欄への受け渡しも1回', async () => {
    await 待ちを入れる('一つ目')
    cancelQueuedToComposer(CARD)
    cancelQueuedToComposer(CARD)
    cancelQueuedToComposer(CARD)
    expect(keys.mock.calls).toEqual([[CARD, 'up']])

    await 読まれたことにする('一つ目')

    expect(fill).toHaveBeenCalledTimes(1)
    cancelQueuedToComposer(CARD)
    expect(keys.mock.calls).toEqual([[CARD, 'up']])
  })

  it('取り消し：履歴が読み直されて待ちが見えなくなっただけでは、読まれたことにしない', async () => {
    await 待ちを入れる('一つ目')
    cancelQueuedToComposer(CARD)

    resetTranscript(CARD)

    expect(fill).not.toHaveBeenCalled()
  })

  it('取り消し：待ちが一件も無ければ何もしない', () => {
    cancelQueuedToComposer(CARD)
    expect(keys).not.toHaveBeenCalled()
    expect(fill).not.toHaveBeenCalled()
  })

  it('取り消し：端末につながっていなければ入力欄へ戻さず、理由を出す', async () => {
    keys.mockReturnValue(false)
    await 待ちを入れる('一つ目')
    const { result } = renderHook(() => useQueueOp(CARD))

    act(() => cancelQueuedToComposer(CARD))

    expect(result.current).toEqual({ busy: null, error: NO_TERMINAL_MESSAGE })
    await 読まれたことにする('一つ目')
    expect(fill).not.toHaveBeenCalled()
  })

  it('取り消し：待ちが消えなければ入力欄へ戻さず、理由と「もう一度」を出す', async () => {
    await 待ちを入れる('一つ目')
    const { result } = renderHook(() => useQueueOp(CARD))
    vi.useFakeTimers()

    act(() => cancelQueuedToComposer(CARD))
    expect(result.current.busy).toBe('cancel')
    act(() => {
      vi.advanceTimersByTime(QUEUE_CONFIRM_MS)
    })

    expect(result.current).toEqual({ busy: null, error: CANCEL_TIMEOUT_MESSAGE })
    expect(fill).not.toHaveBeenCalled()
    act(() => cancelQueuedToComposer(CARD))
    expect(keys.mock.calls).toEqual([
      [CARD, 'up'],
      [CARD, 'up'],
    ])
    expect(result.current.error).toBeNull()
  })

  it('今すぐ送る：Ctrl+X のあと Ctrl+S をこの順で1回だけ送る。続けて押しても増えない', async () => {
    await 待ちを入れる('急ぎ')
    sendQueuedNow(CARD)
    sendQueuedNow(CARD)
    expect(keys.mock.calls).toEqual([
      [CARD, 'ctrl-x'],
      [CARD, 'ctrl-s'],
    ])
    await 読まれたことにする('急ぎ')
    expect(fill).not.toHaveBeenCalled()
  })

  it('今すぐ送る：待ちが消えなければ、理由を出して押し直せる', async () => {
    await 待ちを入れる('急ぎ')
    const { result } = renderHook(() => useQueueOp(CARD))
    vi.useFakeTimers()

    act(() => sendQueuedNow(CARD))
    expect(result.current.busy).toBe('send-now')
    act(() => {
      vi.advanceTimersByTime(QUEUE_CONFIRM_MS)
    })

    expect(result.current).toEqual({ busy: null, error: SEND_NOW_TIMEOUT_MESSAGE })
  })

  it('入力欄が居なくても例外を出さない', async () => {
    fill.mockReturnValue(false)
    await 待ちを入れる('x')
    cancelQueuedToComposer(CARD)
    await expect(読まれたことにする('x')).resolves.toBeUndefined()
  })
})
