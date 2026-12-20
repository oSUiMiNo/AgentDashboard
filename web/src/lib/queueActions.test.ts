import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CardId } from '@/lib/protocol'
import * as bridge from '@/lib/composerBridge'
import * as terminal from '@/lib/terminalBridge'
import { cancelQueuedToComposer, sendQueuedNow } from './queueActions'

const CARD = 'card-q' as CardId

let keys: ReturnType<typeof vi.fn<typeof terminal.sendTerminalKey>>

beforeEach(() => {
  keys = vi.fn()
  vi.spyOn(terminal, 'sendTerminalKey').mockImplementation(keys)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('待ちの行の操作', () => {
  it('取り消して入力欄へ戻す：端末へ ↑ を送り、待っていた文を順に入力欄へ渡す', () => {
    const fill = vi.spyOn(bridge, 'requestQueueFill').mockReturnValue(true)
    cancelQueuedToComposer(CARD, ['一つ目', '二つ目'])
    expect(keys.mock.calls).toEqual([[CARD, 'up']])
    expect(fill).toHaveBeenCalledWith(CARD, ['一つ目', '二つ目'])
  })

  it('今すぐ送る：端末へ Ctrl+X のあと Ctrl+S をこの順で送る', () => {
    sendQueuedNow(CARD)
    expect(keys.mock.calls).toEqual([
      [CARD, 'ctrl-x'],
      [CARD, 'ctrl-s'],
    ])
  })

  it('入力欄が居なくても例外を出さない', () => {
    expect(() => cancelQueuedToComposer(CARD, ['x'])).not.toThrow()
  })
})
