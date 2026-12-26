import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PermissionCard } from './PermissionCard'
import { PlanCard } from './PlanCard'
import { QuestionCard } from './QuestionCard'
import { resetDockKeys } from '@/lib/dockKeys'
import type { PendingPrompt } from '@/lib/protocol'

const seen = vi.hoisted(() => ({
  card: {} as Record<string, unknown>,
  pair: {} as Record<string, unknown>,
}))

vi.mock('@/components/DecisionCard/DecisionCard', () => ({
  DecisionCard: (props: Record<string, unknown> & { footer?: ReactNode; children?: ReactNode }) => {
    seen.card = props
    const { ref } = props.sectionProps as { ref: (element: HTMLElement | null) => void }
    return (
      <section tabIndex={-1} ref={ref} data-testid="prompt-dock">
        {props.children}
        {props.footer}
      </section>
    )
  },
}))

vi.mock('@/components/DecisionCard/DecisionPair', () => ({
  DecisionPair: (props: Record<string, unknown>) => {
    seen.pair = props
    return null
  },
}))

type Cursor = 'yes' | 'no' | { side: 'yes' | 'no'; sub: number }
interface Pair {
  cursor: unknown
  hideEsc?: boolean
  onFocusSide: (cursor: Cursor) => void
  yes: { note?: string; subs?: { label: string; onDecide: () => void }[] }
  no: { onDecide: () => void; subs?: { onDecide: () => void }[] }
}
const pair = () => seen.pair as unknown as Pair

const base = { request_id: 'r-1', suggestions: [], requested_at: 1 }
const permission: PendingPrompt = { ...base, kind: 'permission', tool_name: 'Bash', tool_input: { command: 'ls' } }
const plan: PendingPrompt = { ...base, kind: 'plan', tool_name: 'ExitPlanMode', tool_input: { plan: '- a' } }
const question: PendingPrompt = {
  ...base,
  kind: 'question',
  tool_name: 'AskUserQuestion',
  tool_input: { questions: [{ question: 'Q', header: 'H', multiSelect: false, options: [{ label: 'a' }] }] },
}

const onAnswer = vi.fn()
const locked = vi.fn<(by?: 'key' | 'pointer') => boolean>(() => false)
let clock = 1_800_000_000_000

function show(
  Card: typeof PermissionCard,
  prompt: PendingPrompt,
  gate: { arming: boolean; held: string | null } = { arming: false, held: null },
) {
  render(<Card prompt={prompt} restore={undefined} refusal={null} gate={{ locked, ...gate }} onAnswer={onAnswer} />)
  clock += 1_000
  vi.setSystemTime(clock)
}

function press(key: string) {
  act(() => {
    fireEvent.keyDown(screen.getByTestId('prompt-dock'), { key })
  })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(clock)
  onAnswer.mockReset()
  locked.mockReset()
  locked.mockReturnValue(false)
  resetDockKeys()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('歯止めの様子を、カードへ渡す', () => {
  it.each([
    ['許可', PermissionCard, permission],
    ['質問', QuestionCard, question],
    ['計画', PlanCard, plan],
  ])('%s のカード', (_name, Card, prompt) => {
    show(Card, prompt, { arming: true, held: '止めました' })
    expect(seen.card.arming).toBe(true)
    expect(seen.card.held).toBe('止めました')
  })
})

describe('欄を開く操作も歯止めを通る', () => {
  it('指で押した時は pointer、キーで決めた時は key で確かめ、止められたら開かない', () => {
    show(PermissionCard, permission)
    locked.mockReturnValue(true)
    act(() => pair().no.subs![0].onDecide())
    expect(locked).toHaveBeenLastCalledWith('pointer')
    expect(screen.queryByTestId('prompt-deny-reason')).not.toBeInTheDocument()
    locked.mockReturnValue(false)
    press('ArrowRight')
    press('ArrowDown')
    press('Enter')
    expect(locked).toHaveBeenCalledWith('key')
    expect(screen.getByTestId('prompt-deny-reason')).toBeInTheDocument()
  })

  it('計画の「直してもらう」も同じ', () => {
    show(PlanCard, plan)
    locked.mockReturnValue(true)
    act(() => pair().no.onDecide())
    expect(locked).toHaveBeenLastCalledWith('pointer')
    expect(screen.queryByTestId('prompt-plan-revise-message')).not.toBeInTheDocument()
    locked.mockReturnValue(false)
    press('Escape')
    expect(locked).toHaveBeenLastCalledWith('key')
    expect(screen.getByTestId('prompt-plan-revise-message')).toBeInTheDocument()
  })
})

describe('Tab で焦点が来たボタンへ、印を動かす', () => {
  it('許可のカード：拒否に焦点が来たら、Enter で拒否', () => {
    show(PermissionCard, permission)
    act(() => pair().onFocusSide('no'))
    expect(pair().cursor).toBe('no')
    press('Enter')
    expect(onAnswer.mock.calls[0][0]).toMatchObject({ kind: 'deny' })
  })

  it('子の候補に焦点が来たら、印も子へ', () => {
    show(PermissionCard, permission)
    act(() => pair().onFocusSide({ side: 'no', sub: 0 }))
    expect(pair().cursor).toEqual({ side: 'no', sub: 0 })
  })

  it('計画のカード：子に焦点が来たら、Enter でその子を選ぶ', () => {
    show(PlanCard, plan)
    act(() => pair().onFocusSide({ side: 'yes', sub: 0 }))
    press('Enter')
    expect(onAnswer.mock.calls[0][0]).toEqual({ kind: 'plan_approve', mode: 'manual' })
  })

  it.each([
    ['許可', PermissionCard, permission],
    ['計画', PlanCard, plan],
  ])('作業役の%sの確認は「Esc」の札を出さない', (_name, Card, prompt) => {
    show(Card, { ...prompt, subagent: true })
    expect(pair().hideEsc).toBe(true)
  })

  it('作業役でなければ出す', () => {
    show(PermissionCard, permission)
    expect(pair().hideEsc).toBeFalsy()
  })
})

describe('計画の「進める」', () => {
  it('以後の確認が自動になることを添える。1つずつの方は今のまま', () => {
    show(PlanCard, plan)
    expect(pair().yes.note).toBe('以後の確認は自動')
    expect(pair().yes.subs!.map((sub) => sub.label)).toEqual(['1つずつ確認しながら進める'])
  })
})

describe('送った後の印', () => {
  it('2つ目の「聞かないようにする」を押したら、押したボタンを渡す', () => {
    show(PermissionCard, {
      ...permission,
      suggestions: [
        { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }], behavior: 'allow', destination: 'session' },
        { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'cat:*' }], behavior: 'allow', destination: 'session' },
      ],
    })
    const pushed = document.createElement('button')
    act(() => (seen.pair as unknown as { yes: { subs: { onDecide: (from: Element) => void }[] } }).yes.subs[1].onDecide(pushed))
    expect(onAnswer.mock.calls[0]?.[0]).toEqual({ kind: 'allow', suggestion: 1 })
    expect(onAnswer.mock.calls[0]?.[3]).toBe(pushed)
  })
})
