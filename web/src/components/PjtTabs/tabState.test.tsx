import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { SessionMeta, SessionStatus } from '@/lib/protocol'
import { resetSeenSessions, watchSessionOnScreen } from '@/stores/seenSessions'
import { applySessionSnapshot, clearSessions } from '@/stores/sessions'
import { sessionMeta } from '@/test/sessionMeta'

import { usePjtTabState } from './tabState'

const of = (card: string, status: SessionStatus, message: string | null = null) =>
  sessionMeta(card, { status, last_assistant_message: message })
const receive = (...list: SessionMeta[]) => act(() => applySessionSnapshot(list))

let renders = 0
let got: string | null = null

function Probe({ selected = false }: { selected?: boolean }) {
  renders += 1
  got = usePjtTabState('local', '/dev/alpha', selected)
  return null
}

beforeEach(() => {
  clearSessions()
  localStorage.clear()
  resetSeenSessions()
  renders = 0
})

afterEach(cleanup)

describe('タブの状態', () => {
  it('確認待ち → エラー → 新着 → 動いている の順で、いちばん強い1つ', () => {
    receive()
    render(<Probe />)
    const running = of('r', { kind: 'waiting_subagents' })
    const fresh = of('n', { kind: 'waiting_input' }, '返事')
    const broken = of('e', { kind: 'ended', ok: false })
    const asking = of('p', { kind: 'waiting_permission' })
    expect(got).toBeNull()
    receive(running)
    expect(got).toBe('running')
    receive(running, fresh)
    expect(got).toBe('new')
    receive(running, fresh, broken)
    expect(got).toBe('error')
    receive(running, fresh, broken, asking)
    expect(got).toBe('ask')
  })

  it('ほかの PJT のセッションは数えない', () => {
    receive(sessionMeta('x', { project: '/dev/beta' }))
    render(<Probe />)
    expect(got).toBeNull()
  })

  it('選んでいるタブは、画面の外の確認待ちだけ', async () => {
    receive(of('r', { kind: 'working' }), of('p', { kind: 'waiting_permission' }))
    render(<Probe selected />)
    expect(got).toBe('ask')
    let stop = () => {}
    await act(async () => {
      stop = watchSessionOnScreen('p', document.body)
    })
    expect(got).toBeNull()
    act(() => stop())
    expect(got).toBe('ask')
  })

  it('結果が変わらない便では描き直さない', () => {
    receive(of('r', { kind: 'working' }))
    render(<Probe />)
    const before = renders
    for (let n = 1; n <= 5; n += 1) {
      receive(sessionMeta('r', { last_activity_at: n }))
    }
    expect(renders).toBe(before)
    receive(of('r', { kind: 'waiting_permission' }))
    expect(renders).toBe(before + 1)
  })
})
