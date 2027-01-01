/**
 * 構造化ビュー本体（設計§10）。
 *
 * # 仮想化する理由
 *
 * 履歴は数万ノードまで育つ。全部を DOM に置くとスクロールが破綻するので、
 * 見えている範囲だけを描く。行の高さは開け閉めで変わるため、実測（`measureElement`）に
 * 任せる。
 *
 * # 末尾追従
 *
 * 作業中のセッションでは履歴が増え続ける。末尾を見ているときだけ自動で追従し、
 * 過去を読んでいる最中は引き戻さない（`anchorTo: 'end'` + `followOnAppend`）。
 * 引き戻すと「読んでいる途中で勝手に飛ぶ」という、いちばん困る挙動になる。
 */

import { defaultRangeExtractor, useVirtualizer, type Range, type Virtualizer } from '@tanstack/react-virtual'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { report } from '@/lib/clientLogs'
import { bodyIdOf, outerIndexOf, outerItemsOf, outerKeyOf, paneIdOf, visibleRangeOf } from '@/lib/foldBody'
import { resolveEndThreshold } from '@/lib/tailAnchor'
import { keepAtEnd } from '@/lib/keepAtEnd'
import type { CardId, SessionStatus } from '@/lib/protocol'
import { SENT_ECHO_PREFIX } from '@/stores/sentEcho'
import { foldSpansOf, getNode, isSubagentView, ownerCardOf, panesOf, useTranscript, type FlatRow, type PaneSpan } from '@/stores/transcript'
import { useSessionCard } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'
import { ChevronGlyph } from '@/components/ui/glyphs'
import { FoldBody } from './FoldBody'
import { AgentPane, PaneSlot, estimatedPane, type BodyHandle, type BodyMemory } from './InnerList'
import { RowShell } from './RowShell'
import { ESTIMATED_ROW, PLANE_STEP_REM, measureShownRow } from './rowModel'
import { useFoldReveal } from './useFoldReveal'
import { useToggleAnchor } from './useToggleAnchor'
import { showsWorking, TranscriptWorking, WORKING_FOOTER_PX } from './TranscriptWorking'
import { useKeptEffect } from '@/lib/pjtTabScope'

/** 「末尾を見ている」とみなす余白（px）。 */
const END_THRESHOLD = 80

function transcriptRange(range: Range) {
  if (range.endIndex + range.overscan < range.count - 1) return defaultRangeExtractor(range)
  const startIndex = Math.min(range.startIndex, Math.max(0, range.count - 12))
  return defaultRangeExtractor({ ...range, startIndex })
}

/**
 * 履歴の中のある行へ運ぶ依頼（検索の当たり・変更ファイルの一覧からの「履歴で見る」）。
 *
 * **`nonce` が変わるたびに1回運ぶ。** 同じ行へ続けて頼んでも動くように、行の番号ではなく
 * 依頼の回数で見分ける。`refine` は行が見えたあとに毎フレーム呼ばれ、`true` を返したら終わり
 * （行の中の当たりの位置を合わせる用）。
 */
export interface TranscriptJump {
  nodeId: string
  nonce: number
  refine?: (box: HTMLElement) => boolean
}

const JUMP_FRAME_LIMIT = 90

const RUNNING: SessionStatus = { kind: 'working' }

function rowElementOf(box: HTMLElement, rowId: string): HTMLElement | null {
  for (const element of box.querySelectorAll<HTMLElement>('[data-row-id]')) {
    if (element.dataset.rowId === rowId) {
      return element
    }
  }
  return null
}

function isWaitingRow(cardId: CardId, row: FlatRow | undefined): boolean {
  if (row?.kind === 'queued-more') return true
  return row?.kind === 'node' &&
    (row.id.startsWith(SENT_ECHO_PREFIX) || getNode(cardId, row.id)?.node.kind === 'queued_message')
}

