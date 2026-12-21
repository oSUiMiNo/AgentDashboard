import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as bridge from '@/lib/composerBridge'
import {
  SCREEN_RELAY_STATUS_LABEL,
  type PendingPrompt,
  type RewindOutcome,
  type ScreenRelay,
  type SessionMeta,
} from '@/lib/protocol'
import {
  applySessionSnapshot,
  clearSessions,
  patchSessionPrompt,
  patchSessionRelay,
} from '@/stores/sessions'
import {
  applyRewindOutcome,
  dismissRewindOutcome,
  markRewindRunning,
  resetRewindViews,
} from '@/stores/rewind'
import { useWsStore } from '@/stores/ws'
import { OUTCOME_AUTO_CLOSE_MS, ScreenRelayDock } from './ScreenRelayDock'

const CARD = '11111111-2222-3333-4444-555555555555'

function baseMeta(): SessionMeta {
  return {
    card_id: CARD,
    project: { host: 'local', cwd: '/work/p', name: 'p' },
    claude_session_id: null,
    resumed_from: null,
    permission_mode: null,
    model: null,
    model_label: null,
    model_requested: null,
    status: { kind: 'waiting_input' },
    subagent_active: 0,
    last_activity_at: 1_700_000_000_000,
    last_assistant_message: null,
    created_at: 1_700_000_000_000,
    hooks_seen: true,
    agent_id: null,
    agent_connected: true,
    account: null,
    toml_account: null,
    session_title: null,
    position: 0,
    nickname: null,
    branched_from: null,
    context_usage: null,
    rate_limits: null,
    cost: null,
  } as unknown as SessionMeta
}

const relay: ScreenRelay = {
  text: '  Do you trust this folder?\n  ❯ 1. Yes\n    2. No',
  requested_at: 1,
}

const permission: PendingPrompt = {
  request_id: 'r1',
  kind: 'permission',
  tool_name: 'Bash',
  tool_input: { command: 'ls' },
  suggestions: [],
  requested_at: 1,
}

function outcome(extra: Partial<RewindOutcome> = {}): RewindOutcome {
  return { ok: true, message: '巻き戻しました', restored_text: null, stopped_screen: null, ...extra }
}

function deliver(result: RewindOutcome) {
  markRewindRunning(CARD)
  applyRewindOutcome(CARD, result)
}

let keys: ReturnType<typeof vi.fn<(cardId: string, key: string, requestedAt: number) => boolean>>

beforeEach(() => {
  act(() => applySessionSnapshot([baseMeta()]))
  keys = vi.fn(() => true)
  useWsStore.setState({ relayKey: keys })
})

