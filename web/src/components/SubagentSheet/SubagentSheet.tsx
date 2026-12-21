import { useEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { ChevronGlyph, CloseGlyph } from '@/components/ui/glyphs'
import { TranscriptTree } from '@/components/TranscriptTree/TranscriptTree'
import type { CardId, NodeId } from '@/lib/protocol'
import { SHEET_KEY_ATTR, useSheetListReturn } from '@/lib/sheetListReturn'
import { useNow } from '@/lib/sessions'
import { elapsedMs, formatElapsedShort, type SubagentEntry, type SubagentOutcome } from '@/lib/subagents'
import { mountSubagentView, subagentViewId, useSubagents } from '@/stores/transcript'

const OUTCOME_FACE: Record<SubagentOutcome, { word: string; tone: string }> = {
  running: { word: '実行中', tone: 'bg-amber-300/20 text-amber-200' },
  completed: { word: '完了', tone: 'bg-foreground/10 text-foreground' },
  failed: { word: '失敗', tone: 'bg-red-400/20 text-red-300' },
  cancelled: { word: '取り消し', tone: 'bg-foreground/10 text-muted-foreground' },
  unknown: { word: '結果不明', tone: 'bg-foreground/10 text-muted-foreground' },
}

function OutcomeGlyph({ outcome }: { outcome: SubagentOutcome }) {
  if (outcome === 'running') {
    return <span aria-hidden className="operation-pulse" />
  }
  if (outcome === 'completed') {
    return <span aria-hidden className="operation-done" />
  }
  return (
    <span aria-hidden className="leading-none">
      {outcome === 'unknown' ? '?' : '✕'}
    </span>
  )
}

function entryTitle(entry: SubagentEntry): string {
  return entry.name ?? entry.agentType
}

function RunningElapsed({ entry }: { entry: SubagentEntry }) {
  const now = useNow()
  return formatElapsedShort(elapsedMs(entry, now))
}

function EntryButton({
  entry,
  onPick,
}: {
  entry: SubagentEntry
  onPick: () => void
}) {
  return (
    <button
      type="button"
      data-testid="subagent-entry"
      {...{ [SHEET_KEY_ATTR]: entry.id }}
      data-running={entry.running ? 'true' : 'false'}
      data-outcome={entry.outcome}
      onClick={onPick}
      className="subagent-entry prompt-face focus-visible:ring-ring flex w-full min-w-0 shrink-0 flex-col gap-1 rounded-lg px-3 py-2 text-left outline-none focus-visible:ring-2"
    >
      <span className="flex w-full min-w-0 items-center gap-2">
        <span
          data-testid="subagent-state"
          className={`inline-flex min-w-20 shrink-0 items-center justify-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium ${OUTCOME_FACE[entry.outcome].tone}`}
        >
          <OutcomeGlyph outcome={entry.outcome} />
          {OUTCOME_FACE[entry.outcome].word}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{entryTitle(entry)}</span>
      </span>
      <span className="text-muted-foreground flex w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs tabular-nums">
        <span data-testid="subagent-kind" className="mr-auto min-w-0 wrap-anywhere">{entry.agentType}</span>
        <span data-testid="subagent-elapsed">
          経過 {entry.running ? <RunningElapsed entry={entry} /> : formatElapsedShort(elapsedMs(entry, entry.lastAt))}
        </span>
        <span data-testid="subagent-tools">ツール {entry.toolCount} 回</span>
      </span>
    </button>
  )
}

function SubagentContent({ cardId, nodeId }: { cardId: CardId; nodeId: NodeId }) {
  useEffect(() => mountSubagentView(cardId, nodeId), [cardId, nodeId])
  return <TranscriptTree key={nodeId} cardId={subagentViewId(cardId, nodeId)} />
}

export function SubagentSheet({
  cardId,
  selected,
  onSelect,
  onClose,
}: {
  cardId: CardId
  selected: NodeId | null
  onSelect: (nodeId: NodeId | null) => void
  onClose: () => void
}) {
  const entries = useSubagents(cardId)
  const rootRef = useRef<HTMLElement>(null)
  const current = selected === null ? undefined : entries.find((entry) => entry.id === selected)

  const { listRef, remember } = useSheetListReturn(selected, rootRef)

  return (
    <aside
      ref={rootRef}
      tabIndex={-1}
      data-testid="subagent-sheet"
      aria-label="サブエージェント"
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
      className="session-sheet subagent-sheet bg-background absolute inset-x-0 top-0 bottom-[var(--dock-h,0px)] z-[3] flex min-h-0 min-w-0 flex-col gap-2 outline-none @2xl:static @2xl:z-auto @2xl:inset-auto @2xl:w-[min(28rem,45%)] @2xl:shrink-0"
    >
      <div className="session-sheet-heading bg-muted/30 flex shrink-0 items-center gap-2 rounded-lg px-2 py-1">
        {current && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="subagent-back"
            aria-label="サブエージェントの一覧へ戻る"
            title="一覧へ戻る"
            onClick={() => onSelect(null)}
            className="shrink-0"
          >
            <ChevronGlyph direction="left" className="size-3.5" />
          </Button>
        )}
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {current ? entryTitle(current) : 'サブエージェント'}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid="subagent-close"
          aria-label="サブエージェントを閉じる"
          title="閉じる"
          onClick={onClose}
          className="shrink-0"
        >
          <CloseGlyph className="size-3.5" />
        </Button>
      </div>
      {current ? (
        <div data-testid="subagent-content" className="session-sheet-detail flex min-h-0 flex-1 flex-col">
          <SubagentContent cardId={cardId} nodeId={current.id} />
        </div>
      ) : (
        <div
          ref={listRef}
          data-testid="subagent-list"
          className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto @2xl:pb-[var(--dock-h,0px)]"
        >
          {entries.length === 0 ? (
            <p data-testid="subagent-empty" className="text-muted-foreground px-2 py-3 text-sm">
              このセッションのサブエージェントは、まだありません
            </p>
          ) : (
            entries.map((entry) => (
              <EntryButton
                key={entry.id}
                entry={entry}
                onPick={() => {
                  remember(entry.id)
                  onSelect(entry.id)
                }}
              />
            ))
          )}
        </div>
      )}
    </aside>
  )
}
