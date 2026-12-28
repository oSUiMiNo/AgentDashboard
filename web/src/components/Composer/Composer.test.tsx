/**
 * 添付を付けて送るところ（画像添付 テスト計画フェーズ5）。
 *
 * ふるいそのものは `lib/attachments.test.ts` が見ている。ここで見るのは**継ぎ目**——
 * 3経路が同じ列を作ること、外せること、**送信を押すまで外へ出ないこと**、
 * **運びに失敗したら送らずに残すこと**である。
 *
 * # `compact` を渡す試験が無いのは意図である
 *
 * `Composer` は `compact` を受け取らない（`InputDock` が消費する）。**分岐が無いことが
 * 「両方の画面に出る」ことの根拠**なので、ここで分岐を試すと、あとから分岐を足しても
 * 気づけない試験を書くことになる（設計§9-2）。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { Composer } from './Composer'
import { dropDraft } from '@/lib/drafts'
import {
  requestEscRestore,
  requestQueueFill,
  requestRewoundTextRestore,
  resetComposerRestoredMarks,
} from '@/lib/composerBridge'
import { resetUnreadSends } from '@/lib/unreadSends'
import { refuseOutgoing, resetOutbox, sentOutgoing } from '@/stores/outbox'
import { anyComposerBusy } from '@/lib/composerBusy'
import type { CardId } from '@/lib/protocol'
import * as hostfs from '@/lib/hostfs'
import * as terminalBridge from '@/lib/terminalBridge'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import type { NodeId, PendingPrompt, ScreenRelay, SessionMeta, TreeNode } from '@/lib/protocol'
import * as sessions from '@/stores/sessions'
import * as slashCandidates from '@/lib/slashCandidates'
import * as slashHarvest from '@/lib/slashHarvest'
import { forgetHarvests } from '@/lib/slashHarvest'
import { clearSessions, setCardError } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'
import { moveMouse } from '@/test/mouse'

const CARD = '11111111-2222-3333-4444-555555555555' as CardId
const HOST = 'local'
const 動いている = { kind: 'waiting_input' } as const

function 画像(name = 'a.png', type = 'image/png'): File {
  return new File([new Uint8Array(8)], name, { type })
}

let sendInput: ReturnType<typeof vi.fn>

beforeEach(() => {
  // 記録のストアは rAF でまとめてから反映するので、テストでは即座に流す
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
  sendInput = vi.fn(() => true)
  useWsStore.setState({ sendInput } as never)
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: vi.fn(() => 'blob:preview'),
    revokeObjectURL: vi.fn(),
  })
})

afterEach(() => {
  forgetHarvests()
  resetComposerRestoredMarks()
  resetUnreadSends()
  resetOutbox()
  clearSessions()
  clearAllTranscripts()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/** 送った1件への断りが届いたことにする。番号の無い送信の断りは何も戻さない */
function 送信が断られる(message: string, at = -1) {
  setCardError(CARD, message, 'send_input')
  refuseOutgoing([sendInput.mock.calls.at(at)![4] as string])
}

/** 記録に「読まれた」印が付いたことにする（取り消し 設計§4）。 */
function 読まれたことにする(text: string, id = 'u1') {
  const node: TreeNode = {
    id: id as NodeId,
    parent: null,
    node: { kind: 'user_message', text },
    ts: 0,
    branch: 0,
  }
  act(() => {
    appendNodes(CARD, [node])
  })
}

/** 置き終わったことにする（運びは別のところで見ている）。 */
function 置けたことにする() {
  vi.spyOn(hostfs, 'uploadAttachment').mockResolvedValue({
    path: '/state/x.png',
    media_type: 'image/png',
    bytes: 8,
  })
}

function 置く() {
  render(<Composer cardId={CARD} status={動いている} host={HOST} />)
}

/**
 * 3経路の入口。**どれも待つ**——付けた時点で中身の写しを取るので、
 * `fireEvent` を撃っただけでは列に並ばない（`lib/attachments.ts` の `Attachment`）。
 */

/** 「＋」から選んだのと同じ形。 */
async function 選ぶ(files: File[]) {
  const input = screen.getByTestId('composer-file')
  await act(async () => {
    fireEvent.change(input, { target: { files } })
  })
}

/** 入力欄へ貼り付けたのと同じ形。 */
async function 貼る(files: File[]) {
  await act(async () => {
    fireEvent.paste(screen.getByTestId('composer-input'), {
      clipboardData: { files },
    })
  })
}

/** 入力欄へ落としたのと同じ形。 */
async function 落とす(files: File[]) {
  await act(async () => {
    fireEvent.drop(screen.getByTestId('composer'), {
      dataTransfer: { files },
    })
  })
}

describe('付ける', () => {
  it('「＋」から選ぶと添付の列に出る', async () => {
    置く()
    await 選ぶ([画像()])
    expect(screen.getByTestId('composer-attachments')).toBeTruthy()
    expect(screen.getAllByTestId('composer-attachment-remove')).toHaveLength(1)
  })

  it('貼り付けからも同じ列に出る', async () => {
    置く()
    await 貼る([画像('pasted.png')])
    expect(screen.getAllByTestId('composer-attachment-remove')).toHaveLength(1)
  })

  it('落としても同じ列に出る', async () => {
    置く()
    await 落とす([画像('dropped.png')])
    expect(screen.getAllByTestId('composer-attachment-remove')).toHaveLength(1)
  })

  it('断られたものは理由が出て、列には並ばない', async () => {
    置く()
    await 選ぶ([画像('e.svg', 'image/svg+xml')])
    expect(screen.getByTestId('composer-trouble').textContent).toContain('e.svg')
    expect(screen.queryByTestId('composer-attachments')).toBeNull()
  })

  it('同じ名前のファイルを2つ断っても、鍵がぶつからない', async () => {
    // **文字列そのものを React の鍵にしない。** 同じ名前なら断り文も同じ文字列になる。
    //
    // **数を数えても捕まらない。** 鍵がぶつかっても React は両方を描くので、
    // `toHaveLength(2)` はどちらでも通る（実際に一度そう書いた）。**React が出す
    // 警告**が、鍵がぶつかったことを外から見る唯一の口である
    const 警告 = vi.spyOn(console, 'error').mockImplementation(() => {})
    置く()
    await 選ぶ([画像('same.svg', 'image/svg+xml'), 画像('same.svg', 'image/svg+xml')])

    expect(
      screen.getByTestId('composer-trouble').querySelectorAll('li'),
    ).toHaveLength(2)
    const 文言 = 警告.mock.calls.flat().join(' ')
    expect(文言).not.toMatch(/same key|同じキー/i)
  })

  it('畳まれるとき、置いたままの添付の絵を捨てる', async () => {
    // 付けたまま別の画面へ移ると、**送っていないぶんの `blob:` が残る**。控えの
    // 後始末は送ったぶんしか見ていないので、こちらは別に要る（コードレビュー対応9）
    const view = render(
      <Composer cardId={CARD} status={動いている} host={HOST} />,
    )
    await 選ぶ([画像()])
    view.unmount()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview')
  })

  it('名前が札に出る（乗せなくても読める）', async () => {
    // **絵だけを並べない。** 何を付けたのかを名前で確かめられること
    // （メッセンジャーの見せ方に揃えた・利用者の指定 2026-09-03）
    置く()
    await 選ぶ([画像('スクショ.png')])
    expect(screen.getByTestId('composer-attachment-name').textContent).toBe(
      'スクショ.png',
    )
  })

  it('サムネを押すと大きく見られる', async () => {
    // 細かい字のスクショは、札の大きさでは読めない。**送る前に確かめる道**
    置く()
    await 選ぶ([画像('スクショ.png')])
    expect(screen.queryByTestId('composer-preview')).toBeNull()

    fireEvent.click(screen.getByTestId('composer-attachment-open'))
    const 窓 = screen.getByTestId('composer-preview')
    expect(窓.querySelector('img')?.getAttribute('alt')).toBe('スクショ.png')

    fireEvent.click(screen.getByTestId('composer-preview-close'))
    expect(screen.queryByTestId('composer-preview')).toBeNull()
  })

  it('幕を押しても閉じる', async () => {
    // 見るだけの窓なので、取り違えて閉じても害が無い（`ReviveBudgetDialog` は
    // 「全部戻す」を抱えているので閉じない側だった）
    置く()
    await 選ぶ([画像()])
    fireEvent.click(screen.getByTestId('composer-attachment-open'))
    fireEvent.click(screen.getByTestId('composer-preview-backdrop'))
    expect(screen.queryByTestId('composer-preview')).toBeNull()
  })

  it('大きく見ている1枚を外したら、窓も閉じる', async () => {
    // **消えた絵を見せ続けない。** `blob:` は外した時点で捨てているので、
    // 開いたままにすると壊れた絵が残る
    置く()
    await 選ぶ([画像()])
    fireEvent.click(screen.getByTestId('composer-attachment-open'))
    fireEvent.click(screen.getByTestId('composer-attachment-remove'))
    expect(screen.queryByTestId('composer-preview')).toBeNull()
  })

  it('1つずつ外せる', async () => {
    置く()
    await 選ぶ([画像('a.png'), 画像('b.png')])
    fireEvent.click(screen.getAllByTestId('composer-attachment-remove')[0])
    expect(screen.getAllByTestId('composer-attachment-remove')).toHaveLength(1)
    // 外したものの小窓は捨てる
    expect(URL.revokeObjectURL).toHaveBeenCalled()
  })

  it('終わったセッションでは添付の口を出さない', async () => {
    // **出し分けの理由はこれだけ。** かつては「宛先の PC が分からないときも出さない」と
    // していたが、`hostOf()` は `agentId ?? LOCAL_HOST` を返すので**その状態は起こらない**
    // ——本番で通らない枝を試すテストになっていた（コードレビュー対応3）。
    //
    // 古い PC のカードでも口は出る。置く側が 409 で断る（ファイル閲覧と同じ形）
    render(
      <Composer
        cardId={CARD}
        status={{ kind: 'ended', ok: true }}
        host={HOST}
      />,
    )
    expect(screen.queryByTestId('composer-attach')).toBeNull()
    expect(screen.queryByTestId('composer-file')).toBeNull()
  })
})

