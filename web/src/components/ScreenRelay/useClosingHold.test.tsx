import { act, render } from '@testing-library/react'
import { useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { useClosingHold } from './useClosingHold'

type Hold = ReturnType<typeof useClosingHold>

const inside: { hold?: Hold; decide?: () => void; redraw?: () => void } = {}

function Probe({ onDrawn }: { onDrawn: (count: number) => void }) {
  const panel = useRef<HTMLElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const [waiting, setWaiting] = useState(false)
  const [count, setCount] = useState(0)
  const hold = useClosingHold(panel, input, { fading: false, waiting, silent: false, searching: false, coarse: false, send: vi.fn() })
  useLayoutEffect(() => {
    inside.hold = hold
    inside.decide = () => {
      hold.start()
      flushSync(() => setWaiting(true))
    }
    inside.redraw = () => setCount((now) => now + 1)
    onDrawn(count)
  })
  return (
    <section ref={panel}>
      <textarea ref={input} />
    </section>
  )
}

function Closing() {
  const panel = useRef<HTMLElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const hold = useClosingHold(panel, input, { fading: false, waiting: true, silent: false, searching: false, coarse: false, send: vi.fn() })
  useLayoutEffect(() => {
    inside.hold = hold
  })
  return (
    <section ref={panel}>
      <textarea ref={input} aria-label="変換の欄" />
    </section>
  )
}

function View({ open, turn }: { open: boolean; turn: number }) {
  const [draft, setDraft] = useState('')
  return (
    <div data-testid="session-view" data-turn={turn}>
      {open && <Closing />}
      <textarea data-testid="composer-input" value={draft} onChange={(event) => setDraft(event.target.value)} />
      <output>{draft}</output>
    </div>
  )
}

const scope = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }

afterEach(() => {
  scope.IS_REACT_ACT_ENVIRONMENT = true
})

it('描き直しの後始末が残っているうちに決めても、続けて打った字をためる', async () => {
  const kept = await new Promise<boolean>((resolve) => {
    render(
      <Probe
        onDrawn={(count) => {
          if (count !== 1) return
          queueMicrotask(() => {
            if (!inside.decide) return
            inside.decide()
            resolve(inside.hold!.write('次'))
          })
        }}
      />,
    )
    scope.IS_REACT_ACT_ENVIRONMENT = false
    inside.redraw!()
  })
  expect(kept).toBe(true)
  await act(async () => {})
})

async function closeWith(put: () => void, left: string) {
  const { rerender, getByTestId, getByRole } = render(<View open turn={0} />)
  inside.hold!.start()
  put()
  await act(async () => rerender(<View open={false} turn={1} />))
  await act(async () => rerender(<View open={false} turn={2} />))
  expect(getByRole('status').textContent).toBe(left)
  expect((getByTestId('composer-input') as HTMLTextAreaElement).value).toBe(left)
}

it('台が消えるときに渡した字は、入力欄が描き直されても残る', async () => {
  await closeWith(() => void inside.hold!.write('次'), '次')
})

it('台が消えるときに渡した変換の途中の字は、入力欄が描き直されても残る', async () => {
  await closeWith(() => {
    inside.hold!.composeStart()
    ;(document.querySelector('[aria-label="変換の欄"]') as HTMLTextAreaElement).value = 'つぎ'
  }, 'つぎ')
})
