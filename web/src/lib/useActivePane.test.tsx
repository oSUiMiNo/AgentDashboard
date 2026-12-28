import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACTIVE_ATTR, useActivePane } from '@/lib/useActivePane'

/** 最後に触った面の印（`useActivePane`・`DESIGN.md` §66） */

function Rail({ names, 選んだ回数 = 0 }: { names: string[]; 選んだ回数?: number }) {
  const ref = useRef<HTMLDivElement>(null)
  useActivePane(ref, 選んだ回数)
  return (
    <>
      <button data-testid="outside">サイドバー</button>
      <div ref={ref}>
        {names.map((name) => (
          <section key={name} data-rail-pane="" data-testid={name}>
            <p data-testid={`${name}-text`}>本文</p>
            <input data-testid={`${name}-field`} />
          </section>
        ))}
      </div>
    </>
  )
}

const names = ['file-column', 'a', 'b']

const lit = () =>
  [...document.querySelectorAll('[data-rail-pane]')]
    .filter((pane) => pane.hasAttribute(ACTIVE_ATTR))
    .map((pane) => pane.getAttribute('data-testid'))

describe('最後に触った面の印', () => {
  beforeEach(() => vi.useRealTimers())
  afterEach(() => {
    vi.useRealTimers()
    cleanup()
  })

  it('何も触っていないときは、どの面にも付かない', () => {
    render(<Rail names={names} />)
    expect(lit()).toEqual([])
  })

  it('面の中の、焦点を取れない所を押しても付き、隣を押すと1つだけが移る', () => {
    render(<Rail names={names} />)
    fireEvent.pointerDown(screen.getByTestId('a-text'))
    expect(lit()).toEqual(['a'])
    fireEvent.pointerDown(screen.getByTestId('b-text'))
    expect(lit()).toEqual(['b'])
  })

  it('面の外（サイドバー）を押しても、印は動かない', () => {
    render(<Rail names={names} />)
    fireEvent.pointerDown(screen.getByTestId('a-text'))
    fireEvent.pointerDown(screen.getByTestId('outside'))
    act(() => screen.getByTestId('outside').focus())
    expect(lit()).toEqual(['a'])
  })

  it('キーで焦点が入ったときも移る', () => {
    render(<Rail names={names} />)
    fireEvent.pointerDown(screen.getByTestId('a-text'))
    fireEvent.keyDown(screen.getByTestId('a-field'), { key: 'Tab' })
    act(() => screen.getByTestId('b-field').focus())
    expect(lit()).toEqual(['b'])
  })

  it('隣を押した直後に、閉じたメニューが元の面へ焦点を返しても、押した面のまま', () => {
    render(<Rail names={names} />)
    fireEvent.pointerDown(screen.getByTestId('b-text'))
    act(() => screen.getByTestId('a-field').focus())
    expect(lit()).toEqual(['b'])
  })

  it('焦点のある面でキーを打つと、その面へ移る', () => {
    render(<Rail names={names} />)
    act(() => screen.getByTestId('a-field').focus())
    fireEvent.pointerDown(screen.getByTestId('b-text'))
    fireEvent.keyDown(screen.getByTestId('a-field'), { key: 'x' })
    expect(lit()).toEqual(['a'])
  })

  it('ファイルを選んだとき、ファイルの面へ移る。同じ回数のままの描き直しでは動かない', () => {
    const { rerender } = render(<Rail names={names} 選んだ回数={1} />)
    expect(lit()).toEqual([])
    fireEvent.pointerDown(screen.getByTestId('a-text'))
    rerender(<Rail names={names} 選んだ回数={2} />)
    expect(lit()).toEqual(['file-column'])
    fireEvent.pointerDown(screen.getByTestId('b-text'))
    rerender(<Rail names={names} 選んだ回数={2} />)
    expect(lit()).toEqual(['b'])
  })

  it('面が1つだけのときは付かず、隣が増えたら付く。印の面が消えたら、どこにも付かない', async () => {
    const { rerender } = render(<Rail names={['a']} />)
    fireEvent.pointerDown(screen.getByTestId('a-text'))
    expect(lit()).toEqual([])
    rerender(<Rail names={['a', 'b']} />)
    await waitFor(() => expect(lit()).toEqual(['a']))
    rerender(<Rail names={['b', 'c']} />)
    await waitFor(() => expect(screen.queryByTestId('a')).toBeNull())
    expect(lit()).toEqual([])
  })

  it('プレビューの iframe の中を押したとき（窓が焦点を失い、焦点の持ち主が iframe）は、その面へ移る', () => {
    vi.useFakeTimers()
    render(<Rail names={names} />)
    fireEvent.pointerDown(screen.getByTestId('a-text'))
    const frame = document.createElement('iframe')
    screen.getByTestId('file-column').append(frame)
    const active = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(frame)
    fireEvent.blur(window)
    vi.runAllTimers()
    active.mockRestore()
    expect(lit()).toEqual(['file-column'])
  })
})
