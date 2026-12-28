import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from './Composer'
import { SentEchoActions } from '@/components/TranscriptTree/QueuedActions'
import { dropDraft } from '@/lib/drafts'
import { requestQueueFill, resetComposerRestoredMarks } from '@/lib/composerBridge'
import * as hostfs from '@/lib/hostfs'
import type { CardId, NodeId, ScreenRelay, SessionMeta } from '@/lib/protocol'
import * as terminalBridge from '@/lib/terminalBridge'
import { resetUnreadSends } from '@/lib/unreadSends'
import { isSendFull, resetOutbox, SENT_LIMIT } from '@/stores/outbox'
import { SENT_ECHO_STALE_MS, sentEchoesOf } from '@/stores/sentEcho'
import * as sessions from '@/stores/sessions'
import { clearSessions, patchSessionRelay, upsertSession } from '@/stores/sessions'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { useSettingsStore } from '@/stores/settings'
import { useWsStore } from '@/stores/ws'

/** 送信の番号を往復させるので、入力欄は本物の接続（偽の WebSocket）を通して試す */
class FakeSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static latest: FakeSocket | null = null

  readyState = FakeSocket.CONNECTING
  binaryType = 'blob'
  sent: string[] = []
  onopen: (() => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null

  constructor() {
    FakeSocket.latest = this
  }

  send(data: string) {
    this.sent.push(data)
  }

  close() {
    this.readyState = FakeSocket.CLOSED
    this.onclose?.({ code: 1000, reason: '', wasClean: true } as CloseEvent)
  }
}

let cards = 0
let CARD: CardId
let socket: FakeSocket

beforeEach(async () => {
  cards += 1
  CARD = `5555555${cards % 10}-2222-3333-4444-${String(cards).padStart(12, '0')}` as CardId
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('fetch', async (url: string) => ({
    ok: true,
    json: async () => (String(url).includes('/api/settings') ? useSettingsStore.getState().settings : []),
  }))
  let made = 0
  vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => `blob:${(made += 1)}`), revokeObjectURL: vi.fn() })
  await useWsStore.getState().connect()
  socket = FakeSocket.latest!
  act(() => {
    socket.readyState = FakeSocket.OPEN
    socket.onopen?.()
  })
})

