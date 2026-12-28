import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { Terminal as TerminalClass } from '@xterm/xterm'
import { Activity, useLayoutEffect, useRef } from 'react'
import type { IBufferLine, Terminal } from '@xterm/xterm'
import { TERMINAL_GRID, TERMINAL_OPTIONS, TerminalPane } from './TerminalPane'
import { KIND_PTY_OUTPUT, KIND_PTY_SNAPSHOT } from '@/lib/frame'
import { PjtTabScopeProvider } from '@/lib/pjtTabScope'
import { HIDE_SETTLE_MS, hasKeyboard, openKeyboard, useSelecting } from '@/lib/terminalBridge'
import { useWsStore } from '@/stores/ws'
import { getCardNotices } from '@/stores/sessions'
import userEvent from '@testing-library/user-event'

/**
 * WebGL レンダラの取り扱い（テスト計画フェーズ5「TerminalPane」）。
 *
 * GPU コンテキストは、別のタブが GPU を食い潰したときやドライバの再起動で**普通に失われる**。
 * 失ったまま放置すると端末の描画だけが静かに止まり、利用者からは「固まった」ように見える。
 * 落としたら DOM レンダラへ退避して描画を続けることが、ここで守りたい約束。
 *
 * フロー制御の判定そのものは `src/lib/flow.test.ts`、実ブラウザでの発火は E2E が見る。
 */

/** コンテキストロストをテストから起こせる WebGL アドオン。 */
let loseContext: (() => void) | undefined
let disposed = false

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    onContextLoss(handler: () => void) {
      loseContext = handler
    }
    dispose() {
      disposed = true
    }
    // xterm 側から呼ばれる最低限の口
    activate() {}
  },
}))

const CARD = '11111111-2222-3333-4444-555555555555'

/**
 * 描き終わった端末を返す。**待つものは、待つたびに読み直す。**
 *
 * `const term = …__terminal` を先に読んでから `waitFor(() => expect(term)…)` と書くと、
 * **閉じ込めた値は二度と変わらない**ので、待ち合わせではなく「同じ断言を5秒繰り返して
 * 落ちる」だけになる。いま通っているのは `render` が `act` の中で効果を流し切っている
 * からで、**その見張りは何も見ていない**。
 */
async function 描かれた端末(box: HTMLElement): Promise<Terminal> {
  await waitFor(() =>
    expect((box as HTMLElement & { __terminal?: Terminal }).__terminal).toBeDefined(),
  )
  return (box as HTMLElement & { __terminal?: Terminal }).__terminal as Terminal
}

beforeEach(() => {
  loseContext = undefined
  disposed = false
})

afterEach(() => {
  useWsStore.getState().disconnect()
})

describe('TerminalPane', () => {
  it('WebGL を失ったら DOM レンダラへ退避する', async () => {
    render(<TerminalPane cardId={CARD} />)

    const status = screen.getByTestId('terminal-status')
    await waitFor(() => expect(status).toHaveAttribute('data-renderer', 'webgl'))
    expect(loseContext).toBeDefined()

    // GPU コンテキストが失われた
    loseContext?.()

    await waitFor(() => expect(status).toHaveAttribute('data-renderer', 'dom'))
    expect(disposed).toBe(true)
  })

  it('WebGL は、端末が出ている間だけ持つ', async () => {
    const { rerender } = render(<TerminalPane cardId={CARD} shown={false} />)
    const status = screen.getByTestId('terminal-status')
    await 描かれた端末(screen.getByTestId('terminal'))
    expect(status).toHaveAttribute('data-renderer', 'dom')
    expect(loseContext).toBeUndefined()

    rerender(<TerminalPane cardId={CARD} shown />)
    await waitFor(() => expect(status).toHaveAttribute('data-renderer', 'webgl'))

    rerender(<TerminalPane cardId={CARD} shown={false} />)
    await waitFor(() => expect(status).toHaveAttribute('data-renderer', 'dom'))
    expect(disposed).toBe(true)
  })

  it('ほかの所に焦点がある間に作られても、焦点を奪わない', async () => {
    const 欄 = document.createElement('input')
    document.body.append(欄)
    欄.focus()
    render(<TerminalPane cardId={CARD} />)
    await 描かれた端末(screen.getByTestId('terminal'))
    expect(document.activeElement).toBe(欄)
    欄.remove()
  })

  // xterm の既定はブロックで、カーソル位置の文字を塗り潰すため上書きモードに見える。
  // WebGL レンダラのカーソルは canvas 描画なので CSS では戻せない。ここが唯一の指定箇所
  it('カーソルは挿入モードに見えるバーにする', () => {
    expect(TERMINAL_OPTIONS.cursorStyle).toBe('bar')
  })

  // 遡りはサーバのリングバッファとは別物。画面内で遡るぶんを控えめに確保している
  it('xterm 側の遡りは持ったままにする', () => {
    expect(TERMINAL_OPTIONS.scrollback).toBe(5000)
  })
})

/**
 * 格子の固定（設計§2・§4-1）。
 *
 * **入れ物の寸法から桁行を決めるのをやめた**ので、見ている端末によって形が変わらない。
 * jsdom はレイアウトを持たず要素の大きさが常に 0 なので、**入れ物から決めていれば
 * この値にはならない**——ここが「決めていない」ことの担保になる。
 */
describe('TerminalPane の格子', () => {
  it('文字の大きさの初期値は 10px であること（実際の値は入れ物の幅から決まる）', () => {
    // 実機で読めなければ戻す。**動かすのはこの数字1つ**（設定にはしない）。
    // 狭い入れ物ではここから下がる（「TerminalPane の文字サイズ」で見る）
    expect(TERMINAL_OPTIONS.fontSize).toBe(10)
  })

  it('格子の初期値は 120桁・40行であること（以降は入れ物から決まる）', () => {
    // 録画・画面のゴールデン・CLI の `session screen` の既定と揃える初期値。
    // 行数は表示中に入れ物の高さへ追従する（列は常に 120）
    expect(TERMINAL_GRID).toEqual({ cols: 120, rows: 40 })
  })

  it('描いた端末は 120桁で、行数は入れ物の高さから決まること', async () => {
    const { container } = render(<TerminalPane cardId={CARD} />)
    const pane = container.querySelector('[data-testid="terminal"]') as HTMLElement
    // **待つものはコールバックの中で読む。** 外で `const` に閉じ込めると、値は
    // 二度と変わらないので「同じ断言を5秒繰り返して落ちる」だけになる
    const 端末 = await 描かれた端末(pane)

    // 列は全画面で 120（利用者の決定）。行数は入れ物の高さに追従するので固定値にしない
    expect(端末.cols).toBe(120)
    expect(端末.rows).toBeGreaterThanOrEqual(1)
    // 観測口と実体がずれていないこと（画面と端末の対）
    expect(Number(pane.dataset.rows)).toBe(端末.rows)
  })

  it('購読の1通目は 120桁で、行数は測った値であること（測れない環境では既定40）', async () => {
    // **ここが 80×24 だと、開いた瞬間に CLI がその大きさで描く。** 実測でそうなっていた
    // （タブを切り替えるまで 80桁のままだった）。
    // 1枚だけの画面は「文書で最初に現れた1枚」として操作中になるので、
    // rows は**購読の時点の `term.rows`**（測れていれば測った行数、測れなければ 40）。
    // 2026-12-01 のレビューで、購読より先に行数を決める順序へ変えた
    let asked: { cols: number; rows: number } | undefined
    const original = useWsStore.getState().subscribeTerminal
    // **戻すのは `finally` で。** 描く途中で落ちると偽物が残り、以後のテストが
    // **何も届かない購読**を掴んだまま走る——1件の失敗が連鎖に化ける
    let 端末: Terminal | undefined
    try {
      useWsStore.setState({
        subscribeTerminal: (_cardId, cols, rows) => {
          asked = { cols, rows }
          return () => {}
        },
      })
      const { container } = render(<TerminalPane cardId={CARD} />)
      const pane = container.querySelector('[data-testid="terminal"]') as HTMLElement
      端末 = await 描かれた端末(pane)
    } finally {
      useWsStore.setState({ subscribeTerminal: original })
    }

    await waitFor(() => expect(asked).toBeDefined())
    expect(asked!.cols).toBe(120)
    // **「1以上」ではなく、端末がそのとき持っている行数と一致**を見る（以前は 40 でも通った）
    expect(asked!.rows).toBe(端末!.rows)
  })

  it('入れ物の大きさを見張ること（大きさで文字と行を決め直すため）', async () => {
    // 大きさで文字と行を決めるので、見張りは要る。**張り忘れていないこと**を見る
    const observed: Element[] = []
    let disconnected = 0
    const original = globalThis.ResizeObserver
    // **戻すのは `finally` で**（上と同じ理由）。無効化された見張りが残ると、
    // 以後のテストは大きさの変化を一度も受け取らないまま走る
    try {
      globalThis.ResizeObserver = class {
        constructor(_callback: ResizeObserverCallback) {}
        observe(element: Element) {
          observed.push(element)
        }
        unobserve() {}
        disconnect() {
          disconnected += 1
        }
      } as unknown as typeof ResizeObserver

      const { container, unmount } = render(<TerminalPane cardId={CARD} />)
      const pane = container.querySelector('[data-testid="terminal"]') as HTMLElement
      await 描かれた端末(pane)

      // 対：何も見張っていない、では通らない
      expect(observed.length).toBeGreaterThan(0)
      expect(observed).toContain(pane)

      unmount()
      expect(disconnected).toBeGreaterThan(0)
    } finally {
      globalThis.ResizeObserver = original
    }
  })
})

/**
 * 入れ物を「窓」にする（設計§3）。
 *
 * 桁は 120 のまま、**文字の大きさを縮めて入れ物に収める**（利用者の決定）。
 * 縦は切り落とす。切り落とすのは常に上側（読みたいものは必ず下にある）。
 *
 * jsdom は CSS を読まないので、Tailwind のクラス名では効き目も綴り違いも捕まえられない。
 * だから指定は素のスタイルで書いてあり、ここではその値を直接読む。
 */
describe('TerminalPane の窓', () => {
  function pane() {
    const { container } = render(<TerminalPane cardId={CARD} />)
    return container.querySelector('[data-testid="terminal"]') as HTMLElement
  }

  it('横へはみ出さないこと（文字の大きさで収める）', () => {
    expect(pane().style.overflowX).toBe('hidden')
  })

  it('横スクロールを出さないので、格子を minWidth で押し広げていないこと', () => {
    // 対：「バーを消しただけで中身が欠ける」を防ぐのは E2E（120桁がバッファにある）。
    // 単体では、`max-content` が残っていると文字を縮めても格子が容器より広いまま
    // になってバーが出るので、**その指定が無いこと**を見る
    expect(pane().style.minWidth).toBe('')
  })

  it('縦へはみ出したぶんは切り落とすこと', () => {
    expect(pane().style.overflowY).toBe('hidden')
  })

  it('格子を下端へ貼り付けること', () => {
    // 上下が逆だと、読みたい末尾（選択肢・プロンプト）のほうが切り落とされる
    const box = pane()
    expect(box.style.display).toBe('grid')
    expect(box.style.alignContent).toBe('end')
  })

  it('minWidth で押し広げないこと（外した）', async () => {
    // 縮んだときの症状は「右端が消える」ではなく**「行が折り返す」**なので、
    // TUI の描画が壊れたように見える。原因が CSS だと気づくまでが遠い。
    // `max-content` を残すと、文字を縮めても格子が容器より広いままになる
    const box = pane()
    await waitFor(() =>
      expect((box as HTMLElement & { __terminal?: Terminal }).__terminal).toBeDefined(),
    )
    const grid = box.querySelector('.xterm') as HTMLElement
    expect(grid.style.minWidth).toBe('')
  })

})

