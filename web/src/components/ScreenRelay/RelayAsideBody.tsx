import { Spinner } from '@/components/DecisionCard/icons'
import { unwrapped, widthOf } from '@/lib/relayPermission'
import type { RelayAside } from '@/lib/relayScreen'

export const ASIDE_ANSWERING = '答えを書いています'

const ANSWERING = /^\S Answering…$/u
const NARROWEST = 76
const MARKER = /^(\s*(?:\d+[.)]|[-•*])\s+)\S/u

function answerText(lines: string[]): string {
  const width = Math.max(NARROWEST, ...lines.map(widthOf)) + 1
  let hang = 0
  const rows = lines.map((line) => {
    const marker = MARKER.exec(line)
    const indent = line.length - line.trimStart().length
    const hanging = marker === null && hang > 0 && indent === hang
    if (marker) hang = marker[1].length
    else if (line.trim() !== '' && !hanging) hang = 0
    return { raw: line, text: hanging ? line.trimStart() : line }
  })
  const parts: (typeof rows)[] = []
  for (const row of rows) {
    if (parts.length === 0 || MARKER.test(row.raw)) parts.push([row])
    else parts[parts.length - 1].push(row)
  }
  return parts.flatMap((part) => unwrapped(part, width)).join('\n')
}

export function RelayAsideBody({ aside }: { aside: RelayAside }) {
  const answering = aside.answer.length === 1 && ANSWERING.test(aside.answer[0])
  return (
    <div data-testid="relay-aside" data-user-text="" className="relay-aside">
      {aside.earlier.map((question, index) => (
        <p key={index} data-testid="relay-aside-earlier" className="decision-note">
          {question}
        </p>
      ))}
      <p data-testid="relay-aside-question" className="relay-aside-question">
        {aside.question}
      </p>
      {answering ? (
        <p data-testid="relay-aside-answering" role="status" className="relay-aside-answering">
          <Spinner />
          {ASIDE_ANSWERING}
        </p>
      ) : (
        <div data-testid="relay-aside-answer" className="decision-plane relay-arg-long">
          {answerText(aside.answer)}
        </div>
      )}
    </div>
  )
}