/**
 * 台帳（`lib/composerBusy.ts`）への配線。
 *
 * 台帳そのものの性質は `lib/composerBusy.test.ts` が見ている。ここで見るのは**継ぎ目**
 * ——添付の増減と畳みが、台帳の行の出入りに繋がっていることである。
 *
 * **ここが無いと、配線を丸ごと消す壊し方が単体で1本も落ちない**（E2E だけが落ちる＝
 * 原因からいちばん遠い場所で落ちる）。
 *
 * # 依存を真偽値にしたことは、ここでは確かめていない
 *
 * `attachments`（配列）を依存に置いても答えは同じになるので、下の3本はどちらでも通る。
 * 真偽値にしたのは**登録し直しの隙間を縮めるため**であって、答えの性質ではない
 * （`lib/terminalBridge.test.ts` の「同値なら通知しない」と同じ扱い）。
 *
 * 後始末は `@testing-library/react` の自動 cleanup（`globals: true`）が畳んでくれる
 * ので、この describe では明示的な取り下げを置いていない。
 */
describe('抱えていることを台帳へ知らせる', () => {
  it('添付を1枚付けると、抱えていることになる', async () => {
    expect(anyComposerBusy()).toBe(false)
    置く()

    await 選ぶ([画像()])

    expect(anyComposerBusy()).toBe(true)
  })

  it('全部外すと、抱えていないことに戻る', async () => {
    置く()
    await 選ぶ([画像()])

    fireEvent.click(screen.getByTestId('composer-attachment-remove'))

    expect(anyComposerBusy()).toBe(false)
  })

  it('抱えたまま畳まれると、抱えていないことに戻る', async () => {
    // 付けたまま別の画面へ移ったとき。**行を残すと、そのタブは以後ずっと読み直さない**
    const view = render(
      <Composer cardId={CARD} status={動いている} host={HOST} />,
    )
    await 選ぶ([画像()])
    expect(anyComposerBusy()).toBe(true)

    view.unmount()

    expect(anyComposerBusy()).toBe(false)
  })
})

describe('送る', () => {
  it('送信を押すまでブラウザの外へ出ない', async () => {
    // **先に運ばない。** 運んでおくと、外したときに置いたものが残る（設計§2）
    const upload = vi.spyOn(hostfs, 'uploadAttachment')
    置く()
    await 選ぶ([画像()])
    fireEvent.click(screen.getAllByTestId('composer-attachment-remove')[0])
    expect(upload).not.toHaveBeenCalled()
  })

  it('押してから運び、置き終わったパスを本文と一緒に送る', async () => {
    const upload = vi
      .spyOn(hostfs, 'uploadAttachment')
      .mockResolvedValue({ path: '/state/x.png', media_type: 'image/png', bytes: 8 })
    置く()
    fireEvent.change(screen.getByTestId('composer-input'), {
      target: { value: 'これを見て' },
    })
    await 選ぶ([画像()])
    fireEvent.submit(screen.getByTestId('composer'))

    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(sendInput).toHaveBeenCalledWith(CARD, 'これを見て', [
        '/state/x.png',
      ], undefined, expect.any(String)),
    )
  })

  it('添付が無いときは空の配列で送る', async () => {
    置く()
    fireEvent.change(screen.getByTestId('composer-input'), {
      target: { value: 'ふつうの指示' },
    })
    fireEvent.submit(screen.getByTestId('composer'))
    await waitFor(() =>
      expect(sendInput).toHaveBeenCalledWith(CARD, 'ふつうの指示', [], undefined, expect.any(String)),
    )
  })

  it('つながりが切れて送れないときは、断りを出して文を残す', async () => {
    /*
      **以前は黙って戻っていた**（2026-09-06）。線が閉じていると `sendInput` は
      送らずに偽を返すが、そこで何も出さずに戻るので、押した人からは
      **「押したのに何も起きない」**だけになり、**送れていないことが画面のどこにも
      出なかった**。

      **吹き出しは出ない**（発言が青くなるのは claude が記録へ書いてからなので、
      送れていない文が読まれた顔で並ぶことはない）。だから足りないのは色ではなく
      **断りそのもの**である。
    */
    sendInput.mockReturnValue(false)
    const 断り = vi.spyOn(sessions, 'pushCardNotice')
    置く()
    fireEvent.change(screen.getByTestId('composer-input'), {
      target: { value: '届かない指示' },
    })
    fireEvent.submit(screen.getByTestId('composer'))

    await waitFor(() => expect(断り).toHaveBeenCalledTimes(1))
    // 種別は `send_input`。省くと、送信前の地ならし（`clearCardNotices`）で消えない
    expect(断り.mock.calls[0]?.[2]).toBe('send_input')
    // **打った文が残ることを、断り文の中でも約束している**
    expect(断り.mock.calls[0]?.[1]).toContain('残してある')
    // 実際に残っている（`setText('')` の手前で戻っている）
    expect(
      (screen.getByTestId('composer-input') as HTMLTextAreaElement).value,
    ).toBe('届かない指示')
  })

  it('運びに失敗したら送らず、添付も入力欄の中身も残す', async () => {
    vi.spyOn(hostfs, 'uploadAttachment').mockRejectedValue(
      new hostfs.HostFsError(413, '大きすぎます'),
    )
    置く()
    fireEvent.change(screen.getByTestId('composer-input'), {
      target: { value: '消えないこと' },
    })
    await 選ぶ([画像()])
    fireEvent.submit(screen.getByTestId('composer'))

    await waitFor(() =>
      expect(screen.getByTestId('composer-trouble').textContent).toContain(
        '大きすぎます',
      ),
    )
    expect(sendInput).not.toHaveBeenCalled()
    // **押し直せること。** ここで消すと、画像を選び直すところからやり直しになる
    expect(screen.getAllByTestId('composer-attachment-remove')).toHaveLength(1)
    expect(
      (screen.getByTestId('composer-input') as HTMLTextAreaElement).value,
    ).toBe('消えないこと')
  })

  it('送れたら添付の列が空になる', async () => {
    置けたことにする()
    置く()
    await 選ぶ([画像()])
    fireEvent.submit(screen.getByTestId('composer'))

    await waitFor(() =>
      expect(screen.queryByTestId('composer-attachments')).toBeNull(),
    )
  })

  it('送った直後は、小窓の絵をまだ捨てない', async () => {
    // **断られたらそのまま戻せること**（設計§7-2）。ここで捨てると、戻したときに
    // 絵の出ないチップが並ぶ
    置けたことにする()
    置く()
    await 選ぶ([画像()])
    fireEvent.submit(screen.getByTestId('composer'))

    await waitFor(() =>
      expect(screen.queryByTestId('composer-attachments')).toBeNull(),
    )
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:preview')
  })
})

