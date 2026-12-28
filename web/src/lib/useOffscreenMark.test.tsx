import { render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

it('画面の外の箱にだけ印を付け、戻ったら外す。見張りは全部の箱で1つ', async () => {
  let tell: (entries: { target: Element; isIntersecting: boolean }[]) => void = () => {}
  const watched = new Set<Element>()
  let made = 0
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: typeof tell) {
        made += 1
        tell = callback
      }
      observe = (element: Element) => watched.add(element)
      unobserve = (element: Element) => watched.delete(element)
    },
  )
  const { useOffscreenMark } = await import('./useOffscreenMark')
  function Box({ name }: { name: string }) {
    const own = useRef<HTMLDivElement | null>(null)
    useOffscreenMark(own)
    return <div ref={own} data-testid={name} />
  }
  const view = render(
    <>
      <Box name="a" />
      <Box name="b" />
    </>,
  )
  const [a, b] = [view.getByTestId('a'), view.getByTestId('b')]
  expect(made).toBe(1)
  expect([...watched]).toEqual([a, b])

  tell([
    { target: a, isIntersecting: true },
    { target: b, isIntersecting: false },
  ])
  expect(a.dataset.offscreen).toBeUndefined()
  expect(b.dataset.offscreen).toBe('true')
  tell([{ target: b, isIntersecting: true }])
  expect(b.dataset.offscreen).toBeUndefined()

  view.unmount()
  expect(watched.size).toBe(0)
})