/**
 * 指の出来事を1つ起こす。**焦点の検査（上の describe）からも使う**ので、
 * どちらか一方の中に閉じ込めない。
 */
function touch(target: HTMLElement, type: string, points: { x: number; y: number }[]) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'touches', {
    value: points.map((point) => ({ clientX: point.x, clientY: point.y })),
  })
  target.dispatchEvent(event)
  return event
}

/**
 * 焦点をいつ渡すか（設計§14-3・§14-9）。
 *
 * 格子より入れ物が大きいと、上に地の色の余白ができる（設計§3-4）。**見た目は端末の
 * 一部**なので普通に押されるが、そこは `.xterm` の外なので xterm は拾わない——
 * だから入れ物の側で渡している。
 *
 * **ただしタッチは別。** `pointerdown` はタップとなぞりを区別しないので、そのまま
 * 渡すと**遡ろうとなぞるたびにソフトキーボードが出る**（実測で再現した回帰）。
 * タッチは離すまで待ち、**触った場所を見てから**決める（設計§13。担保は
 * 「TerminalPane の触った場所」）。
 */
describe('TerminalPane の焦点', () => {
  async function 端末(container: HTMLElement) {
    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const term = await 描かれた端末(box)
    return { box, term, focus: vi.spyOn(term, 'focus') }
  }

  it('マウスで押したときは焦点を渡すこと', async () => {
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { box, focus } = await 端末(container)

    fireEvent.pointerDown(box, { pointerType: 'mouse', button: 0 })

    expect(focus).toHaveBeenCalled()
  })

  it('主ボタン以外では渡さないこと', async () => {
    // 右クリックで焦点が動くと、打ちかけの文がある入力欄から奪うことになる
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { box, focus } = await 端末(container)

    fireEvent.pointerDown(box, { pointerType: 'mouse', button: 2 })

    expect(focus).not.toHaveBeenCalled()
  })

  it('指でなぞったときは渡さないこと', async () => {
    // **これが回帰の本体。** 渡すとスマホでソフトキーボードが出て、画面が半分隠れる
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { box, term, focus } = await 端末(container)
    // 過去へ遡る余地がある＝握れる状態にする
    vi.spyOn(term.buffer.active, 'viewportY', 'get').mockReturnValue(50)
    vi.spyOn(term.buffer.active, 'baseY', 'get').mockReturnValue(100)

    fireEvent.pointerDown(box, { pointerType: 'touch', button: 0 })
    touch(box, 'touchstart', [{ x: 0, y: 0 }])
    touch(box, 'touchmove', [{ x: 0, y: 60 }])
    touch(box, 'touchend', [])

    expect(focus).not.toHaveBeenCalled()
  })

  it('入力欄の外をタップしても渡さないこと', async () => {
    // ログの部分を押しただけで焦点が来ると、**カーソルが出てキーボードも開く**
    // ——読んでいるだけのときに画面が半分隠れる（設計§13）。
    // **入力欄を押したときに渡ること**は「TerminalPane の触った場所」が見張る
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { box, term } = await 端末(container)
    // マウント時の初期フォーカスは数えない。**タップのぶんだけを見る**
    const focus = vi.spyOn(term, 'focus')

    fireEvent.pointerDown(box, { pointerType: 'touch', button: 0 })
    touch(box, 'touchstart', [{ x: 0, y: 0 }])
    touch(box, 'touchend', [])

    expect(focus).not.toHaveBeenCalled()
  })
})

describe('TerminalPane のタッチ', () => {
  it('touchmove は passive でない購読にすること', () => {
    // **既定（passive）では `preventDefault()` が効かない**ので、なぞりを握れない。
    // DOM からは読めない指定なので、購読のされ方そのものを覗く。
    //
    // 端末の要素は描いている最中に作られるので、**先に prototype を覗いておく**
    // （出来上がってから張り直させることはできない——`cardId` が同じなら効果は再実行されない）
    const calls: { target: EventTarget; type: string; options: unknown }[] = []
    const original = HTMLElement.prototype.addEventListener
    const spy = vi
      .spyOn(HTMLElement.prototype, 'addEventListener')
      .mockImplementation(function (
        this: HTMLElement,
        type: string,
        listener: never,
        options: never,
      ) {
        calls.push({ target: this, type, options })
        return original.call(this, type, listener, options)
      } as never)

    const { container } = render(<TerminalPane cardId={CARD} />)
    spy.mockRestore()

    const pane = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const move = calls.find((call) => call.target === pane && call.type === 'touchmove')
    expect(move).toBeDefined()
    expect(move?.options).toMatchObject({ passive: false })
  })

  it('縦のパンをブラウザから取り上げること', () => {
    // **見た目ではなく、握れるかどうかを決める指定**（設計§3）。
    // 未指定だと1回目に握っても3回目から `cancelable` が落ちる。
    // 横は残すので `none` ではなく `pan-x`
    const { container } = render(<TerminalPane cardId={CARD} />)
    const pane = container.querySelector('[data-testid="terminal"]') as HTMLElement
    expect(pane.style.touchAction).toBe('pan-x')
  })

  it('セルの高さを .xterm-screen から引くこと', async () => {
    // `.xterm` や外側の入れ物を使うと、**格子より入れ物が大きいぶんの余白**が混ざる
    // （設計§3-4。窓は格子より広くなりうる）
    const { container } = render(<TerminalPane cardId={CARD} />)
    const pane = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const term = await 描かれた端末(pane)

    const screen = pane.querySelector('.xterm-screen') as HTMLElement
    expect(screen).not.toBeNull()
    // jsdom は寸法を持たないので、実際の値を差し込んでから遡らせる
    Object.defineProperty(screen, 'clientHeight', { value: 15 * term.rows })
    const scrolled: number[] = []
    vi.spyOn(term!, 'scrollLines').mockImplementation((lines: number) => {
      scrolled.push(lines)
    })
    vi.spyOn(term!.buffer.active, 'viewportY', 'get').mockReturnValue(50)
    vi.spyOn(term!.buffer.active, 'baseY', 'get').mockReturnValue(100)

    touch(pane, 'touchstart', [{ x: 0, y: 0 }])
    touch(pane, 'touchmove', [{ x: 0, y: 60 }])
    // 60px ÷ 15px = 4行。指を下へ動かしたので過去（負）へ
    expect(scrolled).toEqual([-4])
  })

  it('握ったときだけ既定の動きを止めること', async () => {
    const { container } = render(<TerminalPane cardId={CARD} />)
    const pane = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const term = await 描かれた端末(pane)

    // 下端に居るので、未来（上へなぞる）へは行けない
    vi.spyOn(term!.buffer.active, 'viewportY', 'get').mockReturnValue(100)
    vi.spyOn(term!.buffer.active, 'baseY', 'get').mockReturnValue(100)

    touch(pane, 'touchstart', [{ x: 0, y: 100 }])
    const blocked = touch(pane, 'touchmove', [{ x: 0, y: 40 }])
    expect(blocked.defaultPrevented).toBe(false)

    // 過去へは行けるので、そちらは握る
    touch(pane, 'touchend', [])
    touch(pane, 'touchstart', [{ x: 0, y: 0 }])
    const grabbed = touch(pane, 'touchmove', [{ x: 0, y: 60 }])
    expect(grabbed.defaultPrevented).toBe(true)
  })

  it('既定ではタッチの数字を出さないこと', async () => {
    // 実機から読む口（`?touchdebug=1`）は**普段の画面を1ピクセルも変えない**。
    // 入れ物だけは常に置いてあるので、「空であること」で見る（`empty:hidden`）
    render(<TerminalPane cardId={CARD} />)
    const readout = screen.getByTestId('terminal-touch-debug')
    await waitFor(() => expect(screen.getByTestId('terminal')).toBeInTheDocument())
    fireEvent.touchStart(screen.getByTestId('terminal'), {
      touches: [{ clientX: 10, clientY: 10 }],
    })
    expect(readout.textContent).toBe('')
  })

  it('端末を捨てるときに購読を外すこと', async () => {
    const { container, unmount } = render(<TerminalPane cardId={CARD} />)
    const pane = container.querySelector('[data-testid="terminal"]') as HTMLElement
    await waitFor(() =>
      expect((pane as HTMLElement & { __terminal?: Terminal }).__terminal).toBeDefined(),
    )
    const removed: string[] = []
    vi.spyOn(pane, 'removeEventListener').mockImplementation((type: string) => {
      removed.push(type)
    })

    unmount()

    expect(removed).toEqual(
      expect.arrayContaining(['touchstart', 'touchmove', 'touchend', 'touchcancel']),
    )
  })
})

/**
 * 作り直されたときの遡り位置（テスト計画フェーズ3「遡り位置の保持」・設計§9）。
 *
 * リモートの全画面フレームは `term.reset()` を伴うので、遡って読んでいる最中に来ると
 * 下端へ飛ぶ。スマホではソフトキーボードの開閉や向きの変更で画面の大きさが変わり、
 * そのたびに全画面フレームが届くので**実際に踏む**。
 */
