/**
 * 入力欄まわりの帯（十字ボタン設計§6・§10・§13）。
 *
 * `SessionView` のいままで `Composer` が居た位置に置き、**Esc ボタン ＋ 十字ボタン ＋
 * 入力欄**をまとめて持つ。
 *
 * # 購読をここに閉じる
 *
 * 「いま選択待ちか」を購読するのはこの部品だけにする。`SessionView` が購読すると、
 * 選択待ちの出入りのたびに帯もタブも両ビューも巻き込んで再描画される。
 *
 * # 印とテキストの結論を、ここで合わせる
 *
 * 権限確認は**アプリ自身が申告している**（`status.kind === 'waiting_permission'`）ので、
 * テキストで当てにいく必要がない。橋（`lib/terminalBridge.ts`）が運ぶのは**画面テキスト
 * から導いた結論だけ**で、出どころの違う2つの値はここで初めて合流する。
 *
 * # 見ている人が居なければ、端末は画面を組み立てない
 *
 * `useSelecting` の第2引数へ `coarse && !compact` を渡すことで、PC と横並びでは
 * **購読者が0のまま**になる。端末側（`TerminalPane`）はフレームごとに `hasWatcher` を
 * 見ているので、そこで止まる——**PC では解析コストが丸ごとゼロ**になる。渡し忘れると
 * PC でも毎フレーム画面を組み立てることになる。
 *
 * # Esc は入力方式によらず常に出す
 *
 * 要件が「常に出す」と決めているのに加え、**構造化ビューを見ているあいだは端末に
 * フォーカスが無く、物理の Esc も届かない**。PC でも押せる必要がある。
 *
 * これは別イシュー `スマホから作業を停止できない` が求めているボタンそのもので、
 * 同じものを2度作らないためにここで作る。
 */

