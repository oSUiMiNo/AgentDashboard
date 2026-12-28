import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { ESC_DOUBLE_MS, ESC_HAPTIC_MS, ESC_HOLD_MS, EscHoldButton } from './EscHoldButton'

let fire: Mock<() => void>
let double: Mock<() => void>
let vibrate: Mock<(ms: number) => boolean>

function 置く(disabled = false, touch = true) {
  render(<EscHoldButton disabled={disabled} touch={touch} onFire={fire} onDoubleTap={double} />)
  return {
    包み: screen.getByTestId('esc-hold'),
    押す: screen.getByTestId('esc-key'),
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  fire = vi.fn<() => void>()
  double = vi.fn<() => void>()
  vibrate = vi.fn<(ms: number) => boolean>(() => true)
  Object.defineProperty(navigator, 'vibrate', { value: vibrate, configurable: true })
})

afterEach(() => {
  vi.useRealTimers()
  Reflect.deleteProperty(navigator, 'vibrate')
})

describe('Esc ボタンは 1.5 秒押し続けたときだけ効く（要望27）', () => {
  it('1.5 秒に届く前に離すと、何も送らず鳴らさない', () => {
    const { 包み } = 置く()
    fireEvent.pointerDown(包み, { pointerType: 'touch' })
    vi.advanceTimersByTime(ESC_HOLD_MS - 1)
    fireEvent.pointerUp(包み, { pointerType: 'touch' })
    vi.advanceTimersByTime(ESC_HOLD_MS)
    expect(fire).not.toHaveBeenCalled()
    expect(vibrate).not.toHaveBeenCalled()
  })

  it('1.5 秒押し続けると、離す前に1回だけ送り、短く鳴らす', () => {
    const { 包み } = 置く()
    fireEvent.pointerDown(包み, { pointerType: 'touch' })
    vi.advanceTimersByTime(ESC_HOLD_MS)
    expect(fire).toHaveBeenCalledTimes(1)
    expect(vibrate).toHaveBeenCalledWith(ESC_HAPTIC_MS)
    vi.advanceTimersByTime(ESC_HOLD_MS * 2)
    fireEvent.pointerUp(包み, { pointerType: 'touch' })
    expect(fire).toHaveBeenCalledTimes(1)
  })

  it('押している間は満ちていく印が出て、離すと消える', () => {
    const { 包み, 押す } = 置く()
    fireEvent.pointerDown(包み, { pointerType: 'mouse', button: 0 })
    expect(押す).toHaveAttribute('data-holding', 'true')
    fireEvent.pointerUp(包み, { pointerType: 'mouse', button: 0 })
    expect(押す).not.toHaveAttribute('data-holding')
  })

  it('マウスの右ボタンでは数え始めない', () => {
    const { 包み } = 置く()
    fireEvent.pointerDown(包み, { pointerType: 'mouse', button: 2 })
    vi.advanceTimersByTime(ESC_HOLD_MS)
    expect(fire).not.toHaveBeenCalled()
  })

  it('指やマウスの1回の click では送らない', () => {
    const { 押す } = 置く()
    fireEvent.click(押す, { detail: 1 })
    expect(fire).not.toHaveBeenCalled()
  })

  it('キーボード・読み上げで押したとき（detail が 0）は、待たずに送る', () => {
    const { 押す } = 置く()
    fireEvent.click(押す, { detail: 0 })
    expect(fire).toHaveBeenCalledTimes(1)
  })

  it('iPhone 用の隠したスイッチは、満ちる前に離した click では切り替えない（鳴らさない）', () => {
    Reflect.deleteProperty(navigator, 'vibrate')
    const { 包み } = 置く()
    const 鳴らす口 = screen.getByTestId('esc-hold-touch')
    fireEvent.pointerDown(包み, { pointerType: 'touch' })
    vi.advanceTimersByTime(ESC_HOLD_MS / 2)
    fireEvent.pointerUp(包み, { pointerType: 'touch' })
    expect(fireEvent.click(鳴らす口)).toBe(false)
  })

  it('iPhone 用の隠したスイッチは、満ち切った後の click で切り替える（鳴らす）', () => {
    Reflect.deleteProperty(navigator, 'vibrate')
    const { 包み } = 置く()
    const 鳴らす口 = screen.getByTestId('esc-hold-touch')
    fireEvent.pointerDown(包み, { pointerType: 'touch' })
    vi.advanceTimersByTime(ESC_HOLD_MS)
    fireEvent.pointerUp(包み, { pointerType: 'touch' })
    expect(fireEvent.click(鳴らす口)).toBe(true)
    expect(鳴らす口.querySelector('input')).toHaveAttribute('switch')
  })

  it('iPhone 用の隠したスイッチが切り替わっても、元の入力欄からフォーカスを奪わない', () => {
    render(<textarea data-testid="元の入力欄" />)
    const 元 = screen.getByTestId('元の入力欄')
    元.focus()
    Reflect.deleteProperty(navigator, 'vibrate')
    const { 包み } = 置く()
    fireEvent.pointerDown(包み, { pointerType: 'touch' })
    screen.getByTestId('esc-hold-touch').querySelector('input')!.focus()
    expect(document.activeElement).toBe(元)
  })

  it('PC（指で触らない端末）では、隠したスイッチを置かない', () => {
    Reflect.deleteProperty(navigator, 'vibrate')
    置く(false, false)
    expect(screen.queryByTestId('esc-hold-touch')).toBeNull()
  })

  it('震わせられる端末（Android）では、隠したスイッチを置かず、焦点を動かさない', () => {
    render(<textarea data-testid="元の入力欄" />)
    const 元 = screen.getByTestId('元の入力欄')
    元.focus()
    const { 包み } = 置く()
    expect(screen.queryByTestId('esc-hold-touch')).toBeNull()
    fireEvent.pointerDown(包み, { pointerType: 'touch' })
    vi.advanceTimersByTime(ESC_HOLD_MS)
    expect(fire).toHaveBeenCalledTimes(1)
    expect(vibrate).toHaveBeenCalledWith(ESC_HAPTIC_MS)
    expect(document.activeElement).toBe(元)
  })

  it('押しても端末からフォーカスを奪わない', () => {
    const { 押す } = 置く()
    expect(fireEvent.mouseDown(押す)).toBe(false)
  })

  it('終わったセッションでは押せず、数え始めもしない', () => {
    const { 包み, 押す } = 置く(true)
    expect(押す).toBeDisabled()
    expect(screen.queryByTestId('esc-hold-touch')).toBeNull()
    fireEvent.pointerDown(包み, { pointerType: 'touch' })
    vi.advanceTimersByTime(ESC_HOLD_MS)
    expect(fire).not.toHaveBeenCalled()
  })

  it('押している途中でセッションが終わったら、1.5 秒に届いても送らない', () => {
    const { rerender } = render(<EscHoldButton disabled={false} touch onFire={fire} onDoubleTap={double} />)
    fireEvent.pointerDown(screen.getByTestId('esc-hold'), { pointerType: 'touch' })
    vi.advanceTimersByTime(ESC_HOLD_MS / 2)
    rerender(<EscHoldButton disabled touch onFire={fire} onDoubleTap={double} />)
    vi.advanceTimersByTime(ESC_HOLD_MS)
    expect(fire).not.toHaveBeenCalled()
    expect(vibrate).not.toHaveBeenCalled()
    expect(screen.getByTestId('esc-key')).not.toHaveAttribute('data-holding')
  })

  it('押したまま指をボタンの外へずらすと、やめたことになる', () => {
    const { 包み, 押す } = 置く()
    Object.defineProperty(包み, 'getBoundingClientRect', {
      configurable: true,
      value: () =>
        ({ left: 0, top: 0, right: 40, bottom: 28, width: 40, height: 28, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect,
    })
    fireEvent.pointerDown(包み, { pointerType: 'touch', clientX: 20, clientY: 14 })
    fireEvent.pointerMove(包み, { pointerType: 'touch', clientX: 30, clientY: 20 })
    expect(押す).toHaveAttribute('data-holding', 'true')
    fireEvent.pointerMove(包み, { pointerType: 'touch', clientX: 90, clientY: 20 })
    expect(押す).not.toHaveAttribute('data-holding')
    vi.advanceTimersByTime(ESC_HOLD_MS)
    expect(fire).not.toHaveBeenCalled()
  })
})

describe('Esc ボタンを短く2回続けて押すと、巻き戻しを開く（利用者の指定 2026-12-28）', () => {
  const 短く押す = (包み: HTMLElement, ms = 80) => {
    fireEvent.pointerDown(包み, { pointerType: 'touch' })
    vi.advanceTimersByTime(ms)
    fireEvent.pointerUp(包み, { pointerType: 'touch' })
  }

  it('2回目を離した時に1回だけ開き、短く鳴らす。Esc は送らない', () => {
    const { 包み } = 置く()
    短く押す(包み)
    expect(double).not.toHaveBeenCalled()
    vi.advanceTimersByTime(200)
    短く押す(包み)
    expect(double).toHaveBeenCalledTimes(1)
    expect(vibrate).toHaveBeenCalledWith(ESC_HAPTIC_MS)
    vi.advanceTimersByTime(ESC_HOLD_MS * 2)
    expect(fire).not.toHaveBeenCalled()
    短く押す(包み)
    expect(double, '3回目は新しい1回目に数える').toHaveBeenCalledTimes(1)
  })

  it('間が空いた2回・ずらしてやめた1回・長押しの直後の1回では、開かない', () => {
    const { 包み } = 置く()
    短く押す(包み)
    vi.advanceTimersByTime(ESC_DOUBLE_MS + 1)
    短く押す(包み)
    expect(double).not.toHaveBeenCalled()

    vi.advanceTimersByTime(ESC_DOUBLE_MS + 1)
    fireEvent.pointerDown(包み, { pointerType: 'touch' })
    fireEvent.pointerLeave(包み, { pointerType: 'touch' })
    fireEvent.pointerUp(包み, { pointerType: 'touch' })
    短く押す(包み)
    expect(double).not.toHaveBeenCalled()

    vi.advanceTimersByTime(ESC_DOUBLE_MS + 1)
    短く押す(包み, ESC_HOLD_MS)
    短く押す(包み)
    expect(fire).toHaveBeenCalledTimes(1)
    expect(double).not.toHaveBeenCalled()
  })

  it('2回目を押し続けたら、巻き戻しではなく Esc になる', () => {
    const { 包み } = 置く()
    短く押す(包み)
    短く押す(包み, ESC_HOLD_MS)
    expect(fire).toHaveBeenCalledTimes(1)
    expect(double).not.toHaveBeenCalled()
  })
})