describe('TerminalPane の遡り位置', () => {
  const PAYLOAD = new TextEncoder().encode('x')

  /**
   * 端末を描いて、サーバからのフレームを流し込む口を返す。
   *
   * `TerminalPane` は `useWsStore.getState().subscribeTerminal(...)` で受け取り口を
   * 渡すだけなので、ストアを差し替えればその口をこちらで掴める。**描き終えたら
   * すぐ戻す**——偽物を残すと、以後のテストが本物の購読を通らなくなる。
   */
  async function renderPane() {
    let deliver: ((kind: number, payload: Uint8Array) => void) | undefined
    const original = useWsStore.getState().subscribeTerminal
    // **戻すのは `finally` で。** 描く途中で落ちると偽物が残り、以後のテストが
    // 本物の購読を通らなくなる
    let container: HTMLElement
    try {
      useWsStore.setState({
        subscribeTerminal: (_cardId, _cols, _rows, listener) => {
          deliver = listener
          return () => {}
        },
      })
      container = render(<TerminalPane cardId={CARD} />).container
    } finally {
      useWsStore.setState({ subscribeTerminal: original })
    }

    const pane = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const term = await 描かれた端末(pane)
    expect(deliver).toBeDefined()
    return { term, deliver: deliver as NonNullable<typeof deliver> }
  }

  /**
   * 「いま N 行ぶん遡っている」状態を作る。
   *
   * **作り直しで遡っていた位置が消えることまで真似る。** これが要点で、控えるのが
   * `term.reset()` の**あと**の実装だと、読む値が 0 になって復元しなくなる——
   * つまりこの仕掛けが「前に控えているか」を実際に測っている。
   *
   * 本物の `reset()` は呼ばない。ここで確かめたいのは控える順序であって、
   * バッファが本当に空になることではない（呼ぶと `buffer.active` ごと入れ替わり、
   * 差し込んだ値が効かなくなる）。
   */
  function scrolledBack(term: Terminal, distance: number) {
    const bottom = 200
    let position = { viewportY: bottom - distance, baseY: bottom }
    vi.spyOn(term.buffer.active, 'viewportY', 'get').mockImplementation(
      () => position.viewportY,
    )
    vi.spyOn(term.buffer.active, 'baseY', 'get').mockImplementation(() => position.baseY)
    const reset = vi.spyOn(term, 'reset').mockImplementation(() => {
      position = { viewportY: 0, baseY: 0 }
    })
    const scrolled: number[] = []
    vi.spyOn(term, 'scrollLines').mockImplementation((lines: number) => {
      scrolled.push(lines)
    })
    return { scrolled, reset }
  }

  it('作り直しの前に、遡っていた位置を控えること', async () => {
    const { term, deliver } = await renderPane()
    const { scrolled } = scrolledBack(term, 50)

    deliver(KIND_PTY_SNAPSHOT, PAYLOAD)

    // 50行ぶん遡っていたので、書き直したあと同じだけ戻る
    await waitFor(() => expect(scrolled).toEqual([-50]))
  })

  it('戻すのは書き終えたコールバックの中であること', async () => {
    const { term, deliver } = await renderPane()
    const { scrolled } = scrolledBack(term, 50)

    deliver(KIND_PTY_SNAPSHOT, PAYLOAD)

    // `term.write` は非同期。呼んだ直後にはまだバッファが作り直されていないので、
    // ここで戻すと**作り直される前の画面**を掴んで飛ぶ
    expect(scrolled).toEqual([])
    await waitFor(() => expect(scrolled).toEqual([-50]))
  })

  it('下端に居たときは何もしないこと', async () => {
    const { term, deliver } = await renderPane()
    const { scrolled, reset } = scrolledBack(term, 0)

    deliver(KIND_PTY_SNAPSHOT, PAYLOAD)

    // 作り直し自体は起きる。起きたうえで戻さない、が「ふだんの見え方を変えない」
    await waitFor(() => expect(reset).toHaveBeenCalled())
    expect(scrolled).toEqual([])
  })

  it('差分のフレームでは作り直しも復元もしないこと', async () => {
    const { term, deliver } = await renderPane()
    const { scrolled, reset } = scrolledBack(term, 50)

    deliver(KIND_PTY_OUTPUT, PAYLOAD)

    // 差分は書き足すだけ。ここで戻すと、遡っていない人まで毎フレーム動かすことになる
    await waitFor(() => expect(term.buffer.active).toBeDefined())
    expect(reset).not.toHaveBeenCalled()
    expect(scrolled).toEqual([])
  })
})

/**
 * 触った場所で入力可能を入り／抜けする（設計§13）。
 *
 * **ここは測る側の担保である。** 「入力欄が何行目にあるか」を決めるのは純関数
 * （`lib/keys.ts` の `inputBoxRows`）で、そちらは実物のゴールデン15枚で見張ってある。
 * こちらが確かめるのは、**触った高さを行に直す計算と、その行をどう使うか**の2つ。
 *
 * # jsdom は寸法を持たない
 *
 * だから `.xterm-screen` の高さと位置を差し込んでから触らせる。差し込まずに書くと
 * 行はいつも `null` になり、**何を壊しても緑のまま**になる（`lib/reorder.ts` と
 * `lib/useReorder.ts` を分けてあるのと同じ理由）。
 */
describe('TerminalPane の触った場所', () => {
  /** 1行の高さ（px）。差し込む値で、実測値ではない。 */
  const CELL = 15
  /** 枠を 30〜32 行目に置いた画面。31行目が打つところ。 */
  const 枠のある画面 = [
    ...Array.from({ length: 30 }, (_, i) => `ログ${i}`),
    '─'.repeat(60),
    '❯ ',
    '─'.repeat(60),
  ]

  /** その行の真ん中の高さ。 */
  function 行の高さ(row: number, 上端 = 0): number {
    return 上端 + row * CELL + CELL / 2
  }

  async function 端末と隠し欄(container: HTMLElement) {
    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const term = await 描かれた端末(box)
    return { box, term, helper: term.textarea as HTMLTextAreaElement }
  }

  /** 可視領域を、この行の並びに見せかける。 */
  function 画面を(term: Terminal, rows: string[]) {
    vi.spyOn(term.buffer.active, 'getLine').mockImplementation(
      (y: number) =>
        ({
          translateToString: () => rows[y] ?? '',
          isWrapped: false,
        }) as unknown as IBufferLine,
    )
  }

  /** `.xterm-screen` の高さと位置を差し込む。**jsdom はどちらも 0 を返す。** */
  function 寸法を(box: HTMLElement, term: Terminal, 上端 = 0) {
    const screen = box.querySelector('.xterm-screen') as HTMLElement
    Object.defineProperty(screen, 'clientHeight', {
      value: CELL * term.rows,
      configurable: true,
    })
    vi.spyOn(screen, 'getBoundingClientRect').mockReturnValue({
      top: 上端,
    } as DOMRect)
    return screen
  }

  /** 打てる状態から始める（外れたことを見たいので、先に入れておく）。 */
  function 入力可能にしておく(helper: HTMLTextAreaElement) {
    helper.focus()
    helper.inputMode = 'text'
  }

  it('入力欄の枠をタップしたら、入力可能にすること', async () => {
    // **これが問題1の受け皿。** 入力欄そのものを押しても何も起きなかった
    // （利用者の観測・2026-09-05）
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { box, term, helper } = await 端末と隠し欄(container)
    画面を(term, 枠のある画面)
    寸法を(box, term)
    const focus = vi.spyOn(helper, 'focus')

    touch(box, 'touchstart', [{ x: 0, y: 行の高さ(31) }])
    touch(box, 'touchend', [])

    expect(helper.inputMode).toBe('text')
    expect(focus).toHaveBeenCalled()
  })

  it('枠の罫線そのものを押しても入れること', async () => {
    // 中身だけを的にすると**1行（10px 前後）しか無く、指では狙えない**。
    // 範囲の端を切り詰める壊し方は、ここでだけ落ちる
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { box, term, helper } = await 端末と隠し欄(container)
    画面を(term, 枠のある画面)
    寸法を(box, term)

    touch(box, 'touchstart', [{ x: 0, y: 行の高さ(30) }])
    touch(box, 'touchend', [])

    expect(helper.inputMode).toBe('text')
  })

  it('入るときは、既定の動きを止めないこと', async () => {
    // **ここが問題2の本体。** 止めると**焦点の移し替えごと止まる**ので、本アプリの
    // 入力欄が焦点を持ったままになり、ブラウザがそれを画面内へ引き戻す。
    // 加えて、iOS が「利用者の操作の中の focus」と認めるかに余計な変数を持ち込まない
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { box, term } = await 端末と隠し欄(container)
    画面を(term, 枠のある画面)
    寸法を(box, term)

    touch(box, 'touchstart', [{ x: 0, y: 行の高さ(31) }])
    const end = touch(box, 'touchend', [])

    expect(end.defaultPrevented).toBe(false)
  })

  it('枠の外をタップしたら、入力可能を抜けること', async () => {
    // **常に入る実装でも上のテストは通る。** 否定側を対で置く
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { box, term, helper } = await 端末と隠し欄(container)
    画面を(term, 枠のある画面)
    寸法を(box, term)
    入力可能にしておく(helper)
    const blur = vi.spyOn(helper, 'blur')

    touch(box, 'touchstart', [{ x: 0, y: 行の高さ(5) }])
    const end = touch(box, 'touchend', [])

    expect(blur).toHaveBeenCalled()
    expect(helper.inputMode).toBe('none')
    // 抜けるときは止める。**止めないと互換マウスイベントが焦点を渡し直す**
    expect(end.defaultPrevented).toBe(true)
  })

  it('本アプリの入力欄に焦点があっても、外すこと', async () => {
    // **これが利用者の言う「関係ない所をタップして入力欄に飛ぶのはおかしい」。**
    // 端末の隠し欄を塞ぐだけでは、焦点は入力欄に残ったままで画面が引き戻される
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { box, term } = await 端末と隠し欄(container)
    画面を(term, 枠のある画面)
    寸法を(box, term)
    const 入力欄 = document.createElement('textarea')
    document.body.appendChild(入力欄)
    入力欄.focus()
    expect(document.activeElement).toBe(入力欄)

    touch(box, 'touchstart', [{ x: 0, y: 行の高さ(5) }])
    touch(box, 'touchend', [])

    expect(document.activeElement).not.toBe(入力欄)
    入力欄.remove()
  })

  it('なぞったときは、焦点を動かさないこと', async () => {
    // 利用者が求めたのは「**タップ**したら抜ける」であって、遡って読む操作で
    // 打ちかけの文から焦点を奪う話ではない
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { box, term, helper } = await 端末と隠し欄(container)
    画面を(term, 枠のある画面)
    寸法を(box, term)
    // 過去へ遡る余地がある＝握れる状態にする
    vi.spyOn(term.buffer.active, 'viewportY', 'get').mockReturnValue(50)
    vi.spyOn(term.buffer.active, 'baseY', 'get').mockReturnValue(100)
    入力可能にしておく(helper)
    const blur = vi.spyOn(helper, 'blur')

    touch(box, 'touchstart', [{ x: 0, y: 行の高さ(31) }])
    touch(box, 'touchmove', [{ x: 0, y: 行の高さ(31) + 60 }])
    const end = touch(box, 'touchend', [])

    expect(blur).not.toHaveBeenCalled()
    expect(helper.inputMode).toBe('text')
    expect(end.defaultPrevented).toBe(true)
  })

  it('行は .xterm-screen の上端から数えること', async () => {
    // 格子は下端へ貼り付けてあり、**上が切り落とされる**（設計§3-4）ので、上端は
    // 負になりうる。0 と決め打つと、切り落とされている日だけ何行もずれる
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { box, term, helper } = await 端末と隠し欄(container)
    画面を(term, 枠のある画面)
    寸法を(box, term, -100)

    touch(box, 'touchstart', [{ x: 0, y: 行の高さ(31, -100) }])
    touch(box, 'touchend', [])

    expect(helper.inputMode).toBe('text')
  })

  it('枠の無い画面では、カーソルの行だけが入口になること', async () => {
    // 枠を出さない画面（起動直後・全画面の TUI）でも、打つ道を失わせない
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { box, term, helper } = await 端末と隠し欄(container)
    画面を(term, ['ログ', 'ログ', 'ログ'])
    寸法を(box, term)
    vi.spyOn(term.buffer.active, 'cursorY', 'get').mockReturnValue(7)

    touch(box, 'touchstart', [{ x: 0, y: 行の高さ(8) }])
    touch(box, 'touchend', [])
    expect(helper.inputMode).toBe('none')

    touch(box, 'touchstart', [{ x: 0, y: 行の高さ(7) }])
    touch(box, 'touchend', [])
    expect(helper.inputMode).toBe('text')
  })

  it('格子の外を触っても、入力可能にしないこと', async () => {
    // 格子より入れ物が大きいと、**上下に地の色の余白ができる**（設計§3-4）。見た目は
    // 端末の一部なので普通に押されるが、そこはどの行でもない。1行の高さが読めない間
    // （隠れている・描き終わる前）も同じ扱いで、**迷ったら入らない**——入力可能を
    // 余計に与えるのが、直そうとしている症状そのものだった
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { box, term, helper } = await 端末と隠し欄(container)
    画面を(term, 枠のある画面)
    寸法を(box, term)

    for (const y of [-20, 行の高さ(term.rows + 1)]) {
      touch(box, 'touchstart', [{ x: 0, y }])
      touch(box, 'touchend', [])
      expect(helper.inputMode).toBe('none')
    }

    // 高さが読めない間（`clientHeight` が 0）も同じ
    Object.defineProperty(box.querySelector('.xterm-screen') as HTMLElement, 'clientHeight', {
      value: 0,
      configurable: true,
    })
    touch(box, 'touchstart', [{ x: 0, y: 行の高さ(31) }])
    touch(box, 'touchend', [])

    expect(helper.inputMode).toBe('none')
  })
})

