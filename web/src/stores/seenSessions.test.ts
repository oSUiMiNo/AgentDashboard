import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useAuthStore, type AuthView } from '@/stores/auth'
import { tabKey } from '@/stores/pjtTabs'
import { applySessionSnapshot, clearSessions, getSession } from '@/stores/sessions'
import { sessionMeta } from '@/test/sessionMeta'
import type { SessionMeta } from '@/lib/protocol'

import {
  resetSeenSessions,
  SEEN_SESSIONS_KEY,
  showPjtTab,
  unseenOf,
  watchSessionOnScreen,
} from './seenSessions'

const idle = (card: string, message: string) =>
  sessionMeta(card, { status: { kind: 'waiting_input' }, last_assistant_message: message })
const busy = (card: string, message: string) =>
  sessionMeta(card, { last_assistant_message: message })
const stopped = (card: string, message: string) =>
  sessionMeta(card, {
    status: { kind: 'ended', ok: true },
    stopped_from: { kind: 'waiting_input' },
    agent_connected: false,
    last_assistant_message: message,
  })
const crashed = (card: string) => sessionMeta(card, { status: { kind: 'ended', ok: false } })
const receive = (...list: SessionMeta[]) => applySessionSnapshot(list)
const unseen = (card: string) => unseenOf(getSession(card)!)
const stored = () => JSON.parse(localStorage.getItem(SEEN_SESSIONS_KEY) ?? 'null')

/** 面が画面に出た・出ていないを、試験の側から言う */
function watcher() {
  let tell: (shown: boolean) => void = () => {}
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: (entries: object[]) => void) {
        tell = (shown) =>
          callback([{ isIntersecting: shown, intersectionRatio: shown ? 1 : 0 }])
      }
      observe() {}
      disconnect() {}
    },
  )
  const stop = watchSessionOnScreen('a', document.body)
  return { tell: (shown: boolean) => tell(shown), stop }
}

beforeEach(() => {
  clearSessions()
  localStorage.clear()
  resetSeenSessions()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('新着とエラー', () => {
  it('初めて使う時は全部を見たことにし、後から変わったぶんだけが未見', () => {
    receive(idle('a', '前の返事'), crashed('b'))
    expect([unseen('a'), unseen('b')]).toEqual([null, null])

    receive(idle('a', '次の返事'), crashed('b'), idle('c', '後から'), crashed('d'))
    expect([unseen('a'), unseen('b'), unseen('c'), unseen('d')]).toEqual([
      'new',
      null,
      'new',
      'error',
    ])
  })

  it('面が画面に出たら見たことになり、出ている間の返事も見たことになる', () => {
    receive(busy('a', '1'))
    receive(idle('a', '2'))
    expect(unseen('a')).toBe('new')

    const pane = watcher()
    expect(unseen('a')).toBe('new')
    pane.tell(true)
    expect(unseen('a')).toBeNull()
    receive(idle('a', '3'))
    expect(unseen('a')).toBeNull()

    pane.tell(false)
    receive(idle('a', '4'))
    expect(unseen('a')).toBe('new')
    pane.stop()
  })

  it('ブラウザのタブが裏なら、面が在っても見たことにしない', () => {
    receive(busy('a', '1'))
    const pane = watcher()
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    pane.tell(true)
    receive(idle('a', '2'))
    expect(unseen('a')).toBe('new')

    state.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(unseen('a')).toBeNull()
    pane.stop()
  })

  it('同じ文の返事が続いても、画面の外で手が止まったら新着', () => {
    receive(idle('a', 'できました'))
    receive(busy('a', 'できました'))
    receive(idle('a', 'できました'))
    expect(unseen('a')).toBe('new')
  })

  it('起こし直しただけでは新着にならない', () => {
    receive(idle('a', 'できました'))
    receive(sessionMeta('a', { status: { kind: 'starting' } }))
    receive(idle('a', 'できました'))
    expect(unseen('a')).toBeNull()
  })

  it('エラーはその PJT のタブを表に出すと消え、次の異常終了でまた出る', () => {
    receive(busy('a', '1'))
    receive(crashed('a'))
    expect(unseen('a')).toBe('error')
    const leave = showPjtTab(tabKey('local', '/dev/alpha'))
    expect(unseen('a')).toBeNull()
    leave()

    receive(busy('a', '1'))
    receive(crashed('a'))
    expect(unseen('a')).toBe('error')
  })

  it('覚えは読み直しても残り、消えたセッションの分は片付ける', () => {
    receive(idle('a', '1'), idle('b', '1'))
    expect(Object.keys(stored())).toEqual(['a', 'b'])

    clearSessions()
    resetSeenSessions()
    receive(idle('a', '2'))
    expect(unseen('a')).toBe('new')
    expect(Object.keys(stored())).toEqual(['a'])
  })

  it('ほかの画面が見た分を取り込み、その控えを消さない', () => {
    receive(idle('a', '1'))
    receive(idle('a', '2'))
    const elsewhere = { a: { reply: '99.other' }, z: { reply: '1.zz' } }
    localStorage.setItem(SEEN_SESSIONS_KEY, JSON.stringify(elsewhere))
    globalThis.dispatchEvent(new StorageEvent('storage', { key: SEEN_SESSIONS_KEY }))
    receive(idle('a', '2'), idle('b', '1'))
    const pane = watcher()
    pane.tell(true)
    expect(Object.keys(stored()).sort()).toEqual(['a', 'z'])
    pane.stop()
  })
})

describe('ダッシュボードの起こし直し', () => {
  it('読んでいない返事は、入力待ちのまま止まった後も新着のまま', () => {
    receive(busy('a', '1'))
    receive(idle('a', '2'))
    receive(stopped('a', '2'))
    expect(unseen('a')).toBe('new')
  })

  it('返事が届く前に画面が切れていても、止まったカードの返事は新着になる', () => {
    receive(busy('a', '1'))
    receive(stopped('a', '2'))
    expect(unseen('a')).toBe('new')
  })

  it('前に見た返事は、止まって起こし直しても新着にならない', () => {
    const starting = sessionMeta('a', { status: { kind: 'starting' }, last_assistant_message: '2' })
    receive(busy('a', '1'))
    const pane = watcher()
    pane.tell(true)
    receive(idle('a', '2'))
    pane.stop()
    for (const meta of [stopped('a', '2'), starting, idle('a', '2')]) {
      receive(meta)
      expect(unseen('a')).toBeNull()
    }
    // 見た後に選択の中継で忙しくなり、そのまま止まった場合
    receive({ ...idle('a', '2'), screen_relay: { requested_at: 1 } as never })
    for (const meta of [stopped('a', '2'), starting, idle('a', '2')]) {
      receive(meta)
      expect(unseen('a')).toBeNull()
    }
  })
})

describe('アカウントごとの見た印', () => {
  const 入る = (account: string | null, mode: AuthView['mode'] = 'account') =>
    useAuthStore.setState({ auth: { ...useAuthStore.getState().auth, mode, account } })

  afterEach(() => 入る(null, 'open'))

  it('別の人の最初の写しで、前の人の印が消えない', () => {
    vi.stubGlobal('location', { ...window.location, reload: vi.fn() })
    const 写し = (account: string, meta: SessionMeta) => {
      入る(account)
      clearSessions()
      receive(meta)
    }
    写し('x', idle('a', 'x の返事'))
    写し('y', idle('b', 'y の返事'))
    写し('x', idle('a', 'x の返事'))
    expect(unseen('a')).toBeNull()
    expect(Object.keys(JSON.parse(localStorage.getItem(`${SEEN_SESSIONS_KEY}.y`)!))).toEqual(['b'])
  })
})
