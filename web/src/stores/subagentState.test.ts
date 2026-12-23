import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Node, SubagentProgress, TreeNode } from '@/lib/protocol'
import { useAuthStore } from '@/stores/auth'
import {
  appendNodes,
  beginTranscriptEpoch,
  clearAllTranscripts,
  getNode,
  getRows,
  getSubagents,
  loadSubagentRoster,
  mountSubagentView,
  resetTranscript,
  subagentNeedsDetail,
  subagentViewId,
  suspendTranscript,
  updateFoldStatus,
} from '@/stores/transcript'

const CARD = '11111111-2222-3333-4444-555555555555'

function node(id: string, parent: string | null, inner: Node, ts = 1_000): TreeNode {
  return { id, parent, node: inner, ts, branch: 0 }
}

const launch = (description: string, prompt?: string): Node => ({
  kind: 'tool_call',
  name: 'Agent',
  input: { description, ...(prompt ? { prompt } : {}) },
  result: null,
  status: 'ok',
  subagent: null,
})

const progress = (outcome: SubagentProgress['outcome'], tool_count: number): SubagentProgress => ({
  outcome,
  tool_count,
  started_at: 100,
  last_at: 200,
})

const agent = (outcome: SubagentProgress['outcome'], tool_count = 0): Node => ({
  kind: 'subagent',
  agent_type: 'Explore',
  spawn_depth: 1,
  progress: progress(outcome, tool_count),
})

const tool = (name: string): Node => ({ kind: 'tool_call', name, input: {}, result: null, status: 'ok', subagent: null })

const roster = () => [node('t-old', null, launch('古い相手'), 100), node('agent:old', 't-old', agent('running', 2), 100)]

function answer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

let requests: string[] = []
let reply: (url: string) => Promise<Response>

beforeEach(() => {
  clearAllTranscripts()
  requests = []
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
  reply = async () => answer({ nodes: roster() })
  vi.stubGlobal('fetch', (url: string) => {
    requests.push(String(url))
    return reply(String(url))
  })
})

