import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as bridge from '@/lib/composerBridge'
import type { Node, RewindOutcome, TreeNode } from '@/lib/protocol'
import {
  OUTCOME_LOST_MESSAGE,
  REWIND_RESULT_WAIT_MS,
  applyRewindOutcome,
  dismissRewindOutcome,
  getRewindView,
  RELAY_REWIND_WAIT_MS,
  markRewindRunning,
  noteRelayRewind,
  relayRewindAction,
  resetRewindViews,
  settleRelayRewind,
} from './rewind'
import { appendNodes, clearAllTranscripts, getRewindTargets } from './transcript'

const CARD = '11111111-2222-3333-4444-555555555555'

function outcome(extra: Partial<RewindOutcome> = {}): RewindOutcome {
  return { ok: true, message: '巻き戻しました', restored_text: null, stopped_screen: null, ...extra }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  clearAllTranscripts()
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
    markRewindRunning(CARD)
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
    markRewindRunning(CARD)
    applyRewindOutcome(CARD, outcome({ restored_text: 'もとの文' }))
    expect(getRewindView(CARD).rewoundText).toBe('kept')
  })

  it('入力欄そのものが無いカードでも、本文を捨てない（戻していない扱い）', () => {
    vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('no_composer')
    markRewindRunning(CARD)
    applyRewindOutcome(CARD, outcome({ restored_text: 'もとの文' }))
    expect(getRewindView(CARD).rewoundText).toBe('kept')
  })

  it('本文が無い・失敗のときは、入力欄に触らない', () => {
    const restore = vi.spyOn(bridge, 'requestRewoundTextRestore')
    markRewindRunning(CARD)
    applyRewindOutcome(CARD, outcome({ restored_text: null }))
    markRewindRunning(CARD)
    applyRewindOutcome(CARD, outcome({ restored_text: '', ok: true }))
    markRewindRunning(CARD)
    applyRewindOutcome(CARD, outcome({ ok: false, restored_text: '文', stopped_screen: '画面' }))
    expect(restore).not.toHaveBeenCalled()
    expect(getRewindView(CARD).outcome?.stopped_screen).toBe('画面')
  })

  it('閉じると印が消える', () => {
    markRewindRunning(CARD)
    applyRewindOutcome(CARD, outcome())
    dismissRewindOutcome(CARD)
    expect(getRewindView(CARD).outcome).toBeNull()
  })

  it('結果が届かないまま待ち切ったら、失敗と言い切らず確かめられなかったと知らせる（実行中のまま居座らない）', () => {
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
    expect(OUTCOME_LOST_MESSAGE).toContain('確かめられませんでした')
    expect(OUTCOME_LOST_MESSAGE).toContain('終わっているかもしれない')
  })

  it('画面の待ちは、サーバーの要約の待ち（150 秒）と、そこへ足す開く・選ぶ時間より長い', () => {
    expect(REWIND_RESULT_WAIT_MS).toBeGreaterThan(150_000 + 6_000 + 4_000 + 5_000)
  })

  it('結果が先に届いたら、待ち切りの知らせは出ない', () => {
    markRewindRunning(CARD)
    applyRewindOutcome(CARD, outcome())
    vi.advanceTimersByTime(REWIND_RESULT_WAIT_MS + 1)
    expect(getRewindView(CARD).outcome?.message).toBe('巻き戻しました')
  })
})

