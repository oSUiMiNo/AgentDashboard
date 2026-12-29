/**
 * 送った画像が履歴に出るところ（画像添付 テスト計画フェーズ5）。
 *
 * # なぜ描画まで通して見るのか
 *
 * 腕を書く場所が5つある（`heading` / `summary` / `showsHeading` / `showsBodyAlways` /
 * `RowBody`）。このうち **`showsHeading` と `showsBodyAlways` は真偽値を返すので、
 * 腕を書き忘れても型検査が黙って通る**。「畳んだときの見え方が崩れる」のはそこなので、
 * 関数を個別に呼ぶのではなく**出てきた画面**を見る。
 *
 * # 絵は `Node` に載っていない
 *
 * 載っているのは置き場所だけで、絵は生ファイルの口から取り返す（設計§10-3）。
 * だから `readBlob` を差し替えて、**取りに行ったか**と**渡した先**を見る。
 */
import { Activity } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Node, TreeNode } from '@/lib/protocol'
import { TranscriptTree } from './TranscriptTree'
import * as hostfs from '@/lib/hostfs'
import { copyToClipboard } from '@/lib/clipboard'
import { PjtTabScopeProvider, type PjtTabScope } from '@/lib/pjtTabScope'
import { dropSentEchoesOf } from '@/stores/sentEcho'
import { addSentEcho, appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'

vi.mock('@/lib/clipboard', () => ({ copyToClipboard: vi.fn(async () => true) }))

const CARD = '11111111-2222-3333-4444-555555555555'
const PATH = '/state/attachments/x/20260902-010203-a1b2c3d4.png'

function 画像ノード(inner: Partial<Extract<Node, { kind: 'image' }>> = {}): TreeNode {
  return {
    id: 'i1',
    parent: null,
    node: {
      kind: 'image',
      path: PATH,
      media_type: 'image/png',
      file_name: 'スクショ.png',
      ...inner,
    },
    ts: 0,
    branch: 0,
  }
}

beforeEach(() => {
  clearAllTranscripts()
  useWsStore.setState({ subscribeTranscript: () => () => {} } as never)
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: vi.fn(() => 'blob:picture'),
    revokeObjectURL: vi.fn(),
  })
})

