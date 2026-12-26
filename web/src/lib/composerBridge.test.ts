import { describe, expect, it, vi } from 'vitest'

import {
  registerComposer,
  requestEscRestore,
  requestQueueFill,
  requestRewoundTextRestore,
} from './composerBridge'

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

  it('Esc で戻す文は、裏に残した画面の入力欄へは頼まない', () => {
    const hidden = { ...handle(true), restoreOnEsc: vi.fn(() => true) }
    const off = registerComposer('esc', hidden)

    expect(requestEscRestore('esc')).toBe(false)
    expect(hidden.restoreOnEsc).not.toHaveBeenCalled()

    const shown = { ...handle(false), restoreOnEsc: vi.fn(() => true) }
    const offShown = registerComposer('esc', shown)
    expect(requestEscRestore('esc')).toBe(true)
    expect(shown.restoreOnEsc).toHaveBeenCalledTimes(1)
    expect(hidden.restoreOnEsc).not.toHaveBeenCalled()
    off()
    offShown()
  })
})