describe('ターミナルの一覧（/rewind）から巻き戻したとき', () => {
  const now = 1_800_000_000
  const said = (id: string, text: string, ago: number): TreeNode => ({
    id,
    parent: null,
    ts: now - ago,
    branch: 0,
    node: { kind: 'user_message', text },
  })
  const seconds = (value: number) => ({ seconds: value, unit: 1 })
  const load = (nodes: TreeNode[]) => {
    vi.setSystemTime(now * 1000)
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0)
      return 0
    })
    appendNodes(CARD, nodes)
  }

  afterEach(() => vi.unstubAllGlobals())

  it('窓が消えたら、選んだ発言から後ろを外し、本文を入力欄へ戻して知らせる', () => {
    const restore = vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('restored')
    load([said('a', 'いちご', 60), said('b', 'みかんを　剥いて\n食べる', 20)])
    expect([...getRewindTargets(CARD).keys()]).toEqual(['a', 'b'])
    noteRelayRewind(CARD, { action: 'restore_conversation', quote: 'みかんを　剥いて\n食べる', ago: seconds(20) })
    expect(getRewindView(CARD).outcome).toBeNull()
    settleRelayRewind(CARD)
    expect([...getRewindTargets(CARD).keys()]).toEqual(['a'])
    expect(restore).toHaveBeenCalledWith(CARD, 'みかんを　剥いて\n食べる')
    expect(getRewindView(CARD)).toMatchObject({ running: false, rewoundText: 'restored', outcome: { ok: true, message: '会話を、その発言の前の状態へ巻き戻しました' } })
  })

  it('同じ文の発言がいくつもあれば、窓に出ていた「◯分前」に合う物を選ぶ', () => {
    vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('restored')
    load([said('a', '続けて', 600), said('b', '続けて', 185), said('c', '続けて', 30)])
    noteRelayRewind(CARD, { action: 'restore_both', quote: '続けて', ago: { seconds: 180, unit: 60 } })
    settleRelayRewind(CARD)
    expect([...getRewindTargets(CARD).keys()]).toEqual(['a'])
    expect(getRewindView(CARD).outcome?.message).toContain('会話とコード')
  })

  it('途中で切れた引用でも元の発言を見つけ、全文を戻す', () => {
    const restore = vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('restored')
    load([said('a', '長い指示の始まりから終わりまで', 20)])
    noteRelayRewind(CARD, { action: 'restore_conversation', quote: '長い指示の始まり…', ago: seconds(20) })
    settleRelayRewind(CARD)
    expect(restore).toHaveBeenCalledWith(CARD, '長い指示の始まりから終わりまで')
  })

  it('会話の記録に無い発言なら、行は外さず、読めた本文だけを戻す', () => {
    const restore = vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('restored')
    load([said('a', 'いちご', 60)])
    noteRelayRewind(CARD, { action: 'restore_conversation', quote: 'ぶどう', ago: seconds(20) })
    settleRelayRewind(CARD)
    expect([...getRewindTargets(CARD).keys()]).toEqual(['a'])
    expect(restore).toHaveBeenCalledWith(CARD, 'ぶどう')
  })

  it('選んだ後に別のキーを押した・時間が経ちすぎた・何も選んでいないときは、何もしない', () => {
    load([said('a', 'いちご', 60)])
    const chosen = { action: 'restore_conversation', quote: 'いちご', ago: seconds(60) } as const
    noteRelayRewind(CARD, chosen)
    noteRelayRewind(CARD, null)
    settleRelayRewind(CARD)
    noteRelayRewind(CARD, chosen)
    vi.advanceTimersByTime(RELAY_REWIND_WAIT_MS + 1)
    settleRelayRewind(CARD)
    settleRelayRewind(CARD)
    expect(getRewindView(CARD).outcome).toBeNull()
    expect([...getRewindTargets(CARD).keys()]).toEqual(['a'])
  })

  it('会話を戻す2つの選択肢だけを拾う', () => {
    expect(relayRewindAction('Restore code and conversation')).toBe('restore_both')
    expect(relayRewindAction('Restore conversation')).toBe('restore_conversation')
    for (const name of ['Restore code', 'Summarize from here', 'Never mind']) expect(relayRewindAction(name)).toBeNull()
  })
})

