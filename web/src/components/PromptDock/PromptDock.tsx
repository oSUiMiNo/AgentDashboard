import { useLayoutEffect, useRef } from 'react'
import { SendGlyph } from '@/components/ui/glyphs'
import { promptStatusLabel, type CardId, type PromptAnswer } from '@/lib/protocol'
import { useSessionPrompt } from '@/stores/sessions'
import { OutgoingAnswer, type PendingReply } from './parts'
import { PermissionCard } from './PermissionCard'
import { PlanCard } from './PlanCard'
import { QuestionCard } from './QuestionCard'

function answerLabel(answer: PromptAnswer): string {
  switch (answer.kind) {
    case 'question':
      return answer.answers.map(({ values }) => values.join('、')).join(' ／ ')
    case 'allow':
      return '許可'
    case 'deny':
      return '拒否'
    case 'plan_approve':
      return answer.mode === 'auto' ? '承認して進める（自動）' : '承認（1つずつ確認）'
    case 'plan_revise':
      return '修正を依頼'
  }
}

export function PromptDock({ cardId }: { cardId: CardId }) {
  const prompt = useSessionPrompt(cardId)
  const request = prompt && prompt.request_id
  const outgoing = useRef<PendingReply | null>(null)
  const release = useRef<HTMLSpanElement>(null)
  const text = useRef<HTMLSpanElement>(null)

  useLayoutEffect(() => {
    const reply = outgoing.current
    outgoing.current = null
    const face = release.current
    const label = text.current
    if (request !== null || reply?.cardId !== cardId || !face || !label || !face.animate) return
    if (!face.closest('.session-dock-float') || face.closest('[data-quiet]') ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    label.textContent = answerLabel(reply.answer)
    face.hidden = false
    const width = label.parentElement?.offsetWidth ?? face.offsetWidth
    const folded = `inset(0 ${Math.max(0, (face.offsetWidth - width) / 2)}px round 14px 6px)`
    const exit = face.animate([
      { transform: 'translateY(0)', clipPath: 'inset(0 round 8px)', easing: 'cubic-bezier(.2,.8,.2,1)' },
      { transform: 'translateY(.5rem)', clipPath: folded, offset: .45 },
      { transform: 'translateY(.75rem)', clipPath: folded, offset: .65, easing: 'ease-in' },
      { transform: 'translateY(1.25rem) scaleY(.4)', clipPath: 'inset(50% 50% round 8px)' },
    ], { duration: 200, id: 'prompt-release' })
    const clear = () => {
      face.hidden = true
      label.textContent = ''
    }
    exit.onfinish = clear
    return () => {
      exit.cancel()
      clear()
    }
  }, [cardId, request])

  return (
    <OutgoingAnswer value={outgoing}>
      <div role="status" aria-live="polite" data-testid="prompt-live" className="sr-only">
        {prompt ? `${promptStatusLabel(prompt.kind)}：答えると Claude が先へ進みます` : ''}
      </div>
      <span ref={release} aria-hidden inert hidden className="prompt-release">
        <span className="flex min-w-0 items-center gap-2 px-4">
          <SendGlyph className="size-4 shrink-0" />
          <span ref={text} className="truncate" />
        </span>
      </span>
      {prompt?.kind === 'question' && <QuestionCard key={prompt.request_id} cardId={cardId} prompt={prompt} />}
      {prompt?.kind === 'permission' && (
        <PermissionCard key={prompt.request_id} cardId={cardId} prompt={prompt} />
      )}
      {prompt?.kind === 'plan' && <PlanCard key={prompt.request_id} cardId={cardId} prompt={prompt} />}
    </OutgoingAnswer>
  )
}
