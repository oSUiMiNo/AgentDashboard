/**
 * コードの差分（設計§7）。
 *
 * ハイライトは**この行が開かれてから**読み込む。閉じたままのツールコールのために
 * ハイライタを起動しない（設計§10 の「可視行のみ」）。
 *
 * プレビュー（`DiffPreview`）と、ツールの詳細（`ToolCallBody`）の両方がこの1つを使う。
 * **同じ差分を2つの部品で別々に解釈しない**ため、ここへ切り出してある。
 */

import { useEffect, useState } from 'react'
import type { HunkTokens } from 'react-diff-view'
import { Diff, Hunk } from 'react-diff-view'
import { requestOpenFile } from '@/lib/openFile'
import { countChanges, type DiffSource } from '@/lib/diff'
import { tokenizeHunks } from '@/lib/highlight'

export function DiffView({ diff }: { diff: DiffSource }) {
  const [tokens, setTokens] = useState<HunkTokens | null>(null)
  const { added, removed } = countChanges(diff.hunks)

  useEffect(() => {
    let alive = true
    void tokenizeHunks(diff.hunks, diff.filePath).then((result) => {
      if (alive) {
        setTokens(result)
      }
    })
    return () => {
      alive = false
    }
  }, [diff])

  return (
    <div data-testid="diff-view" data-highlighted={tokens !== null}>
      <div className="text-muted-foreground mb-1 text-xs">
        <button
          type="button"
          data-testid="diff-open-file"
          title="ファイルの列で開く"
          onClick={() => requestOpenFile(diff.filePath)}
          className="hover:text-foreground cursor-pointer font-mono underline decoration-dotted underline-offset-2"
        >
          {diff.filePath}
        </button>{' '}
        <span className="text-emerald-400">+{added}</span>{' '}
        <span className="text-red-400">-{removed}</span>
      </div>
      <div className="rounded border border-border/60 text-xs">
        <div data-edge-fade="" className="overflow-x-auto">
          <Diff viewType="unified" diffType={diff.diffType} hunks={diff.hunks} tokens={tokens}>
            {(hunks) => hunks.map((hunk, index) => <Hunk key={`${index}:${hunk.content}`} hunk={hunk} />)}
          </Diff>
        </div>
      </div>
    </div>
  )
}
