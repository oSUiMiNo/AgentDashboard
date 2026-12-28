import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Activity } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { PromptDock } from './PromptDock'
import type { PendingPrompt, PromptAnswer, SessionMeta } from '@/lib/protocol'
import { resetDockKeys } from '@/lib/dockKeys'
import {
  applyOutboxResult,
  flushOutbox,
  outboxHeard,
  resetPromptOutbox,
  settlePrompt,
  usePromptOutbox,
} from '@/stores/promptOutbox'
import { applySessionSnapshot, clearSessions, patchSessionPrompt } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'

const touch = vi.hoisted(() => ({ value: false }))
vi.mock('@/lib/pointer', async (original) => ({
  ...(await original<typeof import('@/lib/pointer')>()),
  useCoarsePointer: () => touch.value,
}))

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
let reconnectStalled: Mock<() => boolean>
let sentOps: (string | undefined)[] = []
let clock = 1_800_000_000_000

function later(ms: number) {
  clock += ms
  vi.setSystemTime(clock)
}

async function show(prompt: PendingPrompt | null) {
  act(() => applySessionSnapshot([baseMeta(prompt)]))
  render(<PromptDock cardId={CARD} />)
  if (prompt !== null) {
    await screen.findByTestId('prompt-dock')
  }
  later(1_000)
}

async function next(prompt: PendingPrompt | null) {
  act(() => patchSessionPrompt(CARD, prompt))
  if (prompt === null) {
    await waitFor(() => expect(screen.queryByTestId('prompt-dock')).not.toBeInTheDocument())
  } else {
    await waitFor(() => expect(screen.getByTestId('prompt-dock')).toHaveAttribute('data-request', prompt.request_id))
  }
}

const press = (key: string, extra: object = {}) =>
  fireEvent.keyDown(document.activeElement ?? document.body, { key, ...extra })

function tap(element: Element, pointerType = 'mouse') {
  fireEvent.pointerDown(element, { pointerId: 1, pointerType })
  fireEvent.pointerUp(element, { pointerId: 1, pointerType })
  fireEvent.click(element, { detail: 1 })
}

function stroke(key: string, code = key, on: Element = document.activeElement ?? document.body) {
  const passed = fireEvent.keyDown(on, { key, code })
  fireEvent.keyUp(on, { key, code })
  return passed
}

function fakeTimers() {
  vi.useRealTimers()
  vi.useFakeTimers({ now: clock })
}

function pass(ms: number) {
  clock += ms
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

function atOnce(change: () => void) {
  vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => {
    run(0)
    return 0
  })
  act(change)
  vi.unstubAllGlobals()
}

function replace(prompt: PendingPrompt | null) {
  atOnce(() => patchSessionPrompt(CARD, prompt))
}

function appear(prompt: PendingPrompt) {
  act(() => applySessionSnapshot([baseMeta(prompt)]))
  render(<PromptDock cardId={CARD} />)
  return screen.findByTestId('prompt-dock')
}

const SWAPPED_TEXT = '次の確認に替わったばかりなので、送っていません。もう一度押すと決まります'
const FRESH_TEXT = '出たばかりの確認なので、送っていません。もう一度押すと決まります'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  later(10_000)
  sentOps = []
  answerPrompt = vi.fn(() => true)
  reconnectStalled = vi.fn(() => true)
  useWsStore.setState({
    status: 'open',
    reconnectStalled,
    answerPrompt: (cardId, requestId, answer, op) => {
      sentOps.push(op)
      return answerPrompt(cardId, requestId, answer)
    },
  })
})

afterEach(() => {
  touch.value = false
  clearSessions()
  resetPromptOutbox()
  resetDockKeys()
  vi.useRealTimers()
})

describe('台の出入り', () => {
  it('待つものが無いときは何も描かない', async () => {
    await show(null)
    expect(screen.queryByTestId('prompt-dock')).not.toBeInTheDocument()
  })

  it('待つものが届くと現れ、消える向きの便で消える', async () => {
    await show(null)
    await next(bashPermission)
    await next(null)
  })
})

