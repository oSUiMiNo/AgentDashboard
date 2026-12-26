import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Activity, useRef, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { FileTabs } from '@/components/FileView/FileTabs'
import { moveTab } from '@/lib/fileTabs'
import { PjtTabScopeProvider, type PjtTabScope } from '@/lib/pjtTabScope'

/**
 * タブ帯（`サイドバーで開いたファイルを、タブで並べて切り替える` テスト計画フェーズ3・4）。
 *
 * **ここで守っているのは3つ。** 選ばれている1枚が見て分かること、✕ が親へ伝わらない
 * こと、そして**折り返さないこと**——折り返すとヘッダが2行3行に伸びて中身が下へ
 * 押し出される。
 */
const ROOT = '/home/me/dev/app'

function 置く(
  tabs: string[],
  current = tabs[0] ?? '',
  手: {
    onSelect?: (p: string) => void
    onClose?: (p: string) => void
    onReorder?: (path: string, to: number) => void
    onReorderCommit?: () => void
  } = {},
) {
  const onSelect = vi.fn(手.onSelect)
  const onClose = vi.fn(手.onClose)
  const onReorder = vi.fn(手.onReorder)
  const onReorderCommit = vi.fn(手.onReorderCommit)
  render(
    <FileTabs
      tabs={tabs}
      current={current}
      root={ROOT}
      onSelect={onSelect}
      onClose={onClose}
      onReorder={onReorder}
      onReorderCommit={onReorderCommit}
    />,
  )
  return { onSelect, onClose, onReorder, onReorderCommit }
}

