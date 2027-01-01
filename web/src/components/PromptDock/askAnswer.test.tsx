import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { Node } from '@/lib/protocol'
import { AskAnswerBody } from './AskAnswerBody'
import { askSummary, readAskUserQuestion } from './askAnswer'

type ToolCall = Extract<Node, { kind: 'tool_call' }>

const input = {
  questions: [
    {
      question: '果物は？',
      header: '果物',
      multiSelect: false,
      options: [{ label: 'りんご', description: '' }],
    },
    {
      question: '色は？',
      header: '色',
      multiSelect: true,
      options: [{ label: '赤', description: '' }],
    },
  ],
}

function call(overrides: Partial<ToolCall>): ToolCall {
  return {
    kind: 'tool_call',
    name: 'AskUserQuestion',
    input,
    result: null,
    status: 'pending',
    subagent: null,
    ...overrides,
  } as ToolCall
}

describe('AskUserQuestion の履歴の行', () => {
  it('答え済みは toolUseResult の answers から質問と答えを対にする', () => {
    const node = call({
      status: 'ok',
      result: { questions: input.questions, answers: { '果物は？': 'りんご', '色は？': '赤, 緑' }, annotations: {} },
    })
    expect(readAskUserQuestion(node).lines.map((line) => line.answer)).toEqual(['りんご', '赤, 緑'])
    expect(askSummary(node, false)).toBe('りんご / 赤, 緑')
    render(<AskAnswerBody cardId="card" node={node} />)
    expect(screen.getAllByTestId('ask-answer-value').map((el) => el.textContent)).toEqual([
      'りんご',
      '赤, 緑',
    ])
  })

  it('文字列の結果（"質問"="答え"）からも読む', () => {
    const node = call({
      status: 'ok',
      result: 'User has answered your questions: "果物は？"="りんご", "色は？"="赤". You can now continue.',
    })
    expect(readAskUserQuestion(node).lines.map((line) => line.answer)).toEqual(['りんご', '赤'])
  })

  it('答えが空のまま送られたものは「答えなし」', () => {
    const node = call({ status: 'ok', result: { answers: {}, annotations: {} } })
    expect(readAskUserQuestion(node).outcome).toBe('unanswered')
    expect(askSummary(node, false)).toBe('答えなし')
  })

  it('拒否されたものは「辞退した」と出る', () => {
    const node = call({ status: 'error', result: 'User rejected tool use' })
    expect(readAskUserQuestion(node).outcome).toBe('declined')
    render(<AskAnswerBody cardId="card" node={node} />)
    expect(screen.getAllByTestId('ask-answer-value')[0]).toHaveTextContent('辞退した')
  })

  it('拒否の結果の文（記録の実物）は、どの形でも「辞退した」と読む', () => {
    const rejected =
      "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed."
    expect(readAskUserQuestion(call({ status: 'error', result: rejected })).outcome).toBe('declined')
    expect(readAskUserQuestion(call({ status: 'error', result: 'User rejected tool use' })).outcome).toBe(
      'declined',
    )
  })

  it('道具そのものの失敗は「辞退した」とせず、質問できなかったことと理由を出す', () => {
    const reason =
      "<tool_use_error>InputValidationError: Only an option's label and description are shown here, not previews.</tool_use_error>"
    const node = call({ status: 'error', result: reason })
    const reading = readAskUserQuestion(node)
    expect(reading.outcome).toBe('failed')
    expect(reading.reason).toContain('InputValidationError')
    expect(askSummary(node, false)).toBe('質問できませんでした')
    render(<AskAnswerBody cardId="card" node={node} />)
    expect(screen.getByTestId('ask-answer')).toHaveAttribute('data-outcome', 'failed')
    expect(screen.getByTestId('ask-failure-reason')).toHaveTextContent('InputValidationError')
    expect(screen.queryByText('辞退した')).not.toBeInTheDocument()
  })

  it('理由の文が取れないエラーでも、辞退とは言わない', () => {
    expect(readAskUserQuestion(call({ status: 'error', result: null })).outcome).toBe('failed')
  })

  it('まだ待っているものは「回答待ち」', () => {
    expect(askSummary(call({ status: 'pending' }), false)).toBe('回答待ち')
    expect(askSummary(call({ status: 'pending' }), true)).toBe('答える前に止まりました')
  })
})
