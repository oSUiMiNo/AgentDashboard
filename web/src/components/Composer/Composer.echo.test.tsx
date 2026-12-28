import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from './Composer'
import { SentEchoActions } from '@/components/TranscriptTree/QueuedActions'
import { dropDraft } from '@/lib/drafts'
import { requestQueueFill, resetComposerRestoredMarks } from '@/lib/composerBridge'
import * as hostfs from '@/lib/hostfs'
import type { CardId, NodeId, TreeNode } from '@/lib/protocol'
import * as terminalBridge from '@/lib/terminalBridge'
import { resetUnreadSends } from '@/lib/unreadSends'
import { refuseOutgoing, resetOutbox } from '@/stores/outbox'
import { SENT_ECHO_STALE_MS, sentEchoesOf } from '@/stores/sentEcho'
import { clearSessions, setCardError } from '@/stores/sessions'
import { appendNodes, clearAllTranscripts, getRows, queuedTailIdOf, resetTranscript, type FlatRow } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'

const CARD = '99999999-2222-3333-4444-555555555555' as CardId
const 動いている = { kind: 'waiting_input' } as const

let sendInput: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
  sendInput = vi.fn(() => true)
  useWsStore.setState({ sendInput } as never)
  let made = 0
  vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => `blob:${(made += 1)}`), revokeObjectURL: vi.fn() })
})