describe('タブ帯', () => {
  it('開いている枚数ぶん出る', () => {
    置く([`${ROOT}/a.md`, `${ROOT}/b.md`, `${ROOT}/c.md`])
    expect(screen.getAllByTestId('file-tab')).toHaveLength(3)
  })

  it('選ばれている1枚が、見て分かる印を持つ', () => {
    /*
      **`DESIGN.md` §8 の床。** Primary Accent を**面**で出す場所が1つ以上要る。
      線や字の色だけで示すと、流し見で「どれが出ているか」が読めない。
    */
    置く([`${ROOT}/a.md`, `${ROOT}/b.md`], `${ROOT}/b.md`)
    const タブ = screen.getAllByTestId('file-tab')
    expect(タブ[0]).toHaveAttribute('aria-selected', 'false')
    expect(タブ[1]).toHaveAttribute('aria-selected', 'true')
    // 面で出ていること（面は器の側に付く）
    expect(タブ[1]?.parentElement?.className).toContain('file-tab-selected')
    expect(タブ[0]?.parentElement?.className).not.toContain('file-tab-selected')
  })

  it('タブを押すと、選び直しの合図が出る', async () => {
    const { onSelect } = 置く([`${ROOT}/a.md`, `${ROOT}/b.md`])
    await userEvent.click(screen.getAllByTestId('file-tab')[1]!)
    expect(onSelect).toHaveBeenCalledWith(`${ROOT}/b.md`)
  })

  it('✕ を押すと閉じる合図だけが出て、選ぶ合図は出ない', async () => {
    /*
      **親へ伝わらせない。** 伝わると、閉じたのに同じタブを選び直したことになり、
      束ね役の側で並びと選択が食い違う。
    */
    const { onSelect, onClose } = 置く([`${ROOT}/a.md`, `${ROOT}/b.md`])
    await userEvent.click(screen.getAllByTestId('file-tab-close')[1]!)
    expect(onClose).toHaveBeenCalledWith(`${ROOT}/b.md`)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('✕ は常に描かれている（hover を待たない）', () => {
    // **指で触る画面には `:hover` が無い。** 隠すとスマホから1枚も閉じられない
    置く([`${ROOT}/a.md`])
    const 閉じる = screen.getByTestId('file-tab-close')
    expect(閉じる).toBeVisible()
    expect(閉じる.className).not.toContain('group-hover')
    expect(閉じる.className).not.toContain('opacity-0')
  })

  it('タブに絶対パスと基準が title で残る', () => {
    // もとの相対パスの chip から引き継いだもの（要件26・設計§8-6）
    置く([`${ROOT}/MyDocs/計画.md`])
    const title = screen.getByTestId('file-tab').getAttribute('title') ?? ''
    expect(title).toContain(`${ROOT}/MyDocs/計画.md`)
    expect(title).toContain(`${ROOT} からの相対パス`)
  })

  it('ポインタ以外の道が、押す本人から見える', () => {
    /*
      **WCAG 2.5.7。** 並べ替えを掴んで運べるようにしたので、**キーボードだけの人にも
      道が要る**。道が在るだけでは足りず、**見つけられる**必要がある。
    */
    置く([`${ROOT}/a.md`])
    expect(screen.getByTestId('file-tab').getAttribute('title')).toContain(
      'Ctrl+Shift+← →',
    )
  })

  it('名前が衝突したら、親のフォルダが付く', () => {
    // このリポジトリは `要件.md` が何十枚もある（`lib/fileTabs.ts`）
    置く([`${ROOT}/x/要件.md`, `${ROOT}/y/要件.md`])
    const 字 = screen.getAllByTestId('file-tab').map((el) => el.textContent)
    expect(字).toEqual(['x/要件.md', 'y/要件.md'])
  })

  it('折り返さず、自分で横スクロールする', () => {
    /*
      **テスト計画フェーズ4。** `flex-wrap` にすると、タブが増えるたびにヘッダが
      伸びる——3つの要件がどれも「狭い窓で2行にならない」を完了条件に挙げている。
    */
    置く([`${ROOT}/a.md`])
    const 帯 = screen.getByTestId('file-tabs')
    expect(帯.className).not.toContain('flex-wrap')
    expect(帯.className).toContain('overflow-x-auto')
    // 縮めるために要る。無いとタブ帯が右のボタン群を画面の外へ押し出す
    expect(帯.className).toContain('min-w-0')
  })

  it('掴んだ1枚が入るだけの余地を内側に持ち、外形は高くならない', () => {
    /*
      **`overflow-x` を非 `visible` にすると `overflow-y` も切る**ので、帯とタブの
      高さが同じだと、掴んだときの `ring-2` と傾いた角が 1px も入らない（§48.18）。

      **2つで1組**——余白だけだと帯が高くなり、負の余白だけだと余地が無い。片方を
      落とすと黙って元へ戻るので、両方を数える。

      **`className.includes` で数えない。** `gap-1` は文字列として `p-1` を含むので、
      綴りの一部にたまたま当たって**空の検査**になる（実際に一度そう書いた）。
    */
    置く([`${ROOT}/a.md`])
    const 帯 = screen.getByTestId('file-tabs')
    expect([...帯.classList]).toContain('py-1.5')
    expect([...帯.classList]).toContain('-my-1.5')
  })

  it('余地の広さは、reorder.css の持ち上げと傾きから逆算した量を満たす', () => {
    /*
      **数字だけ置くと、元にした3つのどれかが動いたときに黙って切られ始める。**
      持ち上げと傾きは `reorder.css`（カードと共通）に、印と幅の上限は実装にある。
      **ここで読み直して数え直す**ので、あちらを触った人の手元でここが落ちる。
    */
    const css = readFileSync(resolve(process.cwd(), 'src/reorder.css'), 'utf8')
    const 掴んでいる規則 =
      /\[data-reorder-item\]\[data-reordering='true'\]\[data-dragging='true'\]\s*\{([^}]*)\}/.exec(
        css,
      )
    expect(掴んでいる規則, '掴んでいる規則が reorder.css に無い').not.toBeNull()
    const 持ち上げ = Number(
      /--reorder-lift:\s*([\d.]+)/.exec(掴んでいる規則![1]!)?.[1],
    )
    const 傾き = Number(
      /--reorder-tilt:\s*([\d.]+)deg/.exec(掴んでいる規則![1]!)?.[1],
    )
    expect(Number.isFinite(持ち上げ) && Number.isFinite(傾き)).toBe(true)

    置く([`${ROOT}/a.md`])
    const 帯 = screen.getByTestId('file-tabs')
    const タブ = screen.getByTestId('file-tab')

    /*
      **前提が動いたら、ここも落とす。** 逆算はこの4つを使っているので、綴りが
      変わったのに数字が据え置かれる、という壊れ方をさせない。
    */
    expect([...タブ.parentElement!.classList]).toContain('h-7')
    expect(タブ.parentElement!.className).toContain('ring-2')
    expect([...タブ.classList]).toContain('max-w-[12rem]')

    const 高さ = 28 // h-7
    const 印 = 2 // ring-2（等倍・傾き 0 でも外へ出る）
    const 幅 = 192 + 24 + 2 // max-w-[12rem] ＋ ✕（size-6）＋ mr-0.5
    const w = (幅 + 印 * 2) * 持ち上げ
    const h = (高さ + 印 * 2) * 持ち上げ
    const ラジアン = (傾き * Math.PI) / 180
    const 要る =
      (w / 2) * Math.sin(ラジアン) + (h / 2) * Math.cos(ラジアン) - 高さ / 2

    const 余地 =
      Number(/(?:^|\s)py-([\d.]+)(?:\s|$)/.exec(帯.className)?.[1]) * 4
    expect(余地).toBeGreaterThanOrEqual(要る)
  })

  it('1枚ずつは縮まない（字が潰れない）', () => {
    置く([`${ROOT}/a.md`, `${ROOT}/b.md`])
    for (const タブ of screen.getAllByTestId('file-tab')) {
      expect(タブ.parentElement?.className).toContain('shrink-0')
    }
  })

  it('← → で行き来でき、端で回る', async () => {
    /*
      **`role="tablist"` を名乗る以上、矢印で移れないと約束と実装が食い違う。**
      読み上げを使う人はその割り当てを前提に押すので、何も起きないと壊れていると
      読まれる。
    */
    const { onSelect } = 置く(
      [`${ROOT}/a.md`, `${ROOT}/b.md`, `${ROOT}/c.md`],
      `${ROOT}/a.md`,
    )
    screen.getAllByTestId('file-tab')[0]!.focus()

    await userEvent.keyboard('{ArrowRight}')
    expect(onSelect).toHaveBeenLastCalledWith(`${ROOT}/b.md`)

    // **端で止めずに回す。** 横スクロールするので、端がどこかは目で見えないことがある
    await userEvent.keyboard('{ArrowLeft}')
    expect(onSelect).toHaveBeenLastCalledWith(`${ROOT}/c.md`)
  })

  it('Home と End で両端へ跳ぶ', async () => {
    const { onSelect } = 置く(
      [`${ROOT}/a.md`, `${ROOT}/b.md`, `${ROOT}/c.md`],
      `${ROOT}/b.md`,
    )
    screen.getAllByTestId('file-tab')[1]!.focus()

    await userEvent.keyboard('{Home}')
    expect(onSelect).toHaveBeenLastCalledWith(`${ROOT}/a.md`)
    await userEvent.keyboard('{End}')
    expect(onSelect).toHaveBeenLastCalledWith(`${ROOT}/c.md`)
  })

  it('関係の無いキーは奪わない', () => {
    // **既定を止めるのは矢印のときだけ。** 箱の横スクロールと二重に効かせない
    置く([`${ROOT}/a.md`])
    const 帯 = screen.getByTestId('file-tabs')
    const event = new KeyboardEvent('keydown', {
      key: 'a',
      bubbles: true,
      cancelable: true,
    })
    帯.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
  })

  it('読み上げに、開いているファイルの一覧として出る', () => {
    置く([`${ROOT}/a.md`])
    expect(screen.getByRole('tablist')).toHaveAttribute(
      'aria-label',
      '開いているファイル',
    )
  })
})

/**
 * 並べ替え（利用者の指定・2026-09-08）。
 *
 * **落とし先そのものは `lib/fileTabs.ts` の `dropIndexFor` が数値で確かめている。**
 * jsdom は矩形を固定で返すので、**ここで見るのは配線と押し分け**——閾値・主ボタン・
 * 運んだあとの押下を食わないこと・キーボードの道である。
 */
describe('タブの並べ替え', () => {
  const 三枚 = [`${ROOT}/a.md`, `${ROOT}/b.md`, `${ROOT}/c.md`]

  it('Ctrl+Shift+→ でタブそのものが動く', async () => {
    // **WCAG 2.5.7。** 掴んで運ぶ道だけだと、キーボードの人に道が無い
    const { onReorder } = 置く(三枚, `${ROOT}/a.md`)
    screen.getAllByTestId('file-tab')[0]!.focus()

    await userEvent.keyboard('{Control>}{Shift>}{ArrowRight}{/Shift}{/Control}')

    expect(onReorder).toHaveBeenCalledWith(`${ROOT}/a.md`, 1)
  })

  it('Ctrl+Shift+← でも動く', async () => {
    const { onReorder } = 置く(三枚, `${ROOT}/c.md`)
    screen.getAllByTestId('file-tab')[2]!.focus()

    await userEvent.keyboard('{Control>}{Shift>}{ArrowLeft}{/Shift}{/Control}')

    expect(onReorder).toHaveBeenCalledWith(`${ROOT}/c.md`, 1)
  })

  it('運ぶのは端で止まる（移るのと違って回らない）', async () => {
    // **回すと、右端で1回押しただけで左端へ飛ぶ**
    const { onReorder } = 置く(三枚, `${ROOT}/c.md`)
    screen.getAllByTestId('file-tab')[2]!.focus()

    await userEvent.keyboard('{Control>}{Shift>}{ArrowRight}{/Shift}{/Control}')

    expect(onReorder).not.toHaveBeenCalled()
  })

  it('Ctrl+Shift+→ は、選び直しにはならない', async () => {
    const { onReorder, onSelect } = 置く(三枚, `${ROOT}/a.md`)
    screen.getAllByTestId('file-tab')[0]!.focus()

    await userEvent.keyboard('{Control>}{Shift>}{ArrowRight}{/Shift}{/Control}')

    expect(onReorder).toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('掴んで運び、滑り終わったところで並びが変わる', async () => {
    /*
      **運んでいる間は並びを変えない**（並べ替え設計§15-11）。React に並べ替えさせると
      **掴んでいる本人のノードが差し直され、掴みが解ける**。見た目は `translate` で作り、
      **離した瞬間に本当に並べ替える**——そのとき見た目は既に並べ替えたあとの姿なので、
      差し引き 0 で飛ばない。
    */
    const { onReorder } = 置く(三枚, `${ROOT}/c.md`)
    const タブ = screen.getAllByTestId('file-tab')[2]!
    const 帯 = screen.getByTestId('file-tabs')

    fireEvent.pointerDown(タブ, { pointerType: 'mouse', button: 0, clientX: 300 })
    fireEvent.pointerMove(帯, { pointerType: 'mouse', buttons: 1, clientX: 100 })
    // 運んでいる最中は、まだ変えない
    expect(onReorder).not.toHaveBeenCalled()

    /*
      **離してすぐには変えない。** 本人は指に 1:1 で追従しているので、離した時点の
      見た目は「指の位置」——落とし先へ**滑らせてから**入れ替える（`reorder.css` の
      200ms）。入れ替えたときには見た目が既に一致しているので、飛ばない。
    */
    fireEvent.pointerUp(帯, { pointerType: 'mouse', clientX: 100 })
    await waitFor(() => {
      expect(onReorder).toHaveBeenCalled()
    })
  })

  it('運んでいる間は、動きの印と量が付く', async () => {
    /*
      **動き方は `reorder.css` が持つ**（時間・曲線・止める段）。ここが渡すのは
      **動かす量だけ**——落とし先を決める側は流用していないが、**動き方は流用する**。
      別々の動きが2つ生まれるのを防ぐため。
    */
    置く(三枚, `${ROOT}/c.md`)
    const タブ = screen.getAllByTestId('file-tab')[2]!
    const 器 = タブ.parentElement!
    const 帯 = screen.getByTestId('file-tabs')

    expect(器).toHaveAttribute('data-reorder-item')
    expect(器).toHaveAttribute('data-reordering', 'false')

    fireEvent.pointerDown(タブ, { pointerType: 'mouse', button: 0, clientX: 300 })
    fireEvent.pointerMove(帯, { pointerType: 'mouse', buttons: 1, clientX: 100 })

    // **並び全員が滑る**印と、**持っているものだけが浮く**印の2つ
    expect(器).toHaveAttribute('data-reordering', 'true')
    expect(器).toHaveAttribute('data-dragging', 'true')
    expect(器.getAttribute('style')).toContain('--reorder-dx')

    /*
      離すと**まず浮きだけが落ちる**（`data-dragging` が外れ、`reorder.css` の
      滑りの規則が本人にも効く）。滑り終わってから並びが変わり、印も落ちる。
    */
    fireEvent.pointerUp(帯, { pointerType: 'mouse', clientX: 100 })
    expect(器).not.toHaveAttribute('data-dragging')
    expect(器).toHaveAttribute('data-reordering', 'true')

    await waitFor(() => {
      expect(器).toHaveAttribute('data-reordering', 'false')
    })
  })

  it('離した直後に裏へ回っても並べ替えが確定し、戻った時にずれた見た目が残らない', async () => {
    const onReorder = vi.fn()
    const onReorderCommit = vi.fn()
    function Tab器({ 表 }: { 表: boolean }) {
      const scope = useRef<PjtTabScope>({ hidden: false, portal: null })
      scope.current.hidden = !表
      const [tabs, setTabs] = useState(三枚)
      return (
        <PjtTabScopeProvider value={scope.current}>
          <Activity mode={表 ? 'visible' : 'hidden'}>
            <FileTabs
              tabs={tabs}
              current={三枚[2]!}
              root={ROOT}
              onSelect={() => {}}
              onClose={() => {}}
              onReorder={(path, to) => {
                onReorder(path, to)
                setTabs((now) => moveTab(now, now.indexOf(path), to))
              }}
              onReorderCommit={onReorderCommit}
            />
          </Activity>
        </PjtTabScopeProvider>
      )
    }
    const view = render(<Tab器 表 />)
    const タブ = screen.getAllByTestId('file-tab')[2]!
    const 帯 = screen.getByTestId('file-tabs')
    fireEvent.pointerDown(タブ, { pointerType: 'mouse', button: 0, clientX: 300 })
    fireEvent.pointerMove(帯, { pointerType: 'mouse', buttons: 1, clientX: 100 })
    fireEvent.pointerUp(帯, { pointerType: 'mouse', clientX: 100 })

    view.rerender(<Tab器 表={false} />)
    await waitFor(() => expect(onReorder).toHaveBeenCalledTimes(1))
    expect(onReorderCommit).toHaveBeenCalledTimes(1)

    view.rerender(<Tab器 表 />)
    for (const 一枚 of screen.getAllByTestId('file-tab')) {
      const 器の要素 = 一枚.parentElement!
      expect(器の要素).toHaveAttribute('data-reordering', 'false')
      expect(器の要素.style.getPropertyValue('--reorder-dx')).toBe('')
    }
  })

  it('少し動いただけでは掴まない', () => {
    // **押した指はわずかに動くのが普通。** 越えなければ「選ぶ」のまま
    const { onReorder } = 置く(三枚, `${ROOT}/a.md`)
    const タブ = screen.getAllByTestId('file-tab')[0]!
    const 帯 = screen.getByTestId('file-tabs')

    fireEvent.pointerDown(タブ, { pointerType: 'mouse', button: 0, clientX: 100 })
    fireEvent.pointerMove(帯, { pointerType: 'mouse', buttons: 1, clientX: 102 })

    expect(onReorder).not.toHaveBeenCalled()
  })

  it('運んだあとの押下は、選び直しにならない', async () => {
    /*
      **押した場所と離した場所が違う。** そのまま通すと「運んだ先のタブを選んだ」
      ことになる。
    */
    const { onReorder, onSelect } = 置く(三枚, `${ROOT}/c.md`)
    const タブ = screen.getAllByTestId('file-tab')[2]!
    const 帯 = screen.getByTestId('file-tabs')

    fireEvent.pointerDown(タブ, { pointerType: 'mouse', button: 0, clientX: 300 })
    fireEvent.pointerMove(帯, { pointerType: 'mouse', buttons: 1, clientX: 100 })
    fireEvent.pointerUp(帯, { pointerType: 'mouse', clientX: 100 })
    fireEvent.click(タブ)

    await waitFor(() => {
      expect(onReorder).toHaveBeenCalled()
    })
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('掴まずに押したら、いままでどおり選ぶ', () => {
    const { onSelect } = 置く(三枚, `${ROOT}/a.md`)
    const タブ = screen.getAllByTestId('file-tab')[1]!

    fireEvent.pointerDown(タブ, { pointerType: 'mouse', button: 0, clientX: 100 })
    fireEvent.pointerUp(screen.getByTestId('file-tabs'), {
      pointerType: 'mouse',
      clientX: 100,
    })
    fireEvent.click(タブ)

    expect(onSelect).toHaveBeenCalledWith(`${ROOT}/b.md`)
  })

  it('ボタンを離したあと、ただ帯の上を通っただけでは並べ替わらない', () => {
    /*
      **レビューで見つかった穴**（2026-09-08）。閾値を越える前に帯の外で離すと、
      キャプチャを取っていないので帯の `pointerup` が来ない——**掴みが残ったまま、
      あとで帯の上を通っただけで並びが変わっていた**。帯は薄い（h-7）ので、
      押してすぐ下へ抜けるのは普通に起きる。
    */
    const { onReorder } = 置く(三枚, `${ROOT}/c.md`)
    const タブ = screen.getAllByTestId('file-tab')[2]!
    const 帯 = screen.getByTestId('file-tabs')

    fireEvent.pointerDown(タブ, { pointerType: 'mouse', button: 0, clientX: 300 })
    // 帯の外で離した（帯には pointerup が来ない）ので、掴みは残っている
    // そのあと、押していない状態で帯の上を通る
    fireEvent.pointerMove(帯, { pointerType: 'mouse', buttons: 0, clientX: 100 })

    expect(onReorder).not.toHaveBeenCalled()
  })

  it('運んだ印は、帯で押しても落ちる', async () => {
    /*
      実ブラウザでは、運んだあとの `click` は**押した相手（タブ）ではなく共通の親
      （帯）へ届く**。タブ側だけで落としていると印が残り、**次にキーボードで選ぼうと
      した1回目が黙って無視される。**
    */
    const { onSelect } = 置く(三枚, `${ROOT}/c.md`)
    const タブ = screen.getAllByTestId('file-tab')[2]!
    const 帯 = screen.getByTestId('file-tabs')

    fireEvent.pointerDown(タブ, { pointerType: 'mouse', button: 0, clientX: 300 })
    fireEvent.pointerMove(帯, { pointerType: 'mouse', buttons: 1, clientX: 100 })
    fireEvent.pointerUp(帯, { pointerType: 'mouse', clientX: 100 })
    // 実ブラウザと同じく、click は帯へ届く
    fireEvent.click(帯)
    // そのあとのタブの押下は、いままでどおり選ぶ
    fireEvent.click(タブ)

    await waitFor(() => {
      expect(onSelect).toHaveBeenCalledWith(`${ROOT}/c.md`)
    })
  })

  it('Ctrl+Shift+→ が動かすのは、焦点のあるタブ', () => {
    // **選ばれているタブではない。** 運んだあとは焦点と選択がずれていることがある
    const { onReorder } = 置く(三枚, `${ROOT}/a.md`)
    screen.getAllByTestId('file-tab')[1]!.focus()

    // **焦点のあるタブから撃つ**（帯へは上がってくる）。帯に直接撃つと
    // `event.target` が帯になり、この検査が意味を失う
    fireEvent.keyDown(screen.getAllByTestId('file-tab')[1]!, {
      key: 'ArrowRight',
      ctrlKey: true,
      shiftKey: true,
    })

    expect(onReorder).toHaveBeenCalledWith(`${ROOT}/b.md`, 2)
  })

  it('確定は、運び終わったときだけ知らせる', async () => {
    // **運んでいる最中に覚えると、動くたびに `localStorage` を同期で読み書きする**
    const { onReorderCommit } = 置く(三枚, `${ROOT}/c.md`)
    const タブ = screen.getAllByTestId('file-tab')[2]!
    const 帯 = screen.getByTestId('file-tabs')

    fireEvent.pointerDown(タブ, { pointerType: 'mouse', button: 0, clientX: 300 })
    fireEvent.pointerMove(帯, { pointerType: 'mouse', buttons: 1, clientX: 100 })
    expect(onReorderCommit).not.toHaveBeenCalled()

    fireEvent.pointerUp(帯, { pointerType: 'mouse', clientX: 100 })
    await waitFor(() => {
      expect(onReorderCommit).toHaveBeenCalledTimes(1)
    })
  })

  it('掴まずに離しただけでは、確定を知らせない', () => {
    const { onReorderCommit } = 置く(三枚, `${ROOT}/a.md`)
    const タブ = screen.getAllByTestId('file-tab')[0]!
    const 帯 = screen.getByTestId('file-tabs')

    fireEvent.pointerDown(タブ, { pointerType: 'mouse', button: 0, clientX: 100 })
    fireEvent.pointerUp(帯, { pointerType: 'mouse', clientX: 100 })

    expect(onReorderCommit).not.toHaveBeenCalled()
  })

  it('マウスの主ボタン以外では掴まない', () => {
    /*
      **中クリックで新しいタブに開こうとしただけで並びが変わる**のを防ぐ
      （隣の工事が同じ穴を踏んで直している）。
    */
    const { onReorder } = 置く(三枚, `${ROOT}/c.md`)
    const タブ = screen.getAllByTestId('file-tab')[2]!
    const 帯 = screen.getByTestId('file-tabs')

    fireEvent.pointerDown(タブ, { pointerType: 'mouse', button: 1, clientX: 300 })
    fireEvent.pointerMove(帯, { pointerType: 'mouse', buttons: 1, clientX: 100 })
    fireEvent.pointerUp(帯, { pointerType: 'mouse', clientX: 100 })

    expect(onReorder).not.toHaveBeenCalled()
  })

  it('指では、どの押し方でも掴める', async () => {
    // `button` はマウスの話。指とペンは今までどおり
    const { onReorder } = 置く(三枚, `${ROOT}/c.md`)
    const タブ = screen.getAllByTestId('file-tab')[2]!
    const 帯 = screen.getByTestId('file-tabs')

    fireEvent.pointerDown(タブ, { pointerType: 'touch', button: 0, clientX: 300 })
    fireEvent.pointerMove(帯, { pointerType: 'touch', buttons: 1, clientX: 100 })
    fireEvent.pointerUp(帯, { pointerType: 'touch', clientX: 100 })

    await waitFor(() => {
      expect(onReorder).toHaveBeenCalled()
    })
  })
})

describe('帯の手触り', () => {
  const 三枚 = [`${ROOT}/a.md`, `${ROOT}/b.md`, `${ROOT}/c.md`]

  function 寸法を持たせる(帯: HTMLElement, 中身: number, 見える: number, いま = 0) {
    Object.defineProperty(帯, 'scrollWidth', { configurable: true, value: 中身 })
    Object.defineProperty(帯, 'clientWidth', { configurable: true, value: 見える })
    帯.scrollLeft = いま
  }

  it('Tab で入れるのは選んでいる1枚だけで、✕ は Tab の順に入らない', () => {
    置く(三枚, 三枚[1])
    const タブ = screen.getAllByTestId('file-tab')
    expect(タブ.map((t) => t.tabIndex)).toEqual([-1, 0, -1])
    for (const 閉じる of screen.getAllByTestId('file-tab-close')) expect(閉じる.tabIndex).toBe(-1)
  })

  it('焦点のあるタブで Delete を押すと、そのタブを閉じる', async () => {
    const { onClose } = 置く(三枚, 三枚[1])
    screen.getAllByTestId('file-tab')[1]!.focus()
    await userEvent.keyboard('{Delete}')
    expect(onClose).toHaveBeenCalledWith(三枚[1])
    expect(screen.getAllByTestId('file-tab')[1]!.title).toContain('閉じる：Delete')
  })

  it('Backspace でも閉じ、✕ に焦点があっても閉じる', async () => {
    const { onClose } = 置く(三枚, 三枚[1])
    screen.getAllByTestId('file-tab')[1]!.focus()
    await userEvent.keyboard('{Backspace}')
    expect(onClose).toHaveBeenLastCalledWith(三枚[1])
    screen.getAllByTestId('file-tab-close')[2]!.focus()
    await userEvent.keyboard('{Delete}')
    expect(onClose).toHaveBeenLastCalledWith(三枚[2])
    expect(screen.getAllByTestId('file-tab')[0]).toHaveAttribute('aria-keyshortcuts', 'Delete Backspace')
  })

  it('閉じた直後にほかの所へ移した焦点を、奪い返さない', async () => {
    置く(三枚, 三枚[1])
    screen.getAllByTestId('file-tab')[1]!.focus()
    fireEvent.keyDown(screen.getAllByTestId('file-tab')[1]!, { key: 'Backspace' })
    const ほか = screen.getAllByTestId('file-tab-close')[2]!
    ほか.focus()
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
    expect(document.activeElement).toBe(ほか)
  })

  it('運んで離したあと、滑り終わるまで運んだタブの地を残す', async () => {
    置く(三枚, `${ROOT}/a.md`)
    const タブ = screen.getAllByTestId('file-tab')[2]!
    const 器 = タブ.parentElement!
    const 帯 = screen.getByTestId('file-tabs')
    fireEvent.pointerDown(タブ, { pointerType: 'mouse', button: 0, clientX: 300 })
    fireEvent.pointerMove(帯, { pointerType: 'mouse', buttons: 1, clientX: 100 })
    expect(器).toHaveAttribute('data-dragging', 'true')
    fireEvent.pointerUp(帯, { pointerType: 'mouse', clientX: 100 })
    expect(器).not.toHaveAttribute('data-dragging')
    expect(器).toHaveAttribute('data-landing', 'true')
    expect(器.className).toContain('data-[landing=true]:bg-secondary')
    await waitFor(() => expect(器).not.toHaveAttribute('data-landing'))
  })

  it('親が同じ並びで描き直しても、手で送った帯を選んだタブへ引き戻さない', () => {
    const props = { current: 三枚[0]!, root: ROOT, onSelect: vi.fn(), onClose: vi.fn(), onReorder: vi.fn(), onReorderCommit: vi.fn() }
    const { rerender } = render(<FileTabs {...props} tabs={[...三枚]} />)
    const 帯 = screen.getByTestId('file-tabs')
    寸法を持たせる(帯, 600, 200, 0)
    Object.defineProperty(帯, 'getBoundingClientRect', { configurable: true, value: () => ({ left: 0, right: 200, width: 200, top: 0, bottom: 28, height: 28, x: 0, y: 0, toJSON: () => ({}) }) })
    const 器 = screen.getAllByTestId('file-tab')[0]!.parentElement!
    Object.defineProperty(器, 'getBoundingClientRect', { configurable: true, value: () => ({ left: -帯.scrollLeft, right: 100 - 帯.scrollLeft, width: 100, top: 0, bottom: 28, height: 28, x: 0, y: 0, toJSON: () => ({}) }) })
    帯.scrollLeft = 300
    rerender(<FileTabs {...props} tabs={[...三枚]} />)
    expect(帯.scrollLeft).toBe(300)
  })

  it('押して焦点が入ったタブでは、Delete／Backspace で閉じない', () => {
    const { onClose } = 置く(三枚, 三枚[1])
    const タブ = screen.getAllByTestId('file-tab')[1]!
    fireEvent.pointerDown(タブ, { pointerType: 'mouse', button: 0, clientX: 10 })
    タブ.focus()
    fireEvent.keyDown(タブ, { key: 'Backspace' })
    fireEvent.keyDown(タブ, { key: 'Delete' })
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.blur(タブ)
    タブ.focus()
    fireEvent.keyDown(タブ, { key: 'Delete' })
    expect(onClose).toHaveBeenCalledWith(三枚[1])
  })

  it('選んでいるタブを運んで離しても、滑り終わるまで前に出す', async () => {
    置く(三枚, `${ROOT}/c.md`)
    const タブ = screen.getAllByTestId('file-tab')[2]!
    const 器 = タブ.parentElement!
    const 帯 = screen.getByTestId('file-tabs')
    fireEvent.pointerDown(タブ, { pointerType: 'mouse', button: 0, clientX: 300 })
    fireEvent.pointerMove(帯, { pointerType: 'mouse', buttons: 1, clientX: 100 })
    fireEvent.pointerUp(帯, { pointerType: 'mouse', clientX: 100 })
    expect(器).toHaveAttribute('data-landing', 'true')
    expect(器.className).toContain('data-[landing=true]:z-10')
    await act(async () => { await new Promise((done) => setTimeout(done, 250)) })
  })

  it('あふれているときだけ、縦のホイールで横へ送る', () => {
    置く(三枚)
    const 帯 = screen.getByTestId('file-tabs')
    寸法を持たせる(帯, 600, 200)
    const 送った = !fireEvent.wheel(帯, { deltaY: 100 })
    expect(送った).toBe(true)
    expect(帯.scrollLeft).toBe(100)
    寸法を持たせる(帯, 200, 200)
    expect(fireEvent.wheel(帯, { deltaY: 100 })).toBe(true)
    寸法を持たせる(帯, 600, 200, 0)
    expect(fireEvent.wheel(帯, { deltaY: 100, shiftKey: true })).toBe(true)
    expect(fireEvent.wheel(帯, { deltaY: -100 })).toBe(true)
  })

  it('続きがある側だけを印にし、あふれていなければ印を付けない', () => {
    置く(三枚)
    const 帯 = screen.getByTestId('file-tabs')
    寸法を持たせる(帯, 600, 200, 0)
    fireEvent.scroll(帯)
    expect(帯).toHaveAttribute('data-overflow', 'end')
    寸法を持たせる(帯, 600, 200, 150)
    fireEvent.scroll(帯)
    expect(帯).toHaveAttribute('data-overflow', 'both')
    寸法を持たせる(帯, 600, 200, 400)
    fireEvent.scroll(帯)
    expect(帯).toHaveAttribute('data-overflow', 'start')
    寸法を持たせる(帯, 200, 200, 0)
    fireEvent.scroll(帯)
    expect(帯).not.toHaveAttribute('data-overflow')
  })

  it('帯の横スクロールバーは場所を取らない（全体の規則に任せ、帯だけの上書きを持たない）', () => {
    const css = readFileSync(resolve(__dirname, '../../index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(css).toMatch(/(^|\n)\*\s*\{\s*scrollbar-width:\s*none;/)
    expect(css).not.toMatch(/\.file-tabs::-webkit-scrollbar/)
  })
})

describe('未保存の印', () => {
  const 三枚 = [`${ROOT}/a.md`, `${ROOT}/b.md`, `${ROOT}/c.md`]

  it('書きかけのあるタブにだけ点を出し、読み上げ名にも「未保存」と入れる', () => {
    let 書きかけ = new Set([三枚[2]!])
    render(
      <FileTabs tabs={三枚} current={三枚[0]!} root={ROOT} onSelect={vi.fn()} onClose={vi.fn()} onReorder={vi.fn()} onReorderCommit={vi.fn()} unsaved={(p) => 書きかけ.has(p)} />,
    )
    const タブ = screen.getAllByTestId('file-tab')
    expect(タブ.map((t) => t.hasAttribute('data-unsaved'))).toEqual([false, false, true])
    expect(タブ[2]).toHaveAccessibleName('c.md（未保存）')
    expect(タブ[2]!.querySelector('.file-tab-dot')).not.toBeNull()
    書きかけ = new Set([三枚[0]!])
    act(() => { globalThis.dispatchEvent(new Event('agentdashboard:file-edits')) })
    expect(screen.getAllByTestId('file-tab').map((t) => t.hasAttribute('data-unsaved'))).toEqual([true, false, false])
  })
})
