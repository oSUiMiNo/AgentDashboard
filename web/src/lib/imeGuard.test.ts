import { afterEach, describe, expect, it, vi } from 'vitest'

import { installImeGuard } from './imeGuard'

describe('変換を確定するキー', () => {
  let remove: () => void = () => {}
  afterEach(() => {
    remove()
    document.body.innerHTML = ''
  })

  it('変換中の Esc と、Safari の「変換が終わった後の Enter」は、どの部品にも届かない。ふつうの Enter と端末には届く', () => {
    remove = installImeGuard()
    document.body.innerHTML = '<input id="field"><div class="xterm"><textarea id="terminal"></textarea></div>'
    const heard = vi.fn()
    document.body.addEventListener('keydown', heard)
    const press = (id: string, init: KeyboardEventInit) =>
      document.getElementById(id)!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))

    press('field', { key: 'Enter', keyCode: 229 })
    press('field', { key: 'Escape', keyCode: 27, isComposing: true })
    expect(heard).not.toHaveBeenCalled()
    press('field', { key: 'Enter', keyCode: 13 })
    press('field', { key: 'Unidentified', keyCode: 229 })
    press('terminal', { key: 'Enter', keyCode: 229 })
    expect(heard).toHaveBeenCalledTimes(3)
    document.body.removeEventListener('keydown', heard)
  })
})