afterEach(() => {
  cleanup()
  useWsStore.getState().disconnect()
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

const 置く = () => render(<Composer cardId={CARD} status={{ kind: 'waiting_input' }} host="local" />)
const 欄 = (at = 0) => screen.getAllByTestId('composer-input')[at] as HTMLTextAreaElement
const 添付の数 = () => screen.queryAllByTestId('composer-attachment').length

function 送る(text: string, at = 0) {
  fireEvent.change(欄(at), { target: { value: text } })
  fireEvent.submit(screen.getAllByTestId('composer')[at]!)
}

async function 選ぶ() {
  await act(async () => {
    fireEvent.change(screen.getByTestId('composer-file'), {
      target: { files: [new File([new Uint8Array(8)], 'a.png', { type: 'image/png' })] },
    })
  })
}

const 便 = (t: string) => socket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>).filter((one) => one.t === t)

function 届く(message: object) {
  act(() => void socket.onmessage?.({ data: JSON.stringify(message) } as MessageEvent))
}

function 断る(at: number) {
  届く({
    t: 'error',
    card_id: CARD,
    kind: 'send_input',
    message: '起動がまだ終わっていません',
    ops: [便('send_input')[at]?.op],
  })
}

const 待つ = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

function 運びを止める() {
  let 済ます: () => void = () => {}
  let 断る運び: () => void = () => {}
  vi.spyOn(hostfs, 'uploadAttachment').mockReturnValue(
    new Promise((resolve, reject) => {
      済ます = () => resolve({ path: '/state/x.png', media_type: 'image/png', bytes: 8 })
      断る運び = () => reject(new hostfs.HostFsError(413, '大きすぎます'))
    }),
  )
  return { 済ます: () => act(async () => 済ます()), 断る: () => act(async () => 断る運び()) }
}

describe('送った1件は、番号で戻す・取り消す', () => {
  it('続けて送って1通目が断られたら、直後でも1通目だけが戻る', () => {
    置く()
    送る('first')
    送る('second')
    断る(0)
    expect(欄().value).toBe('first')
    expect(sentEchoesOf(CARD).map((echo) => echo.plain)).toEqual(['second'])
  })

  it('入力欄が2つあるとき、1件の断りで戻るのは1通だけ', async () => {
    置く()
    置く()
    vi.useFakeTimers()
    送る('first')
    送る('second')
    await 待つ(90_000)
    断る(0)
    const values = [欄(0).value, 欄(1).value].filter(Boolean)
    expect(values).toEqual(['first'])
    expect(sentEchoesOf(CARD).map((echo) => echo.plain)).toEqual(['second'])
  })

  it('つながりが切れて送れないときは、前に送った文を入力欄へ足さない', () => {
    置く()
    送る('first')
    socket.readyState = FakeSocket.CLOSED
    送る('second')
    expect(欄().value).toBe('second')
    expect(sentEchoesOf(CARD).map((echo) => echo.plain)).toEqual(['first'])
  })

  it('番号の無い断りや知らない番号の断りでは、何も戻さない', () => {
    置く()
    送る('届いた文')
    届く({ t: 'error', card_id: CARD, kind: 'send_input', message: '押せません' })
    届く({ t: 'error', card_id: CARD, kind: 'send_input', message: '押せません', ops: ['unknown'] })
    expect(欄().value).toBe('')
    expect(sentEchoesOf(CARD)).toHaveLength(1)
  })

  it('届いたと返事が来た1件は、後から同じ番号の断りが来ても戻さない', () => {
    置く()
    送る('届いた文')
    届く({ t: 'input_sent', card_id: CARD, op: 便('send_input')[0]!.op })
    断る(0)
    expect(欄().value).toBe('')
  })

  it('送った直後の ↑ で戻すときは、端末の ↑ より先に送信の取り消しを出す', () => {
    const 順: string[] = []
    vi.spyOn(terminalBridge, 'sendTerminalKey').mockImplementation((_card, key) => {
      順.push(...便('cancel_input').map((one) => `cancel:${String(one.op)}`), key)
      return true
    })
    置く()
    送る('取り消す')
    fireEvent.keyDown(欄(), { key: 'ArrowUp' })
    expect(順).toEqual([`cancel:${String(便('send_input')[0]!.op)}`, 'up'])
    expect(欄().value).toBe('取り消す')
    断る(0)
    expect(欄().value).toBe('取り消す')
  })

  it('↑ で戻した指示が、先に端末へ届いていたら、戻した文を引っ込めて知らせる', () => {
    const 知らせ = vi.spyOn(sessions, 'pushCardNotice')
    置く()
    送る('もう届いている')
    const { op } = 便('send_input')[0]!
    fireEvent.keyDown(欄(), { key: 'ArrowUp' })
    expect(欄().value).toBe('もう届いている')
    届く({ t: 'input_sent', card_id: CARD, op })
    expect(欄().value).toBe('')
    expect(知らせ).toHaveBeenCalledWith(CARD, '取り消す前に、Claude へ届いていました', 'send_input')
  })

  it('端末が受け取った後の ↑ は、取り消したように見せない（文は履歴として出る）', () => {
    const 端末へ = vi.spyOn(terminalBridge, 'sendTerminalKey').mockReturnValue(true)
    置く()
    送る('もう受け取られた')
    届く({ t: 'input_sent', card_id: CARD, op: 便('send_input')[0]!.op })
    fireEvent.keyDown(欄(), { key: 'ArrowUp' })
    expect(欄().value).toBe('もう受け取られた')
    expect(sentEchoesOf(CARD)).toHaveLength(1)
    expect(便('cancel_input')).toHaveLength(0)
    expect(端末へ).not.toHaveBeenCalled()
  })

  it('作業の後ろで待っている指示は、端末が受け取った後も ↑ で引っ込められる', () => {
    const 端末へ = vi.spyOn(terminalBridge, 'sendTerminalKey').mockReturnValue(true)
    render(<Composer cardId={CARD} status={{ kind: 'working' }} host="local" />)
    送る('後ろで待つ')
    届く({ t: 'input_sent', card_id: CARD, op: 便('send_input')[0]!.op })
    fireEvent.keyDown(欄(), { key: 'ArrowUp' })
    expect(欄().value).toBe('後ろで待つ')
    expect(sentEchoesOf(CARD)).toHaveLength(0)
    expect(端末へ).toHaveBeenCalledWith(CARD, 'up')
  })

  it('画像を運んでいる間に「入力欄へ戻す」を押したら、運び終えても送らない', async () => {
    const 運び = 運びを止める()
    置く()
    await 選ぶ()
    vi.useFakeTimers()
    await act(async () => 送る('画像の文'))
    render(<SentEchoActions cardId={CARD} rowId={sentEchoesOf(CARD)[0]!.id} />)
    await 待つ(SENT_ECHO_STALE_MS)
    act(() => void fireEvent.click(screen.getByTestId('sent-echo-restore')))
    expect(欄().value).toBe('画像の文')
    expect(添付の数()).toBe(1)
    expect((screen.getByTestId('composer-send') as HTMLButtonElement).disabled).toBe(false)

    await 運び.済ます()
    expect(便('send_input')).toHaveLength(0)
    expect(欄().value).toBe('画像の文')
    expect(添付の数()).toBe(1)
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
  })

  it('「まだ届いていないようです」は、画像を運び終えて渡した時から数え直す', async () => {
    const 運び = 運びを止める()
    置く()
    await 選ぶ()
    vi.useFakeTimers()
    await act(async () => 送る('画像の文'))
    render(<SentEchoActions cardId={CARD} rowId={sentEchoesOf(CARD)[0]!.id} />)
    await 待つ(60_000)
    await 運び.済ます()
    await 待つ(SENT_ECHO_STALE_MS - 1)
    expect(screen.queryByTestId('sent-echo-restore')).toBeNull()
    await 待つ(1)
    expect(screen.queryByTestId('sent-echo-restore')).not.toBeNull()
  })

  it('吹き出しを出さない組み込みの命令も、起動待ちで断られたら戻る', async () => {
    置く()
    vi.useFakeTimers()
    送る('/btw 要点は何ですか')
    await 待つ(90_000)
    断る(0)
    expect(欄().value).toBe('/btw 要点は何ですか')
  })

  it('画像を運んでいる間に画面を移って失敗したら、次に出た入力欄へ画像ごと戻る', async () => {
    const 運び = 運びを止める()
    const 前 = 置く()
    await 選ぶ()
    await act(async () => 送る('画像の文'))
    前.unmount()
    await 運び.断る()
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()

    render(
      <StrictMode>
        <Composer cardId={CARD} status={{ kind: 'waiting_input' }} host="local" />
      </StrictMode>,
    )
    await waitFor(() => expect(添付の数()).toBe(1))
    expect(欄().value).toBe('画像の文')
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
  })

  it('待ちの画像を取り直している間に画面を移ったら、次に出た入力欄へ画像ごと戻る', async () => {
    let 取れた: () => void = () => {}
    vi.spyOn(hostfs, 'readBlob').mockReturnValue(
      new Promise((resolve) => {
        取れた = () =>
          resolve({ url: 'blob:fetched', bytes: 8, mediaType: 'image/png', blob: new Blob([new Uint8Array(8)], { type: 'image/png' }) })
      }),
    )
    const 前 = 置く()
    act(() => void requestQueueFill(CARD, ['[Image #4] 待ちの文'], [[{ path: '/s/a.png', number: 4 }]]))
    前.unmount()
    await act(async () => 取れた())

    置く()
    await waitFor(() => expect(添付の数()).toBe(1))
    expect(欄().value).toBe('待ちの文')
  })

  it('窓が開いても、返事を待っている指示は断られたら戻り、返事が来たら片付く', () => {
    act(() => upsertSession({ card_id: CARD, status: { kind: 'waiting_input' }, position: 0, created_at: 0 } as unknown as SessionMeta))
    置く()
    送る('/model')
    送る('/my-skill 一つ目')
    act(() => patchSessionRelay(CARD, { requested_at: 100, lines: ['Select model'] } as unknown as ScreenRelay))
    expect(sentEchoesOf(CARD)).toHaveLength(1)
    断る(1)
    expect(欄().value).toBe('/my-skill 一つ目')

    送る('/my-skill 二つ目')
    act(() => patchSessionRelay(CARD, { requested_at: 200, lines: ['Select model'] } as unknown as ScreenRelay))
    届く({ t: 'input_sent', card_id: CARD, op: 便('send_input')[2]!.op })
    expect(sentEchoesOf(CARD)).toHaveLength(0)
    fireEvent.keyDown(欄(), { key: 'Escape' })
    expect(欄().value).toBe('')
  })

  it('↑ で戻した文を送り直した後の取消は、その文を入力欄へ戻す', () => {
    vi.spyOn(terminalBridge, 'sendTerminalKey').mockReturnValue(true)
    置く()
    送る('送り直す文')
    fireEvent.keyDown(欄(), { key: 'ArrowUp' })
    expect(欄().value).toBe('送り直す文')
    fireEvent.submit(screen.getByTestId('composer'))
    expect(欄().value).toBe('')
    act(() => void requestQueueFill(CARD, ['送り直す文']))
    expect(欄().value).toBe('送り直す文')
  })

  it('返事待ちが上限まであるときは送らずに断り、古い指示も断られたら戻る', () => {
    置く()
    for (let at = 0; at < SENT_LIMIT; at += 1) 送る(`指示${at}`)
    送る('入り切らない指示')
    expect(便('send_input')).toHaveLength(SENT_LIMIT)
    expect(欄().value).toBe('入り切らない指示')
    expect(screen.getByTestId('composer-trouble').textContent).toContain('まだ端末に届いていない指示が20件あります')

    fireEvent.change(欄(), { target: { value: '' } })
    断る(0)
    expect(欄().value).toBe('指示0')

    fireEvent.submit(screen.getByTestId('composer'))
    expect(isSendFull(CARD)).toBe(true)
    act(() => socket.close())
    expect(isSendFull(CARD)).toBe(false)
  })

  it('長すぎて待ちの行で切られた指示は、吹き出しが1つになり、取消で全文が戻る', () => {
    置く()
    const 全文 = `長い指示${'a'.repeat(70_000)}`
    const 切れた = `${全文.slice(0, 60_000)}…（10004バイトを省略）`
    送る(全文)
    act(() => appendNodes(CARD, [{ id: 'q1' as NodeId, parent: null, node: { kind: 'queued_message', text: 切れた, taken: false }, ts: 1, branch: 0 }]))
    expect(sentEchoesOf(CARD)).toHaveLength(0)
    act(() => void requestQueueFill(CARD, [切れた]))
    expect(欄().value).toBe(全文)
  })

  it('吹き出しの無い命令は、同じ文の発言が届いても、後の断りで戻せる', () => {
    置く()
    送る('/compact')
    act(() => appendNodes(CARD, [{ id: 'u1' as NodeId, parent: null, node: { kind: 'user_message', text: '/compact' }, ts: 1, branch: 0 }]))
    断る(0)
    expect(欄().value).toBe('/compact')
  })

  it('本物の発言が届いた1件は、返事をしないサーバーの断りでは戻さない', () => {
    置く()
    送る('届いた文')
    act(() => appendNodes(CARD, [{ id: 'u1' as NodeId, parent: null, node: { kind: 'user_message', text: '届いた文' }, ts: 1, branch: 0 }]))
    断る(0)
    expect(欄().value).toBe('')
  })
})
