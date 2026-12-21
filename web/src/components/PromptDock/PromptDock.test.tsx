import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { PromptDock } from './PromptDock'
import type { PendingPrompt, PromptAnswer, SessionMeta } from '@/lib/protocol'
import { applyPromptConnectionLost, applyPromptResult, resetPromptReplies } from '@/stores/promptReplies'
import { applySessionSnapshot, clearSessions, getCardNotices, patchSessionPrompt, pushCardNotice } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'
import { ANSWER_RESULT_WAIT_MS, ANSWER_UNCONFIRMED_NOTICE } from './parts'

const CARD = '11111111-2222-3333-4444-555555555555'
const REQUEST = '9f2c0000000000000000000000000001'

function baseMeta(prompt: PendingPrompt | null): SessionMeta {
  return {
    card_id: CARD,
    project: { host: 'local', cwd: '/work/p', name: 'p' },
    claude_session_id: null,
    resumed_from: null,
    permission_mode: null,
    model: null,
    model_label: null,
    model_requested: null,
    status: { kind: 'waiting_permission' },
    subagent_active: 0,
    last_activity_at: 1_700_000_000_000,
    last_assistant_message: null,
    created_at: 1_700_000_000_000,
    hooks_seen: true,
    agent_id: null,
    agent_connected: true,
    account: null,
    toml_account: null,
    session_title: null,
    position: 0,
    nickname: null,
    branched_from: null,
    context_usage: null,
    rate_limits: null,
    cost: null,
    pending_prompt: prompt,
  } as unknown as SessionMeta
}

const singleQuestion: PendingPrompt = {
  request_id: REQUEST,
  kind: 'question',
  tool_name: 'AskUserQuestion',
  tool_input: {
    questions: [
      {
        question: '好きな果物を1つ選んでください。',
        header: '好きな果物',
        multiSelect: false,
        options: [
          { label: 'りんご', description: '赤い' },
          { label: 'みかん', description: '橙' },
        ],
      },
    ],
  },
  suggestions: [],
  requested_at: 1,
}

const multiQuestions: PendingPrompt = {
  ...singleQuestion,
  tool_input: {
    questions: [
      {
        question: '果物は？',
        header: '果物',
        multiSelect: false,
        options: [
          { label: 'りんご', description: '' },
          { label: 'みかん', description: '' },
        ],
      },
      {
        question: '色は？（いくつでも）',
        header: '色',
        multiSelect: true,
        options: [
          { label: '赤', description: '' },
          { label: '緑', description: '' },
        ],
      },
    ],
  },
}

const bashPermission: PendingPrompt = {
  request_id: REQUEST,
  kind: 'permission',
  tool_name: 'Bash',
  tool_input: { command: 'npm test\nnpm run build', description: 'テストを流す' },
  suggestions: [
    {
      type: 'addRules',
      rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }],
      behavior: 'allow',
      destination: 'session',
    },
  ],
  requested_at: 1,
}

const plan: PendingPrompt = {
  request_id: REQUEST,
  kind: 'plan',
  tool_name: 'ExitPlanMode',
  tool_input: { plan: '# 計画\n\n- 手順1\n- 手順2' },
  suggestions: [],
  requested_at: 1,
}

let answerPrompt: Mock<(cardId: string, requestId: string, answer: PromptAnswer) => boolean>

async function show(prompt: PendingPrompt | null) {
  act(() => applySessionSnapshot([baseMeta(prompt)]))
  render(<PromptDock cardId={CARD} />)
  if (prompt !== null) {
    await screen.findByTestId('prompt-dock')
  }
}

let sentOp: string | undefined

beforeEach(() => {
  sentOp = undefined
  answerPrompt = vi.fn(() => true)
  useWsStore.setState({
    answerPrompt: (cardId, requestId, answer, op) => {
      sentOp = op
      return answerPrompt(cardId, requestId, answer)
    },
  })
})

afterEach(() => {
  clearSessions()
  resetPromptReplies()
})

