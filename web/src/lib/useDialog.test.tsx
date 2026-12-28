import { fireEvent, render, screen } from '@testing-library/react'
import { useRef, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useDialog } from './useDialog'

const closed = vi.fn()

function Box() {
  const ref = useRef<HTMLDivElement>(null)
  useDialog(ref, closed, '#cancel')
  return (
    <div ref={ref} role="dialog" tabIndex={-1}>
      <button id="close">閉じる</button>
      <button id="cancel">やめる</button>
      <button id="go">進む</button>
    </div>
  )
}

function Page() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button id="opener" onClick={() => setOpen((now) => !now)}>開く</button>
      {open && <Box />}
    </>
  )
}

const get = (id: string) => document.getElementById(id)!
const open = () => {
  render(<Page />)
  get('opener').focus()
  fireEvent.click(get('opener'))
}

describe('窓の焦点とキー', () => {
  beforeEach(() => {
    closed.mockReset()
    vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
  })

  it('開いたら中へ入り、閉じたら開いた所へ戻る', () => {
    open()
    expect(document.activeElement).toBe(get('cancel'))
    fireEvent.click(get('opener'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(get('opener'))
  })

  it('Esc で閉じる。中の欄が先に受け取ったときと、変換中は閉じない', () => {
    open()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape', isComposing: true })
    fireEvent.keyDown(document.activeElement!, { key: 'Escape', keyCode: 229 })
    get('cancel').addEventListener('keydown', (event) => event.preventDefault(), { once: true })
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(closed).not.toHaveBeenCalled()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(closed).toHaveBeenCalledTimes(1)
  })

  it('Tab は窓の中を回る。外へ出ていた焦点は中へ戻す', () => {
    open()
    get('go').focus()
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
    expect(document.activeElement).toBe(get('close'))
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(get('go'))
    get('opener').focus()
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
    expect(document.activeElement).toBe(get('close'))
  })
})
