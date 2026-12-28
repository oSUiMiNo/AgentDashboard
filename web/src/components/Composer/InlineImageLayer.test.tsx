import { cleanup, render } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InlineImageLayer, type MarkLayerHandle } from './InlineImageLayer'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('字の境目の覚え', () => {
  it('同じ文と幅なら、当たりを何度聞いても字を測り直さない', () => {
    const measured = vi.fn(() => [{ width: 8, left: 0, right: 8, top: 0, height: 16 }])
    const original = document.createRange.bind(document)
    vi.spyOn(document, 'createRange').mockImplementation(() => {
      const range = original()
      Object.defineProperty(range, 'getClientRects', { value: measured, configurable: true })
      return range
    })
    vi.spyOn(HTMLTextAreaElement.prototype, 'clientWidth', 'get').mockReturnValue(300)
    const input = document.createElement('textarea')
    input.value = 'あいうえお'
    document.body.append(input)
    const handle = createRef<MarkLayerHandle>()
    const layer = (text: string) => (
      <InlineImageLayer
        ref={handle}
        inputRef={{ current: input }}
        boxRef={{ current: null }}
        text={text}
        images={[]}
        selection={null}
        liftedMark={null}
        onGrab={() => {}}
        onOpen={() => {}}
        onContextMenu={() => {}}
      />
    )
    const view = render(layer(input.value))

    expect(handle.current!.hit(0, 0, 4)).not.toBeNull()
    const once = measured.mock.calls.length
    expect(once).toBeGreaterThan(0)
    handle.current!.hit(1, 0, 4)
    handle.current!.hit(2, 0, 4)
    expect(measured.mock.calls.length).toBe(once)

    input.value = 'かきく'
    view.rerender(layer(input.value))
    handle.current!.hit(0, 0, 4)
    expect(measured.mock.calls.length).toBeGreaterThan(once)
    input.remove()
  })
})