afterEach(() => {
  clearSessions()
  resetRewindViews()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('画面の中継の台', () => {
  it('中継が無いときは何も描かない', () => {
    render(<ScreenRelayDock cardId={CARD} />)
    expect(screen.queryByTestId('screen-relay')).toBeNull()
  })

  it('中継が届くと、画面の文字を等幅でそのまま見せ、消える向きの便で消える', async () => {
    render(<ScreenRelayDock cardId={CARD} />)
    act(() => patchSessionRelay(CARD, relay))
    const panel = await screen.findByTestId('screen-relay')
    expect(within(panel).getByTestId('relay-title')).toHaveTextContent('ターミナルが選択を待っています')
    const text = within(panel).getByTestId('relay-screen')
    expect(text.textContent).toBe(relay.text)
    expect(text.tagName).toBe('PRE')
    act(() => patchSessionRelay(CARD, null))
    await waitFor(() => expect(screen.queryByTestId('screen-relay')).toBeNull())
  })

  it('キーは 矢印4つ・Tab・Enter・Esc と 1〜9 が、同じ種類の面で並ぶ', async () => {
    render(<ScreenRelayDock cardId={CARD} />)
    act(() => patchSessionRelay(CARD, relay))
    await screen.findByTestId('screen-relay')
    const control = within(screen.getByTestId('relay-keys-control')).getAllByTestId('relay-key')
    const digits = within(screen.getByTestId('relay-keys-digit')).getAllByTestId('relay-key')
    expect(control.map((button) => button.dataset.key)).toEqual([
      'up',
      'down',
      'left',
      'right',
      'tab',
      'enter',
      'esc',
    ])
    expect(digits.map((button) => button.dataset.key)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9'])
    const classes = new Set([...control, ...digits].map((button) => button.className))
    expect(classes.size, '同格のキーは同じ見た目の面').toBe(1)
  })

  it('番号が無い選択や履歴の番号だけでは数字キーを出さず、画面が変わるたびに判定する', async () => {
    render(<ScreenRelayDock cardId={CARD} />)
    for (const [text, count] of [
      ['Trust this folder?\n ❯ Yes, proceed\n   No, exit', 7],
      ['1. 確認\n2. 修正\nRewind\n ❯ 12:34 発言', 7],
      [' ファイル v1.2.3\n 1.5秒\n 12. 何か', 7],
      ['  1) 続ける\n  2) やめる', 16],
      ['  ❯ [1] 続ける', 16],
      ['  ❯ いいえ', 7],
    ] as const) {
      act(() => patchSessionRelay(CARD, { ...relay, text }))
      await waitFor(() => expect(screen.getByTestId('relay-screen').textContent).toBe(text))
      expect(screen.getAllByTestId('relay-key')).toHaveLength(count)
    }
    expect(keys).not.toHaveBeenCalled()
  })

  it('押したキーは、意味のまま端末へ送られる', async () => {
    render(<ScreenRelayDock cardId={CARD} />)
    act(() => patchSessionRelay(CARD, relay))
    await screen.findByTestId('screen-relay')
    for (const key of ['up', 'tab', 'enter', 'esc', '2']) {
      fireEvent.click(document.querySelector(`[data-testid="relay-key"][data-key="${key}"]`)!)
    }
    expect(keys.mock.calls).toEqual([
      [CARD, 'up', relay.requested_at],
      [CARD, 'tab', relay.requested_at],
      [CARD, 'enter', relay.requested_at],
      [CARD, 'esc', relay.requested_at],
      [CARD, '2', relay.requested_at],
    ])
  })

  it('消えかけの中継では、キーを押せない見た目にして押しても送らず、戻れば押せる', async () => {
    render(<ScreenRelayDock cardId={CARD} />)
    act(() => patchSessionRelay(CARD, { ...relay, fading: true }))
    const panel = await screen.findByTestId('screen-relay')
    expect(panel).toHaveAttribute('data-fading', 'true')
    const buttons = screen.getAllByTestId('relay-key')
    expect(buttons.every((button) => (button as HTMLButtonElement).disabled)).toBe(true)
    fireEvent.click(buttons[0])
    expect(keys).not.toHaveBeenCalled()
    expect(panel).toHaveTextContent('キーは押せません')
    act(() => patchSessionRelay(CARD, { ...relay, fading: false }))
    await waitFor(() => expect(screen.getAllByTestId('relay-key')[0]).toBeEnabled())
    fireEvent.click(screen.getAllByTestId('relay-key')[0])
    expect(keys).toHaveBeenCalledWith(CARD, 'up', relay.requested_at)
  })

  it('長い中継では、選んでいる行（❯）を見える所へ運び、カーソルが動くたびに追う', async () => {
    const rectOf = (top: number, bottom: number) =>
      ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect
    const longText = (cursor: number) =>
      Array.from({ length: 30 }, (_, index) => `${index === cursor ? ' ❯' : '  '} ${index + 1}. 選択肢`).join('\n')
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'relay-cursor-line') {
        return rectOf(400, 420)
      }
      if (this.dataset.edgeFade !== undefined) {
        return rectOf(0, 100)
      }
      return rectOf(0, 0)
    })
    render(<ScreenRelayDock cardId={CARD} />)
    act(() => patchSessionRelay(CARD, { ...relay, text: longText(25) }))
    const scroller = (await screen.findByTestId('relay-screen')).parentElement!
    await waitFor(() => expect(scroller.scrollTop).toBe(320))
    expect(screen.getByTestId('relay-cursor-line')).toHaveTextContent('26. 選択肢')
    scroller.scrollTop = 0
    act(() => patchSessionRelay(CARD, { ...relay, text: longText(26) }))
    await waitFor(() => expect(scroller.scrollTop).toBe(320))
    expect(screen.getByTestId('relay-cursor-line')).toHaveTextContent('27. 選択肢')
  })

  it('❯ が無い中継は、そのまま全文を出す（運ぶ行が無い）', async () => {
    render(<ScreenRelayDock cardId={CARD} />)
    act(() => patchSessionRelay(CARD, { ...relay, text: '  1) 続ける\n  2) やめる' }))
    expect((await screen.findByTestId('relay-screen')).textContent).toBe('  1) 続ける\n  2) やめる')
    expect(screen.queryByTestId('relay-cursor-line')).toBeNull()
  })

  it('カーソルが › や > のときも、選んでいる行を見分けて数字キーを出す。字下げの無い > の行は入力として扱う', async () => {
    render(<ScreenRelayDock cardId={CARD} />)
    for (const [text, line, digits] of [
      ['  Trust this folder?\n  › 1. Yes\n    2. No', '› 1. Yes', true],
      ['  Trust this folder?\n  > 1. Yes\n    2. No', '> 1. Yes', true],
      ['  Pick one\n  › はい\n    いいえ', '› はい', false],
      ['  Pick one\n    1. Yes\n    2. No\n> 入力中の文', null, true],
    ] as const) {
      act(() => patchSessionRelay(CARD, { ...relay, text }))
      await waitFor(() => expect(screen.getByTestId('relay-screen').textContent).toBe(text))
      if (line === null) {
        expect(screen.queryByTestId('relay-cursor-line')).toBeNull()
      } else {
        expect(screen.getByTestId('relay-cursor-line').textContent?.trim()).toBe(line)
      }
      expect(screen.queryByTestId('relay-keys-digit') !== null, text).toBe(digits)
    }
  })

  it('選んでいる行が分からない中継は、ダイアログのある末尾を見せる', async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(480)
    render(<ScreenRelayDock cardId={CARD} />)
    const longText = Array.from({ length: 30 }, (_, index) => `  行 ${index + 1}`).join('\n')
    act(() => patchSessionRelay(CARD, { ...relay, text: longText }))
    const scroller = (await screen.findByTestId('relay-screen')).parentElement!
    await waitFor(() => expect(scroller.scrollTop).toBe(480))
    expect(screen.queryByTestId('relay-cursor-line')).toBeNull()
  })

  it('応答の台の待ちがあるあいだは、中継を出さない（応答の台が優先）', async () => {
    render(<ScreenRelayDock cardId={CARD} />)
    act(() => patchSessionRelay(CARD, relay))
    await screen.findByTestId('screen-relay')
    act(() => patchSessionPrompt(CARD, permission))
    await waitFor(() => expect(screen.queryByTestId('screen-relay')).toBeNull())
    act(() => patchSessionPrompt(CARD, null))
    await screen.findByTestId('screen-relay')
  })
})

