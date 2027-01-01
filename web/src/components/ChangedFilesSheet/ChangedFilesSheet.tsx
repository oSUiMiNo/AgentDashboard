/**
 * このセッションで変えたファイルの一覧と、ファイルごとの差分（操作の強化 設計§4-7。`/diff` 相当）。
 *
 * 一覧の面・中身の見出し・キーは `SubagentSheet` と同じ共通の部品（`components/Viewer`）を使う。
 * 2つは同じ場所に出るので同時には開かない（呼ぶ側 `SessionView` が持つ）。
 *
 * 一覧は「このセッションが変えたファイル」を、**最後に変えた順（新しいものが上）**に並べる。
 * 1つ選ぶと、そのファイルへの変更を**時刻の古い順**に、履歴の差分と同じ部品（`DiffView`）で出す。
 */

import { useMemo, useState, type ReactElement, type RefObject } from 'react'
import { Button } from '@/components/ui/button'
import { ChangedFilesGlyph, ChevronGlyph } from '@/components/ui/glyphs'
import { DiffView } from '@/components/TranscriptTree/DiffView'
import { stepKey } from '@/components/Viewer/stepKey'
import { ViewerFrame } from '@/components/Viewer/ViewerFrame'
import { PickList, ViewerPicker, type PickControls, type PickItem } from '@/components/Viewer/ViewerPicker'
import {
  deriveChangedFiles,
  splitPath,
  type ChangedFile,
  type ChangedFiles,
  type FileChange,
} from '@/lib/changedFiles'
import { RunningRing } from '@/components/ui/RunningRing'
import { isMovingSession, type CardId, type NodeId } from '@/lib/protocol'
import { formatDateTime, formatSentAt } from '@/lib/time'
import { useSessionCard } from '@/stores/sessions'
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

function useChangedFiles(cardId: CardId): ChangedFiles {
  const version = useNodesVersion(cardId)
  return useMemo(() => deriveChangedFiles(getNodes(cardId)), [cardId, version])
}

function CountBadge({ count }: { count: number }) {
  return (
    <span
      data-testid="changed-file-count"
      className="bg-foreground/10 text-foreground inline-flex min-w-20 shrink-0 items-center justify-center rounded-full px-2 py-0.5 text-xs font-medium"
    >
      {count} 回
    </span>
  )
}

function Facts({ file, spread }: { file: ChangedFile; spread?: boolean }) {
  const { dir } = splitPath(file.path)
  const delta = (
    <span data-testid="changed-file-delta" className="shrink-0">
      <Delta added={file.added} removed={file.removed} />
    </span>
  )
  return (
    <>
      {!spread && delta}
      {dir !== '' && (
        <span
          data-testid="changed-file-dir"
          data-tip-cut={file.path}
          className={`min-w-0 max-w-full truncate ${spread ? 'mr-auto' : ''}`}
        >
          {dir}
        </span>
      )}
      <span data-testid="changed-file-last" className="shrink-0" data-tip={formatDateTime(file.lastAt) ?? undefined}>
        最後 {formatSentAt(file.lastAt) ?? '—'}
      </span>
      {spread && delta}
      {spread && file.subagentChanges > 0 && (
        <span data-testid="changed-file-subagent" className="shrink-0">
          サブエージェント {file.subagentChanges} 回
        </span>
      )}
    </>
  )
}

function FileList({ cardId, controls }: { cardId: CardId; controls: PickControls }) {
  const summary = useChangedFiles(cardId)
  const session = useSessionCard(cardId)
  const moving = isMovingSession(session)
  const items: PickItem[] = summary.files.map((file) => ({
    key: file.path,
    search: file.path,
    testId: 'changed-file-entry',
    attrs: { 'data-path': file.path },
    tip: file.path,
    body: (
      <>
        <span className="flex w-full min-w-0 items-start gap-2">
          <CountBadge count={file.changes.length} />
          <span data-testid="changed-file-name" className="line-clamp-2 min-w-0 flex-1 text-sm font-medium wrap-anywhere">
            {splitPath(file.path).name}
          </span>
        </span>
        <span className="text-muted-foreground flex w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs tabular-nums">
          <Facts file={file} spread />
        </span>
      </>
    ),
  }))
  return (
    <PickList
      testId="changed-files-list"
      items={items}
      controls={controls}
      filterLabel="変更したファイルを道とファイル名で絞り込む"
      empty={
        <p data-testid="changed-files-empty" className="text-muted-foreground px-2 py-3 text-sm">
          このセッションでは、まだファイルを変えていません
        </p>
      }
      footer={
        <>
          {summary.failed > 0 && (
            <p data-testid="changed-files-failed" className="text-muted-foreground px-2 text-xs">
              失敗した編集 {summary.failed} 件は、含めていません
            </p>
          )}
          {summary.pending > 0 && (
            <p data-testid="changed-files-pending" className="text-muted-foreground px-2 text-xs">
              {moving && <RunningRing className="mr-1.5 align-[-0.1em]" />}
              {session?.status.kind === 'ended'
                ? `途中で止まった編集 ${summary.pending} 件は、含めていません`
                : `実行中の編集 ${summary.pending} 件は、終わると加わります`}
            </p>
          )}
        </>
      }
    />
  )
}

