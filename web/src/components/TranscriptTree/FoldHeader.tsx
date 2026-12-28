/**
 * 畳みの一行（設計§3）。
 *
 * **回答と回答のあいだの作業を、1行の要約にする。** 押すと、しまった中身を
 * しまう前と同じ部品で並べる。数字は「何を何件」と増減で、語順は
 * `transcriptFold` の `foldSummaryParts` が持つ——**画面を描かずに機械で
 * 確かめられる判断**なので、部品側で組み立てない。
 *
 * 見た目は既存のまとめ行（`ActivityHeader`）にそろえる。**新しい線・枠・バッジを置かない**
 * （`DESIGN.md` §33・§8）。畳んでいる間も1行のカードに見せる地の面は、行の器の側が敷く
 * （`index.css` の `[data-fold-card]`）。増えた数字は、演出が動かせるよう
 * `data-fold-count` を付け、写しの受け口は `data-fold-target` に置く（設計§10）。
 */

import type { FoldRow } from '@/lib/transcriptFold'
import { foldSummaryParts } from '@/lib/transcriptFold'

/** 狭い区画で畳む前の、要約の全文（読み上げにも使う）。 */
function fullSummary(row: FoldRow): string {
  const parts = foldSummaryParts(row.counts)
  if (parts.length === 0) {
    return '作業の記録'
  }
  return parts.map((part) => part.text).join('・')
}

export function FoldHeader({ row, onToggle }: { row: FoldRow; onToggle: () => void }) {
  const parts = foldSummaryParts(row.counts)
  const detailParts = parts.filter((part) => part.kind !== 'failed')
  const failed = parts.find((part) => part.kind === 'failed')
  const summary = fullSummary(row)
  const diffText = row.diff ? ` +${row.diff.added} −${row.diff.removed}` : ''
  const label = `${summary}${diffText}${row.expanded ? ' を畳む' : ' を開く'}`
  // **まだ何もしまっていない間は、押せない「作業の記録」**（設計§3）。
  // 数字も山形も出さないが、演出の着地点として同じ高さで場所を取る。
  const placeholder = row.filedCount === 0

  return (
    <div
      data-testid="transcript-row"
      data-kind="fold"
      data-depth={row.depth}
      data-expanded={row.expanded}
      data-fold-id={row.id}
      data-filed-count={row.filedCount}
      style={{ paddingLeft: `${row.depth * 1.25}rem` }}
      className="fold-header py-0.5 text-sm"
    >
      {placeholder ? (
        <div data-fold-target={row.id} className="text-fold-muted px-2">
          作業の記録
        </div>
      ) : (
        <button
          type="button"
          aria-expanded={row.expanded}
          aria-label={label}
          onClick={onToggle}
          className="hover:bg-muted/40 flex w-full items-start gap-2 rounded px-2 text-left"
        >
          <span data-fold-target={row.id} className="relative flex min-w-0 shrink items-baseline gap-1.5">
            <span className="fold-summary-full text-fold-muted min-w-0 shrink truncate">
              {parts.length === 0 ? (
                '作業の記録'
              ) : (
                detailParts.map((part, index) => (
                  <span key={part.kind} data-fold-slot={part.kind} className="inline-block">
                    <span data-fold-count={part.kind}>
                      {part.text.slice(0, part.text.lastIndexOf(' '))} <span data-fold-number="">{part.count}</span>
                    </span>
                    {index < detailParts.length - 1 ? '・' : ''}
                  </span>
                ))
              )}
            </span>
            {/* 狭い区画では「作業 7件」へ。意味は `aria-label` が全文で持つ */}
            <span data-fold-count="total" className="fold-summary-compact text-fold-muted shrink-0">
              作業 <span data-fold-number="">{row.filedCount}</span>件
            </span>
            {failed && (
              <span data-fold-slot="failed" className="shrink-0 whitespace-nowrap text-red-400">
                <span data-fold-count="failed">
                  失敗 <span data-fold-number="">{failed.count}</span>
                </span>
              </span>
            )}
            {row.diff && (
              <span data-fold-slot="diff" data-testid="fold-diff" className="shrink-0 text-xs">
                <span data-fold-count="added" className="text-emerald-400">
                  +{row.diff.added}
                </span>{' '}
                <span data-fold-count="removed" className="text-red-400">
                  −{row.diff.removed}
                </span>
              </span>
            )}
          </span>
          <span aria-hidden data-fold-slot="chevron" className="chevron-mark text-muted-foreground shrink-0 text-xs">
            {row.expanded ? '⌄' : '›'}
          </span>
        </button>
      )}
    </div>
  )
}
