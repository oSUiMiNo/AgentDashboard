import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from './Composer'
import { requestQueueFill, requestRewoundTextRestore, resetComposerRestoredMarks } from '@/lib/composerBridge'
import { dropDraft, putDraft } from '@/lib/drafts'
import * as hostfs from '@/lib/hostfs'
import { isInlineMark } from '@/lib/inlineImages'
import type { CardId, NodeId } from '@/lib/protocol'
import { forgetHarvests } from '@/lib/slashHarvest'
import { clearSessions, setCardError } from '@/stores/sessions'
import { resetUnreadSends } from '@/lib/unreadSends'
import { refuseOutgoing, resetOutbox } from '@/stores/outbox'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'

const CARD = '11111111-2222-3333-4444-555555555555' as CardId
const PATH = '/state/x.png'

let sendInput: ReturnType<typeof vi.fn>

beforeEach(() => {
  sendInput = vi.fn(() => true)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
  useWsStore.setState({ sendInput } as never)
  let made = 0
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: vi.fn(() => `blob:preview-${(made += 1)}`),
    revokeObjectURL: vi.fn(),
  })
  vi.spyOn(hostfs, 'uploadAttachment').mockResolvedValue({
    path: PATH,
    media_type: 'image/png',
    bytes: 8,
  })
})