export function TranscriptTree({
  cardId,
  jump = null,
  topInset = 0,
  running,
}: {
  cardId: CardId
  running?: boolean
  jump?: TranscriptJump | null
  topInset?: number
}) {
  const rows = useTranscript(cardId)
  const spans = foldSpansOf(cardId)
  const panes = panesOf(cardId)
  const 最新の行 = useRef(rows)
  最新の行.current = rows
  const 仮想化 = useRef<Virtualizer<HTMLDivElement, Element> | null>(null)
  const subscribeTranscript = useWsStore((state) => state.subscribeTranscript)
  const scrollRef = useRef<HTMLDivElement>(null)
  const statusRef = useRef<HTMLDivElement>(null)
  const owner = useSessionCard(ownerCardOf(cardId))
  const asked = running === undefined ? owner?.status : running ? RUNNING : undefined
  const sessionStatus = owner?.agent_connected === false ? undefined : asked
  const working = showsWorking(sessionStatus) && rows.length > 0
  const footer = working ? WORKING_FOOTER_PX : 0

  // 開いている間だけ購読する。閉じたカードの履歴を受け取り続けない。
  // **裏のタブでは続ける**——やめると履歴が捨てられ、開いていた行や位置が戻らない
  useKeptEffect(
    () => (isSubagentView(cardId) ? undefined : subscribeTranscript(cardId)),
    [cardId, subscribeTranscript],
  )

  const items = useMemo(() => outerItemsOf(rows, spans, panes), [rows, spans, panes])
  const 最新の項目 = useRef(items)
  最新の項目.current = items
  const 中の位置 = useRef(new Map<string, BodyMemory>())
  const 中の箱 = useRef(new Map<string, BodyHandle>())
  const 末尾を見届ける = useRef<(() => void) | null>(null)
  useKeptEffect(() => () => 末尾を見届ける.current?.(), [])
  const 末尾を手放す = useCallback(() => 末尾を見届ける.current?.(), [])
  const 末尾に留める = useCallback((box: HTMLElement) => {
    末尾を見届ける.current?.()
    末尾を見届ける.current = keepAtEnd(box, () => 仮想化.current?.scrollToEnd({ behavior: 'auto' }))
  }, [])
  const 見出しの位置 = useCallback(
    (index: number) => 仮想化.current?.getOffsetForIndex(outerIndexOf(最新の項目.current, index), 'center')?.[0],
    [],
  )
  const toggle = useToggleAnchor({
    cardId,
    scrollRef,
    virtualizerRef: 仮想化,
    rowsRef: 最新の行,
    headOffset: 見出しの位置,
    onHush: 末尾を手放す,
  })
  const { suppressed: anchorSuppressed, hush, onToggle, onToggleBody, reset: resetToggle } = toggle

  const itemKey = useCallback(
    (index: number) => {
      const item = items[index]
      return item ? outerKeyOf(rows, item) : index
    },
    [items, rows],
  )
  /*
    **末尾の行が残ったまま、その上に行が入った時も末尾を追う。** 送ったばかりの吹き出しや
    読まれていない待ちは末尾に居続けるので、続きはその上へ入る。`followOnAppend` は末尾の行が
    替わった時しか動かず、入った行の高さの分だけ末尾から離れて残る。
    末尾に居たかは、新しい並びを仮想化へ渡す前に聞く。

    **末尾に増えた時も、しばらく見届ける。** 送った瞬間は、背の高い下書きが消えて入力欄が縮み、
    同じコマで吹き出しが本当の高さへ伸びる。`followOnAppend` が寄せるのは増えた時の1回だけなので、
    会話が1画面に満たないと、縮んだ分だけ上へ詰められて末尾から離れて残る。
  */
  const 末尾に居る = useRef(true)
  const 前の並び = useRef<{ count: number; last: string | number | null }>({ count: 0, last: null })
  const 末尾の鍵 = items.length > 0 ? itemKey(items.length - 1) : null
  const 上に入った =
    末尾の鍵 !== null && 末尾の鍵 === 前の並び.current.last && items.length > 前の並び.current.count &&
    !anchorSuppressed && (仮想化.current?.isAtEnd(END_THRESHOLD) ?? false)
  const 末尾に増えた =
    前の並び.current.last !== null && 末尾の鍵 !== 前の並び.current.last && items.length > 前の並び.current.count &&
    !anchorSuppressed && 末尾に居る.current && (仮想化.current?.isAtEnd(END_THRESHOLD) ?? false)
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const item = items[index]
      return item && item.kind !== 'row' ? estimatedPane(item) : ESTIMATED_ROW
    },
    indexAttribute: 'data-outer-index',
    measureElement: measureShownRow,
    // 並び替えや開け閉めで位置がずれるため、添字ではなくノードIDで同一性を見る。
    // 添字にすると、上に行が増えるたびに実測した高さが誤って捨てられる
    getItemKey: itemKey,
    anchorTo: 'end',
    followOnAppend: true,
    // 開け閉めの間だけ負にして、末尾へ引き直す枝を黙らせる（`lib/tailAnchor.ts`）
    scrollEndThreshold: resolveEndThreshold(anchorSuppressed, END_THRESHOLD),
    overscan: 8,
    rangeExtractor: transcriptRange,
    paddingStart: topInset,
    scrollPaddingStart: topInset,
    paddingEnd: footer,
    scrollPaddingEnd: footer,
  })
  仮想化.current = virtualizer

  /*
    **上を読んでいる間だけ「最新へ」を浮かせる**（2026-12-13・利用者の指定）。

    **末尾を見ているかは、スクロールのたびに DOM の実測で決める。** 仮想化の
    `isAtEnd()` を描画の中で呼ぶと内部再計算と描き直しが輪になるので、既にある
    末尾判定（`data-at-end` の覗き口）と同じ値の取り方にそろえてある。

    **状態を変えるのは跨いだときだけ**（`set続きがある` は同じ値を渡しても描き直さない）——
    スクロールのたびに描き直すと、数万行の仮想化には重い。
  */
  const [続きがある, set続きがある] = useState(false)
  const 末尾かを見る = useCallback(() => {
    const box = scrollRef.current
    if (!box) {
      return
    }
    const 続き = box.scrollHeight - box.clientHeight - box.scrollTop > END_THRESHOLD
    if (box.clientHeight > 0) {
      末尾に居る.current = !続き
    }
    set続きがある(続き)
  }, [])
  useLayoutEffect(() => {
    前の並び.current = { count: items.length, last: 末尾の鍵 }
    const box = scrollRef.current
    if ((!上に入った && !末尾に増えた) || !box || box.clientHeight === 0) {
      return
    }
    virtualizer.scrollToEnd({ behavior: 'auto' })
    末尾に留める(box)
    // 並びが替わった描画でだけ動かす
  }, [items])
  /*
    **待っている指示の下に、後から操作（取消・今送る）が出た時も末尾を追う。** 行の数は変わらないので
    上の見届けは動かず、操作が入力欄の後ろへ半分隠れる。追うのは待っている行だけ——
    ほかの行の背は、利用者が開け閉めして変える。
  */
  const 総高 = virtualizer.getTotalSize()
  const 待ちの背 = isWaitingRow(cardId, rows.at(-1)) ? virtualizer.measurementsCache.at(-1)?.size : undefined
  useLayoutEffect(() => {
    const box = scrollRef.current
    if (待ちの背 === undefined || !末尾に居る.current || anchorSuppressed || !box || box.clientHeight === 0) {
      return
    }
    末尾に留める(box)
    // 待っている行の背が変わった描画でだけ動かす
  }, [待ちの背])
  // 裏の PJT タブでは仮想化が送る箱を手放し、その間に増えた行を追わない。
  // 末尾に居たまま移ったなら、戻った時に新しい末尾へ寄せる
  const 一度隠れた = useRef(false)
  useLayoutEffect(() => {
    if (一度隠れた.current && 末尾に居る.current) {
      virtualizer.scrollToEnd({ behavior: 'auto' })
    }
    return () => {
      一度隠れた.current = true
    }
  }, [virtualizer])
  useKeptEffect(() => {
    const box = scrollRef.current
    if (!box) {
      return
    }
    let hidden = box.clientHeight === 0
    const shown = new ResizeObserver(() => {
      const back = hidden && box.clientHeight > 0
      hidden = box.clientHeight === 0
      if (back && 末尾に居る.current) {
        末尾に留める(box)
      }
    })
    shown.observe(box)
    return () => shown.disconnect()
  }, [])
  const resetManual = useCallback(() => {
    resetToggle()
    for (const body of 中の箱.current.values()) body.reset()
  }, [resetToggle])
  useLayoutEffect(() => {
    const open = new Set(items.map((item) => outerKeyOf(rows, item)))
    const keep = (list: readonly PaneSpan[]) => {
      for (const pane of list) {
        open.add(paneIdOf(rows[pane.from]!.id))
        keep(pane.panes)
      }
    }
    keep(panes)
    for (const key of 中の位置.current.keys()) if (!open.has(key)) 中の位置.current.delete(key)
  }, [items, rows, panes])
  useLayoutEffect(() => {
    const box = scrollRef.current
    if (!box) return
    const write = () => {
      if (box.clientHeight > 0) box.style.setProperty('--view-h', `${box.clientHeight}px`)
    }
    write()
    const sized = new ResizeObserver(write)
    sized.observe(box)
    return () => sized.disconnect()
  }, [])
  const alignedToEnd = useRef(false)
  const { layer, quiet, rescan } = useFoldReveal({
    cardId, rows, items, scrollRef, virtualizer, suppressed: anchorSuppressed, updateTail: 末尾かを見る,
    resetManual, placed: alignedToEnd, atEnd: 末尾に居る,
  })
  const 跳び終えた依頼 = useRef(0)
  useEffect(() => {
    if (jump === null || 跳び終えた依頼.current === jump.nonce) {
      return
    }
    hush()
    let frame = 0
    let calm = 0
    let id = 0
    const step = () => {
      frame += 1
      const box = scrollRef.current
      let settled = false
      if (box) {
        const detail = 最新の行.current.findIndex((row) => row.kind === 'agent-detail' && row.ownerId === jump.nodeId && row.expanded)
        const index = detail >= 0 ? detail : 最新の行.current.findIndex((row) => row.id === jump.nodeId)
        const element = index >= 0 ? rowElementOf(box, 最新の行.current[index]!.id) : null
        const outer = index >= 0 ? outerIndexOf(最新の項目.current, index) : -1
        const item = 最新の項目.current[outer]
        const body = item && item.kind !== 'row'
          ? (item.kind === 'body' ? bodyIdOf : paneIdOf)(最新の行.current[item.head]!.id)
          : null
        if (element) {
          const area = box.getBoundingClientRect()
          const shown = element.getBoundingClientRect()
          const bottom = area.bottom - (parseFloat(getComputedStyle(box).getPropertyValue('--overlay-scroll-bottom-inset')) || 0)
          const tall = shown.height > (bottom - area.top) * 0.6
          const gap = shown.top + shown.height / 2 - (area.top + (bottom - area.top) / 2)
          settled = tall ? shown.top < bottom && shown.bottom > area.top : Math.abs(gap) < 40
          if (element.closest('[data-fold-scroll]')) {
            const { top, bottom: low } = visibleRangeOf(element, area.top, bottom)
            const middle = shown.top + shown.height / 2
            settled = tall ? shown.top < low && shown.bottom > top : middle > top && middle < low
          }
        }
        if (!settled && index >= 0) {
          virtualizer.scrollToIndex(outer, { align: 'center' })
          if (body) 中の箱.current.get(body)?.toRow(index)
        }
        calm = settled ? calm + 1 : 0
        if (calm >= 2 && (jump.refine?.(box) ?? true)) {
          跳び終えた依頼.current = jump.nonce
          return
        }
      }
      if (frame >= JUMP_FRAME_LIMIT) {
        跳び終えた依頼.current = jump.nonce
        return
      }
      id = requestAnimationFrame(step)
    }
    id = requestAnimationFrame(step)
    return () => cancelAnimationFrame(id)
  }, [jump, virtualizer, hush])

  const 最新へ = useCallback(() => {
    /*
      **ここで隠さない。** 滑らかに送っている途中は「まだ末尾ではない」ので、
      隠すとスクロールの合図でまた出る——押した瞬間にちらつく。**消えるのは
      末尾へ着いたとき**（スクロールの合図が決める）に任せる。
    */
    virtualizer.scrollToEnd({ behavior: 'smooth' })
  }, [virtualizer])

  const 前の足 = useRef(footer)
  useLayoutEffect(() => {
    const 前 = 前の足.current
    前の足.current = footer
    if (footer <= 前) {
      return
    }
    const container = scrollRef.current
    if (!container || container.clientHeight === 0) {
      return
    }
    const 残り = container.scrollHeight - container.clientHeight - container.scrollTop
    if (残り <= END_THRESHOLD + footer) {
      virtualizer.scrollToEnd({ behavior: 'auto' })
    }
  }, [footer, virtualizer])

  /*
    開いたら、いちばん下（最新）から見せる（設計§3）。

    **末尾追従（`followOnAppend`）だけでは届かない。** あちらが発火するのは
    「件数が増えた」瞬間だけで、しかも**その時点で末尾の近くに居た**ときに限る。
    実測したところ、届かない道が2つある。

    | 道 | 何が起きているか |
    |---|---|
    | **隠れている間に届く** | 打ち込むのは端末なので、履歴が届くのは**構造化ビューが `hidden` の間**である。高さが 0 の箱に寄せても寄る先が無く、**表示へ切り替えても寄せ直されない** |
    | **ストアが生き残る** | 履歴は module スコープの `Map`（`stores/transcript.ts`）で、閉じても消えない。**戻ってきたときは最初から N 件**なので、「増えた」ことすら観測されない |

    どちらも**追従の土俵に乗らない**ので、初期位置はここから明示的に1回だけ寄せる。

    # 条件が3つある理由

    | 条件 | なぜ要るか |
    |---|---|
    | まだ寄せていない | **2回目以降を打たない。** `/rewind` と WS の再接続は購読開始と**同じ合図**で届くので（`transcript_reset`）、回数を許すと**読んでいる最中に引き戻す**（設計§6） |
    | 行がある | 0件では寄せる先が無い。**そもそもスクロールの箱が描かれない**（下の分岐） |
    | 箱が見えている | 上の表の1つ目。**隠れている間に寄せても効かないのに、印だけが立つ** |

    **依存配列を持たない。** 行が増えた描画だけでなく、**タブが `hidden` から表示へ
    変わった描画**も拾う必要がある（下の覗き口と同じ流儀）。切り替えで箱に高さが付くと
    仮想化自身が大きさの変化を見て描き直すので、その描画でここが通る。

    **`useLayoutEffect` なのは、描く前に寄せてちらつきを消すため。** 仮想化自身の
    位置合わせも同じ層で動くので、足並みが揃う。

    # 1回では足りない（実測で確かめた）

    `scrollToEnd()` が狙うのは**その時点の DOM の末尾**である。ところが**開いた直後の
    行はまだ実測されておらず**、見込み（[`ESTIMATED_ROW`]）で積んだ総高は本物より
    ずっと低い。実測（`markdown-bodies` の6行）では総高が画面より小さく、
    **「寄せる先が無い」まま印だけが立ち**、そのあと実測で背が伸びて上に取り残された。

    そこで**背が伸びている間は寄せ続け、伸びなくなって末尾に着いたところで手を引く**。
    印を立てる条件を「1回呼んだら」ではなく「**落ち着いて末尾に居る**」にしてある。

    **測るのは DOM の実測だけにする。** ここで `getTotalSize()` や `isAtEnd()` を呼ぶと
    **仮想化の内部再計算が走って描き直しを呼び、そのたびにこの効果がまた動く**——
    実際に輪になって、テストが返ってこなくなった。`scrollHeight` と `scrollTop` は
    ただの読み取りなので、この輪を作らない。

    **暴走しない。** 背が伸びなくなれば必ず止まり、そこから先は末尾追従に任せる。

    **背が同じなのに、寄せた所より上に居るなら、利用者が送ったと読んで手を引く。**
    落ち着いた後に描き直しが無いと印が立たないまま残り、次の描き直しを起こすのは
    利用者のスクロールになる。末尾に居ることだけを条件にすると、開いた直後の
    最初のスクロールが末尾へ引き戻される。
  */
  // **1件の不具合でログを埋めないための印**（下の覗き口で使う）
  const toldTail = useRef(false)
  const lastHeight = useRef(-1)
  const 寄せた位置 = useRef(0)
  useLayoutEffect(() => {
    if (alignedToEnd.current || rows.length === 0) {
      return
    }
    const container = scrollRef.current
    if (!container || container.clientHeight === 0) {
      return
    }
    const height = container.scrollHeight
    const atEnd = container.scrollTop + container.clientHeight >= height - END_THRESHOLD
    const 上へ送った = container.scrollTop < 寄せた位置.current - 1
    if (height === lastHeight.current && (atEnd || 上へ送った)) {
      alignedToEnd.current = true
      if (atEnd) {
        末尾に留める(container)
      }
      return
    }
    lastHeight.current = height
    virtualizer.scrollToEnd({ behavior: 'auto' })
    寄せた位置.current = container.scrollTop
  })

  // E2E から中身を確かめるための覗き口。仮想化していると DOM に全行が無いので、
  // 「何行あるか」「末尾を見ているか」は属性で出しておく（TerminalPane と同じ手）
  useEffect(() => {
    const status = statusRef.current
    if (!status) {
      return
    }
    status.setAttribute('data-row-count', String(rows.length))
    const 末尾か = virtualizer.isAtEnd?.(END_THRESHOLD) ?? false
    status.setAttribute('data-at-end', String(末尾か))

    /*
      **「末尾に着いた」と思っているのに、画面はまだ下を残していないか。**

      利用者の報告（2026-09-06）——**「一番下より少し上の部分が一番下と認識されている」**。
      再現できなかったので、**次に起きたときに掴めるようにする**（品質ガイドラインの
      「原因を追うときは、コードを読む前にログを読む」が成り立つのは、記録が在るときだけで、
      **この症状はどのログにも残っていなかった**）。

      **疑っている筋も一緒に残す。** 仮想化が窓の高さを採るのは
      `getBoundingClientRect()`＝**外枠**で、実際に中身が見えているのは `clientHeight`
      である。**縁と、場所を取るスクロールバーのぶんだけ外枠のほうが高い**ので、
      「末尾」の判定がその差だけ手前で立つ。**だから両方を残す**——差が効いているなら、
      `外枠 - 見える高さ` と `残り` が揃って出る。

      **数だけでなく材料を残すこと。** 結果（`at_end`）だけでは、材料が痩せているのが
      原因のときに判定側をいくら読んでも矛盾が見つからない。
    */
    const box = scrollRef.current
    if (!box || box.clientHeight === 0 || !末尾か) {
      return
    }
    const 残り = box.scrollHeight - box.clientHeight - box.scrollTop
    // **1回だけ言う。** 描画のたびに出すと、1件の不具合でログが埋まる
    if (残り > END_THRESHOLD && !toldTail.current) {
      toldTail.current = true
      report(
        'transcript_tail',
        'INFO',
        `末尾と判定したが、まだ下に ${Math.round(残り)}px 残っている` +
          `（外枠 ${Math.round(box.getBoundingClientRect().height)} /` +
          ` 見える高さ ${box.clientHeight} /` +
          ` 位置 ${Math.round(box.scrollTop)} /` +
          ` 総高 ${box.scrollHeight} / 行 ${rows.length}）`,
        { cardId },
      )
    }
  })

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={statusRef}
        data-testid="transcript-status"
        data-row-count="0"
        className="sr-only"
      />

      {/*
        **【2026-09-04】「履歴」の帯を外した**（細かい修正 設計§5-2・要件2）。
        件数以外に何も出しておらず、**場所を取る割に何も言っていない面**だった。

        **代わりは新しく作らない。** 帯が引き受けていた `DESIGN.md` §8 の床3つは、
        **既にある面**へ移してある——見出しは**画面の帯の PJT 名**（§13.2 の Section
        Title へ格上げした）、物質感は**電源・トグル・送信**、Loose は**ターミナル領域**。
        §8.2 は「部品を単体で見て数えない。実際の画面に組んだ状態で数える」と言うので、
        構造化ビューの中に見出しが無くても、**画面に1つあれば満たす**。

        **消したものの代わりに別の帯を建てないこと。** 建てると、要望が消したかった
        ものがそのまま戻る。**この付け替えが成立していることは、実サイズの画面で
        数えて確かめた**（2026-09-05・テスト計画フェーズ6・§34.4）。
      */}
      <div
        ref={scrollRef}
        data-fold-quiet={quiet}
        data-testid="transcript-tree"
        onScroll={末尾かを見る}
        // `transcript-panel` は、区画の中で読む面であることを示す名前だけ
        // （縁は持たない。2026-12-02 に利用者の指定で外した）
        /*
          **内側の四角い枠は付けない**（利用者の指定・2026-12-02「個の枠線を消す分
          内容の表示を少し広くして」）。**隣り合う区画どうしの区切り線はここではない**
          ——あちらは区画の器が持つので、消すのはこの面の縁だけである。

          前は `rounded-md border border-border/60` と `.transcript-panel` の影で
          4辺を囲っていた。囲むと、読む面の左右が細るうえ、区画の区切り線と二重になる。
        */
        data-edge-fade-y=""
        style={{ '--overlay-scroll-bottom-inset': 'var(--dock-h, 0px)', '--top-inset': `${topInset}px` } as CSSProperties}
        className="transcript-panel min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden"
      >
        {rows.length === 0 ? (
          <div className="transcript-scaled">
            <p className="text-muted-foreground p-3 text-sm">
              {running === undefined
                ? 'まだ履歴がありません。セッションが動き出すとここに表示されます。'
                : running
                  ? 'まだ記録がありません。動き出すと、ここに出ます。'
                  : 'このサブエージェントの記録はありません。'}
            </p>
          </div>
        ) : (
          <div style={{ height: 総高, position: 'relative' }}>
            {spans.map(({ from, to, level }) => {
              if (level !== 0 || from >= to) return null
              const first = virtualizer.measurementsCache[outerIndexOf(items, from)]
              const last = virtualizer.measurementsCache[outerIndexOf(items, to)]
              return (
                first &&
                last && (
                  <div
                    key={first.key}
                    aria-hidden
                    data-fold-plane="outer"
                    style={
                      {
                        top: `calc(${first.start}px + ${PLANE_STEP_REM}rem)`,
                        height: `calc(${last.end - first.start}px - ${PLANE_STEP_REM}rem)`,
                        '--plane-level': 0,
                      } as CSSProperties
                    }
                  />
                )
              )
            })}
            {virtualizer.getVirtualItems().map((shown) => {
              const item = items[shown.index]
              if (!item) {
                return null
              }
              if (item.kind === 'row') {
                return rows[item.index] ? (
                  <RowShell
                    key={shown.key}
                    cardId={cardId}
                    rows={rows}
                    spans={spans}
                    index={item.index}
                    afterPane={items[shown.index - 1]?.kind === 'pane'}
                    virtual={{ attribute: 'data-outer-index', index: shown.index, start: shown.start, measure: virtualizer.measureElement }}
                    onToggle={onToggle}
                    onToggleBody={onToggleBody}
                  />
                ) : null
              }
              if (item.kind === 'pane') {
                return (
                  <PaneSlot
                    key={shown.key}
                    attribute="data-outer-index"
                    index={shown.index}
                    start={shown.start}
                    measure={virtualizer.measureElement}
                    ends={0}
                    inPlane={false}
                  >
                    <AgentPane
                      cardId={cardId}
                      rows={rows}
                      pane={item.pane}
                      memory={中の位置.current}
                      handles={中の箱.current}
                      onHush={hush}
                      onShown={rescan}
                    />
                  </PaneSlot>
                )
              }
              return (
                <div
                  key={shown.key}
                  data-outer-index={shown.index}
                  ref={virtualizer.measureElement}
                  style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${shown.start}px)` }}
                >
                  <FoldBody
                    cardId={cardId}
                    rows={rows}
                    spans={spans}
                    panes={panes}
                    head={item.head}
                    to={item.to}
                    headSize={virtualizer.measurementsCache[shown.index - 1]?.size ?? ESTIMATED_ROW}
                    memory={中の位置.current}
                    handles={中の箱.current}
                    onHush={hush}
                    onClose={onToggle}
                    onShown={rescan}
                  />
                </div>
              )
            })}
            {working && (
              <div
                style={{
                  position: 'absolute',
                  left: 0,
                  width: '100%',
                  top: 総高 - footer,
                }}
              >
                <div data-fold-footer="">
                  <div className="transcript-scaled">
                    <TranscriptWorking status={sessionStatus} />
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/*
        **「最新へ」——上を読んでいる間だけ、末尾のすぐ上に浮く。**

        行の器（スクロールする箱）の外に置く。中へ置くと、押すたびに本文と一緒に
        流れてしまう。下端は入力欄の高さ（`--dock-h`）ぶん上げる——入力欄は履歴の上に
        浮いているので、そのまま下端へ付けると入力欄の裏に潜る。
      */}
      <div className="transcript-edges" inert aria-hidden="true" />
      <div ref={layer} data-fold-layer="" inert aria-hidden="true" />
      {rows.length > 0 && 続きがある && (
        <button
          type="button"
          data-testid="transcript-to-latest"
          onClick={最新へ}
          style={{ bottom: 'calc(var(--dock-h, 0px) + 0.75rem)' }}
          className="bg-raised text-foreground hover:bg-accent absolute right-4 z-10 inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-xs font-medium shadow-[var(--lift-1)]"
        >
          <ChevronGlyph direction="down" className="size-3.5" />
          最新へ
        </button>
      )}
    </div>
  )
}
