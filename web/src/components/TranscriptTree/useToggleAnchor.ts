import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { Virtualizer } from '@tanstack/react-virtual'
import { useKeptEffect } from '@/lib/pjtTabScope'
import type { CardId } from '@/lib/protocol'
import { SETTLE_CALM_FRAMES, SETTLE_FRAME_LIMIT, planBodyToggle, settled } from '@/lib/tailAnchor'
import type { FlatRow, NodeRow } from '@/stores/transcript'
import { toggleActivity, toggleAgentDetail, toggleBody, toggleDiff, toggleFold, toggleNode, toggleRewound } from '@/stores/transcript'

function 行へ寄せる(box: HTMLElement, rowId: string): boolean {
  const row = [...box.querySelectorAll<HTMLElement>('[data-row-id]')].find((one) => one.dataset.rowId === rowId)
  if (!row) return false
  const area = box.getBoundingClientRect()
  const shown = row.getBoundingClientRect()
  const rest = Math.min(shown.bottom - area.bottom, shown.top - area.top)
  if (rest < 1) return false
  const lively = box.closest<HTMLElement>('[data-fold-quiet]')?.dataset.foldQuiet === 'lively' && !matchMedia('(prefers-reduced-motion: reduce)').matches
  const before = box.scrollTop
  box.scrollTop += lively ? Math.ceil(rest * 0.28) : rest
  return box.scrollTop !== before
}

/**
 * **開け閉めの間だけ、末尾の錨を黙らせる**（細かい修正 項目10）。
 *
 * 末尾に貼り付いたまま「続きを読む」を押すと、仮想化が**伸びたぶんだけ位置を下へ動かす**。
 * 実測（末尾から0px で押す）では**総高 +2949 に対し位置も +2949**——読もうとして押した
 * のに、開いた本文の頭が画面のはるか上へ流れ、**その文章の末尾に着く**。
 *
 * 止め方と、なぜこの形なのかは [`resolveEndThreshold`] の説明に書いてある。
 * **黙らせる側に分岐を書かないこと**——開くときも畳むときも同じように黙らせる。
 * 片方だけにすると「畳むときだけ跳ねる」が残る。
 *
 * **戻す側は畳むときだけである**（2026-09-08・利用者の指摘）。跳ねが消えたことで、
 * 今度は**畳んだあとに迷子になる**のが見えるようになった——本文が消えたぶん下の行が
 * 迫り上がってくるので、位置は同じでも**読んでいた行が画面のどこにも無い**。
 * 控えるのは「開く前に居た場所」で、決めているのは [`planBodyToggle`]。
 */
