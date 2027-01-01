import type { CardId, Node } from '@/lib/protocol'
import { useSessionEnded } from '@/stores/sessions'
import { ownerCardOf } from '@/stores/transcript'
import { askOutcomeLabel, readAskUserQuestion } from './askAnswer'

export function AskAnswerBody({ cardId, node }: { cardId: CardId; node: Extract<Node, { kind: 'tool_call' }> }) {
  const reading = readAskUserQuestion(node)
  const outcomeLabel = askOutcomeLabel(reading.outcome, useSessionEnded(ownerCardOf(cardId)))
  return (
    <ul data-testid="ask-answer" data-outcome={reading.outcome} className="flex flex-col gap-2">
      {reading.lines.map((line) => (
        <li key={line.question} data-testid="ask-answer-line" className="flex flex-col gap-0.5">
          {line.header !== '' && (
            <span className="text-muted-foreground text-xs">{line.header}</span>
          )}
          <span className="text-sm break-words whitespace-pre-wrap">{line.question}</span>
          <span
            data-testid="ask-answer-value"
            className={`text-sm font-medium break-words ${line.answer === null ? 'text-muted-foreground' : 'text-[var(--accent-solid)]'}`}
          >
            {line.answer ?? outcomeLabel ?? '未回答'}
          </span>
        </li>
      ))}
      {reading.lines.length === 0 && (
        <li className="text-muted-foreground text-xs">{outcomeLabel ?? '質問の中身を読み取れませんでした'}</li>
      )}
      {reading.outcome === 'failed' && reading.reason !== null && (
        <li
          data-testid="ask-failure-reason"
          className="text-muted-foreground max-h-40 overflow-auto text-xs break-words whitespace-pre-wrap"
        >
          {reading.reason}
        </li>
      )}
    </ul>
  )
}
