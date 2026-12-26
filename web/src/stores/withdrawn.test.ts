import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Node, TreeNode } from '@/lib/protocol'
import { applyRewindOutcome, markRewindRunning } from './rewind'
import { appendNodes, beginTranscriptEpoch, clearAllTranscripts, getRows, watchUserMessage, withdrawSent } from './transcript'

const CARD = '11111111-2222-3333-4444-555555555555'

beforeEach(() => {
  clearAllTranscripts()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  clearAllTranscripts()
})

function node(id: string, inner: Node, branch = 0): TreeNode {
  return { id, parent: null, node: inner, ts: 0, branch }
}

function human(id: string, text: string, extra: Partial<Extract<Node, { kind: 'user_message' }>> = {}, branch = 0) {
  return node(id, { kind: 'user_message', text, origin: { kind: 'human' }, ...extra }, branch)
}

function reply(id: string, branch = 0) {
  return node(id, { kind: 'assistant_text', text: `返事 ${id}` }, branch)
}

function visible(): string[] {
  return getRows(CARD)
    .filter((row) => row.kind === 'node')
    .map((row) => row.id)
}

function folded(): number {
  const header = getRows(CARD).find((row) => row.kind === 'rewound')
  return header?.kind === 'rewound' ? header.count : 0
}

function 取り消して送った() {
  appendNodes(CARD, [human('u1.0', '最初'), reply('a1.0'), human('u2.0', 'やめる')])
  withdrawSent(CARD, 'やめる')
}

describe('取り消した直後から畳む', () => {
  it('返事の付く前に取り消すと、次の発言を待たずに畳む', () => {
    取り消して送った()

    expect(visible()).toEqual(['u1.0', 'a1.0'])
    expect(folded()).toBe(1)
  })

  it('画像つきで送った発言も、画像ごとその場で畳む', () => {
    appendNodes(CARD, [
      human('u1.0', '最初'),
      reply('a1.0'),
      human('u2.0', '[Image #1] やめる'),
      node('u2.1', { kind: 'image', data_ref: 'u2.1' } as unknown as Node),
    ])
    withdrawSent(CARD, 'やめる')

    expect(visible()).toEqual(['u1.0', 'a1.0'])
  })

  it('同じ文の2つ目がまだ待ちの行に在る時は、手前の発言を畳まない', () => {
    appendNodes(CARD, [
      human('u1.0', '最初'),
      reply('a1.0'),
      human('u2.0', '続けて'),
      node('queue:s:0', { kind: 'queued_message', text: '続けて', taken: false }),
    ])
    withdrawSent(CARD, '続けて')

    expect(visible()).toContain('u2.0')
    expect(folded()).toBe(0)
  })

  it('返事が始まっていた発言は畳まない', () => {
    appendNodes(CARD, [human('u1.0', 'やめる'), reply('a1.0')])
    withdrawSent(CARD, 'やめる')

    expect(visible()).toEqual(['u1.0', 'a1.0'])
    expect(folded()).toBe(0)
  })

  it('取り消しが間に合わず返事が届いたら、元に戻す', () => {
    取り消して送った()
    appendNodes(CARD, [reply('a2.0')])

    expect(visible()).toEqual(['u1.0', 'a1.0', 'u2.0', 'a2.0'])
    expect(folded()).toBe(0)
  })

  it('次の発言の後の返事では戻さない', () => {
    取り消して送った()
    appendNodes(CARD, [human('u3.0', '言い直し')])
    appendNodes(CARD, [reply('a3.0')])

    expect(visible()).toEqual(['u1.0', 'a1.0', 'u3.0', 'a3.0'])
  })

  it('パーサが印を付けた機械の発言の後の返事でも戻さない', () => {
    取り消して送った()
    appendNodes(CARD, [
      node('n.0', { kind: 'user_message', text: '通知', origin: { kind: 'task_notification' }, supersedes: 'u2.0' }),
      reply('a3.0'),
    ])

    expect(folded()).toBe(1)
    expect(visible()).not.toContain('u2.0')
  })

  it('中断の行が届いたら、端末に残る発言なので戻す', () => {
    取り消して送った()
    appendNodes(CARD, [
      human('u2.0', 'やめる', { cancelled: true }),
      node('i.0', { kind: 'user_message', text: '[Request interrupted by user]', origin: { kind: 'interrupted' } }),
    ])

    expect(visible()).toEqual(['u1.0', 'a1.0', 'u2.0', 'i.0'])
    expect(folded()).toBe(0)
  })

  it('作り直した履歴に取り消した発言が無ければ印を捨てる', () => {
    取り消して送った()
    const epoch = beginTranscriptEpoch(CARD)
    appendNodes(CARD, [human('u1.0', '最初'), reply('a1.0')], { source: 'snapshot', epoch })
    appendNodes(CARD, [human('u2.0', 'やめる')])

    expect(folded()).toBe(0)
  })

  it('作り直した履歴にも在れば、畳んだままにする', () => {
    取り消して送った()
    const epoch = beginTranscriptEpoch(CARD)
    appendNodes(CARD, [human('u1.0', '最初'), reply('a1.0'), human('u2.0', 'やめる')], { source: 'snapshot', epoch })

    expect(folded()).toBe(1)
  })

  it('会話の巻き戻しに成功したら、選んだ発言から後ろを畳む', () => {
    appendNodes(CARD, [human('u1.0', '最初'), reply('a1.0'), human('u2.0', '戻す'), reply('a2.0')])
    markRewindRunning(CARD, undefined, 'op', { action: 'restore_conversation', nodeId: 'u2.0' })
    applyRewindOutcome(CARD, { ok: true, message: '', restored_text: null, stopped_screen: null }, 'op')

    expect(visible()).toEqual(['u1.0', 'a1.0'])
    expect(folded()).toBe(2)
  })

  it('始め直した枝を丸ごと戻しても、畳んだ行に入る', () => {
    appendNodes(CARD, [human('u1.0', '最初'), reply('a1.0'), human('r.0', '始め直し', {}, 1), reply('a2.0', 1)])
    markRewindRunning(CARD, undefined, 'op', { action: 'restore_both', nodeId: 'r.0' })
    applyRewindOutcome(CARD, { ok: true, message: '', restored_text: null, stopped_screen: null }, 'op')

    expect(visible()).toEqual([])
    expect(folded()).toBe(4)
  })
})

describe('送った文が読まれたかの見張り', () => {
  it('画像つきで送った発言も、記録に現れたら読まれたと数える', () => {
    appendNodes(CARD, [human('u1.0', '[Image #1] 直して')])
    const seen = vi.fn()
    watchUserMessage(CARD, '直して', seen)
    appendNodes(CARD, [reply('a1.0')])
    expect(seen).not.toHaveBeenCalled()
    appendNodes(CARD, [human('u2.0', '[Image #2] 直して')])
    expect(seen).toHaveBeenCalledTimes(1)
  })
})