export function ChangedFilesEntry({ cardId, onOpen }: { cardId: CardId; onOpen: () => void }) {
  const { files } = useChangedFiles(cardId)
  return (
    <button
      type="button"
      data-testid="changed-files-toggle"
      aria-haspopup="dialog"
      onClick={onOpen}
      className="prompt-face flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs pointer-coarse:min-h-11"
    >
      <ChangedFilesGlyph className="size-4 shrink-0" />
      <span className="font-medium">変更したファイル</span>
      <span data-testid="changed-files-count" className="text-muted-foreground ml-auto tabular-nums">
        {files.length} 件
      </span>
      <ChevronGlyph direction="right" className="text-muted-foreground size-3.5 shrink-0" />
    </button>
  )
}

export function ChangedFilesPicker({
  cardId,
  open,
  onOpenChange,
  current,
  onPick,
  trigger,
  anchor,
  quiet,
}: {
  cardId: CardId
  open: boolean
  onOpenChange: (open: boolean) => void
  current: string | null
  onPick: (path: string) => void
  trigger?: ReactElement
  anchor?: RefObject<HTMLElement | null>
  quiet?: string
}) {
  return (
    <ViewerPicker
      kind="changed-files"
      title="変更したファイル"
      open={open}
      onOpenChange={onOpenChange}
      current={current}
      onPick={onPick}
      trigger={trigger}
      anchor={anchor}
      quiet={quiet}
    >
      {(controls) => <FileList cardId={cardId} controls={controls} />}
    </ViewerPicker>
  )
}

function FileChanges({
  file,
  onShowInHistory,
}: {
  file: ChangedFile
  onShowInHistory: (nodeId: NodeId) => boolean
}) {
  const [shown, setShown] = useState(FIRST_PAGE)
  const [notFound, setNotFound] = useState(false)
  return (
    <div
      data-testid="changed-files-detail"
      data-viewer-surface=""
      data-edge-fade-y=""
      className="viewer-body viewer-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2"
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
      {file.changes.slice(0, shown).map((change) => (
        <ChangeView
          key={change.nodeId}
          change={change}
          onShowInHistory={(nodeId) => setNotFound(!onShowInHistory(nodeId))}
        />
      ))}
      {file.changes.length > shown && (
        <button
          type="button"
          data-testid="changed-files-more"
          onClick={() => setShown((前) => 前 + FIRST_PAGE)}
          className="bg-muted/30 hover:bg-muted/60 text-muted-foreground shrink-0 rounded-lg px-3 py-2 text-xs"
        >
          あと {file.changes.length - shown} 件の変更を見る
        </button>
      )}
    </div>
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
        <span data-testid="file-change-time" data-tip={formatDateTime(change.ts) ?? undefined}>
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

export function ChangedFilesViewer({
  cardId,
  selected,
  onSelect,
  onBack,
  onShowInHistory,
  active,
  quiet,
}: {
  cardId: CardId
  selected: string
  onSelect: (path: string) => void
  onBack: () => void
  onShowInHistory: (nodeId: NodeId) => boolean
  active: boolean
  quiet?: string
}) {
  const { files } = useChangedFiles(cardId)
  const index = files.findIndex((file) => file.path === selected)
  const current = index < 0 ? undefined : files[index]
  const [listOpen, setListOpen] = useState(false)

  return (
    <ViewerFrame
      kind="changed-files"
      label="変更したファイルの中身"
      focusKey={selected}
      active={active}
      quiet={quiet}
      index={index}
      total={files.length}
      unit="ファイル"
      onStep={(delta) => {
        const next = stepKey(files, index, delta)
        if (next) {
          onSelect(next.path)
        }
      }}
      onBack={onBack}
      name={splitPath(selected).name}
      nameTitle={selected}
      meta={
        current && (
          <>
            <CountBadge count={current.changes.length} />
            <Facts file={current} />
          </>
        )
      }
      listButton={
        <ChangedFilesPicker
          cardId={cardId}
          open={listOpen && active}
          onOpenChange={setListOpen}
          current={selected}
          onPick={onSelect}
          quiet={quiet}
          trigger={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="viewer-list"
              aria-label="変更したファイルの一覧"
              data-tip="一覧を開く"
              className="shrink-0"
            >
              <ChangedFilesGlyph className="size-3.5" />
            </Button>
          }
        />
      }
    >
      {current ? (
        <FileChanges
          key={current.path}
          file={current}
          onShowInHistory={(nodeId) => {
            if (!onShowInHistory(nodeId)) {
              return false
            }
            onBack()
            return true
          }}
        />
      ) : (
        <p data-testid="changed-files-gone" className="text-muted-foreground px-2 py-3 text-sm">
          このファイルへの変更は、履歴に見つかりません
        </p>
      )}
    </ViewerFrame>
  )
}
