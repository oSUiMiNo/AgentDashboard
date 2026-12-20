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
    expect(askSummary(node)).toBe('りんご / 赤, 緑')
    render(<AskAnswerBody node={node} />)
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
    expect(askSummary(node)).toBe('答えなし')
  })

  it('拒否されたものは「辞退した」と出る', () => {
    const node = call({ status: 'error', result: 'User rejected tool use' })
    expect(readAskUserQuestion(node).outcome).toBe('declined')
    render(<AskAnswerBody node={node} />)
    expect(screen.getAllByTestId('ask-answer-value')[0]).toHaveTextContent('辞退した')
  })

  it('まだ待っているものは「回答待ち」', () => {
    expect(askSummary(call({ status: 'pending' }))).toBe('回答待ち')
  })
})
