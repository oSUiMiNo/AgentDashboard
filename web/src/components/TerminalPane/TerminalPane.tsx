/**
 * ブラウザ内のターミナル（設計§10）。
 *
 * xterm.js に WebGL レンダラを載せて GPU で描く。設計が「Ghostty / WezTerm 級の軽快さ」を
 * 目標にしている以上、描画は CPU で回さない。
 *
 * # ウォーターマーク式のフロー制御
 *
 * `term.write(data, callback)` のコールバックは、そのデータを**実際に処理し終えたとき**に
 * 呼ばれる。その数を数えて止める・再開するの判定を [`createFlowController`] に任せる。
 * しきい値をサーバから受け取っているのは、`config.toml` の設定を実際に効かせるため。
 */

import { useLayoutEffect, useRef, useState } from 'react'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebglAddon } from '@xterm/addon-webgl'
import { Terminal, type ITerminalInitOnlyOptions, type ITerminalOptions } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { createFlowController } from '@/lib/flow'
import {
  DEFAULT_ROWS,
  FONT_DEBOUNCE_MS,
  GRID_COLS,
  ROWS_DEBOUNCE_MS,
  availableWidth,
  fontSizeFor,
  measureCharWidth,
  rowsFor,
  steadyRows,
} from './fit'
import { KIND_PTY_SNAPSHOT } from '@/lib/frame'
import {
  inputBoxRows,
  looksSelecting,
  rowInRange,
  sequenceFor,
  terminalKeyOverride,
  type TerminalKey,
} from '@/lib/keys'
import { isCoarsePointer } from '@/lib/pointer'
import { copyToClipboard } from '@/lib/clipboard'
import { osc52Text, コピーの合図の扱い, 触った所を見張る } from '@/lib/osc52'
import { setCardError } from '@/stores/sessions'
import { CopyAsk } from './CopyAsk'
import { visibleLines, visibleRows, visibleScreen } from '@/lib/screen'
import {
  hasWatcher,
  measure,
  registerKeyboard,
  registerProbe,
  registerTerminal,
  setSelecting,
} from '@/lib/terminalBridge'
import { createTouchScroller, DEFAULT_TUNING } from '@/lib/touch'
import type { CardId } from '@/lib/protocol'
import { terminalSize, useWsStore } from '@/stores/ws'
import { useKeptEffect } from '@/lib/pjtTabScope'

interface Props {
  cardId: CardId
  /** 端末が画面に出ているか。**出ていない間は WebGL を持たない** */
  shown?: boolean
}

/** E2E が端末の内容を読むための取り出し口を持った要素。 */
type TerminalContainer = HTMLDivElement & { __terminal?: Terminal }

/**
 * 端末の見た目。単体テストから見えるように外へ出してある。
 *
 * カーソルはブロックにしない。xterm の既定はブロックで、カーソル位置の文字を塗り潰すため
 * **上書きモードで打っているように見える**（実際の行編集は CLI 側の責務で挿入モードのまま）。
 * 非フォーカス時の `cursorInactiveStyle` は既定の枠線のままにする。ここまでバーにすると、
 * どの端末に入力が届くのかが見分けられなくなる。
 */
export const TERMINAL_OPTIONS: ITerminalOptions = {
  convertEol: false,
  cursorBlink: true,
  cursorStyle: 'bar',
  cursorWidth: 2,
  fontSize: 10,
  fontFamily:
    'ui-monospace, SFMono-Regular, Menlo, Consolas, "DejaVu Sans Mono", monospace',
  /*
    **アプリの地と同じ値で塗る**（細かい修正 設計§5-4・要件6）。要件は「透明にする」だが、
    **透明にはしない**——端末の描画層を透かすと裏の要素が透けて文字が読めなくなる。
    地と同じ色で塗るほうが結果が安定する。

    **`--background`（`oklch(0.196 0.004 286)`＝`#151517`）と同じ**。xterm は CSS 変数を読めないので
    ここだけは字で持つが、**入れ物の側は `bg-background` で変数から取っている**ので
    リテラルはこの1つだけである。以前は `#0b0f14` が2箇所に別々に書かれていて、
    **片方だけ直すと端末の外周にだけ古い色が残る**形になっていた。
  */
  theme: { background: '#151517' },
  // xterm 自身のスクロールバックはサーバのリングバッファとは別物。
  // 画面内の遡り用に控えめに確保する
  scrollback: 5000,
  // `term.unicode`（文字幅の表の切り替え）が提案段階の API のため、立てないと触った時点で例外になる
  allowProposedApi: true,
}

/**
 * 端末の格子（設計§2）。**見ている入れ物の寸法からは決めない。**
 *
 * # なぜ固定するのか
 *
 * 桁行は「最後に届いた `resize` が勝つ」（初期実装§10）。入れ物から決めていると、
 * PC とスマホで同じセッションを開いたときに**後から開いたほうが相手の表示を作り替える**。
 * どのブラウザも同じ値を送るようにすれば、規則を変えずに引っ張り合いだけが消える。
 *
 * # なぜ 120×40 か
 *
 * 端末の録画（`fixtures/*​/terminal/*.cast`）も、画面のゴールデンの採取も、CLI の
 * `session screen` の既定も、すべてこの大きさである。**出荷される見え方と、テストが
 * 見ている見え方が揃う。**
 *
 * # 初期オプションとして渡す（`resize()` で当て直さない）
 *
 * `cols` / `rows` は `ITerminalInitOnlyOptions` なので、**生まれたときから 120×40** に
 * できる。あとから `resize()` する形にすると、xterm の既定（80×24）で1回できてから
 * 直すことになり、**購読の1通目とサーバへのリサイズが余計に1往復増える**。
 */
export const TERMINAL_GRID: ITerminalInitOnlyOptions = { cols: 120, rows: 40 }

/**
 * **いま「操作中」の区画はどれか（文書に1枚だけ）。** 設計§5-4。
 *
 * 行数は入れ物の高さに追従するので、同じセッションを2枚並べて開くと、互いの行数を
 * 送り合って引っ張り合う。**送るのは操作中の1枚だけ**に絞る。列は全画面で 120 の
 * ままなので、元の「桁の引っ張り合いを消す」目的は壊れない。
 *
 * 初期値は**この文書で最初に現れた1枚**（`document.hasFocus()` を全員に与えない）。
 * 後片付けで自分が持ち主なら null に戻す（次の1枚が名乗れるように）。
 */
let activePane: object | null = null

