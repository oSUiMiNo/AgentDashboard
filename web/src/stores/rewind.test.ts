import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as bridge from '@/lib/composerBridge'
import type { RewindOutcome } from '@/lib/protocol'
import {
  OUTCOME_LOST_MESSAGE,
  REWIND_RESULT_WAIT_MS,
  applyRewindOutcome,
  dismissRewindOutcome,
  getRewindView,
  markRewindRunning,
  resetRewindViews,
} from './rewind'

const CARD = '11111111-2222-3333-4444-555555555555'

function outcome(extra: Partial<RewindOutcome> = {}): RewindOutcome {
  return { ok: true, message: '巻き戻しました', restored_text: null, stopped_screen: null, ...extra }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  resetRewindViews()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('巻き戻しの実行中と結果', () => {
  it('実行を頼むと「実行中」になり、結果が届くと外れる', () => {
    markRewindRunning(CARD)
    expect(getRewindView(CARD).running).toBe(true)
    applyRewindOutcome(CARD, outcome())
    expect(getRewindView(CARD).running).toBe(false)
    expect(getRewindView(CARD).outcome?.message).toBe('巻き戻しました')
  })

  it('入力欄が空なら、戻る本文を入力欄へ入れる', () => {
    const restore = vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('restored')
    applyRewindOutcome(CARD, outcome({ restored_text: 'もとの文' }))
    expect(restore).toHaveBeenCalledWith(CARD, 'もとの文')
    expect(getRewindView(CARD).rewoundText).toBe('restored')
  })

  it('画面の折り返しで改行が入って届いた本文は、元の発言の本文に差し替えて入力欄へ入れる', () => {
    const restore = vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('restored')
    markRewindRunning(CARD, 'もとの文　つづき（Bash は使わない）')
    applyRewindOutcome(CARD, outcome({ restored_text: 'もとの文　つづき（Bash\nは使わない）' }))
    expect(restore).toHaveBeenCalledWith(CARD, 'もとの文　つづき（Bash は使わない）')
  })

  it('元の発言の本文と文字が違うときは、画面から読んだ本文のまま入れる', () => {
    const restore = vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('restored')
    markRewindRunning(CARD, 'ちがう文')
    applyRewindOutcome(CARD, outcome({ restored_text: 'もとの文' }))
    expect(restore).toHaveBeenCalledWith(CARD, 'もとの文')
  })

  it('入力欄が使用中なら上書きせず、「戻していない」を残す', () => {
    vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('in_use')
    applyRewindOutcome(CARD, outcome({ restored_text: 'もとの文' }))
    expect(getRewindView(CARD).rewoundText).toBe('kept')
  })

  it('入力欄そのものが無いカードでも、本文を捨てない（戻していない扱い）', () => {
    vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('no_composer')
    applyRewindOutcome(CARD, outcome({ restored_text: 'もとの文' }))
    expect(getRewindView(CARD).rewoundText).toBe('kept')
  })

  it('本文が無い・失敗のときは、入力欄に触らない', () => {
    const restore = vi.spyOn(bridge, 'requestRewoundTextRestore')
    applyRewindOutcome(CARD, outcome({ restored_text: null }))
    applyRewindOutcome(CARD, outcome({ restored_text: '', ok: true }))
    applyRewindOutcome(CARD, outcome({ ok: false, restored_text: '文', stopped_screen: '画面' }))
    expect(restore).not.toHaveBeenCalled()
    expect(getRewindView(CARD).outcome?.stopped_screen).toBe('画面')
  })

  it('閉じると印が消える', () => {
    applyRewindOutcome(CARD, outcome())
    dismissRewindOutcome(CARD)
    expect(getRewindView(CARD).outcome).toBeNull()
  })

  it('結果が届かないまま待ち切ったら、失敗として知らせる（実行中のまま居座らない）', () => {
    markRewindRunning(CARD)
    vi.advanceTimersByTime(REWIND_RESULT_WAIT_MS + 1)
    const view = getRewindView(CARD)
    expect(view.running).toBe(false)
    expect(view.outcome).toEqual({
      ok: false,
      message: OUTCOME_LOST_MESSAGE,
      restored_text: null,
      stopped_screen: null,
    })
  })

  it('結果が先に届いたら、待ち切りの知らせは出ない', () => {
    markRewindRunning(CARD)
    applyRewindOutcome(CARD, outcome())
    vi.advanceTimersByTime(REWIND_RESULT_WAIT_MS + 1)
    expect(getRewindView(CARD).outcome?.message).toBe('巻き戻しました')
  })
})
