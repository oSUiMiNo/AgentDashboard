import { useRef, type RefObject } from 'react'
import { useBornAt, useDockKeys, type DecisionGate, type DockKey } from '@/lib/dockKeys'
import type { PendingPrompt, PromptAnswer } from '@/lib/protocol'
import { promptStatusLabel } from '@/lib/protocol'

export interface CardProps {
  prompt: PendingPrompt
  restore: unknown
  refusal: string | null
  gate: DecisionGate
  onAnswer: (answer: PromptAnswer, title: string, draft: unknown, from: Element | null) => void
}

export function useCardKeys(
  prompt: PendingPrompt,
  gate: DecisionGate,
  onKey: (key: DockKey, event: KeyboardEvent) => boolean,
  picks?: (key: DockKey) => boolean,
): RefObject<HTMLElement | null> {
  const panel = useRef<HTMLElement>(null)
  const bornAt = useBornAt(panel)
  useDockKeys(panel, onKey, {
    enabled: true,
    bornAt,
    gate,
    picks,
    leaveComposerEsc: prompt.subagent === true || prompt.kind === 'question',
  })
  return panel
}

export function sectionProps(prompt: PendingPrompt, ref: RefObject<HTMLElement | null>) {
  return { ref, 'data-kind': prompt.kind, 'data-request': prompt.request_id }
}

export function cardLabel(prompt: PendingPrompt): string {
  return promptStatusLabel(prompt.kind)
}

export function Waiting({ prompt }: { prompt: PendingPrompt }) {
  return (prompt.waiting ?? 0) > 0 ? (
    <span data-testid="prompt-waiting" className="decision-queue">
      ほか{prompt.waiting}件
    </span>
  ) : null
}

export function Refused({ refusal }: { refusal: string | null }) {
  return refusal ? (
    <p role="alert" data-testid="prompt-refused" className="decision-refused">
      {refusal}
    </p>
  ) : null
}

export type Choice = { side: 'yes' | 'no'; sub: number }

export function moveChoice(choice: Choice, key: DockKey, subs: { yes: number; no: number }): Choice | null {
  switch (key) {
    case 'left':
      return { side: 'yes', sub: -1 }
    case 'right':
      return { side: 'no', sub: -1 }
    case 'up':
      return { side: choice.side, sub: Math.max(-1, choice.sub - 1) }
    case 'down':
      return { side: choice.side, sub: Math.min(subs[choice.side] - 1, choice.sub + 1) }
    default:
      return null
  }
}

export function cursorOf(choice: Choice) {
  return choice.sub < 0 ? choice.side : choice
}