import { AnimatePresence, motion } from 'motion/react'
import { useEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { KeyboardGlyph } from '@/components/ui/glyphs'
import { Composer } from '@/components/Composer/Composer'
import { Dpad } from '@/components/Dpad/Dpad'
import { requestEscRestore } from '@/lib/composerBridge'
import { EscHoldButton } from '@/components/InputDock/EscHoldButton'
import { PromptDock } from '@/components/PromptDock/PromptDock'
import { ScreenRelayDock } from '@/components/ScreenRelay/ScreenRelayDock'
import { isEnded, type SessionStatus } from '@/lib/protocol'
import type { CardId } from '@/lib/protocol'
import { useCoarsePointer, useLandscape } from '@/lib/pointer'
import { openKeyboard, sendTerminalKey, useSelecting } from '@/lib/terminalBridge'
import { REWIND_BLOCK_REASON, rewindBlockOf } from '@/lib/rewind'
import { useRewindView } from '@/stores/rewind'
import { pushCardNotice, useSessionPrompt, useSessionRelay } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'

interface Props {
  cardId: CardId
  status: SessionStatus
  /**
   * このカードを抱えている PC。**素通しするだけ**で、ここでは使わない
   * （画像添付 設計§9-2——添付の口を出すかどうかを `Composer` が決める）。
   *
   * **必ず在る。** `hostOf()` はローカルモードでも文字列（`"local"`）を返す。
   */
  host: string
  /**
   * 横並び表示（グループビュー）で使うときは**十字を出さない**。
   *
   * 理由は「12個は多い」ではなく、**宛先が1つに定まらない**から。決定を離した瞬間に
   * 発火させるのと同じ論理で、宛先が曖昧なまま方向キーを撃つのは誤爆のコストが
   * 非対称すぎる。**Esc は出す**（宛先が一意で、取り消しは安全側の操作）。
   */
  compact?: boolean
  /**
   * ターミナルのタブを見ているか。**十字はこれが真のときだけ出す。**
   *
   * 設計§6 は「タブによらず出す」と決めたが、あれは **Esc の話**だった。方向キーは
   * **見えている端末を操作する道具**なので、構造化ビューを見ているあいだに出しても
   * 意味が無いどころか、押すと**見えていない端末へキーが飛ぶ**。
   *
   * **Esc はこれまでどおりタブによらず出す**（止めるのは、見ていなくてもしたい）。
   */
  terminalShown?: boolean
}

export function InputDock({
  cardId,
  status,
  host,
  compact = false,
  terminalShown = true,
}: Props) {
  const ended = isEnded(status)
  const coarse = useCoarsePointer()
  const landscape = useLandscape()
  const escRef = useRef<HTMLButtonElement>(null)

  // **ここが「見ている人」の正体。** 偽のあいだは購読そのものが起きない。
  // 端末を見ていないときも偽にする——出せない場面で画面を読む理由が無い
  const watching = coarse && !compact && terminalShown
  const selecting = useSelecting(cardId, watching)
  const prompt = useSessionPrompt(cardId) ?? null
  const relay = useSessionRelay(cardId) ?? null
  const rewind = useRewindView(cardId)
  const stopped = rewind.outcome !== null && !rewind.outcome.ok && rewind.outcome.stopped_screen != null
  const answering = prompt !== null || relay !== null || stopped
  // **終了したカードでは出さない。** 層のほうは `!ended` を見ていたのに、こちらが
  // 見ていなかったので、**十字が無いのに「表示しました」と読み上げていた**
  const show =
    watching &&
    !ended &&
    !answering &&
    (status.kind === 'waiting_permission' || selecting)

  const openRewindList = () => {
    const block = rewindBlockOf({ status, hasPrompt: prompt !== null, hasRelay: relay !== null, rewinding: rewind.running })
    if (block !== null) {
      pushCardNotice(cardId, REWIND_BLOCK_REASON[block])
      return
    }
    if (!useWsStore.getState().sendInput(cardId, '/rewind', [])) {
      pushCardNotice(cardId, 'サーバへ繋がっていないので、巻き戻す発言を選べませんでした')
    }
  }

  // 消える要素にフォーカスがあるなら、消える前に常在の Esc へ移す（設計§12）
  useEffect(() => {
    if (show) {
      return
    }
    const active = document.activeElement
    if (active instanceof HTMLElement && active.closest('[data-testid="dpad"]')) {
      escRef.current?.focus()
    }
  }, [show])

  return (
    <div data-testid="input-dock" className="flex shrink-0 flex-col gap-2">
      {/*
        **答えを待つ質問・許可・計画の確認は、入力欄の真上に出す**（操作の強化 設計§3-1）。
        購読は `PromptDock` の中に閉じる——待ちの出入りで入力欄や十字を再描画しない。
        端末を見ているときも、横並びでも同じ台が出る（`compact` で分岐しない）。
      */}
      <PromptDock cardId={cardId} />
      {/*
        **質問・許可・計画のどれにも当たらないターミナルの選択**（画面の中継）と、巻き戻しの
        実行中・結果をここに出す（操作の強化 設計§4-4・§4-5）。応答の台と同じ場所・同じ作りで、
        `PromptDock` が出ているあいだは中継を出さない（応答の台を優先）。
      */}
      <ScreenRelayDock cardId={cardId} />
      {/*
        出入りを支援技術へ伝える。**空のまま先に DOM へ置く**——支援技術は
        動的な変化しか読まないので、あとから領域ごと現れても読まれない。
        `assertive` は使わない（頻繁な出入りで読み上げを潰し続ける）
      */}
      <div
        role="status"
        aria-live="polite"
        data-testid="dpad-live"
        className="sr-only"
      >
        {show ? '方向キーを表示しました' : ''}
      </div>

      {/*
        **Esc は入力欄と同じ行に置く。** 別の行にすると、それだけで端末が1行ぶん
        短くなる——スマホでは端末の高さがそのまま読める量なので、帯は1行でも惜しい
        （利用者の要望・2026-08-15）
      */}
      <div className="flex items-end gap-2">

      {/*
        **縦でも端末へ重ねる**（設計§10 の訂正。実機で3度踏んだ輪の対処 ＋ 利用者判断）。

        十字が出入りするたびに帯の高さが変われば、端末が縮み／伸びし、
        `ResizeObserver → fit.fit() → resize` が PTY まで飛ぶ（2026-12-01 から
        **行数が高さに追従するので、この resize は実際に鳴る**）。すると
        TUI が描き直し、その画面がまた判定へ戻ってくる——**出す条件が、出したことで
        変わる輪**になる。

        待たせて damping しようとしたが、**周期が伸びるだけで止まらなかった**（0.1.22）。
        測る契機を足すと**また回り出した**（0.1.23）。原因は damping の不足ではなく、
        **出入りと端末の大きさが結ばれていること**そのものにある。

        **結び目を切る。** 縦でも**端末へ重ねる**（`absolute`）ことで、出入りしても
        レイアウトが1ピクセルも動かない——**リサイズが飛ばない＝輪が原理的に成立しない**。

        一度は「場所を常に空けておく」形にしたが、**端末が短くなりすぎた**（利用者判断・
        2026-08-15）。重ねれば端末の長さを保ったまま輪も消える。

        **置くのは右下。** 選択肢は必ず末尾5行に出るが、**行の左側から書かれる**ので
        右側は空いていることが多い。親指も届く。下端そのものには重ねない（`bottom-28`
        ぶん浮かせて、Esc と入力欄の帯の上に置く）。
      */}
      {watching && !ended && (
        <div
          data-testid="dpad-slot"
          data-shown={show ? 'true' : 'false'}
          // **どちらの向きでも `absolute`。** 縦だけ流れに入れると、そこだけ
          // 出入りで高さが動いて輪が戻る
          className={
            landscape
              ? 'pointer-events-none absolute top-1/2 right-6 z-20 -translate-y-1/2'
              : 'pointer-events-none absolute right-4 bottom-28 z-20'
          }
        >
          <AnimatePresence initial={false}>
            {show && (
              <motion.div
                data-testid="dpad-layer"
                data-place={landscape ? 'overlay' : 'stacked'}
                initial={{ opacity: 0, scale: 0.85 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{
                  opacity: 0,
                  scale: 0.85,
                  transition: { duration: 0.15, ease: [0.3, 0, 1, 1] },
                }}
                // バネは duration 系で書く。物理系を混ぜると duration 系が無効になる
                transition={{ type: 'spring', visualDuration: 0.22, bounce: 0.35 }}
                className="pointer-events-auto"
              >
                <Dpad onKey={(key) => sendTerminalKey(cardId, key)} />
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

        <EscHoldButton
          ref={escRef}
          disabled={ended}
          touch={coarse}
          onFire={() => {
            // 先に戻す。送信の取り消し（`cancel_input`）は、端末の Esc より先に出す
            requestEscRestore(cardId)
            sendTerminalKey(cardId, 'esc')
          }}
          onDoubleTap={openRewindList}
        />
        <Composer
          cardId={cardId}
          status={status}
          host={host}
          className="min-w-0 flex-1"
          leading={
            /*
              **端末へ打つための、唯一の入口**（設計§12）。

              端末をタップしただけではキーボードが出ない作りにしたので、**打ちたいときに
              押す場所**が要る。押さないと出ないぶん手数が1つ増えるが、**詰まない**——
              ボタンは端末を見ているあいだ常にここに在る。

              # なぜ「押した操作の中」でなければならないか

              **iOS は、信頼されたユーザ操作の中の `focus()` でしかキーボードを開かない。**
              待ち行列へ積んで後から流すと印が外れて**二度と開かない**ので、[`openKeyboard`]
              は間隔を空けずにその場で呼ぶ（キーの送信とはそこが違う）。

              # 端末からフォーカスを奪わない…とはしない

              Esc とは逆で、**こちらは焦点を動かすことが仕事**である。`onMouseDown` で
              既定を止めると、`focus()` の相手が変わってしまう。
            */
            watching && !ended && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="keyboard-key"
                aria-label="キーボードを出す"
                title="端末へ文字を打つ（キーボードを出します）"
                onClick={() => openKeyboard(cardId)}
              >
                <KeyboardGlyph className="size-4" />
              </Button>
            )
          }
        />
      </div>
    </div>
  )
}