describe('質問のカード', () => {
  it('選択肢と「自分で書く」が番号つきで並び、単一選択は最初の1つに印が付く', async () => {
    await show(singleQuestion)
    const faces = screen.getAllByRole('radio')
    expect(faces.map((face) => face.textContent)).toEqual([
      expect.stringContaining('りんご'),
      expect.stringContaining('みかん'),
      expect.stringContaining('自分で書く'),
    ])
    expect(screen.getByTestId('prompt-title')).toHaveTextContent('好きな果物を1つ選んでください。')
    expect(screen.getByTestId('decision-kind-detail')).toHaveTextContent('好きな果物')
    expect(faces[0]).toHaveAttribute('data-on', 'true')
  })

  it('選んで「送る」を押すと、選んだラベルだけが答えとして出る', async () => {
    await show(singleQuestion)
    fireEvent.click(screen.getByRole('radio', { name: /みかん/ }))
    fireEvent.click(screen.getByTestId('prompt-submit'))
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, {
      kind: 'question',
      answers: [{ question: '好きな果物を1つ選んでください。', values: ['みかん'] }],
    })
  })

  it('名前の末尾の括弧は札と説明へ分け、答えは元の名前で送る', async () => {
    await show({
      ...singleQuestion,
      tool_input: {
        questions: [
          {
            question: 'どちらにしますか？',
            header: '置き場所',
            multiSelect: false,
            options: [
              { label: '直下に置く（推奨）', description: 'すぐ見つかる' },
              { label: '参考に置く（資料と並ぶ）', description: '' },
            ],
          },
        ],
      },
    })
    const [first, second] = screen.getAllByRole('radio')
    expect(first.querySelector('.decision-opt-name')).toHaveTextContent('直下に置く')
    expect(first.querySelector('.decision-recommended')).toHaveTextContent('おすすめ')
    expect(second.querySelector('.decision-opt-detail')).toHaveTextContent('資料と並ぶ')
    expect(second.textContent).not.toMatch(/[（）]/)
    fireEvent.click(screen.getByTestId('prompt-submit'))
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, {
      kind: 'question',
      answers: [{ question: 'どちらにしますか？', values: ['直下に置く（推奨）'] }],
    })
  })

  it('↑↓ で印が動いて選び直され、Enter で送る', async () => {
    await show(singleQuestion)
    press('ArrowDown')
    expect(screen.getByRole('radio', { name: /みかん/ })).toBeChecked()
    press('ArrowUp')
    expect(screen.getByRole('radio', { name: /りんご/ })).toBeChecked()
    press('2')
    press('Enter')
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, {
      kind: 'question',
      answers: [{ question: '好きな果物を1つ選んでください。', values: ['みかん'] }],
    })
  })

  it('複数選択は印だけが動き、Space で付け外し、何も選ばなければ送れない', async () => {
    await show({
      ...multiQuestions,
      tool_input: { questions: [(multiQuestions.tool_input as { questions: unknown[] }).questions[1]] },
    })
    expect(screen.getByTestId('prompt-submit')).toBeDisabled()
    press('ArrowDown')
    expect(screen.getByRole('checkbox', { name: /緑/ })).toHaveAttribute('data-on', 'true')
    expect(screen.getByRole('checkbox', { name: /緑/ })).not.toBeChecked()
    press(' ')
    expect(screen.getByRole('checkbox', { name: /緑/ })).toBeChecked()
    press(' ')
    expect(screen.getByRole('checkbox', { name: /緑/ })).not.toBeChecked()
    press('1')
    press('Enter')
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, {
      kind: 'question',
      answers: [{ question: '色は？（いくつでも）', values: ['赤'] }],
    })
  })

  it('「自分で書く」の欄の数字と Space は台が取らず、Enter で送る。変換中の Enter は送らない', async () => {
    await show(singleQuestion)
    press('3')
    const input = screen.getByTestId('prompt-free-input')
    input.focus()
    fireEvent.change(input, { target: { value: 'メロン' } })
    press('2')
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(answerPrompt).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, {
      kind: 'question',
      answers: [{ question: '好きな果物を1つ選んでください。', values: ['メロン'] }],
    })
  })

  it('複数質問は、←→ と Enter で進み、まとめを経てから送る', async () => {
    await show(multiQuestions)
    press('Enter')
    expect(screen.getByRole('checkbox', { name: /赤/ })).toBeInTheDocument()
    press('ArrowLeft')
    expect(screen.getByRole('radio', { name: /りんご/ })).toBeInTheDocument()
    press('ArrowRight')
    press('1')
    press('2')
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

  it('右上の棒は質問ごとの読み上げの名前を持ち、全部答えるまで「送る」を押せない', async () => {
    await show(multiQuestions)
    expect(screen.getAllByTestId('prompt-tab')).toHaveLength(2)
    expect(screen.getByRole('tab', { name: '未回答：果物' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: /りんご/ }))
    expect(screen.getByRole('tab', { name: '答え済み：果物' })).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('prompt-tab-summary'))
    expect(screen.getByTestId('prompt-submit')).toBeDisabled()
    expect(screen.getByTestId('prompt-unanswered')).toHaveTextContent('あと1つ選ぶと送れます')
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

  it('質問を切り替えたら本文のスクロールは先頭へ戻る。選ぶだけでは戻らない', async () => {
    await show(multiQuestions)
    const body = screen.getByTestId('prompt-dock').querySelector<HTMLElement>('.decision-body') as HTMLElement
    body.scrollTop = 240
    fireEvent.click(screen.getByRole('radio', { name: /みかん/ }))
    expect(body.scrollTop).toBe(240)
    fireEvent.click(screen.getByTestId('prompt-next'))
    expect(screen.getByRole('checkbox', { name: /赤/ })).toBeInTheDocument()
    expect(body.scrollTop).toBe(0)
    body.scrollTop = 90
    fireEvent.click(screen.getByTestId('prompt-tab-summary'))
    expect(body.scrollTop).toBe(0)
  })

  it('まとめの画面から質問へ戻っても、焦点は台に残る', async () => {
    await show(multiQuestions)
    fireEvent.click(screen.getByTestId('prompt-tab-summary'))
    const row = within(screen.getByTestId('prompt-summary')).getAllByRole('button')[0] as HTMLElement
    row.focus()
    fireEvent.click(row)
    expect(document.activeElement).toBe(screen.getByTestId('prompt-dock'))
  })

  it('入力中に届いた質問は入力欄の焦点を奪わない', async () => {
    render(<input aria-label="指示" />)
    const composer = screen.getByLabelText('指示')
    composer.focus()
    await show(singleQuestion)
    expect(composer).toHaveFocus()
  })
})

describe('権限確認のカード', () => {
  it('見出しは種類と短い題、本文は実行する命令を等幅の複数行で出す', async () => {
    await show(bashPermission)
    expect(screen.getByTestId('decision-kind')).toHaveTextContent('コマンドの実行')
    expect(screen.getByTestId('prompt-title')).toHaveTextContent('テストを流す')
    expect(screen.getByTestId('prompt-command').textContent).toBe('npm test\nnpm run build')
  })

  it('説明の無い命令は、最初の命令の名前を題にする', async () => {
    await show({ ...bashPermission, tool_input: { command: 'cd web && npm test' } })
    expect(screen.getByTestId('prompt-title')).toHaveTextContent('cd を実行する')
  })

  it('「許可」で suggestion なしの許可を送る', async () => {
    await show(bashPermission)
    fireEvent.click(screen.getByTestId('prompt-allow'))
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, { kind: 'allow', suggestion: null })
  })

  it('候補は範囲を言い切った行の下に対象を並べ、番号つきで送る', async () => {
    await show(bashPermission)
    const suggestion = screen.getByTestId('prompt-allow-suggestion')
    expect(suggestion).toHaveTextContent('このセッションの間は聞かない')
    expect(suggestion).toHaveTextContent('npm testで始まる命令')
    expect(suggestion.textContent).not.toMatch(/[（）]/)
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

  it('理由の欄の Esc は拒否にせず、決める段へ戻る', async () => {
    await show(bashPermission)
    fireEvent.click(screen.getByTestId('prompt-deny-reason-toggle'))
    const reason = await screen.findByTestId('prompt-deny-reason')
    fireEvent.keyDown(reason, { key: 'Escape' })
    expect(screen.queryByTestId('prompt-deny-reason')).not.toBeInTheDocument()
    expect(screen.getByTestId('prompt-allow')).toBeInTheDocument()
    expect(answerPrompt).not.toHaveBeenCalled()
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
    expect(screen.getByTestId('prompt-sent')).toHaveTextContent('拒否を送っています')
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
        expect(edit.querySelector('.decision-diff-line span[style]')).not.toBeNull()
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

  it('MCP の道具は、提供元を小さい行に、操作の名前を題に出し、長い名前も全部出す', async () => {
    const operation = 'manage_calendar_event_with_a_very_long_operation_name__and_more'
    await show({
      ...bashPermission,
      tool_name: `mcp__plugin_google_workspace__${operation}`,
      tool_input: { calendar: 'primary' },
      suggestions: [],
    })
    expect(screen.getByTestId('decision-kind')).toHaveTextContent('外部の道具')
    expect(screen.getByTestId('decision-kind-detail').textContent).toBe('plugin_google_workspace')
    expect(screen.getByTestId('prompt-title').textContent).toBe(operation)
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
    expect(screen.getByTestId('decision-kind-detail')).toHaveTextContent('srv')
    const args = screen.getByTestId('prompt-args')
    expect(within(args).getByText('a')).toBeInTheDocument()
    expect(args.textContent).toContain('1')
    expect(args.textContent).toContain('nested')
    expect(args.textContent).toContain('"b"')
  })

  it('スキルは、道具の英語の名前でなく、日本語の種類とスキルの名前を題に出す', async () => {
    await show({ ...bashPermission, tool_name: 'Skill', tool_input: { skill: 'note_write' }, suggestions: [] })
    expect(screen.getByTestId('decision-kind')).toHaveTextContent('スキルの実行')
    expect(screen.getByRole('heading', { name: 'note_write' })).toBeInTheDocument()
    expect(screen.queryByTestId('prompt-args')).toBeNull()
  })

  it('サブエージェントの起動は、頼みごとの題と種類と、頼む内容を日本語の名前で出す', async () => {
    await show({
      ...bashPermission,
      tool_name: 'Agent',
      tool_input: { description: 'メモの写し', subagent_type: 'Explore', prompt: 'メモを写す' },
      suggestions: [],
    })
    expect(screen.getByTestId('decision-kind')).toHaveTextContent('サブエージェントの起動')
    expect(screen.getByTestId('decision-kind-detail')).toHaveTextContent('Explore')
    expect(screen.getByRole('heading', { name: 'メモの写し' })).toBeInTheDocument()
    expect(screen.getByTestId('prompt-args').textContent).toBe('頼む内容メモを写す')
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
    expect(screen.getByTestId('prompt-title').textContent).toBe('a.txt')
    expect(screen.getByTestId('diff-open-file').textContent).toBe('/work/a.txt')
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

  it('最初の印は「進める」で、Enter は自動の承認。Esc は直す欄を開く', async () => {
    await show(plan)
    expect(screen.getByTestId('prompt-title')).toHaveTextContent('この計画で進めますか？')
    expect(screen.getByTestId('prompt-plan-auto')).toHaveAttribute('data-on', 'true')
    press('Escape')
    expect(await screen.findByTestId('prompt-plan-revise-message')).toBeInTheDocument()
    expect(answerPrompt).not.toHaveBeenCalled()
    press('Escape')
    press('Enter')
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, { kind: 'plan_approve', mode: 'auto' })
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

describe('送り箱と1行', () => {
  const sent = () => screen.getByTestId('prompt-sent')

  it('サーバが黙ったままでも、押した瞬間に1行へたたみ、二重には送らない', async () => {
    await show(bashPermission)
    fireEvent.click(screen.getByTestId('prompt-allow'))
    expect(screen.queryByTestId('prompt-dock')).not.toBeInTheDocument()
    expect(sent()).toHaveTextContent('許可を送っています')
    expect(sent()).toHaveTextContent('テストを流す')
    expect(sent()).toHaveAttribute('data-state', 'sent')
    expect(screen.queryByTestId('prompt-cancel')).not.toBeInTheDocument()
    expect(answerPrompt).toHaveBeenCalledTimes(1)
  })

  it('20秒たっても元のカードへは戻らない', async () => {
    await show(bashPermission)
    vi.useRealTimers()
    vi.useFakeTimers()
    fireEvent.click(screen.getByTestId('prompt-allow'))
    act(() => vi.advanceTimersByTime(60_000))
    expect(screen.queryByTestId('prompt-dock')).not.toBeInTheDocument()
    expect(screen.getByTestId('prompt-sent')).toHaveTextContent('返事が遅れています。もう一度送っています')
  })

  it('返事が来て確認が消えたら、✓ の1行を少し見せてから消す', async () => {
    await show(bashPermission)
    fakeTimers()
    fireEvent.click(screen.getByTestId('prompt-allow'))
    act(() => applyOutboxResult(sentOps[0], true, undefined))
    expect(sent()).toHaveTextContent('許可しました')
    expect(screen.queryByTestId('prompt-dock')).not.toBeInTheDocument()
    replace(null)
    pass(420)
    expect(screen.queryByTestId('prompt-sent')).not.toBeInTheDocument()
  })

  it('返事を待たずに確認が消えても、1行は残らない', async () => {
    await show(bashPermission)
    fireEvent.click(screen.getByTestId('prompt-allow'))
    act(() => {
      patchSessionPrompt(CARD, null)
      settlePrompt(CARD, null)
    })
    await waitFor(() => expect(screen.queryByTestId('prompt-sent')).not.toBeInTheDocument())
  })

  it('線が切れている間は手元に残り、つながったら同じ印で1回だけ送り直す', async () => {
    answerPrompt.mockReturnValue(false)
    useWsStore.setState({ status: 'closed' })
    await show(bashPermission)
    fireEvent.click(screen.getByTestId('prompt-allow'))
    expect(sent()).toHaveAttribute('data-state', 'queued')
    expect(sent()).toHaveTextContent('回線が不安定です')
    answerPrompt.mockReturnValue(true)
    answerPrompt.mockClear()
    act(() => {
      useWsStore.setState({ status: 'open' })
      flushOutbox()
    })
    expect(answerPrompt).toHaveBeenCalledTimes(1)
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, { kind: 'allow', suggestion: null })
    expect(sentOps[1]).toBe(sentOps[0])
    expect(sent()).toHaveAttribute('data-state', 'sent')
  })

  it('まだ送れていない答えは取り消せて、カードが戻る', async () => {
    answerPrompt.mockReturnValue(false)
    await show(bashPermission)
    fireEvent.click(screen.getByTestId('prompt-allow'))
    fireEvent.click(screen.getByTestId('prompt-cancel'))
    expect(await screen.findByTestId('prompt-dock')).toBeInTheDocument()
    answerPrompt.mockClear()
    act(() => flushOutbox())
    expect(answerPrompt).not.toHaveBeenCalled()
  })

  it('断られて確認が残っていれば、理由を添えてカードを戻し、選んだ答えも残る', async () => {
    await show(singleQuestion)
    fireEvent.click(screen.getByRole('radio', { name: /みかん/ }))
    fireEvent.click(screen.getByTestId('prompt-submit'))
    act(() => applyOutboxResult(sentOps[0], false, 'その質問はもう終わっています'))
    expect(await screen.findByTestId('prompt-refused')).toHaveTextContent('その質問はもう終わっています')
    expect(screen.getByRole('radio', { name: /みかん/ })).toBeChecked()
    later(1_000)
    fireEvent.click(screen.getByTestId('prompt-submit'))
    expect(answerPrompt).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId('prompt-refused')).not.toBeInTheDocument()
  })

  it('別の画面の印の結果では、1行は変わらない', async () => {
    await show(bashPermission)
    fireEvent.click(screen.getByTestId('prompt-allow'))
    act(() => applyOutboxResult('別の画面の印', false, '断り'))
    expect(sent()).toBeInTheDocument()
  })

  it('画面を離れて戻っても、送っている1行のまま', async () => {
    act(() => applySessionSnapshot([baseMeta(bashPermission)]))
    const view = render(<PromptDock cardId={CARD} />)
    await screen.findByTestId('prompt-dock')
    later(1_000)
    fireEvent.click(screen.getByTestId('prompt-allow'))
    view.unmount()
    render(<PromptDock cardId={CARD} />)
    expect(await screen.findByTestId('prompt-sent')).toBeInTheDocument()
    expect(screen.queryByTestId('prompt-dock')).not.toBeInTheDocument()
  })

  it('4秒返事も便も無ければ線を張り直し、続くと 8→16 秒へ延ばす。便が1つ届けば4秒に戻る', async () => {
    await show(bashPermission)
    vi.useRealTimers()
    vi.useFakeTimers()
    fireEvent.click(screen.getByTestId('prompt-allow'))
    const waits = [4_000, 8_000, 16_000, 16_000]
    for (const [index, wait] of waits.entries()) {
      act(() => vi.advanceTimersByTime(wait - 1))
      expect(reconnectStalled).toHaveBeenCalledTimes(index)
      act(() => vi.advanceTimersByTime(1))
      expect(reconnectStalled).toHaveBeenCalledTimes(index + 1)
      act(() => flushOutbox())
    }
    act(() => vi.advanceTimersByTime(1_000))
    act(() => outboxHeard())
    act(() => vi.advanceTimersByTime(28_999))
    expect(reconnectStalled).toHaveBeenCalledTimes(4)
    act(() => vi.advanceTimersByTime(1))
    expect(reconnectStalled).toHaveBeenCalledTimes(4)
    act(() => vi.advanceTimersByTime(3_999))
    expect(reconnectStalled).toHaveBeenCalledTimes(4)
    act(() => vi.advanceTimersByTime(1))
    expect(reconnectStalled).toHaveBeenCalledTimes(5)
  })
})

describe('キー', () => {
  const rows = () => screen.getByTestId('prompt-dock')

  it('矢印を押した瞬間に印が動き、Enter はその印の所を決める', async () => {
    await show(bashPermission)
    expect(screen.getByTestId('prompt-allow')).toHaveAttribute('data-on', 'true')
    press('ArrowRight')
    expect(screen.getByTestId('prompt-deny')).toHaveAttribute('data-on', 'true')
    expect(screen.getByTestId('prompt-allow')).toHaveAttribute('data-on', 'false')
    press('ArrowLeft')
    press('ArrowDown')
    expect(screen.getByTestId('prompt-allow-suggestion')).toHaveAttribute('data-on', 'true')
    expect(answerPrompt).not.toHaveBeenCalled()
    press('Enter')
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, { kind: 'allow', suggestion: 0 })
  })

  it('↓ は 許可 → 許可の下 → 拒否 → 拒否の下。↑ は逆で、端は止まる', async () => {
    await show(bashPermission)
    const walked = ['prompt-allow-suggestion', 'prompt-deny', 'prompt-deny-reason-toggle', 'prompt-deny-reason-toggle']
    for (const testId of walked) {
      press('ArrowDown')
      expect(screen.getByTestId(testId)).toHaveAttribute('data-on', 'true')
    }
    for (const testId of ['prompt-deny', 'prompt-allow-suggestion', 'prompt-allow', 'prompt-allow']) {
      press('ArrowUp')
      expect(screen.getByTestId(testId)).toHaveAttribute('data-on', 'true')
    }
  })

  it('許可の下に何も無くても、↓ で拒否へ移る', async () => {
    await show({ ...bashPermission, suggestions: [] })
    press('ArrowDown')
    expect(screen.getByTestId('prompt-deny')).toHaveAttribute('data-on', 'true')
  })

  it('Esc は拒否', async () => {
    await show(bashPermission)
    press('Escape')
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, { kind: 'deny', message: null, interrupt: false })
  })

  it('出てから 800ms は、Enter も Esc も数字も受けない。矢印は効く', async () => {
    act(() => applySessionSnapshot([baseMeta(bashPermission)]))
    render(<PromptDock cardId={CARD} />)
    await screen.findByTestId('prompt-dock')
    later(799)
    press('Enter')
    press('Escape')
    expect(answerPrompt).not.toHaveBeenCalled()
    press('ArrowRight')
    expect(screen.getByTestId('prompt-deny')).toHaveAttribute('data-on', 'true')
    later(1)
    press('Enter')
    expect(answerPrompt).toHaveBeenCalledTimes(1)
  })

  it('窓に戻ってきたら 800ms を数え直す', async () => {
    await show(bashPermission)
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    press('Enter')
    expect(answerPrompt).not.toHaveBeenCalled()
    later(800)
    press('Enter')
    expect(answerPrompt).toHaveBeenCalledTimes(1)
  })

  it('裏の PJT タブから戻ってきたら 800ms を数え直す。裏に残った画面と小窓は、キーを止めない', async () => {
    act(() => applySessionSnapshot([baseMeta(bashPermission)]))
    const page = (mode: 'visible' | 'hidden') => (
      <>
        <div data-pjt-tab="other" style={{ display: 'none' }}>
          <section data-testid="session-view" />
          <div role="dialog" />
        </div>
        <Activity mode={mode}>
          <section data-testid="session-view">
            <PromptDock cardId={CARD} />
          </section>
        </Activity>
      </>
    )
    const view = render(page('visible'))
    await screen.findByTestId('prompt-dock')
    later(5_000)
    view.rerender(page('hidden'))
    later(5_000)
    view.rerender(page('visible'))
    press('Enter')
    expect(answerPrompt).not.toHaveBeenCalled()
    later(800)
    press('Enter')
    expect(answerPrompt).toHaveBeenCalledTimes(1)
  })

  it('押しっぱなし・変換中・修飾キー付きでは決まらない。小窓が開いていても受けない', async () => {
    await show(bashPermission)
    for (const extra of [{ repeat: true }, { isComposing: true }, { keyCode: 229 }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) {
      press('Enter', extra)
    }
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.append(dialog)
    press('Enter')
    dialog.remove()
    expect(answerPrompt).not.toHaveBeenCalled()
  })

  async function withComposer(prompt: PendingPrompt) {
    act(() => applySessionSnapshot([baseMeta(prompt)]))
    render(
      <section data-testid="session-view">
        <PromptDock cardId={CARD} />
        <textarea data-testid="composer-input" aria-label="指示" />
      </section>,
    )
    await screen.findByTestId('prompt-dock')
    later(1_000)
    const composer = screen.getByLabelText('指示')
    composer.focus()
    return composer
  }

  it('入力欄に焦点があって空なら Enter で決まり、入力欄の働きより先に取る', async () => {
    const composer = await withComposer(bashPermission)
    const passed = vi.fn()
    composer.addEventListener('keydown', passed)
    fireEvent.keyDown(composer, { key: 'Enter' })
    expect(answerPrompt).toHaveBeenCalledTimes(1)
    expect(passed).not.toHaveBeenCalled()
  })

  it('入力欄に字が1つでもあれば決まらない', async () => {
    const composer = await withComposer(bashPermission)
    fireEvent.change(composer, { target: { value: 'あ' } })
    fireEvent.keyDown(composer, { key: 'Enter' })
    fireEvent.keyDown(composer, { key: 'Escape' })
    expect(answerPrompt).not.toHaveBeenCalled()
  })

  it('裏の作業役の確認では、入力欄の Esc を取らない', async () => {
    const composer = await withComposer({ ...bashPermission, subagent: true, agent_type: 'worker' })
    const passed = vi.fn()
    composer.addEventListener('keydown', passed)
    fireEvent.keyDown(composer, { key: 'Escape' })
    expect(passed).toHaveBeenCalledTimes(1)
    expect(answerPrompt).not.toHaveBeenCalled()
    screen.getByTestId('prompt-dock').focus()
    press('Escape')
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, { kind: 'deny', message: null, interrupt: false })
  })

  it('入力欄の数字と Space は台が取らない', async () => {
    const composer = await withComposer(singleQuestion)
    const passed = vi.fn()
    composer.addEventListener('keydown', passed)
    fireEvent.keyDown(composer, { key: '2' })
    fireEvent.keyDown(composer, { key: ' ' })
    expect(passed).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('radio', { name: /りんご/ })).toBeChecked()
  })

  it('横並びでは、焦点のある区画だけに効く', async () => {
    const second = '11111111-2222-3333-4444-555555555556'
    act(() => applySessionSnapshot([
      baseMeta(bashPermission),
      { ...baseMeta({ ...bashPermission, request_id: 'request-2' }), card_id: second },
    ]))
    render(
      <>
        <section data-testid="session-view"><PromptDock cardId={CARD} /></section>
        <section data-testid="session-view"><PromptDock cardId={second} /></section>
      </>,
    )
    await waitFor(() => expect(screen.getAllByTestId('prompt-dock')).toHaveLength(2))
    later(1_000)
    press('Enter')
    expect(answerPrompt).not.toHaveBeenCalled()
    screen.getAllByTestId('prompt-dock')[1].focus()
    press('Enter')
    expect(answerPrompt).toHaveBeenCalledTimes(1)
    expect(answerPrompt).toHaveBeenCalledWith(second, 'request-2', { kind: 'allow', suggestion: null })
  })

  it('焦点がカードの外のボタンに残っていても、矢印はカードに届く。Enter・Space・Esc は取らない', async () => {
    act(() => applySessionSnapshot([baseMeta(bashPermission)]))
    render(
      <section data-testid="session-view">
        <button type="button">切り替え</button>
        <button type="button" aria-haspopup="menu" aria-expanded="true">開いた選択</button>
        <div data-arrows=""><button type="button">一覧の行</button></div>
        <div className="viewer"><button type="button">変更したファイルの行</button></div>
        <PromptDock cardId={CARD} />
      </section>,
    )
    const card = await screen.findByTestId('prompt-dock')
    later(1_000)
    for (const own of ['開いた選択', '一覧の行', '変更したファイルの行']) {
      screen.getByText(own).focus()
      fireEvent.keyDown(screen.getByText(own), { key: 'ArrowRight' })
      expect(screen.getByTestId('prompt-allow')).toHaveAttribute('data-on', 'true')
    }
    const outside = screen.getByText('切り替え')
    outside.focus()
    for (const key of ['Enter', ' ', 'Escape']) {
      expect(fireEvent.keyDown(outside, { key })).toBe(true)
    }
    expect(answerPrompt).not.toHaveBeenCalled()
    fireEvent.keyDown(outside, { key: 'ArrowRight' })
    expect(screen.getByTestId('prompt-deny')).toHaveAttribute('data-on', 'true')
    expect(card).toHaveFocus()
    fireEvent.keyDown(card, { key: 'Escape' })
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, { kind: 'deny', message: null, interrupt: false })
  })

  const following: PendingPrompt = { ...bashPermission, request_id: 'request-2' }

  it.each([100, 300, 450])(
    '入れ替わりから %i ミリ秒おきに押し続けても、800ms を過ぎた最初の押下が通る',
    async (gap) => {
      await show(bashPermission)
      tap(screen.getByTestId('prompt-allow'))
      replace(following)
      let since = 0
      while (answerPrompt.mock.calls.length < 2 && since < 5_000) {
        later(gap)
        since += gap
        tap(screen.getByTestId('prompt-allow'))
      }
      expect(answerPrompt).toHaveBeenCalledTimes(2)
      expect(since).toBe(Math.ceil(800 / gap) * gap)
    },
  )

  it('入れ替わりから、キーを 450ms おきに押し続けても、800ms を過ぎた最初の Enter が通る', async () => {
    await show(bashPermission)
    stroke('Enter')
    replace(following)
    later(450)
    stroke('Enter')
    expect(answerPrompt).toHaveBeenCalledTimes(1)
    later(450)
    stroke('Enter')
    expect(answerPrompt).toHaveBeenCalledTimes(2)
  })

  it('入れ替わりの前から押していた Enter は、離すまで決まらない。離せばすぐ通る', async () => {
    await show(bashPermission)
    tap(screen.getByTestId('prompt-allow'))
    fireEvent.keyDown(document.body, { key: 'Enter', code: 'Enter' })
    replace(following)
    later(900)
    press('Enter', { code: 'Enter', repeat: true })
    tap(screen.getByTestId('prompt-allow'))
    expect(answerPrompt).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('decision-held')).toHaveTextContent(SWAPPED_TEXT)
    fireEvent.keyUp(document.body, { key: 'Enter', code: 'Enter' })
    tap(screen.getByTestId('prompt-allow'))
    expect(answerPrompt).toHaveBeenCalledTimes(2)
  })

  it('入れ替わりの前から押していた指は、離したその押下の click も通さない', async () => {
    await show(bashPermission)
    tap(screen.getByTestId('prompt-allow'))
    fireEvent.pointerDown(document.body, { pointerId: 7, pointerType: 'touch' })
    replace(following)
    later(900)
    fireEvent.pointerUp(document.body, { pointerId: 7, pointerType: 'touch' })
    fireEvent.click(screen.getByTestId('prompt-allow'), { detail: 1 })
    expect(answerPrompt).toHaveBeenCalledTimes(1)
    tap(screen.getByTestId('prompt-allow'))
    expect(answerPrompt).toHaveBeenCalledTimes(2)
  })

  it('keyup が届かないキーがあっても、入れ替わりから 2秒で受ける', async () => {
    await show(bashPermission)
    tap(screen.getByTestId('prompt-allow'))
    fireEvent.keyDown(document.body, { key: 'F13', code: 'F13' })
    replace(following)
    later(1_999)
    tap(screen.getByTestId('prompt-allow'))
    expect(answerPrompt).toHaveBeenCalledTimes(1)
    later(1)
    tap(screen.getByTestId('prompt-allow'))
    expect(answerPrompt).toHaveBeenCalledTimes(2)
  })

  it('3秒より前に押されたまま keyup が届かないキーは、押されていないとみなす', async () => {
    await show(bashPermission)
    fireEvent.keyDown(document.body, { key: 'F13', code: 'F13' })
    later(3_001)
    tap(screen.getByTestId('prompt-allow'))
    replace(following)
    later(800)
    tap(screen.getByTestId('prompt-allow'))
    expect(answerPrompt).toHaveBeenCalledTimes(2)
  })

  it('初めて出たカードは、350ms の間はクリックを受けず、そのことを出す', async () => {
    await appear(bashPermission)
    tap(screen.getByTestId('prompt-allow'))
    expect(screen.getByTestId('decision-held')).toHaveTextContent(FRESH_TEXT)
    later(349)
    tap(screen.getByTestId('prompt-allow'))
    expect(answerPrompt).not.toHaveBeenCalled()
    later(1)
    tap(screen.getByTestId('prompt-allow'))
    expect(answerPrompt).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['クリック', () => tap(screen.getByTestId('prompt-allow'))],
    ['Enter', () => stroke('Enter')],
    ['Esc', () => stroke('Escape')],
    ['数字', () => stroke('1', 'Digit1')],
  ])('入れ替わった直後の%sは、止めたことを出す', async (_name, act_) => {
    await show(bashPermission)
    tap(screen.getByTestId('prompt-allow'))
    replace(following)
    later(100)
    act_()
    expect(answerPrompt).toHaveBeenCalledTimes(1)
    const held = screen.getByTestId('decision-held')
    expect(held).toHaveTextContent(SWAPPED_TEXT)
    expect(held).toHaveAttribute('role', 'status')
  })

  it.each([
    ['Enter', () => stroke('Enter')],
    ['Esc', () => stroke('Escape')],
  ])('出てすぐの%sは、止めたことを出す', async (_name, act_) => {
    await appear(bashPermission)
    later(500)
    act_()
    expect(answerPrompt).not.toHaveBeenCalled()
    expect(screen.getByTestId('decision-held')).toHaveTextContent(FRESH_TEXT)
  })

  it('断りの1行は 2.5秒で消える。続けて止めたら、そこから数え直す', async () => {
    await show(bashPermission)
    fakeTimers()
    tap(screen.getByTestId('prompt-allow'))
    replace(following)
    stroke('Enter')
    pass(500)
    stroke('Enter')
    pass(2_499)
    expect(screen.getByTestId('decision-held')).toBeInTheDocument()
    pass(1)
    expect(screen.queryByTestId('decision-held')).not.toBeInTheDocument()
  })

  it('決まったら、断りの1行はすぐ消える。別の確認にも持ち越さない', async () => {
    await show(bashPermission)
    tap(screen.getByTestId('prompt-allow'))
    replace(following)
    stroke('Enter')
    replace({ ...bashPermission, request_id: 'request-3' })
    expect(screen.queryByTestId('decision-held')).not.toBeInTheDocument()
    stroke('Enter')
    expect(screen.getByTestId('decision-held')).toBeInTheDocument()
    later(800)
    stroke('Enter')
    expect(screen.queryByTestId('decision-held')).not.toBeInTheDocument()
    expect(answerPrompt).toHaveBeenCalledTimes(2)
  })

  it('入れ替わりの 800ms の間だけ、まだ押せない見た目にする。初めてのカードは変えない', async () => {
    await show(bashPermission)
    expect(rows()).not.toHaveAttribute('data-arming')
    fakeTimers()
    tap(screen.getByTestId('prompt-allow'))
    replace(following)
    expect(rows()).toHaveAttribute('data-arming', 'true')
    pass(799)
    expect(rows()).toHaveAttribute('data-arming', 'true')
    pass(1)
    expect(rows()).not.toHaveAttribute('data-arming')
  })

  it('裏の PJT タブへ回っている間に歯止めが解けても、戻った時に見た目が固まらない', async () => {
    act(() => applySessionSnapshot([baseMeta(bashPermission)]))
    const page = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <section data-testid="session-view">
          <PromptDock cardId={CARD} />
        </section>
      </Activity>
    )
    const view = render(page('visible'))
    await screen.findByTestId('prompt-dock')
    later(1_000)
    fakeTimers()
    tap(screen.getByTestId('prompt-allow'))
    replace(following)
    stroke('Enter')
    expect(rows()).toHaveAttribute('data-arming', 'true')
    view.rerender(page('hidden'))
    pass(5_000)
    view.rerender(page('visible'))
    pass(1)
    expect(rows()).not.toHaveAttribute('data-arming')
    expect(screen.queryByTestId('decision-held')).not.toBeInTheDocument()
  })

  it('入力欄が空の時の早すぎる Enter は、改行を入れない。押しっぱなしの分も', async () => {
    const composer = await withComposer(bashPermission)
    tap(screen.getByTestId('prompt-allow'))
    replace(following)
    composer.focus()
    expect(fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })).toBe(false)
    expect(fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter', repeat: true })).toBe(false)
    expect(screen.getByTestId('decision-held')).toBeInTheDocument()
    expect(answerPrompt).toHaveBeenCalledTimes(1)
  })
})

