import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RelayChoices } from './RelayChoices'
import type { ParsedRelay } from '@/lib/relayScreen'

function relay(checkbox: boolean): ParsedRelay {
  return {
    title: '選んでください',
    checkbox,
    moreAbove: false,
    moreBelow: false,
    above: 0,
    below: 0,
    options: ['りんご', 'みかん'].map((name, index) => ({ number: index + 1, name, detail: '', current: false })),
  } as unknown as ParsedRelay
}

function show(checkbox: boolean, extra: { onMark?: (index: number) => void } = {}) {
  const onPick = vi.fn()
  render(
    <RelayChoices
      screen={relay(checkbox)}
      label="選択"
      target={0}
      pending={-1}
      sending={-1}
      checkedOf={() => false}
      disabled={false}
      revealable={false}
      special={null}
      hintOf={() => null}
      onPick={onPick}
      onReveal={() => {}}
      {...extra}
    />,
  )
  return onPick
}

function focusSecond(visible: boolean) {
  const original = Element.prototype.matches
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) {
    return selector === ':focus-visible' ? visible : original.call(this, selector)
  })
  act(() => screen.getAllByTestId('relay-option')[1].focus())
}

afterEach(() => vi.restoreAllMocks())

describe('端末の選択の、キーで来た焦点', () => {
  it.each([false, true])('印を動かす口があれば、焦点の行を渡す（複数選択 %s）', (checkbox) => {
    const onMark = vi.fn()
    const onPick = show(checkbox, { onMark })
    focusSecond(true)
    expect(onMark.mock.calls).toEqual([[1]])
    expect(onPick).not.toHaveBeenCalled()
  })

  it('印を動かす口があれば、1つ選ぶ窓の Tab は印の行にだけ止まる', () => {
    show(false, { onMark: vi.fn() })
    const rows = screen.getAllByTestId('relay-option')
    expect(rows[0]).not.toHaveAttribute('tabindex')
    expect(rows[1]).toHaveAttribute('tabindex', '-1')
  })

  it('押して来た焦点では動かさない', () => {
    const onMark = vi.fn()
    const onPick = show(false, { onMark })
    focusSecond(false)
    expect(onMark).not.toHaveBeenCalled()
    expect(onPick).not.toHaveBeenCalled()
  })
})