/**
 * ソフトキーボードを出す道（設計§12・§13）。
 *
 * 道は2つある——**入力欄の枠をタップする**（上の describe が見張る）のと、
 * **「キーボード」ボタンを押す**（こちら）。押した道は橋（`lib/terminalBridge.ts`）を
 * 通って端末へ届く。**入力欄が見えていない場面の逃げ道**として残してある。
 *
 * **「キーボードが実際に出るか」はここでは見られない。** 決めているのはブラウザなので、
 * 確かめられるのは**隠しテキストエリアの指定**までである。
 */
describe('TerminalPane のキーボード', () => {
  async function 端末と隠し欄(container: HTMLElement) {
    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const term = await 描かれた端末(box)
    return { box, term, helper: term.textarea as HTMLTextAreaElement }
  }

  it('既定では塞いでいること', async () => {
    // **これが要件そのもの。** 起こした直後にキーボードは出ない
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { helper } = await 端末と隠し欄(container)

    expect(helper.inputMode).toBe('none')
  })

  it('入力欄の外をタップしたら、互換マウスイベントを止めること', async () => {
    // **止めないと、`touchend` のあとにブラウザが `pointerdown`（mouse）を撃ち、
    // マウスの経路から焦点が渡ってしまう**——タッチで渡さないようにした意味が消える。
    // **E2E が実際にこれを捕まえた**（実装したつもりで、回り込まれていた）
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { box } = await 端末と隠し欄(container)

    touch(box, 'touchstart', [{ x: 0, y: 0 }])
    const end = touch(box, 'touchend', [])

    expect(end.defaultPrevented).toBe(true)
  })

  it('入力欄の外をタップしたら塞いだままであること', async () => {
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { box, helper } = await 端末と隠し欄(container)

    fireEvent.pointerDown(box, { pointerType: 'touch', button: 0 })
    touch(box, 'touchstart', [{ x: 0, y: 0 }])
    touch(box, 'touchend', [])

    expect(helper.inputMode).toBe('none')
  })

  it('頼まれたら開くこと', async () => {
    // 押した操作の中から呼ばれる道。**外して・当てて・戻す**で1組
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { helper } = await 端末と隠し欄(container)
    const blur = vi.spyOn(helper, 'blur')
    const focus = vi.spyOn(helper, 'focus')

    openKeyboard(CARD)

    expect(helper.inputMode).toBe('text')
    // **iOS は焦点が当たったままの変更を読まない。** 入れ直しが要る
    expect(blur).toHaveBeenCalled()
    expect(focus).toHaveBeenCalled()
  })

  it('焦点が外れたら塞ぎ直すこと', async () => {
    // 戻さないと、次に端末をタップしただけで開いてしまい**元の問題に戻る**
    const { container } = render(<TerminalPane cardId={CARD} />)
    const { helper } = await 端末と隠し欄(container)
    openKeyboard(CARD)
    expect(helper.inputMode).toBe('text')

    fireEvent.blur(helper)

    expect(helper.inputMode).toBe('none')
  })

  it('端末を捨てたら、開く手も片付くこと', async () => {
    // 残すと、消えた端末を触り続ける
    const { unmount } = render(<TerminalPane cardId={CARD} />)
    await waitFor(() => expect(hasKeyboard(CARD)).toBe(true))

    unmount()

    expect(hasKeyboard(CARD)).toBe(false)
  })
})

/**
 * 文字を、その場で選ぶ（イシュー「スマホでターミナルの文字をコピーできない」設計§9）。
 *
 * # ここには「選ぶコード」の担保が無い。それが正解である
 *
 * 選ぶのは**ブラウザ**で、こちらは場を整えるだけになった。したがって見張るのは
 * 次の2つで、どちらも「選べること」そのものではない。
 *
 * 1. **場が整っているか**——触る端末で DOM レンダラを使い、`user-select` を解いたか
 * 2. **邪魔をしていないか**——選んでいる最中のタップで、選択を捨てにいかないか
 *
 * # ここでは確かめられないもの
 *
 * **OS の長押し選択そのもの。** ハンドルもコピーのメニューもブラウザの外側が描くので、
 * jsdom にも chromium にも存在しない。**2度作って2度捨てた機能なので、実機で人が
 * 指で確かめるまで「できた」と言わないこと**（テスト計画フェーズ9）。
 */
describe('TerminalPane の文字選択', () => {
  const COARSE = '(pointer: coarse) and (hover: none)'

  /**
   * 触り方を差し込む。**`matches` は getter にする**（`lib/pointer.test.ts` から写し）。
   *
   * **`addListener` / `removeListener` も持たせる。** 廃止された古い口だが、xterm が
   * 画素密度を見張るのに**いまも呼ぶ**——落とすと端末が生まれた瞬間に例外で止まり、
   * 「選択の判定が壊れた」ように見える（実測）。
   */
  function 触り方(coarse: boolean) {
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() {
        return query === COARSE ? coarse : false
      },
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }))
  }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('触る端末では、WebGL を載せないこと', async () => {
    // **これが要件の根**。canvas に描くと DOM に文字が残らず、OS の選択が付く先が無い
    触り方(true)

    render(<TerminalPane cardId={CARD} />)

    const status = screen.getByTestId('terminal-status')
    await waitFor(() => expect(status).toHaveAttribute('data-renderer', 'dom'))
    // 載せていれば `onContextLoss` が呼ばれて handler が入る。**入らないことで載せて
    // いないと言える**——ラベルだけ見ると、載せたうえで嘘のラベルを出す実装が通る
    expect(loseContext).toBeUndefined()
  })

  it('触る端末では、文字を選べるようにすること', async () => {
    // レンダラを変えても `user-select: none` のままなら、選ぶ対象はあるのに選べない
    触り方(true)

    const { container } = render(<TerminalPane cardId={CARD} />)

    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    await 描かれた端末(box)
    expect(box.classList.contains('terminal-selectable')).toBe(true)
  })

  it('PC では WebGL のままで、選べるようにもしないこと', async () => {
    // **否定側を対で置く。** 常に DOM レンダラにする実装でも、上の2本だけなら通る。
    // PC には xterm 自身のマウス選択があり、両方を生かすと二重に選ばれる
    触り方(false)

    const { container } = render(<TerminalPane cardId={CARD} />)

    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    await 描かれた端末(box)
    const status = screen.getByTestId('terminal-status')
    await waitFor(() => expect(status).toHaveAttribute('data-renderer', 'webgl'))
    expect(box.classList.contains('terminal-selectable')).toBe(false)
  })

  /** 端末の中の文字が選ばれている、という状態を作る。 */
  function 選んでおく(box: HTMLElement, 中身 = '選ばれている文字') {
    const 文字 = document.createElement('div')
    文字.textContent = 中身
    box.appendChild(文字)
    const 範囲 = document.createRange()
    範囲.selectNodeContents(文字)
    const 選択 = document.getSelection()
    選択?.removeAllRanges()
    選択?.addRange(範囲)
    return 文字
  }

  it('いま選ばれたのなら、入力可能を抜けないこと', async () => {
    // **長押しで選ぶと、指を離した瞬間にもタップとして届く。** そのまま進むと
    // 焦点を外しにいき、**選んだそばから選択が消える**
    触り方(true)
    const { container } = render(<TerminalPane cardId={CARD} />)
    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const term = await 描かれた端末(box)
    const helper = term.textarea as HTMLTextAreaElement
    helper.focus()
    helper.inputMode = 'text'
    const blur = vi.spyOn(helper, 'blur')

    touch(box, 'touchstart', [{ x: 0, y: 10 }])
    // **指を置いたあとに選ばれる**のが長押しの形。置く前から選ばれていたのとは別物
    選んでおく(box)
    touch(box, 'touchend', [])

    expect(blur).not.toHaveBeenCalled()
    expect(helper.inputMode).toBe('text')
    expect(document.getSelection()?.toString()).toContain('選ばれている文字')
  })

  it('いま選ばれたときも、互換マウスイベントは止めること', async () => {
    // 止めないと `touchend` のあとに `pointerdown`（`pointerType: 'mouse'`）が来て
    // 焦点が渡り、**選んだ文字の上にカーソルが出る**
    触り方(true)
    const { container } = render(<TerminalPane cardId={CARD} />)
    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    await 描かれた端末(box)

    touch(box, 'touchstart', [{ x: 0, y: 10 }])
    選んでおく(box)
    const end = touch(box, 'touchend', [])

    expect(end.defaultPrevented).toBe(true)
  })

  it('選ばれたまま触られたら、こちらでしまうこと', async () => {
    // **これが無いと端末が固まる。** 選択をしまうのは普通ブラウザの仕事だが、
    // そのきっかけ（タップ）を上の `preventDefault()` で毎回止めているので、
    // **誰もしまえないまま端末が触れなくなる**——遷移を1本足してできた道
    触り方(true)
    const { container } = render(<TerminalPane cardId={CARD} />)
    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const term = await 描かれた端末(box)
    const helper = term.textarea as HTMLTextAreaElement
    helper.focus()
    helper.inputMode = 'text'
    const blur = vi.spyOn(helper, 'blur')
    選んでおく(box)
    // **「消えたか」では見られない。** jsdom は `blur()` でも選択を消すので、
    // しまう枝を丸ごと外しても結果が同じになる（実測。壊しても1本も落ちなかった）。
    // **こちらがしまいにいったか**を直接見る
    const しまう = vi.spyOn(document.getSelection() as Selection, 'removeAllRanges')
    // **選択は文書に1つしか無い。** 同じ相手へ二度張ると `vi.spyOn` は既存のスパイを
    // 返すので、**前のテストの呼び出しが混ざる**（実測。通しでだけ落ちた）
    しまう.mockClear()

    touch(box, 'touchstart', [{ x: 0, y: 10 }])
    touch(box, 'touchend', [])

    expect(しまう).toHaveBeenCalled()
    // しまったあとは、これまでどおりの道へ落ちる
    expect(blur).toHaveBeenCalled()
    expect(helper.inputMode).toBe('none')
  })

  it('いま選ばれたときは、しまいにいかないこと', async () => {
    // **否定側を対で置く。** 常にしまう実装でも、上の1本だけなら通る
    触り方(true)
    const { container } = render(<TerminalPane cardId={CARD} />)
    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    await 描かれた端末(box)
    document.getSelection()?.removeAllRanges()

    touch(box, 'touchstart', [{ x: 0, y: 10 }])
    選んでおく(box)
    // **見張るのは離す瞬間だけ。** 選ぶ手立て自身も `removeAllRanges` を使うので、
    // 先に張ると自分の下ごしらえを数えてしまう
    const しまう = vi.spyOn(document.getSelection() as Selection, 'removeAllRanges')
    しまう.mockClear()
    touch(box, 'touchend', [])

    expect(しまう).not.toHaveBeenCalled()
    // 残っていることまで見る。**呼ばれていない**と**残っている**は別の主張である
    expect(document.getSelection()?.toString()).toContain('選ばれている文字')
  })

  it('選び直したときは、しまわないこと', async () => {
    // **「選択があるならしまう」で書くと、選び直すたびに消える。**
    // 触る前と同じ中身のときだけしまう
    触り方(true)
    const { container } = render(<TerminalPane cardId={CARD} />)
    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    await 描かれた端末(box)
    const 最初 = 選んでおく(box)

    touch(box, 'touchstart', [{ x: 0, y: 10 }])
    // 押している間に、OS が別の文字を選び直した
    最初.remove()
    選んでおく(box, '選び直した文字')
    touch(box, 'touchend', [])

    expect(document.getSelection()?.toString()).toContain('選び直した文字')
  })

  it('選択の端が片方しか端末に入っていなくても、選択中と見ること', async () => {
    // **上から下へ選ぶか下から上へ選ぶかで、どちらの端が中に残るかが変わる。**
    // 片方だけ見ると、なぞる向きによって答えが変わる判定になる
    触り方(true)
    const { container } = render(<TerminalPane cardId={CARD} />)
    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const term = await 描かれた端末(box)
    const helper = term.textarea as HTMLTextAreaElement
    helper.focus()
    helper.inputMode = 'text'
    const blur = vi.spyOn(helper, 'blur')
    // 端末の外から始まり、端末の中で終わる選択（anchor は外・focus は中）
    // **端末より前に置く。** 範囲は文書順でしか作れないので、後ろに置くと
    // 始点と終点が逆になり、選択そのものが成立しない
    const よそ = document.createElement('div')
    よそ.textContent = '端末の外の文字'
    document.body.insertBefore(よそ, document.body.firstChild)

    touch(box, 'touchstart', [{ x: 0, y: 10 }])
    const 中 = document.createElement('div')
    中.textContent = '端末の中の文字'
    box.appendChild(中)
    const 選択 = document.getSelection()
    選択?.removeAllRanges()
    const 範囲 = document.createRange()
    範囲.setStart(よそ.firstChild as Node, 0)
    範囲.setEnd(中.firstChild as Node, 7)
    選択?.addRange(範囲)
    touch(box, 'touchend', [])

    expect(blur).not.toHaveBeenCalled()
    expect(helper.inputMode).toBe('text')
    よそ.remove()
  })

  it('端末の外で選んでいるときは、これまでどおり抜けること', async () => {
    // **選択の端が入れ物の中にあることを見る。** 画面のどこかが選ばれていることで
    // 判定すると、別の場所で選んだ文字のせいで端末のタップが効かなくなる
    触り方(true)
    const { container } = render(<TerminalPane cardId={CARD} />)
    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const term = await 描かれた端末(box)
    const helper = term.textarea as HTMLTextAreaElement
    helper.focus()
    helper.inputMode = 'text'
    const blur = vi.spyOn(helper, 'blur')
    const よそ = document.createElement('div')
    よそ.textContent = 'よそで選ばれている文字'
    document.body.appendChild(よそ)
    const 範囲 = document.createRange()
    範囲.selectNodeContents(よそ)
    const 選択 = document.getSelection()
    選択?.removeAllRanges()
    選択?.addRange(範囲)

    touch(box, 'touchstart', [{ x: 0, y: 10 }])
    touch(box, 'touchend', [])

    expect(blur).toHaveBeenCalled()
    expect(helper.inputMode).toBe('none')
    よそ.remove()
  })

  it('何も選んでいなければ、これまでどおり抜けること', async () => {
    // **常に「選択中」と答える実装でも、上の3本だけなら通る。**
    // 前のイシューで直した「枠の外をタップしたら抜ける」が丸ごと死ぬ
    触り方(true)
    const { container } = render(<TerminalPane cardId={CARD} />)
    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const term = await 描かれた端末(box)
    const helper = term.textarea as HTMLTextAreaElement
    helper.focus()
    helper.inputMode = 'text'
    const blur = vi.spyOn(helper, 'blur')
    document.getSelection()?.removeAllRanges()

    touch(box, 'touchstart', [{ x: 0, y: 10 }])
    touch(box, 'touchend', [])

    expect(blur).toHaveBeenCalled()
    expect(helper.inputMode).toBe('none')
  })

  it('端が逆向き（中から外へ）でも、選択中と見ること', async () => {
    // **1つ上と対。** 片方の端しか見ない実装は、どちらか一方の向きでしか落ちない
    触り方(true)
    const { container } = render(<TerminalPane cardId={CARD} />)
    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const term = await 描かれた端末(box)
    const helper = term.textarea as HTMLTextAreaElement
    helper.focus()
    helper.inputMode = 'text'
    const blur = vi.spyOn(helper, 'blur')
    // 端末より**後ろ**に置く＝文書順で端末が先。始点が中・終点が外になる
    const よそ = document.createElement('div')
    よそ.textContent = '端末の外の文字'
    document.body.appendChild(よそ)

    touch(box, 'touchstart', [{ x: 0, y: 10 }])
    const 中 = document.createElement('div')
    中.textContent = '端末の中の文字'
    box.appendChild(中)
    const 選択 = document.getSelection()
    選択?.removeAllRanges()
    const 範囲 = document.createRange()
    範囲.setStart(中.firstChild as Node, 0)
    範囲.setEnd(よそ.firstChild as Node, 7)
    選択?.addRange(範囲)
    touch(box, 'touchend', [])

    expect(blur).not.toHaveBeenCalled()
    expect(helper.inputMode).toBe('text')
    よそ.remove()
  })
})

