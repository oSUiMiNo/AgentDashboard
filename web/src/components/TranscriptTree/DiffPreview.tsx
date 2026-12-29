/**
 * 編集の結果を、ツールを開かずに見せる差分（設計§7）。
 *
 * ターミナルの `git diff` と同じ読み方——行番号、`−`／`+`、行の端までの赤／緑の面、
 * 変えなかった前後の行——を、ツールの入力・結果を開く手前で出す。**`ActivityHeader`
 * のボタンの外、直下**に、変更のあったツールごとに1行。
 *
 * 長い差分は16行まで。**差分の中に別の縦スクロールを作らない**。続きは
 * `toggleDiff` で全 hunk の `DiffView`（構文色付け・ファイルを開く）へ切り替える。
 * 通常のプレビューと全文を同時には置かない。
 */

import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CardId } from '@/lib/protocol'
import type { DiffPreviewRow } from '@/lib/transcriptFold'
import { diffForTool, previewLines } from '@/lib/diff'
import { requestOpenFile } from '@/lib/openFile'
import { getNode } from '@/stores/transcript'
import { DiffView } from './DiffView'

/** パスの末尾だけ。区切りは `/` と `\` の両方を見る。 */
function baseName(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return cut >= 0 ? path.slice(cut + 1) : path
}

const REASON_TEXT: Record<'no-changes' | 'truncated' | 'unknown-form', string> = {
  'no-changes': '差分なし',
  truncated: '記録が省略されました',
  'unknown-form': '差分を取得できませんでした',
}

export function DiffPreview({ cardId, row, onToggle }: { cardId: CardId; row: DiffPreviewRow; onToggle: () => void }) {
  const node = getNode(cardId, row.ownerId)
  const previewRef = useRef<HTMLDivElement>(null)
  const [clipped, setClipped] = useState(false)
  useLayoutEffect(() => {
    const el = previewRef.current
    if (!el) return
    const measure = () => setClipped([...el.querySelectorAll<HTMLElement>('.diff-preview-code')]
      .some(line => line.scrollWidth > line.clientWidth))
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    measure()
    return () => observer.disconnect()
  }, [node, row.expanded])
  const diff = useMemo(() => node?.node.kind === 'tool_call' ? diffForTool(node.node) : null, [node])
  const preview = useMemo(() => diff?.kind === 'changes' ? previewLines(diff.source, 16) : null, [diff])
  if (!diff) {
    return null
  }

  const file = diff.filePath
  const name = baseName(file)
  const open = () => {
    if (file.length > 0 && file !== 'ファイル') {
      requestOpenFile(file)
    }
  }

  let body: React.ReactNode
  if (diff.kind === 'empty-create') {
    body = <p className="text-muted-foreground text-xs">空のファイルを作成</p>
  } else if (diff.kind === 'unavailable') {
    body = <p className="text-muted-foreground text-xs">{REASON_TEXT[diff.reason]}</p>
  } else if (row.expanded) {
    body = (
      <>
        <DiffView diff={diff.source} />
        <button
          type="button"
          data-testid="diff-preview-collapse"
          onClick={onToggle}
          className="text-foreground hover:bg-muted/40 mt-1 rounded px-1 text-xs font-medium"
        >
          畳む
        </button>
      </>
    )
  } else if (preview) {
    body = (
      <>
        <div ref={previewRef} className="diff diff-preview-lines">
          {preview.lines.map((line, index) =>
            line.kind === 'gap' ? (
              <div key={index} className="diff-preview-gap" aria-hidden>
                …
              </div>
            ) : (
              <div
                key={index}
                className={`diff-preview-line diff-preview-${line.kind}`}
                data-line-kind={line.kind}
                data-old-line={line.oldLine ?? undefined}
                data-new-line={line.newLine ?? undefined}
              >
                <span className="diff-preview-gutter">
                  {line.kind === 'delete'
                    ? (line.oldLine ?? '')
                    : (line.newLine ?? line.oldLine ?? '')}
                </span>
                <span className="diff-preview-sign" aria-hidden>
                  {line.kind === 'insert' ? '+' : line.kind === 'delete' ? '−' : ' '}
                </span>
                <span className="diff-preview-code" data-tip-cut={line.content}>
                  {line.content}
                </span>
              </div>
            ),
          )}
        </div>
        {(preview.truncated || clipped) && (
          <button
            type="button"
            data-testid="diff-preview-more"
            onClick={onToggle}
            className="text-foreground hover:bg-muted/40 mt-1 rounded px-1 text-xs font-medium"
          >
            続きを読む
          </button>
        )}
      </>
    )
  }

  return (
    <div
      data-testid="transcript-row"
      data-kind="diff-preview"
      data-owner-id={row.ownerId}
      data-diff-preview="true"
      data-expanded={row.expanded}
      data-depth={row.depth}
      style={{ paddingLeft: `${row.depth * 1.25}rem` }}
      className="py-0.5 text-sm"
    >
      <div className="ml-2">
        <div className="text-muted-foreground mb-0.5 flex items-baseline gap-1 text-xs">
          <button
            type="button"
            data-testid="diff-preview-file"
            data-tip={file}
            onClick={open}
            className="hover:text-foreground min-w-0 shrink truncate cursor-pointer font-mono underline decoration-dotted underline-offset-2"
          >
            {name}
          </button>
          {diff.kind === 'changes' && (
            <span data-testid="diff-preview-count" className="shrink-0">
              <span className="text-emerald-400">+{diff.added}</span>{' '}
              <span className="text-red-400">−{diff.removed}</span>
            </span>
          )}
        </div>
        {body}
      </div>
    </div>
  )
}
