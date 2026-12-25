import { describe, expect, it, vi } from 'vitest'

import { registerComposer, requestQueueFill, requestRewoundTextRestore } from './composerBridge'

const handle = (parked: boolean) => ({
  parked: () => parked,
  restoreOnEsc: () => false,
  appendQueued: vi.fn(),
  restoreRewound: vi.fn(() => true),
})

describe('同じカードの入力欄が2つあるとき', () => {
  it('戻す文は、裏に残した画面ではなく表の入力欄へ入れる', () => {
    const hidden = handle(true)
    const shown = handle(false)
    const off = [registerComposer('two', hidden), registerComposer('two', shown)]

    requestQueueFill('two', ['待ちの文'])
    requestRewoundTextRestore('two', '巻き戻した文')

    expect(shown.appendQueued).toHaveBeenCalledWith(['待ちの文'])
    expect(shown.restoreRewound).toHaveBeenCalledWith('巻き戻した文')
    expect(hidden.appendQueued).not.toHaveBeenCalled()
    expect(hidden.restoreRewound).not.toHaveBeenCalled()
    off.forEach((stop) => stop())
  })
})
