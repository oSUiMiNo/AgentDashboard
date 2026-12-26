import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useDecisionGate } from '@/lib/dockKeys'
import { promptStatusLabel, type CardId, type PendingPrompt, type PromptAnswer } from '@/lib/protocol'
import { submitAnswer, usePromptOutbox, type OutboxEntry } from '@/stores/promptOutbox'
import { useSessionPrompt } from '@/stores/sessions'
import type { CardProps } from './card'
import { PermissionCard } from './PermissionCard'
import { PlanCard } from './PlanCard'
import { QuestionCard } from './QuestionCard'
import { SentStrip, type Fold } from './SentStrip'

const PASSED_MS = 420
const PASSED_SEEN_MS = 240

interface Passed {
  entry: OutboxEntry
  until: number
}

function usePassed(cardId: CardId, request: string | null): Passed | null {
  const [passed, setPassed] = useState<Passed | null>(null)
  const since = useRef(new Map<string, number>())

  useEffect(
    () =>
      usePromptOutbox.subscribe((state, before) => {
        for (const entry of Object.values(state.entries)) {
          if (entry.cardId !== cardId) continue
          const was = before.entries[entry.requestId]
          if (!was) since.current.set(entry.requestId, Date.now())
          if (entry.state !== 'done' || was?.state === 'done') continue
          const now = Date.now()
          setPassed({ entry, until: Math.max((since.current.get(entry.requestId) ?? now) + PASSED_MS, now + PASSED_SEEN_MS) })
          since.current.delete(entry.requestId)
        }
      }),
    [cardId],
  )

  useEffect(() => {
    if (passed === null) return
    const timer = setTimeout(() => setPassed(null), Math.max(0, passed.until - Date.now()))
    return () => clearTimeout(timer)
  }, [passed])

  const other = passed !== null && request !== null && request !== passed.entry.requestId
  if (other) setPassed(null)
  return other ? null : passed
}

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

function passedText(answer: PromptAnswer): string {
  switch (answer.kind) {
    case 'question':
      return '答えを送りました'
    case 'allow':
      return '許可しました'
    case 'deny':
      return '拒否しました'
    case 'plan_approve':
      return '承認しました'
    case 'plan_revise':
      return '修正を頼みました'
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
  const gate = useDecisionGate(cardId, request, false)
  const passed = usePassed(cardId, request)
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
    if (!prompt || gate.locked('pointer')) return
    hadFocus.current = root.current?.contains(document.activeElement) === true
    fold.current = foldOf(prompt, root.current, from)
    submitAnswer({ cardId, requestId: prompt.request_id, answer: value, label: answerName(value), title, draft })
  }

  const sending = passed?.entry ?? (prompt && entry && entry.state !== 'done' ? entry : null)

  return (
    <>
      <div role="status" aria-live="polite" data-testid="prompt-live" className="sr-only">
        {passed
          ? passedText(passed.entry.answer)
          : !prompt || entry?.state === 'done'
            ? ''
            : entry
              ? `${entry.label}を送っています`
              : `${promptStatusLabel(prompt.kind)}：答えると Claude が先へ進みます`}
      </div>
      <div ref={root} className="contents">
        {sending && (
          <SentStrip
            key={sending.requestId}
            entry={sending}
            passed={passed ? passedText(passed.entry.answer) : null}
            fold={fold.current?.requestId === sending.requestId ? fold.current : null}
          />
        )}
        {prompt && !entry && (
          <Card
            key={prompt.request_id}
            prompt={prompt}
            restore={refusal?.draft}
            refusal={refusal?.message ?? null}
            gate={gate}
            onAnswer={answer}
          />
        )}
      </div>
    </>
  )
}