describe('台の出入り', () => {
  it('待つものが無いときは何も描かない', async () => {
    await show(null)
    expect(screen.queryByTestId('prompt-dock')).not.toBeInTheDocument()
  })

  it('待つものが届くと現れ、消える向きの便で消える', async () => {
    await show(null)
    act(() => patchSessionPrompt(CARD, bashPermission))
    await screen.findByTestId('prompt-dock')
    act(() => patchSessionPrompt(CARD, null))
    await waitFor(() => expect(screen.queryByTestId('prompt-dock')).not.toBeInTheDocument())
  })
})

describe('質問のカード', () => {
  it('選択肢と自由入力が同じ大きさの面で並ぶ', async () => {
    await show(singleQuestion)
    const faces = screen.getAllByRole('radio')
    expect(faces.map((face) => face.textContent)).toEqual([
      expect.stringContaining('りんご'),
      expect.stringContaining('みかん'),
      expect.stringContaining('自由入力'),
    ])
  })

  it('選んで「送る」を押すと、選んだラベルだけが答えとして出る', async () => {
    await show(singleQuestion)
    const send = screen.getByTestId('prompt-submit')
    expect(send).toBeDisabled()
    fireEvent.click(screen.getByRole('radio', { name: /みかん/ }))
    expect(send).toBeEnabled()
    fireEvent.click(send)
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, {
      kind: 'question',
      answers: [{ question: '好きな果物を1つ選んでください。', values: ['みかん'] }],
    })
  })

  it('数字は選択だけ、未回答の Enter と連打と変換中と入力欄の数字は送らない', async () => {
    await show(singleQuestion)
    const dock = screen.getByTestId('prompt-dock')
    expect(dock).toHaveFocus()
    fireEvent.keyDown(dock, { key: 'Enter' })
    for (const extra of [{ repeat: true }, { isComposing: true }, { keyCode: 229 }, { ctrlKey: true }]) {
      fireEvent.keyDown(dock, { key: '1', ...extra })
    }
    fireEvent.keyDown(document.body, { key: '1' })
    expect(screen.getByTestId('prompt-submit')).toBeDisabled()
    fireEvent.keyDown(dock, { key: '3' })
    const input = screen.getByTestId('prompt-free-input')
    fireEvent.change(input, { target: { value: 'メロン' } })
    fireEvent.keyDown(input, { key: '2' })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(input).toHaveValue('メロン')
    fireEvent.keyDown(dock, { key: '2' })
    const choice = screen.getByRole('radio', { name: /みかん/ })
    expect(choice).toHaveFocus()
    expect(choice).toHaveAttribute('aria-checked', 'true')
    fireEvent.keyDown(choice, { key: 'Enter', repeat: true })
    expect(answerPrompt).not.toHaveBeenCalled()
    fireEvent.keyDown(choice, { key: 'Enter' })
    fireEvent.keyDown(dock, { key: 'Enter' })
    expect(answerPrompt).toHaveBeenCalledTimes(1)
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, {
      kind: 'question',
      answers: [{ question: '好きな果物を1つ選んでください。', values: ['みかん'] }],
    })
  })

  it('入力中に届いた質問は入力欄のフォーカスを奪わない', async () => {
    render(<input aria-label="指示" />)
    const composer = screen.getByLabelText('指示')
    composer.focus()
    await show(singleQuestion)
    expect(composer).toHaveFocus()
    fireEvent.keyDown(composer, { key: '1' })
    fireEvent.keyDown(composer, { key: 'Enter' })
    expect(screen.getByTestId('prompt-submit')).toBeDisabled()
    expect(answerPrompt).not.toHaveBeenCalled()
  })

  it('並んだ台は自動でフォーカスを取らず、数字・Enter は選んだ区画の要求だけに届く', async () => {
    const second = '11111111-2222-3333-4444-555555555556'
    const request = 'request-2'
    act(() => applySessionSnapshot([
      baseMeta(singleQuestion),
      { ...baseMeta({ ...singleQuestion, request_id: request }), card_id: second },
    ]))
    render(
      <>
        <section data-testid="session-view"><PromptDock cardId={CARD} /></section>
        <section data-testid="session-view"><PromptDock cardId={second} /></section>
      </>,
    )
    await waitFor(() => expect(screen.getAllByTestId('prompt-dock')).toHaveLength(2))
    const [firstDock, secondDock] = screen.getAllByTestId('prompt-dock')
    expect(firstDock).not.toHaveFocus()
    expect(secondDock).not.toHaveFocus()
    secondDock.focus()
    fireEvent.keyDown(secondDock, { key: '1' })
    expect(within(firstDock).getByTestId('prompt-submit')).toBeDisabled()
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
    expect(answerPrompt).toHaveBeenCalledTimes(1)
    expect(answerPrompt).toHaveBeenCalledWith(second, request, {
      kind: 'question',
      answers: [{ question: '好きな果物を1つ選んでください。', values: ['りんご'] }],
    })
  })

  it('複数質問は数字と Enter でまとめを経てから送る', async () => {
    await show(multiQuestions)
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key })
    press('1')
    press('Enter')
    press('2')
    press('1')
    press('Enter')
    expect(screen.getByTestId('prompt-summary')).toBeInTheDocument()
    expect(answerPrompt).not.toHaveBeenCalled()
    press('Enter')
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, {
      kind: 'question',
      answers: [
        { question: '果物は？', values: ['りんご'] },
        { question: '色は？（いくつでも）', values: ['赤', '緑'] },
      ],
    })
  })

  it('自由入力で答えて Enter で次の質問へ進んでも、台にフォーカスが残り、数字キーが効く', async () => {
    await show(multiQuestions)
    fireEvent.click(screen.getByTestId('prompt-free-toggle'))
    const input = await screen.findByTestId('prompt-free-input')
    input.focus()
    fireEvent.change(input, { target: { value: 'ぶどう' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(screen.getByRole('checkbox', { name: /赤/ })).toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByTestId('prompt-dock'))
    fireEvent.keyDown(document.activeElement as Element, { key: '1' })
    expect(screen.getByRole('checkbox', { name: /赤/ })).toHaveAttribute('aria-checked', 'true')
  })

  it('まとめの画面から質問へ戻っても、フォーカスは台に残る', async () => {
    await show(multiQuestions)
    fireEvent.click(screen.getByRole('radio', { name: /りんご/ }))
    fireEvent.click(screen.getByTestId('prompt-tab-summary'))
    const row = within(screen.getByTestId('prompt-summary')).getAllByRole('button')[0] as HTMLElement
    row.focus()
    fireEvent.click(row)

    expect(document.activeElement).toBe(screen.getByTestId('prompt-dock'))
  })

  it('「次へ」で次の質問へ移ったら、本文のスクロールは先頭へ戻る。選ぶだけでは戻らない', async () => {
    await show(multiQuestions)
    const body = screen.getByTestId('prompt-dock').querySelector<HTMLElement>('.prompt-body') as HTMLElement
    body.scrollTop = 240
    fireEvent.click(screen.getByRole('radio', { name: /りんご/ }))
    expect(body.scrollTop).toBe(240)
    fireEvent.click(screen.getByTestId('prompt-next'))
    expect(screen.getByRole('checkbox', { name: /赤/ })).toBeInTheDocument()
    expect(body.scrollTop).toBe(0)
  })

  it('タブやまとめの行で質問・まとめを切り替えても、本文のスクロールは先頭へ戻る', async () => {
    await show(multiQuestions)
    const body = screen.getByTestId('prompt-dock').querySelector<HTMLElement>('.prompt-body') as HTMLElement
    fireEvent.click(screen.getByRole('radio', { name: /りんご/ }))
    body.scrollTop = 180
    fireEvent.click(screen.getByTestId('prompt-tab-summary'))
    expect(body.scrollTop).toBe(0)
    body.scrollTop = 90
    const row = within(screen.getByTestId('prompt-summary')).getAllByRole('button')[0] as HTMLElement
    fireEvent.click(row)
    expect(body.scrollTop).toBe(0)
  })

  it('選び直すと前の選択は外れる（単一選択）', async () => {
    await show(singleQuestion)
    fireEvent.click(screen.getByRole('radio', { name: /りんご/ }))
    fireEvent.click(screen.getByRole('radio', { name: /みかん/ }))
    expect(screen.getByRole('radio', { name: /りんご/ })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('radio', { name: /みかん/ })).toHaveAttribute('aria-checked', 'true')
  })

  it('自由入力を選ぶと入力欄が現れ、書いた文が答えになる', async () => {
    await show(singleQuestion)
    expect(screen.queryByTestId('prompt-free-input')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('prompt-free-toggle'))
    const input = await screen.findByTestId('prompt-free-input')
    fireEvent.change(input, { target: { value: 'ぶどう' } })
    fireEvent.click(screen.getByTestId('prompt-submit'))
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, {
      kind: 'question',
      answers: [{ question: '好きな果物を1つ選んでください。', values: ['ぶどう'] }],
    })
  })

  it('送ったあとは「送っています」を出し、二重には送らない', async () => {
    await show(singleQuestion)
    fireEvent.click(screen.getByRole('radio', { name: /りんご/ }))
    fireEvent.click(screen.getByTestId('prompt-submit'))
    expect(await screen.findByTestId('prompt-sending')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('prompt-submit'))
    expect(answerPrompt).toHaveBeenCalledTimes(1)
  })

  it('断られた（自分の印の結果が「渡せなかった」）ら、理由を出して、もう一度送れる', async () => {
    await show(singleQuestion)
    fireEvent.click(screen.getByRole('radio', { name: /りんご/ }))
    fireEvent.click(screen.getByTestId('prompt-submit'))
    await screen.findByTestId('prompt-sending')
    expect(sentOp).toEqual(expect.any(String))
    act(() => applyPromptResult(sentOp, false, 'その質問はもう終わっています'))
    await waitFor(() => expect(screen.queryByTestId('prompt-sending')).not.toBeInTheDocument())
    expect(screen.getByTestId('prompt-submit')).toBeEnabled()
    expect(getCardNotices(CARD).map((notice) => notice.message)).toContain('その質問はもう終わっています')
    expect(screen.getByRole('radio', { name: /りんご/ })).toBeChecked()
  })

  it('無関係なカードの知らせや、別の印の結果では「送っています」を解かない', async () => {
    await show(singleQuestion)
    fireEvent.click(screen.getByRole('radio', { name: /りんご/ }))
    fireEvent.click(screen.getByTestId('prompt-submit'))
    await screen.findByTestId('prompt-sending')
    act(() => pushCardNotice(CARD, '別の操作の断り'))
    act(() => applyPromptResult('別の画面の印', false, '別の画面の答えの断り'))
    expect(screen.getByTestId('prompt-sending')).toBeInTheDocument()
    act(() => applyPromptResult(sentOp, true, undefined))
    expect(screen.getByTestId('prompt-sending')).toBeInTheDocument()
  })

  it('答えの文字が吸い込まれる退場は、自分の印の結果が「渡せた」ときだけ出し、渡せなかったときは出さない', async () => {
    const animate = vi.fn(() => ({ onfinish: null, cancel: vi.fn() }))
    Object.defineProperty(HTMLElement.prototype, 'animate', { value: animate, configurable: true })
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false } as MediaQueryList)
    try {
      for (const delivered of [false, true]) {
        animate.mockClear()
        act(() => applySessionSnapshot([baseMeta(singleQuestion)]))
        const view = render(
          <div className="session-dock-float">
            <PromptDock cardId={CARD} />
          </div>,
        )
        await screen.findByTestId('prompt-dock')
        fireEvent.click(screen.getByRole('radio', { name: /りんご/ }))
        fireEvent.click(screen.getByTestId('prompt-submit'))
        await screen.findByTestId('prompt-sending')
        act(() => applyPromptResult(sentOp, delivered, delivered ? undefined : '受け取られませんでした'))
        act(() => patchSessionPrompt(CARD, null))
        await waitFor(() => expect(screen.queryByTestId('prompt-dock')).not.toBeInTheDocument())
        expect(animate.mock.calls.length > 0, `渡せた=${delivered}`).toBe(delivered)
        view.unmount()
        clearSessions()
      }
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, 'animate')
    }
  })

  it('答えを送った直後に接続が切れたら、選んだ答えを残して送信中を解き、確かめられなかったと言う（自動で送り直さない）', async () => {
    await show(singleQuestion)
    fireEvent.click(screen.getByRole('radio', { name: /りんご/ }))
    fireEvent.click(screen.getByTestId('prompt-submit'))
    await screen.findByTestId('prompt-sending')
    act(() => applyPromptConnectionLost())
    await waitFor(() => expect(screen.queryByTestId('prompt-sending')).not.toBeInTheDocument())
    expect(getCardNotices(CARD).map((notice) => notice.message)).toContain(ANSWER_UNCONFIRMED_NOTICE)
    expect(screen.getByRole('radio', { name: /りんご/ })).toBeChecked()
    expect(answerPrompt).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('prompt-submit'))
    expect(answerPrompt).toHaveBeenCalledTimes(2)
  })

  it('答えの結果がいつまでも届かないときは、待ちの上限で送信中を解き、確かめられなかったと言う（結果を返さない古い PC）', async () => {
    await show(singleQuestion)
    fireEvent.click(screen.getByRole('radio', { name: /りんご/ }))
    vi.useFakeTimers()
    try {
      fireEvent.click(screen.getByTestId('prompt-submit'))
      expect(screen.getByTestId('prompt-sending')).toBeInTheDocument()
      act(() => vi.advanceTimersByTime(ANSWER_RESULT_WAIT_MS - 1))
      expect(screen.getByTestId('prompt-sending')).toBeInTheDocument()
      act(() => vi.advanceTimersByTime(1))
      expect(screen.queryByTestId('prompt-sending')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
    expect(getCardNotices(CARD).map((notice) => notice.message)).toContain(ANSWER_UNCONFIRMED_NOTICE)
    expect(screen.getByRole('radio', { name: /りんご/ })).toBeChecked()
  })

  it('送れなかったときは「送っています」にならない', async () => {
    answerPrompt.mockReturnValue(false)
    await show(singleQuestion)
    fireEvent.click(screen.getByRole('radio', { name: /りんご/ }))
    fireEvent.click(screen.getByTestId('prompt-submit'))
    expect(screen.queryByTestId('prompt-sending')).not.toBeInTheDocument()
  })

  it('2問以上はタブになり、全部答えるまで「まとめて送る」を押せない', async () => {
    await show(multiQuestions)
    expect(screen.getAllByTestId('prompt-tab')).toHaveLength(2)
    fireEvent.click(screen.getByRole('radio', { name: /りんご/ }))
    expect(screen.getAllByTestId('prompt-tab')[0]).toHaveAttribute('data-answered', 'true')
    expect(screen.getAllByTestId('prompt-tab')[1]).toHaveAttribute('data-answered', 'false')
    fireEvent.click(screen.getByTestId('prompt-tab-summary'))
    expect(screen.getByTestId('prompt-submit')).toBeDisabled()
    expect(screen.getByTestId('prompt-unanswered')).toHaveTextContent('色')
  })

  it('複数選択は選んだ順でなく選択肢の順で、まとめて送る', async () => {
    await show(multiQuestions)
    fireEvent.click(screen.getByRole('radio', { name: /みかん/ }))
    fireEvent.click(screen.getAllByTestId('prompt-tab')[1])
    fireEvent.click(screen.getByRole('checkbox', { name: /緑/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /赤/ }))
    fireEvent.click(screen.getByTestId('prompt-tab-summary'))
    expect(within(screen.getByTestId('prompt-summary')).getByText('赤、緑')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('prompt-submit'))
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, {
      kind: 'question',
      answers: [
        { question: '果物は？', values: ['みかん'] },
        { question: '色は？（いくつでも）', values: ['赤', '緑'] },
      ],
    })
  })
})