describe('巻き戻した本文の画像の番号', () => {
  const 発言 = (id: string, text: string, ts: number): TreeNode => ({
    id,
    parent: null,
    ts,
    branch: 0,
    node: { kind: 'user_message', text },
  })

  it('戻す発言の画像に対応する番号だけを外して、入力欄へ渡す。画像の無い発言の字は残す', () => {
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0)
      return 0
    })
    const restore = vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('restored')
    appendNodes(CARD, [
      発言('img.0', '[Image #1] を例に、ここ[Image #6] を直す', 1),
      { id: 'img.1', parent: null, ts: 1, branch: 0, node: { kind: 'image', path: null, media_type: null, file_name: null, number: 6 } },
      発言('txt.0', '「[Image #1]」の字を消して', 2),
    ])
    markRewindRunning(CARD, undefined, 'op-1', { action: 'restore_code', nodeId: 'img.0' })
    applyRewindOutcome(CARD, outcome({ restored_text: '[Image #1] を例に、ここ[Image #6] を直す' }), 'op-1')
    expect(restore).toHaveBeenLastCalledWith(CARD, '[Image #1] を例に、ここを直す')
    markRewindRunning(CARD, undefined, 'op-2', { action: 'restore_code', nodeId: 'txt.0' })
    applyRewindOutcome(CARD, outcome({ restored_text: '「[Image #1]」の字を消して' }), 'op-2')
    expect(restore).toHaveBeenLastCalledWith(CARD, '「[Image #1]」の字を消して')
    vi.unstubAllGlobals()
  })
})

describe('別の画面が頼んだ巻き戻しの結果を受け取らない', () => {
  it('自分の印と違う結果は、実行中の印も入力欄も動かさない', () => {
    const restore = vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('restored')
    markRewindRunning(CARD, 'もとの文', 'mine')
    applyRewindOutcome(CARD, outcome({ restored_text: '別の文' }), 'theirs')
    expect(restore).not.toHaveBeenCalled()
    expect(getRewindView(CARD).running).toBe(true)
    expect(getRewindView(CARD).outcome).toBeNull()
    applyRewindOutcome(CARD, outcome({ ok: false, message: '別の画面の断り' }), 'theirs')
    expect(getRewindView(CARD).running).toBe(true)
    expect(getRewindView(CARD).outcome).toBeNull()
  })

  it('頼んでいない画面は、印つきの結果も印なしの結果も受け取らない', () => {
    const restore = vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('restored')
    applyRewindOutcome(CARD, outcome({ restored_text: 'もとの文' }), 'theirs')
    applyRewindOutcome(CARD, outcome({ restored_text: 'もとの文' }))
    expect(restore).not.toHaveBeenCalled()
    expect(getRewindView(CARD).outcome).toBeNull()
    expect(getRewindView(CARD).rewoundText).toBe('none')
  })

  it('自分の印の結果は受け取り、入力欄へ戻す', () => {
    const restore = vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('restored')
    markRewindRunning(CARD, undefined, 'mine')
    applyRewindOutcome(CARD, outcome({ restored_text: 'もとの文' }), 'mine')
    expect(restore).toHaveBeenCalledWith(CARD, 'もとの文')
    expect(getRewindView(CARD).running).toBe(false)
  })

  it('印を運ばない古い PC の結果は、頼んで待っている画面だけが受け取る', () => {
    markRewindRunning(CARD, undefined, 'mine')
    applyRewindOutcome(CARD, outcome({ message: '古い PC の結果' }))
    expect(getRewindView(CARD).outcome?.message).toBe('古い PC の結果')
  })

  it('待ち切ったあとに自分の印の結果が遅れて届いても、受け取る', () => {
    markRewindRunning(CARD, undefined, 'mine')
    vi.advanceTimersByTime(REWIND_RESULT_WAIT_MS + 1)
    expect(getRewindView(CARD).outcome?.message).toBe(OUTCOME_LOST_MESSAGE)
    applyRewindOutcome(CARD, outcome({ message: '遅れて終わりました' }), 'mine')
    expect(getRewindView(CARD).outcome?.message).toBe('遅れて終わりました')
  })

  it('始めるまえの断りも、印つきの結果として届き、実行中を解く', () => {
    markRewindRunning(CARD, undefined, 'mine')
    applyRewindOutcome(CARD, outcome({ ok: false, message: 'セッションが見つかりません' }), 'mine')
    expect(getRewindView(CARD).running).toBe(false)
    expect(getRewindView(CARD).outcome?.message).toBe('セッションが見つかりません')
  })
})

