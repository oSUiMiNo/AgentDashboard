import type { Node } from '@/lib/protocol'
import { parseQuestions } from './promptModel'

type ToolCallNode = Extract<Node, { kind: 'tool_call' }>

export type AskOutcome = 'pending' | 'answered' | 'unanswered' | 'declined' | 'failed'

export interface AskLine {
  header: string
  question: string
  answer: string | null
}

export interface AskReading {
  outcome: AskOutcome
  lines: AskLine[]
  reason: string | null
}

const DECLINED_TEXT =
  /doesn't want to proceed with this tool use|User rejected tool use|rejected \(eg\.|interrupted by user|Declined to answer/i

function resultText(result: unknown): string | null {
  if (typeof result === 'string') {
    return result
  }
  if (result === null || result === undefined) {
    return null
  }
  return JSON.stringify(result, null, 2) ?? null
}

function failureReason(result: unknown): string | null {
  const text = resultText(result)
  if (text === null) {
    return null
  }
  const cleaned = text.replace(/<\/?tool_use_error>/g, '').trim()
  return cleaned === '' ? null : cleaned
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
    answer: answers !== null && Object.hasOwn(answers, item.question) ? answers[item.question] : null,
  }))
  if (node.status === 'pending') {
    return { outcome: 'pending', lines, reason: null }
  }
  if (node.status === 'error') {
    const text = resultText(node.result)
    if (text !== null && DECLINED_TEXT.test(text)) {
      return { outcome: 'declined', lines, reason: null }
    }
    return { outcome: 'failed', lines, reason: failureReason(node.result) }
  }
  return {
    outcome: lines.some((line) => line.answer !== null) ? 'answered' : 'unanswered',
    lines,
    reason: null,
  }
}

export function askOutcomeLabel(outcome: AskOutcome, ended: boolean): string | null {
  switch (outcome) {
    case 'pending':
      return ended ? '答える前に止まりました' : '回答待ち'
    case 'declined':
      return '辞退した'
    case 'failed':
      return '質問できませんでした'
    case 'unanswered':
      return '答えなし'
    case 'answered':
      return null
  }
}

export function askSummary(node: ToolCallNode, ended: boolean): string {
  const reading = readAskUserQuestion(node)
  const label = askOutcomeLabel(reading.outcome, ended)
  if (label !== null) {
    return label
  }
  return reading.lines.map((line) => line.answer ?? '未回答').join(' / ')
}
