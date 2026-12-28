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

const on = () =>
  [...screen.getByTestId('prompt-dock').querySelectorAll('.decision-summary, .decision-send')].findIndex(
    (button) => button.getAttribute('data-on') === 'true',
  )

const badge = () =>
  [...screen.getByTestId('prompt-dock').querySelectorAll('.decision-summary, .decision-send')].findIndex((button) =>
    button.textContent?.includes('Enter'),
  )

const free = () => screen.getByTestId('prompt-free-input') as HTMLInputElement

function inside(key: string, init: KeyboardEventInit = {}) {
  act(() => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init })
    vi.advanceTimersByTime(50)
  })
}

describe('まとめの画面を矢印で歩く', () => {
  beforeEach(() => {
    show([numbered(1), numbered(2)])
  })

  it('全部答えてあれば最初の印は「送る」。↑↓ で行と行き来し、Enter は印の物を決める', () => {
    press('Enter')
    press('Enter')
    expect(title()).toBe('答えを確かめて送る')
    expect(on()).toBe(2)
    expect(badge()).toBe(2)
    press('ArrowDown')
    expect(on()).toBe(2)
    press('ArrowUp')
    press('ArrowUp')
    press('ArrowUp')
    expect(on()).toBe(0)
    expect(badge()).toBe(0)
    press('Enter')
    expect(title()).toBe('質問1：どれにしますか？')
    expect(onAnswer).not.toHaveBeenCalled()
  })

  it('まだがあれば最初の印は最初の未回答の行。押せない「送る」には乗らない', () => {
    press('Enter')
    press('ArrowRight')
    press('ArrowRight')
    expect(title()).toBe('答えを確かめて送る')
    expect(on()).toBe(1)
    expect(badge()).toBe(1)
    press('ArrowDown')
    expect(on()).toBe(1)
    press('ArrowUp')
    expect(on()).toBe(0)
    press('Enter')
    expect(title()).toBe('質問1：どれにしますか？')
  })
})

describe('「自分で書く」を矢印で使う', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'requestAnimationFrame'] })
    vi.setSystemTime(clock)
  })

  it('1つだけ選ぶ質問は、矢印で来たら入力欄へ焦点。↑ で上へ戻り、書いた字は残る', () => {
    show([numbered(1)])
    press('ArrowDown')
    press('ArrowDown')
    act(() => vi.advanceTimersByTime(50))
    expect(document.activeElement).toBe(free())
    fireEvent.change(free(), { target: { value: '別の案' } })
    inside('ArrowUp', { isComposing: true })
    expect(document.activeElement).toBe(free())
    inside('ArrowUp')
    expect(screen.queryByTestId('prompt-free-input')).not.toBeInTheDocument()
    expect(screen.getAllByTestId('prompt-choice')[1]).toHaveAttribute('data-on', 'true')
    press('ArrowDown')
    act(() => vi.advanceTimersByTime(50))
    expect(free()).toHaveValue('別の案')
  })

  it('空の入力欄の Enter は、焦点を入力欄に残す', () => {
    show([numbered(1)])
    press('ArrowDown')
    press('ArrowDown')
    act(() => vi.advanceTimersByTime(50))
    act(() => free().focus())
    inside('Enter')
    expect(onAnswer).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(free())
  })

  it('空の入力欄の ← → は前後の質問へ。字があれば字の中を動くだけ', () => {
    show([numbered(1), numbered(2)])
    press('ArrowDown')
    press('ArrowDown')
    act(() => vi.advanceTimersByTime(50))
    fireEvent.change(free(), { target: { value: 'あ' } })
    inside('ArrowRight')
    expect(title()).toBe('質問1：どれにしますか？')
    fireEvent.change(free(), { target: { value: '' } })
    inside('ArrowRight')
    expect(title()).toBe('質問2：どれにしますか？')
  })

  it('いくつでも選ぶ質問は、来ただけでは付けない。字を打ち始めたら付けて入力欄へ', () => {
    show([numbered(1, true)])
    press('ArrowDown')
    press('ArrowDown')
    act(() => vi.advanceTimersByTime(50))
    expect(screen.queryByTestId('prompt-free-input')).not.toBeInTheDocument()
    inside('a')
    expect(screen.getByTestId('prompt-free-toggle')).toHaveAttribute('aria-checked', 'true')
    expect(document.activeElement).toBe(free())
    inside('ArrowUp')
    expect(screen.getAllByTestId('prompt-choice')[1]).toHaveAttribute('data-on', 'true')
    press('ArrowDown')
    act(() => vi.advanceTimersByTime(50))
    expect(document.activeElement).toBe(free())
  })
})