describe('TerminalPane のホイール', () => {
  /**
   * 登録された横取りの口を捕まえる。**端末が起きる前に張らないと間に合わない。**
   */
  async function 口を捕まえる() {
    let 口: ((event: WheelEvent) => boolean) | null = null
    const spy = vi
      .spyOn(TerminalClass.prototype, 'attachCustomWheelEventHandler')
      .mockImplementation(function (this: Terminal, handler) {
        口 = handler
      })
    const { container } = render(<TerminalPane cardId={CARD} />)
    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    await 描かれた端末(box)
    spy.mockRestore()
    return 口 as unknown as (event: WheelEvent) => boolean
  }

  /*
    **ここで確かめられるのは、返り値の分岐だけである。**

    塞ぐ相手（矢印キーの送出）は**スクロールバックがまだ無いあいだ**しか働かないので、
    出力が溜まった端末では**壊し方を当てても緑のまま通る**。実機で本当に止まっている
    ことの確認はテスト計画フェーズ8に置いてある。
  */
  it('**Shift ＋ 縦は端末に食わせない**（claude へ矢印キーを送らせない）', async () => {
    const 口 = await 口を捕まえる()

    expect(口({ shiftKey: true, deltaY: 100 } as WheelEvent)).toBe(false)
  })

  it('修飾なしの縦は、端末に渡す（遡りを壊さない）', async () => {
    const 口 = await 口を捕まえる()

    expect(口({ shiftKey: false, deltaY: 100 } as WheelEvent)).toBe(true)
  })

  it('純粋な横回しも、端末に渡す（向こうが自ら抜ける）', async () => {
    const 口 = await 口を捕まえる()

    expect(口({ shiftKey: false, deltaX: 120, deltaY: 0 } as WheelEvent)).toBe(true)
  })

  it('Shift でも、縦が動いていなければ渡す', async () => {
    const 口 = await 口を捕まえる()

    expect(口({ shiftKey: true, deltaX: 120, deltaY: 0 } as WheelEvent)).toBe(true)
  })
})

/**
 * 文字幅の表（絵文字の ✅ が次の字に被る不具合）。
 *
 * xterm 本体の既定の表は Unicode 6 で、✅（U+2705）を**幅1**とみなす。絵文字のフォントは
 * 2桁ぶんの幅で描くので、次の字が絵文字の上に重なる。Unicode 11 の表なら幅2になる。
 *
 * **幅を決めるのはバッファ側（レンダラより手前）**なので、WebGL を載せる PC と DOM レンダラの
 * 触る端末のどちらでも、同じ表が効いていなければならない。
 */
describe('TerminalPane の文字幅', () => {
  const COARSE = '(pointer: coarse) and (hover: none)'

  function 触り方(coarse: boolean) {
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() {
        return query === COARSE ? coarse : false
      },
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }))
  }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /** 1行目で `文字` が居るセルの桁と、そのセルの幅・次のセルの幅・2桁先の文字を返す。 */
  function 絵文字のセル(端末: Terminal, 文字: string) {
    const 行 = 端末.buffer.active.getLine(0) as IBufferLine
    for (let 桁 = 0; 桁 < 端末.cols; 桁 += 1) {
      const セル = 行.getCell(桁)
      if (セル?.getChars() === 文字) {
        return {
          桁,
          幅: セル.getWidth(),
          次のセルの幅: 行.getCell(桁 + 1)?.getWidth(),
          二桁先の文字: 行.getCell(桁 + 2)?.getChars(),
        }
      }
    }
    return undefined
  }

  async function 書く(端末: Terminal, 中身: string) {
    await new Promise<void>((resolve) => 端末.write(中身, resolve))
  }

  it('PC（WebGL を載せる道）でも、文字幅の表が Unicode 11 になっていること', async () => {
    触り方(false)
    const { container } = render(<TerminalPane cardId={CARD} />)
    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const 端末 = await 描かれた端末(box)

    await waitFor(() =>
      expect(screen.getByTestId('terminal-status')).toHaveAttribute('data-renderer', 'webgl'),
    )
    expect(端末.unicode.activeVersion).toBe('11')
  })

  it('触る端末（DOM レンダラの道）でも、文字幅の表が Unicode 11 になっていること', async () => {
    触り方(true)
    const { container } = render(<TerminalPane cardId={CARD} />)
    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const 端末 = await 描かれた端末(box)

    await waitFor(() =>
      expect(screen.getByTestId('terminal-status')).toHaveAttribute('data-renderer', 'dom'),
    )
    expect(端末.unicode.activeVersion).toBe('11')
  })

  it('✅ は幅2のセルになり、次の字はその2桁先に置かれること', async () => {
    触り方(false)
    const { container } = render(<TerminalPane cardId={CARD} />)
    const box = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const 端末 = await 描かれた端末(box)

    await 書く(端末, '対象照合 ✅完了')

    const セル = 絵文字のセル(端末, '✅')
    expect(セル).toMatchObject({ 幅: 2, 次のセルの幅: 0, 二桁先の文字: '完' })
  })

  it('対照：表を切り替えない素の xterm では、✅ が幅1で次の字がすぐ隣に置かれること', async () => {
    // **差を見られる検査かを、この対で示す。** 上の断言が「どの xterm でも通る」ものなら、
    // 直しを外しても緑のままで、何も守っていない
    const 素 = new TerminalClass({ cols: 40, rows: 2, scrollback: 0, allowProposedApi: true })
    await 書く(素, '対象照合 ✅完了')

    const セル = 絵文字のセル(素, '✅')
    expect(セル).toMatchObject({ 幅: 1, 次のセルの幅: 2 })
    expect(素.unicode.activeVersion).toBe('6')
    素.dispose()
  })
})

/**
 * 文字の大きさを入れ物の幅から決めて当てる（設計§5・§6。フェーズ2）。
 *
 * **旧試験（格子固定・ResizeObserver を張らない・overflowX: auto）はこのフェーズでは
 * 赤になってよい**——新しい規則へ書き換えるのはフェーズ4。ここでは足した道だけを見る。
 *
 * jsdom は canvas の 2D 文脈を返さず、要素の幅も 0 なので、**測る口と幅を差し替えて**
 * 「与えた寸法から決めた値が当たるか」だけを確かめる。決める式そのものは `fit.test.ts`。
 */