describe('断られたら戻す', () => {
  /** 送って、そのあと断りが届いたことにする。 */
  async function 送って断られる(text = '消えないこと') {
    置けたことにする()
    置く()
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: text } })
    await 選ぶ([画像()])
    fireEvent.submit(screen.getByTestId('composer'))
    await waitFor(() =>
      expect(screen.queryByTestId('composer-attachments')).toBeNull(),
    )
    // **種別は実経路に合わせる。** `stores/ws.ts` はサーバの `kind` をそのまま渡すので、
    // 送信の断りは `send_input` で届く。ここを省いて `other` にすると、送信前の地ならしで
    // 消えず、**実際には起きない筋**（前の断りが残ったまま次が届く）を固定してしまう
    act(() => 送信が断られる('画像の印が 1 枚ぶん出ませんでした'))
  }

  it('入力欄の本文が戻る', async () => {
    await 送って断られる()
    await waitFor(() =>
      expect(
        (screen.getByTestId('composer-input') as HTMLTextAreaElement).value,
      ).toBe('消えないこと'),
    )
  })

  it('添付の列が戻り、もう一度送れる', async () => {
    await 送って断られる()
    await waitFor(() =>
      expect(screen.getAllByTestId('composer-attachment-remove')).toHaveLength(1),
    )
    // 戻ったものをそのまま送れること（**画像を選び直さなくてよい**）
    fireEvent.submit(screen.getByTestId('composer'))
    await waitFor(() => expect(sendInput).toHaveBeenCalledTimes(2))
  })

  it('戻すぶんの小窓の絵は捨てられていない', async () => {
    await 送って断られる()
    await waitFor(() =>
      expect(screen.getAllByTestId('composer-attachment-remove')).toHaveLength(1),
    )
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:preview')
  })

  it('同じ文言の断りが2回続けて来ても、2回目も戻る', async () => {
    // `useCardError` は文字列をそのまま返すので、**同じ断りが2回続くと React からは
    // 変化に見えない**（`Object.is` で弾かれる）。送る前に消しているから通る
    const 同じ文言 = '画像の印が 1 枚ぶん出ませんでした'
    await 送って断られる('1回目')
    await waitFor(() =>
      expect(
        (screen.getByTestId('composer-input') as HTMLTextAreaElement).value,
      ).toBe('1回目'),
    )

    fireEvent.submit(screen.getByTestId('composer'))
    await waitFor(() => expect(sendInput).toHaveBeenCalledTimes(2))
    // **種別を渡す。** 実際の経路（`stores/ws.ts`）はサーバの `kind` をそのまま渡すので、
    // 送信の断りは `send_input` で届く。送信前の地ならしが消すのもこの種別だけである
    // ——種別を省くと**復旧の失敗など「消えない側」まで巻き添えで消える**
    act(() => 送信が断られる(同じ文言))

    await waitFor(() =>
      expect(
        (screen.getByTestId('composer-input') as HTMLTextAreaElement).value,
      ).toBe('1回目'),
    )
  })

  it('押したあとに打ち直していたら、打った文を残して、その後ろへつなぐ', async () => {
    置けたことにする()
    置く()
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '古い文' } })
    fireEvent.submit(screen.getByTestId('composer'))
    await waitFor(() => expect(sendInput).toHaveBeenCalled())

    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '新しい文' } })
    act(() => 送信が断られる('断り'))

    await waitFor(() =>
      expect(
        (screen.getByTestId('composer-input') as HTMLTextAreaElement).value,
      ).toBe('新しい文\n古い文'),
    )
  })

  it('窓を過ぎたら控えを捨て、そのあとの断りでは戻さない', async () => {
    // 番号の無い断り（権限モードの切替が断られた等）で、古い本文を戻さない
    vi.useFakeTimers()
    try {
      置けたことにする()
      置く()
      fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '古い文' } })
      await 選ぶ([画像()])
      fireEvent.submit(screen.getByTestId('composer'))
      // 運びは Promise なので、時計を進める前に流し切る
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.queryByTestId('composer-attachments')).toBeNull()

      // 窓を閉じる。読まれていないので、絵は待ちの取消のために残る
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000)
      })
      expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:preview')

      // そのあとに断りが来ても、もう戻さない
      act(() => setCardError(CARD, 'ずっと後の断り'))
      expect(
        (screen.getByTestId('composer-input') as HTMLTextAreaElement).value,
      ).toBe('')
    } finally {
      vi.useRealTimers()
    }
  })

  it('大きい画像を付けて送ったときは、控えを持つ時間も画像の大きさのぶん伸びる', async () => {
    vi.useFakeTimers()
    try {
      置けたことにする()
      置く()
      await 選ぶ([
        new File([new Uint8Array(10 * 1024 * 1024)], 'big.png', {
          type: 'image/png',
        }),
      ])
      fireEvent.submit(screen.getByTestId('composer'))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_999)
      })
      fireEvent.keyDown(screen.getByTestId('composer-input'), { key: 'ArrowUp' })
      expect(screen.getAllByTestId('composer-attachment-remove')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('畳まれた後は、送った絵を読まれるまで持ち、読まれたら捨てる', async () => {
    // 読まれる前なら、画面を移った後の取り消しでも画像ごと戻す
    置けたことにする()
    const view = render(<Composer cardId={CARD} status={動いている} host={HOST} />)
    await 選ぶ([画像()])
    fireEvent.submit(screen.getByTestId('composer'))
    await waitFor(() =>
      expect(screen.queryByTestId('composer-attachments')).toBeNull(),
    )

    view.unmount()
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
    act(() => {
      appendNodes(CARD, [
        { id: 'u-read', parent: null, node: { kind: 'user_message', text: '[Image #1]', is_meta: false }, ts: 1 } as never,
      ])
    })
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview')
  })

  it('断り文をここには出さない', async () => {
    // `SessionView` が `card-error` として既に出している。再掲すると同じ文が上下に2つ並ぶ
    await 送って断られる()
    await waitFor(() =>
      expect(
        (screen.getByTestId('composer-input') as HTMLTextAreaElement).value,
      ).toBe('消えないこと'),
    )
    expect(screen.queryByTestId('composer-trouble')).toBeNull()
  })
})

/**
 * 送った直後の `↑`（取り消し 設計§3）。
 *
 * ここで見るのは**行き先の切り分け**である——「端末へ回す」と「入力欄の行移動に任せる」の
 * どちらになるか。**壊し方を先に置いてある**（`T-1-c` と `T-1-d`）——ここが通らないと、
 * 複数行を書いている人が行を上へ移動できなくなる。
 */
