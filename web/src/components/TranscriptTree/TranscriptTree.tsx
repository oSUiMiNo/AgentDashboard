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

import {
  defaultRangeExtractor,
  measureElement as measureRow,
  useVirtualizer,
  type Range,
  type Virtualizer,
} from '@tanstack/react-virtual'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { isApiError } from '@/lib/messageOrigin'
import { report } from '@/lib/clientLogs'
import {
  SETTLE_FRAME_LIMIT,
  planBodyToggle,
  resolveEndThreshold,
  settled,
} from '@/lib/tailAnchor'
import { keepAtEnd } from '@/lib/keepAtEnd'
import type { CardId, SessionStatus } from '@/lib/protocol'
import type { FlatRow, FoldSpan, NodeRow } from '@/stores/transcript'
import {
  foldSpansOf,
  isSubagentView,
  ownerCardOf,
  toggleActivity,
  toggleBody,
  toggleDiff,
  toggleFold,
  toggleNode,
  toggleRewound,
  useTranscript,
} from '@/stores/transcript'
import { useSessionCard } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'
import { ChevronGlyph } from '@/components/ui/glyphs'
import { useFoldReveal } from './useFoldReveal'
import { TranscriptRow } from './TranscriptRow'
import { showsWorking, TranscriptWorking, WORKING_FOOTER_PX } from './TranscriptWorking'
import { useKeptEffect } from '@/lib/pjtTabScope'

/**
 * 行の見込み高さ。実測（`measureElement`）が入るまでの当たり。
 *
 * **本文を常に出すようになってから、「折り畳んだ1行」は当たりではなくなった。**
 * 実測（幅780px・既存フィクスチャの混在12行）は次のとおり。
 *
 * | 行 | 高さ |
 * |---|---|
 * | ツールコール（畳んだまま） | 29px |
 * | 本文が1行のアシスタント | 53px |
 * | 本文が数行のアシスタント | 118px |
 * | **混在の平均** | **42px** |
 *
 * 測ったときは思考も畳んだ1行（29px）だったが、**2026-12-03 から思考も本文を常に出す**
 * （長ければ10行で畳む）。平均は上へ動くので、**この見込みは前より低い側へ外れうる**——
 * 遡るときに画面が跳ねたら、思考を含む実物で測り直して上げること。
 *
 * 2026-12-28 に吹き出しの内側と上下の空きを広げたので、48 から 52 へ上げた。
 *
 * 42 ではなく少し上を採るのは、**実物の本文はフィクスチャより長い**ため
 * （実測：フィクスチャは最長175文字、実物は中央値107文字・p99 1,461文字）。
 * そして**低いほうへ外すと「遡っている最中に画面が跳ねる」**——まだ測っていない行が
 * 多いほど総高が伸び続けるので、外すなら高い側へ外す。
 */
const ESTIMATED_ROW = 52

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

const PLANE_STEP_REM = 0.25

function planesEndingAt(spans: readonly FoldSpan[], index: number): FoldSpan[] {
  return spans.filter(({ from, to }) => to === index && from < to)
}

function insideFoldOf(
  spans: readonly FoldSpan[],
  index: number,
  row: FlatRow,
): 'start' | 'middle' | 'last' | 'end' | undefined {
  const span = spans.find(({ from, to, level }) => level === 0 && from <= index && index <= to && from < to)
  if (span === undefined) {
    return undefined
  }
  if (index === span.from) {
    return 'start'
  }
  return index < span.to ? 'middle' : row.kind === 'fold-end' ? 'end' : 'last'
}

function foldHeadOf(spans: readonly FoldSpan[], index: number, row: FlatRow): 'outer' | 'inner' | undefined {
  if (row.kind !== 'fold' && row.kind !== 'rewound') {
    return undefined
  }
  const level = spans.filter(({ from, to }) => from < index && index <= to).length
  return level % 2 === 0 ? 'outer' : 'inner'
}

function closedCardOf(spans: readonly FoldSpan[], index: number, row: FlatRow): 'outer' | 'inner' | undefined {
  return 'expanded' in row && row.expanded ? undefined : foldHeadOf(spans, index, row)
}

/**
 * 吹き出しの行か。`error`（APIのエラーの面）は、下に時刻の行を持つ分だけ下の扱いが違う。
 */