describe('TerminalPane の文字サイズ', () => {
  /** 鳴らせる ResizeObserver の差し替え。`afterEach` で必ず戻す。 */
  class ResizeObserverStub {
    static instances: ResizeObserverStub[] = []
    static original: typeof ResizeObserver | undefined
    private readonly callback: ResizeObserverCallback
    disconnected = false

    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
      ResizeObserverStub.instances.push(this)
    }
    observe() {}
    unobserve() {}
    disconnect() {
      this.disconnected = true
    }
    fire() {
      this.callback([], this as unknown as ResizeObserver)
    }

    static install() {
      ResizeObserverStub.instances = []
      ResizeObserverStub.original = globalThis.ResizeObserver
      globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver
    }
    static restore() {
      if (ResizeObserverStub.original !== undefined) {
        globalThis.ResizeObserver = ResizeObserverStub.original
      }
      ResizeObserverStub.original = undefined
    }
    static last(): ResizeObserverStub | undefined {
      return ResizeObserverStub.instances.at(-1)
    }
  }

  const originalGetContext = HTMLCanvasElement.prototype.getContext

  /** 1文字の幅が `charW`（10px のとき）になる canvas を仕込む。`null` で測れない環境。 */
  function 文字幅を仕込む(charW: number | null) {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
      this: HTMLCanvasElement,
      type: string,
    ) {
      if (type !== '2d' || charW === null) {
        return originalGetContext.call(this, type as '2d') as unknown as
          | CanvasRenderingContext2D
          | null
      }
      const context = {
        font: '',
        measureText: (text: string) => ({ width: text.length * charW }),
      }
      return context as unknown as CanvasRenderingContext2D
    } as unknown as typeof HTMLCanvasElement.prototype.getContext)
  }

  afterEach(() => {
    ResizeObserverStub.restore()
    vi.restoreAllMocks()
    Reflect.deleteProperty(document, 'fonts')
  })

  /** 描いて、幅を教えて、見張りを1回鳴らし、当たるまで待つ。 */
  async function 当てる(width: number, charW: number | null) {
    ResizeObserverStub.install()
    文字幅を仕込む(charW)
    const { container } = render(<TerminalPane cardId={CARD} />)
    const pane = container.querySelector('[data-testid="terminal"]') as HTMLElement
    await 描かれた端末(pane)
    Object.defineProperty(pane, 'clientWidth', { configurable: true, value: width })
    act(() => {
      ResizeObserverStub.last()?.fire()
    })
    // 待ちは「付いたこと」ではなく「**落ち着いたこと**」。描いた直後は試験環境の
    // 既定幅（HTMLElement.prototype.clientWidth）で一度当たるので、属性はもう在る
    await new Promise((resolve) => setTimeout(resolve, 150))
    await waitFor(() => expect(pane.dataset.fontSize).toBeDefined())
    return { pane }
  }

  it('広い区画では上限の 10px のままであること', async () => {
    const { pane } = await 当てる(1000, 6.0205)
    expect(pane.dataset.fontSize).toBe('10')
  })

  it('区画 672px では、120桁が収まる 9.1px になること', async () => {
    const { pane } = await 当てる(672, 6.0205)
    expect(pane.dataset.fontSize).toBe('9.1')
  })

  it('幅 390px では 5.2px まで縮むこと', async () => {
    const { pane } = await 当てる(390, 6.0205)
    expect(pane.dataset.fontSize).toBe('5.2')
  })

  it('下限 4px より小さくならないこと', async () => {
    const { pane } = await 当てる(100, 6.0205)
    expect(pane.dataset.fontSize).toBe('4')
  })

  it('文字幅を測れない環境では 6px とみなし、控えの印を付けること', async () => {
    const { pane } = await 当てる(672, null)
    expect(pane.dataset.fontSizeFallback).toBe('1')
    expect(pane.dataset.fontSize).toBe('9.1')
  })

  it('同じ寸法のまま見張りが続けて鳴っても、大きさを書き換えないこと', async () => {
    const { pane } = await 当てる(672, 6.0205)
    const changes: string[] = []
    const observer = new MutationObserver((records) => {
      for (const record of records) changes.push(record.attributeName ?? '')
    })
    observer.observe(pane, { attributes: true })

    await act(async () => {
      ResizeObserverStub.last()?.fire()
      ResizeObserverStub.last()?.fire()
      await new Promise((resolve) => setTimeout(resolve, 150))
    })

    observer.disconnect()
    expect(changes).toEqual([])
  })

  it('Web フォントを待っている間は当てず、読めてから当てること', async () => {
    ResizeObserverStub.install()
    文字幅を仕込む(6.0205)
    let resolveFonts: (() => void) | undefined
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { ready: new Promise<void>((resolve) => (resolveFonts = resolve)) },
    })

    const { container } = render(<TerminalPane cardId={CARD} />)
    const pane = container.querySelector('[data-testid="terminal"]') as HTMLElement
    await 描かれた端末(pane)
    Object.defineProperty(pane, 'clientWidth', { configurable: true, value: 672 })
    act(() => {
      ResizeObserverStub.last()?.fire()
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(pane.dataset.fontSize).toBeUndefined()

    act(() => resolveFonts?.())
    await waitFor(() => expect(pane.dataset.fontSize).toBe('9.1'))
  })
})

/**
 * 行数の追従と、resize を送る相手の絞り込み（設計§5・§7）。
 *
 * **送るのは操作中の1枚だけ・150ms の trailing。** 列は全画面で 120 のまま。
 * 旧 describe（格子の固定・窓）が守っている規則はフェーズ4で書き換えるので、
 * ここでは触らない。
 */
