import { useState } from 'react'
import { ActionButton, ChoiceFace } from '@/components/PromptDock/parts'
import { RewindGlyph } from '@/components/ui/glyphs'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { splitPath } from '@/lib/changedFiles'
import type { CardId, NodeId, RewindAction } from '@/lib/protocol'
import {
  NO_CODE_OPTIONS_NOTE,
  REWIND_BLOCK_REASON,
  newOpId,
  optionsFor,
  rewindBlockOf,
  type RewindTargetInfo,
} from '@/lib/rewind'
import { pushCardNotice, useSessionCard, useSessionPrompt, useSessionRelay } from '@/stores/sessions'
import { markRewindRunning, useRewindView } from '@/stores/rewind'
import { isSubagentView, useRewindTarget } from '@/stores/transcript'
import { useSettingsStore } from '@/stores/settings'
import { useWsStore } from '@/stores/ws'

const HEAD_PREVIEW_LENGTH = 40
const FILES_SHOWN = 5

function headPreview(text: string): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim())
  return chars.length > HEAD_PREVIEW_LENGTH
    ? `${chars.slice(0, HEAD_PREVIEW_LENGTH).join('')}…`
    : chars.join('')
}

function confirmLabel(action: RewindAction | null): string {
  return action === 'summarize_from' || action === 'summarize_up_to' ? '要約する' : '巻き戻す'
}

export const PENDING_EDITS_NOTE = 'まだ結果の出ていない編集があります。終わると、戻るファイルが増えることがあります'

function RestoredFiles({
  files,
  hasPendingEdits,
}: {
  files: readonly string[]
  hasPendingEdits: boolean
}) {
  const shown = files.slice(0, FILES_SHOWN)
  const rest = files.length - shown.length
  return (
    <div
      data-testid="rewind-files"
      className="bg-background/60 flex min-w-0 shrink-0 flex-col gap-1 rounded-lg px-3 py-2"
    >
      <p className="text-xs break-words text-amber-300">
        {files.length > 0
          ? `この発言より後に Claude が編集したファイル（${files.length} 件）は、丸ごと元の中身に戻ります`
          : 'ファイルは丸ごと元の中身に戻ります。履歴からは、戻るファイルの名前を読み取れませんでした'}
      </p>
      {files.length > 0 && (
        <ul data-testid="rewind-files-list" className="flex min-w-0 flex-col gap-0.5">
          {shown.map((path) => {
            const { name, dir } = splitPath(path)
            return (
              <li key={path} data-tip-cut={path} className="flex min-w-0 items-baseline gap-2 text-xs">
                <span className="shrink-0 font-mono">{name}</span>
                <span className="text-muted-foreground min-w-0 truncate">{dir}</span>
              </li>
            )
          })}
          {rest > 0 && (
            <li data-testid="rewind-files-rest" className="text-muted-foreground text-xs">
              ほか {rest} 件
            </li>
          )}
        </ul>
      )}
      {hasPendingEdits && (
        <p data-testid="rewind-files-pending" className="text-xs break-words text-amber-300">
          {PENDING_EDITS_NOTE}
        </p>
      )}
      <p className="text-muted-foreground text-xs break-words">
        この後に、あなたや他のセッションが変えた分も消えます。Bash で変えた別のファイルは戻りません
      </p>
    </div>
  )
}

function RewindMenu({
  cardId,
  info,
  onDone,
}: {
  cardId: CardId
  info: RewindTargetInfo
  onDone: () => void
}) {
  const meta = useSessionCard(cardId)
  const prompt = useSessionPrompt(cardId)
  const relay = useSessionRelay(cardId)
  const view = useRewindView(cardId)
  const [picked, setPicked] = useState<RewindAction | null>(null)
  const options = optionsFor(info.hasEdits)
  const block =
    meta === undefined
      ? 'ended'
      : rewindBlockOf({
          status: meta.status,
          hasPrompt: Boolean(prompt),
          hasRelay: Boolean(relay),
          rewinding: view.running,
        })

  const run = () => {
    if (picked === null || block !== null) {
      return
    }
    const op = newOpId()
    const sent = useWsStore.getState().rewind(cardId, info.target, picked, op)
    if (!sent) {
      pushCardNotice(cardId, 'サーバへ繋がっていないので、巻き戻せませんでした')
      return
    }
    markRewindRunning(cardId, info.text, op, { action: picked, nodeId: info.nodeId })
    onDone()
  }

  return (
    <div data-testid="rewind-menu" className="flex min-h-0 flex-col gap-2">
      <header className="flex min-w-0 shrink-0 flex-col gap-0.5">
        <span className="prompt-state self-start">巻き戻す先</span>
        <p
          data-testid="rewind-target-head"
          className="text-sm font-medium break-words"
        >
          「{headPreview(info.target.text_head)}」を送る前
        </p>
      </header>
      <div
        data-testid="rewind-scroll"
        className="-m-0.5 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain p-0.5"
      >
        {block !== null && (
          <p
            role="status"
            data-testid="rewind-blocked"
            className="text-xs text-amber-300 break-words"
          >
            {REWIND_BLOCK_REASON[block]}
          </p>
        )}
        <div
          role="radiogroup"
          aria-label="巻き戻しかた"
          className="prompt-choices flex flex-col gap-1.5"
        >
          {options.map((option) => (
            <ChoiceFace
              key={option.action}
              role="radio"
              on={picked === option.action}
              label={option.label}
              description={option.description}
              disabled={block !== null}
              onToggle={() => setPicked(option.action)}
            />
          ))}
        </div>
        {picked !== null && options.some((option) => option.action === picked && option.touchesCode) && (
          <RestoredFiles files={info.editedFiles} hasPendingEdits={info.hasPendingEdits} />
        )}
        {!info.hasEdits && (
          <p data-testid="rewind-no-code" className="text-muted-foreground text-xs break-words">
            {NO_CODE_OPTIONS_NOTE}
          </p>
        )}
      </div>
      <div className="shrink-0">
        <ActionButton
          testId="rewind-run"
          tone="accent"
          disabled={picked === null || block !== null}
          onClick={run}
        >
          {confirmLabel(picked)}
        </ActionButton>
      </div>
    </div>
  )
}

export function RewindControl({ cardId, nodeId }: { cardId: CardId; nodeId: NodeId }) {
  const info = useRewindTarget(cardId, nodeId)
  const quiet = useSettingsStore((state) => state.settings.motion_quiet)
  const [open, setOpen] = useState(false)
  if (info === undefined || isSubagentView(cardId)) {
    return null
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="rewind-open"
          aria-label="ここへ巻き戻す…"
          data-tip="ここへ巻き戻す"
          onClick={(event) => event.stopPropagation()}
          className="rewind-trigger text-muted-foreground hover:text-foreground focus-visible:ring-ring relative inline-flex size-5 shrink-0 items-center justify-center rounded-sm outline-none after:absolute after:top-0 after:-right-2 after:-bottom-2 after:-left-0.5 after:content-[''] focus-visible:ring-2"
        >
          <RewindGlyph className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        collisionPadding={8}
        inert={!open}
        data-quiet={quiet === 'lively' ? undefined : quiet}
        className="rewind-popover flex max-h-[min(var(--radix-popover-content-available-height),32rem)] w-[min(24rem,calc(100vw-1rem))] flex-col gap-2 overflow-hidden border-0 p-3 shadow-[var(--lift-1)]"
      >
        <RewindMenu cardId={cardId} info={info} onDone={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}
