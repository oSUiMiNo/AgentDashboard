import type { Node } from '@/lib/protocol'
import { parseQuestions } from './promptModel'

type ToolCallNode = Extract<Node, { kind: 'tool_call' }>

export type AskOutcome = 'pending' | 'answered' | 'unanswered' | 'declined'

export interface AskLine {
  header: string
  question: string
  answer: string | null
}

export interface AskReading {
  outcome: AskOutcome
  lines: AskLine[]
}

const ANSWER_PAIR = /"((?:[^"\\]|\\.)*)"="((?:[^"\\]|\\.)*)"/g

function answersOf(result: unknown): Record<string, string> | null {
  if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
    const answers = (result as Record<string, unknown>).answers
    if (typeof answers === 'object' && answers !== null && !Array.isArray(answers)) {
      const picked: Record<string, string> = {}
      for (const [question, value] of Object.entries(answers)) {
        if (typeof value === 'string') {
          picked[question] = value
        }
      }
      return picked
    }
    return null
  }
  if (typeof result === 'string') {
    const picked: Record<string, string> = {}
    for (const match of result.matchAll(ANSWER_PAIR)) {
      picked[match[1]] = match[2]
    }
    return Object.keys(picked).length > 0 ? picked : null
  }
  return null
}

export function readAskUserQuestion(node: ToolCallNode): AskReading {
  const questions = parseQuestions(node.input)
  const answers = node.status === 'ok' ? answersOf(node.result) : null
  const lines = questions.map((item) => ({
    header: item.header,
    question: item.question,
    answer: answers?.[item.question] ?? null,
  }))
  if (node.status === 'pending') {
    return { outcome: 'pending', lines }
  }
  if (node.status === 'error') {
    return { outcome: 'declined', lines }
  }
  return { outcome: lines.some((line) => line.answer !== null) ? 'answered' : 'unanswered', lines }
}

export function askOutcomeLabel(outcome: AskOutcome): string | null {
  switch (outcome) {
    case 'pending':
      return '回答待ち'
    case 'declined':
      return '辞退した'
    case 'unanswered':
      return '答えなし'
    case 'answered':
      return null
  }
}

export function askSummary(node: ToolCallNode): string {
  const reading = readAskUserQuestion(node)
  const label = askOutcomeLabel(reading.outcome)
  if (label !== null) {
    return label
  }
  return reading.lines.map((line) => line.answer ?? '未回答').join(' / ')
}