describe('送った直後の ↑', () => {
  // **型は本物から採る。** 素の `vi.fn()` だと引数の形が緩くなり、
  // 「どう呼ばれたか」を見張れなくなる
  let 端末へ: ReturnType<typeof vi.fn<typeof terminalBridge.sendTerminalKey>>

  beforeEach(() => {
    端末へ = vi.fn()
    vi.spyOn(terminalBridge, 'sendTerminalKey').mockImplementation(端末へ)
  })

  async function 送る(text = 'とりけしたい') {
    置く()
    fireEvent.change(screen.getByTestId('composer-input'), {
      target: { value: text },
    })
    fireEvent.submit(screen.getByTestId('composer'))
    await waitFor(() => expect(sendInput).toHaveBeenCalled())
  }

  /** `fireEvent` は既定が止められると偽を返す。**それが `preventDefault` の観測点**である */
  function 上を押す(init: Record<string, unknown> = {}) {
    return fireEvent.keyDown(screen.getByTestId('composer-input'), {
      key: 'ArrowUp',
      ...init,
    })
  }

  it('控えが生きていて入力欄が空なら、端末へ回して既定を止める', async () => {
    await 送る()
    expect(上を押す()).toBe(false)
    expect(端末へ).toHaveBeenCalledWith(CARD, 'up')
  })

  it('まだ何も送っていなければ、端末へ回さない', () => {
    置く()
    expect(上を押す()).toBe(true)
    expect(端末へ).not.toHaveBeenCalled()
  })

  it('入力欄に字があれば、端末へ回さない（行移動を優先）', async () => {
    await 送る()
    fireEvent.change(screen.getByTestId('composer-input'), {
      target: { value: '打ち直している途中' },
    })
    expect(上を押す()).toBe(true)
    expect(端末へ).not.toHaveBeenCalled()
  })

  it('添付が付いていれば、端末へ回さない（同上）', async () => {
    置けたことにする()
    await 送る()
    await 選ぶ([画像()])
    expect(上を押す()).toBe(true)
    expect(端末へ).not.toHaveBeenCalled()
  })

  it('変換中の ↑ は奪わない', async () => {
    await 送る()
    // IME の候補を上下で選んでいる最中に奪うと、変換そのものができなくなる
    expect(上を押す({ isComposing: true })).toBe(true)
    expect(端末へ).not.toHaveBeenCalled()
  })

  it('修飾キーが付いた ↑ は奪わない', async () => {
    await 送る()
    expect(上を押す({ shiftKey: true })).toBe(true)
    expect(端末へ).not.toHaveBeenCalled()
  })

  it('送った文が入力欄へ戻る', async () => {
    await 送る('戻ってきてほしい')
    上を押す()
    await waitFor(() =>
      expect(
        (screen.getByTestId('composer-input') as HTMLTextAreaElement).value,
      ).toBe('戻ってきてほしい'),
    )
  })

  it('添付も戻り、そのまま送り直せる', async () => {
    // **ここがいちばん落ちやすい。** 文だけ戻して添付を落とす実装は、上の試験だけ
    // 見ていると緑になる——利用者から見れば「送ったつもりのものが黙って欠ける」で、
    // 文が戻らないことより悪い
    置けたことにする()
    置く()
    fireEvent.change(screen.getByTestId('composer-input'), {
      target: { value: '絵つき' },
    })
    await 選ぶ([画像()])
    fireEvent.submit(screen.getByTestId('composer'))
    await waitFor(() =>
      expect(screen.queryByTestId('composer-attachments')).toBeNull(),
    )
    上を押す()
    await waitFor(() =>
      expect(screen.getAllByTestId('composer-attachment-remove')).toHaveLength(1),
    )
    // 選び直さずに送れること
    fireEvent.submit(screen.getByTestId('composer'))
    await waitFor(() => expect(sendInput).toHaveBeenCalledTimes(2))
  })

  it('読まれたあとの ↑ は、端末へも回さず控えも戻さない', async () => {
    // **これが通らないと画面が嘘をつく。** 取り消しは起きていないのに文が戻り、
    // 利用者は取り消せたと誤解する
    await 送る('もう読まれた')
    読まれたことにする('もう読まれた')
    // 読まれたあとの ↑ は入力履歴（フェーズ15）が取る。端末へは回さず、控えを戻したのでもない
    expect(上を押す()).toBe(false)
    expect(端末へ).not.toHaveBeenCalled()
    expect(
      (screen.getByTestId('composer-input') as HTMLTextAreaElement).value,
    ).toBe('もう読まれた')
  })

  it('同じ文を二度送っても、前のぶんで窓が閉じない', async () => {
    // 短い相槌ほど同じ文を繰り返す。**見張り始めた時点で在るものを数えると**、
    // 2回目の送信で即座に閉じてこの機能が効かなくなる
    await 送る('はい')
    読まれたことにする('はい', 'u1')
    fireEvent.change(screen.getByTestId('composer-input'), {
      target: { value: 'はい' },
    })
    fireEvent.submit(screen.getByTestId('composer'))
    await waitFor(() => expect(sendInput).toHaveBeenCalledTimes(2))
    expect(上を押す()).toBe(false)
    expect(端末へ).toHaveBeenCalledWith(CARD, 'up')
  })

  it('時間の窓を過ぎたら、↑ でも戻らない', async () => {
    // **`waitFor` を使わない。** 偽の時計を入れたまま待つと、待つ側も時計で回るので
    // 止まる（既存の窓の試験と同じ書き方に揃えてある）
    vi.useFakeTimers()
    try {
      置く()
      fireEvent.change(screen.getByTestId('composer-input'), {
        target: { value: '古くなる' },
      })
      fireEvent.submit(screen.getByTestId('composer'))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000)
      })
      expect(上を押す()).toBe(true)
      expect(端末へ).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('取り消しボタンの待ちが残っている間に ↑ で戻しても、その後の取り消しの通知で同じ文が2重に足されない', async () => {
    await 送る('2重にしない')
    expect(上を押す()).toBe(false)
    await waitFor(() =>
      expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('2重にしない'),
    )
    act(() => {
      requestQueueFill(CARD, ['2重にしない'])
    })
    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('2重にしない')
  })

  it('取り消しの通知が先に入力欄へ戻した文は、空にして ↑ を押しても、もう一度は戻らない', async () => {
    await 送る('先に戻った')
    act(() => {
      requestQueueFill(CARD, ['先に戻った'])
    })
    const 入力 = screen.getByTestId('composer-input') as HTMLTextAreaElement
    expect(入力.value).toBe('先に戻った')
    fireEvent.change(入力, { target: { value: '' } })
    expect(入力.value).toBe('')
    const 戻らない = 上を押す()
    expect(端末へ).not.toHaveBeenCalled()
    expect(戻らない).toBe(true)
    expect(入力.value).toBe('')
  })

  it('取り消しの通知に別の待ちが混ざっていれば、戻した文だけを除いて足す', async () => {
    await 送る('二つ目')
    expect(上を押す()).toBe(false)
    await waitFor(() =>
      expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('二つ目'),
    )
    act(() => {
      requestQueueFill(CARD, ['一つ目', '二つ目'])
    })
    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).value).toBe('二つ目\n一つ目')
  })

  it('戻った添付は、抱えている台帳へ登録し直される', async () => {
    // **これが偽だと、版が切り替わった瞬間に戻ってきた添付が黙って消える。**
    // 門はまさにそれを防ぐために在る（`lib/composerBusy.ts`）
    置けたことにする()
    置く()
    fireEvent.change(screen.getByTestId('composer-input'), {
      target: { value: '絵つき' },
    })
    await 選ぶ([画像()])
    fireEvent.submit(screen.getByTestId('composer'))
    await waitFor(() => expect(anyComposerBusy()).toBe(false))
    上を押す()
    await waitFor(() => expect(anyComposerBusy()).toBe(true))
  })
})

describe('Esc で入力欄へ戻す（構造化ビュー強化 設計§4-1）', () => {
  let 端末へ: ReturnType<typeof vi.fn<typeof terminalBridge.sendTerminalKey>>

  beforeEach(() => {
    cleanup()
    dropDraft(CARD, null)
    端末へ = vi.fn()
    vi.spyOn(terminalBridge, 'sendTerminalKey').mockImplementation(端末へ)
  })

  function 状態つきで置く(status: ComponentProps<typeof Composer>['status']) {
    render(<Composer cardId={CARD} status={status} host={HOST} />)
  }

  async function 送る(text = 'とりけしたい') {
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: text } })
    fireEvent.submit(screen.getByTestId('composer'))
    await waitFor(() => expect(sendInput).toHaveBeenCalled())
  }

  function Escを押す(init: Record<string, unknown> = {}) {
    return fireEvent.keyDown(screen.getByTestId('composer-input'), { key: 'Escape', ...init })
  }

  function 入力欄の字() {
    return (screen.getByTestId('composer-input') as HTMLTextAreaElement).value
  }

  it('送った直後で入力欄が空なら、端末へ Esc を送り、文を入力欄へ戻す', async () => {
    状態つきで置く(動いている)
    await 送る('戻ってきてほしい')
    expect(Escを押す()).toBe(false)
    expect(端末へ).toHaveBeenCalledWith(CARD, 'esc')
    await waitFor(() => expect(入力欄の字()).toBe('戻ってきてほしい'))
  })

  it('控えが無ければ、Esc を奪わず端末へも送らない', () => {
    状態つきで置く(動いている)
    expect(Escを押す()).toBe(true)
    expect(端末へ).not.toHaveBeenCalled()
  })

  it('入力欄に字があれば戻さない', async () => {
    状態つきで置く(動いている)
    await 送る()
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '打ち直し中' } })
    expect(Escを押す()).toBe(true)
    expect(端末へ).not.toHaveBeenCalled()
    expect(入力欄の字()).toBe('打ち直し中')
  })

  it('修飾キーつきの Esc と変換中の Esc は奪わない', async () => {
    状態つきで置く(動いている)
    await 送る()
    expect(Escを押す({ shiftKey: true })).toBe(true)
    expect(Escを押す({ isComposing: true })).toBe(true)
    expect(端末へ).not.toHaveBeenCalled()
  })

  it('読まれたあとでも、作業が走っている間は Esc で戻る（中断が発言を取り消し済みに変える場面）', async () => {
    状態つきで置く({ kind: 'working' })
    await 送る('途中で止める')
    読まれたことにする('途中で止める')
    expect(Escを押す()).toBe(false)
    expect(端末へ).toHaveBeenCalledWith(CARD, 'esc')
    await waitFor(() => expect(入力欄の字()).toBe('途中で止める'))
  })

  it('読まれていて、送った直後（3秒以内）なら、作業の状態が静かでも Esc で戻る', async () => {
    状態つきで置く(動いている)
    await 送る('すぐ押した')
    読まれたことにする('すぐ押した')
    expect(Escを押す()).toBe(false)
    await waitFor(() => expect(入力欄の字()).toBe('すぐ押した'))
  })

  it('読まれていて、作業が走っておらず3秒を過ぎたら、Esc は奪わない', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      状態つきで置く(動いている)
      await 送る('もう終わった')
      読まれたことにする('もう終わった')
      vi.setSystemTime(Date.now() + 4_000)
      expect(Escを押す()).toBe(true)
      expect(端末へ).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('作業中に送って待っている指示は、Esc で止めても入力欄へ戻さない（止めると Claude がその場で読む）', async () => {
    状態つきで置く({ kind: 'working' })
    await 送る('待っている指示')
    expect(Escを押す()).toBe(true)
    let 戻った = true
    act(() => {
      戻った = requestEscRestore(CARD)
    })
    expect(戻った).toBe(false)
    expect(入力欄の字()).toBe('')
  })

  it('送った時は静かでも、待ちの行に入った指示は Esc で戻さない', async () => {
    状態つきで置く(動いている)
    await 送る('後ろで待つ指示')
    act(() => {
      appendNodes(CARD, [{ id: 'q1' as NodeId, parent: null, node: { kind: 'queued_message', text: '後ろで待つ指示', taken: false }, ts: 1, branch: 0 }])
    })
    expect(Escを押す()).toBe(true)
    expect(入力欄の字()).toBe('')
  })

  it('読まれたあとの ↑ は戻さない（↑ の意味は変えない）', async () => {
    状態つきで置く({ kind: 'working' })
    await 送る('読まれた')
    読まれたことにする('読まれた')
    expect(fireEvent.keyDown(screen.getByTestId('composer-input'), { key: 'ArrowUp' })).toBe(false)
    expect(端末へ).not.toHaveBeenCalled()
    expect(入力欄の字(), '読まれたあとは取り消しでなく入力履歴が取る').toBe('読まれた')
  })

  it('終了したカードでは Esc で戻さない', async () => {
    状態つきで置く({ kind: 'ended' } as never)
    expect(Escを押す()).toBe(true)
    expect(端末へ).not.toHaveBeenCalled()
  })

  it('帯の Esc ボタンからの依頼（requestEscRestore）でも、同じ条件で戻る', async () => {
    状態つきで置く(動いている)
    await 送る('ボタンから')
    let 戻った = false
    act(() => {
      戻った = requestEscRestore(CARD)
    })
    expect(戻った).toBe(true)
    await waitFor(() => expect(入力欄の字()).toBe('ボタンから'))
  })

  it('帯の Esc ボタンからの依頼は、控えが無ければ何もしない', () => {
    状態つきで置く(動いている)
    let 戻った = true
    act(() => {
      戻った = requestEscRestore(CARD)
    })
    expect(戻った).toBe(false)
    expect(入力欄の字()).toBe('')
  })

  it('巻き戻した本文は、空の入力欄へ入れて入力欄を選ぶ。使用中なら上書きしない', async () => {
    状態つきで置く(動いている)
    let 結果 = ''
    act(() => {
      結果 = requestRewoundTextRestore(CARD, 'もとの発言')
    })
    expect(結果).toBe('restored')
    expect(入力欄の字()).toBe('もとの発言')
    expect(document.activeElement).toBe(screen.getByTestId('composer-input'))
    act(() => {
      結果 = requestRewoundTextRestore(CARD, '別の発言')
    })
    expect(結果).toBe('in_use')
    expect(入力欄の字()).toBe('もとの発言')
  })

  it('別の入力欄（許可の理由など）に打っている最中は、巻き戻した本文を入れても、そちらから選択を奪わない', async () => {
    状態つきで置く(動いている)
    const 別の欄 = document.createElement('input')
    document.body.appendChild(別の欄)
    別の欄.focus()
    let 結果 = ''
    act(() => {
      結果 = requestRewoundTextRestore(CARD, 'もとの発言')
    })
    expect(結果).toBe('restored')
    expect(入力欄の字()).toBe('もとの発言')
    expect(document.activeElement).toBe(別の欄)
    別の欄.remove()
  })

  it('待っている指示を入力欄へ入れる依頼は、空なら入れ、字があれば後ろへ足す', async () => {
    状態つきで置く(動いている)
    act(() => {
      requestQueueFill(CARD, ['一つ目', '二つ目'])
    })
    await waitFor(() => expect(入力欄の字()).toBe('一つ目\n二つ目'))
    act(() => {
      requestQueueFill(CARD, ['三つ目'])
    })
    await waitFor(() => expect(入力欄の字()).toBe('一つ目\n二つ目\n三つ目'))
  })
})