afterEach(() => {
  clearAllTranscripts()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function 置く(node: TreeNode) {
  appendNodes(CARD, [node])
  render(<TranscriptTree cardId={CARD} />)
}

describe('画像の行', () => {
  it('生ファイルの口から取って blob: を `<img src>` に渡す', async () => {
    // **`<img src>` に口の URL を直に渡さない。** `<img>` の失敗は理由を運べないので、
    // 断られたのか壊れているのかを画面が言えなくなる
    const readBlob = vi.spyOn(hostfs, 'readBlob').mockResolvedValue({
      url: 'blob:picture',
      bytes: 8,
      mediaType: 'image/png',
    })
    置く(画像ノード())

    const img = await screen.findByRole('img')
    expect(img.getAttribute('src')).toBe('blob:picture')
    expect(img.getAttribute('src')).not.toContain('/api/hosts/')
    expect(readBlob).toHaveBeenCalledWith(expect.any(String), PATH)
  })

  it('裏の PJT タブから戻っても、読み直さず絵を出したままにする', async () => {
    const readBlob = vi.spyOn(hostfs, 'readBlob').mockResolvedValue({
      url: 'blob:picture',
      bytes: 8,
      mediaType: 'image/png',
    })
    appendNodes(CARD, [画像ノード()])
    const scope: PjtTabScope = { hidden: false, portal: null }
    const page = (hidden: boolean) => {
      scope.hidden = hidden
      return (
        <PjtTabScopeProvider value={scope}>
          <Activity mode={hidden ? 'hidden' : 'visible'}>
            <TranscriptTree cardId={CARD} />
          </Activity>
        </PjtTabScopeProvider>
      )
    }
    const view = render(page(false))
    await screen.findByRole('img')
    view.rerender(page(true))
    view.rerender(page(false))
    expect(screen.getByRole('img').getAttribute('src')).toBe('blob:picture')
    expect(readBlob).toHaveBeenCalledTimes(1)
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
    view.unmount()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:picture')
  })

  it('畳んでも絵が出る（本文を持つ種別として扱う）', async () => {
    vi.spyOn(hostfs, 'readBlob').mockResolvedValue({
      url: 'blob:picture',
      bytes: 8,
      mediaType: 'image/png',
    })
    置く(画像ノード())
    // 開く操作をしていない状態で出ていること。`showsBodyAlways` の腕が無いと
    // ここで消える（型検査は真偽値なので黙って通る）
    await waitFor(() => expect(screen.getByRole('img')).toBeTruthy())
  })

  it('元のファイル名が出る（ディスク上の採番した名前ではない）', async () => {
    vi.spyOn(hostfs, 'readBlob').mockResolvedValue({
      url: 'blob:picture',
      bytes: 8,
      mediaType: 'image/png',
    })
    置く(画像ノード())
    await waitFor(() => expect(screen.getByText(/スクショ\.png/)).toBeTruthy())
    // 採番した名前は出さない——押した人には何のことか分からない
    expect(screen.queryByText(/20260902-010203/)).toBeNull()
  })

  it('正方形の札で出て、押すと大きく見る窓が開く（2026-12-07 の要望64）', async () => {
    vi.spyOn(hostfs, 'readBlob').mockResolvedValue({
      url: 'blob:picture',
      bytes: 8,
      mediaType: 'image/png',
    })
    置く(画像ノード())
    const 札 = await screen.findByTestId('transcript-image')
    expect(札.className).toContain('size-24')
    expect(札.querySelector('img')?.className).toContain('object-cover')
    fireEvent.click(札)
    expect(await screen.findByTestId('transcript-image-preview')).toBeTruthy()
    fireEvent.click(screen.getByTestId('transcript-image-preview-close'))
    expect(screen.queryByTestId('transcript-image-preview')).toBeNull()
  })

  it('続けて届いた画像は、1行にまとまって横に並ぶ（2026-12-09 の要望66）', async () => {
    vi.spyOn(hostfs, 'readBlob').mockResolvedValue({
      url: 'blob:picture',
      bytes: 8,
      mediaType: 'image/png',
    })
    appendNodes(CARD, [
      画像ノード({ file_name: '1.png' }),
      { ...画像ノード({ file_name: '2.png' }), id: 'i2' },
    ])
    render(<TranscriptTree cardId={CARD} />)
    // **1行（`images`）に2枚**。折り返しは幅しだい（CSS の `flex-wrap`）
    const 行 = await screen.findByTestId('transcript-row')
    expect(行.getAttribute('data-kind')).toBe('images')
    await waitFor(() => expect(screen.getAllByTestId('transcript-image')).toHaveLength(2))
    const 入れ物 = screen.getAllByTestId('transcript-image')[0].parentElement!
    expect(入れ物.className).toContain('flex-wrap')
  })

  it('1枚だけなら、今までどおり1枚の行になる（束ねない）', async () => {
    vi.spyOn(hostfs, 'readBlob').mockResolvedValue({
      url: 'blob:picture',
      bytes: 8,
      mediaType: 'image/png',
    })
    置く(画像ノード())
    await waitFor(() => expect(screen.getAllByTestId('transcript-image')).toHaveLength(1))
    expect(screen.queryByTestId('transcript-row')).toHaveAttribute('data-kind', 'image')
  })

  it('「画像」の名乗りは出さない（2026-12-07 の利用者の指定）', async () => {
    vi.spyOn(hostfs, 'readBlob').mockResolvedValue({
      url: 'blob:picture',
      bytes: 8,
      mediaType: 'image/png',
    })
    置く(画像ノード())
    await waitFor(() => expect(screen.getByRole('img')).toBeTruthy())
    expect(screen.queryByText('画像')).toBeNull()
  })

  it('使い終わった blob: を捨てる', async () => {
    vi.spyOn(hostfs, 'readBlob').mockResolvedValue({
      url: 'blob:picture',
      bytes: 8,
      mediaType: 'image/png',
    })
    const view = render(<TranscriptTree cardId={CARD} />)
    appendNodes(CARD, [画像ノード()])
    await waitFor(() => expect(screen.getByRole('img')).toBeTruthy())
    view.unmount()
    // 忘れると、開くたびにブラウザの中で溜まる
    await waitFor(() =>
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:picture'),
    )
  })
})

describe('読み直し', () => {
  it('同じ行の置き場所が差し替わったら、前の失敗を引きずらない', async () => {
    // **同じ ID で送り直される**ことが要点（相棒レコードが置き場所を運んでくると、
    // パーサは同じ NodeId で出し直す）。そのとき**部品は作り直されない**ので、
    // 効果の入口で状態を戻さないと `error` が残り、**二度と絵が出ない**
    // （コードレビュー対応7）。
    //
    // **新しい行を足すテストでは捕まらない。** あちらは部品ごと新しくなるので、
    // 状態を戻していなくても通ってしまう（実際に一度そう書いた）
    const readBlob = vi
      .spyOn(hostfs, 'readBlob')
      .mockRejectedValueOnce(new hostfs.HostFsError(503, '応じません'))
      .mockResolvedValue({
        url: 'blob:picture',
        bytes: 8,
        mediaType: 'image/png',
      })

    render(<TranscriptTree cardId={CARD} />)
    appendNodes(CARD, [画像ノード()])
    await waitFor(() => expect(screen.getByText(/応じません/)).toBeTruthy())

    // **同じ ID のまま**置き場所だけ差し替える（相棒が届いたのと同じ形）
    appendNodes(CARD, [
      { ...画像ノード({ path: '/state/b.png' }) },
    ])

    await waitFor(() => expect(screen.getByRole('img')).toBeTruthy())
    expect(screen.queryByText(/応じません/)).toBeNull()
    expect(readBlob).toHaveBeenCalledTimes(2)
  })
})

describe('出せないとき', () => {
  it('404 は「保管期間を過ぎた」と言う', async () => {
    // 添付は3カ月で掃かれるが、**記録には置き場所が残り続ける**（掃除は記録を触らない）。
    // だから古い履歴は必ずここへ来る。**壊れているのではない**ので、そう言い分ける
    vi.spyOn(hostfs, 'readBlob').mockRejectedValue(
      new hostfs.HostFsError(404, 'その場所は見つかりません'),
    )
    置く(画像ノード())
    await waitFor(() =>
      expect(screen.getByText(/保管期間を過ぎました/)).toBeTruthy(),
    )
    expect(screen.queryByText(/読めません/)).toBeNull()
  })

  it('本文の無い失敗でも、フォルダの語が出ない', async () => {
    // `reason()` の既定は「フォルダを読めませんでした」。`readBlob` が既定のままだと、
    // **画像の行の上にフォルダの話が出る**（コードレビュー対応8）
    vi.spyOn(hostfs, 'readBlob').mockRejectedValue(
      new hostfs.HostFsError(500, '画像を読めませんでした'),
    )
    置く(画像ノード())
    await waitFor(() =>
      expect(screen.getByText(/画像を読めませんでした/)).toBeTruthy(),
    )
    expect(screen.queryByText(/フォルダ/)).toBeNull()
  })

  it('404 以外は理由をそのまま出す', async () => {
    vi.spyOn(hostfs, 'readBlob').mockRejectedValue(
      new hostfs.HostFsError(403, 'この PC は他人のものです'),
    )
    置く(画像ノード())
    await waitFor(() =>
      expect(screen.getByText(/他人のものです/)).toBeTruthy(),
    )
    // **404 と同じ言い方にしない。** 期限切れと権限の話は直し方が違う
    expect(screen.queryByText(/保管期間/)).toBeNull()
  })

  it('置き場所が無いときは、絵の代わりに「残っていない」と言う', async () => {
    // claude がクリップボードから直に受けた画像には置き場所が無い（§21 読み替え1）。
    // **絵は出せないが、画像があったことは出せる**
    const readBlob = vi.spyOn(hostfs, 'readBlob')
    置く(画像ノード({ path: null }))
    await waitFor(() =>
      expect(screen.getByText(/手元に残っていません/)).toBeTruthy(),
    )
    // 取りに行きもしないこと
    expect(readBlob).not.toHaveBeenCalled()
  })
})

describe('送った画像は、発言の吹き出しの中に出る', () => {
  function 発言(id: string, text: string): TreeNode {
    return {
      id,
      parent: null,
      node: { kind: 'user_message', text, origin: { kind: 'human' } },
      ts: 0,
      branch: 0,
    }
  }
  const 絵がある = () =>
    vi.spyOn(hostfs, 'readBlob').mockResolvedValue({
      url: 'blob:picture',
      bytes: 8,
      mediaType: 'image/png',
    })

  it('画像は同じ吹き出しの中で、文の上に送った枚数ぶん並び、外には出ない', async () => {
    絵がある()
    appendNodes(CARD, [
      発言('a.0', 'これを見て'),
      { ...画像ノード(), id: 'a.1' },
      { ...画像ノード(), id: 'a.2' },
    ])
    render(<TranscriptTree cardId={CARD} />)
    await waitFor(() => expect(screen.getAllByTestId('transcript-image')).toHaveLength(2))
    const 吹き出し = screen.getByTestId('user-bubble')
    const 絵 = screen.getAllByTestId('transcript-image')
    for (const one of 絵) expect(吹き出し.contains(one)).toBe(true)
    expect(絵.map((one) => one.dataset.imageId)).toEqual(['a.1', 'a.2'])
    const 文 = screen.getByTestId('row-body')
    expect(絵[1]!.compareDocumentPosition(文) & globalThis.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getAllByTestId('transcript-row')).toHaveLength(1)
  })

  it('長い文を畳んでいても、吹き出しの中の画像は見えていて押せる', async () => {
    絵がある()
    appendNodes(CARD, [
      発言('a.0', Array.from({ length: 80 }, (_, at) => `${at} 行目`).join('\n\n')),
      { ...画像ノード(), id: 'a.1' },
    ])
    render(<TranscriptTree cardId={CARD} />)
    expect(await screen.findByTestId('body-toggle')).toHaveTextContent('続きを読む')
    fireEvent.click(await screen.findByTestId('transcript-image'))
    expect(await screen.findByTestId('transcript-image-preview')).toBeTruthy()
  })

  it('読み込み中も期限切れも、絵と同じ大きさの札で出し、吹き出しの高さを変えない', async () => {
    let 断る: (reason: unknown) => void = () => {}
    vi.spyOn(hostfs, 'readBlob').mockReturnValue(
      new Promise((_, reject) => {
        断る = reject
      }),
    )
    appendNodes(CARD, [発言('a.0', 'これを見て'), { ...画像ノード(), id: 'a.1' }])
    render(<TranscriptTree cardId={CARD} />)
    const 待ち = await screen.findByTestId('transcript-image-blank')
    expect(待ち).toHaveTextContent('読み込み中')
    expect(待ち.className).toContain('size-24')
    expect(screen.getByTestId('user-bubble').contains(待ち)).toBe(true)
    断る(new hostfs.HostFsError(404, 'その場所は見つかりません'))
    await waitFor(() =>
      expect(screen.getByTestId('transcript-image-blank')).toHaveTextContent('保管期間を過ぎました'),
    )
    expect(screen.getByTestId('transcript-image-blank').className).toContain('size-24')
  })
})

describe('文の中の [Image #N] は、1文字ぶんの絵になる', () => {
  function 発言(text: string): TreeNode {
    return {
      id: 'a.0',
      parent: null,
      node: { kind: 'user_message', text, origin: { kind: 'human' } },
      ts: 0,
      branch: 0,
    }
  }
  const 絵がある = () =>
    vi.spyOn(hostfs, 'readBlob').mockResolvedValue({
      url: 'blob:picture',
      bytes: 8,
      mediaType: 'image/png',
    })
  const 本文 = () => screen.getByTestId('row-body')

  it('文の中の位置に出て、大きい札も残り、読むのは1回で、押すと大きく見る', async () => {
    const readBlob = 絵がある()
    appendNodes(CARD, [発言('ここの[Image #4] を直して'), { ...画像ノード(), id: 'a.1' }])
    render(<TranscriptTree cardId={CARD} />)
    const 小 = await screen.findByTestId('inline-image')
    expect(本文().contains(小)).toBe(true)
    expect(小.previousSibling?.textContent).toBe('ここの')
    expect(小.nextSibling?.textContent).toBe('を直して')
    expect(小.getAttribute('aria-label')).toBe('スクショ.png を大きく見る')
    expect(小.className).toContain('size-[1em]')
    expect(小.querySelector('img')?.getAttribute('src')).toBe('blob:picture')
    expect(本文()).not.toHaveTextContent('[Image #')
    expect(screen.getAllByTestId('transcript-image')).toHaveLength(1)
    expect(readBlob).toHaveBeenCalledTimes(1)
    fireEvent.click(小)
    expect(await screen.findByTestId('transcript-image-preview')).toBeTruthy()
  })

  it('人が字として打った番号は、字のまま残る', async () => {
    絵がある()
    appendNodes(CARD, [発言('[Image #40] 「[Image #1]」みたい'), { ...画像ノード(), id: 'a.1' }])
    render(<TranscriptTree cardId={CARD} />)
    await screen.findByTestId('inline-image')
    expect(screen.getAllByTestId('inline-image')).toHaveLength(1)
    expect(本文()).toHaveTextContent('「[Image #1]」みたい')
  })

  it('画像の無い発言は、字のままにする', async () => {
    appendNodes(CARD, [発言('[Image #1] と書いただけ')])
    render(<TranscriptTree cardId={CARD} />)
    expect(await screen.findByTestId('row-body')).toHaveTextContent('[Image #1] と書いただけ')
    expect(screen.queryByTestId('inline-image')).toBeNull()
  })

  it('読めないときは、同じ大きさの面に理由を持たせる', async () => {
    vi.spyOn(hostfs, 'readBlob').mockRejectedValue(new hostfs.HostFsError(404, 'ありません'))
    appendNodes(CARD, [発言('ここの[Image #4]'), { ...画像ノード(), id: 'a.1' }])
    render(<TranscriptTree cardId={CARD} />)
    await waitFor(() =>
      expect(screen.getByTestId('inline-image-blank').dataset.tip).toBe('この画像は保管期間を過ぎました'),
    )
    expect(screen.getByTestId('inline-image-blank').className).toContain('size-[1em]')
  })

  it('待ちの行は、全部を画像の印にする', async () => {
    appendNodes(CARD, [
      {
        id: 'queue:s1:0',
        parent: null,
        node: { kind: 'queued_message', text: 'ここの[Image #4] と[Image #5]', taken: false },
        ts: 0,
        branch: 0,
      },
    ])
    render(<TranscriptTree cardId={CARD} />)
    expect(await screen.findAllByRole('img', { name: '画像' })).toHaveLength(2)
    expect(本文()).not.toHaveTextContent('[Image #')
  })

  it('待ちの行に画像の番号が届いているときは、番号の合わない [Image #N] は打った字のまま残す', async () => {
    絵がある()
    appendNodes(CARD, [
      {
        id: 'queue:s1:0',
        parent: null,
        node: {
          kind: 'queued_message',
          text: '[Image #4] と書き方「[Image #1]」を比べて',
          taken: false,
          images: [{ path: '/tmp/four.png', number: 4 }],
        },
        ts: 0,
        branch: 0,
      },
    ])
    render(<TranscriptTree cardId={CARD} />)
    await screen.findByTestId('row-body')
    expect(本文()).toHaveTextContent('「[Image #1]」を比べて')
    expect(本文()).not.toHaveTextContent('[Image #4]')
    expect(screen.queryByTestId('inline-image-pending')).toBeNull()
  })

  it('画像を付けずに送った文は、送った直後の吹き出しでも、書いた [Image #1] を字のまま出す', async () => {
    addSentEcho(CARD, {
      plain: '例は「[Image #1]」です',
      draft: '例は「[Image #1]」です',
      text: '例は「[Image #1]」です',
      images: [],
      attachments: [],
    })
    render(<TranscriptTree cardId={CARD} />)
    await screen.findByTestId('row-body')
    expect(本文()).toHaveTextContent('例は「[Image #1]」です')
    expect(screen.queryByTestId('inline-image-pending')).toBeNull()
    dropSentEchoesOf(CARD)
  })

  it('まだ読まれていない指示でも、送った画像を吹き出しの中と文の中に出す', async () => {
    const readBlob = 絵がある()
    appendNodes(CARD, [
      {
        id: 'queue:s1:0',
        parent: null,
        node: {
          kind: 'queued_message',
          text: 'ここの[Image #4] を直して',
          taken: false,
          images: [{ path: '/state/attachments/c/one.png', number: 4 }],
        },
        ts: 0,
        branch: 0,
      },
    ])
    render(<TranscriptTree cardId={CARD} />)
    const 小 = await screen.findByTestId('inline-image')
    expect(小.previousSibling?.textContent).toBe('ここの')
    expect(await screen.findAllByTestId('transcript-image')).toHaveLength(1)
    expect(readBlob).toHaveBeenCalledWith('local', '/state/attachments/c/one.png')
    expect(本文()).not.toHaveTextContent('[Image #')
  })

  it('コピーする文からは、画像の番号だけを外す', async () => {
    絵がある()
    appendNodes(CARD, [
      発言('ここの[Image #4] を「[Image #1]」にして'),
      { ...画像ノード({ number: 4 }), id: 'a.1' },
    ])
    render(<TranscriptTree cardId={CARD} />)
    fireEvent.click(await screen.findByTestId('copy-message'))
    await waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith('ここのを「[Image #1]」にして'))
  })

  it('番号だけの発言は、コピーのボタンを出さない', async () => {
    絵がある()
    appendNodes(CARD, [発言('[Image #4]'), { ...画像ノード(), id: 'a.1' }])
    render(<TranscriptTree cardId={CARD} />)
    await screen.findByTestId('inline-image')
    expect(screen.queryByTestId('copy-message')).toBeNull()
  })
})