describe('指の端末のキー', () => {
  const allow = () => screen.getByTestId('prompt-allow')
  const deny = () => screen.getByTestId('prompt-deny')

  beforeEach(() => {
    touch.value = true
  })

  it('矢印を押すまで、Enter・Esc は取らず、既定の動きのまま流す', async () => {
    await show(bashPermission)
    expect(allow()).toHaveAttribute('data-on', 'false')
    expect(stroke('Enter')).toBe(true)
    expect(stroke('Escape')).toBe(true)
    expect(answerPrompt).not.toHaveBeenCalled()
    expect(screen.queryByTestId('decision-held')).not.toBeInTheDocument()
  })

  it('1回目の矢印は印を出すだけで動かさず、次からは PC と同じ', async () => {
    await show(bashPermission)
    stroke('ArrowRight')
    expect(allow()).toHaveAttribute('data-on', 'true')
    expect(deny()).toHaveAttribute('data-on', 'false')
    stroke('ArrowRight')
    expect(deny()).toHaveAttribute('data-on', 'true')
    stroke('Enter')
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, { kind: 'deny', message: null, interrupt: false })
  })

  it('画面に触ると、また印を消してキーを取らない。ペンやマウスでは戻さない', async () => {
    await show(bashPermission)
    stroke('ArrowDown')
    fireEvent.pointerDown(document.body, { pointerId: 2, pointerType: 'mouse' })
    fireEvent.pointerUp(document.body, { pointerId: 2, pointerType: 'mouse' })
    expect(allow()).toHaveAttribute('data-on', 'true')
    fireEvent.pointerDown(document.body, { pointerId: 3, pointerType: 'touch' })
    fireEvent.pointerUp(document.body, { pointerId: 3, pointerType: 'touch' })
    expect(allow()).toHaveAttribute('data-on', 'false')
    stroke('Enter')
    expect(answerPrompt).not.toHaveBeenCalled()
  })

  it('入力欄の改行は、矢印を押すまで通る', async () => {
    act(() => applySessionSnapshot([baseMeta(bashPermission)]))
    render(
      <section data-testid="session-view">
        <PromptDock cardId={CARD} />
        <textarea data-testid="composer-input" aria-label="指示" />
      </section>,
    )
    await screen.findByTestId('prompt-dock')
    later(1_000)
    const composer = screen.getByLabelText('指示')
    composer.focus()
    expect(fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' })).toBe(true)
    expect(answerPrompt).not.toHaveBeenCalled()
  })
})

