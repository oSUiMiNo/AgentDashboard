import { measureElement as measureRow, type Virtualizer } from '@tanstack/react-virtual'
import { isApiError } from '@/lib/messageOrigin'
import type { FlatRow, FoldSpan } from '@/stores/transcript'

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
export const ESTIMATED_ROW = 52

export const PLANE_STEP_REM = 0.25

/**
 * 隠れている間は、前に測った高さを使い続ける。ターミナルへ切り替えると箱ごと `display: none` に
 * なり、行の高さが全部 0 と届く。それを覚えると、戻った瞬間に 0 から積み直して読んでいた位置を失う。
 */
export function measureShownRow(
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

export function planesEndingAt(spans: readonly FoldSpan[], index: number): FoldSpan[] {
  return spans.filter(({ from, to }) => to === index && from < to)
}

export function insideFoldOf(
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

function levelAt(spans: readonly FoldSpan[], index: number): number {
  return spans.filter(({ from, to }) => from < index && index <= to).length
}

export function foldHeadOf(spans: readonly FoldSpan[], index: number, row: FlatRow): 'outer' | 'inner' | undefined {
  if (row.kind !== 'fold' && row.kind !== 'rewound') {
    return undefined
  }
  return levelAt(spans, index) % 2 === 0 ? 'outer' : 'inner'
}

export function closedCardOf(spans: readonly FoldSpan[], index: number, row: FlatRow): 'outer' | 'inner' | undefined {
  return 'expanded' in row && row.expanded ? undefined : foldHeadOf(spans, index, row)
}

/**
 * 見出しの行が載る面。閉じた畳みは自分がカード、開いた見出しはその範囲の面の上の帯になる。
 * 段は面と同じく2で頭打ちにする。
 */
export function faceOf(
  spans: readonly FoldSpan[],
  index: number,
  row: FlatRow,
): { face: 'card' | 'open'; level: number } | undefined {
  const head = row.kind === 'fold' || row.kind === 'rewound'
  const opened = row.kind === 'activity' && row.expanded && spans.some(({ from, to }) => from === index && from < to)
  if (!head && !opened) {
    return undefined
  }
  const face = head && !row.expanded ? 'card' : 'open'
  return { face, level: Math.min(levelAt(spans, index), 2) }
}

/**
 * 吹き出しの行か。`error`（APIのエラーの面）は、下に時刻の行を持つ分だけ下の扱いが違う。
 */
export function bubbleRowOf(row: FlatRow | undefined): 'bubble' | 'error' | undefined {
  if (row?.kind !== 'node') {
    return undefined
  }
  if (row.node.kind === 'user_message' || row.node.kind === 'queued_message') {
    return 'bubble'
  }
  return isApiError(row.node) ? 'error' : undefined
}

/**
 * 隣の行が面（閉じた畳みのカード・開いた範囲）なら、吹き出しを向く側の面の端がどこに在るか。
 * `face` は行の器の端と同じ、`face-inset` は器の端から 0.25rem 内側。
 */
function faceEdgeOf(
  rows: readonly FlatRow[],
  spans: readonly FoldSpan[],
  index: number,
  side: 'above' | 'below',
): 'face' | 'face-inset' | undefined {
  const row = rows[index]!
  if (side === 'above') {
    return planesEndingAt(spans, index).length || closedCardOf(spans, index, row) ? 'face' : undefined
  }
  const starting = spans.find(({ from, to }) => from === index && from < to)
  if (starting) {
    return starting.level === 0 ? 'face-inset' : 'face'
  }
  if (!closedCardOf(spans, index, row)) {
    return undefined
  }
  return insideFoldOf(spans, index, row) ? 'face' : 'face-inset'
}

/**
 * 吹き出しの隣の行が、どんな形でこちらを向いているか。
 *
 * 行の端から字の外枠までの空きは行の形ごとに違うので、吹き出しの側がその分を引いて、
 * 見た目の空きをそろえる（`index.css` の `[data-bubble-row]`）。面を持つ行は、字ではなく
 * 面の端からの空きをそろえる。
 */
export function neighborOf(
  rows: readonly FlatRow[],
  spans: readonly FoldSpan[],
  index: number,
  side: 'above' | 'below',
): 'bubble' | 'meta' | 'answer' | 'thought' | 'face' | 'face-inset' | 'activity' | 'tool' | 'line' | undefined {
  const row = rows[index]
  if (!row) {
    return undefined
  }
  const bubble = bubbleRowOf(row)
  if (bubble) {
    return bubble === 'error' && side === 'above' ? 'meta' : 'bubble'
  }
  const face = faceEdgeOf(rows, spans, index, side)
  if (face) {
    return face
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
  return 'line'
}