describe('権限確認のカード', () => {
  it('見出しはツール名、本文は実行する命令を等幅の複数行で出す', async () => {
    await show(bashPermission)
    expect(screen.getByTestId('prompt-title')).toHaveTextContent('Bash')
    expect(screen.getByTestId('prompt-command').textContent).toBe('npm test\nnpm run build')
  })

  it('「許可」「拒否」は同じ大きさの2つで、どちらも最初は選ばれていない', async () => {
    await show(bashPermission)
    const allow = screen.getByTestId('prompt-allow')
    const deny = screen.getByTestId('prompt-deny')
    expect(allow.className).toBe(deny.className)
    expect(allow).not.toHaveFocus()
    expect(answerPrompt).not.toHaveBeenCalled()
  })

  it('Enter だけでは何も決まらない', async () => {
    await show(bashPermission)
    fireEvent.keyDown(document.body, { key: 'Enter' })
    expect(answerPrompt).not.toHaveBeenCalled()
  })

  it('権限の左右キーはフォーカスの移動だけで、数字でも決まらない', async () => {
    await show(bashPermission)
    const allow = screen.getByTestId('prompt-allow')
    const deny = screen.getByTestId('prompt-deny')
    fireEvent.keyDown(screen.getByTestId('prompt-dock'), { key: '1' })
    allow.focus()
    fireEvent.keyDown(allow, { key: 'ArrowRight' })
    expect(deny).toHaveFocus()
    fireEvent.keyDown(deny, { key: 'ArrowLeft' })
    expect(allow).toHaveFocus()
    expect(answerPrompt).not.toHaveBeenCalled()
  })

  it('「許可」で suggestion なしの許可を送る', async () => {
    await show(bashPermission)
    fireEvent.click(screen.getByTestId('prompt-allow'))
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, { kind: 'allow', suggestion: null })
  })

  it('候補は「許可（このセッションの間）」の形で並び、番号つきで送る', async () => {
    await show(bashPermission)
    const suggestion = screen.getByTestId('prompt-allow-suggestion')
    expect(suggestion).toHaveTextContent('許可（このセッションの間）')
    fireEvent.click(suggestion)
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, { kind: 'allow', suggestion: 0 })
  })

  it('「拒否」は理由なし、「理由をつけて拒否」は欄を開いて理由つきで送る', async () => {
    await show(bashPermission)
    fireEvent.click(screen.getByTestId('prompt-deny'))
    expect(answerPrompt).toHaveBeenLastCalledWith(CARD, REQUEST, {
      kind: 'deny',
      message: null,
      interrupt: false,
    })
  })

  it('理由つきの拒否は、欄を開いて書いてから送る', async () => {
    await show(bashPermission)
    expect(screen.queryByTestId('prompt-deny-reason')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('prompt-deny-reason-toggle'))
    const reason = await screen.findByTestId('prompt-deny-reason')
    expect(screen.getByTestId('prompt-deny-reason-send')).toBeDisabled()
    fireEvent.change(reason, { target: { value: '本番では流さないで' } })
    fireEvent.keyDown(reason, { key: 'Enter', ctrlKey: true, isComposing: true })
    fireEvent.keyDown(reason, { key: 'Enter', metaKey: true, keyCode: 229 })
    expect(answerPrompt).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('prompt-deny-reason-send'))
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, {
      kind: 'deny',
      message: '本番では流さないで',
      interrupt: false,
    })
  })

  it('理由が空白だけなら、Ctrl+Enter でも拒否は送られない', async () => {
    await show(bashPermission)
    fireEvent.click(screen.getByTestId('prompt-deny-reason-toggle'))
    const reason = await screen.findByTestId('prompt-deny-reason')
    fireEvent.change(reason, { target: { value: '   ' } })
    fireEvent.keyDown(reason, { key: 'Enter', ctrlKey: true })
    fireEvent.keyDown(reason, { key: 'Enter', metaKey: true })
    expect(answerPrompt).not.toHaveBeenCalled()
  })

  it('送信中は、理由つきの拒否の Ctrl+Enter も二重に送らない', async () => {
    await show(bashPermission)
    fireEvent.click(screen.getByTestId('prompt-deny-reason-toggle'))
    const reason = await screen.findByTestId('prompt-deny-reason')
    fireEvent.change(reason, { target: { value: '理由' } })
    fireEvent.keyDown(reason, { key: 'Enter', ctrlKey: true })
    await screen.findByTestId('prompt-sending')
    fireEvent.keyDown(reason, { key: 'Enter', ctrlKey: true })
    expect(answerPrompt).toHaveBeenCalledTimes(1)
  })

  it('Edit は差分、WebFetch は URL、そのほかは整形した JSON を出す', async () => {
    const edit: PendingPrompt = {
      ...bashPermission,
      tool_name: 'Edit',
      tool_input: { file_path: '/work/a.txt', old_string: 'aaa', new_string: 'bbb' },
      suggestions: [],
    }
    await show(edit)
    expect(screen.getByTestId('prompt-diff')).toBeInTheDocument()
  })

  it('MultiEdit は、編集ごとに見出しと差分を出し、色付けが終わっても2つ目が1つ目の中身にならない', async () => {
    await show({
      ...bashPermission,
      tool_name: 'MultiEdit',
      tool_input: {
        file_path: '/work/a.ts',
        edits: [
          { old_string: 'const limit = 1', new_string: 'const limit = 2' },
          { old_string: 'updateA()', new_string: 'updateB()', replace_all: true },
        ],
      },
      suggestions: [],
    })
    const edits = screen.getAllByTestId('prompt-diff-edit')
    expect(edits).toHaveLength(2)
    expect(within(edits[0]).getByTestId('prompt-diff-edit-heading').textContent).toContain('1 つ目の編集')
    expect(within(edits[1]).getByTestId('prompt-diff-edit-heading').textContent).toContain('2 つ目の編集')
    expect(within(edits[0]).queryByTestId('prompt-diff-replace-all')).toBeNull()
    expect(within(edits[1]).getByTestId('prompt-diff-replace-all').textContent).toContain('すべて置き換え')
    await waitFor(() => {
      for (const edit of edits) {
        expect(within(edit).getByTestId('diff-view').getAttribute('data-highlighted')).toBe('true')
      }
    })
    expect(edits[0].textContent).toContain('const limit = 2')
    expect(edits[0].textContent).not.toContain('updateB()')
    expect(edits[1].textContent).toContain('updateA()')
    expect(edits[1].textContent).toContain('updateB()')
    expect(edits[1].textContent).not.toContain('const limit')
  })

  it('Edit は見出しを付けず、1つの差分だけを出す', async () => {
    await show({
      ...bashPermission,
      tool_name: 'Edit',
      tool_input: { file_path: '/work/a.ts', old_string: 'a', new_string: 'b' },
      suggestions: [],
    })
    expect(screen.getAllByTestId('prompt-diff-edit')).toHaveLength(1)
    expect(screen.queryByTestId('prompt-diff-edit-heading')).toBeNull()
  })

  it('MCP の道具は、提供元と操作の名前を2段に分け、長い操作の名前も切らずに全部出す', async () => {
    const operation = 'manage_calendar_event_with_a_very_long_operation_name__and_more'
    await show({
      ...bashPermission,
      tool_name: `mcp__plugin_google_workspace__${operation}`,
      tool_input: { calendar: 'primary' },
      suggestions: [],
    })
    expect(screen.getByTestId('prompt-title-lead').textContent).toBe('plugin_google_workspace')
    expect(screen.getByTestId('prompt-title-main').textContent).toBe(operation)
    expect(screen.getByTestId('prompt-title').className).not.toContain('truncate')
    expect(screen.getByTestId('prompt-title-main').className).not.toContain('truncate')
  })

  it('MCP でない道具の名前は、1段のまま', async () => {
    await show(bashPermission)
    expect(screen.queryByTestId('prompt-title-lead')).toBeNull()
    expect(screen.getByTestId('prompt-title').textContent).toBe('Bash')
  })

  it('WebFetch は URL を出す', async () => {
    await show({
      ...bashPermission,
      tool_name: 'WebFetch',
      tool_input: { url: 'https://example.com/a', prompt: '要約して' },
      suggestions: [],
    })
    expect(screen.getByTestId('prompt-url')).toHaveTextContent('https://example.com/a')
  })

  it('知らないツールは、全部の引数を名前と値で出す', async () => {
    await show({
      ...bashPermission,
      tool_name: 'mcp__srv__do',
      tool_input: { a: 1, nested: { b: [1, 2] } },
      suggestions: [],
    })
    expect(screen.getByTestId('prompt-title')).toHaveTextContent('srv')
    const args = screen.getByTestId('prompt-args')
    expect(within(args).getByText('a')).toBeInTheDocument()
    expect(args.textContent).toContain('1')
    expect(args.textContent).toContain('nested')
    expect(args.textContent).toContain('"b"')
  })

  it('url と command を持つ知らないツールは、専用の見せ方にせず、ほかの引数も落とさない', async () => {
    await show({
      ...bashPermission,
      tool_name: 'mcp__http__request',
      tool_input: {
        url: 'https://example.com/api',
        method: 'DELETE',
        body: '{"id": 7}',
        command: 'rm',
      },
      suggestions: [],
    })
    expect(screen.queryByTestId('prompt-url')).not.toBeInTheDocument()
    expect(screen.queryByTestId('prompt-command')).not.toBeInTheDocument()
    const args = screen.getByTestId('prompt-args')
    for (const text of ['https://example.com/api', 'method', 'DELETE', 'body', '{"id": 7}', 'command', 'rm']) {
      expect(args.textContent).toContain(text)
    }
  })

  it('専用の見せ方の道具でも、見せていない引数が残るなら「ほかの引数」に出す', async () => {
    await show({
      ...bashPermission,
      tool_name: 'Bash',
      tool_input: { command: 'ls', description: '一覧', timeout: 600000, dangerouslyDisableSandbox: true },
      suggestions: [],
    })
    const extra = screen.getByTestId('prompt-extra-args')
    expect(extra.textContent).toContain('timeout')
    expect(extra.textContent).toContain('600000')
    expect(extra.textContent).toContain('dangerouslyDisableSandbox')
    expect(extra.textContent).toContain('true')
    expect(extra.textContent).not.toContain('command')
  })

  it('WebFetch の url 以外の引数も、ほかの引数に出す', async () => {
    await show({
      ...bashPermission,
      tool_name: 'WebFetch',
      tool_input: { url: 'https://example.com/a', prompt: '要約して', extra_flag: 'x' },
      suggestions: [],
    })
    expect(screen.getByTestId('prompt-url')).toHaveTextContent('https://example.com/a')
    expect(screen.getByTestId('prompt-extra-args').textContent).toContain('extra_flag')
  })

  it('長い値は畳んであり、開けば全文が読める', async () => {
    const long = 'x'.repeat(400)
    await show({
      ...bashPermission,
      tool_name: 'mcp__srv__do',
      tool_input: { payload: long },
      suggestions: [],
    })
    const args = screen.getByTestId('prompt-args')
    const folded = args.querySelector('details')
    expect(folded).not.toBeNull()
    expect(folded?.textContent).toContain(long)
  })

  it('Write は架空の差分でなく、書き込む全文として出す', async () => {
    await show({
      ...bashPermission,
      tool_name: 'Write',
      tool_input: { file_path: '/work/a.txt', content: 'one\ntwo' },
      suggestions: [],
    })
    expect(screen.queryByTestId('prompt-diff')).not.toBeInTheDocument()
    const write = screen.getByTestId('prompt-write')
    expect(write.textContent).toContain('/work/a.txt')
    expect(screen.getByTestId('prompt-write-content').textContent).toBe('one\ntwo')
    expect(write.textContent).toContain('同じ名前のファイルがあれば中身は置き換わります')
  })
})