export function TerminalPane({ cardId, shown = true }: Props) {
  const containerRef = useRef<HTMLDivElement>(null)
  // E2E から観測するための値。React の再レンダリングとは無関係に更新する
  const statusRef = useRef<HTMLDivElement>(null)
  // 実機からタッチの数字を読むための置き場所（`?touchdebug=1` のときだけ中身が入る）
  const debugRef = useRef<HTMLDivElement>(null)
  const [写せなかった字, set写せなかった字] = useState<string | null>(null)
  // 裏の PJT タブで手放すもの（[`PjtTabScope`]）。端末の中身と購読は残す
  const 表裏 = useRef<{ 裏へ: () => void; 表へ: () => void; 見える: () => void } | null>(null)
  // 端末が画面に出ているか。mount の effect と表裏の手が、呼ばれた時点の値を読む
  const shownRef = useRef(shown)
  useLayoutEffect(() => {
    shownRef.current = shown
    表裏.current?.見える()
  }, [shown])

  useKeptEffect(() => {
    const container = containerRef.current
    // 裏のタブでは ref が外れるので、要素を控えて書く
    const 札 = statusRef.current
    if (!container) {
      return
    }

    const store = useWsStore.getState()
    const term = new Terminal({ ...TERMINAL_OPTIONS, ...TERMINAL_GRID })

    // xterm 本体の文字幅の表は Unicode 6 で、✅ などの絵文字を幅1とみなす。絵文字のフォントは
    // 2桁ぶんの幅で描くので、次の字に被る。claude（Ink）が数える幅2と揃えるため 11 へ切り替える。
    // レンダラ（WebGL・DOM）より前の、文字を書き込む手前で行うので、どちらの道でも効く
    term.loadAddon(new Unicode11Addon())
    term.unicode.activeVersion = '11'

    term.open(container)

    /*
      **端末の面も、上下の端を地へぼかす**（利用者の指定・2026-12-02）。

      **汎用の見張り（`data-edge-fade-y`）には任せられない。** xterm 6 は DOM を
      スクロールさせない——`.xterm-viewport` は空で、`scrollTop` も `scrollHeight` も
      動かない（100行書いても 180/180。2026-12-02 に実測）。送りを握っているのは
      自前の `ScrollableElement` で、DOM の `scroll` も鳴らない。`.xterm-viewport` に
      印を付けても、溢れていないので何も起きない。

      **だからバッファの位置（`viewportY` と `baseY`）で決め、印は `.xterm` へ付ける。**
      文字を描く `.xterm-screen` は `.xterm-viewport` の兄弟なので、そちらへ mask を
      当てても文字は薄れない。`.xterm` は文字を描く層の親なので、mask が届く。
    */
    const 端 = term.element
    const 縁を写す = () => {
      if (!端) return
      const buffer = term.buffer.active
      const 上に = buffer.viewportY > 0
      const 下に = buffer.viewportY < buffer.baseY
      const edge = 上に && 下に ? 'both' : 上に ? 'start' : 下に ? 'end' : null
      if (edge === null) 端.removeAttribute('data-edge-y')
      else if (端.getAttribute('data-edge-y') !== edge) 端.setAttribute('data-edge-y', edge)
    }
    縁を写す()
    const 縁の購読 = term.onScroll(縁を写す)

    // 文字の大きさを、入れ物の幅から決めて当てる（設計§5・§6）。
    //
    // **桁は 120 のまま固定し、文字を縮めて幅に収める**（利用者の決定・2026-12-01）。
    // 1文字の幅は環境で変わる（5.5〜6.0px）ので、定数で持たず**測る**。測れない環境
    // （jsdom など）では 6px とみなし、`data-font-size-fallback` を付けて分かるようにする。
    //
    // **`devicePixelRatio` は使わない**——CSS px で測り、xterm も CSS px で描くため。
    const FONT_FAMILY = String(TERMINAL_OPTIONS.fontFamily)
    let disposed = false
    let fontTimer: ReturnType<typeof setTimeout> | undefined
    let appliedFont = Number(term.options.fontSize)
    let measuredOnce = false
    let fontsResolved = false
    // 行数を当てる関数。**定義は `cellHeightOf` の後ろ**（TDZ を避けるため、先に受け皿を置く）
    let applyRows: () => void = () => {}
    // 文字サイズが確定したことを、初期行数の担当へ知らせる受け皿（同じく TDZ を避ける）。
    // **測る前の行数を初期の1通として送らない**——10px のままの行数で送ると、
    // フォント確定後に行数が変わっても操作中でない区画は門で送られず、ずれが残る
    let notifyInitialRows: () => void = () => {}
    // 最後に当てた行数（設計§5-5）。**変わったときだけ**属性と `term.resize` を動かす
    // ——同じ寸法で見張りが続けて鳴るたびに書くと、見た目が変わらないのに画面を揺らす。
    let lastRows = -1
    // 1行の高さの控え。**文字の大きさが変わったときだけ測り直す**。
    // 毎回 `.xterm-screen` の高さ ÷ いまの行数 で測ると、行数を変えた直後に
    // 除数が変わって値が揺れ、同じ寸法でも行数が往復する（実測：見張りを続けて
    // 鳴らすと 39→38→… と動き続けた）。行の高さは文字の大きさで決まるので、
    // 文字を変えた所で捨てれば足りる。
    let cellHeightCache = 0

    const applyFontSize = () => {
      if (disposed) return
      // Web フォントを待っている間は測らない（測ると控えの 6px で縮めてしまう）
      if (!fontsResolved) return
      // 隠れている・まだ配置されていない入れ物は幅が 0。ここで縮めると、
      // 見えるようになった瞬間に縮んだ字で一瞬描かれる
      const width = container.clientWidth
      if (width <= 0) return
      const measured = measureCharWidth(FONT_FAMILY)
      let charWidthAt10 = measured
      if (measured < 0) {
        charWidthAt10 = 6
        container.dataset.fontSizeFallback = '1'
      } else {
        delete container.dataset.fontSizeFallback
      }
      const next = fontSizeFor(availableWidth(width), charWidthAt10)
      if (Math.abs(next - appliedFont) < 0.05) {
        // 大きさは変えない。ただし最初の測定だけは「測った」ことと結果を残す
        if (!measuredOnce) {
          measuredOnce = true
          container.dataset.fontSize = String(next)
          // 文字サイズが確定した。初期の行数はここから送ってよい
          notifyInitialRows()
        }
        return
      }
      measuredOnce = true
      appliedFont = next
      term.options.fontSize = next
      // 文字の大きさを変えたら行の高さも変わる。控えを捨てて測り直させる
      cellHeightCache = 0
      container.dataset.fontSize = String(next)
      // 文字の大きさが変わると行の高さも変わる。行数の決め直しは1フレーム待ってから行う。
      // ここではその契機だけ置き、中身はフェーズ3が足す。
      requestAnimationFrame(() => {
        if (!disposed) {
          applyRows()
          // **行数を当てた後**に知らせる（行の高さが変わって行数が動いた場合、
          // その値で初期の1通を作る）
          notifyInitialRows()
        }
      })
    }

    // Web フォントの遅延読込に備え、読めてから最初の測定をする
    const fontsReady = (document as Document & { fonts?: FontFaceSet }).fonts?.ready
    if (fontsReady === undefined) {
      fontsResolved = true
      applyFontSize()
    } else {
      void fontsReady.then(() => {
        if (disposed) return
        fontsResolved = true
        applyFontSize()
      })
    }

    const fontObserver = new ResizeObserver(() => {
      if (fontTimer !== undefined) clearTimeout(fontTimer)
      // **文字サイズの後に必ず行数も決め直す。** `applyFontSize` は差が小さいと早期に
      // 戻るが、高さだけ変わったときは行数を決め直す必要がある（設計§5）
      fontTimer = setTimeout(() => {
        applyFontSize()
        applyRows()
      }, FONT_DEBOUNCE_MS)
    })
    fontObserver.observe(container)

    // --- どの区画が「操作中」か（設計§5-4） -------------------------------
    //
    // 行数は入れ物の高さに追従する。2枚並べて開いたとき、**触った1枚だけ**が行数を
    // 送る。解除は窓の `blur` だけ（`pointerup` では解除しない——指を離した瞬間に
    // 行数が送れなくなるため）。初期は**この文書で最初に現れた1枚**。
    const self = {}
    let isActive = false
    // **最初に測れた行数は、操作中かどうかに関わらず1回だけ送る**（2026-12-01 の利用者の指摘）。
    // 送らないと、操作中でない区画は PTY が既定の 40 行のまま claude が描き、開いた直後に
    // 内容が上へ寄って下が黒く空く（その区画をクリックすると `switchTo` で送られて直る）。
    let measuredRows = false
    let sentInitialRows = false
    // 行数を送る待ち合わせ（150ms の trailing）。**初期の1通だけは操作中でなくても送る**
    let rowsTimer: ReturnType<typeof setTimeout> | undefined
    let pendingRows = DEFAULT_ROWS
    let initialPending = false
    const scheduleRows = (rows: number, initial: boolean) => {
      pendingRows = rows
      if (initial) initialPending = true
      if (rowsTimer !== undefined) clearTimeout(rowsTimer)
      rowsTimer = setTimeout(() => {
        rowsTimer = undefined
        if (disposed) return
        if (!isActive && !initialPending) return
        initialPending = false
        useWsStore.getState().resize(cardId, GRID_COLS, pendingRows)
      }, ROWS_DEBOUNCE_MS)
    }
    const sendInitialRows = () => {
      // **文字サイズが確定するまで送らない**（2026-12-01 のレビュー）。測る前の行数は
      // 既定 10px で計算した値で、フォント確定後に行数が変わっても、操作中でない区画は
      // 門で送られないため、ずれが残る
      if (disposed || sentInitialRows || !measuredRows || !measuredOnce) return
      sentInitialRows = true
      // 文字サイズの確定途中の一瞬の行数を送らないよう、同じ 150ms の待ちに乗せる
      scheduleRows(term.rows, true)
    }
    // 文字サイズの確定（`applyFontSize`）から呼べるようにする
    notifyInitialRows = sendInitialRows
    const sendNow = () => {
      if (!isActive || disposed) return
      useWsStore.getState().resize(cardId, GRID_COLS, term.rows)
    }
    const switchTo = () => {
      if (activePane === self && isActive) return
      activePane = self
      isActive = true
      // 真になった瞬間に、いまの行数を1回送る（デバウンスを待たない）
      sendNow()
    }
    if (activePane === null) {
      activePane = self
      isActive = true
    }
    const onWindowFocus = () => {
      if (activePane !== self) return
      isActive = true
      // **戻った瞬間に、いまの行数を送り直す**（2026-12-01 のレビュー）。窓を離れている間に
      // 高さが変わっていたら、次の resize まで古い行数のまま claude が描き続ける
      sendNow()
    }
    const onWindowBlur = () => {
      if (activePane === self) isActive = false
    }
    // **マウント時の `term.focus()` は名乗りに数えない。** 並べて描くと、最後に
    // 描いた1枚が焦点を奪って「初期は先に現れた1枚」が崩れる。焦点の出来事で
    // 名乗るのは、描き終わった後の操作から。
    let focusReady = false
    requestAnimationFrame(() => {
      if (!disposed) focusReady = true
    })
    const onFocusIn = () => {
      if (!focusReady) return
      switchTo()
    }
    window.addEventListener('focus', onWindowFocus)
    window.addEventListener('blur', onWindowBlur)
    container.addEventListener('focusin', onFocusIn)

    // スマホでソフトキーボードを出す道（設計§12・§13）。
    //
    // xterm はキーを**不可視の textarea**（`term.textarea`）で受け取る。そこへ焦点が
    // 入るとブラウザが「文字を打つ場所に入った」と判断してキーボードを出す——端末は
    // 1枚の面なので、**面のどこを触っても同じテキストエリアが掴まれる**。だから
    // 「入力欄でない場所」を押しても出ていた。
    //
    // # 状態で決めるのはやめ、場所で決める
    //
    // 「いま打てる状態か」を画面から判定する形にしていたが、**プロンプトが出ている
    // 通常状態では真になる**ので、ログの部分を押してもキーボードが出る（設計§12）。
    // いまは**入力欄が画面のどの行にあるか**を出し、触った行と突き合わせる（設計§13）。
    //
    // # 既定で塞ぎ、押されたときだけ開く
    //
    // **iOS は、信頼されたユーザ操作の中の `focus()` でしかキーボードを開かない。**
    // Android はもっと緩く「一度操作があれば以降は許可」なので、**焦点を遅らせるだけ
    // では漏れる**——だから塞ぐ側を既定にし、開けるのは押した操作の中だけにする。
    //
    // # タッチは、触った場所で入り／抜けする（設計§13）
    //
    // 「タッチでは焦点を一切渡さない」形にした時期があったが、**入力欄そのものを押しても
    // 何も起きない**——打つ道がボタン1つしか無くなった（利用者の観測・2026-09-05）。
    // いまは触った場所で分ける。
    //
    // ```
    // 入力欄の枠の中   → 入力可能にする（[`開く`]。焦点もキーボードも来る）
    // それ以外をタップ → 入力可能を抜ける（[`入力可能を抜ける`]。カーソルもキーボードも消える）
    // なぞり           → 焦点は動かさない（読んでいるだけなので、奪う理由が無い）
    // ```
    //
    // **マウスの経路は変えない。** PC はタップと違って、押した場所で打ち始めるのが自然。
    const helper = term.textarea

    /** ソフトキーボードを塞ぐ。**既定はこちら。** */
    const 塞ぐ = () => {
      if (helper) {
        helper.inputMode = 'none'
      }
    }

    /**
     * ソフトキーボードを開く。**押した操作の中から呼ぶこと。**
     *
     * iOS は**焦点が当たったままの `inputmode` の変更を読まない**ので、入れ直す。
     * 外して・当てて・戻す、の3つで1組になる。
     */
    const 開く = () => {
      if (!helper) {
        return
      }
      helper.blur()
      helper.inputMode = 'text'
      helper.focus()
    }

    /**
     * 入力可能を抜ける。**焦点そのものを外す**ので、カーソルもキーボードも消える。
     *
     * # 端末の隠し欄を塞ぐだけでは足りない
     *
     * **焦点は、本アプリの入力欄（`Composer`）にあることがある。** その状態で端末を
     * タップすると、外さないかぎり入力欄は焦点を持ったままで、**ブラウザがそれを画面内へ
     * 引き戻す**——関係ない所を押したのに入力欄へ飛び、キーボードも開いたままになる
     * （利用者の観測・2026-09-05）。だから、いま焦点を持っているものを名指しせずに外す。
     */
    const 入力可能を抜ける = () => {
      塞ぐ()
      const active = document.activeElement
      if (active instanceof HTMLElement && active !== document.body) {
        active.blur()
      }
    }

    // **閉じたら塞ぎ直す。** 戻さないと、次に端末をタップしただけで開いてしまい、
    // 直したはずの問題がそのまま戻る
    helper?.addEventListener('blur', 塞ぐ)
    塞ぐ()

    const setRendererLabel = (renderer: 'webgl' | 'dom') => {
      札?.setAttribute('data-renderer', renderer)
    }

    // WebGL は環境によっては使えない（ヘッドレスや古いGPU）。使えなければ既定の
    // DOM レンダラのまま動くので、失敗しても止めない
    //
    // **触る端末では、使えても載せない**（設計§9）。WebGL は文字を canvas へ絵として
    // 描くので **DOM に文字が1つも残らず、OS の長押し選択が付く先が無い**。DOM レンダラ
    // なら文字は本物の要素として並ぶので、**その場で普段どおり選べる**。
    //
    // 速さと引き換えである。**指で触る端末では選べることのほうが要る**——PC には
    // xterm 自身のマウス選択があるが、指にはそれが無く、代わりが1つも無かった。
    let webgl: WebglAddon | null = null
    const 載せる = () => {
      try {
        const addon = new WebglAddon()
        addon.onContextLoss(() => {
          // コンテキストを失ったまま放置すると描画が止まる。捨てて DOM レンダラへ戻す
          addon.dispose()
          webgl = null
          setRendererLabel('dom')
        })
        term.loadAddon(addon)
        webgl = addon
        setRendererLabel('webgl')
      } catch {
        webgl = null
        setRendererLabel('dom')
      }
    }
    const coarse = isCoarsePointer()
    if (coarse) {
      setRendererLabel('dom')
      // **解くのはここ1箇所。** レンダラを選ぶのと `user-select` を解くのは
      // **同じ1つの判断**である（canvas に描くなら解いても選ぶ対象が無い）。
      // 2箇所に分けて書くと、片方だけ直したときに**塞がったまま DOM で描く**という、
      // 遅いだけで選べない組み合わせが生まれる
      container.classList.add('terminal-selectable')
    } else if (shownRef.current) {
      載せる()
    } else {
      setRendererLabel('dom')
    }
    const 降ろす = () => {
      if (webgl === null) return
      webgl.dispose()
      webgl = null
      setRendererLabel('dom')
    }

    // 裏の端末は行数を名乗らず、WebGL の枠も持たない（ブラウザは16個ほどで古い物から捨てる）
    let 持っていた = false
    let 隠れた時の大きさ: ReturnType<typeof terminalSize> = null
    // キーの受け口はカードに1つ。同じカードの別の画面の端末が持って行くので、戻ったら取り直す
    let 受け口を取り直す = () => {}
    表裏.current = {
      裏へ: () => {
        持っていた = activePane === self
        隠れた時の大きさ = terminalSize(cardId)
        if (持っていた) activePane = null
        isActive = false
        降ろす()
      },
      表へ: () => {
        if (disposed) return
        受け口を取り直す()
        // 裏の間に別の画面が PTY の大きさを変えた時だけ、自分の大きさで画面ごと取り直す
        const いま = terminalSize(cardId)
        if (いま && (いま.cols !== 隠れた時の大きさ?.cols || いま.rows !== 隠れた時の大きさ.rows)) {
          applyRows()
          useWsStore.getState().resubscribeTerminal(cardId, GRID_COLS, term.rows)
        }
        if (持っていた) switchTo()
        持っていた = false
        if (!coarse && webgl === null && shownRef.current) 載せる()
      },
      見える: () => {
        if (disposed || coarse) return
        if (!shownRef.current) 降ろす()
        else if (webgl === null) 載せる()
      },
    }

    // --- フロー制御 -------------------------------------------------------
    const flow = createFlowController({
      thresholds: () => {
        const store = useWsStore.getState()
        return { high: store.flowHigh, low: store.flowLow }
      },
      onPause: () => useWsStore.getState().setFlow(cardId, 'pause'),
      onResume: () => useWsStore.getState().setFlow(cardId, 'resume'),
    })

    /**
     * 全画面フレームを**書き終えた**数。
     *
     * リモートの画面が作り直された瞬間を、外から観測できるようにするために持つ。
     * これが無いと、テストは「作り直しが済んだか」を待てず、**届く前の値を見て
     * 通ってしまう**（実際にそういうテストを書いて空振りさせた）。
     *
     * 数えるのは書き終えてからで、遡り位置を戻したあとにあたる。
     */
    let snapshots = 0

    const updateFlowIndicator = () => {
      const status = 札
      if (!status) {
        return
      }
      status.setAttribute('data-pending', String(flow.pending()))
      status.setAttribute('data-flow', flow.paused() ? 'paused' : 'running')
      // 一度でも止めたかは、瞬間の値を見張るより累計で見るほうが取りこぼさない
      status.setAttribute('data-pause-count', String(flow.pauseCount()))
      status.setAttribute('data-total-bytes', String(flow.totalBytes()))
      status.setAttribute('data-snapshots', String(snapshots))
    }

    const write = (payload: Uint8Array, afterWritten: (() => void) | null = null) => {
      const size = payload.length
      flow.begin(size)
      term.write(payload, () => {
        flow.done(size)
        // **書き終えてから呼ぶ。** `term.write` は非同期で、呼んだ直後には
        // まだバッファが作り直されていない（設計§9）
        afterWritten?.()
        updateFlowIndicator()
        if (!disposed) 縁を写す()
      })
      updateFlowIndicator()
    }

    /**
     * 作り直しの前に、いま遡っている位置を控える（設計§9）。
     *
     * リモートの全画面フレームは `term.reset()` を伴うので、遡って読んでいる最中に
     * 来ると**下端へ飛ぶ**。スマホではソフトキーボードの開閉や向きの変更で画面の
     * 大きさが変わり、そのたびに全画面フレームが届くので実際に踏む。
     *
     * **下端に居たなら何も返さない。** 遡っていた人だけを助ける形にしておけば、
     * ふだんの見え方は1バイトも変わらない。
     *
     * 戻した先が同じ内容とは限らない（作り直された画面は中身が違う）。ここは
     * **近くへ戻すことが目的**で、同じ行を指すことは狙わない。
     */
    const keepScrollback = (): (() => void) | null => {
      const buffer = term.buffer.active
      const distance = buffer.baseY - buffer.viewportY
      if (distance <= 0) {
        return null
      }
      return () => term.scrollLines(-distance)
    }


    // Enter まわりを読み替える（[`terminalKeyOverride`]）。
    // Shift+Enter は改行、Ctrl+Enter が送信。素の Enter は**画面次第**で、
    // 選択ダイアログが出ていれば確定、そうでなければ改行になる。
    //
    // **`term.input` を通すのが要点。** ここで `sendPtyInput` を直に呼ぶと送信口が
    // 2つになり、片方だけ直して片方が取り残される形の不具合を作る
    //
    // 画面は**関数で渡す**。この横取りの口はすべてのキーで呼ばれるので、素の Enter の
    // ときにしか読まれない形にしておく（[`visibleScreen`]）
    term.attachCustomKeyEventHandler((event) => {
      const override = terminalKeyOverride(event, () => visibleScreen(term))
      if (override === null) {
        return true
      }
      term.input(override)
      // **ブラウザの既定も止める。** xterm は隠しテキストエリアで入力を受けており、
      // 止めないと Shift+Enter がそこへ改行を入れ、それが別の入力として送られる
      // （こちらの ESC+CR の直後に改行が届き、結局そこで確定してしまう）
      event.preventDefault()
      // xterm の既定（Shift を無視して CR を送る）も止める。止めないと二重に届く
      return false
    })

    let 写し直しの最中 = false
    触った所を見張る()
    const osc52 = term.parser.registerOscHandler(52, (data) => {
      const 写す文字 = osc52Text(data)
      if (写す文字 !== null && !写し直しの最中) {
        const 扱い = コピーの合図の扱い(cardId)
        const 押して写してもらう = () => {
          if (container.checkVisibility?.() === false) {
            setCardError(cardId, 'コピーできませんでした。ターミナルに切り替えて、もう一度コピーしてください')
          } else {
            set写せなかった字(写す文字)
          }
        }
        if (扱い === 'write') {
          void copyToClipboard(写す文字).then((写せた) => {
            if (写せた) {
              set写せなかった字(null)
            } else {
              押して写してもらう()
            }
          })
        } else if (扱い === 'ask') {
          押して写してもらう()
        }
      }
      return true
    })

    /*
      **Shift ＋ 縦回しを、端末に食わせない**（`PJT画面の横スクロールをどこからでも効かせる`）。

      **端末のホイール購読は2つあり、止め方が違う。片方だけでは塞げない。**

      | 購読 | 何をする | 止め方 |
      |---|---|---|
      | 内部スクロール | 端末の箱を横へ動かす | 入口で `defaultPrevented` を見るので、**レール側の `preventDefault()` で止まる**（`lib/useRailPan.ts`） |
      | ここ | **スクロールバックがまだ無い間**、縦回しを ↑/↓ として claude へ送る | `defaultPrevented` を**見ない**ので、**この口でしか止まらない** |

      **レール側の手当てと重複していない。** 片方だけ見て「二重だ」と消すと、
      **起こした直後のセッションで、横へ送るたびに選択肢が上下に動く**——選択式の
      質問に答えている最中なら、答えが勝手に変わる。

      **返すのは `shiftKey` ＋ 縦のときだけ。** 修飾なしの縦まで止めると
      **端末の遡りが死ぬ**（要件は「通してよいのは横だけ」）。純横は
      `deltaY === 0` で向こうが自ら抜けるので、塞ぐ必要が無い。
    */
    term.attachCustomWheelEventHandler((event) => {
      if (event.shiftKey && event.deltaY !== 0) {
        return false
      }
      return true
    })

    // --- 橋（十字ボタン設計§2・§4・§5）----------------------------------
    //
    // 端末の中に閉じている「いま選択待ちか」を外へ出し、外から「意味」でキーを
    // 頼めるようにする2車線。**寿命も鍵も同じ**なので、同じ `useEffect` で登録し
    // 同じ `return` で解除する（片方だけ解除されると、消えた端末へ送り続ける）。
    //
    // 上り：フレームごとに判定して外へ出す。**見ている人が居るときだけ**画面を
    // 組み立てる——`keys.ts` の「打鍵ごとに全画面を組み立てない」という約束を、
    // フレームごとの経路にも通す。PC では購読者が0なので、ここは即座に戻る
    // **測り方は1つにまとめる。** フレームで測るのも、見ている人が現れて測るのも、
    // 大きさが変わって測るのも、同じ関数を通す
    const 測る = () => looksSelecting(visibleScreen(term))
    const unprobe = registerProbe(cardId, 測る)

    const parsed = term.onWriteParsed(() => {
      if (!hasWatcher(cardId)) {
        return
      }
      setSelecting(cardId, 測る())
    })

    // 下り：頼まれた「意味」をバイト列へ直して流す。**`term` そのものは渡さない**
    // （渡すと `reset` や `dispose` を外から呼べてしまい、`keepScrollback` と
    // `flow.begin`/`done` の対が壊せる）
    //
    // **第2引数の `false` が要点。** 型定義が「エスケープシーケンスには false を」と
    // 名指ししているのに加え、`true` にすると xterm が下端へ飛ばす——選択肢を読む
    // ために遡っていた位置が、キーを送るたびに消える
    const 送る = (key: TerminalKey) => {
      term.input(sequenceFor(key, term.modes.applicationCursorKeysMode), false)
    }
    const unregisterKeys = registerTerminal(cardId, 送る)

    // 3つ目の車線。**キーボードを開く手**を外へ出す（設計§12）。押すボタンは
    // 入力欄の帯に居る兄弟なので、直接は触れない
    const unregisterKeyboard = registerKeyboard(cardId, 開く)
    受け口を取り直す = () => {
      registerProbe(cardId, 測る)
      registerTerminal(cardId, 送る)
      registerKeyboard(cardId, 開く)
      // 静止した選択待ちの画面は次のフレームが来ないので、戻った時に測り直す
      measure(cardId)
    }

    // --- タッチで遡る（設計§3・§4・§7）---------------------------------
    //
    // xterm 6 にタッチの口は無い（同梱の `Gesture` は呼び出し0件・非公開、`scroll` の
    // 購読も0件）。**判断は [`createTouchScroller`] が持ち、ここは配線だけ**にする。
    // レンダラが実寸を書き込んでいる唯一の場所から引く。外側の入れ物を使うと、
    // **格子より入れ物が大きいぶんの余白**（設計§3-4）が混ざって遡る量がずれる
    const cellHeightOf = () => {
      const screen = container.querySelector('.xterm-screen')
      if (!(screen instanceof HTMLElement) || term.rows === 0) {
        return 0
      }
      return screen.clientHeight / term.rows
    }

    /**
     * 行数を決めるための1行の高さ。**ここだけ控える**。
     *
     * 触った位置から行を割り出す [`cellHeightOf`] は毎回測る（寸法が変われば
     * すぐ効かせたい）。一方、行数の決め直しで毎回測ると、行数を変えた直後に
     * 除数（いまの行数）が変わって値が揺れ、同じ寸法でも行数が往復する。
     */
    const cellHeightForRows = () => {
      if (cellHeightCache > 0) return cellHeightCache
      const cell = cellHeightOf()
      if (cell > 0) cellHeightCache = cell
      return cell
    }

    /**
     * 行数を入れ物の高さに合わせる（設計§5-2）。**列は常に 120**（利用者の決定）。
     *
     * ここでは送らない。`term.resize` が `onResize` を必ず鳴らすので、**送るかどうかは
     * `onResize` 側の門（操作中の1枚だけ・150ms）が決める**。
     */
    applyRows = () => {
      if (disposed) return
      const height = container.clientHeight
      if (height <= 0) return
      const cell = cellHeightForRows()
      if (cell <= 0) return
      const next = steadyRows(rowsFor(height, cell), term.rows)
      // **変わったときだけ書く**（初回は必ず書く）。同じ値で `term.resize` を呼ぶと
      // `onResize` が鳴り、送信の門が無駄に動く
      if (next === lastRows) return
      lastRows = next
      // ここから先は「測った行数」（高さも行の高さも読めていた）
      measuredRows = true
      container.dataset.rows = String(next)
      if (term.rows !== next) {
        term.resize(GRID_COLS, next)
      }
      // 行数が変わると、同じ出力でも送れる余地が変わる
      縁を写す()
    }

    // --- サーバとの接続 ---------------------------------------------------
    // **cols は常に 120。rows は操作中の画面だけ自分の行数、それ以外は既定40を名乗る**（設計§5-5）
    //
    // **購読より先に行数を決める**（2026-12-01 のレビュー）。以前は購読が先だったので、
    // 1通目が測る前の 40 を名乗り、claude がその大きさで描き始めていた。順序を入れ替え、
    // 測った行数を1通目から渡す（測れない環境では 40 のまま=正しい既定）。
    applyRows()
    const unsubscribe = store.subscribeTerminal(
      cardId,
      GRID_COLS,
      isActive ? term.rows : DEFAULT_ROWS,
      (kind, payload) => {
        const snapshot = kind === KIND_PTY_SNAPSHOT
        let restore: (() => void) | null = null
        if (snapshot) {
          // 「ここまでの画面はこれで正しい」という指示。作り直してから書く。
          // **控えるのは作り直しの前**——あとから読むと、遡っていた距離が消えている
          restore = keepScrollback()
          term.reset()
          term.write('', () => {
            写し直しの最中 = true
          })
        }
        write(payload, () => {
          if (snapshot) {
            写し直しの最中 = false
          }
          restore?.()
          if (snapshot) {
            snapshots += 1
          }
        })
      },
    )
    // 購読より前の `applyRows()` で測れていた場合（テストなど、最初から寸法がある環境）は、
    // 購読が既定の 40 を名乗った直後に、測った行数で上書きする
    sendInitialRows()

    /**
     * 触った高さが、いま画面の何行目に当たるか（可視領域の 0 起点）。読めなければ `null`。     *
     * **基準は `.xterm-screen` の上端**で、`cellHeightOf` と同じ場所から引く。外側の
     * 入れ物を使うと、格子より入れ物が大きいぶんの余白（設計§3-4）が混ざって1行ずれる。
     * 格子は下端へ貼り付けてあり上が切り落とされる（`alignContent: end`）ので、**上端は
     * 画面の外＝負の値になりうる**——`getBoundingClientRect()` はそれをそのまま返すので、
     * 触った点（同じく窓の座標）と引き算するだけで正しく揃う。
     *
     * **格子の外（上下の余白。設計§3-4）なら、範囲の外の数がそのまま返る。** ここで
     * 丸めたり弾いたりしない——**外かどうかを決める場所は [`rowInRange`] 1箇所**に
     * しておく。2箇所で弾くと、片方を壊しても落ちないぶんだけ見張りが緩む。
     */
    const rowAt = (clientY: number): number | null => {
      const screen = container.querySelector('.xterm-screen')
      const cell = cellHeightOf()
      if (!(screen instanceof HTMLElement) || cell <= 0) {
        // 高さが読めない間（隠れている・描き終わる前）。**割ると NaN か ±Infinity に
        // なる**ので、比較へ流さずここで諦める。流しても範囲の判定は偽と答えるため
        // 振る舞いは変わらない——**この番兵だけを外しても1本も落ちない**（フェーズ8 の実測）
        return null
      }
      return Math.floor((clientY - screen.getBoundingClientRect().top) / cell)
    }

    /**
     * その行は入力欄の中か。**決めるのは [`inputBoxRows`]、測るのはここ**（設計§13-2）。
     *
     * **カーソルの位置は基準（`baseY`）からの数**なので、遡っているぶんを足して画面の
     * 行へ直す。遡って画面の外に居るときは範囲の外の値になり、どの行とも一致しない
     * ——ログを読んでいる最中のタップで打ち始めることにはならない。
     */
    const 入力欄の行か = (row: number): boolean => {
      const buffer = term.buffer.active
      const cursorRow = buffer.cursorY + buffer.baseY - buffer.viewportY
      return rowInRange(inputBoxRows(visibleRows(term), cursorRow), row)
    }

    const scroller = createTouchScroller({
      cellHeight: cellHeightOf,
      scrollLines: (lines) => term.scrollLines(lines),
      canScroll: (direction) => {
        const buffer = term.buffer.active
        return direction < 0 ? buffer.viewportY > 0 : buffer.viewportY < buffer.baseY
      },
      now: () => performance.now(),
      raf: (callback) => requestAnimationFrame(callback),
      cancelRaf: (handle) => cancelAnimationFrame(handle),
    })

    const points = (event: TouchEvent) =>
      Array.from(event.touches, (touch) => ({ x: touch.clientX, y: touch.clientY }))

    // --- 実機から読むための数字（`?touchdebug=1` のときだけ）-----------------
    //
    // **合成タッチで通ることと、指で動くことは別**だった（フェーズ7）。実機で何が
    // 起きているかは実機でしか読めないので、読む口をここに置く。**既定では何も出さない**
    // ので、普段の画面は1ピクセルも変わらない。
    const debugOn =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).has('touchdebug')
    const tally = { start: 0, move: 0, end: 0, cancel: 0, grabbed: 0, uncancelable: 0 }
    const showDebug = (last: string) => {
      const node = debugRef.current
      if (!node) {
        return
      }
      const buffer = term.buffer.active
      const action =
        typeof getComputedStyle === 'function'
          ? getComputedStyle(container).touchAction
          : '?'
      // **1回だけ組み立てて使い回す。** ここは `touchmove` ごとに呼ばれるので、
      // 呼ぶたびに画面を作り直すと**なぞる速度で毎秒60〜120回 × 回数**になる——
      // **遅さを測るための口が、自分で遅くしていた**（コードレビュー対応13）
      const lines = visibleLines(term)
      node.textContent = [
        `${last} start=${tally.start} move=${tally.move} end=${tally.end} cancel=${tally.cancel}`,
        `握った=${tally.grabbed} 握れない回=${tally.uncancelable}`,
        `viewportY=${buffer.viewportY} baseY=${buffer.baseY} rows=${term.rows}`,
        `touch-action=${action} cell=${cellHeightOf().toFixed(1)}`,
        // **判定の材料をそのまま出す。** 「十字が出ない」を実機で踏んだとき、
        // 何を読んで偽になったのかは**その画面を見ないと分からない**。推測で直すと
        // 往復が増えるので、読む口をここに置く（既定では何も出ない）
        `選択待ち=${測る()} 論理行=${lines.length}`,
        // **場所で決める判定の材料も出す。** 「入力欄を押したのに入らない」を実機で
        // 踏んだとき、枠が何行目に見つかったのかは**その画面を見ないと分からない**
        `入力欄=${JSON.stringify(inputBoxRows(visibleRows(term), buffer.cursorY + buffer.baseY - buffer.viewportY))}`,
        '--- 末尾8行（判定はここを見る） ---',
        ...lines.slice(-8).map((l, i) => `${i}| ${l}`),
      ].join('\n')
    }

    /**
     * 触った点。**タップとなぞりを見分けるのと、当たった行を出すのに使う。**
     *
     * 見分ける必要が戻ってきたのは、行き先が3つに分かれたため（入る／抜ける／何もしない）。
     * 指が2本以上なら `null` のまま——ピンチはタップではない。
     */
    let 触れた: { x: number; y: number } | null = null
    /** 置いた点から離れた最大の距離（px）。これが小さいものだけをタップと呼ぶ。 */
    let 離れた = 0
    /**
     * タップと呼べる動きの幅（px）。
     *
     * **遡り始めるしきい値と同じ値を使う。** 別に持つと、「遡ってはいないがタップでもない」
     * という、どちらの道にも入らない動きが生まれる。
     */
    const TAP_SLOP = DEFAULT_TUNING.threshold

    // --- 文字は、その場で選ぶ（コピーの設計§9）------------------------------
    //
    // **ここには選択のコードが1行も無い。それが正解である。**
    //
    // 触る端末では WebGL を載せず DOM レンダラで描き（上）、`user-select` を解いて
    // ある（`terminal.css`）。**文字は本物の要素として画面に並んでいる**ので、長押しも
    // ハンドルも範囲選択も OS のコピーのメニューも、**ブラウザが勝手にやってくれる**。
    //
    // # 2度作って、2度捨てた
    //
    // | 版 | 何を作ったか | なぜ捨てたか（どちらも実機での観測） |
    // |---|---|---|
    // | 1 | xterm 自身の選択を長押しで動かす | 1行に帯が付くだけで範囲は伸ばせず、OS のメニューも出ない。**見た目だけ選択に似ていて中身が無い** |
    // | 2 | 文字を並べた面へ移る（`TextSheet`） | **面へ飛ばされること自体が嫌われた。**「その場で選べないなら、いっそ選べないほうがよい」 |
    //
    // **どちらもテストは緑だった。** 緑であることは、利用者が使えることを何ひとつ
    // 保証しない。
    //
    // # 邪魔をしないために、こちらが守ること
    //
    // ブラウザに任せる以上、**こちらの仕事は「邪魔をしない」ことだけ**になる。
    //
    // 1. **静止した指では `preventDefault()` を呼ばない。** 呼ぶと長押しの選択ごと
    //    消える。`lib/touch.ts` は**1ピクセルも動いていない間は握らない**ので、
    //    ここは既に満たされている——**壊さないこと**が仕事である
    // 2. **選んでいる最中のタップで、選択を捨てない**（下の `onTouchEnd`）

    /**
     * いま**この端末の中に**選ばれている文字。無ければ空文字。
     *
     * 画面のどこかが選ばれていることではなく、**選択の端がこの入れ物の中にあること**を
     * 見る。別の場所（トランスクリプトなど）で選んだものを、端末を触ったときに
     * 「選択中だから触らない」と読み違えないため。
     *
     * **端を両方とも見る。** 上から下へ選ぶか下から上へ選ぶかで、どちらが入れ物の中に
     * 残るかが変わる——片方だけ見ると、**向きによって答えが変わる判定**になる。
     *
     * 真偽ではなく**中身**を返すのは、「いま選ばれた」のか「選ばれたまま触られた」のかを
     * 触る前後の比較で見分けるためである（下の `onTouchEnd`）。
     */
    const 選ばれている文字 = () => {
      const 選択 = document.getSelection()
      if (!選択 || 選択.isCollapsed || 選択.rangeCount === 0) {
        return ''
      }
      const 端 = [選択.anchorNode, 選択.focusNode]
      if (!端.some((節) => 節 !== null && container.contains(節))) {
        return ''
      }
      return 選択.toString()
    }

    /** 指を置いた時点で選ばれていた文字。**離すときの比較の相手。** */
    let 触れる前の選択 = ''

    const onTouchStart = (event: TouchEvent) => {
      const 指 = points(event)
      触れた = 指.length === 1 ? 指[0] : null
      離れた = 0
      触れる前の選択 = 選ばれている文字()
      scroller.start(指)
      if (debugOn) {
        tally.start += 1
        showDebug('start')
      }
    }
    // **握ったかどうかだけを見て `preventDefault()` を決める。** 判断を2箇所に
    // 分けると、片方だけ直して片方が取り残される
    const onTouchMove = (event: TouchEvent) => {
      const 指 = points(event)
      if (触れた && 指.length === 1) {
        離れた = Math.max(離れた, Math.hypot(指[0].x - 触れた.x, 指[0].y - 触れた.y))
      }
      const grabbed = scroller.move(指)
      if (grabbed && event.cancelable) {
        event.preventDefault()
      }
      if (debugOn) {
        tally.move += 1
        if (grabbed) {
          tally.grabbed += 1
        }
        if (grabbed && !event.cancelable) {
          // **ここが正なら、原因は判断ではなくブラウザ側**（握ろうとしたのに握れない）
          tally.uncancelable += 1
        }
        showDebug('move')
      }
    }
    /**
     * 指が離れた。**行き先を決めるのはここ1箇所**（設計§13-1）。
     *
     * | 何が起きたか | 焦点 | `preventDefault()` |
     * |---|---|---|
     * | 入力欄の枠をタップ | [`開く`]（焦点＋キーボード） | **呼ばない** |
     * | それ以外をタップ | [`入力可能を抜ける`]（カーソルも消える） | 呼ぶ |
     * | なぞり | 動かさない（読んでいるだけ） | 呼ぶ |
     *
     * # 入るときに `preventDefault()` を呼ばない理由
     *
     * 呼ぶと**ブラウザ既定の「焦点の移し替え」まで止まる**。以前ここで無条件に
     * 呼んでいたせいで、本アプリの入力欄に焦点があるまま端末をタップすると、
     * **画面が入力欄へ引き戻されキーボードが開いた**（利用者の観測・2026-09-05）。
     * 止めたかったのは互換マウスイベントだけだったのに、道連れにしていた。
     *
     * 加えて、**iOS が「利用者の操作の中の `focus()`」と認めるかどうかに余計な変数を
     * 持ち込まない**。開けてよい唯一の場面なので、既定の邪魔をしない。
     *
     * # 抜けるとき・なぞりでは呼ぶ
     *
     * 止めないと `touchend` のあとにブラウザが `pointerdown`（`pointerType: 'mouse'`）を
     * 撃ち、**下の `onPointerDown` が焦点を渡してしまう**——タッチの経路で渡さなくても、
     * マウスの経路から回り込まれる。**E2E が実際にこれを捕まえた。**
     *
     * # なぞりでは焦点を動かさない
     *
     * 利用者が求めたのは「**タップ**したら抜ける」であって、遡って読む操作で打ちかけの
     * 文から焦点を奪う話ではない。
     */
    const onTouchEnd = (event: TouchEvent) => {
      // **いま選ばれたのなら、行き先の判断へ入らない**（コピー設計§9-3）。
      //
      // 長押しで選ぶと、指を離した瞬間にもここへ来る。**そのまま進むと
      // `入力可能を抜ける()` が焦点を外し、選んだそばから選択が消える。**
      //
      // ただし `preventDefault()` は呼ぶ。**互換マウスイベントを止めるため**で、
      // 止めないと `touchend` のあとに `pointerdown`（`pointerType: 'mouse'`）が来て
      // 下の [`onPointerDown`] が焦点を渡し、**選んだ文字の上にカーソルが出る**。
      const いまの選択 = 選ばれている文字()
      if (いまの選択 !== '' && いまの選択 !== 触れる前の選択) {
        触れた = null
        scroller.cancel()
        if (event.cancelable) {
          event.preventDefault()
        }
        if (debugOn) {
          tally.end += 1
          showDebug('end 選ばれた')
        }
        return
      }
      // **選ばれたまま触られたのなら、こちらでしまう。**
      //
      // ここを「選択があるなら常に触らない」で書くと、**端末が触れないまま固まる**——
      // 選択をしまうのは普通ブラウザの仕事だが、そのきっかけ（タップ）を上の
      // `preventDefault()` で毎回止めているので、**誰もしまえなくなる**。
      // 遷移を1本足したときに、既存の遷移と繋がってできた道である。
      //
      // **「触る前と同じ文字が選ばれたまま」を合図にする。** 選び直した場合は中身が
      // 変わるので上の枝へ行き、しまわれない。
      if (いまの選択 !== '') {
        document.getSelection()?.removeAllRanges()
      }
      // **決めるのは `scroller.end()` より先。** あちらは勢いが残っていれば滑り始め、
      // 滑れば `viewportY` が動く＝行の対応が変わる
      const 点 = 触れた
      const タップ = 点 !== null && 離れた <= TAP_SLOP
      const 行 = タップ && 点 ? rowAt(点.y) : null
      const 入る = 行 !== null && 入力欄の行か(行)
      scroller.end()
      触れた = null
      if (入る) {
        開く()
      } else {
        if (event.cancelable) {
          event.preventDefault()
        }
        if (タップ) {
          入力可能を抜ける()
        }
      }
      if (debugOn) {
        tally.end += 1
        showDebug(`end 行=${行 ?? '-'} 入る=${入る}`)
      }
    }
    const onTouchCancel = () => {
      触れた = null
      scroller.cancel()
      if (debugOn) {
        tally.cancel += 1
        showDebug('cancel')
      }
    }
    // **`{ passive: false }` でなければ `preventDefault()` は効かない。**
    container.addEventListener('touchstart', onTouchStart, { passive: false })
    container.addEventListener('touchmove', onTouchMove, { passive: false })
    container.addEventListener('touchend', onTouchEnd, { passive: false })
    container.addEventListener('touchcancel', onTouchCancel, { passive: false })

    const encoder = new TextEncoder()
    const dataSubscription = term.onData((data) => {
      useWsStore.getState().sendPtyInput(cardId, encoder.encode(data))
    })
    // **行数が高さに追従するので、いまここは鳴る**（2026-12-01 から。桁は 120 のまま、
    // 行数だけが変わる。設計§5-2・§14-1）。
    //
    // 十字の測り直しはここから外したまま（設計§14-11）。**輪の対策は「十字を端末へ
    // 重ねる」こと**（`InputDock` の絶対配置）で、resize を契機にしない理由は変わっていない
    // ——鳴るたびに測定すると、出し入れと判定が結び付いて輪になる。生きている契機は
    // **フレームが届いたときと、見ている人が現れたときの2つ**。
    // **送るのは操作中の1枚だけ・150ms の trailing**（設計§5-4・§5-6）。
    // cols は鳴った値をそのまま渡さず GRID_COLS（120）を渡す——全画面で同じ値を
    // 送ることを1か所で言い切る。
    const resizeSubscription = term.onResize(({ rows }) => {
      // **最初に測れた行数は、操作中でなくても1回だけ送る**（2026-12-01 の利用者の指摘）。
      // 開いた直後に内容が上へ寄るのは、この1通が無いと PTY が既定の 40 行のままで、
      // claude が 40 行ぶんだけ描くため。2通目からは下の門（操作中の1枚だけ）に任せる
      if (measuredRows && measuredOnce && !sentInitialRows) {
        sentInitialRows = true
        scheduleRows(rows, true)
        return
      }
      if (!isActive) return
      scheduleRows(rows, false)
    })

    // **窓の空き地を押しても、端末へ焦点を渡す**（設計§3-4 の余白への手当て）。
    //
    // 格子が入れ物より小さいとき、上に地の色の余白ができる。見た目は端末の一部
    // なので普通に押されるが、そこは `.xterm` の外なので xterm は拾わない——
    // **押しても打てない**という、原因のいちばん見えにくい形になる。
    //
    // `Terminal.focus()` は `preventScroll` 付きで textarea を掴むので、**窓は動かない**。
    //
    // # タッチはここで決めない（設計§14-9）
    //
    // `pointerdown` は**タップとなぞりを区別しない**。指を置いた瞬間に焦点を移すと、
    // **遡ろうとなぞるたびにソフトキーボードが出て**画面が半分隠れるうえ、入力欄に
    // 打ちかけの文があっても焦点を奪う。タッチは `touchend` まで待ち、**触った場所を
    // 見てから**決める（[`onTouchEnd`]）。
    //
    // 主ボタン以外（右クリック）でも移さない。
    const onPointerDown = (event: PointerEvent) => {
      // **触った区画が操作中になる**（タッチ・右クリックでも「触った」ことは同じ）
      switchTo()
      if (event.pointerType === 'touch' || event.button !== 0) {
        return
      }
      term.focus()
    }
    container.addEventListener('pointerdown', onPointerDown)

    // E2E から端末の内容を読むための取り出し口。
    //
    // WebGL や canvas で描いていると画面の文字は DOM に存在しないため、
    // 「ブラウザで実際に何が見えているか」をテストから確かめる手段が他に無い。
    // グローバルを汚さないよう、この要素にだけ生やしている（読み取り専用の用途）。
    ;(container as TerminalContainer).__terminal = term

    // マウント時の初期フォーカス。**塞いであるので、起こした直後にキーボードは出ない**。
    // 後から作られる区画もあるので、ほかの所で打っている利用者の焦点は奪わない
    const いまの焦点 = document.activeElement
    const 区画 = container.closest('[data-testid="session-view"]')
    if (shownRef.current && (いまの焦点 === null || いまの焦点 === document.body || 区画?.contains(いまの焦点))) {
      term.focus()
    }

    // 初期の行数も入れ物の高さから決める（既定40のままにしない）
    applyRows()

    return () => {
      disposed = true
      if (fontTimer !== undefined) clearTimeout(fontTimer)
      fontObserver.disconnect()
      container.removeEventListener('pointerdown', onPointerDown)
      container.removeEventListener('focusin', onFocusIn)
      window.removeEventListener('focus', onWindowFocus)
      window.removeEventListener('blur', onWindowBlur)
      if (rowsTimer !== undefined) clearTimeout(rowsTimer)
      // 自分が持っていたら次の1枚が名乗れるように戻す
      if (activePane === self) activePane = null
      container.removeEventListener('touchstart', onTouchStart)
      container.removeEventListener('touchmove', onTouchMove)
      container.removeEventListener('touchend', onTouchEnd)
      container.removeEventListener('touchcancel', onTouchCancel)
      // 滑っている最中に捨てられることがある。止めないと、消えた端末を触り続ける
      scroller.stop()
      parsed.dispose()
      osc52.dispose()
      // 端の印を追う購読（`term` より先に外す）
      縁の購読.dispose()
      // 受け口・送信待ちの列・選択待ちの値の3つとも片付く
      unregisterKeys()
      unregisterKeyboard()
      helper?.removeEventListener('blur', 塞ぐ)
      dataSubscription.dispose()
      resizeSubscription.dispose()
      unprobe()
      // 同じカードの端末が残ると `unsub_pty` が飛ばず、止めたままになって出力が来なくなる
      if (flow.paused()) useWsStore.getState().setFlow(cardId, 'resume')
      unsubscribe()
      webgl?.dispose()
      webgl = null
      表裏.current = null
      term.dispose()
      delete (container as TerminalContainer).__terminal
    }
  }, [cardId])

  // layout の段で走らせる。passive だと、表に来たタブの焦点の復元（layout）が先に
  // 操作中を奪い、隠れる側が「持っていた」と覚えられない
  useLayoutEffect(() => {
    表裏.current?.表へ()
    return () => 表裏.current?.裏へ()
  }, [cardId])

  return (
    /*
      **`min-w-0` が要る。** flex の子は既定で「中身より小さくならない」ので、
      これが無いと**格子の幅（720px）が入れ物の下限になり、入れ物が縮まない**。
      すると窓の中でスクロールする代わりに**ページ全体が横へ広がる**——狭い画面では
      帯も入力欄も一緒に流れることになり、窓にした意味が消える（実測で踏んだ）。
    */
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        ref={statusRef}
        data-testid="terminal-status"
        data-flow="running"
        data-pending="0"
        className="sr-only"
      />
      {/*
        **入れ物は「格子を覗く窓」である**（設計§3）。桁（120）は全画面で固定したまま、
        文字の大きさを入れ物の幅から決めて縮めるので、**横にはみ出さない**（2026-12-01 の
        利用者の決定）。見せ方は横と縦で違う。

        | 指定 | 何のためか |
        |---|---|
        | `overflowX: hidden` | 文字を縮めて収めるので、横にはみ出さない。**横スクロールバーを出さない**（利用者の指摘の1つ目） |
        | `overflowY: hidden` | 縦にはみ出したぶんは**切り落とす** |
        | `display: grid` ＋ `alignContent: end` | 格子を**下端へ貼り付ける**。行数が入れ物より少ない間（初期の40行）は、切り落とす側を上に寄せる |

        下端に貼り付けてよいのは、**読みたいものが必ず下にある**ため——選択肢は末尾5行に
        出るし、プロンプトも権限モードのフッタも下端にある。上へ押し出された行は、
        指でなぞる遡り（`lib/touch.ts`）でそのまま視界に入る。

        **`touchAction` は見た目ではなく、握れるかどうかを決める指定である。**
        未指定のままだと、1回目の `touchmove` で握っても3回目から `cancelable` が
        落ちて遡れなくなる（十字ボタン設計フェーズ1 の実測）。`none` ではなく `pan-x`
        にして、**横へ払う操作はブラウザに残す**——端末の面はもう横へはみ出さないが、
        払いを端末が握り潰さないことで、スマホの読み方の選択肢を残す。

        Tailwind のクラスではなく**素のスタイル**で書いてあるのは、綴りを間違えても
        黙って効かなくなる指定だからで、こうしておけば単体テストから実際の値を読める
        （jsdom は CSS を読まないので、クラス名の一致では綴り違いも効き目も捕まえられない）。
      */}
      <div
        ref={containerRef}
        data-testid="terminal"
        style={{
          touchAction: 'pan-x',
          display: 'grid',
          alignContent: 'end',
          overflowX: 'hidden',
          overflowY: 'hidden',
        }}
        /*
          **内側の四角い枠は付けない**（利用者の指定・2026-12-02）。前は `rounded-md` が
          角を丸め、`p-2` が四辺から8pxずつ削っていた——**区画の区切り線と二重**に見え、
          端末の桁がその分だけ減っていた。区画どうしの区切り線は区画の器が持つので残る。
        */
        className="bg-background min-h-0 min-w-0 flex-1 overflow-x-hidden p-1 shadow-[var(--lift-0)]"
      />
      {/*
        実機からタッチの数字を読む口（`?touchdebug=1` のときだけ中身が入る）。

        **合成タッチで通ることと、指で動くことは別**だった（フェーズ7）。実機で何が
        起きているかは実機でしか読めないので、URL を1つ変えるだけで読めるようにしてある。
        **既定では空**なので普段の画面には出ない——空の入れ物を常に置いているのは、
        条件付きで描くと React の再描画が要り、1本指の経路に手数が乗るため。
      */}
      {写せなかった字 !== null && (
        <CopyAsk key={写せなかった字} text={写せなかった字} onClose={() => set写せなかった字(null)} />
      )}
      <div
        ref={debugRef}
        data-testid="terminal-touch-debug"
        className="text-muted-foreground shrink-0 font-mono text-[10px] leading-tight whitespace-pre-wrap empty:hidden"
      />
    </div>
  )
}
