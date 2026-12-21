import { describe, expect, it } from 'vitest'
import {
  SCREEN_RELAY_STATUS_LABEL,
  effectiveStatus,
  statusLabelOf,
  type ClientMessage,
  type PendingPrompt,
  type RewindOutcome,
  type ScreenRelay,
  type ServerMessage,
  type SessionMeta,
  type SessionStatus,
} from './protocol'

const CARD_ID = '11111111-2222-3333-4444-555555555555'

function metaWith(
  status: SessionStatus,
  extra: Partial<Pick<SessionMeta, 'pending_prompt' | 'screen_relay'>> = {},
): Pick<SessionMeta, 'status' | 'pending_prompt' | 'screen_relay'> {
  return { status, ...extra }
}

const relay: ScreenRelay = { text: '  Select a thing\n  ❯ 1. 一つ目', requested_at: 1766200000000 }

describe('画面の中継・巻き戻しの線の形', () => {
  it('screen_relay の便は text と requested_at を運び、消えた向きは null で届く', () => {
    const shown = JSON.parse(
      `{"t":"screen_relay","card_id":"${CARD_ID}","relay":{"text":"画面の末尾","requested_at":1766200000000}}`,
    ) as ServerMessage
    expect(shown.t === 'screen_relay' && shown.relay).toEqual({
      text: '画面の末尾',
      requested_at: 1766200000000,
    })
    const gone = JSON.parse(`{"t":"screen_relay","card_id":"${CARD_ID}","relay":null}`) as ServerMessage
    expect(gone.t === 'screen_relay' && gone.relay).toBeNull()
  })

  it('SessionMeta は screen_relay を運び、欄が無いことも許す', () => {
    const withRelay = JSON.parse(
      `{"card_id":"${CARD_ID}","screen_relay":{"text":"x","requested_at":1}}`,
    ) as Partial<SessionMeta>
    expect(withRelay.screen_relay?.text).toBe('x')
    const without = JSON.parse(`{"card_id":"${CARD_ID}"}`) as Partial<SessionMeta>
    expect(without.screen_relay).toBeUndefined()
  })

  it('rewind_outcome の便は成功も失敗も同じ形で届く', () => {
    const ok = JSON.parse(
      `{"t":"rewind_outcome","card_id":"${CARD_ID}","outcome":{"ok":true,"message":"戻しました","restored_text":"もとの文","stopped_screen":null}}`,
    ) as ServerMessage
    expect(ok.t === 'rewind_outcome' && ok.outcome).toEqual<RewindOutcome>({
      ok: true,
      message: '戻しました',
      restored_text: 'もとの文',
      stopped_screen: null,
    })
    const stopped = JSON.parse(
      `{"t":"rewind_outcome","card_id":"${CARD_ID}","outcome":{"ok":false,"message":"止めました","restored_text":null,"stopped_screen":"画面"}}`,
    ) as ServerMessage
    expect(stopped.t === 'rewind_outcome' && stopped.outcome.stopped_screen).toBe('画面')
  })

  it('rewind は target と action を運ぶ（5つの action）', () => {
    const actions = [
      'restore_both',
      'restore_conversation',
      'restore_code',
      'summarize_from',
      'summarize_up_to',
    ] as const
    for (const action of actions) {
      const message: ClientMessage = {
        t: 'rewind',
        card_id: CARD_ID,
        target: { nth_from_latest: 2, text_head: '先頭', same_text_after: 1 },
        action,
        op: '9d2b8e0c-0000-4000-8000-000000000001',
      }
      expect(JSON.parse(JSON.stringify(message))).toEqual({
        t: 'rewind',
        card_id: CARD_ID,
        target: { nth_from_latest: 2, text_head: '先頭', same_text_after: 1 },
        action,
        op: '9d2b8e0c-0000-4000-8000-000000000001',
      })
    }
  })
})

describe('画面の中継のあいだの状態', () => {
  const working: SessionStatus = { kind: 'working' }
  const prompt = { kind: 'permission' } as PendingPrompt

  it('中継があると、言葉は「選択待ち」になり、色・動きは回答待ちの系統へ寄る', () => {
    expect(statusLabelOf(metaWith(working, { screen_relay: relay }))).toBe(SCREEN_RELAY_STATUS_LABEL)
    expect(SCREEN_RELAY_STATUS_LABEL).toBe('選択待ち')
    expect(effectiveStatus(metaWith(working, { screen_relay: relay }))).toEqual({
      kind: 'waiting_permission',
    })
  })

  it('応答の台の待ちがあれば、そちらの言葉が先', () => {
    expect(statusLabelOf(metaWith(working, { pending_prompt: prompt, screen_relay: relay }))).toBe(
      '許可待ち',
    )
  })

  it('中継が null や欄なしなら、今までの言葉のまま', () => {
    expect(statusLabelOf(metaWith(working, { screen_relay: null }))).toBe(
      statusLabelOf(metaWith(working)),
    )
    expect(effectiveStatus(metaWith(working))).toEqual(working)
  })

  it('終わったカードに中継が残っていても、読ませるのは「終わった」', () => {
    const ended: SessionStatus = { kind: 'ended', ok: true } as SessionStatus
    expect(statusLabelOf(metaWith(ended, { screen_relay: relay }))).not.toBe(SCREEN_RELAY_STATUS_LABEL)
    expect(effectiveStatus(metaWith(ended, { screen_relay: relay }))).toEqual(ended)
  })
})