function treeNode(id: string, inner: Node, ts: number): TreeNode {
  return { id, parent: null, node: inner, ts, branch: 0 }
}

function humanNode(id: string, text: string, ts: number, supersedes?: string): TreeNode {
  return treeNode(
    id,
    { kind: 'user_message', text, origin: { kind: 'human' }, ...(supersedes ? { supersedes } : {}) },
    ts,
  )
}

describe('同じ本文の発言を続けて巻き戻すとき', () => {
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0)
      return 0
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const seed = () =>
    appendNodes(CARD, [
      humanNode('u1.0', '同じお願いを何度もします', 1),
      treeNode('a1.0', { kind: 'assistant_text', text: '返事' }, 2),
      humanNode('u2.0', '同じお願いを何度もします', 3),
      treeNode('a2.0', { kind: 'assistant_text', text: '返事' }, 4),
    ])

  it('会話を戻せたら、次の発言が届く前でも、戻した発言と後ろの発言を巻き戻しの対象から外す', () => {
    seed()
    expect([...getRewindTargets(CARD).keys()]).toEqual(['u1.0', 'u2.0'])
    markRewindRunning(CARD, undefined, 'op-1', { action: 'restore_conversation', nodeId: 'u2.0' })
    applyRewindOutcome(CARD, outcome(), 'op-1')
    expect([...getRewindTargets(CARD).keys()]).toEqual(['u1.0'])
    expect(getRewindTargets(CARD).get('u1.0')?.target.same_text_after).toBe(0)
  })

  it('会話もコードも戻す場合も外す', () => {
    seed()
    markRewindRunning(CARD, undefined, 'op-1', { action: 'restore_both', nodeId: 'u1.0' })
    applyRewindOutcome(CARD, outcome(), 'op-1')
    expect([...getRewindTargets(CARD).keys()]).toEqual([])
  })

  it('コードだけを戻したときは、会話が残るので外さない', () => {
    seed()
    markRewindRunning(CARD, undefined, 'op-1', { action: 'restore_code', nodeId: 'u2.0' })
    applyRewindOutcome(CARD, outcome(), 'op-1')
    expect([...getRewindTargets(CARD).keys()]).toEqual(['u1.0', 'u2.0'])
  })

  it('失敗したときは外さない', () => {
    seed()
    markRewindRunning(CARD, undefined, 'op-1', { action: 'restore_conversation', nodeId: 'u2.0' })
    applyRewindOutcome(CARD, outcome({ ok: false }), 'op-1')
    expect([...getRewindTargets(CARD).keys()]).toEqual(['u1.0', 'u2.0'])
  })

  it('新しい発言が届いたら、外した判定をやめて、実際の枝の判定に従う', () => {
    seed()
    markRewindRunning(CARD, undefined, 'op-1', { action: 'restore_conversation', nodeId: 'u2.0' })
    applyRewindOutcome(CARD, outcome(), 'op-1')
    appendNodes(CARD, [humanNode('u3.0', '言い直しです', 5, 'u2.0')])
    const keys = [...getRewindTargets(CARD).keys()]
    expect(keys).toContain('u1.0')
    expect(keys).toContain('u3.0')
    expect(keys).not.toContain('u2.0')
  })
})

describe('入力欄が使用中のときにコピーする本文', () => {
  it('入力欄へ戻す本文と同じ、照合して直した本文を結果に持たせる（折り返しの改行を混ぜない）', () => {
    vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('in_use')
    markRewindRunning(CARD, 'もとの文　つづき（Bash は使わない）')
    applyRewindOutcome(CARD, outcome({ restored_text: 'もとの文　つづき（Bash\nは使わない）' }))
    const view = getRewindView(CARD)
    expect(view.rewoundText).toBe('kept')
    expect(view.outcome?.restored_text).toBe('もとの文　つづき（Bash は使わない）')
  })
})