afterEach(() => {
  cleanup()
  resetUnreadSends()
  resetOutbox()
  resetComposerRestoredMarks()
  dropDraft(CARD, null)
  forgetHarvests()
  clearSessions()
  clearAllTranscripts()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function 置く() {
  return render(<Composer cardId={CARD} status={{ kind: 'waiting_input' }} host="local" />)
}

const 欄 = () => screen.getByTestId('composer-input') as HTMLTextAreaElement
const 印を数える = () => [...欄().value].filter(isInlineMark).length
const 素の文 = () => [...欄().value].filter((char) => !isInlineMark(char)).join('')

function 打つ(value: string) {
  fireEvent.change(欄(), { target: { value } })
}

async function 付ける(count = 1) {
  const files = Array.from(
    { length: count },
    (_, at) => new File([new Uint8Array(8 + at)], `${at + 1}.png`, { type: 'image/png' }),
  )
  await act(async () => {
    fireEvent.change(screen.getByTestId('composer-file'), { target: { files } })
  })
}

function 入れる(nth: number, index: number) {
  欄().setSelectionRange(index, index)
  fireEvent.keyDown(screen.getAllByTestId('composer-attachment-open')[nth]!, {
    key: 'Enter',
    altKey: true,
  })
}

async function 送る() {
  await act(async () => {
    fireEvent.submit(screen.getByTestId('composer'))
  })
  await waitFor(() => expect(sendInput).toHaveBeenCalled())
}

describe('文の途中へ入れる', () => {
  it('札の Alt+Enter で、最後のカーソルの位置に入り、札の当て方が付く', async () => {
    置く()
    打つ('ここのを直して')
    await 付ける()
    入れる(0, 3)

    expect(印を数える()).toBe(1)
    expect([...欄().value].findIndex(isInlineMark)).toBe(3)
    expect(欄().selectionStart).toBe(4)
    expect(document.activeElement).toBe(欄())
    expect(
      screen.getByTestId('composer-attachment-open').getAttribute('aria-keyshortcuts'),
    ).toBe('Alt+Enter')
  })

  it('もう一度入れると、増えずに移る', async () => {
    置く()
    打つ('あいうえ')
    await 付ける()
    入れる(0, 1)
    入れる(0, 4)

    expect(印を数える()).toBe(1)
    expect([...欄().value].findIndex(isInlineMark)).toBe(3)
    expect(素の文()).toBe('あいうえ')
  })

  it('送る文から印が外れ、添付と同じ並びで位置が渡る（字の数はコードポイント）', async () => {
    置く()
    打つ('😀ここのを直して')
    await 付ける(2)
    入れる(1, 5)
    await 送る()

    expect(sendInput).toHaveBeenCalledWith(CARD, '😀ここのを直して', [PATH, PATH], [null, 4], expect.any(String))
  })

  it('1つも入れていなければ、位置の引数を渡さない', async () => {
    置く()
    打つ('直して')
    await 付ける()
    await 送る()

    expect(sendInput.mock.calls[0]).toEqual([CARD, '直して', [PATH], undefined, expect.any(String)])
  })

  it('文の中の印を消すと、画像は札に残って位置なしで送る', async () => {
    置く()
    打つ('直して')
    await 付ける()
    入れる(0, 1)
    打つ(素の文())

    expect(screen.getAllByTestId('composer-attachment')).toHaveLength(1)
    await 送る()
    expect(sendInput.mock.calls[0]).toEqual([CARD, '直して', [PATH], undefined, expect.any(String)])
  })

  it('札の × で外すと、文の中の印も消える', async () => {
    置く()
    打つ('これとこれ')
    await 付ける(2)
    入れる(0, 2)
    入れる(1, 6)
    expect(印を数える()).toBe(2)

    fireEvent.click(screen.getAllByTestId('composer-attachment-remove')[0]!)

    expect(印を数える()).toBe(1)
    expect(素の文()).toBe('これとこれ')
  })

  it('写して貼って印が2つになったら、新しい方だけ残す', async () => {
    置く()
    打つ('あい')
    await 付ける()
    入れる(0, 1)
    const mark = [...欄().value].find(isInlineMark)!

    打つ(`${欄().value}${mark}`)

    expect(欄().value).toBe(`あい${mark}`)
  })

  it('画像と結び付かない印は、貼っても入らない', async () => {
    置く()
    打つ('あ\ue900い')

    expect(欄().value).toBe('あい')
  })

  it('読み込んだ下書きの孤立した印は消え、付けた画像は別の印になる', async () => {
    putDraft(CARD, null, 'まえ\ue900あと')
    置く()
    expect(欄().value).toBe('まえあと')

    await 付ける()
    expect(欄().value).toBe('まえあと')
  })

  it('印があっても、行の頭の / は候補を出す', async () => {
    置く()
    await 付ける()
    打つ('/')
    入れる(0, 0)
    欄().setSelectionRange(2, 2)
    fireEvent.select(欄())

    expect(screen.queryByTestId('slash-menu')).not.toBeNull()
  })

  it('断られたら、印ごと文と画像が戻る', async () => {
    置く()
    打つ('ここのを直して')
    await 付ける()
    入れる(0, 3)
    const 送る前 = 欄().value
    await 送る()
    await waitFor(() => expect(欄().value).toBe(''))

    act(() => {
      setCardError(CARD, '画像の印が出ませんでした', 'send_input')
      refuseOutgoing([sendInput.mock.calls.at(-1)![4] as string])
    })

    await waitFor(() => expect(欄().value).toBe(送る前))
    expect(screen.getAllByTestId('composer-attachment')).toHaveLength(1)
    await 送る()
    expect(sendInput).toHaveBeenLastCalledWith(CARD, 'ここのを直して', [PATH], [3], expect.any(String))
  })

  it('読まれる前に取り消した発言は、画像も位置もそのまま入力欄へ戻る', async () => {
    置く()
    打つ('ここのを直して')
    await 付ける()
    入れる(0, 3)
    await 送る()
    expect(欄().value).toBe('')

    act(() => void requestQueueFill(CARD, ['ここの[Image #7] を直して']))
    expect(素の文()).toBe('ここのを直して')
    expect(印を数える()).toBe(1)
    expect(isInlineMark(欄().value[3]!)).toBe(true)
    expect(screen.getAllByTestId('composer-attachment')).toHaveLength(1)
  })

  it('戻せる画像が無い文は、番号の字も消さずにそのまま入れる', () => {
    置く()
    act(() => void requestQueueFill(CARD, ['[Image #3] の字を消して']))
    expect(欄().value).toBe('[Image #3] の字を消して')
    打つ('')
    act(() => void requestRewoundTextRestore(CARD, '『[Image #1]』の字を消して'))
    expect(欄().value).toBe('『[Image #1]』の字を消して')
  })

  it('文の中で付けた順と逆に隣り合わせても、見えている順で送る', async () => {
    vi.mocked(hostfs.uploadAttachment).mockImplementation(async (_host, _card, bytes) => ({
      path: `/state/${bytes.size}.png`,
      media_type: 'image/png',
      bytes: bytes.size,
    }))
    置く()
    打つ('前後')
    await 付ける(2)
    入れる(1, 1)
    入れる(0, 2)
    await 送る()

    expect(sendInput).toHaveBeenCalledWith(CARD, '前後', ['/state/9.png', '/state/8.png'], [1, 1], expect.any(String))
  })
})

describe('写して貼る', () => {
  function 板() {
    const data = new Map<string, string>()
    return {
      files: [],
      setData: (type: string, value: string) => void data.set(type, value),
      getData: (type: string) => data.get(type) ?? '',
    }
  }

  it('切り取って貼ると画像ごと移り、ふつうの字には印を出さない', async () => {
    置く()
    打つ('あいう')
    await 付ける()
    入れる(0, 1)
    const clipboardData = 板()

    欄().setSelectionRange(0, 2)
    fireEvent.cut(欄(), { clipboardData })
    expect(欄().value).toBe('いう')
    expect(clipboardData.getData('text/plain')).toBe('あ')

    欄().setSelectionRange(2, 2)
    fireEvent.paste(欄(), { clipboardData })
    expect(素の文()).toBe('いうあ')
    expect([...欄().value].findIndex(isInlineMark)).toBe(3)
  })

  it('別の入力欄へ貼ると、その欄の画像には化けない', async () => {
    const 元 = 置く()
    打つ('青')
    await 付ける()
    入れる(0, 1)
    const clipboardData = 板()
    欄().setSelectionRange(0, 欄().value.length)
    fireEvent.copy(欄(), { clipboardData })
    const 印 = [...欄().value].find(isInlineMark)!

    render(<Composer cardId={'99999999-2222-3333-4444-555555555555' as CardId} status={{ kind: 'waiting_input' }} host="local" />)
    const [, 先] = screen.getAllByTestId('composer-input') as HTMLTextAreaElement[]
    await act(async () => {
      fireEvent.change(screen.getAllByTestId('composer-file')[1]!, {
        target: { files: [new File([new Uint8Array(8)], 'red.png', { type: 'image/png' })] },
      })
    })
    fireEvent.paste(先!, { clipboardData })

    expect(先!.value).toBe('青')
    expect(clipboardData.getData('application/x-agentdashboard-inline')).toContain(印)
    元.unmount()
  })
})

describe('読まれる前の送信の画像', () => {
  const 読まれた = (text: string, id: string) =>
    act(() => {
      appendNodes(CARD, [{ id: id as NodeId, parent: null, node: { kind: 'user_message', text }, ts: 0, branch: 0 }])
    })

  async function 付けて送る(text: string) {
    打つ(text)
    await 付ける()
    入れる(0, text.length)
    await act(async () => {
      fireEvent.submit(screen.getByTestId('composer'))
    })
  }

  it('時間が経っていても、書きかけがあっても、待ち2件の取消で画像ごと戻る', async () => {
    vi.useFakeTimers()
    try {
      置く()
      await 付けて送る('一つ目')
      await 付けて送る('二つ目')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000)
      })
      打つ('書きかけ')

      act(() => void requestQueueFill(CARD, ['一つ目[Image #1]', '二つ目[Image #2]']))

      expect(素の文()).toBe('書きかけ\n一つ目\n二つ目')
      expect(印を数える()).toBe(2)
      expect(screen.getAllByTestId('composer-attachment')).toHaveLength(2)
      expect(URL.revokeObjectURL).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('画面を移って入力欄が作り直されても、待ちの取消で画像ごと戻る', async () => {
    const 前の画面 = 置く()
    await 付けて送る('一つ目')
    前の画面.unmount()
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()

    置く()
    act(() => void requestQueueFill(CARD, ['一つ目[Image #1]']))
    expect(素の文()).toBe('一つ目')
    expect(印を数える()).toBe(1)
    expect(screen.getAllByTestId('composer-attachment')).toHaveLength(1)
  })

  it('同じ文の「画像あり」と「画像なし」が待っていても、画像はあるほうへ戻る', async () => {
    置く()
    await 付けて送る('見て')
    act(() => void requestQueueFill(CARD, ['見て[Image #1]', '見て']))
    expect([...欄().value].map((char) => (isInlineMark(char) ? '□' : char)).join('')).toBe('見て□\n見て')
  })

  it('画像だけの指示を ↑ で戻した後に、同じ待ちの取消が届いても、番号の字を足さない', async () => {
    置く()
    await 付ける()
    await act(async () => {
      fireEvent.submit(screen.getByTestId('composer'))
    })
    act(() => 欄().focus())
    fireEvent.keyDown(欄(), { key: 'ArrowUp' })
    expect(screen.getAllByTestId('composer-attachment')).toHaveLength(1)
    act(() => void requestQueueFill(CARD, ['[Image #1]']))
    expect(欄().value).toBe('')
    expect(screen.getAllByTestId('composer-attachment')).toHaveLength(1)
  })

  it('画像だけの指示が続いても、読まれた順に1枚ずつ絵を捨て、残りは戻せる', async () => {
    vi.useFakeTimers()
    try {
      置く()
      for (let at = 0; at < 2; at += 1) {
        await 付ける()
        await act(async () => {
          fireEvent.submit(screen.getByTestId('composer'))
        })
      }
      読まれた('[Image #1]', 'u1')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(11 * 60_000)
      })

      expect(vi.mocked(URL.revokeObjectURL).mock.calls).toEqual([['blob:preview-1']])
      act(() => void requestQueueFill(CARD, ['[Image #2]']))
      expect(欄().value).toBe('')
      expect(screen.getAllByTestId('composer-attachment')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