function bubbleRowOf(row: FlatRow | undefined): 'bubble' | 'error' | undefined {
  if (row?.kind !== 'node') {
    return undefined
  }
  if (row.node.kind === 'user_message' || row.node.kind === 'queued_message') {
    return 'bubble'
  }
  return isApiError(row.node) ? 'error' : undefined
}

/**
 * 吹き出しの隣の行が、どんな形でこちらを向いているか。
 *
 * 行の端から字の外枠までの空きは行の形ごとに違うので、吹き出しの側がその分を引いて、
 * 見た目の空きをそろえる（`index.css` の `[data-bubble-row]`）。
 */
function neighborOf(
  rows: readonly FlatRow[],
  spans: readonly FoldSpan[],
  index: number,
  side: 'above' | 'below',
): 'bubble' | 'meta' | 'answer' | 'thought' | 'card' | 'head' | 'activity' | 'tool' | 'line' | undefined {
  const row = rows[index]
  if (!row) {
    return undefined
  }
  const bubble = bubbleRowOf(row)
  if (bubble) {
    return bubble === 'error' && side === 'above' ? 'meta' : 'bubble'
  }
  if (row.kind === 'node' && row.node.kind === 'assistant_text') {
    return side === 'above' ? 'meta' : 'answer'
  }
  if (row.kind === 'node' && row.node.kind === 'thinking') {
    return 'thought'
  }
  if (row.kind === 'activity') {
    return 'activity'
  }
  if (row.kind === 'node' && row.node.kind === 'tool_call' && side === 'above') {
    return 'tool'
  }
  const inside = insideFoldOf(spans, index, row)
  if (inside === 'start' && side === 'below') {
    return 'head'
  }
  return closedCardOf(spans, index, row) && !inside ? 'card' : 'line'
}

/**
 * 隠れている間は、前に測った高さを使い続ける。ターミナルへ切り替えると箱ごと `display: none` に
 * なり、行の高さが全部 0 と届く。それを覚えると、戻った瞬間に 0 から積み直して読んでいた位置を失う。
 */