describe('計画のカード', () => {
  it('計画を Markdown として描く', async () => {
    await show(plan)
    const body = screen.getByTestId('prompt-plan')
    expect(within(body).getByRole('heading', { name: '計画' })).toBeInTheDocument()
    expect(within(body).getAllByRole('listitem')).toHaveLength(2)
  })

  it('2つの承認はそれぞれの mode で送る', async () => {
    await show(plan)
    fireEvent.click(screen.getByTestId('prompt-plan-manual'))
    expect(answerPrompt).toHaveBeenLastCalledWith(CARD, REQUEST, { kind: 'plan_approve', mode: 'manual' })
  })

  it('自動の承認', async () => {
    await show(plan)
    fireEvent.click(screen.getByTestId('prompt-plan-auto'))
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, { kind: 'plan_approve', mode: 'auto' })
  })

  it('「修正を依頼」は欄を開き、書いた文を送る', async () => {
    await show(plan)
    fireEvent.click(screen.getByTestId('prompt-plan-revise-toggle'))
    const message = await screen.findByTestId('prompt-plan-revise-message')
    expect(screen.getByTestId('prompt-plan-revise-send')).toBeDisabled()
    fireEvent.change(message, { target: { value: '手順2を先に' } })
    fireEvent.click(screen.getByTestId('prompt-plan-revise-send'))
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, {
      kind: 'plan_revise',
      message: '手順2を先に',
    })
  })
})
