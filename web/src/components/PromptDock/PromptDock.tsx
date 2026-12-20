import { promptStatusLabel, type CardId } from '@/lib/protocol'
import { useSessionPrompt } from '@/stores/sessions'
import { PermissionCard } from './PermissionCard'
import { PlanCard } from './PlanCard'
import { QuestionCard } from './QuestionCard'

export function PromptDock({ cardId }: { cardId: CardId }) {
  const prompt = useSessionPrompt(cardId) ?? null
  return (
    <>
      <div role="status" aria-live="polite" data-testid="prompt-live" className="sr-only">
        {prompt ? `${promptStatusLabel(prompt.kind)}：答えると Claude が先へ進みます` : ''}
      </div>
      <span aria-hidden inert className="prompt-release" />
      {prompt?.kind === 'question' && <QuestionCard key={prompt.request_id} cardId={cardId} prompt={prompt} />}
      {prompt?.kind === 'permission' && (
        <PermissionCard key={prompt.request_id} cardId={cardId} prompt={prompt} />
      )}
      {prompt?.kind === 'plan' && <PlanCard key={prompt.request_id} cardId={cardId} prompt={prompt} />}
    </>
  )
}