describe('送った後の1行', () => {
  const sent = () => screen.getByTestId('prompt-sent')

  async function sentAllow() {
    await show(bashPermission)
    fakeTimers()
    tap(screen.getByTestId('prompt-allow'))
  }

  const accept = () =>
    atOnce(() => {
      applyOutboxResult(sentOps[0], true, '')
      patchSessionPrompt(CARD, null)
      settlePrompt(CARD, null)
    })

  it('返事が速くても、出始めから 420ms は ✓ の1行を保つ', async () => {
    await sentAllow()
    pass(15)
    accept()
    expect(sent()).toHaveTextContent('許可しました')
    expect(sent()).toHaveTextContent('テストを流す')
    expect(sent()).toHaveAttribute('data-state', 'done')
    expect(sent().querySelector('.decision-spin')).toBeNull()
    expect(sent().querySelector('.decision-done')).not.toBeNull()
    pass(404)
    expect(sent()).toBeInTheDocument()
    pass(1)
    expect(screen.queryByTestId('prompt-sent')).not.toBeInTheDocument()
  })

  it('返事が遅くても、✓ は 240ms は見せる', async () => {
    await sentAllow()
    pass(600)
    accept()
    pass(239)
    expect(sent()).toHaveTextContent('許可しました')
    pass(1)
    expect(screen.queryByTestId('prompt-sent')).not.toBeInTheDocument()
  })

  it('次の確認が届いたら、待たずにすぐ次のカードを出す', async () => {
    await sentAllow()
    act(() => applyOutboxResult(sentOps[0], true, ''))
    replace({ ...bashPermission, request_id: 'request-2' })
    expect(screen.getByTestId('prompt-dock')).toHaveAttribute('data-request', 'request-2')
    expect(screen.queryByTestId('prompt-sent')).not.toBeInTheDocument()
    replace(null)
    expect(screen.queryByTestId('prompt-sent')).not.toBeInTheDocument()
  })

  it('返事が無いまま確認が消えた時は、通ったとは言わない', async () => {
    await sentAllow()
    atOnce(() => {
      patchSessionPrompt(CARD, null)
      settlePrompt(CARD, null)
    })
    pass(50)
    expect(screen.queryByText('許可しました')).not.toBeInTheDocument()
    expect(screen.queryByTestId('prompt-sent')).not.toBeInTheDocument()
  })

  it.each([
    ['拒否', bashPermission, 'prompt-deny', '拒否しました'],
    ['質問', singleQuestion, 'prompt-submit', '答えを送りました'],
    ['計画の承認', plan, 'prompt-plan-auto', '承認しました'],
  ])('%sが通ったら、そのことを言い切る', async (_name, prompt, testId, text) => {
    await show(prompt)
    tap(screen.getByTestId(testId))
    accept()
    expect(sent()).toHaveTextContent(text)
  })

  it('計画の修正の依頼が通ったら「修正を頼みました」', async () => {
    await show(plan)
    tap(screen.getByTestId('prompt-plan-revise-toggle'))
    fireEvent.change(screen.getByTestId('prompt-plan-revise-message'), { target: { value: '直して' } })
    tap(screen.getByTestId('prompt-plan-revise-send'))
    accept()
    expect(sent()).toHaveTextContent('修正を頼みました')
  })

  it('線はつながっていて返事が遅い時は、送り直した後だけ「もう一度送っています」、切れていれば回線の文', async () => {
    await sentAllow()
    const slow = () =>
      act(() =>
        usePromptOutbox.setState((state) => ({
          entries: { ...state.entries, [REQUEST]: { ...state.entries[REQUEST], slow: true } },
        })),
      )
    slow()
    expect(sent()).toHaveTextContent('返事が遅れています')
    expect(sent()).not.toHaveTextContent('もう一度送っています')
    act(() =>
      usePromptOutbox.setState((state) => ({
        entries: { ...state.entries, [REQUEST]: { ...state.entries[REQUEST], resent: true } },
      })),
    )
    expect(sent()).toHaveTextContent('返事が遅れています。もう一度送っています')
    act(() => {
      useWsStore.setState({ status: 'closed' })
    })
    expect(sent()).toHaveTextContent('回線が不安定です。つながりしだい届けます')
  })

  it('20秒を過ぎたら「カードに戻す」が出て、押すとカードが戻る', async () => {
    await sentAllow()
    expect(screen.queryByTestId('prompt-return')).not.toBeInTheDocument()
    pass(20_000)
    const back = screen.getByTestId('prompt-return')
    expect(back).toHaveClass('decision-chip')
    expect(back).toHaveTextContent('カードに戻す')
    tap(back)
    expect(screen.getByTestId('prompt-dock')).toBeInTheDocument()
    expect(screen.queryByTestId('prompt-sent')).not.toBeInTheDocument()
  })
})

