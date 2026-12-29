import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Node, TreeNode } from '@/lib/protocol'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'

/**
 * 開いたら、いちばん下（最新）から見せる（設計§3・テスト計画フェーズ2）。
 *
 * # なぜ別のファイルにするか
 *
 * ここは `useVirtualizer` を**差し替えて**、寄せる指示が何回出たかを見る。同じファイルに
 * 置くと、**本物の仮想化を要る既存のテストまで差し替わってしまう**。
 * `TranscriptTree.memo.test.tsx` が同じ理由でファイルを分けている。
 *
 * # 測るのは位置ではなく回数
 *
 * jsdom はレイアウトを持たないので **`scrollHeight` も `Element.prototype.scrollTo` も
 * 無い**（`src/test/setup.ts` が埋めているのは `clientHeight` の類だけ）。したがって
 * 「実際に末尾へ着いたか」はここでは測れない——**それは E2E の持ち場**である。
 *
 * だから `scrollToEnd` は**記録するだけで本物へ委譲しない**。委譲すると jsdom に無い
 * `scrollTo` へ落ちて、確かめたいこととは無関係な理由で落ちる。
 *
 * # 「隠れている間は寄せない」は、ここでは確かめない
 *
 * 横並び（PJT 専用画面）で構造化ビューが `hidden` のまま履歴を受け取る場面（設計§7）は、
 * **この層では作れなかった。** `clientHeight` を要素へ再定義して隠したつもりでも、
 * 実装が読む値には反映されず寄せる指示が出る（実測）。**jsdom には `display: none` の
 * レイアウトが無いので、手で作った擬装は本物の代わりにならない。**
 *
 * **確かめる先は E2E にある**——`e2e/transcript.spec.ts`
 * 「横並びでは、構造化ビューへ切り替えたときに末尾から見える」が、実ブラウザで
 * 「隠れている間は寄せず、表示した瞬間に寄せる」ことをそのまま見ている。
 *
 * # 「落ち着いたら二度と寄せない」も、ここでは確かめない
 *
 * 同じ理由による。**印が立つ条件は「背が伸びなくなって末尾に居る」こと**だが、
 * jsdom の `scrollHeight` は常に 0 で、伸びも縮みも起きない——**落ち着いたかどうかを
 * 表現できる材料が無い**。実測でも、落ち着きを待ってから追記すると寄せる回数が増えた。
 *
 * **確かめる先はやはり E2E**——「遡っている最中に履歴が増えても、引き戻されない」が、
 * 実ブラウザで「上を読んでいる人は追記が来ても引き戻されない」ことを見ている。
 * こちらのほうが**要件が言っていることそのもの**でもある（要件「守ること」）。
 */

const 記録 = vi.hoisted(() => ({
  寄せた: [] as unknown[],
  寄せたら: null as (() => void) | null,
  仮想化: null as { resizeItem: (index: number, size: number) => void } | null,
  // `useVirtualizer` は同じインスタンスを返し続けるので、包みが二重に積まれないよう見張る
  包んだ: new WeakSet<object>(),
}))

vi.mock('@tanstack/react-virtual', async () => {
  const actual =
    await vi.importActual<typeof import('@tanstack/react-virtual')>('@tanstack/react-virtual')
  return {
    ...actual,
    useVirtualizer: ((options: never) => {
      const instance = actual.useVirtualizer(options) as unknown as {
        scrollToEnd: (...args: unknown[]) => void
        resizeItem: (index: number, size: number) => void
      }
      記録.仮想化 = instance
      if (!記録.包んだ.has(instance)) {
        記録.包んだ.add(instance)
        instance.scrollToEnd = (...args: unknown[]) => {
          記録.寄せた.push(args)
          記録.寄せたら?.()
        }
      }
      return instance
    }) as unknown as typeof actual.useVirtualizer,
  }
})

const { TranscriptTree } = await import('./TranscriptTree')

const CARD = '11111111-2222-3333-4444-555555555555'

beforeEach(() => {
  clearAllTranscripts()
  記録.寄せた.length = 0
})

afterEach(() => {
  clearAllTranscripts()
})

function node(id: string, inner: Node): TreeNode {
  return { id, parent: null, node: inner, ts: 0, branch: 0 }
}

function 会話(...ids: string[]): TreeNode[] {
  return ids.map((id) => node(id, { kind: 'assistant_text', text: `本文 ${id}` }))
}

/** ストアは rAF でまとめてから反映するので、描画が追いつくまで待つ。 */
async function 行が出るまで(count: number) {
  await waitFor(() => {
    expect(screen.getByTestId('transcript-status').dataset.rowCount).toBe(String(count))
  })
}

/** 寄せる指示が出るまで待つ。 */
async function 寄せるまで() {
  await waitFor(() => {
    expect(記録.寄せた.length).toBeGreaterThan(0)
  })
}


