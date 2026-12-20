import { useEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { ChevronGlyph, CloseGlyph } from '@/components/ui/glyphs'
import { TranscriptTree } from '@/components/TranscriptTree/TranscriptTree'
import type { CardId, NodeId } from '@/lib/protocol'
import { useNow } from '@/lib/sessions'
import { elapsedMs, formatElapsedShort, type SubagentEntry } from '@/lib/subagents'
import { mountSubagentView, subagentViewId, useSubagents } from '@/stores/transcript'

function entryTitle(entry: SubagentEntry): string {
  return entry.name ?? entry.agentType
}

function EntryButton({
  entry,
  now,
  onPick,
}: {
  entry: SubagentEntry
  now: number
  onPick: () => void
}) {
  return (
    <button
      type="button"
      data-testid="subagent-entry"
      data-running={entry.running ? 'true' : 'false'}
      onClick={onPick}
      className="bg-muted/30 hover:bg-muted/60 flex w-full min-w-0 flex-col gap-1 rounded-lg px-3 py-2 text-left"
    >
      <span className="flex min-w-0 items-center gap-2">
        <span
          data-testid="subagent-state"
          className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${
            entry.running ? 'bg-amber-300/20 text-amber-200' : 'bg-foreground/10 text-muted-foreground'
          }`}
        >
          {entry.running ? '実行中' : '完了'}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{entryTitle(entry)}</span>
      </span>
      <span className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
        <span data-testid="subagent-kind">{entry.agentType}</span>
        <span data-testid="subagent-elapsed">経過 {formatElapsedShort(elapsedMs(entry, now))}</span>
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
  const now = useNow()
  const rootRef = useRef<HTMLElement>(null)
  const current = selected === null ? undefined : entries.find((entry) => entry.id === selected)

  useEffect(() => {
    rootRef.current?.focus()
  }, [selected])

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
      className="bg-background absolute inset-0 z-[3] flex min-h-0 min-w-0 flex-col gap-2 outline-none @2xl:static @2xl:z-auto @2xl:inset-auto @2xl:w-[min(28rem,45%)] @2xl:shrink-0"
    >
      <div className="bg-muted/30 flex shrink-0 items-center gap-2 rounded-lg px-2 py-1">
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
        <div data-testid="subagent-content" className="flex min-h-0 flex-1 flex-col">
          <SubagentContent cardId={cardId} nodeId={current.id} />
        </div>
      ) : (
        <div
          data-testid="subagent-list"
          className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto pb-[var(--dock-h,0px)]"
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
                now={now}
                onPick={() => onSelect(entry.id)}
              />
            ))
          )}
        </div>
      )}
    </aside>
  )
}
