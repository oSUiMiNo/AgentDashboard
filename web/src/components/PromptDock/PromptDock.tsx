import { useLayoutEffect, useRef } from 'react'
import { useDecisionGate } from '@/lib/dockKeys'
import { promptStatusLabel, type CardId, type PendingPrompt, type PromptAnswer } from '@/lib/protocol'
import { submitAnswer, usePromptOutbox } from '@/stores/promptOutbox'
import { useSessionPrompt } from '@/stores/sessions'
import type { CardProps } from './card'
import { PermissionCard } from './PermissionCard'
import { PlanCard } from './PlanCard'
import { QuestionCard } from './QuestionCard'
import { SentStrip, type Fold } from './SentStrip'

function answerName(answer: PromptAnswer): string {
  switch (answer.kind) {
    case 'question':
      return '答え'
    case 'allow':
      return '許可'
    case 'deny':
      return '拒否'
    case 'plan_approve':
      return '承認'
    case 'plan_revise':
      return '修正の依頼'
  }
}

function Card(props: CardProps) {
  switch (props.prompt.kind) {
    case 'question':
      return <QuestionCard {...props} />
    case 'permission':
      return <PermissionCard {...props} />
    case 'plan':
      return <PlanCard {...props} />
    default:
      return null
  }
}

function foldOf(prompt: PendingPrompt, root: HTMLElement | null, from: Element | null): Fold {
  const card = root?.querySelector<HTMLElement>('[data-testid="prompt-dock"]') ?? null
  const glyph = from?.querySelector('svg') ?? null
  const rect = glyph?.getBoundingClientRect()
  return {
    requestId: prompt.request_id,
    height: card?.offsetHeight ?? 0,
    mark: glyph && rect ? { left: rect.left, top: rect.top, html: glyph.outerHTML } : null,
  }
}

export function PromptDock({ cardId }: { cardId: CardId }) {
  const prompt = useSessionPrompt(cardId)
  const request = prompt?.request_id ?? null
  const entry = usePromptOutbox((state) => (request === null ? undefined : state.entries[request]))
  const refusal = usePromptOutbox((state) => (request === null ? undefined : state.refusals[request]))
  const locked = useDecisionGate(cardId, request)
  const root = useRef<HTMLDivElement>(null)
  const fold = useRef<Fold | null>(null)
  const hadFocus = useRef(false)
  const shown = entry ? entry.state : request === null ? null : 'card'

  useLayoutEffect(() => {
    if (shown !== 'card' || !hadFocus.current) return
    hadFocus.current = false
    if (document.activeElement === document.body) {
      root.current?.querySelector<HTMLElement>('[data-testid="prompt-dock"]')?.focus({ preventScroll: true })
    }
  }, [shown, request])

  const answer = (value: PromptAnswer, title: string, draft: unknown, from: Element | null) => {
    if (!prompt || locked()) return
    hadFocus.current = root.current?.contains(document.activeElement) === true
    fold.current = foldOf(prompt, root.current, from)
    submitAnswer({ cardId, requestId: prompt.request_id, answer: value, label: answerName(value), title, draft })
  }

  return (
    <>
      <div role="status" aria-live="polite" data-testid="prompt-live" className="sr-only">
        {!prompt || entry?.state === 'done'
          ? ''
          : entry
            ? `${entry.label}を送っています`
            : `${promptStatusLabel(prompt.kind)}：答えると Claude が先へ進みます`}
      </div>
      <div ref={root} className="contents">
        {prompt && entry && entry.state !== 'done' && (
          <SentStrip
            key={prompt.request_id}
            entry={entry}
            fold={fold.current?.requestId === prompt.request_id ? fold.current : null}
          />
        )}
        {prompt && !entry && (
          <Card
            key={prompt.request_id}
            prompt={prompt}
            restore={refusal?.draft}
            refusal={refusal?.message ?? null}
            locked={locked}
            onAnswer={answer}
          />
        )}
      </div>
    </>
  )
}
