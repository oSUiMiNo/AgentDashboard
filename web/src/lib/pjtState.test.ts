import { act, cleanup, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { usePjtTabState } from '@/components/PjtTabs/tabState'
import type { SessionMeta, SessionStatus } from '@/lib/protocol'
import { resetSeenSessions } from '@/stores/seenSessions'
import { applySessionSnapshot, clearSessions, getSessions } from '@/stores/sessions'
import { sessionMeta } from '@/test/sessionMeta'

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