describe('注意の面と残り時間', () => {
  it('消す命令があれば注意を出し、最初の印は拒否', async () => {
    await show({ ...bashPermission, tool_input: { command: 'cd out\nrm -rf cache' } })
    expect(screen.getByTestId('decision-notice')).toHaveTextContent('ファイルを消す命令が入っています')
    expect(screen.getByTestId('decision-notice')).toHaveTextContent('rm -rf cache')
    expect(screen.getByTestId('prompt-dock')).toHaveAttribute('data-tone', 'warn')
    expect(screen.getByTestId('prompt-deny')).toHaveAttribute('data-on', 'true')
    press('Enter')
    expect(answerPrompt).toHaveBeenCalledWith(CARD, REQUEST, { kind: 'deny', message: null, interrupt: false })
  })

  it('端末の窓の理由があれば、そちらを優先して、残り時間を出す', async () => {
    await show({
      ...bashPermission,
      tool_input: { command: 'rm -rf cache' },
      notice: { reason: ['Contains simple_expansion'], auto_deny_at: clock + 90_000 },
    })
    const notice = screen.getByTestId('decision-notice')
    expect(notice).not.toHaveTextContent('ファイルを消す命令')
    expect(screen.getByTestId('decision-countdown')).toBeInTheDocument()
    expect(notice).toHaveTextContent('自動で拒否')
  })

  it('訳の無い英語の理由は見出しにせず、下の行に原文を出す', async () => {
    await show({ ...bashPermission, notice: { reason: ['Unrecognized shell construct'] } })
    const notice = screen.getByTestId('decision-notice')
    expect(notice.querySelector('b')).toHaveTextContent('Claude Code からの注意')
    expect(notice).toHaveTextContent('Unrecognized shell construct')
  })

  it('注意が無ければ面を出さず、最初の印は許可', async () => {
    await show(bashPermission)
    expect(screen.queryByTestId('decision-notice')).not.toBeInTheDocument()
    expect(screen.getByTestId('prompt-allow')).toHaveAttribute('data-on', 'true')
  })

  it('ほかに待っている確認があれば件数を、裏の作業役なら種類を出す', async () => {
    await show({ ...bashPermission, waiting: 2, subagent: true, agent_type: 'reviewer' })
    expect(screen.getByTestId('prompt-waiting')).toHaveTextContent('ほか2件')
    expect(screen.getByTestId('decision-kind-detail')).toHaveTextContent('サブエージェント・reviewer')
  })
})

