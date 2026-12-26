import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QuestionCard } from './QuestionCard'
import { resetDockKeys } from '@/lib/dockKeys'
import type { PendingPrompt } from '@/lib/protocol'

const keyboard = vi.hoisted(() => ({ inUse: true }))

vi.mock('@/lib/dockKeys', async (original) => ({
  ...(await original<typeof import('@/lib/dockKeys')>()),
  useKeyboardInUse: () => keyboard.inUse,
}))

const css = readFileSync(resolve(__dirname, '../../decisionCard.css'), 'utf8')

type Question = { question: string; header: string; multiSelect: boolean; options: string[] }

function promptOf(questions: Question[]): PendingPrompt {
  return {
    request_id: 'r-1',
    kind: 'question',
    tool_name: 'AskUserQuestion',
    tool_input: {
      questions: questions.map((entry) => ({
        ...entry,
        options: entry.options.map((label) => ({ label, description: '' })),
      })),
    },
    suggestions: [],
    requested_at: 1,
  }
}

const numbered = (n: number, multiSelect = false): Question => ({
  question: `質問${n}：どれにしますか？`,
  header: `項目${n}`,
  multiSelect,
  options: [`${n}-A`, `${n}-B`],
})

const onAnswer = vi.fn()
let clock = 1_800_000_000_000

function show(questions: Question[]) {
  render(
    <QuestionCard
      prompt={promptOf(questions)}
      restore={undefined}
      refusal={null}
      gate={{ locked: () => false, arming: false, held: null }}
      onAnswer={onAnswer}
    />,
  )
  clock += 1_000
  vi.setSystemTime(clock)
}

function press(key: string) {
  act(() => {
    fireEvent.keyDown(screen.getByTestId('prompt-dock'), { key })
  })
}

const title = () => screen.getByTestId('prompt-title').textContent

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(clock)
  keyboard.inUse = true
  onAnswer.mockReset()
  resetDockKeys()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('開いていない質問の1つ目を、答えとして送らない', () => {
  it('→ で通り過ぎた質問は「まだ」。まとめの Enter は送らず、最初のまだの質問へ移る', () => {
    show([numbered(1), numbered(2), numbered(3)])
    press('ArrowRight')
    press('ArrowRight')
    press('ArrowRight')
    const summary = screen.getByTestId('prompt-summary')
    expect(within(summary).getAllByText('まだ選んでいません')).toHaveLength(3)
    expect(screen.getByTestId('prompt-submit')).toBeDisabled()
    expect(screen.getByTestId('prompt-unanswered')).toHaveTextContent('あと3つ選ぶと送れます')
    expect(screen.getAllByTestId('prompt-tab').map((tab) => tab.getAttribute('data-answered'))).toEqual([
      'false',
      'false',
      'false',
    ])
    press('Enter')
    expect(onAnswer).not.toHaveBeenCalled()
    expect(title()).toBe('質問1：どれにしますか？')
  })

  it('Enter で進んだ質問と選んだ質問は答え済み。まだが残れば、そこへ移る', () => {
    show([numbered(1), numbered(2), numbered(3)])
    press('Enter')
    press('ArrowRight')
    press('2')
    press('ArrowRight')
    expect(screen.getByTestId('prompt-unanswered')).toHaveTextContent('あと1つ選ぶと送れます')
    press('Enter')
    expect(title()).toBe('質問2：どれにしますか？')
    press('Enter')
    press('Enter')
    expect(onAnswer).not.toHaveBeenCalled()
    press('Enter')
    expect(onAnswer.mock.calls[0][0]).toEqual({
      kind: 'question',
      answers: [
        { question: '質問1：どれにしますか？', values: ['1-A'] },
        { question: '質問2：どれにしますか？', values: ['2-A'] },
        { question: '質問3：どれにしますか？', values: ['3-B'] },
      ],
    })
  })

  it('まとめの「まだ選んでいません」を押すと、その質問へ移る', () => {
    show([numbered(1), numbered(2)])
    fireEvent.click(screen.getByTestId('prompt-tab-summary'))
    fireEvent.click(within(screen.getByTestId('prompt-summary')).getAllByRole('button')[1])
    expect(title()).toBe('質問2：どれにしますか？')
  })

  it('質問が1つだけなら、最初の印の1つ目が Enter で決まる', () => {
    show([numbered(1)])
    press('Enter')
    expect(onAnswer.mock.calls[0][0]).toEqual({
      kind: 'question',
      answers: [{ question: '質問1：どれにしますか？', values: ['1-A'] }],
    })
  })
})