function measureShownRow(
  element: Element,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<HTMLDivElement, Element>,
): number {
  if (entry && instance.scrollElement?.clientHeight === 0) {
    const index = instance.indexFromElement(element)
    return instance.measurementsCache[index]?.size ?? ESTIMATED_ROW
  }
  return measureRow(element, entry, instance)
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
  const 最新の行 = useRef(rows)
  最新の行.current = rows
  const 仮想化 = useRef<Virtualizer<HTMLDivElement, Element> | null>(null)
  const subscribeTranscript = useWsStore((state) => state.subscribeTranscript)
  const scrollRef = useRef<HTMLDivElement>(null)
  const statusRef = useRef<HTMLDivElement>(null)
  const ownerStatus = useSessionCard(ownerCardOf(cardId))?.status
  const sessionStatus = running === undefined ? ownerStatus : running ? RUNNING : undefined
  const working = showsWorking(sessionStatus) && rows.length > 0
  const footer = working ? WORKING_FOOTER_PX : 0

  // 開いている間だけ購読する。閉じたカードの履歴を受け取り続けない。
  // **裏のタブでは続ける**——やめると履歴が捨てられ、開いていた行や位置が戻らない
  useKeptEffect(
    () => (isSubagentView(cardId) ? undefined : subscribeTranscript(cardId)),
    [cardId, subscribeTranscript],
  )

  const 位置をそろえる = useCallback(() => {
    if (scrollRef.current && 仮想化.current) {
      仮想化.current.scrollOffset = scrollRef.current.scrollTop
    }
  }, [])

  /*
    行へ渡す手は**同一性を保つ**。`TranscriptRow` は `memo` で包んであるが、ここで
    毎回新しい関数を作ると props が変わったことになり、**包んだ意味が消える**。

    依存が `cardId` だけで済むのは、`toggleNode` / `toggleBody` / `toggleRewound` /
    `toggleActivity` がストアの**モジュール関数**（`stores/transcript.ts`）で、描画の
    たびに作り直されないため。
  */
  const onToggle = useCallback(
    (target: FlatRow) => {
      位置をそろえる()
      switch (target.kind) {
        case 'rewound':
          return toggleRewound(cardId)
        // まとめ行の鍵は合成IDなので、ノードとは別の口へ渡す（設計§2-5）
        case 'activity':
          return toggleActivity(cardId, target.id)
        /*
          畳みの開け閉めも、本文と同じ位置の制御を共用する（設計§6・§10）。
          **開くときは押した見出しを動かさず、閉じたときだけ元の位置へ戻す。**
        */
        case 'diff-preview':
        case 'fold': {
          const 手 = planBodyToggle(
            target.expanded,
            scrollRef.current?.scrollTop ?? 0,
            控え.current.get(target.id),
          )
          if (手.覚える === null) {
            控え.current.delete(target.id)
          } else {
            控え.current.set(target.id, 手.覚える)
          }
          戻す先.current = 手.戻す
          setAnchorSuppressed(true)
          return target.kind === 'fold' ? toggleFold(cardId, target.id) : toggleDiff(cardId, target.ownerId)
        }
        case 'fold-end': {
          const header = 最新の行.current.findIndex((row) => row.id === target.foldId)
          const offset = header < 0 ? undefined : 仮想化.current?.getOffsetForIndex(header, 'center')?.[0]
          戻す先.current = 控え.current.get(target.foldId) ?? offset ?? null
          控え.current.delete(target.foldId)
          setAnchorSuppressed(true)
          return toggleFold(cardId, target.foldId)
        }
        // 差分の行はボタン自身が開け閉めする。行全体からは何もしない

        default:
          return toggleNode(cardId, target.id)
      }
    },
    [cardId, 位置をそろえる],
  )
  /*
    **開け閉めの間だけ、末尾の錨を黙らせる**（細かい修正 項目10）。

    末尾に貼り付いたまま「続きを読む」を押すと、仮想化が**伸びたぶんだけ位置を下へ動かす**。
    実測（末尾から0px で押す）では**総高 +2949 に対し位置も +2949**——読もうとして押した
    のに、開いた本文の頭が画面のはるか上へ流れ、**その文章の末尾に着く**。

    止め方と、なぜこの形なのかは [`resolveEndThreshold`] の説明に書いてある。
    **黙らせる側に分岐を書かないこと**——開くときも畳むときも同じように黙らせる。
    片方だけにすると「畳むときだけ跳ねる」が残る。

    **戻す側は畳むときだけである**（2026-09-08・利用者の指摘）。跳ねが消えたことで、
    今度は**畳んだあとに迷子になる**のが見えるようになった——本文が消えたぶん下の行が
    迫り上がってくるので、位置は同じでも**読んでいた行が画面のどこにも無い**。
    控えるのは「開く前に居た場所」で、決めているのは [`planBodyToggle`]。
  */
  const [anchorSuppressed, setAnchorSuppressed] = useState(false)
  /** 行ごとに「開く前に居た位置」を控える。戻したら消す（[`planBodyToggle`]） */
  const 控え = useRef(new Map<string, number>())
  /** 落ち着くまでのあいだ、毎フレーム書き戻す先。`null` なら動かさない */
  const 戻す先 = useRef<number | null>(null)
  const 末尾を見届ける = useRef<(() => void) | null>(null)
  useKeptEffect(() => () => 末尾を見届ける.current?.(), [])
  const onToggleBody = useCallback(
    (target: NodeRow) => {
      位置をそろえる()
      // `target` は押す**前**の姿。`bodyOpen` は切り替わる前の値である
      const 手 = planBodyToggle(
        target.bodyOpen,
        scrollRef.current?.scrollTop ?? 0,
        控え.current.get(target.id),
      )
      if (手.覚える === null) {
        控え.current.delete(target.id)
      } else {
        控え.current.set(target.id, 手.覚える)
      }
      戻す先.current = 手.戻す
      setAnchorSuppressed(true)
      toggleBody(cardId, target.id)
    },
    [cardId, 位置をそろえる],
  )

  // カードを切り替えたら控えは捨てる。別の会話の位置へ戻ってはいけない
  useKeptEffect(() => {
    const 箱 = 控え.current
    return () => {
      箱.clear()
      戻す先.current = null
    }
  }, [cardId])

  const itemKey = useCallback((index: number) => {
    const row = rows[index]
    return (row?.kind === 'node' ? row.key : undefined) ?? row?.id ?? index
  }, [rows])
  /*
    **末尾の行が残ったまま、その上に行が入った時も末尾を追う。** 送ったばかりの吹き出しや
    読まれていない待ちは末尾に居続けるので、続きはその上へ入る。`followOnAppend` は末尾の行が
    替わった時しか動かず、入った行の高さの分だけ末尾から離れて残る。
    末尾に居たかは、新しい並びを仮想化へ渡す前に聞く。
  */
  const 前の並び = useRef<{ count: number; last: string | number | null }>({ count: 0, last: null })
  const 末尾の鍵 = rows.length > 0 ? itemKey(rows.length - 1) : null
  const 上に入った =
    末尾の鍵 !== null && 末尾の鍵 === 前の並び.current.last && rows.length > 前の並び.current.count &&
    !anchorSuppressed && (仮想化.current?.isAtEnd(END_THRESHOLD) ?? false)
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ESTIMATED_ROW,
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
  const 末尾に居る = useRef(true)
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
    前の並び.current = { count: rows.length, last: 末尾の鍵 }
    const box = scrollRef.current
    if (!上に入った || !box || box.clientHeight === 0) {
      return
    }
    virtualizer.scrollToEnd({ behavior: 'auto' })
    末尾を見届ける.current?.()
    末尾を見届ける.current = keepAtEnd(box, () => virtualizer.scrollToEnd({ behavior: 'auto' }))
    // 並びが替わった描画でだけ動かす
  }, [rows])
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
        末尾を見届ける.current?.()
        末尾を見届ける.current = keepAtEnd(box, () => 仮想化.current?.scrollToEnd({ behavior: 'auto' }))
      }
    })
    shown.observe(box)
    return () => shown.disconnect()
  }, [])
  const resetManual = useCallback(() => { 控え.current.clear(); 戻す先.current = null }, [])
  const alignedToEnd = useRef(false)
  const { layer, quiet } = useFoldReveal({
    cardId, rows, scrollRef, virtualizer, suppressed: anchorSuppressed, updateTail: 末尾かを見る,
    resetManual, placed: alignedToEnd, atEnd: 末尾に居る,
  })
  const 跳び終えた依頼 = useRef(0)
  useEffect(() => {
    if (jump === null || 跳び終えた依頼.current === jump.nonce) {
      return
    }
    setAnchorSuppressed(true)
    let frame = 0
    let calm = 0
    let id = 0
    const step = () => {
      frame += 1
      const box = scrollRef.current
      let settled = false
      if (box) {
        const index = 最新の行.current.findIndex((row) => row.id === jump.nodeId)
        const element = index >= 0 ? rowElementOf(box, jump.nodeId) : null
        if (element) {
          const area = box.getBoundingClientRect()
          const shown = element.getBoundingClientRect()
          const bottom = area.bottom - (parseFloat(getComputedStyle(box).getPropertyValue('--overlay-scroll-bottom-inset')) || 0)
          const tall = shown.height > (bottom - area.top) * 0.6
          const gap = shown.top + shown.height / 2 - (area.top + (bottom - area.top) / 2)
          settled = tall ? shown.top < bottom && shown.bottom > area.top : Math.abs(gap) < 40
        }
        if (!settled && index >= 0) {
          virtualizer.scrollToIndex(index, { align: 'center' })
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
  }, [jump, virtualizer])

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
    **抑制を下ろす。** 総高が2フレーム続けて同じになったら落ち着いたとみなす。

    **上限フレームは保険ではなく必須**——落ち着かない本文で下りないまま残ると、
    そこから先の追記を追わなくなる。上限で必ず下ろすので、最悪でも
    「抑制が短すぎて跳ねが残る」＝**直す前と同じ**にしかならない。

    測るのは `scrollHeight` だけにする。ここで `getTotalSize()` を呼ぶと仮想化の
    再計算が走って描き直しを呼び、**輪になる**（上の初期位置合わせが同じ罠を踏んでいる）。
  */
  useEffect(() => {
    if (!anchorSuppressed) {
      return
    }
    末尾を見届ける.current?.()
    let frame = 0
    let 前の高さ = -1
    let id = 0
    const 見る = () => {
      const container = scrollRef.current
      const 高さ = container?.scrollHeight ?? -1
      /*
        **畳んだときだけ、控えた位置へ戻す。** 毎フレーム書くのは、縮み終わるまで
        ブラウザが**文書の末尾より下は詰めてくる**ため——1回だけ書くと、そのあとの
        縮みで押し戻される。

        **ここで殴り合いにならないのは、抑制が効いているからである**（`tailAnchor.ts`）。
        仮想化は位置を書き換えてこないので、書いた値がそのまま残る。
      */
      if (container && 戻す先.current !== null) {
        container.scrollTop = 戻す先.current
      }
      if (settled(前の高さ, 高さ, frame, SETTLE_FRAME_LIMIT)) {
        戻す先.current = null
        setAnchorSuppressed(false)
        return
      }
      前の高さ = 高さ
      frame += 1
      id = requestAnimationFrame(見る)
    }
    id = requestAnimationFrame(見る)
    return () => cancelAnimationFrame(id)
    // カードを切り替えたら、前の回のフレームを残さず張り直す
  }, [anchorSuppressed, cardId])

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
    落ち着くまでの数フレームは利用者が触る前なので、**上を読んでいる人を引き戻さない**
    という約束はここでは破れない（破れないことは E2E が見張っている）。
  */
  // **1件の不具合でログを埋めないための印**（下の覗き口で使う）
  const toldTail = useRef(false)
  const lastHeight = useRef(-1)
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
    if (height === lastHeight.current && atEnd) {
      alignedToEnd.current = true
      末尾を見届ける.current?.()
      末尾を見届ける.current = keepAtEnd(container, () => virtualizer.scrollToEnd({ behavior: 'auto' }))
      return
    }
    lastHeight.current = height
    virtualizer.scrollToEnd({ behavior: 'auto' })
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
        style={{ '--overlay-scroll-bottom-inset': 'var(--dock-h, 0px)' } as CSSProperties}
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
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {spans.map(({ from, to, level }) => {
              const first = virtualizer.measurementsCache[from]
              const last = virtualizer.measurementsCache[to]
              const under = planesEndingAt(spans, to).filter((span) => span.level < level).length
              const above = level === 0 ? 1 : 0
              return (
                from < to &&
                first &&
                last && (
                  <div
                    key={first.key}
                    aria-hidden
                    data-fold-plane={level % 2 === 0 ? 'outer' : 'inner'}
                    style={
                      {
                        top: `calc(${first.start}px + ${above * PLANE_STEP_REM}rem)`,
                        height: `calc(${last.end - first.start}px - ${(under + above) * PLANE_STEP_REM}rem)`,
                        '--plane-level': Math.min(level, 2),
                      } as CSSProperties
                    }
                  />
                )
              )
            })}
            {virtualizer.getVirtualItems().map((item) => {
              const row = rows[item.index]
              if (!row) {
                return null
              }
              const ends = planesEndingAt(spans, item.index).length
              const bubble = bubbleRowOf(row)
              return (
                <div
                  key={item.key}
                  data-index={item.index}
                  /* **動かす相手と測る相手を分ける**（設計§6・§10）。外側は仮想化専用、
                     その内側の `data-fold-motion` が演出の対象、さらに内側が今の 0.9 倍 */
                  data-row-id={row.id}
                  data-inside-fold={insideFoldOf(spans, item.index, row)}
                  data-fold-head={foldHeadOf(spans, item.index, row)}
                  data-fold-card={closedCardOf(spans, item.index, row)}
                  data-bubble-row={bubble}
                  data-above={bubble && neighborOf(rows, spans, item.index - 1, 'above')}
                  data-below={bubble && neighborOf(rows, spans, item.index + 1, 'below')}
                  ref={virtualizer.measureElement}
                  style={{
                    ...(bubble &&
                      ({
                        '--plane-ends': ends,
                        '--above-ends': planesEndingAt(spans, item.index - 1).length,
                      } as CSSProperties)),
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${item.start}px)`,
                    paddingBottom: ends > 0 ? `${ends * PLANE_STEP_REM}rem` : undefined,
                  }}
                >
                  <div data-fold-motion="">
                    {/*
                      **縮めるのは、測る器の内側だけ**（要望73。`index.css` の
                      `.transcript-scaled` の注を見よ）。ここに掛けると、測った高さも
                      0.9 倍になり、下の `translateY` が二重に縮んで行が重なる。
                    */}
                    <div className="transcript-scaled">
                      <TranscriptRow
                        cardId={cardId}
                        row={row}
                        onToggle={onToggle}
                        onToggleBody={onToggleBody}
                      />
                    </div>
                  </div>
                </div>
              )
            })}
            {working && (
              <div
                style={{
                  position: 'absolute',
                  left: 0,
                  width: '100%',
                  top: virtualizer.getTotalSize() - footer,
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