describe('TerminalPane の行数', () => {
  class ObserverStub {
    static instances: ObserverStub[] = []
    static original: typeof ResizeObserver | undefined
    private readonly callback: ResizeObserverCallback
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
      ObserverStub.instances.push(this)
    }
    observe() {}
    unobserve() {}
    disconnect() {}
    fire() {
      this.callback([], this as unknown as ResizeObserver)
    }
    static install() {
      ObserverStub.instances = []
      ObserverStub.original = globalThis.ResizeObserver
      globalThis.ResizeObserver = ObserverStub as unknown as typeof ResizeObserver
    }
    static restore() {
      if (ObserverStub.original !== undefined) {
        globalThis.ResizeObserver = ObserverStub.original
      }
      ObserverStub.original = undefined
    }
  }

  const CARD_B = '99999999-8888-7777-6666-555555555555'
  const originalGetContext = HTMLCanvasElement.prototype.getContext
  const originalSubscribe = useWsStore.getState().subscribeTerminal
  const originalResize = useWsStore.getState().resize
  let resize: ReturnType<typeof vi.fn<(cardId: string, cols: number, rows: number) => void>>
  let 購読: { cardId: string; cols: number; rows: number }[]

  beforeEach(() => {
    ObserverStub.install()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
      this: HTMLCanvasElement,
      type: string,
    ) {
      if (type !== '2d') {
        return originalGetContext.call(this, type as '2d') as unknown as
          | CanvasRenderingContext2D
          | null
      }
      return {
        font: '',
        measureText: (text: string) => ({ width: text.length * 6.0205 }),
      } as unknown as CanvasRenderingContext2D
    } as unknown as typeof HTMLCanvasElement.prototype.getContext)

    resize = vi.fn<(cardId: string, cols: number, rows: number) => void>()
    購読 = []
    useWsStore.setState({
      resize,
      subscribeTerminal: (cardId: string, cols: number, rows: number) => {
        購読.push({ cardId, cols, rows })
        return () => {}
      },
    })
  })

  afterEach(() => {
    ObserverStub.restore()
    vi.restoreAllMocks()
    useWsStore.setState({ resize: originalResize, subscribeTerminal: originalSubscribe })
  })

  /**
   * 入れ物と格子の寸法を仕込む。**格子の1行は12px**（`term.rows` に比例させる——
   * 行数を変えた後に測り直しても同じ値になる）。
   */
  function 寸法(pane: HTMLElement, height: number, width = 672) {
    Object.defineProperty(pane, 'clientWidth', { configurable: true, value: width })
    Object.defineProperty(pane, 'clientHeight', { configurable: true, value: height })
    const screen = pane.querySelector('.xterm-screen') as HTMLElement
    Object.defineProperty(screen, 'clientHeight', {
      configurable: true,
      get: () => ((pane as HTMLElement & { __terminal: Terminal }).__terminal.rows) * 12,
    })
  }

  /** 描いて寸法を仕込み、見張りを1回鳴らして、文字サイズと行数が落ち着くまで待つ。 */
  async function 当てる(height: number, cardId = CARD) {
    const { container, unmount } = render(<TerminalPane cardId={cardId} />)
    const pane = container.querySelector('[data-testid="terminal"]') as HTMLElement
    const term = await 描かれた端末(pane)
    寸法(pane, height)
    act(() => {
      ObserverStub.instances.at(-1)?.fire()
    })
    await new Promise((resolve) => setTimeout(resolve, 400))
    // 最初の1通は操作中でなくても送られる。混んだ PC では 400ms に収まらず、後の `mockClear` をすり抜ける
    await waitFor(() => expect(resize.mock.calls.some((call) => call[0] === cardId)).toBe(true), {
      timeout: 3000,
    })
    return { pane, term, unmount }
  }

  it('入れ物の高さに合わせて行数が変わり、列は 120 のままであること', async () => {
    const { pane, term } = await 当てる(720)
    // rowsFor(720, 12) = floor((720-8)/12) = 59
    expect(term.rows).toBe(59)
    expect(term.cols).toBe(120)
    expect(pane.dataset.rows).toBe('59')
  })

  it('高い窓では行数がもっと増えること', async () => {
    const { term } = await 当てる(1580)
    expect(term.rows).toBe(131)
    expect(term.cols).toBe(120)
  })

  it('文字サイズと行数を一度に決め直すこと', async () => {
    const { pane } = await 当てる(720, CARD)
    expect(pane.dataset.fontSize).toBe('9.1')
    expect(pane.dataset.rows).toBe('59')
  })

  it('最初に測れた行数はすぐ1回送り、そのあとの変化は 150ms 待って1回であること', async () => {
    ObserverStub.install()
    const { container } = render(<TerminalPane cardId={CARD} />)
    const pane = container.querySelector('[data-testid="terminal"]') as HTMLElement
    await 描かれた端末(pane)
    寸法(pane, 720)
    act(() => {
      ObserverStub.instances.at(-1)?.fire()
    })
    // 最初に測れた行数は、開いた直後の食い違いを直すため**すぐ**送る
    await waitFor(() => expect(resize).toHaveBeenLastCalledWith(CARD, 120, 59), { timeout: 5000 })
    expect(resize.mock.calls.filter((call) => call[2] === 59)).toHaveLength(1)
    // 2回目からの変化は 150ms 待って1回（文字サイズの 100ms だけでは送らない）
    resize.mockClear()
    寸法(pane, 1000)
    act(() => {
      ObserverStub.instances.at(-1)?.fire()
    })
    await new Promise((resolve) => setTimeout(resolve, 130))
    expect(resize).not.toHaveBeenCalled()
    await waitFor(() => expect(resize).toHaveBeenCalledTimes(1), { timeout: 1500 })
  })

  it('文字サイズが確定するまで、初期の行数を送らないこと（レビュー 2026-12-01）', async () => {
    購読 = []
    // **Web フォントを待たせる**（この試験環境は要素に幅があるので、幅 0 では作れない）
    let resolveFonts: (() => void) | undefined
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { ready: new Promise<void>((resolve) => (resolveFonts = resolve)) },
    })
    try {
      const first = render(<TerminalPane cardId={CARD} />)
      const second = render(<TerminalPane cardId={CARD_B} />)
      const paneB = second.container.querySelector('[data-testid="terminal"]') as HTMLElement
      const termB = await 描かれた端末(paneB)

      // 高さだけ与えて見張りを鳴らす。文字サイズはまだ確定していないので、
      // この時点の行数（既定 10px で計算した値）を初期の1通にしてはいけない
      Object.defineProperty(paneB, 'clientHeight', { configurable: true, value: 720 })
      const screenB = paneB.querySelector('.xterm-screen') as HTMLElement
      Object.defineProperty(screenB, 'clientHeight', {
        configurable: true,
        get: () => termB.rows * 12,
      })
      act(() => {
        ObserverStub.instances.at(-1)?.fire()
      })
      await new Promise((resolve) => setTimeout(resolve, 400))
      expect(resize.mock.calls.filter((call) => call[0] === CARD_B)).toHaveLength(0)

      // 文字サイズが確定したら、その行数で1回だけ送る
      act(() => resolveFonts?.())
      await waitFor(
        () => expect(resize.mock.calls.filter((call) => call[0] === CARD_B)).toHaveLength(1),
        { timeout: 1500 },
      )
      expect(resize.mock.calls.filter((call) => call[0] === CARD_B)[0][1]).toBe(120)
      first.unmount()
      second.unmount()
    } finally {
      Reflect.deleteProperty(document, 'fonts')
    }
  })

  it('操作中でない区画も、最初に測れた行数だけは1回送ること（そのあとは送らない）', async () => {
    購読 = []
    const first = render(<TerminalPane cardId={CARD} />)
    const second = render(<TerminalPane cardId={CARD_B} />)
    const paneB = second.container.querySelector('[data-testid="terminal"]') as HTMLElement
    await 描かれた端末(paneB)
    寸法(paneB, 720)
    act(() => {
      ObserverStub.instances.at(-1)?.fire()
    })
    // 開いた直後に claude が既定の40行で描いたままになるのを防ぐため、初期だけは送る
    // （jsdom は行の高さが実寸と違うので、行数の値は縛らず「1回送ること」を見る）
    await waitFor(
      () => expect(resize.mock.calls.filter((call) => call[0] === CARD_B)).toHaveLength(1),
      { timeout: 1500 },
    )
    expect(resize.mock.calls.filter((call) => call[0] === CARD_B)[0][1]).toBe(120)
    // そのあと、操作中でないまま行数が変わっても送らない（2画面の引っ張り合いを戻さない）
    resize.mockClear()
    寸法(paneB, 1580)
    act(() => {
      ObserverStub.instances.at(-1)?.fire()
    })
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(resize.mock.calls.filter((call) => call[0] === CARD_B)).toHaveLength(0)
    // 先に現れた1枚は操作中（初期の購読は cols 120）
    expect(購読[0]).toMatchObject({ cardId: CARD, cols: 120 })
    // 後から現れた1枚は既定40を名乗る
    expect(購読.find((s) => s.cardId === CARD_B)?.cols).toBe(120)
    expect(購読.find((s) => s.cardId === CARD_B)?.rows).toBe(40)
    first.unmount()
    second.unmount()
  })

  it('触った区画が操作中になり、その瞬間に1回送ること', async () => {
    const first = render(<TerminalPane cardId={CARD} />)
    const second = render(<TerminalPane cardId={CARD_B} />)
    const paneB = second.container.querySelector('[data-testid="terminal"]') as HTMLElement
    const termB = await 描かれた端末(paneB)
    act(() => {
      paneB.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    })
    await waitFor(() => expect(resize).toHaveBeenCalledWith(CARD_B, 120, termB.rows))
    first.unmount()
    second.unmount()
  })

  it('指を離しても操作中のままであること', async () => {
    const first = render(<TerminalPane cardId={CARD} />)
    const second = render(<TerminalPane cardId={CARD_B} />)
    const paneB = second.container.querySelector('[data-testid="terminal"]') as HTMLElement
    const termB = await 描かれた端末(paneB)
    act(() => {
      paneB.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
      paneB.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }))
    })
    resize.mockClear()
    寸法(paneB, 720 * 2)
    act(() => {
      ObserverStub.instances.at(-1)?.fire()
    })
    await waitFor(() => expect(resize).toHaveBeenCalledWith(CARD_B, 120, termB.rows), {
      timeout: 1500,
    })
    first.unmount()
    second.unmount()
  })

  it('窓から離れると送らなくなり、戻ると操作中の1枚だけ送ること', async () => {
    const { pane } = await 当てる(720)
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    resize.mockClear()
    寸法(pane, 1000)
    act(() => {
      ObserverStub.instances.at(-1)?.fire()
    })
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(resize).not.toHaveBeenCalled()

    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    寸法(pane, 1580)
    act(() => {
      ObserverStub.instances.at(-1)?.fire()
    })
    await waitFor(() => expect(resize).toHaveBeenCalled(), { timeout: 1500 })
  })

  it('窓に戻った瞬間、離れている間に変わった行数を送り直すこと', async () => {
    // 2026-12-01 のレビュー。窓を離れている間に高さが変わると、行数は更新されるが
    // 送る門が閉じている。**戻った瞬間に送らないと、次の resize まで古い行数のまま**になる
    const { pane, term } = await 当てる(720)
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    resize.mockClear()
    // 離れている間に高くする（行数は決め直されるが、送らない）
    寸法(pane, 1580)
    act(() => {
      ObserverStub.instances.at(-1)?.fire()
    })
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(resize).not.toHaveBeenCalled()

    // 戻った瞬間に、いまの行数を送る（デバウンスを待たない）
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(resize).toHaveBeenCalledWith(CARD, 120, term.rows)
  })

  it('片付けたら、次の1枚が操作中を名乗れること', async () => {
    const first = await 当てる(720)
    first.unmount()
    resize.mockClear()
    const { pane } = await 当てる(720, CARD_B)
    寸法(pane, 1580)
    act(() => {
      ObserverStub.instances.at(-1)?.fire()
    })
    await waitFor(() => expect(resize).toHaveBeenCalledWith(CARD_B, 120, expect.any(Number)), {
      timeout: 1500,
    })
  })
})

describe('TerminalPane のコピーの合図（OSC 52。修正ラッシュ_2026-1206-0342 要望9）', () => {
  function b64(text: string): string {
    return btoa(String.fromCharCode(...new TextEncoder().encode(text)))
  }

  async function 合図を流す(
    触った直後: boolean,
    列: string,
    { 触ったカード = CARD, writeText = vi.fn().mockResolvedValue(undefined) } = {},
  ) {
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: { writeText },
      userActivation: { isActive: 触った直後 },
    })
    const { container } = render(
      <>
        <section data-card-id={CARD}>
          <TerminalPane cardId={CARD} />
        </section>
        <section data-card-id="ほかのカード">
          <button type="button" data-testid="ほかの区画" />
        </section>
      </>,
    )
    const 端末 = await 描かれた端末(container.querySelector('[data-testid="terminal"]') as HTMLElement)
    fireEvent.keyDown(
      触ったカード === CARD ? 端末.element ?? document.body : screen.getByTestId('ほかの区画'),
      { key: 'c', ctrlKey: true },
    )
    await new Promise<void>((resolve) => 端末.write(列, resolve))
    return writeText
  }

  beforeEach(() => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  })
  afterEach(() => {
    vi.mocked(document.hasFocus).mockRestore()
    vi.unstubAllGlobals()
  })

  it('claude が流したコピーの合図を受けて、ブラウザのクリップボードへ写す（リモートで開いた端末にも届く）', async () => {
    const writeText = await 合図を流す(true, `\x1b]52;c;${b64('選んだ文字')}\x07`)
    expect(writeText).toHaveBeenCalledWith('選んだ文字')
  })

  it('ブラウザの操作の合図が切れた後に届いた合図では、勝手に写さず、押して写すボタンを出す', async () => {
    const writeText = await 合図を流す(false, `\x1b]52;c;${b64('遅れて届いた字')}\x07`)
    expect(writeText).not.toHaveBeenCalled()
    expect(await screen.findByTestId('terminal-copy-fallback')).toHaveTextContent('遅れて届いた字')

    await userEvent.click(screen.getByTestId('terminal-copy-fallback-copy'))
    expect(writeText).toHaveBeenCalledWith('遅れて届いた字')
    expect(await screen.findByText('コピーしました')).toBeInTheDocument()
  })

  it('読み出しの問い合わせには答えない', async () => {
    const writeText = await 合図を流す(true, '\x1b]52;c;?\x07')
    expect(writeText).not.toHaveBeenCalled()
    expect(screen.queryByTestId('terminal-copy-fallback')).toBeNull()
  })

  it('この端末で字を選んでいないときに届いた合図では、写さず、知らせも出さない（並んだ別のセッションや、別のタブで選んだ字）', async () => {
    const writeText = await 合図を流す(true, `\x1b]52;c;${b64('隣の字')}\x07`, {
      触ったカード: 'ほかのカード',
    })
    expect(writeText).not.toHaveBeenCalled()
    expect(screen.queryByTestId('terminal-copy-fallback')).toBeNull()
    expect(getCardNotices(CARD)).toEqual([])
  })

  it('写せなかったら、押して写すボタンを端末の上に出す。端末が見えているときは、セッションの断りには出さない', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('拒否'))
    await 合図を流す(true, `\x1b]52;c;${b64('写したかった字')}\x07`, { writeText })

    expect(await screen.findByTestId('terminal-copy-fallback')).toHaveTextContent('写したかった字')
    expect(getCardNotices(CARD)).toEqual([])
    await userEvent.click(screen.getByTestId('terminal-copy-fallback-close'))
    expect(screen.queryByTestId('terminal-copy-fallback')).toBeNull()
  })

  it('端末が隠れているときに写せなかったら、後で端末を開いたときに古い知らせを見せず、セッションの断りにだけ出す', async () => {
    const 元 = Object.getOwnPropertyDescriptor(Element.prototype, 'checkVisibility')
    Object.defineProperty(Element.prototype, 'checkVisibility', { configurable: true, value: () => false })
    try {
      const writeText = vi.fn().mockRejectedValue(new Error('拒否'))
      await 合図を流す(true, `\x1b]52;c;${b64('隠れている間の字')}\x07`, { writeText })
      await waitFor(() =>
        expect(getCardNotices(CARD).map((notice) => notice.message)).toContainEqual(
          expect.stringContaining('コピーできませんでした'),
        ),
      )
      expect(screen.queryByTestId('terminal-copy-fallback')).toBeNull()
    } finally {
      if (元) {
        Object.defineProperty(Element.prototype, 'checkVisibility', 元)
      } else {
        Reflect.deleteProperty(Element.prototype, 'checkVisibility')
      }
    }
  })

  async function 届け口つきで描く() {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: { writeText },
      userActivation: { isActive: true },
    })
    let deliver: ((kind: number, payload: Uint8Array) => void) | undefined
    const original = useWsStore.getState().subscribeTerminal
    let container: HTMLElement
    try {
      useWsStore.setState({
        subscribeTerminal: (_cardId, _cols, _rows, listener) => {
          deliver = listener
          return () => {}
        },
      })
      container = render(
        <section data-card-id={CARD}>
          <TerminalPane cardId={CARD} />
        </section>,
      ).container
    } finally {
      useWsStore.setState({ subscribeTerminal: original })
    }
    const 端末 = await 描かれた端末(container.querySelector('[data-testid="terminal"]') as HTMLElement)
    fireEvent.pointerDown(container.querySelector('[data-testid="terminal"]') as HTMLElement)
    const 書き終わり = () => new Promise<void>((resolve) => 端末.write('', resolve))
    return { writeText, deliver: deliver as NonNullable<typeof deliver>, 書き終わり }
  }

  it('開いたとき・遅れて送り直されたときの画面の写しに残っている、前のコピーの合図では写さない', async () => {
    const { writeText, deliver, 書き終わり } = await 届け口つきで描く()
    const 列 = new TextEncoder().encode(`前の画面\x1b]52;c;${b64('1時間前に写した字')}\x07`)
    deliver(KIND_PTY_SNAPSHOT, 列)
    await 書き終わり()
    expect(writeText).not.toHaveBeenCalled()
    expect(screen.queryByTestId('terminal-copy-fallback')).toBeNull()

    deliver(KIND_PTY_OUTPUT, new TextEncoder().encode(`\x1b]52;c;${b64('いま写した字')}\x07`))
    await 書き終わり()
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText).toHaveBeenCalledWith('いま写した字')
  })
})

