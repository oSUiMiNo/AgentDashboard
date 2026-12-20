import { useState } from 'react'
import { ActionButton, ChoiceFace } from '@/components/PromptDock/parts'
import { RewindGlyph } from '@/components/ui/glyphs'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import type { CardId, NodeId, RewindAction } from '@/lib/protocol'
import {
  NO_CODE_OPTIONS_NOTE,
  REWIND_BLOCK_REASON,
  optionsFor,
  rewindBlockOf,
  type RewindTargetInfo,
} from '@/lib/rewind'
import { pushCardNotice, useSessionCard, useSessionPrompt, useSessionRelay } from '@/stores/sessions'
import { markRewindRunning, useRewindView } from '@/stores/rewind'
import { isSubagentView, useRewindTarget } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'

const HEAD_PREVIEW_LENGTH = 40

function headPreview(text: string): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim())
  return chars.length > HEAD_PREVIEW_LENGTH
    ? `${chars.slice(0, HEAD_PREVIEW_LENGTH).join('')}…`
    : chars.join('')
}

function confirmLabel(action: RewindAction | null): string {
  return action === 'summarize_from' || action === 'summarize_up_to' ? '要約する' : '巻き戻す'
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
    const sent = useWsStore.getState().rewind(cardId, info.target, picked)
    if (!sent) {
      pushCardNotice(cardId, 'サーバへ繋がっていないので、巻き戻せませんでした')
      return
    }
    markRewindRunning(cardId, info.text)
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
        className="prompt-choices flex min-h-0 flex-col gap-1.5 overflow-y-auto"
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
      {!info.hasEdits && (
        <p data-testid="rewind-no-code" className="text-muted-foreground text-xs break-words">
          {NO_CODE_OPTIONS_NOTE}
        </p>
      )}
      <ActionButton
        testId="rewind-run"
        tone="accent"
        disabled={picked === null || block !== null}
        onClick={run}
      >
        {confirmLabel(picked)}
      </ActionButton>
    </div>
  )
}

export function RewindControl({ cardId, nodeId }: { cardId: CardId; nodeId: NodeId }) {
  const info = useRewindTarget(cardId, nodeId)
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
          title="ここへ巻き戻す…"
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
        className="rewind-popover flex max-h-[min(var(--radix-popover-content-available-height),32rem)] w-[min(24rem,calc(100vw-1rem))] flex-col gap-2 overflow-hidden border-0 p-3 shadow-[var(--lift-1)]"
      >
        <RewindMenu cardId={cardId} info={info} onDone={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}