afterEach(() => {
  cleanup()
  dropDraft(CARD, null)
  resetComposerRestoredMarks()
  resetUnreadSends()
  resetOutbox()
  clearSessions()
  clearAllTranscripts()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function 置く() {
  return render(<Composer cardId={CARD} status={動いている} host="local" />)
}

const 欄 = () => screen.getByTestId('composer-input') as HTMLTextAreaElement

function 送る(text: string) {
  fireEvent.change(欄(), { target: { value: text } })
  fireEvent.submit(screen.getByTestId('composer'))
}

async function 選ぶ() {
  await act(async () => {
    fireEvent.change(screen.getByTestId('composer-file'), {
      target: { files: [new File([new Uint8Array(8)], 'a.png', { type: 'image/png' })] },
    })
  })
}

/** 送った1件への断りが届いたことにする */
function 断る(message: string, at = -1) {
  setCardError(CARD, message, 'send_input')
  refuseOutgoing([sendInput.mock.calls.at(at)![4] as string])
}

function 記録(id: string, ts: number, node: TreeNode['node']) {
  act(() => appendNodes(CARD, [{ id: id as NodeId, parent: null, node, ts, branch: 0 }]))
}

const 発言 = (id: string, ts: number, text: string) => 記録(id, ts, { kind: 'user_message', text })
const 待ち = (id: string, ts: number, text: string, taken = false) => 記録(id, ts, { kind: 'queued_message', text, taken })

/** 吹き出しになる行を `[控えか, 種類, 文]` で。 */
function 行() {
  return getRows(CARD).flatMap((row: FlatRow) =>
    row.kind === 'node' && (row.node.kind === 'user_message' || row.node.kind === 'queued_message')
      ? [[row.id.startsWith('#sent-echo:'), row.node.kind, row.node.text] as const]
      : [],
  )
}

describe('押した瞬間の吹き出し', () => {
  it('末尾に未読の行が出て、本物の発言が届くと同じ反映で1つになる', () => {
    発言('u0', 100, '前の文')
    置く()
    送る('送った文')
    expect(行()).toEqual([[false, 'user_message', '前の文'], [true, 'queued_message', '送った文']])
    expect(queuedTailIdOf(getRows(CARD))).toBeNull()

    発言('u1', 200, '送った文')
    expect(行()).toEqual([[false, 'user_message', '前の文'], [false, 'user_message', '送った文']])
  })

  it('本物の待ちが届いても1つになり、行の鍵は控えのものを引き継ぐ', () => {
    置く()
    送る('待つ文')
    const 控えの鍵 = getRows(CARD).at(-1)!.id
    待ち('q1', 200, '待つ文')
    expect(行()).toEqual([[false, 'queued_message', '待つ文']])
    expect(getRows(CARD).at(-1)).toMatchObject({ id: 'q1', key: 控えの鍵 })
  })

  it('同じ文を2回送ると2つ出て、1つ届くと1つ減る', () => {
    置く()
    送る('くり返し')
    送る('くり返し')
    expect(行()).toHaveLength(2)
    発言('u1', 200, 'くり返し')
    expect(行().map(([控え]) => 控え)).toEqual([false, true])
  })

  it('先に待っていた同じ文が読まれても、後から送った控えは残る', () => {
    待ち('q1', 100, '同じ')
    置く()
    送る('同じ')
    act(() =>
      appendNodes(CARD, [
        { id: 'q1' as NodeId, parent: null, node: { kind: 'queued_message', text: '同じ', taken: true }, ts: 100, branch: 0 },
        { id: 'u1' as NodeId, parent: null, node: { kind: 'user_message', text: '同じ' }, ts: 300, branch: 0 },
      ]),
    )
    expect(sentEchoesOf(CARD)).toHaveLength(1)
  })

  it('画像つきの控えは、画像の無い同じ文の発言には引き取られず、画像も手放さない', async () => {
    vi.spyOn(hostfs, 'uploadAttachment').mockResolvedValue({ path: '/state/x.png', media_type: 'image/png', bytes: 8 })
    置く()
    await 選ぶ()
    await act(async () => 送る('見て'))
    発言('u1', 200, '見て')
    expect(sentEchoesOf(CARD)).toHaveLength(1)
    act(() => void requestQueueFill(CARD, ['[Image #1] 見て']))
    expect(screen.getAllByTestId('composer-attachment')).toHaveLength(1)
    発言('u2', 300, '[Image #1] 見て')
    expect(sentEchoesOf(CARD)).toHaveLength(0)
  })

  it('先に待っていた同じ文が取り消されたときは、送り直した文の発言で控えが消える', () => {
    待ち('q1', 100, '同じ')
    置く()
    送る('同じ')
    記録('q1', 100, { kind: 'queued_message', text: '同じ', taken: true, ended: 'withdrawn' })
    発言('u1', 300, '同じ')
    expect(sentEchoesOf(CARD)).toHaveLength(0)
  })

  it('つなぎ直して前の同じ文を読み直しても消えない', () => {
    発言('u0', 100, 'もう一度')
    発言('u9', 500, '別の文')
    置く()
    送る('もう一度')
    act(() => resetTranscript(CARD))
    発言('u0', 100, 'もう一度')
    発言('u9', 500, '別の文')
    expect(sentEchoesOf(CARD)).toHaveLength(1)
    expect(行().at(-1)).toEqual([true, 'queued_message', 'もう一度'])
  })

  it('送信の断りで消える', () => {
    置く()
    送る('断られる')
    act(() => 断る('断り'))
    expect(sentEchoesOf(CARD)).toHaveLength(0)
    expect(欄().value).toBe('断られる')
  })

  it('起動を待った末に断られた文は、時間がたっていても、打ち始めた文の後ろへ戻る', async () => {
    vi.useFakeTimers()
    置く()
    送る('起動中に送った文')
    await act(async () => void vi.advanceTimersByTime(90_000))
    fireEvent.change(欄(), { target: { value: '次の文' } })
    act(() => 断る('起動がまだ終わっていません'))
    expect(sentEchoesOf(CARD)).toHaveLength(0)
    expect(欄().value).toBe('次の文\n起動中に送った文')
  })

  it('続けて送ったうち先の文が断られたら、先の文だけを戻し、後の吹き出しは残す', async () => {
    vi.useFakeTimers()
    置く()
    送る('先の文')
    await act(async () => void vi.advanceTimersByTime(80_000))
    送る('後の文')
    await act(async () => void vi.advanceTimersByTime(10_000))
    act(() => 断る('起動がまだ終わっていません', 0))
    expect(sentEchoesOf(CARD).map((echo) => echo.plain)).toEqual(['後の文'])
    expect(欄().value).toBe('先の文')
    act(() => 断る('起動がまだ終わっていません', 1))
    expect(sentEchoesOf(CARD)).toHaveLength(0)
    expect(欄().value).toBe('先の文\n後の文')
  })

  it('入力欄が2つある画面でも、断られた文は1回だけ戻る', async () => {
    vi.useFakeTimers()
    置く()
    const もう1つ = render(<Composer cardId={CARD} status={{ kind: 'idle' } as never} host="local" />)
    fireEvent.change(もう1つ.getAllByTestId('composer-input')[0]!, { target: { value: '一度だけ' } })
    fireEvent.submit(もう1つ.getAllByTestId('composer')[0]!)
    await act(async () => void vi.advanceTimersByTime(90_000))
    act(() => 断る('起動がまだ終わっていません'))
    const values = screen.getAllByTestId<HTMLTextAreaElement>('composer-input').map((one) => one.value)
    expect(values.filter((value) => value === '一度だけ')).toHaveLength(1)
    expect(sentEchoesOf(CARD)).toHaveLength(0)
  })

  it('別の操作の断り（モデルの切り替えなど）では、送った文を戻さない', () => {
    置く()
    送る('届いている文')
    act(() => setCardError(CARD, 'モデルを切り替えられません', 'model'))
    expect(sentEchoesOf(CARD)).toHaveLength(1)
    expect(欄().value).toBe('')
  })

  it('送った直後の ↑ と、セッションの終了で消える', () => {
    vi.spyOn(terminalBridge, 'sendTerminalKey').mockReturnValue(true)
    const 画面 = 置く()
    送る('取り消す')
    fireEvent.keyDown(欄(), { key: 'ArrowUp' })
    expect(sentEchoesOf(CARD)).toHaveLength(0)

    送る('終わる')
    画面.rerender(<Composer cardId={CARD} status={{ kind: 'ended' } as never} host="local" />)
    expect(sentEchoesOf(CARD)).toHaveLength(0)
  })

  it('100秒たっても届かなければ消さずに「入力欄へ戻す」を出し、押すと文と画像が戻る', async () => {
    vi.spyOn(hostfs, 'uploadAttachment').mockResolvedValue({ path: '/state/x.png', media_type: 'image/png', bytes: 8 })
    置く()
    await 選ぶ()
    vi.useFakeTimers()
    await act(async () => 送る('届かない文'))
    const id = sentEchoesOf(CARD)[0]!.id
    render(<SentEchoActions cardId={CARD} rowId={id} />)
    expect(screen.queryByTestId('sent-echo-restore')).toBeNull()

    act(() => vi.advanceTimersByTime(SENT_ECHO_STALE_MS))
    expect(screen.getByTestId('sent-echo-actions').textContent).toContain('まだ届いていないようです')
    act(() => fireEvent.click(screen.getByTestId('sent-echo-restore')))
    expect(sentEchoesOf(CARD)).toHaveLength(0)
    expect(欄().value).toBe('届かない文')
    expect(screen.getAllByTestId('composer-attachment')).toHaveLength(1)
  })

  it('組み込みの `/…` と `!` の行には出さず、スキルの `/…` には出す', () => {
    置く()
    送る('/clear')
    送る('/compact 要点だけ')
    送る('!ls')
    expect(sentEchoesOf(CARD)).toHaveLength(0)
    送る('/my-skill 引数')
    expect(sentEchoesOf(CARD)).toHaveLength(1)
  })

  it('字で書いた画像の番号は、付けた画像の番号と重ねない（字のまま残る）', async () => {
    vi.spyOn(hostfs, 'uploadAttachment').mockReturnValue(new Promise(() => {}))
    置く()
    await 選ぶ()
    送る('「[Image #1]」という書き方')
    expect(sentEchoesOf(CARD)).toMatchObject([
      { text: '[Image #2] 「[Image #1]」という書き方', images: [{ number: 2 }] },
    ])
  })

  it('画像は運ぶ前に入力欄を空にして出し、運べなければ打ち始めた文の後ろへ戻す', async () => {
    let 断る: (err: Error) => void = () => {}
    vi.spyOn(hostfs, 'uploadAttachment').mockReturnValue(new Promise((_, reject) => (断る = reject)))
    置く()
    await 選ぶ()
    送る('画像の文')
    expect(欄().value).toBe('')
    expect(screen.queryByTestId('composer-attachment')).toBeNull()
    expect(sentEchoesOf(CARD)).toMatchObject([{ text: '[Image #1] 画像の文', images: [{ number: 1 }] }])
    expect(sendInput).not.toHaveBeenCalled()

    fireEvent.change(欄(), { target: { value: '次の文' } })
    await act(async () => 断る(new hostfs.HostFsError(413, '大きすぎます')))
    expect(sentEchoesOf(CARD)).toHaveLength(0)
    expect(欄().value).toBe('次の文\n画像の文')
    expect(screen.getAllByTestId('composer-attachment')).toHaveLength(1)
    expect(screen.getByTestId('composer-trouble').textContent).toContain('大きすぎます')
    expect(sendInput).not.toHaveBeenCalled()
  })
})

describe('取り消して戻す待ちの絵', () => {
  const 絵 = () => ({ url: 'blob:fetched', bytes: 8, mediaType: 'image/png', blob: new Blob([new Uint8Array(8)], { type: 'image/png' }) })

  it('手元の控えが無ければ取り直して添付にし、先頭の印は落として中の印は添付の印にする', async () => {
    vi.spyOn(hostfs, 'readBlob').mockResolvedValue(絵())
    置く()
    act(() => void requestQueueFill(CARD, ['[Image #4] 前[Image #5] 後'], [[{ path: '/s/a.png', number: 4 }, { path: '/s/b.png', number: 5 }]]))
    await waitFor(() => expect(screen.getAllByTestId('composer-attachment')).toHaveLength(2))
    expect(欄().value).toMatch(/^前[\ue900-\ue9ff] 後$/u)
  })

  it('取り直せなかった画像は、文だけ戻して断る', async () => {
    vi.spyOn(hostfs, 'readBlob').mockRejectedValue(new hostfs.HostFsError(404, 'ない'))
    置く()
    act(() => void requestQueueFill(CARD, ['[Image #4] 文だけ'], [[{ path: '/s/a.png', number: 4 }]]))
    await waitFor(() => expect(screen.getByTestId('composer-trouble').textContent).toContain('画像を1枚戻せませんでした'))
    expect(欄().value).toBe('文だけ')
    expect(screen.queryByTestId('composer-attachment')).toBeNull()
  })
})
