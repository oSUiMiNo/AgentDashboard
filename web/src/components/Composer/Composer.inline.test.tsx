import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from './Composer'
import { requestQueueFill, requestRewoundTextRestore } from '@/lib/composerBridge'
import { dropDraft, putDraft } from '@/lib/drafts'
import * as hostfs from '@/lib/hostfs'
import { isInlineMark } from '@/lib/inlineImages'
import type { CardId } from '@/lib/protocol'
import { forgetHarvests } from '@/lib/slashHarvest'
import { clearSessions, setCardError } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'

const CARD = '11111111-2222-3333-4444-555555555555' as CardId
const PATH = '/state/x.png'

let sendInput: ReturnType<typeof vi.fn>

beforeEach(() => {
  sendInput = vi.fn(() => true)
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
  dropDraft(CARD, null)
  forgetHarvests()
  clearSessions()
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
    (_, at) => new File([new Uint8Array(8)], `${at + 1}.png`, { type: 'image/png' }),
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

    expect(sendInput).toHaveBeenCalledWith(CARD, '😀ここのを直して', [PATH, PATH], [null, 4])
  })

  it('1つも入れていなければ、位置の引数を渡さない', async () => {
    置く()
    打つ('直して')
    await 付ける()
    await 送る()

    expect(sendInput.mock.calls[0]).toEqual([CARD, '直して', [PATH]])
  })

  it('文の中の印を消すと、画像は札に残って位置なしで送る', async () => {
    置く()
    打つ('直して')
    await 付ける()
    入れる(0, 1)
    打つ(素の文())

    expect(screen.getAllByTestId('composer-attachment')).toHaveLength(1)
    await 送る()
    expect(sendInput.mock.calls[0]).toEqual([CARD, '直して', [PATH]])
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

    act(() => setCardError(CARD, '画像の印が出ませんでした', 'send_input'))

    await waitFor(() => expect(欄().value).toBe(送る前))
    expect(screen.getAllByTestId('composer-attachment')).toHaveLength(1)
    await 送る()
    expect(sendInput).toHaveBeenLastCalledWith(CARD, 'ここのを直して', [PATH], [3])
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

  it('戻せる画像が無い文からは、画像の番号の字だけを外す', () => {
    置く()
    act(() => void requestQueueFill(CARD, ['[Image #3] これを見て']))
    expect(欄().value).toBe('これを見て')
    打つ('')
    act(() => void requestRewoundTextRestore(CARD, 'ここの[Image #4] を直して'))
    expect(欄().value).toBe('ここのを直して')
  })
})