/**
 * 端末の受け口が無いカードで壊れないこと（テスト計画 T-2）。
 *
 * **本物の `sendTerminalKey` を通す。** 受け口の無いカードへの依頼を捨てるのは
 * あちらの性質なので、こちらで受け口の有無を見ないという判断が正しいかは、
 * **模型を差し込まずに通して初めて確かめられる**。
 */
describe('端末が居なくても壊れない', () => {
  it('受け口の無いカードで ↑ を押しても、例外を出さずに黙って何もしない', async () => {
    置く()
    fireEvent.change(screen.getByTestId('composer-input'), {
      target: { value: 'あ' },
    })
    fireEvent.submit(screen.getByTestId('composer'))
    await waitFor(() => expect(sendInput).toHaveBeenCalled())
    expect(() =>
      fireEvent.keyDown(screen.getByTestId('composer-input'), { key: 'ArrowUp' }),
    ).not.toThrow()
  })
})

describe('スラッシュコマンドの候補（フェーズ2・設計§6・§7）', () => {
  /**
   * 候補を集める口を差し替える。**実物のディスクは見ない。**
   *
   * `harvestCandidates` はフェーズ1の純関数で、そこは
   * `lib/slashCandidates.test.ts` が見ている。ここで見るのは**継ぎ目**である。
   */
  function 集まることにする(names: string[]) {
    return vi
      .spyOn(slashCandidates, 'harvestCandidates')
      .mockResolvedValue({
        candidates: names.map((name) => ({
          name,
          description: '',
          source: 'user-command' as const,
        })),
        hidden: 0,
        unreadable: 0,
        truncated: false,
      })
  }

  /** 一覧が出るまで待つ。集めるのは非同期なので、置いた直後には無い */
  async function 一覧が出るまで() {
    await waitFor(() => {
      expect(screen.getByTestId('slash-menu')).toBeTruthy()
      expect(screen.queryByTestId('slash-menu-collecting')).toBeNull()
    })
  }

  const 入力欄 = () => screen.getByTestId('composer-input')

  /**
   * 打った位置を動かす。**jsdom は `value` を入れると末尾へ飛ばす**ので、
   * 語の中に居るところを見たいテストは自分で戻す（実機では矢印やクリックが同じ道）。
   */
  function 位置を(index: number) {
    const 欄 = 入力欄() as HTMLTextAreaElement
    欄.setSelectionRange(index, index)
    fireEvent.select(欄)
  }

  beforeEach(() => {
    dropDraft(CARD, null)
    集まることにする(['rewind', 'clear', 'model'])
  })

  describe('出る条件', () => {
    it('`/` で始めると出る', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '/r' } })
      await 一覧が出るまで()
      expect(screen.getByText('/rewind')).toBeInTheDocument()
    })

    it('普通の指示を打っている間は出ない', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: 'ファイルを直して' } })
      await waitFor(() => expect(screen.queryByTestId('slash-menu')).toBeNull())
    })

    it('Esc で閉じる', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '/r' } })
      await 一覧が出るまで()
      fireEvent.keyDown(入力欄(), { key: 'Escape' })
      expect(screen.queryByTestId('slash-menu')).toBeNull()
    })

    it('閉じたあとでも、打ち直せばまた出る', async () => {
      // 閉じたまま戻らないと、打ち間違いを直すたびに一覧を諦めることになる
      置く()
      fireEvent.change(入力欄(), { target: { value: '/r' } })
      await 一覧が出るまで()
      fireEvent.keyDown(入力欄(), { key: 'Escape' })
      expect(screen.queryByTestId('slash-menu')).toBeNull()
      fireEvent.change(入力欄(), { target: { value: '/re' } })
      await 一覧が出るまで()
    })
  })

  describe('回帰：候補が閉じているときの Enter は改行のまま', () => {
    // **このフェーズでいちばん重い回帰。** 素の Enter で `preventDefault()` を
    // 呼んでしまうと、textarea の既定が働かず改行が入らなくなる
    it('普通の指示を打っている最中の Enter は、既定を止めない', () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: 'ふつうの指示' } })
      const 止まらなかった = fireEvent.keyDown(入力欄(), { key: 'Enter' })
      expect(止まらなかった, '既定が生きている＝改行になる').toBe(true)
    })

    it('入力欄が空のときの Enter も、既定を止めない', () => {
      置く()
      const 止まらなかった = fireEvent.keyDown(入力欄(), { key: 'Enter' })
      expect(止まらなかった).toBe(true)
    })

    it('一覧を Esc で閉じたあとの Enter は、既定を止めない', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '/r' } })
      await 一覧が出るまで()
      fireEvent.keyDown(入力欄(), { key: 'Escape' })
      const 止まらなかった = fireEvent.keyDown(入力欄(), { key: 'Enter' })
      expect(止まらなかった).toBe(true)
    })

    it('閉じているときの Enter では送信もしない', () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: 'ふつうの指示' } })
      fireEvent.keyDown(入力欄(), { key: 'Enter' })
      expect(sendInput).not.toHaveBeenCalled()
    })
  })

  describe('Ctrl+Enter は状態によらず送信', () => {
    it('一覧が出ていても送信になる', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '/rewind' } })
      await 一覧が出るまで()
      fireEvent.keyDown(入力欄(), { key: 'Enter', ctrlKey: true })
      await waitFor(() => expect(sendInput).toHaveBeenCalled())
    })
  })

  describe('選んで決める', () => {
    it('Enter で、選んでいるものが入力欄へ入る', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '/r' } })
      await 一覧が出るまで()
      fireEvent.keyDown(入力欄(), { key: 'Enter' })
      expect(入力欄()).toHaveValue('/rewind')
    })

    it('Tab でも決まる', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '/r' } })
      await 一覧が出るまで()
      fireEvent.keyDown(入力欄(), { key: 'Tab' })
      expect(入力欄()).toHaveValue('/rewind')
    })

    it('↓ で1つ下を選んでから決める', async () => {
      置く()
      await act(async () => {})
      fireEvent.change(入力欄(), { target: { value: '/' } })
      await 一覧が出るまで()
      fireEvent.keyDown(入力欄(), { key: 'ArrowDown' })
      fireEvent.keyDown(入力欄(), { key: 'Enter' })
      expect(入力欄()).toHaveValue('/clear')
    })

    it('端で止まる（巡回しない）', async () => {
      // 長い一覧で端まで送ったつもりが反対の端へ飛ぶと、目で追っていた行を見失う
      置く()
      fireEvent.change(入力欄(), { target: { value: '/' } })
      await 一覧が出るまで()
      fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })
      fireEvent.keyDown(入力欄(), { key: 'Enter' })
      expect(入力欄(), '先頭より上へ行かない').toHaveValue('/rewind')
    })

    it('決めたあと、一覧は閉じる', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '/r' } })
      await 一覧が出るまで()
      fireEvent.keyDown(入力欄(), { key: 'Enter' })
      expect(screen.queryByTestId('slash-menu')).toBeNull()
    })

    it('引数まで打っていたら、名前だけを差し替える', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '/r あとの引数' } })
      // **名前の側へ戻ってから選ぶ。** 引数を打っている間は語の外なので出ない（下記）
      位置を(2)
      await 一覧が出るまで()
      fireEvent.keyDown(入力欄(), { key: 'Enter' })
      expect(入力欄()).toHaveValue('/rewind あとの引数')
    })

    it('引数を打ち始めると、一覧は閉じる', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '/r' } })
      await 一覧が出るまで()
      fireEvent.change(入力欄(), { target: { value: '/rewind いますぐ' } })
      await waitFor(() => expect(screen.queryByTestId('slash-menu')).toBeNull())
    })

    it('文の途中で `/` を打っても出る', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '手順を踏んでから /r' } })
      await 一覧が出るまで()
      expect(screen.getByText('/rewind')).toBeInTheDocument()
    })

    it('改行のあとで `/` を打っても出る', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '前の行\n/r' } })
      await 一覧が出るまで()
      expect(screen.getByText('/rewind')).toBeInTheDocument()
    })

    it('URL の中の `/` では出ない', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: 'https://example.com/r' } })
      await waitFor(() => expect(screen.queryByTestId('slash-menu')).toBeNull())
    })

    it('語の途中の `/` では出ない', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: 'a/r' } })
      await waitFor(() => expect(screen.queryByTestId('slash-menu')).toBeNull())
    })

    it('文の途中で決めても、前の文が消えない', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '手順を踏んでから /r' } })
      await 一覧が出るまで()
      fireEvent.keyDown(入力欄(), { key: 'Enter' })
      expect(入力欄()).toHaveValue('手順を踏んでから /rewind')
    })

    it('文の途中で決めたら、続きは名前の直後から打てる', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '前 /r うしろ' } })
      位置を(4)
      await 一覧が出るまで()
      fireEvent.keyDown(入力欄(), { key: 'Enter' })
      expect(入力欄()).toHaveValue('前 /rewind うしろ')
      // `前 /rewind` の直後。**末尾へ飛ぶと、続きが文の最後へ入る**
      expect((入力欄() as HTMLTextAreaElement).selectionStart).toBe(9)
    })

    it('押しても決まる', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '/' } })
      await 一覧が出るまで()
      fireEvent.mouseDown(screen.getAllByRole('option')[2])
      expect(入力欄()).toHaveValue('/model')
    })
  })

  describe('↑ の取り合い（送信の取り消しと同時に成立しない）', () => {
    it('一覧が出ているとき、↑ は端末へ回らない', async () => {
      const 回す = vi.spyOn(terminalBridge, 'sendTerminalKey')
      置く()
      fireEvent.change(入力欄(), { target: { value: '/r' } })
      await 一覧が出るまで()
      fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })
      expect(回す).not.toHaveBeenCalled()
    })

    // **0件のときは奪わない。** 一覧は「当たりません」を出したまま開いているので、
    // `候補が出ている` だけで判断すると ↑↓ を握ったままになり、`/` で始まる
    // 複数行を書いている最中に**行を上下へ移動できなくなる**
    it('当たるものが0件のとき、↑↓ は入力欄へ通す', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '/当たらない語' } })
      await 一覧が出るまで()
      expect(screen.getByTestId('slash-menu-empty')).toBeInTheDocument()
      // `fireEvent` は preventDefault が呼ばれると false を返す
      expect(fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })).toBe(true)
      expect(fireEvent.keyDown(入力欄(), { key: 'ArrowDown' })).toBe(true)
    })

    // **Esc だけは0件でも奪う。** 畳む道が無くなると、当たらない一覧が出たまま残る
    it('当たるものが0件でも、Esc は一覧を畳む', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '/当たらない語' } })
      await 一覧が出るまで()
      expect(fireEvent.keyDown(入力欄(), { key: 'Escape' })).toBe(false)
      await waitFor(() =>
        expect(screen.queryByTestId('slash-menu')).not.toBeInTheDocument(),
      )
    })
  })

  describe('集め終わるのを待たせない', () => {
    const 後で集まる = () => {
      let 届ける = (_: string[]) => {}
      vi.spyOn(slashCandidates, 'harvestCandidates').mockReturnValue(
        new Promise((resolve) => {
          届ける = (names) =>
            resolve({
              candidates: names.map((name) => ({ name, description: '', source: 'user-command' as const })),
              hidden: 0,
              unreadable: 0,
              truncated: false,
            })
        }),
      )
      return async (names: string[]) => act(async () => 届ける(names))
    }
    const 行 = () => screen.queryAllByRole('option').map((one) => one.getAttribute('data-value'))
    const 選択 = () => document.querySelector('[role="option"][data-selected="true"]')?.getAttribute('data-value') ?? null

    it('打った瞬間に組み込みの命令が出て、読み込み中だと言い、届いたら入れ替わる', async () => {
      const 届ける = 後で集まる()
      置く()
      fireEvent.change(入力欄(), { target: { value: '/rew' } })
      expect(行()).toEqual(['rewind'])
      expect(screen.getByTestId('slash-menu-collecting')).toBeInTheDocument()
      await 届ける(['rewrite', 'rewind'])
      expect(行()).toEqual(['rewrite', 'rewind'])
      expect(screen.queryByTestId('slash-menu-collecting')).toBeNull()
    })

    it('↑↓ で選んでいた命令は、届いて並びが変わっても選ばれたまま。Enter で別の命令にならない', async () => {
      const 届ける = 後で集まる()
      置く()
      fireEvent.change(入力欄(), { target: { value: '/rew' } })
      fireEvent.keyDown(入力欄(), { key: 'ArrowDown' })
      expect(選択()).toBe('rewind')
      await 届ける(['rewrite', 'rewind'])
      expect(選択()).toBe('rewind')
      fireEvent.keyDown(入力欄(), { key: 'Enter' })
      expect(入力欄()).toHaveValue('/rewind')
    })

    it('↑↓ で選んでいた命令が8行の外へ押し出されるなら、先頭へ出して選んだままにする', async () => {
      const 届ける = 後で集まる()
      置く()
      fireEvent.change(入力欄(), { target: { value: '/rew' } })
      fireEvent.keyDown(入力欄(), { key: 'ArrowDown' })
      await 届ける([...Array.from({ length: 12 }, (_, at) => `rew${at}`), 'rewind'])
      expect(行()).toHaveLength(8)
      expect(行()[0]).toBe('rewind')
      expect(選択()).toBe('rewind')
    })

    it('集めている途中は、先頭の組み込みを自動で選ばない', () => {
      後で集まる()
      置く()
      fireEvent.change(入力欄(), { target: { value: '/cl' } })
      expect(行()).toContain('clear')
      expect(選択()).toBeNull()
    })

    it.each(['Enter', 'Tab'])('集めている途中の %s は、打った語と同じ名前が無ければ何も入れない（改行も入れない）', (key) => {
      後で集まる()
      置く()
      fireEvent.change(入力欄(), { target: { value: '/cl' } })
      expect(fireEvent.keyDown(入力欄(), { key })).toBe(false)
      expect(入力欄()).toHaveValue('/cl')
      expect(screen.getByTestId('slash-menu')).toBeInTheDocument()
      expect(sendInput).not.toHaveBeenCalled()
    })

    it.each(['Enter', 'Tab'])('集めている途中は、当たる候補が0件でも %s で何も入れない', (key) => {
      後で集まる()
      置く()
      fireEvent.change(入力欄(), { target: { value: '/cleanup-branches' } })
      expect(行()).toEqual([])
      expect(fireEvent.keyDown(入力欄(), { key })).toBe(false)
      expect(入力欄()).toHaveValue('/cleanup-branches')
    })

    it('集めている途中でも、文の途中のパスの直後の Enter は改行になり、Tab は何も入れない', () => {
      後で集まる()
      置く()
      fireEvent.change(入力欄(), { target: { value: '場所は /tmp' } })
      expect(fireEvent.keyDown(入力欄(), { key: 'Enter' })).toBe(true)
      expect(fireEvent.keyDown(入力欄(), { key: 'Tab' })).toBe(false)
      expect(入力欄()).toHaveValue('場所は /tmp')
    })

    it.each(['Enter', 'Tab'])('集めている途中でも、打った語が名前と完全に同じなら %s で確定する', (key) => {
      後で集まる()
      置く()
      fireEvent.change(入力欄(), { target: { value: '手順の後で /clear' } })
      expect(fireEvent.keyDown(入力欄(), { key })).toBe(false)
      expect(入力欄()).toHaveValue('手順の後で /clear')
      expect(screen.queryByTestId('slash-menu')).toBeNull()
    })

    it('集めている途中でも、↑↓ で選べば Enter で確定する', () => {
      後で集まる()
      置く()
      fireEvent.change(入力欄(), { target: { value: '/c' } })
      const 先頭 = 行()[0]
      fireEvent.keyDown(入力欄(), { key: 'ArrowDown' })
      expect(選択()).toBe(先頭)
      fireEvent.keyDown(入力欄(), { key: 'Enter' })
      expect(入力欄()).toHaveValue(`/${先頭}`)
    })

    it('自動で選ばれていないまま届いたら、新しい一覧の先頭（自分のコマンド）を選ぶ', async () => {
      const 届ける = 後で集まる()
      置く()
      fireEvent.change(入力欄(), { target: { value: '/cl' } })
      await 届ける(['cleanup-branches', 'clear'])
      expect(選択()).toBe('cleanup-branches')
      fireEvent.keyDown(入力欄(), { key: 'Enter' })
      expect(入力欄()).toHaveValue('/cleanup-branches')
    })

    it('マウスを載せただけの行は、届いた一覧へ引き継がない', async () => {
      const 届ける = 後で集まる()
      置く()
      fireEvent.change(入力欄(), { target: { value: '/cl' } })
      moveMouse(screen.getAllByRole('option').find((one) => one.getAttribute('data-value') === 'clear')!, 4)
      await 届ける(['cleanup-branches', 'clear'])
      expect(選択()).toBe('cleanup-branches')
    })

    it('集めている途中でも、`/` の語が無い文の Enter と Shift+Enter は改行のまま、Ctrl+Enter は送る', async () => {
      後で集まる()
      置く()
      fireEvent.change(入力欄(), { target: { value: 'ふつうの指示' } })
      expect(fireEvent.keyDown(入力欄(), { key: 'Enter' })).toBe(true)
      fireEvent.change(入力欄(), { target: { value: '/cl' } })
      expect(fireEvent.keyDown(入力欄(), { key: 'Enter', shiftKey: true })).toBe(true)
      fireEvent.keyDown(入力欄(), { key: 'Enter', ctrlKey: true })
      await waitFor(() => expect(sendInput).toHaveBeenCalled())
      expect(sendInput.mock.calls[0][1]).toBe('/cl')
    })

    it('前に集めた物があれば、集め直している間も先頭を選び、届いた一覧でも先頭を選び直す', async () => {
      const 前の = ['cleanup-branches', 'clear'].map((name) => ({ name, description: '', source: 'user-command' as const }))
      vi.spyOn(slashHarvest, 'keptHarvest').mockReturnValue({ candidates: 前の, hidden: 0, unreadable: 0, truncated: false })
      const 届ける = 後で集まる()
      置く()
      fireEvent.change(入力欄(), { target: { value: '/cl' } })
      expect(選択()).toBe('cleanup-branches')
      await 届ける(['clean-all', 'cleanup-branches', 'clear'])
      expect(選択()).toBe('clean-all')
    })

    it('集められず組み込みだけになったときは、今までどおり先頭を選ぶ', async () => {
      vi.spyOn(slashCandidates, 'harvestCandidates').mockResolvedValue({
        candidates: [{ name: 'clear', description: '', source: 'builtin' as const }],
        hidden: 0,
        unreadable: 1,
        truncated: false,
      })
      置く()
      fireEvent.change(入力欄(), { target: { value: '/cl' } })
      await act(async () => {})
      expect(選択()).toBe('clear')
      fireEvent.keyDown(入力欄(), { key: 'Enter' })
      expect(入力欄()).toHaveValue('/clear')
    })

    it('集めるのに失敗したあとは、Enter を止めない', async () => {
      vi.spyOn(slashCandidates, 'harvestCandidates').mockRejectedValue(new Error('時間切れ'))
      置く()
      fireEvent.change(入力欄(), { target: { value: '/cl' } })
      await act(async () => {})
      expect(screen.queryByTestId('slash-menu-collecting')).toBeNull()
      expect(fireEvent.keyDown(入力欄(), { key: 'Enter' })).toBe(true)
    })

    it('打った語と同じ名前を確定したあと、続きを打ってもカーソルが手前へ戻らない', async () => {
      const 届ける = 後で集まる()
      置く()
      fireEvent.change(入力欄(), { target: { value: '/clear' } })
      await 届ける(['clear'])
      fireEvent.keyDown(入力欄(), { key: 'Enter' })
      fireEvent.change(入力欄(), { target: { value: '/clear ' } })
      expect((入力欄() as HTMLTextAreaElement).selectionStart).toBe(7)
    })

    it('当たるものがまだ無いときは、「無い」ではなく「探しています」と言う', async () => {
      const 届ける = 後で集まる()
      置く()
      fireEvent.change(入力欄(), { target: { value: '/存在しない' } })
      expect(screen.getByTestId('slash-menu-empty')).toHaveTextContent('探しています')
      await 届ける([])
      expect(screen.getByTestId('slash-menu-empty')).toHaveTextContent('当たるものはありません')
    })
  })

  describe('集められなくても、入力欄は使える', () => {
    it('読めなかったことを言う', async () => {
      vi.spyOn(slashCandidates, 'harvestCandidates').mockRejectedValue(
        new Error('読めない'),
      )
      置く()
      fireEvent.change(入力欄(), { target: { value: '/r' } })
      await 一覧が出るまで()
      expect(screen.getByTestId('slash-menu-empty')).toHaveTextContent(
        '読めませんでした',
      )
    })

    it('それでも Ctrl+Enter で送れる', async () => {
      vi.spyOn(slashCandidates, 'harvestCandidates').mockRejectedValue(
        new Error('読めない'),
      )
      置く()
      fireEvent.change(入力欄(), { target: { value: '/なにか' } })
      await 一覧が出るまで()
      fireEvent.keyDown(入力欄(), { key: 'Enter', ctrlKey: true })
      await waitFor(() => expect(sendInput).toHaveBeenCalled())
    })
  })

  describe('終わったセッションでは集めない', () => {
    it('打てないので一覧も要らない', async () => {
      const 集める = 集まることにする(['rewind'])
      render(
        <Composer
          cardId={CARD}
          status={{ kind: 'ended', ok: true }}
          host={HOST}
        />,
      )
      await waitFor(() => expect(集める).not.toHaveBeenCalled())
    })
  })

  describe('打ち間違いを許して当てる（フェーズ7・設計§20）', () => {
    it('綴りがずれていても候補が出る', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '/rewnd' } })
      await 一覧が出るまで()
      expect(screen.getByText('/rewind')).toBeInTheDocument()
    })

    it('あいまいのときだけ「近いものを出しています」が出る', async () => {
      置く()
      fireEvent.change(入力欄(), { target: { value: '/rewnd' } })
      await 一覧が出るまで()
      expect(screen.getByTestId('slash-menu-fuzzy')).toBeInTheDocument()
    })

    it('前方一致で当たったときは、その一言を出さない', async () => {
      // **今日と1文字も変えない**
      置く()
      fireEvent.change(入力欄(), { target: { value: '/r' } })
      await 一覧が出るまで()
      expect(screen.queryByTestId('slash-menu-fuzzy')).toBeNull()
    })

    describe('回帰：あいまいの層でも、選んでいない Enter は改行のまま', () => {
      // **このイシュー最大の回帰。** 当たりを緩めるということは、今日0件だった入力が
      // 1件以上になるということで、放っておくと**本文の途中に `/なにか` と書いて
      // 改行しようとした瞬間に補完される**

      it('あいまいで開いた直後の Enter は、既定を止めない', async () => {
        置く()
        fireEvent.change(入力欄(), { target: { value: '/rewnd' } })
        await 一覧が出るまで()
        const 止まらなかった = fireEvent.keyDown(入力欄(), { key: 'Enter' })
        expect(止まらなかった, '既定が生きている＝改行になる').toBe(true)
      })

      it('あいまいで開いた直後の Enter では、入力欄が書き換わらない', async () => {
        置く()
        fireEvent.change(入力欄(), { target: { value: '/rewnd' } })
        await 一覧が出るまで()
        fireEvent.keyDown(入力欄(), { key: 'Enter' })
        expect(入力欄(), '確定していない').toHaveValue('/rewnd')
      })

      it('文の途中に打ったあいまいな `/語` でも、Enter は改行のまま', async () => {
        // 実際に踏むのはこの形である
        置く()
        fireEvent.change(入力欄(), { target: { value: '手順のあと /rewnd' } })
        await 一覧が出るまで()
        expect(fireEvent.keyDown(入力欄(), { key: 'Enter' })).toBe(true)
        expect(入力欄()).toHaveValue('手順のあと /rewnd')
      })

      it('厳密な一致では、今日どおり Enter で確定する', async () => {
        置く()
        fireEvent.change(入力欄(), { target: { value: '/r' } })
        await 一覧が出るまで()
        expect(fireEvent.keyDown(入力欄(), { key: 'Enter' })).toBe(false)
        expect(入力欄()).toHaveValue('/rewind')
      })
    })

    describe('選ぶ道は塞がない', () => {
      it('Tab は、選んでいなくても先頭を確定する', async () => {
        // 明示的に補完を求める操作なので奪ってよい
        置く()
        fireEvent.change(入力欄(), { target: { value: '/rewnd' } })
        await 一覧が出るまで()
        fireEvent.keyDown(入力欄(), { key: 'Tab' })
        expect(入力欄()).toHaveValue('/rewind')
      })

      it('↓ で選んだ後は、あいまいでも Enter で確定する', async () => {
        // **「あいまいでは Enter を一切使わせない」にはしない。** 明示的に選んだ後まで
        // 塞ぐと、**選んでから送る道が無くなる**
        置く()
        fireEvent.change(入力欄(), { target: { value: '/rewnd' } })
        await 一覧が出るまで()
        fireEvent.keyDown(入力欄(), { key: 'ArrowDown' })
        fireEvent.keyDown(入力欄(), { key: 'Enter' })
        expect(入力欄()).toHaveValue('/rewind')
      })

      it('あいまいの1回目の ↓ は、先頭を選ぶ（飛ばさない）', async () => {
        // どれも選ばれていないところから動かすので、**1つ目が選ばれる**。
        // ここで2つ目へ飛ぶと、いちばん出したかったものが飛ばされる
        集まることにする(['rewind', 'rewinder'])
        置く()
        fireEvent.change(入力欄(), { target: { value: '/rewnd' } })
        await 一覧が出るまで()
        fireEvent.keyDown(入力欄(), { key: 'ArrowDown' })
        fireEvent.keyDown(入力欄(), { key: 'Enter' })
        expect(入力欄()).toHaveValue('/rewind')
      })

      it('厳密な一致の1回目の ↓ は、今日どおり2つ目を選ぶ', async () => {
        // 先頭が既に選ばれて見えているので、**そこから1つ下**でなければならない
        置く()
        await act(async () => {})
        fireEvent.change(入力欄(), { target: { value: '/' } })
        await 一覧が出るまで()
        fireEvent.keyDown(入力欄(), { key: 'ArrowDown' })
        fireEvent.keyDown(入力欄(), { key: 'Enter' })
        expect(入力欄()).toHaveValue('/clear')
      })
    })

    it('当たらなかったときは、読めなかったぶんが在っても当たらなかったほうを言う', async () => {
      // **絞って0件になっただけの状態を「1件も集まらなかった」と取り違えない**
      // （設計§20-6・調査レポート08）。読めなかった数が1以上あるこの機械では、
      // **当たらないたびに毎回「読めませんでした」が出ていた**
      vi.spyOn(slashCandidates, 'harvestCandidates').mockResolvedValue({
        candidates: [
          { name: 'rewind', description: '', source: 'user-command' as const },
        ],
        hidden: 0,
        unreadable: 1,
        truncated: false,
      })
      置く()
      fireEvent.change(入力欄(), { target: { value: '/当たらない語' } })
      await 一覧が出るまで()
      const 断り = screen.getByTestId('slash-menu-empty')
      expect(断り).toHaveTextContent('当たるものはありません')
      expect(断り).not.toHaveTextContent('読めませんでした')
      // **読めなかった数は下端へ回る**（消さない）
      expect(screen.getByTestId('slash-menu-unreadable')).toHaveTextContent('1 件')
    })

    it('完全に打ったものが、前方一致で先に来るものに負けない', async () => {
      // **今日ある不具合**（設計§20-7）。探索順では `issue_exe-phase` が先に来るので、
      // `/issue_exe` と完全に打って Enter を押すと**違うコマンドが入る**。
      // あいまい一致とは独立した壊れ方なので、独立した検査を置く
      集まることにする(['issue_exe-phase', 'issue_exe'])
      置く()
      fireEvent.change(入力欄(), { target: { value: '/issue_exe' } })
      await 一覧が出るまで()
      fireEvent.keyDown(入力欄(), { key: 'Enter' })
      expect(入力欄()).toHaveValue('/issue_exe')
    })
  })

})

