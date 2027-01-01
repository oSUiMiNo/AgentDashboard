import { useLayoutEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from 'react'
import { HistorySearch } from '@/components/HistorySearch/HistorySearch'
import { Button } from '@/components/ui/button'
import { ChevronGlyph, SubagentGlyph } from '@/components/ui/glyphs'
import { TranscriptTree, type TranscriptJump } from '@/components/TranscriptTree/TranscriptTree'
import { stepKey } from '@/components/Viewer/stepKey'
import { ViewerFrame } from '@/components/Viewer/ViewerFrame'
import { PickList, ViewerPicker, type PickControls, type PickItem } from '@/components/Viewer/ViewerPicker'
import type { CardId, NodeId, TreeNode } from '@/lib/protocol'
import { fetchSubagentDetail, type SubagentDetail } from '@/lib/subagentApi'
import { SubagentSheetContext } from '@/lib/subagentSheetContext'
import { runningModelName } from '@/lib/models'
import { useNow } from '@/lib/sessions'
import { useStableCallback } from '@/lib/useStableCallback'
import {
  elapsedMs,
  formatElapsedShort,
  orderSubagents,
  promptOfSubagent,
  type SubagentEntry,
  type SubagentOutcome,
} from '@/lib/subagents'
import {
  mountSubagentView,
  ownerCardOf,
  subagentViewId,
  useSubagentNeedsDetail,
  useSubagents,
  useTranscriptBirth,
} from '@/stores/transcript'
import { RunningRing } from '@/components/ui/RunningRing'
import { useSessionCard } from '@/stores/sessions'
import { modelTableFor, useSettingsStore } from '@/stores/settings'
import { useKeptEffect } from '@/lib/pjtTabScope'

const NO_ROWS: readonly TreeNode[] = []

const OUTCOME_FACE: Record<SubagentOutcome, { word: string; tone: string }> = {
  running: { word: '実行中', tone: 'bg-amber-300/20 text-amber-200' },
  completed: { word: '完了', tone: 'bg-foreground/10 text-foreground' },
  failed: { word: '失敗', tone: 'bg-red-400/20 text-red-300' },
  cancelled: { word: '取り消し', tone: 'bg-foreground/10 text-muted-foreground' },
  stopped: { word: '停止', tone: 'bg-foreground/10 text-muted-foreground' },
  unknown: { word: '結果不明', tone: 'bg-foreground/10 text-muted-foreground' },
}

/** 持ち主の線が切れている間の「実行中」は最後に聞いた値なので、回しも数えもしない */
function useOwnerCut(cardId: CardId): boolean {
  return useSessionCard(ownerCardOf(cardId))?.agent_connected === false
}

function OutcomeGlyph({ outcome, cut }: { outcome: SubagentOutcome; cut: boolean }) {
  if (outcome === 'running') {
    return cut ? null : <RunningRing className="ring-inherit" />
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

function StateBadge({ outcome, cut }: { outcome: SubagentOutcome; cut: boolean }) {
  return (
    <span
      data-testid="subagent-state"
      className={`inline-flex min-w-20 shrink-0 items-center justify-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium ${OUTCOME_FACE[outcome].tone}`}
    >
      <OutcomeGlyph outcome={outcome} cut={cut} />
      {OUTCOME_FACE[outcome].word}
    </span>
  )
}

function entryTitle(entry: SubagentEntry): string {
  return entry.name ?? entry.agentType
}

function useModelNames(cardId: CardId): (entry: SubagentEntry) => string | null {
  const agentId = useSessionCard(ownerCardOf(cardId))?.agent_id ?? null
  const tables = useSettingsStore((state) => state.settings.model_tables)
  const table = modelTableFor(tables, agentId)
  return (entry) => (entry.model === null ? null : runningModelName(entry.model, null, table))
}

function RunningElapsed({ entry }: { entry: SubagentEntry }) {
  const now = useNow()
  return formatElapsedShort(elapsedMs(entry, now))
}

function Facts({
  entry,
  parent,
  model,
  spread,
  cut,
}: {
  entry: SubagentEntry
  parent: SubagentEntry | undefined
  model: string | null
  spread?: boolean
  cut: boolean
}) {
  return (
    <>
      <span data-testid="subagent-kind" className={`min-w-0 wrap-anywhere ${spread ? 'mr-auto' : ''}`}>
        {entry.agentType}
      </span>
      {model !== null && (
        <span
          data-testid="subagent-model"
          data-model={entry.model}
          className="text-foreground shrink-0"
        >
          {entry.effort === null ? model : `${model} ${entry.effort}`}
        </span>
      )}
      {parent && (
        <span data-testid="subagent-parent" className="min-w-0 max-w-full truncate">
          「{entryTitle(parent)}」の中
        </span>
      )}
      <span data-testid="subagent-elapsed" className="shrink-0">
        経過 {entry.running && !cut ? <RunningElapsed entry={entry} /> : formatElapsedShort(elapsedMs(entry, entry.lastAt))}
      </span>
      <span data-testid="subagent-tools" className="shrink-0">
        ツール {entry.toolCount} 回
      </span>
    </>
  )
}

function SubagentList({
  entries,
  modelOf,
  controls,
  cut,
}: {
  cut: boolean
  entries: SubagentEntry[]
  modelOf: (entry: SubagentEntry) => string | null
  controls: PickControls
}) {
  const items: PickItem[] = orderSubagents(entries).map((entry) => ({
    key: entry.id,
    search: [entryTitle(entry), entry.agentType, modelOf(entry), entry.effort].filter(Boolean).join(' '),
    testId: 'subagent-entry',
    attrs: { 'data-running': entry.running ? 'true' : 'false', 'data-outcome': entry.outcome },
    body: (
      <>
        <span className="flex w-full min-w-0 items-start gap-2">
          <StateBadge outcome={entry.outcome} cut={cut} />
          <span data-tip-cut={entryTitle(entry)} className="line-clamp-2 min-w-0 flex-1 text-sm font-medium wrap-anywhere">{entryTitle(entry)}</span>
        </span>
        <span className="text-muted-foreground flex w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs tabular-nums">
          <Facts
            entry={entry}
            parent={entries.find((one) => one.id === entry.parentId)}
            model={modelOf(entry)}
            spread
            cut={cut}
          />
        </span>
      </>
    ),
  }))
  return (
    <PickList
      testId="subagent-list"
      items={items}
      controls={controls}
      filterLabel="サブエージェントを名前・種類・モデルで絞り込む"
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
  const modelOf = useModelNames(cardId)
  const cut = useOwnerCut(cardId)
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
      {(controls) => <SubagentList entries={entries} modelOf={modelOf} controls={controls} cut={cut} />}
    </ViewerPicker>
  )
}

export interface SubagentSearch {
  open: boolean
  focusSignal: number
  onOpen: () => void
  onClose: () => void
}

function useSubagentDetail(cardId: CardId, nodeId: NodeId | null) {
  const birth = useTranscriptBirth(cardId)
  const needed = useSubagentNeedsDetail(cardId, nodeId)
  const scope = `${birth}:${nodeId}`
  const [decided, setDecided] = useState<{ scope: string; fetch: boolean } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [answered, setAnswered] = useState<{ key: string; answer: SubagentDetail } | null>(null)
  if (nodeId !== null && decided?.scope !== scope) {
    setDecided({ scope, fetch: needed })
  }
  const wanted = nodeId !== null && (decided?.scope === scope ? decided.fetch : needed)
  const key = wanted ? `${scope}:${attempt}` : null

  useKeptEffect(() => {
    if (key === null || nodeId === null) {
      return
    }
    const leaving = new AbortController()
    void fetchSubagentDetail(cardId, nodeId, leaving.signal).then((answer) => {
      if (!leaving.signal.aborted) {
        setAnswered({ key, answer })
      }
    })
    return () => leaving.abort()
  }, [cardId, nodeId, key])

  const answer = key !== null && answered?.key === key ? answered.answer : null
  return {
    loading: wanted && answer === null,
    failure: answer?.ok === false ? answer.reason : null,
    rows: answer?.ok ? answer.nodes : NO_ROWS,
    truncated: answer?.ok === true && answer.truncated,
    retry: () => setAttempt((was) => was + 1),
  }
}

function SubagentContent({
  cardId,
  nodeId,
  prompt,
  fetched,
  truncated,
  running,
  active,
  search,
  areaRef,
  contentRef,
}: {
  cardId: CardId
  nodeId: NodeId
  prompt: string | null
  fetched: readonly TreeNode[]
  truncated: boolean
  running: boolean
  active: boolean
  search: SubagentSearch
  areaRef: RefObject<HTMLDivElement | null>
  contentRef: RefObject<HTMLDivElement | null>
}) {
  useKeptEffect(() => mountSubagentView(cardId, nodeId, prompt, fetched), [cardId, nodeId, prompt, fetched])
  const viewId = subagentViewId(cardId, nodeId)
  const [jump, setJump] = useState<TranscriptJump | null>(null)
  const [barHeight, setBarHeight] = useState(0)

  useKeptEffect(() => {
    const content = contentRef.current
    const tree = content?.querySelector<HTMLElement>('[data-testid="transcript-tree"]')
    const held = document.activeElement
    if (tree && (held === document.body || held === content?.closest('[data-testid="subagent-viewer"]'))) {
      tree.tabIndex = -1
      tree.focus({ preventScroll: true })
    }
  }, [contentRef])

  return (
    <div ref={contentRef} data-testid="subagent-content" className="viewer-body relative flex min-h-0 flex-1 flex-col">
      {truncated && (
        <p data-testid="subagent-truncated" className="text-muted-foreground shrink-0 px-2 py-0.5 text-xs">
          一部の記録は省いています
        </p>
      )}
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
  // context の値は描画ごとに変えない（中の行が全部描き直される）
  const openChild = useStableCallback(onOpenChild)
  const entries = useSubagents(cardId)
  const ordered = useMemo(() => orderSubagents(entries), [entries])
  const index = ordered.findIndex((entry) => entry.id === selected)
  const current = index < 0 ? undefined : ordered[index]
  const detail = useSubagentDetail(cardId, current?.id ?? null)
  const prompt = current ? (current.prompt ?? promptOfSubagent(detail.rows, current.id)) : null
  const modelOf = useModelNames(cardId)
  const cut = useOwnerCut(cardId)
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
            <StateBadge outcome={current.outcome} cut={cut} />
            <Facts
              cut={cut}
              entry={current}
              model={modelOf(current)}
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
              data-tip="一覧を開く"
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
          {prompt !== null && <GivenPrompt key={current.id} text={prompt} />}
          {detail.loading ? (
            <p data-testid="subagent-loading" role="status" className="text-muted-foreground flex-1 px-2 py-3 text-sm">
              読み込み中
            </p>
          ) : detail.failure !== null ? (
            <div data-testid="subagent-load-failed" className="flex flex-1 flex-col items-start gap-2 px-2 py-3 text-sm">
              <p className="text-muted-foreground wrap-anywhere">{detail.failure}</p>
              <Button type="button" variant="secondary" size="sm" onClick={detail.retry} className="pointer-coarse:min-h-11">
                もう一度読み込む
              </Button>
            </div>
          ) : (
            <SubagentSheetContext.Provider value={openChild}>
              <SubagentContent
                key={current.id}
                cardId={cardId}
                nodeId={current.id}
                prompt={prompt}
                fetched={detail.rows}
                truncated={detail.truncated}
                running={current.running}
                active={active}
                search={{ ...search, onClose: closeSearch }}
                areaRef={areaRef}
                contentRef={contentRef}
              />
            </SubagentSheetContext.Provider>
          )}
          <p
            data-testid="subagent-input-note"
            className="viewer-note bg-[var(--pane-face,var(--background))] text-muted-foreground pointer-events-none absolute inset-x-0 z-[3] truncate px-2 py-0.5 text-xs"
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
