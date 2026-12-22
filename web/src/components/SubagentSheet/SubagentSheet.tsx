import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from 'react'
import { HistorySearch } from '@/components/HistorySearch/HistorySearch'
import { Button } from '@/components/ui/button'
import { ChevronGlyph, SubagentGlyph } from '@/components/ui/glyphs'
import { TranscriptTree, type TranscriptJump } from '@/components/TranscriptTree/TranscriptTree'
import { stepKey } from '@/components/Viewer/stepKey'
import { ViewerFrame } from '@/components/Viewer/ViewerFrame'
import { PickList, ViewerPicker, type PickControls, type PickItem } from '@/components/Viewer/ViewerPicker'
import type { CardId, NodeId } from '@/lib/protocol'
import { SubagentSheetContext } from '@/lib/subagentSheetContext'
import { useNow } from '@/lib/sessions'
import { elapsedMs, formatElapsedShort, orderSubagents, type SubagentEntry, type SubagentOutcome } from '@/lib/subagents'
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

function StateBadge({ outcome }: { outcome: SubagentOutcome }) {
  return (
    <span
      data-testid="subagent-state"
      className={`inline-flex min-w-20 shrink-0 items-center justify-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium ${OUTCOME_FACE[outcome].tone}`}
    >
      <OutcomeGlyph outcome={outcome} />
      {OUTCOME_FACE[outcome].word}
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

function Facts({
  entry,
  parent,
  spread,
}: {
  entry: SubagentEntry
  parent: SubagentEntry | undefined
  spread?: boolean
}) {
  return (
    <>
      <span data-testid="subagent-kind" className={`min-w-0 wrap-anywhere ${spread ? 'mr-auto' : ''}`}>
        {entry.agentType}
      </span>
      {parent && (
        <span data-testid="subagent-parent" className="min-w-0 max-w-full truncate">
          「{entryTitle(parent)}」の中
        </span>
      )}
      <span data-testid="subagent-elapsed" className="shrink-0">
        経過 {entry.running ? <RunningElapsed entry={entry} /> : formatElapsedShort(elapsedMs(entry, entry.lastAt))}
      </span>
      <span data-testid="subagent-tools" className="shrink-0">
        ツール {entry.toolCount} 回
      </span>
    </>
  )
}

function SubagentList({ entries, controls }: { entries: SubagentEntry[]; controls: PickControls }) {
  const items: PickItem[] = orderSubagents(entries).map((entry) => ({
    key: entry.id,
    search: `${entryTitle(entry)} ${entry.agentType}`,
    testId: 'subagent-entry',
    title: entryTitle(entry),
    attrs: { 'data-running': entry.running ? 'true' : 'false', 'data-outcome': entry.outcome },
    body: (
      <>
        <span className="flex w-full min-w-0 items-start gap-2">
          <StateBadge outcome={entry.outcome} />
          <span className="line-clamp-2 min-w-0 flex-1 text-sm font-medium wrap-anywhere">{entryTitle(entry)}</span>
        </span>
        <span className="text-muted-foreground flex w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs tabular-nums">
          <Facts entry={entry} parent={entries.find((one) => one.id === entry.parentId)} spread />
        </span>
      </>
    ),
  }))
  return (
    <PickList
      testId="subagent-list"
      items={items}
      controls={controls}
      filterLabel="サブエージェントを名前・種類で絞り込む"
      empty={
        <p data-testid="subagent-empty" className="text-muted-foreground px-2 py-3 text-sm">
          このセッションのサブエージェントは、まだありません
        </p>
      }
    />
  )
}

export function SubagentPicker({
  cardId,
  open,
  onOpenChange,
  current,
  onPick,
  trigger,
  quiet,
}: {
  cardId: CardId
  open: boolean
  onOpenChange: (open: boolean) => void
  current: NodeId | null
  onPick: (nodeId: NodeId) => void
  trigger: ReactElement
  quiet?: string
}) {
  const entries = useSubagents(cardId)
  return (
    <ViewerPicker
      kind="subagent"
      title="サブエージェント"
      open={open}
      onOpenChange={onOpenChange}
      current={current}
      onPick={onPick}
      trigger={trigger}
      quiet={quiet}
    >
      {(controls) => <SubagentList entries={entries} controls={controls} />}
    </ViewerPicker>
  )
}

export interface SubagentSearch {
  open: boolean
  focusSignal: number
  onOpen: () => void
  onClose: () => void
}

function SubagentContent({
  cardId,
  nodeId,
  prompt,
  running,
  active,
  search,
  areaRef,
  contentRef,
}: {
  cardId: CardId
  nodeId: NodeId
  prompt: string | null
  running: boolean
  active: boolean
  search: SubagentSearch
  areaRef: RefObject<HTMLDivElement | null>
  contentRef: RefObject<HTMLDivElement | null>
}) {
  useEffect(() => mountSubagentView(cardId, nodeId, prompt), [cardId, nodeId, prompt])
  const viewId = subagentViewId(cardId, nodeId)
  const [jump, setJump] = useState<TranscriptJump | null>(null)
  const [barHeight, setBarHeight] = useState(0)
  return (
    <div ref={contentRef} data-testid="subagent-content" className="viewer-body relative flex min-h-0 flex-1 flex-col">
      <TranscriptTree key={nodeId} cardId={viewId} running={running} jump={jump} topInset={barHeight} />
      <HistorySearch
        cardId={viewId}
        wrapperRef={contentRef}
        areaRef={areaRef}
        enabled={active}
        open={search.open}
        focusSignal={search.focusSignal}
        onOpen={search.onOpen}
        onClose={search.onClose}
        onJump={setJump}
        onBarHeight={setBarHeight}
      />
    </div>
  )
}

function GivenPrompt({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  const [clipped, setClipped] = useState(true)
  const bodyRef = useRef<HTMLParagraphElement>(null)

  useLayoutEffect(() => {
    const body = bodyRef.current
    if (!body) {
      return
    }
    const measure = () => {
      if (!open && body.clientHeight > 0) {
        setClipped(body.scrollHeight > body.clientHeight + 1)
      }
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    return () => observer.disconnect()
  }, [text, open])

  return (
    <div data-testid="subagent-prompt" className="bg-muted/30 flex max-h-[40%] shrink-0 flex-col rounded-lg px-3 py-1.5">
      {clipped ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((was) => !was)}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring flex shrink-0 items-center justify-between gap-2 rounded text-left text-xs outline-none focus-visible:ring-2 pointer-coarse:min-h-11"
        >
          <span className="font-medium">渡した指示</span>
          <span className="flex items-center gap-1">
            {open ? 'たたむ' : '全部見る'}
            <ChevronGlyph direction={open ? 'up' : 'down'} className="size-3.5" />
          </span>
        </button>
      ) : (
        <p className="text-muted-foreground shrink-0 text-xs font-medium">渡した指示</p>
      )}
      <p
        ref={bodyRef}
        className={`text-sm whitespace-pre-wrap wrap-anywhere ${open ? 'min-h-0 overflow-y-auto' : 'line-clamp-3'}`}
      >
        {text}
      </p>
    </div>
  )
}

export function SubagentViewer({
  cardId,
  selected,
  onSelect,
  onBack,
  returnTo,
  onOpenChild,
  search,
  active,
  quiet,
}: {
  cardId: CardId
  selected: NodeId
  onSelect: (nodeId: NodeId) => void
  onBack: () => void
  returnTo: NodeId | null
  onOpenChild: (nodeId: NodeId) => void
  search: SubagentSearch
  active: boolean
  quiet?: string
}) {
  const entries = useSubagents(cardId)
  const ordered = useMemo(() => orderSubagents(entries), [entries])
  const index = ordered.findIndex((entry) => entry.id === selected)
  const current = index < 0 ? undefined : ordered[index]
  const [listOpen, setListOpen] = useState(false)
  const areaRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const parent = returnTo === null ? undefined : entries.find((entry) => entry.id === returnTo)
  const closeSearch = () => {
    search.onClose()
    contentRef.current?.querySelector<HTMLElement>('[data-testid="transcript-tree"]')?.focus({ preventScroll: true })
  }

  return (
    <div ref={areaRef} className="contents">
    <ViewerFrame
      kind="subagent"
      label="サブエージェントの中身"
      focusKey={selected}
      active={active}
      quiet={quiet}
      index={index}
      total={ordered.length}
      unit="サブエージェント"
      onStep={(delta) => {
        const next = stepKey(ordered, index, delta)
        if (next) {
          onSelect(next.id)
        }
      }}
      onBack={onBack}
      backName={parent ? entryTitle(parent) : undefined}
      onDismiss={() => {
        if (!search.open || !current) {
          return false
        }
        closeSearch()
        return true
      }}
      name={current ? entryTitle(current) : 'サブエージェント'}
      meta={
        current && (
          <>
            <StateBadge outcome={current.outcome} />
            <Facts
              entry={current}
              parent={current.parentId === returnTo ? undefined : entries.find((one) => one.id === current.parentId)}
            />
          </>
        )
      }
      listButton={
        <SubagentPicker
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
              aria-label="サブエージェントの一覧"
              title="一覧を開く"
              className="shrink-0"
            >
              <SubagentGlyph className="size-3.5" />
            </Button>
          }
        />
      }
    >
      {current ? (
        <>
          {current.prompt !== null && <GivenPrompt key={current.id} text={current.prompt} />}
          <SubagentSheetContext.Provider value={onOpenChild}>
            <SubagentContent
              key={current.id}
              cardId={cardId}
              nodeId={current.id}
              prompt={current.prompt}
              running={current.running}
              active={active}
              search={{ ...search, onClose: closeSearch }}
              areaRef={areaRef}
              contentRef={contentRef}
            />
          </SubagentSheetContext.Provider>
          <p
            data-testid="subagent-input-note"
            className="viewer-note bg-background text-muted-foreground pointer-events-none absolute inset-x-0 z-[3] truncate px-2 py-0.5 text-xs"
          >
            入力はメインの会話へ届きます
          </p>
        </>
      ) : (
        <p data-testid="subagent-gone" className="text-muted-foreground px-2 py-3 text-sm">
          このサブエージェントは、会話に見つかりません。巻き戻しなどで無くなった可能性があります
        </p>
      )}
    </ViewerFrame>
    </div>
  )
}