describe('窓を開いた命令は、後の断りで入力欄へ戻さない', () => {
  const meta = (extra: Partial<SessionMeta> = {}) =>
    ({ card_id: CARD, status: 動いている, position: 0, created_at: 0, ...extra }) as unknown as SessionMeta
  const 中継 = (requested_at: number) => ({ requested_at, lines: ['Select model'] }) as unknown as ScreenRelay
  const 確認 = (requested_at: number) =>
    ({ requested_at, request_id: `r${requested_at}`, kind: 'permission' }) as unknown as PendingPrompt

  function 送る(text: string, extra: Partial<SessionMeta> = {}) {
    act(() => sessions.upsertSession(meta(extra)))
    置く()
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: text } })
    fireEvent.submit(screen.getByTestId('composer'))
    expect(screen.getByTestId('composer-input')).toHaveValue('')
  }

  const 断る = () => act(() => 送信が断られる('端末の表示が変わったので押せません'))
  const 欄 = () => screen.getByTestId('composer-input')

  beforeEach(() => {
    dropDraft(CARD, null)
  })

  const 返事 = () => act(() => sentOutgoing(sendInput.mock.calls.at(-1)![4] as string))
  const Escを押す = () => fireEvent.keyDown(欄(), { key: 'Escape' })

  it('送った後に選択画面の中継が出て返事も来たら、Esc でも入力欄へ戻らない', () => {
    送る('/model')
    act(() => sessions.patchSessionRelay(CARD, 中継(100)))
    返事()
    Escを押す()
    expect(欄()).toHaveValue('')
  })

  it('返事の後に確認のカードが出たら、Esc でも入力欄へ戻らない', () => {
    送る('/permissions')
    返事()
    act(() => sessions.patchSessionPrompt(CARD, 確認(100)))
    Escを押す()
    expect(欄()).toHaveValue('')
  })

  it('送った時と別の中継に替わったら、読まれたとみなす', () => {
    送る('/model', { screen_relay: 中継(50) })
    act(() => sessions.patchSessionRelay(CARD, 中継(100)))
    返事()
    Escを押す()
    expect(欄()).toHaveValue('')
  })

  it('中継が出ないまま断りが届いたら、今までどおり戻る', () => {
    送る('/model')
    断る()
    expect(欄()).toHaveValue('/model')
  })

  it('送った時から出ていた中継が配り直されただけなら、今までどおり戻る', () => {
    送る('/model', { screen_relay: 中継(50) })
    act(() => sessions.patchSessionRelay(CARD, 中継(50)))
    断る()
    expect(欄()).toHaveValue('/model')
  })

  it('`/` で始まらない文は、中継が出ても断りで戻る', () => {
    送る('直して')
    act(() => sessions.patchSessionRelay(CARD, 中継(100)))
    断る()
    expect(欄()).toHaveValue('直して')
  })

  it('読まれた命令の見張りは、次に送った文の控えを捨てない', () => {
    送る('/model')
    読まれたことにする('/model')
    fireEvent.change(欄(), { target: { value: '直して' } })
    fireEvent.submit(screen.getByTestId('composer'))
    act(() => sessions.patchSessionRelay(CARD, 中継(100)))
    fireEvent.keyDown(欄(), { key: 'ArrowUp' })
    expect(欄()).toHaveValue('直して')
  })

  it('`/` で始まるパスの文は命令と数えず、中継が出ても断りで戻る', () => {
    送る('/home/x.md も見て')
    act(() => sessions.patchSessionRelay(CARD, 中継(100)))
    断る()
    expect(欄()).toHaveValue('/home/x.md も見て')
  })
})

describe('候補を集める口は全文を読む（ファイル閲覧の上限 設計§10-1）', () => {
  it('先頭の窓しか届かない大きいファイルは、読めなかったものとして渡す', async () => {
    // **継ぎ目を見る。** 集める側（`harvestCandidates`）は設定やコマンドの定義を
    // 全文として解釈するので、渡す口が `readFile` のままだと、途中で切れた JSON を
    // 読めたと扱う。渡された口を取り出して、先頭の窓だけの答えで叩く
    const harvest = vi.spyOn(slashCandidates, 'harvestCandidates').mockResolvedValue({
      candidates: [],
      hidden: 0,
      unreadable: 0,
      truncated: false,
    })
    置く()
    await waitFor(() => expect(harvest).toHaveBeenCalled())
    const fs = harvest.mock.calls[0][0]
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              path: '/home/me/.claude/settings.json',
              text: '{"permissions":',
              truncated: true,
              bytes: 4 * 1024 * 1024,
            }),
            { status: 200 },
          ),
      ),
    )
    const err = await fs.readFile('/home/me/.claude/settings.json').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(hostfs.HostFsError)
    expect((err as hostfs.HostFsError).status).toBe(413)
  })
})