export function useToggleAnchor({
  cardId,
  scrollRef,
  virtualizerRef,
  rowsRef,
  headOffset,
  onHush,
}: {
  cardId: CardId
  scrollRef: RefObject<HTMLDivElement | null>
  virtualizerRef: RefObject<Virtualizer<HTMLDivElement, Element> | null>
  rowsRef: RefObject<readonly FlatRow[]>
  headOffset?: (index: number) => number | undefined
  onHush?: () => void
}) {
  const [suppressed, setSuppressed] = useState(false)
  /** 行ごとに「開く前に居た位置」を控える。戻したら消す（[`planBodyToggle`]） */
  const 控え = useRef(new Map<string, number>())
  /** 落ち着くまでのあいだ、毎フレーム書き戻す先。`null` なら動かさない */
  const 戻す先 = useRef<number | null>(null)
  const 見せる行 = useRef<string | null>(null)

  const hush = useCallback(() => {
    onHush?.()
    setSuppressed(true)
  }, [onHush])

  const 位置をそろえる = useCallback(() => {
    if (scrollRef.current && virtualizerRef.current) {
      virtualizerRef.current.scrollOffset = scrollRef.current.scrollTop
    }
  }, [scrollRef, virtualizerRef])

  const turn = useCallback(
    (id: string, wasOpen: boolean) => {
      const 手 = planBodyToggle(wasOpen, scrollRef.current?.scrollTop ?? 0, 控え.current.get(id))
      if (手.覚える === null) {
        控え.current.delete(id)
      } else {
        控え.current.set(id, 手.覚える)
      }
      戻す先.current = 手.戻す
      見せる行.current = null
      hush()
    },
    [scrollRef, hush],
  )

  /*
    行へ渡す手は**同一性を保つ**。`TranscriptRow` は `memo` で包んであるが、ここで
    毎回新しい関数を作ると props が変わったことになり、**包んだ意味が消える**。
    `toggleNode` などはストアの**モジュール関数**なので、依存に入らない。
  */
  const onToggle = useCallback(
    (target: FlatRow) => {
      位置をそろえる()
      switch (target.kind) {
        case 'rewound':
          turn(target.id, target.expanded)
          return toggleRewound(cardId)
        // まとめ行の鍵は合成IDなので、ノードとは別の口へ渡す（設計§2-5）
        case 'activity':
          turn(target.id, target.expanded)
          return toggleActivity(cardId, target.id)
        /*
          畳みの開け閉めも、本文と同じ位置の制御を共用する（設計§6・§10）。
          **開くときは押した見出しを動かさず、閉じたときだけ元の位置へ戻す。**
        */
        case 'diff-preview':
        case 'fold':
          turn(target.id, target.expanded)
          return target.kind === 'fold' ? toggleFold(cardId, target.id) : toggleDiff(cardId, target.ownerId)
        case 'fold-end': {
          const index = rowsRef.current.findIndex((row) => row.id === target.foldId)
          const header = rowsRef.current[index]
          const offset = header ? headOffset?.(index) : undefined
          戻す先.current = 控え.current.get(target.foldId) ?? offset ?? null
          控え.current.delete(target.foldId)
          hush()
          if (header?.kind === 'activity') return toggleActivity(cardId, header.id)
          return header?.kind === 'rewound' ? toggleRewound(cardId) : toggleFold(cardId, target.foldId)
        }
        case 'agent-detail':
          turn(target.id, target.expanded)
          見せる行.current = target.expanded ? null : target.id
          return toggleAgentDetail(cardId, target.ownerId)
        // 差分の行はボタン自身が開け閉めする。行全体からは何もしない

        default:
          return toggleNode(cardId, target.id)
      }
    },
    [cardId, 位置をそろえる, turn, hush, rowsRef, headOffset],
  )

  const onToggleBody = useCallback(
    (target: NodeRow) => {
      位置をそろえる()
      // `target` は押す**前**の姿。`bodyOpen` は切り替わる前の値である
      turn(target.id, target.bodyOpen)
      toggleBody(cardId, target.id)
    },
    [cardId, 位置をそろえる, turn],
  )

  const reset = useCallback(() => {
    控え.current.clear()
    戻す先.current = null
    見せる行.current = null
  }, [])

  // カードを切り替えたら控えは捨てる。別の会話の位置へ戻ってはいけない
  useKeptEffect(() => reset, [cardId, reset])

  /*
    **抑制を下ろす。** 総高が [`SETTLE_CALM_FRAMES`] フレーム続けて同じなら落ち着いたとみなす。
    1回の一致で下ろすと、開いた箱の測り直しがその直後に届き、末尾の近くでは見出しが2px 動く。

    **上限フレームは保険ではなく必須**——落ち着かない本文で下りないまま残ると、
    そこから先の追記を追わなくなる。上限で必ず下ろすので、最悪でも
    「抑制が短すぎて跳ねが残る」＝**直す前と同じ**にしかならない。

    測るのは `scrollHeight` だけにする。ここで `getTotalSize()` を呼ぶと仮想化の
    再計算が走って描き直しを呼び、**輪になる**（`TranscriptTree` の初期位置合わせが
    同じ罠を踏んでいる）。
  */
  useEffect(() => {
    if (!suppressed) {
      return
    }
    let frame = 0
    let 前の高さ = -1
    let 続いた = 0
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
      const 寄せた = container !== null && 見せる行.current !== null && 行へ寄せる(container, 見せる行.current)
      続いた = !寄せた && settled(前の高さ, 高さ, frame, SETTLE_FRAME_LIMIT) ? 続いた + 1 : 0
      if (続いた >= SETTLE_CALM_FRAMES || frame >= SETTLE_FRAME_LIMIT) {
        戻す先.current = null
        見せる行.current = null
        setSuppressed(false)
        return
      }
      前の高さ = 高さ
      frame += 1
      id = requestAnimationFrame(見る)
    }
    id = requestAnimationFrame(見る)
    return () => cancelAnimationFrame(id)
    // カードを切り替えたら、前の回のフレームを残さず張り直す
  }, [suppressed, cardId, scrollRef])

  return { suppressed, hush, onToggle, onToggleBody, reset }
}
