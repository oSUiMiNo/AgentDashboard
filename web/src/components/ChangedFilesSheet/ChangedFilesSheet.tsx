/**
 * このセッションで変えたファイルの一覧と、ファイルごとの差分（操作の強化 設計§4-7。`/diff` 相当）。
 *
 * 画面の端から開くシートで、置き場所・開き方・閉じる手は `SubagentSheet`（設計§4-2）と同じ。
 * 2つは同じ場所を使うので同時には開かない（開くほうが、もう一方を閉じる。呼ぶ側 `SessionView` が持つ）。
 *
 * 一覧は「このセッションが変えたファイル」を、**最後に変えた順（新しいものが上）**に並べる。
 * 1つ選ぶと、そのファイルへの変更を**時刻の古い順**に、履歴の差分と同じ部品（`DiffView`）で出す。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { ChevronGlyph, CloseGlyph } from '@/components/ui/glyphs'
import { DiffView } from '@/components/TranscriptTree/DiffView'
import {
  deriveChangedFiles,
  splitPath,
  type ChangedFile,
  type FileChange,
} from '@/lib/changedFiles'
import type { CardId, NodeId } from '@/lib/protocol'
import { SHEET_KEY_ATTR, useSheetListReturn } from '@/lib/sheetListReturn'
import { formatDateTime, formatSentAt } from '@/lib/time'
import { getNodes, useNodesVersion } from '@/stores/transcript'

const TOOL_WORD: Record<string, string> = {
  Edit: '編集',
  Write: '書き込み',
  MultiEdit: 'まとめて編集',
  NotebookEdit: 'ノートブックの編集',
}

const UNREADABLE_WORD: Record<NonNullable<FileChange['unreadable']>, string> = {
  'empty-create': '空のファイルを作成',
  'no-changes': '差分なし',
  truncated: '記録が省略されました',
  'unknown-form': '差分を取得できませんでした',
}

const FIRST_PAGE = 20

function Delta({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="shrink-0 tabular-nums">
      <span className="text-emerald-400">+{added}</span> <span className="text-red-300">−{removed}</span>
    </span>
  )
}

function FileButton({ file, onPick }: { file: ChangedFile; onPick: () => void }) {
  const { name, dir } = splitPath(file.path)
  return (
    <button
      type="button"
      data-testid="changed-file-entry"
      data-path={file.path}
      {...{ [SHEET_KEY_ATTR]: file.path }}
      title={file.path}
      onClick={onPick}
      className="prompt-face focus-visible:ring-ring flex w-full min-w-0 shrink-0 flex-col gap-1 rounded-lg px-3 py-2 text-left outline-none focus-visible:ring-2"
    >
      <span className="flex min-w-0 items-center gap-2">
        <span
          data-testid="changed-file-count"
          className="bg-foreground/10 text-foreground shrink-0 rounded-full px-2 py-0.5 text-xs font-medium"
        >
          {file.changes.length} 回
        </span>
        <span data-testid="changed-file-name" className="min-w-0 flex-1 truncate text-sm font-medium">
          {name}
        </span>
      </span>
      <span className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
        {dir !== '' && (
          <span data-testid="changed-file-dir" className="min-w-0 max-w-full truncate">
            {dir}
          </span>
        )}
        <span data-testid="changed-file-last" title={formatDateTime(file.lastAt) ?? undefined}>
          最後 {formatSentAt(file.lastAt) ?? '—'}
        </span>
        <span data-testid="changed-file-delta">
          <Delta added={file.added} removed={file.removed} />
        </span>
        {file.subagentChanges > 0 && (
          <span data-testid="changed-file-subagent">サブエージェント {file.subagentChanges} 回</span>
        )}
      </span>
    </button>
  )
}

function ChangeView({
  change,
  onShowInHistory,
}: {
  change: FileChange
  onShowInHistory: (nodeId: NodeId) => void
}) {
  return (
    <section data-testid="file-change" data-tool={change.tool} className="flex min-w-0 flex-col gap-1.5">
      <div className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <span data-testid="file-change-time" title={formatDateTime(change.ts) ?? undefined}>
          {formatSentAt(change.ts) ?? '—'}
        </span>
        <span data-testid="file-change-tool">{TOOL_WORD[change.tool] ?? change.tool}</span>
        <Delta added={change.added} removed={change.removed} />
        {change.subagentId !== null && (
          <span
            data-testid="file-change-subagent"
            className="bg-foreground/10 shrink-0 rounded-full px-2 py-0.5 text-[11px]"
          >
            サブエージェント
          </span>
        )}
        <button
          type="button"
          data-testid="file-change-show"
          onClick={() => onShowInHistory(change.nodeId)}
          className="bg-foreground/10 text-muted-foreground hover:bg-foreground/15 hover:text-foreground ml-auto shrink-0 rounded-full px-2.5 py-0.5 text-xs"
        >
          履歴で見る
        </button>
      </div>
      {change.source ? (
        <DiffView diff={change.source} />
      ) : (
        <p data-testid="file-change-note" className="text-muted-foreground text-xs">
          {UNREADABLE_WORD[change.unreadable ?? 'unknown-form']}
        </p>
      )}
    </section>
  )
}

export function ChangedFilesSheet({
  cardId,
  selected,
  onSelect,
  onClose,
  onShowInHistory,
}: {
  cardId: CardId
  selected: string | null
  onSelect: (path: string | null) => void
  onClose: () => void
  onShowInHistory: (nodeId: NodeId) => boolean
}) {
  const version = useNodesVersion(cardId)
  const summary = useMemo(() => deriveChangedFiles(getNodes(cardId)), [cardId, version])
  const rootRef = useRef<HTMLElement>(null)
  const [shown, setShown] = useState(FIRST_PAGE)
  const [notFound, setNotFound] = useState(false)
  const current = selected === null ? undefined : summary.files.find((file) => file.path === selected)

  const { listRef, remember } = useSheetListReturn(selected, rootRef)

  useEffect(() => {
    setShown(FIRST_PAGE)
    setNotFound(false)
  }, [selected])

  const show = (nodeId: NodeId) => {
    if (!onShowInHistory(nodeId)) {
      setNotFound(true)
      return
    }
    setNotFound(false)
    if (rootRef.current && getComputedStyle(rootRef.current).position === 'absolute') {
      onClose()
    }
  }

  return (
    <aside
      ref={rootRef}
      tabIndex={-1}
      data-testid="changed-files-sheet"
      aria-label="変更したファイル"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.stopPropagation()
          if (selected !== null) {
            onSelect(null)
            return
          }
          onClose()
        }
      }}
      className="session-sheet bg-background absolute inset-x-0 top-0 bottom-[var(--dock-h,0px)] z-[3] flex min-h-0 min-w-0 flex-col gap-2 outline-none @2xl:static @2xl:z-auto @2xl:inset-auto @2xl:w-[min(28rem,45%)] @2xl:shrink-0"
    >
      <div className="session-sheet-heading bg-muted/30 flex shrink-0 items-center gap-2 rounded-lg px-2 py-1">
        {current && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="changed-files-back"
            aria-label="変更したファイルの一覧へ戻る"
            title="一覧へ戻る"
            onClick={() => onSelect(null)}
            className="shrink-0"
          >
            <ChevronGlyph direction="left" className="size-3.5" />
          </Button>
        )}
        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={current?.path}>
          {current ? splitPath(current.path).name : '変更したファイル'}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid="changed-files-close"
          aria-label="変更したファイルを閉じる"
          title="閉じる"
          onClick={onClose}
          className="shrink-0"
        >
          <CloseGlyph className="size-3.5" />
        </Button>
      </div>
      {current ? (
        <div
          data-testid="changed-files-detail"
          className="session-sheet-detail flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto @2xl:pb-[var(--dock-h,0px)]"
        >
          {notFound && (
            <p
              data-testid="changed-files-reveal-failed"
              role="status"
              className="bg-muted/30 text-muted-foreground shrink-0 rounded-lg px-3 py-2 text-xs"
            >
              この変更の行は、履歴で見つかりませんでした
            </p>
          )}
          {current.changes.slice(0, shown).map((change) => (
            <ChangeView key={change.nodeId} change={change} onShowInHistory={show} />
          ))}
          {current.changes.length > shown && (
            <button
              type="button"
              data-testid="changed-files-more"
              onClick={() => setShown((前) => 前 + FIRST_PAGE)}
              className="bg-muted/30 hover:bg-muted/60 text-muted-foreground shrink-0 rounded-lg px-3 py-2 text-xs"
            >
              あと {current.changes.length - shown} 件の変更を見る
            </button>
          )}
        </div>
      ) : selected !== null ? (
        <p data-testid="changed-files-gone" className="text-muted-foreground px-2 py-3 text-sm">
          このファイルへの変更は、履歴に見つかりません
        </p>
      ) : (
        <div
          ref={listRef}
          data-testid="changed-files-list"
          className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto @2xl:pb-[var(--dock-h,0px)]"
        >
          {summary.files.length === 0 ? (
            <p data-testid="changed-files-empty" className="text-muted-foreground px-2 py-3 text-sm">
              このセッションでは、まだファイルを変えていません
            </p>
          ) : (
            summary.files.map((file) => (
              <FileButton
                key={file.path}
                file={file}
                onPick={() => {
                  remember(file.path)
                  onSelect(file.path)
                }}
              />
            ))
          )}
          {summary.failed > 0 && (
            <p data-testid="changed-files-failed" className="text-muted-foreground px-2 text-xs">
              失敗した編集 {summary.failed} 件は、含めていません
            </p>
          )}
          {summary.pending > 0 && (
            <p data-testid="changed-files-pending" className="text-muted-foreground px-2 text-xs">
              実行中の編集 {summary.pending} 件は、終わると加わります
            </p>
          )}
        </div>
      )}
    </aside>
  )
}