describe('開いたら末尾から見せる', () => {
  it('行が届いたら、末尾へ寄せる', async () => {
    render(<TranscriptTree cardId={CARD} />)
    expect(記録.寄せた).toHaveLength(0)

    appendNodes(CARD, 会話('a1', 'a2', 'a3'))
    await 行が出るまで(3)
    await 寄せるまで()
  })

  it('最初から行がある状態でマウントしても、末尾へ寄せる', async () => {
    // **ストアは module スコープで、unmount しても消えない**（設計§2-2）。別のページから
    // 戻ってきたときはこの形になり、「0件→N件」という増加が一度も観測されない。
    // `appendNodes` は rAF でまとめるので、**描く前に**入り切るのを待つ
    appendNodes(CARD, 会話('a1', 'a2', 'a3'))
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))

    render(<TranscriptTree cardId={CARD} />)
    await 行が出るまで(3)
    await 寄せるまで()
  })

  it('行が0件のままなら、一度も寄せない', async () => {
    render(<TranscriptTree cardId={CARD} />)
    expect(screen.getByText(/まだ履歴がありません/)).toBeInTheDocument()

    // 少し待っても出ないこと。**壊れないことも同時に見ている**（要件「履歴が0件の
    // セッションでも壊れないこと」）
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(記録.寄せた).toHaveLength(0)
  })

  /*
    **末尾追従を殺していないこと**（細かい修正 項目10）。

    「押しても動かない」は、追従そのものを止めれば簡単に達成できる。だがそれは
    **新しい発言が届いても追いかけなくなる**という、いちばん高くつく壊れ方である。
    採った案Bは `onToggleBody` の中だけで閉じ、下の3つを1文字も触らない。

    **実物のブラウザで「追記したら末尾へ寄る」を測る形にはできなかった。** 追記の口は
    どれも端末へ打ち込む helper を通り、端末へ切り替えた時点で構造化ビューが
    「開いたら最新から見せる」で寄り直すので、検査が空振りする。そこで**設定が
    残っていること**を字面で見張る形にしてある。
  */
  it('末尾追従の設定を、押しても動かない手当てで壊していない', () => {
    const 実装 = readFileSync(
      resolve(process.cwd(), 'src', 'components', 'TranscriptTree', 'TranscriptTree.tsx'),
      'utf8',
    )
    expect(実装).toContain("anchorTo: 'end'")
    expect(実装).toContain('followOnAppend: true')

    /*
      **閾値は定数の直書きから、抑制の有無で算出する形へ変わった**（項目10の手当て）。
      押している間だけ負にして錨を黙らせるためで、**追従そのものは殺していない**。

      ここで見るのは2つ。**`END_THRESHOLD` を土台にしていること**（別の値へ
      すり替えられていない）と、**算出を `lib/tailAnchor.ts` に任せていること**
      （抑制が下りれば必ず元へ戻る、を純関数側のテストが見張れる形になっている）。

      **直書きへ戻すと、押したときの飛びが再発する。** その番人は
      `e2e/transcript.spec.ts` の2本（実装を外すと 7013 → 9962 で赤くなる）。
    */
    expect(実装).toContain('resolveEndThreshold(anchorSuppressed, END_THRESHOLD)')
    expect(実装).toContain("from '@/lib/tailAnchor'")
  })

})

/**
 * 「最新へ」のボタン（2026-12-13・利用者の指定）。
 *
 * **jsdom はレイアウトを持たない**ので、箱の寸法は `FileWindowView.test.tsx` と同じく
 * 偽る。`scrollTop` も jsdom では書いても残らないため、読み書きできる値に差し替える。
 */