describe('巻き戻しの実行中・結果', () => {
  it('実行中は「巻き戻しています…」を出し、結果が届くと外れる', async () => {
    render(<ScreenRelayDock cardId={CARD} />)
    act(() => markRewindRunning(CARD))
    expect(await screen.findByTestId('rewind-running')).toHaveTextContent('巻き戻しています…')
    act(() => deliver(outcome()))
    await waitFor(() => expect(screen.queryByTestId('rewind-running')).toBeNull())
    expect(screen.getByTestId('rewind-outcome-message')).toHaveTextContent('巻き戻しました')
  })

  it('成功の知らせは、閉じるか、しばらくたつと消える', async () => {
    vi.useFakeTimers()
    render(<ScreenRelayDock cardId={CARD} />)
    act(() => deliver(outcome()))
    expect(screen.getByTestId('rewind-outcome')).toBeInTheDocument()
    act(() => {
      vi.advanceTimersByTime(OUTCOME_AUTO_CLOSE_MS + 10)
    })
    expect(screen.queryByTestId('rewind-outcome')).toBeNull()
    act(() => deliver(outcome()))
    fireEvent.click(screen.getByTestId('rewind-outcome-close'))
    expect(screen.queryByTestId('rewind-outcome')).toBeNull()
  })

  it('入力欄へ戻せたときは、そう書き、使用中の注意は出さない', () => {
    vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('restored')
    render(<ScreenRelayDock cardId={CARD} />)
    act(() => deliver(outcome({ restored_text: 'もとの文' })))
    expect(screen.getByTestId('rewind-outcome')).toHaveTextContent('この発言を、入力欄へ戻しました')
    expect(screen.queryByTestId('rewind-kept-note')).toBeNull()
  })

  it('入力欄が使用中で戻せなかったときは、そう書き、本文を写す口を出す（自動では消えない）', () => {
    vi.useFakeTimers()
    vi.spyOn(bridge, 'requestRewoundTextRestore').mockReturnValue('in_use')
    render(<ScreenRelayDock cardId={CARD} />)
    act(() => deliver(outcome({ restored_text: 'もとの文' })))
    expect(screen.getByTestId('rewind-kept-note')).toHaveTextContent('入力欄は使用中なので、戻していません')
    expect(screen.getByTestId('rewind-copy-text')).toBeInTheDocument()
    act(() => {
      vi.advanceTimersByTime(OUTCOME_AUTO_CLOSE_MS * 2)
    })
    expect(screen.getByTestId('rewind-kept-note')).toBeInTheDocument()
  })

  it('失敗して画面を持って止まったときは、止めた時点の記録として見せる。キーは送れず、見出しも「選択待ち」ではない', async () => {
    render(<ScreenRelayDock cardId={CARD} />)
    act(() =>
      deliver(
        outcome({ ok: false, message: '想定と違う画面だったので止めました', stopped_screen: '  Rewind\n  ❯ 1. 何か' }),
      ),
    )
    const panel = await screen.findByTestId('screen-relay-stopped')
    expect(within(panel).getByTestId('relay-screen').textContent).toBe('  Rewind\n  ❯ 1. 何か')
    expect(within(panel).getByTestId('relay-note')).toHaveTextContent('想定と違う画面だったので止めました')
    expect(within(panel).queryAllByTestId('relay-key')).toHaveLength(0)
    expect(within(panel).queryByRole('button', { name: 'Escキーを送る' })).toBeNull()
    expect(within(panel).getByTestId('relay-record-note')).toHaveTextContent('操作できません')
    expect(within(panel).getByTestId('relay-record-note')).not.toHaveTextContent('入力待ちに戻')
    expect(within(panel).getByTestId('relay-record-note')).toHaveTextContent('いまの状態はターミナルで見てください')
    expect(panel).not.toHaveTextContent(SCREEN_RELAY_STATUS_LABEL)
    expect(panel).toHaveTextContent('止めた時点の画面')
    expect(keys).not.toHaveBeenCalled()
    fireEvent.click(within(panel).getByTestId('relay-close'))
    expect(screen.queryByTestId('screen-relay-stopped')).toBeNull()
    dismissRewindOutcome(CARD)
  })

  it('止めた時点の記録は、新しい応答の台の待ちが届くと外れ、応答の台の見出しを押し下げない', async () => {
    render(<ScreenRelayDock cardId={CARD} />)
    act(() =>
      deliver(outcome({ ok: false, message: '止めました', stopped_screen: '  Rewind\n  ❯ 1. 何か' })),
    )
    await screen.findByTestId('screen-relay-stopped')
    act(() => patchSessionPrompt(CARD, permission))
    await waitFor(() => expect(screen.queryByTestId('screen-relay-stopped')).toBeNull())
    expect(screen.queryByTestId('rewind-outcome')).toBeNull()
    act(() => patchSessionPrompt(CARD, null))
    expect(screen.queryByTestId('screen-relay-stopped')).toBeNull()
  })

  it('止めた時点の記録は、新しい中継が届くと外れ、台は中継だけになる', async () => {
    render(<ScreenRelayDock cardId={CARD} />)
    act(() => deliver(outcome({ ok: false, message: '止めました', stopped_screen: '前の画面' })))
    await screen.findByTestId('screen-relay-stopped')
    act(() => patchSessionRelay(CARD, relay))
    await screen.findByTestId('screen-relay')
    expect(screen.queryByTestId('screen-relay-stopped')).toBeNull()
    act(() => patchSessionRelay(CARD, null))
    expect(screen.queryByTestId('screen-relay-stopped')).toBeNull()
  })

  it('失敗で画面が無ければ、説明だけの知らせを出す', () => {
    render(<ScreenRelayDock cardId={CARD} />)
    act(() => deliver(outcome({ ok: false, message: 'うまくいきませんでした' })))
    expect(screen.getByTestId('rewind-outcome-message')).toHaveTextContent('うまくいきませんでした')
    expect(screen.queryByTestId('screen-relay-stopped')).toBeNull()
  })

  it('失敗のあとに生きた中継が出ているときは、台は1つ（中継）で、失敗の説明を添える', async () => {
    render(<ScreenRelayDock cardId={CARD} />)
    act(() => patchSessionRelay(CARD, relay))
    act(() => deliver(outcome({ ok: false, message: '止めました', stopped_screen: '同じ画面' })))
    await screen.findByTestId('screen-relay')
    expect(screen.queryByTestId('screen-relay-stopped')).toBeNull()
    expect(screen.getByTestId('relay-note')).toHaveTextContent('止めました')
  })
})