afterEach(() => {
  clearAllTranscripts()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('一覧の材料（roster）', () => {
  it('手元に無い古い相手も一覧に出る。手元の行と履歴の表示には混ぜない', async () => {
    beginTranscriptEpoch(CARD)
    appendNodes(CARD, [node('u1', null, { kind: 'user_message', text: '発言' })])
    await loadSubagentRoster(CARD)
    expect(requests).toEqual([`/api/sessions/${CARD}/subagents`])
    expect(getSubagents(CARD).map((one) => [one.id, one.name, one.running])).toEqual([['agent:old', '古い相手', true]])
    expect(getRows(CARD).map((row) => row.id)).toEqual(['u1'])
  })

  it('後から届いた subagent の行で上書きする', async () => {
    beginTranscriptEpoch(CARD)
    await loadSubagentRoster(CARD)
    appendNodes(CARD, [node('agent:old', 't-old', agent('completed', 9), 100)])
    expect(getSubagents(CARD)).toHaveLength(1)
    expect(getSubagents(CARD)[0]).toMatchObject({ outcome: 'completed', toolCount: 9, name: '古い相手' })
  })

  it('変わっていなければ、同じ参照を返す', async () => {
    beginTranscriptEpoch(CARD)
    await loadSubagentRoster(CARD)
    expect(getSubagents(CARD)).toBe(getSubagents(CARD))
  })

  it.each([
    ['作り直し', () => beginTranscriptEpoch(CARD)],
    ['購読をやめた', () => resetTranscript(CARD)],
    ['会話の切り替え', () => suspendTranscript(CARD)],
  ])('遅れて届いた答えは、%sの後の履歴へ混ぜない', async (_name, change) => {
    let release: (value: Response) => void = () => {}
    reply = () => new Promise((resolve) => (release = resolve))
    beginTranscriptEpoch(CARD)
    const loading = loadSubagentRoster(CARD)
    change()
    release(answer({ nodes: roster() }))
    await loading
    expect(getSubagents(CARD)).toEqual([])
  })

  it.each([
    ['口が無い', async () => answer({}, 404)],
    ['形が違う', async () => answer({ nodes: 'x' })],
    ['繋がらない', async () => Promise.reject(new Error('offline'))],
  ])('取れなければ（%s）手元の行だけで出す', async (_name, failing) => {
    reply = failing
    beginTranscriptEpoch(CARD)
    appendNodes(CARD, [node('t1', null, launch('手元'), 300), node('agent:a1', 't1', agent('running'), 300)])
    await loadSubagentRoster(CARD)
    expect(getSubagents(CARD).map((one) => one.id)).toEqual(['agent:a1'])
  })

  it('ログインが切れていれば、知らせる', async () => {
    const signedOut = vi.fn()
    useAuthStore.setState({ markSignedOut: signedOut } as never)
    reply = async () => answer({}, 401)
    beginTranscriptEpoch(CARD)
    await loadSubagentRoster(CARD)
    expect(signedOut).toHaveBeenCalled()
  })

  it('セッションが終わっていれば、実行中は「停止」で出す。起き直せば戻る', async () => {
    beginTranscriptEpoch(CARD)
    await loadSubagentRoster(CARD)
    updateFoldStatus(CARD, { kind: 'ended', ok: true }, 0)
    expect(getSubagents(CARD)[0]).toMatchObject({ running: false, outcome: 'stopped' })
    suspendTranscript(CARD)
    expect(getSubagents(CARD)[0]).toMatchObject({ running: false, outcome: 'stopped' })
    updateFoldStatus(CARD, { kind: 'working' }, 0)
    expect(getSubagents(CARD)[0]).toMatchObject({ running: true })
  })
})

describe('中身が手元に足りるか', () => {
  it('相手の行が無い・ツールの数が足りない・起こした呼び出しが無いときは、足りない', async () => {
    beginTranscriptEpoch(CARD)
    await loadSubagentRoster(CARD)
    expect(subagentNeedsDetail(CARD, 'agent:old')).toBe(true)
    appendNodes(CARD, [
      node('t1', null, launch('手元'), 300),
      node('agent:a1', 't1', agent('running', 2), 300),
      node('a1-x', 'agent:a1', tool('Read'), 400),
    ])
    expect(subagentNeedsDetail(CARD, 'agent:a1')).toBe(true)
    appendNodes(CARD, [node('a1-y', 'agent:a1', tool('Grep'), 500)])
    expect(subagentNeedsDetail(CARD, 'agent:a1')).toBe(false)
    appendNodes(CARD, [node('agent:cut', 't-gone', agent('completed', 0), 100)])
    expect(subagentNeedsDetail(CARD, 'agent:cut')).toBe(true)
  })

  it('入れ子の分は数えず、最後の報告の道具は自分の分に数える', () => {
    beginTranscriptEpoch(CARD)
    appendNodes(CARD, [
      node('t1', null, launch('親'), 300),
      node('agent:a1', 't1', agent('completed', 2), 300),
      node('t2', 'agent:a1', launch('子'), 400),
      node('agent:a2', 't2', agent('completed', 1), 400),
      node('a2-x', 'agent:a2', tool('Read'), 500),
    ])
    expect(subagentNeedsDetail(CARD, 'agent:a1')).toBe(true)
    appendNodes(CARD, [node('a1-h', 'agent:a1', { ...(tool('SubagentHandback') as object), input: { message: '報告' } } as Node, 600)])
    expect(subagentNeedsDetail(CARD, 'agent:a1')).toBe(false)
  })

  it('progress が無い相手は、行が手元にあれば足りる', () => {
    beginTranscriptEpoch(CARD)
    appendNodes(CARD, [
      node('t1', null, launch('旧'), 300),
      node('agent:a1', 't1', { kind: 'subagent', agent_type: 'Explore', spawn_depth: 1 }, 300),
    ])
    expect(subagentNeedsDetail(CARD, 'agent:a1')).toBe(false)
  })
})

describe('取った中身を仮の記録へ並べる', () => {
  const view = subagentViewId(CARD, 'agent:old')
  const ids = () => getRows(view).map((row) => row.id)
  const say = (id: string, parent: string, text: string, ts: number) => node(id, parent, { kind: 'assistant_text', text }, ts)

  it('取った古い行が先、手元にしか無い新しい行が後。後から届いた行は続きに足し、同じ行は手元を使う', () => {
    beginTranscriptEpoch(CARD)
    appendNodes(CARD, [say('s2', 'agent:old', '手元の2', 300), say('s3', 'agent:old', '手元の3', 400)])
    const stop = mountSubagentView(CARD, 'agent:old', '指示', [
      node('t-old', null, launch('古い相手', '指示'), 100),
      node('agent:old', 't-old', agent('running'), 100),
      node('p', 'agent:old', { kind: 'user_message', text: '指示' }, 110),
      say('s1', 'agent:old', '古い1', 200),
      say('s2', 'agent:old', '古い2', 300),
    ])
    expect(ids()).toEqual(['s1', 's2', 's3'])
    expect(getRows(view)[1]).toMatchObject({ node: { text: '手元の2' } })
    appendNodes(CARD, [say('s4', 'agent:old', '4', 500)])
    expect(ids()).toEqual(['s1', 's2', 's3', 's4'])
    stop()
  })

  it('手元に親が無い行も、取った中身の下へ並ぶ', () => {
    beginTranscriptEpoch(CARD)
    appendNodes(CARD, [node('late', 'anchor', tool('Bash'), 500)])
    const stop = mountSubagentView(CARD, 'agent:old', null, [say('anchor', 'agent:old', '前置き', 200)])
    expect(getNode(view, 'late')).toBeDefined()
    stop()
  })
})