describe('まとめの名前', () => {
  const runtime: Question = {
    question: 'どの版にしますか？',
    header: '版',
    multiSelect: false,
    options: ['Node.js (v20)', 'Node.js (v22)', 'Deno (v2)', 'Bun（推奨）', 'Bun'],
  }
  const summaryOf = (digit: string) => {
    show([runtime, numbered(2)])
    press(digit)
    fireEvent.click(screen.getByTestId('prompt-tab-summary'))
    return within(screen.getByTestId('prompt-summary')).getAllByRole('button')[0].querySelector('.decision-opt-name')!
  }

  it.each([
    ['2', 'v22'],
    ['4', 'おすすめ'],
  ])('括弧の中を落とすと重なる名前には、中身を小さい字で添える（%s 番）', (digit, note) => {
    const name = summaryOf(digit)
    expect(name.querySelector('.text-xs')).toHaveTextContent(note)
    expect(name.textContent).not.toMatch(/[（）()]/)
  })

  it('重ならない名前には添えない', () => {
    expect(summaryOf('3').textContent).toBe('Deno')
  })
})

describe('同じ文の質問が2つある', () => {
  it('棒とまとめの目印が重ならない', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    show([numbered(1), numbered(1)])
    fireEvent.click(screen.getByTestId('prompt-tab-summary'))
    expect(error).not.toHaveBeenCalled()
    error.mockRestore()
  })
})

describe('複数選択の「いまの行」と「選んだ行」', () => {
  const rows = () => screen.getAllByRole('checkbox')

  it('いまの行の目印と、選んだ行の目印は別に付く', () => {
    show([numbered(1, true)])
    press('ArrowDown')
    expect(rows()[1]).toHaveAttribute('data-multi')
    expect(rows()[1]).toHaveAttribute('data-on', 'true')
    expect(rows()[1]).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(rows()[0])
    expect(rows()[0]).toHaveAttribute('aria-checked', 'true')
    expect(rows()[1]).toHaveAttribute('data-on', 'false')
  })

  it('キーを使っていない指の端末では、いまの行を出さない。単一選択は今のまま', () => {
    keyboard.inUse = false
    show([numbered(1, true)])
    expect(rows().map((row) => row.getAttribute('data-on'))).toEqual(['false', 'false', 'false'])
  })

  it('単一選択の行には、複数選択の目印が付かない', () => {
    keyboard.inUse = false
    show([numbered(1)])
    const first = screen.getAllByRole('radio')[0]
    expect(first).not.toHaveAttribute('data-multi')
    expect(first).toHaveAttribute('data-on', 'true')
  })

  it('面の色は「選んだ」だけに使い、いまの行は内側の輪郭にする', () => {
    const rule = (selector: string) => {
      const at = css.indexOf(`\n${selector} {`)
      return at < 0 ? '' : css.slice(at, css.indexOf('}', at))
    }
    expect(rule(".decision-opt[data-on='true']:not([data-multi])")).toContain('var(--accent-solid) 21%')
    expect(rule(".decision-opt[data-multi][aria-checked='true']")).toContain('var(--accent-solid) 21%')
    expect(rule(".decision-opt[data-multi][data-on='true']")).toContain('box-shadow: inset')
    expect(rule(".decision-opt[data-multi][data-on='true']")).not.toContain('background')
    expect(css).not.toContain("\n.decision-opt[data-on='true'] {")
  })
})
