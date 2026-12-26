import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ASK_BY_COMMAND_MS, ASK_BY_KEY_MS, askedHere, forgetAsks, noteAsk, noteCommand } from './relayAsk'

const CARD = 'c1'

beforeEach(forgetAsks)
afterEach(() => vi.restoreAllMocks())

describe('自分で開いた選択画面かどうか', () => {
  it('/ で始まる指示を送ったカードだけを、しばらくの間、自分で開いたと見る', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1_000)
    noteCommand(CARD, '続けて')
    expect(askedHere(CARD)).toBe(false)
    noteCommand(CARD, ' /model')
    expect(askedHere(CARD)).toBe(true)
    expect(askedHere('c2')).toBe(false)
    now.mockReturnValue(1_000 + ASK_BY_COMMAND_MS)
    expect(askedHere(CARD)).toBe(false)
  })

  it('窓を開く組み込みの命令だけを、自分で開いたと見る', () => {
    vi.spyOn(performance, 'now').mockReturnValue(1_000)
    for (const text of ['/compact', '/clear', '/my-skill 引数', '/plugin:run', '/', '/modelx', 'パスは /model です']) {
      noteCommand(CARD, text)
      expect(askedHere(CARD), text).toBe(false)
    }
    for (const text of ['/model', '/config', '/resume', '/permissions', '/rewind', '/mcp', '/effort high', '/branch']) {
      forgetAsks()
      noteCommand(CARD, text)
      expect(askedHere(CARD), text).toBe(true)
    }
  })

  it('短い方の期限で、長い方を縮めない', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1_000)
    noteCommand(CARD, '/resume')
    noteAsk(CARD, ASK_BY_KEY_MS)
    now.mockReturnValue(1_000 + ASK_BY_COMMAND_MS - 1)
    expect(askedHere(CARD)).toBe(true)
  })
})
