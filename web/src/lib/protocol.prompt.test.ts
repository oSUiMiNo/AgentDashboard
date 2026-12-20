import { describe, expect, it } from 'vitest'
import {
  effectiveStatus,
  promptStatusLabel,
  statusLabel,
  statusLabelOf,
  type ClientMessage,
  type PendingPrompt,
  type ServerMessage,
  type SessionMeta,
  type SessionStatus,
} from './protocol'

const CARD_ID = '11111111-2222-3333-4444-555555555555'
const REQUEST_ID = '9f2c0000000000000000000000000001'

const QUESTION_PROMPT_JSON = `{"request_id":"${REQUEST_ID}","kind":"question","tool_name":"AskUserQuestion","tool_input":{"questions":[{"question":"好きな果物を1つ選んでください。","header":"好きな果物","multiSelect":false,"options":[{"label":"りんご","description":"赤い"},{"label":"みかん","description":"橙"}]}]},"suggestions":[],"requested_at":1766200000000}`

function promptOf(kind: PendingPrompt['kind']): PendingPrompt {
  return {
    request_id: REQUEST_ID,
    kind,
    tool_name: kind === 'question' ? 'AskUserQuestion' : kind === 'plan' ? 'ExitPlanMode' : 'Bash',
    tool_input: {},
    suggestions: [],
    requested_at: 1766200000000,
  }
}

function metaWith(status: SessionStatus, pending?: PendingPrompt | null): Pick<SessionMeta, 'status' | 'pending_prompt'> {
  return pending === undefined ? { status } : { status, pending_prompt: pending }
}

describe('答えを待つものの線の形', () => {
  it('prompt の便は PendingPrompt をそのまま運ぶ', () => {
    const message = JSON.parse(
      `{"t":"prompt","card_id":"${CARD_ID}","prompt":${QUESTION_PROMPT_JSON}}`,
    ) as ServerMessage
    expect(message.t).toBe('prompt')
    if (message.t !== 'prompt') {
      throw new Error('prompt ではない')
    }
    expect(message.prompt?.kind).toBe('question')
    expect(message.prompt?.request_id).toBe(REQUEST_ID)
    expect(message.prompt?.suggestions).toEqual([])
    expect(message.prompt?.requested_at).toBe(1766200000000)
  })

  it('消えた向きは prompt が null で届く', () => {
    const message = JSON.parse(`{"t":"prompt","card_id":"${CARD_ID}","prompt":null}`) as ServerMessage
    expect(message.t === 'prompt' && message.prompt).toBeNull()
  })

  it('権限確認は suggestions と permission_mode を運ぶ', () => {
    const json = `{"request_id":"${REQUEST_ID}","kind":"permission","tool_name":"Bash","tool_input":{"command":"npm test"},"suggestions":[{"type":"addRules","rules":[{"toolName":"Bash","ruleContent":"npm test:*"}],"behavior":"allow","destination":"session"}],"permission_mode":"default","requested_at":1766200000000}`
    const prompt = JSON.parse(json) as PendingPrompt
    expect(prompt.kind).toBe('permission')
    expect(prompt.suggestions).toHaveLength(1)
    expect(prompt.permission_mode).toBe('default')
  })

  it('SessionMeta は pending_prompt を運び、欄が無いことも許す', () => {
    const withPrompt = JSON.parse(
      `{"card_id":"${CARD_ID}","pending_prompt":${QUESTION_PROMPT_JSON}}`,
    ) as Partial<SessionMeta>
    expect(withPrompt.pending_prompt?.request_id).toBe(REQUEST_ID)
    const without = JSON.parse(`{"card_id":"${CARD_ID}"}`) as Partial<SessionMeta>
    expect(without.pending_prompt).toBeUndefined()
  })

  it('answer_prompt は5種の答えを kind 付きで運ぶ', () => {
    const answers: Array<[ClientMessage['t'], string]> = []
    const cases: Array<{ answer: Extract<ClientMessage, { t: 'answer_prompt' }>['answer']; json: string }> = [
      {
        answer: { kind: 'question', answers: [{ question: 'Q', values: ['a', 'b'] }] },
        json: '{"kind":"question","answers":[{"question":"Q","values":["a","b"]}]}',
      },
      { answer: { kind: 'allow', suggestion: null }, json: '{"kind":"allow","suggestion":null}' },
      { answer: { kind: 'allow', suggestion: 0 }, json: '{"kind":"allow","suggestion":0}' },
      {
        answer: { kind: 'deny', message: '理由', interrupt: false },
        json: '{"kind":"deny","message":"理由","interrupt":false}',
      },
      {
        answer: { kind: 'deny', message: null, interrupt: false },
        json: '{"kind":"deny","message":null,"interrupt":false}',
      },
      { answer: { kind: 'plan_approve', mode: 'auto' }, json: '{"kind":"plan_approve","mode":"auto"}' },
      { answer: { kind: 'plan_approve', mode: 'manual' }, json: '{"kind":"plan_approve","mode":"manual"}' },
      { answer: { kind: 'plan_revise', message: '直して' }, json: '{"kind":"plan_revise","message":"直して"}' },
    ]
    for (const { answer, json } of cases) {
      const message: ClientMessage = {
        t: 'answer_prompt',
        card_id: CARD_ID,
        request_id: REQUEST_ID,
        answer,
      }
      expect(JSON.stringify(message)).toBe(
        `{"t":"answer_prompt","card_id":"${CARD_ID}","request_id":"${REQUEST_ID}","answer":${json}}`,
      )
      answers.push([message.t, json])
    }
    expect(answers).toHaveLength(cases.length)
  })
})

describe('答えを待つあいだの状態の言葉と見た目', () => {
  it('種類ごとの言葉が決まっている', () => {
    expect(promptStatusLabel('question')).toBe('質問待ち')
    expect(promptStatusLabel('permission')).toBe('許可待ち')
    expect(promptStatusLabel('plan')).toBe('計画の確認待ち')
  })

  it('待つものがあれば、状態の言葉を種類の言葉に差し替える', () => {
    expect(statusLabelOf(metaWith({ kind: 'working' }, promptOf('question')))).toBe('質問待ち')
    expect(statusLabelOf(metaWith({ kind: 'waiting_permission' }, promptOf('permission')))).toBe('許可待ち')
    expect(statusLabelOf(metaWith({ kind: 'waiting_permission' }, promptOf('plan')))).toBe('計画の確認待ち')
  })

  it('待つものが無ければ、今までの言葉のまま', () => {
    expect(statusLabelOf(metaWith({ kind: 'waiting_permission' }))).toBe(statusLabel({ kind: 'waiting_permission' }))
    expect(statusLabelOf(metaWith({ kind: 'working' }, null))).toBe('作業中')
  })

  it('終わったカードは、待ちが残っていても「終わった」のまま', () => {
    expect(statusLabelOf(metaWith({ kind: 'ended', ok: true }, promptOf('question')))).toBe(
      statusLabel({ kind: 'ended', ok: true }),
    )
    expect(effectiveStatus(metaWith({ kind: 'ended', ok: true }, promptOf('question')))).toEqual({
      kind: 'ended',
      ok: true,
    })
  })

  it('待つものがあれば、色と動きは回答待ち（権限確認待ち）の系統になる', () => {
    expect(effectiveStatus(metaWith({ kind: 'working' }, promptOf('plan')))).toEqual({
      kind: 'waiting_permission',
    })
    expect(effectiveStatus(metaWith({ kind: 'working' }))).toEqual({ kind: 'working' })
  })
})
