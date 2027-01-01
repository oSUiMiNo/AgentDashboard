import { act, cleanup, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { usePjtTabState } from '@/components/PjtTabs/tabState'
import type { SessionMeta, SessionStatus } from '@/lib/protocol'
import { resetSeenSessions } from '@/stores/seenSessions'
import { applySessionSnapshot, clearSessions, getSessions } from '@/stores/sessions'
import { disconnectedMetas, sessionMeta } from '@/test/sessionMeta'

import type { PjtTabState } from '@/components/PjtTabs/tabState'
import { pickShown, sessionStateOf, STATE_ORDER, strongestOf } from './pjtState'

const of = (card: string, status: SessionStatus, message: string | null = null) =>
  sessionMeta(card, { status, last_assistant_message: message })
const receive = (...list: SessionMeta[]) => act(() => applySessionSnapshot(list))

let fromTab: string | null = null
function Probe() {
  fromTab = usePjtTabState('local', '/dev/alpha', false)
  return null
}

beforeEach(() => {
  clearSessions()
  localStorage.clear()
  resetSeenSessions()
})
afterEach(cleanup)

describe('状態の強さ', () => {
  it('強い順は 確認待ち → エラー → 新着 → 動いている', () => {
    expect(STATE_ORDER).toEqual(['ask', 'error', 'new', 'running'])
    expect(strongestOf(['running', null, 'new'])).toBe('new')
    expect(strongestOf(['new', 'error', 'ask'])).toBe('ask')
    expect(strongestOf([null])).toBeNull()
  })

  it('PJT タブの見分け方と同じ結果になる', () => {
    receive()
    render(createElement(Probe))
    const list = [
      of('r', { kind: 'waiting_subagents' }),
      of('n', { kind: 'waiting_input' }, '返事'),
      of('e', { kind: 'ended', ok: false }),
      of('p', { kind: 'waiting_permission' }),
    ]
    for (let count = 1; count <= list.length; count += 1) {
      receive(...list.slice(0, count))
      expect(strongestOf(getSessions().map(sessionStateOf))).toBe(fromTab)
    }
  })
})

describe('線の切れたカード', () => {
  it('どの状態で切れても、動いているとも確認待ちとも言わない', () => {
    receive()
    const prompt = {
      request_id: 'p1',
      requested_at: 0,
      kind: 'permission',
    } as unknown as NonNullable<SessionMeta['pending_prompt']>
    const list = [
      ...disconnectedMetas('a', { last_assistant_message: '返事' }),
      ...disconnectedMetas('a', { pending_prompt: prompt }),
    ]
    for (const meta of list) {
      const what = JSON.stringify([meta.status, meta.stopped_from, meta.pending_prompt?.kind])
      expect(['running', 'ask'], what).not.toContain(sessionStateOf(meta))
    }
  })

  it('読んでいない返事と異常終了は、切れていても出る', () => {
    receive(of('old', { kind: 'working' }))
    const cut = { agent_connected: false, last_assistant_message: '返事' }
    receive(
      sessionMeta('local', { ...cut, status: { kind: 'ended', ok: true }, stopped_from: { kind: 'waiting_input' } }),
      sessionMeta('remote', { ...cut, status: { kind: 'waiting_input' } }),
      sessionMeta('crashed', { ...cut, status: { kind: 'ended', ok: false } }),
    )
    expect(getSessions().map(sessionStateOf)).toEqual(['new', 'new', 'error'])
  })
})

describe('箱に出すカード', () => {
  const states = { a: null, b: 'running', c: 'ask', d: 'error', e: 'new' } as const
  const stateOf = (card: keyof typeof states) => states[card]

  it('上限以下なら、状態によらず利用者の並びのまま', () => {
    expect(pickShown(['a', 'c'], stateOf, 2)).toEqual(['a', 'c'])
  })

  it('超えるときは、強い順に選んでその順で出す', () => {
    expect(pickShown(['a', 'b', 'c', 'd', 'e'], stateOf, 2)).toEqual(['c', 'd'])
    expect(pickShown(['a', 'b', 'e'], stateOf, 2)).toEqual(['e', 'b'])
  })

  it('同じ強さは利用者の並び', () => {
    expect(pickShown(['x', 'y', 'z'], () => null, 2)).toEqual(['x', 'y'])
  })
})

describe('外さないカードのある選び方', () => {
  const states: Record<string, PjtTabState | null> = { a: null, b: null, c: 'ask' }
  const stateOf = (card: string) => states[card]

  it('強さに関わらず外さず、指定の位置に置く', () => {
    expect(pickShown(['a', 'b', 'c'], stateOf, 2, { card: 'b', at: 1 })).toEqual(['c', 'b'])
    expect(pickShown(['a', 'b', 'c'], stateOf, 2, { card: 'a', at: 0 })).toEqual(['a', 'c'])
  })

  it('一覧に無いカードの指定は、無いのと同じ', () => {
    expect(pickShown(['a', 'b', 'c'], stateOf, 2, { card: 'z', at: 0 })).toEqual(['c', 'a'])
  })
})