describe('PJT タブを移る時の端末', () => {
  const CARD_B = '99999999-8888-7777-6666-555555555555'
  const 元 = useWsStore.getState()
  const resize = vi.fn(元.resize)
  const resubscribeTerminal = vi.fn(元.resubscribeTerminal)

  beforeEach(() => {
    useWsStore.setState({ resize, resubscribeTerminal })
    resize.mockClear()
    resubscribeTerminal.mockClear()
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(672)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      // 格子は1行 12px、入れ物は 720px
      if (!this.classList.contains('xterm-screen')) return 720
      const 端末 = this.closest('[data-testid="terminal"]') as HTMLElement & { __terminal?: Terminal }
      return (端末.__terminal?.rows ?? 0) * 12
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    useWsStore.setState({ resize: 元.resize, resubscribeTerminal: 元.resubscribeTerminal })
  })

  /** `PjtPages` と同じく、画面ごとに入れ物を1つ持って描画中に書き換える */
  function Tab画面({ card, 表 }: { card: string; 表: boolean }) {
    const scope = useRef({ hidden: false, portal: null })
    scope.current.hidden = !表
    return (
      <PjtTabScopeProvider value={scope.current}>
        <Activity mode={表 ? 'visible' : 'hidden'}>
          <TerminalPane cardId={card} />
        </Activity>
      </PjtTabScopeProvider>
    )
  }

  /** 表に来たタブの焦点を戻すのと同じく、親の layout の段で焦点を移す */
  function Two画面({ a, b, 焦点 }: { a: boolean; b: boolean; 焦点?: 'b' }) {
    const box = useRef<HTMLDivElement>(null)
    useLayoutEffect(() => {
      if (焦点) box.current?.querySelectorAll('textarea')[1]?.focus()
    }, [焦点])
    return (
      <div ref={box}>
        <Tab画面 card={CARD} 表={a} />
        <Tab画面 card={CARD_B} 表={b} />
      </div>
    )
  }

  const 箱 = (container: HTMLElement, at: number) =>
    container.querySelectorAll<HTMLElement>('[data-testid="terminal"]')[at]
  const 落ち着く = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 400)))
  const 送った行 = (card: string) => resize.mock.calls.filter((call) => call[0] === card)

  it('操作中の端末を置いて移り、戻ると行数を送る（移り先の焦点の復元が先に操作中を奪わない）', async () => {
    const view = render(<Two画面 a b />)
    await 描かれた端末(箱(view.container, 0))
    await 描かれた端末(箱(view.container, 1))
    await 落ち着く()
    view.rerender(<Two画面 a b={false} />)
    act(() => view.container.querySelectorAll('textarea')[0].focus())
    fireEvent.pointerDown(箱(view.container, 0))
    view.rerender(<Two画面 a={false} b 焦点="b" />)
    await 落ち着く()
    resize.mockClear()

    view.rerender(<Two画面 a b={false} 焦点="b" />)

    expect(送った行(CARD)).toEqual([[CARD, 120, 59]])
  })

  /** 先に出した端末が操作中。あとの端末は行数を名乗らないので、裏に回す */
  async function 操作中でない端末を裏へ() {
    const 描く = (表: boolean) => (
      <>
        <TerminalPane cardId={CARD_B} />
        <Tab画面 card={CARD} 表={表} />
      </>
    )
    const view = render(描く(true))
    await 描かれた端末(箱(view.container, 0))
    await 描かれた端末(箱(view.container, 1))
    await 落ち着く()
    view.rerender(描く(false))
    resize.mockClear()
    return { 戻る: () => view.rerender(描く(true)) }
  }

  it('裏に居る間に別の画面が行数を変えたら、戻った時に自分の行数で取り直す', async () => {
    const { 戻る } = await 操作中でない端末を裏へ()
    act(() => 元.resize(CARD, 120, 30))

    戻る()

    expect(resubscribeTerminal.mock.calls).toEqual([[CARD, 120, 59]])
  })

  it('大きさが変わっていなければ、sub_pty も resize も送らない', async () => {
    const { 戻る } = await 操作中でない端末を裏へ()

    戻る()
    await 落ち着く()

    expect(resubscribeTerminal).not.toHaveBeenCalled()
    expect(送った行(CARD)).toEqual([])
  })
})

describe('同じカードの端末が、裏に残した画面と表の画面の両方に在るとき', () => {
  it('表の端末が消えて裏の端末へ戻ると、キーの受け口を取り直す', async () => {
    // `PjtPages` と同じく、1つの入れ物を描画中に書き換える
    const scope = { hidden: false, portal: null }
    const 描く = (mode: 'visible' | 'hidden', 二枚目: boolean) => {
      scope.hidden = mode === 'hidden'
      return (
        <>
          <PjtTabScopeProvider value={scope}>
            <Activity mode={mode}>
              <TerminalPane cardId={CARD} />
            </Activity>
          </PjtTabScopeProvider>
          {二枚目 && <TerminalPane cardId={CARD} />}
        </>
      )
    }
    const view = render(描く('visible', false))
    view.rerender(描く('hidden', true))
    view.rerender(描く('visible', false))
    await waitFor(() => expect(hasKeyboard(CARD)).toBe(true))
    view.unmount()
    expect(hasKeyboard(CARD)).toBe(false)
  })

  async function 表裏の二枚() {
    const 届け口: Array<(kind: number, payload: Uint8Array) => void> = []
    const 元 = useWsStore.getState().subscribeTerminal
    useWsStore.setState({
      subscribeTerminal: (_cardId, _cols, _rows, listener) => {
        届け口.push(listener)
        return () => {}
      },
    })
    const scope = { hidden: false, portal: null }
    const 描く = (mode: 'visible' | 'hidden', 二枚目: boolean) => {
      scope.hidden = mode === 'hidden'
      return (
        <>
          <PjtTabScopeProvider value={scope}>
            <Activity mode={mode}>
              <TerminalPane cardId={CARD} />
            </Activity>
          </PjtTabScopeProvider>
          {二枚目 && <TerminalPane cardId={CARD} />}
        </>
      )
    }
    const 選択待ち = renderHook(() => useSelecting(CARD))
    const view = render(描く('visible', false))
    view.rerender(描く('hidden', true))
    const 端末たち = await Promise.all(
      [...view.container.querySelectorAll<HTMLElement>('[data-testid="terminal"]')].map(描かれた端末),
    )
    /** `at` は0が裏に残した端末、1が表の端末 */
    const 届ける = (at: number, 画面: string) =>
      act(async () => {
        届け口[at](KIND_PTY_OUTPUT, new TextEncoder().encode(画面))
        await new Promise<void>((resolve) => 端末たち[at].write('', resolve))
      })
    const 落ち着く = () =>
      act(() => new Promise<void>((resolve) => setTimeout(resolve, HIDE_SETTLE_MS + 100)))
    return {
      選択待ち,
      届ける,
      落ち着く,
      戻る: () => view.rerender(描く('visible', false)),
      片付ける: () => {
        view.unmount()
        選択待ち.unmount()
        useWsStore.setState({ subscribeTerminal: 元 })
      },
    }
  }

  const 選択の画面 = '❯ 1. はい\r\n  2. いいえ\r\n\r\nEsc to cancel'

  it('表の端末が消えて裏の端末へ戻っても、選択待ちのまま', async () => {
    const { 選択待ち, 届ける, 落ち着く, 戻る, 片付ける } = await 表裏の二枚()
    await 届ける(0, 選択の画面)
    await 届ける(1, 選択の画面)
    expect(選択待ち.result.current).toBe(true)

    戻る()
    await 落ち着く()

    expect(選択待ち.result.current).toBe(true)
    片付ける()
  })

  it('戻った時に自分の画面を測り直すので、次のフレームが来なくても選択待ちになる', async () => {
    const { 選択待ち, 届ける, 落ち着く, 戻る, 片付ける } = await 表裏の二枚()
    await 届ける(0, 選択の画面)
    await 届ける(1, '\x1b[2J\x1b[H作業中')
    await 落ち着く()
    expect(選択待ち.result.current).toBe(false)

    戻る()

    expect(選択待ち.result.current).toBe(true)
    片付ける()
  })
})

describe('外れる端末と、サーバへの「止めて」', () => {
  const 元 = useWsStore.getState()
  afterEach(() => {
    useWsStore.setState({
      subscribeTerminal: 元.subscribeTerminal,
      setFlow: 元.setFlow,
      flowHigh: 元.flowHigh,
      flowLow: 元.flowLow,
    })
  })

  async function 描いて届け口を取る() {
    let deliver: ((kind: number, payload: Uint8Array) => void) | undefined
    const setFlow = vi.fn()
    useWsStore.setState({
      subscribeTerminal: (_cardId, _cols, _rows, listener) => {
        deliver = listener
        return () => {}
      },
      setFlow,
      flowHigh: 100,
      flowLow: 10,
    })
    const view = render(<TerminalPane cardId={CARD} />)
    await 描かれた端末(view.container.querySelector('[data-testid="terminal"]') as HTMLElement)
    return { view, setFlow, deliver: deliver as NonNullable<typeof deliver> }
  }

  it('書き込みが溜まって止めたまま外れるときは、再開を頼む', async () => {
    const { view, setFlow, deliver } = await 描いて届け口を取る()
    deliver(KIND_PTY_OUTPUT, new Uint8Array(200).fill(97))
    expect(setFlow.mock.calls).toEqual([[CARD, 'pause']])

    view.unmount()

    expect(setFlow.mock.calls).toEqual([
      [CARD, 'pause'],
      [CARD, 'resume'],
    ])
    // 捨てた端末に残った書き込みが、次の試験の見張りへ再開を送らないように掃かせる
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
  })

  it('溜まっていなければ、外れるときに何も送らない', async () => {
    const { view, setFlow, deliver } = await 描いて届け口を取る()
    deliver(KIND_PTY_OUTPUT, new Uint8Array(5).fill(97))

    view.unmount()

    expect(setFlow).not.toHaveBeenCalled()
  })
})
