import { act, cleanup, fireEvent, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  FRESH_NOTICE,
  markCardGone,
  resetDockKeys,
  SWAPPED_NOTICE,
  useDecisionGate,
  useKeyboardInUse,
} from './dockKeys'

const touch = vi.hoisted(() => ({ value: false }))
vi.mock('@/lib/pointer', () => ({ useCoarsePointer: () => touch.value }))

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 })
})

afterEach(() => {
  cleanup()
  resetDockKeys()
  touch.value = false
  vi.useRealTimers()
})

const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms))

function gate(invited?: boolean, slot = 'card') {
  const view = renderHook(({ request }) => useDecisionGate(slot, request, invited), {
    initialProps: { request: 'a' as string | null },
  })
  const lock = (by?: 'key' | 'pointer', young?: boolean) => {
    let blocked = false
    act(() => {
      blocked = view.result.current.locked(by, young)
    })
    return blocked
  }
  return { ...view, lock }
}

describe('useDecisionGate', () => {
  it('初めて出たカードは、350ms の間だけ押下を止める。キーはここでは止めない', () => {
    const { result, lock } = gate()
    expect(lock('key')).toBe(false)
    expect(lock()).toBe(true)
    expect(result.current.held).toBe(FRESH_NOTICE)
    expect(result.current.arming).toBe(false)
    pass(350)
    expect(lock()).toBe(false)
    expect(result.current.held).toBeNull()
  })

  it('自分で開いた窓には、初めての歯止めを掛けない', () => {
    expect(gate(true).lock()).toBe(false)
  })

  it('直前に同じ場所の確認が消えていれば、入れ替わりとして 800ms 止める', () => {
    markCardGone('card')
    const { result, lock } = gate()
    expect(result.current.arming).toBe(true)
    expect(lock('key')).toBe(true)
    expect(result.current.held).toBe(SWAPPED_NOTICE)
    pass(800)
    expect(result.current.arming).toBe(false)
    expect(lock('key')).toBe(false)
  })

  it('消えてから 3秒を過ぎれば、入れ替わりとはみなさない', () => {
    markCardGone('card')
    pass(3_000)
    expect(gate().result.current.arming).toBe(false)
  })

  it('早すぎると言われて止める時も、同じ知らせを出す', () => {
    const { result, lock } = gate()
    expect(lock('key', true)).toBe(true)
    expect(result.current.held).toBe(FRESH_NOTICE)
  })

  it('確認が消えたら、知らせもすぐ消える', () => {
    const { result, lock, rerender } = gate()
    lock()
    rerender({ request: null })
    expect(result.current.held).toBeNull()
  })

  it('時計が巻き戻っても、止め続けない', () => {
    markCardGone('card')
    const { lock } = gate()
    vi.setSystemTime(Date.now() - 60_000)
    expect(lock()).toBe(false)
  })
})

describe('useKeyboardInUse', () => {
  it('指の端末でなければ常に true', () => {
    expect(renderHook(() => useKeyboardInUse()).result.current).toBe(true)
  })

  it('指の端末では、矢印を押すまで false。画面に触ると戻る', () => {
    touch.value = true
    const view = renderHook(() => useKeyboardInUse())
    expect(view.result.current).toBe(false)
    act(() => resetDockKeys())
    expect(view.result.current).toBe(false)
    fireEvent.pointerDown(document.body, { pointerType: 'touch' })
    expect(view.result.current).toBe(false)
  })
})