describe('焦点と印', () => {
  let visible = true
  const rows = () => screen.getAllByTestId('prompt-choice')

  beforeEach(() => {
    visible = true
    const original = Element.prototype.matches
    vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) {
      return selector === ':focus-visible' ? visible : original.call(this, selector)
    })
  })

  afterEach(() => vi.restoreAllMocks())

  it('キーで焦点を置いた答えに印が移り、Enter はその答えを送る。押して来た焦点では動かさない', async () => {
    await show(singleQuestion)
    visible = false
    act(() => rows()[1].focus())
    expect(rows()[0]).toHaveAttribute('data-on', 'true')
    act(() => screen.getByTestId('prompt-dock').focus())
    visible = true
    act(() => rows()[1].focus())
    expect(rows()[1]).toHaveAttribute('data-on', 'true')
    press('Enter')
    const sentAnswer = JSON.stringify(answerPrompt.mock.calls[0]?.[2])
    expect(sentAnswer).toContain('みかん')
    expect(sentAnswer).not.toContain('りんご')
  })

  it('複数選択では、Space が切り替えるのは焦点のある行', async () => {
    await show({
      ...singleQuestion,
      tool_input: { questions: [(multiQuestions.tool_input as { questions: unknown[] }).questions[1]] },
    })
    act(() => rows()[1].focus())
    press(' ')
    expect(rows()[1]).toHaveAttribute('aria-checked', 'true')
    expect(rows()[0]).toHaveAttribute('aria-checked', 'false')
  })

  it('1つ選ぶ質問の Tab は、選んでいる答えにだけ止まり、ほかの答えを通らずに「送る」へ行ける', async () => {
    await show(singleQuestion)
    const tabbable = () => [...rows(), screen.getByTestId('prompt-free-toggle')].map((row) => row.getAttribute('tabindex'))
    expect(tabbable()).toEqual([null, '-1', '-1'])
    press('2')
    expect(tabbable()).toEqual(['-1', null, '-1'])
  })

  it('行に焦点がある時の数字キーは、焦点をカードへ戻して、印と輪を食い違わせない', async () => {
    await show(singleQuestion)
    act(() => rows()[0].focus())
    press('2')
    expect(rows()[1]).toHaveAttribute('data-on', 'true')
    expect(document.activeElement).toBe(screen.getByTestId('prompt-dock'))
  })
})