describe('「最新へ」のボタン', () => {
  type 寸法 = { scrollHeight: number; clientHeight: number; scrollTop: number }

  function 寸法を偽る(box: HTMLElement, 値: 寸法) {
    Object.defineProperty(box, 'scrollHeight', { configurable: true, get: () => 値.scrollHeight })
    Object.defineProperty(box, 'clientHeight', { configurable: true, get: () => 値.clientHeight })
    Object.defineProperty(box, 'scrollTop', {
      configurable: true,
      get: () => 値.scrollTop,
      set: (代わり: number) => {
        値.scrollTop = 代わり
      },
    })
  }

  async function 行を出す() {
    appendNodes(CARD, 会話('a1', 'a2', 'a3'))
    await new Promise((解決) => requestAnimationFrame(() => 解決(null)))
    render(<TranscriptTree cardId={CARD} />)
    await 行が出るまで(3)
  }

  it('上を読んでいる間だけ出て、末尾へ戻すと消える', async () => {
    await 行を出す()
    const 箱 = screen.getByTestId('transcript-tree')
    // 総高1000・見える高さ400・位置0 → 下に600px 残っている
    const 値: 寸法 = { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 }
    寸法を偽る(箱, 値)

    expect(screen.queryByTestId('transcript-to-latest')).toBeNull()
    fireEvent.scroll(箱)
    expect(screen.getByTestId('transcript-to-latest')).toBeInTheDocument()

    値.scrollTop = 600
    fireEvent.scroll(箱)
    expect(screen.queryByTestId('transcript-to-latest')).toBeNull()
  })

  it('押すと滑らかに末尾へ送り、末尾へ着いたら消える', async () => {
    await 行を出す()
    const 箱 = screen.getByTestId('transcript-tree')
    const 値: 寸法 = { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 }
    寸法を偽る(箱, 値)
    fireEvent.scroll(箱)

    記録.寄せた.length = 0
    fireEvent.click(screen.getByTestId('transcript-to-latest'))
    expect(記録.寄せた).toContainEqual([{ behavior: 'smooth' }])
    // **押した瞬間には隠さない**（滑らかな送りの途中で出たり消えたりする）
    expect(screen.getByTestId('transcript-to-latest')).toBeInTheDocument()

    // 末尾へ着いた合図（スクロール）で消える
    値.scrollTop = 600
    fireEvent.scroll(箱)
    expect(screen.queryByTestId('transcript-to-latest')).toBeNull()
  })

  it('末尾に居る時に行が増えたら、背が落ち着くまで末尾へ寄せ続ける。上を読んでいる時は寄せない', async () => {
    await 行を出す()
    const 箱 = screen.getByTestId('transcript-tree')
    const 値: 寸法 = { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 }
    寸法を偽る(箱, 値)
    fireEvent.scroll(箱)
    const コマ = () => act(async () => { await new Promise((解決) => requestAnimationFrame(解決)) })
    for (let i = 0; i < 40; i += 1) await コマ()

    記録.寄せた.length = 0
    act(() => appendNodes(CARD, 会話('a4')))
    await 行が出るまで(4)
    // 入力欄が縮んで上へ詰められるのと、吹き出しが伸びるのが同じコマで起きる
    値.scrollHeight = 1180
    値.scrollTop = 660
    記録.寄せた.length = 0
    await コマ()
    await コマ()
    expect(記録.寄せた.length).toBeGreaterThan(0)

    値.scrollTop = 780
    for (let i = 0; i < 40; i += 1) await コマ()
    値.scrollTop = 100
    fireEvent.scroll(箱)
    記録.寄せた.length = 0
    act(() => appendNodes(CARD, 会話('a5')))
    await 行が出るまで(5)
    await コマ()
    await コマ()
    expect(記録.寄せた).toHaveLength(0)
  })

  it('開いた直後に上へ送ったら、末尾へ引き戻さない', async () => {
    const 値: 寸法 = { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 }
    const 元 = (['scrollHeight', 'clientHeight', 'scrollTop'] as const).map(
      (名) => [名, Object.getOwnPropertyDescriptor(名 === 'clientHeight' ? HTMLElement.prototype : Element.prototype, 名)] as const,
    )
    寸法を偽る(HTMLElement.prototype, 値)
    try {
      appendNodes(CARD, 会話('a1', 'a2', 'a3'))
      await new Promise((解決) => requestAnimationFrame(() => 解決(null)))
      let 伸びる = 100
      記録.寄せたら = () => {
        値.scrollHeight += 伸びる
        値.scrollTop = 値.scrollHeight - 値.clientHeight
      }
      const { rerender } = render(<TranscriptTree cardId={CARD} />)
      伸びる = 0
      記録.寄せた.length = 0
      rerender(<TranscriptTree cardId={CARD} running={false} />)
      expect(記録.寄せた).toHaveLength(1)

      記録.寄せた.length = 0
      値.scrollTop = 200
      rerender(<TranscriptTree cardId={CARD} running />)
      expect(記録.寄せた).toHaveLength(0)
    } finally {
      記録.寄せたら = null
      for (const [名, 前] of 元) {
        Reflect.deleteProperty(HTMLElement.prototype, 名)
        if (名 === 'clientHeight' && 前) Object.defineProperty(HTMLElement.prototype, 名, 前)
      }
    }
  })

  async function 最後の行が伸びたら寄せるか(最後の行: TreeNode) {
    await 行を出す()
    act(() => appendNodes(CARD, [最後の行]))
    await 行が出るまで(4)
    const 値: 寸法 = { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 }
    寸法を偽る(screen.getByTestId('transcript-tree'), 値)
    fireEvent.scroll(screen.getByTestId('transcript-tree'))
    const コマ = () => act(async () => { await new Promise((解決) => requestAnimationFrame(解決)) })
    for (let i = 0; i < 40; i += 1) await コマ()

    記録.寄せた.length = 0
    値.scrollHeight = 1060
    act(() => 記録.仮想化!.resizeItem(3, 260))
    await コマ()
    await コマ()
    return 記録.寄せた.length > 0
  }

  it('待っている指示の下に操作が出て背が伸びたら、末尾へ寄せる', async () => {
    expect(await 最後の行が伸びたら寄せるか(node('q1', { kind: 'queued_message', text: 'あとで', taken: false }))).toBe(true)
  })

  it('ほかの行が伸びた時は、寄せない（利用者が開け閉めした物かもしれない）', async () => {
    expect(await 最後の行が伸びたら寄せるか(会話('a4')[0]!)).toBe(false)
  })

  it('履歴が0件なら出さない', () => {
    render(<TranscriptTree cardId={CARD} />)
    const 箱 = screen.getByTestId('transcript-tree')
    寸法を偽る(箱, { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 })
    fireEvent.scroll(箱)
    expect(screen.queryByTestId('transcript-to-latest')).toBeNull()
  })
})