describe('出た直後の、選ぶだけのキー', () => {
  it.each([
    ['数字', singleQuestion, '2', 'data-on'],
    [
      'Space',
      { ...singleQuestion, tool_input: { questions: [(multiQuestions.tool_input as { questions: unknown[] }).questions[1]] } },
      ' ',
      'aria-checked',
    ],
  ])('%s は止めずに選び、「送っていません」を出さない', async (_name, prompt, key, mark) => {
    await appear(prompt)
    stroke(key, key, screen.getByTestId('prompt-dock'))
    const rows = screen.getAllByTestId('prompt-choice')
    expect(rows[key === ' ' ? 0 : 1]).toHaveAttribute(mark, 'true')
    expect(screen.queryByTestId('decision-held')).not.toBeInTheDocument()
    expect(answerPrompt).not.toHaveBeenCalled()
  })
})

describe('取り消しと、遅れている時の文', () => {
  it('送れていない質問の答えを取り消すと、選んだ答えごとカードに戻る', async () => {
    answerPrompt.mockReturnValue(false)
    await show(singleQuestion)
    tap(screen.getAllByTestId('prompt-choice')[1])
    tap(screen.getByTestId('prompt-submit'))
    tap(screen.getByTestId('prompt-cancel'))
    await screen.findByTestId('prompt-dock')
    expect(screen.getAllByTestId('prompt-choice')[1]).toHaveAttribute('data-on', 'true')
    expect(screen.queryByTestId('prompt-refused')).not.toBeInTheDocument()
  })

  it('送れていない拒否を取り消すと、書いた理由ごとカードに戻る', async () => {
    answerPrompt.mockReturnValue(false)
    await show(bashPermission)
    tap(screen.getByTestId('prompt-deny-reason-toggle'))
    fireEvent.change(screen.getByTestId('prompt-deny-reason'), { target: { value: 'やめて' } })
    tap(screen.getByTestId('prompt-deny-reason-send'))
    tap(screen.getByTestId('prompt-cancel'))
    await screen.findByTestId('prompt-dock')
    expect(screen.getByTestId('prompt-deny-reason')).toHaveValue('やめて')
  })

  it('「もう一度送っています」は、実際に送り直した後だけ', async () => {
    await show(bashPermission)
    fakeTimers()
    tap(screen.getByTestId('prompt-allow'))
    pass(4_000)
    expect(screen.getByTestId('prompt-sent')).toHaveTextContent('返事が遅れています')
    expect(screen.getByTestId('prompt-sent')).not.toHaveTextContent('もう一度送っています')
    expect(answerPrompt).toHaveBeenCalledTimes(1)
    pass(4_000)
    expect(answerPrompt).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('prompt-sent')).toHaveTextContent('もう一度送っています')
  })
})
