import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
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
  setCardError,
} from '@/stores/sessions'
import {
  applyRewindOutcome,
  dismissRewindOutcome,
  markRewindRunning,
  resetRewindViews,
} from '@/stores/rewind'
import { useWsStore } from '@/stores/ws'
import { forgetAsks, noteCommand } from '@/lib/relayAsk'
import { pickOf } from '@/lib/relayScreen'
import {
  OUTCOME_AUTO_CLOSE_MS,
  PICK_WAIT_MS,
  RELAY_FOCUS_HINT,
  RELAY_PICK_UNCONFIRMED,
  ScreenRelayDock,
} from './ScreenRelayDock'

const touch = vi.hoisted(() => ({ value: false }))
vi.mock('@/lib/pointer', async (original) => ({
  ...(await original<typeof import('@/lib/pointer')>()),
  useCoarsePointer: () => touch.value,
}))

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
  forgetAsks()
  noteCommand(CARD, '/model')
})

afterEach(() => {
  touch.value = false
  clearSessions()
  resetRewindViews()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const fixture = (name: string) => readFileSync(resolve(__dirname, '../../../../fixtures', name), 'utf8')
const placed = (text: string, word: string) => {
  const at = text.split('\n').findIndex((line) => line.includes(word))
  return `pick@${at}:${pickOf(text.split('\n')[at])}`
}
const MODEL = fixture('v2.1.354/screens/select-model.txt')
const model: ScreenRelay = { text: MODEL, requested_at: 7, rev: 1 }
const rows = () => screen.getAllByTestId('relay-option')
const row = (name: string) => rows().find((one) => one.querySelector('.relay-name')?.textContent?.startsWith(name))!
const sent = () => keys.mock.calls.map((call) => call[1])
const keyButton = (key: string) => document.querySelector<HTMLButtonElement>(`[data-testid="relay-key"][data-key="${key}"]`)

async function show(next: ScreenRelay) {
  render(<ScreenRelayDock cardId={CARD} />)
  act(() => patchSessionRelay(CARD, next))
  return screen.findByTestId('screen-relay')
}

function press(key: string, extra: Partial<KeyboardEventInit> & { keyCode?: number } = {}) {
  return fireEvent.keyDown(screen.getByTestId('relay-input'), { key, ...extra })
}

describe('画面の中継の台', () => {
  it('中継が無いときは何も描かず、消える向きの便で消える', async () => {
    render(<ScreenRelayDock cardId={CARD} />)
    expect(screen.queryByTestId('screen-relay')).toBeNull()
    act(() => patchSessionRelay(CARD, model))
    await screen.findByTestId('screen-relay')
    act(() => patchSessionRelay(CARD, null))
    await waitFor(() => expect(screen.queryByTestId('screen-relay')).toBeNull())
  })

  it('/model は題・説明・選択肢・残りの件数・調整・操作に組み立て、端末の文字は貼らない', async () => {
    const panel = await show(model)
    expect(within(panel).getByTestId('relay-title')).toHaveTextContent('Select model')
    expect(within(panel).getByTestId('relay-prose')).toHaveTextContent('Your pick is the default')
    expect(rows()).toHaveLength(10)
    expect(row('Haiku')).toHaveAttribute('aria-checked', 'true')
    expect(within(row('Haiku')).getByTestId('relay-current')).toHaveTextContent('いまの値')
    expect(within(row('Haiku')).getByTestId('relay-confirm-hint')).toHaveTextContent('Enter で決定')
    expect(screen.getByTestId('relay-more-below')).toHaveTextContent('下にあと4件')
    expect(screen.getByTestId('relay-adjust')).toHaveTextContent('Medium effort (default)')
    expect([...panel.querySelectorAll('[data-testid="relay-actions"] [data-key]')].map((one) => (one as HTMLElement).dataset.key)).toEqual(['enter', 'text:s', 'esc'])
    expect(keyButton('text:s')).toHaveTextContent('この会話だけで使う')
    expect(within(panel).queryByTestId('relay-screen')).toBeNull()
    expect(panel).not.toHaveTextContent('Claude Code v2.1.354')
  })

  it('行を押すと pick を送って印を先に移し、届いたら確かな印になる。選ばれた行をもう一度押すと決定', async () => {
    await show(model)
    fireEvent.click(row('Sonnet'))
    expect(sent()).toEqual([placed(MODEL, '4.  Sonnet')])
    expect(row('Sonnet')).toHaveAttribute('data-pending', 'true')
    expect(row('Haiku')).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(row('Sonnet'))
    expect(sent()).toHaveLength(1)
    const moved = MODEL.replace('    4.  Sonnet ', '  ❯ 4.  Sonnet ').replace('  ❯ 5.  Haiku', '    5.  Haiku')
    act(() => patchSessionRelay(CARD, { ...model, text: moved, rev: 2 }))
    await waitFor(() => expect(row('Sonnet')).toHaveAttribute('data-pending', 'false'))
    expect(row('Sonnet')).toHaveAttribute('data-on', 'true')
    expect(row('Sonnet')).toHaveAttribute('data-on', 'true')
    fireEvent.click(row('Sonnet'))
    expect(sent().at(-1)).toBe('enter')
  })

  const 二回で決まる = async (before: string, after: string) => {
    await show(model)
    const at = () => rows().find((one) => one.getAttribute('data-on') === 'true')!
    expect(within(at()).getByTestId('relay-confirm-hint')).toHaveTextContent(before)
    fireEvent.click(at(), { detail: 1 })
    expect(sent()).toEqual([])
    expect(within(at()).getByTestId('relay-confirm-hint')).toHaveTextContent(after)
    fireEvent.click(at(), { detail: 1 })
    expect(sent()).toEqual(['enter'])
  }

  it('はじめから選ばれている行も、1回押しただけでは決まらない', async () => {
    await 二回で決まる('Enter で決定', 'もう一度押すと決定')
  })

  it('指の端末でも、はじめから選ばれている行は、1回押しただけでは決まらない', async () => {
    touch.value = true
    await 二回で決まる('選択中', 'もう一度タップで決定')
  })

  it('カーソルの印が無い番号の画面でも、1回押しただけでは決まらない', async () => {
    await show({ ...model, text: '  Do you trust this folder?\n    1. Yes\n    2. No' })
    fireEvent.click(rows()[1], { detail: 1 })
    expect(sent()).toEqual([])
    expect(within(rows()[1]).getByTestId('relay-confirm-hint')).toHaveTextContent('もう一度押すと決定')
    fireEvent.click(rows()[1], { detail: 1 })
    expect(sent()).toEqual(['2'])
  })

  it('文字の画面でも、カーソルの行は1回押しただけでは決まらず、もう一度押すよう行の右に出す', async () => {
    await show({ ...model, text: fixture('v2.1.354/screens/mcp.txt') })
    const line = () => textLine('sample-gui')
    fireEvent.click(line(), { detail: 1 })
    expect(sent()).toEqual([])
    expect(within(line()).getByTestId('relay-line-hint')).toHaveTextContent('もう一度押すと決定')
    fireEvent.click(line(), { detail: 1 })
    expect(sent()).toEqual(['enter'])
  })

  it('検索欄にカーソルがある /model では、一覧へ移ってから行を選ぶ。文字の操作は押せない', async () => {
    const text = MODEL.replace('use --model.\n', 'use --model.\n\n  ⌕ Search models…\n').replace(
      '  ❯ 5.  Haiku',
      '    5.  Haiku',
    )
    await show({ ...model, text })
    expect(keyButton('text:s')!.disabled).toBe(true)
    fireEvent.click(row('Sonnet'))
    expect(sent()).toEqual(['down', placed(text, '4.  Sonnet')])
    expect(row('Sonnet')).toHaveAttribute('data-pending', 'true')
  })

  it('二度押しの2回目は決定にしない', async () => {
    await show(model)
    fireEvent.click(row('Haiku'), { detail: 2 })
    expect(sent()).toEqual([])
  })

  it('断られたら印を元へ戻し、理由を1行出す', async () => {
    await show(model)
    fireEvent.click(row('Opus'))
    act(() => setCardError(CARD, 'その項目まで動かせませんでした'))
    await waitFor(() => expect(screen.getByTestId('relay-refused')).toHaveTextContent('その項目まで動かせませんでした'))
    expect(row('Haiku')).toHaveAttribute('data-on', 'true')
    expect(row('Opus')).toHaveAttribute('data-on', 'false')
  })

  it('前から出ている断りは、押した行の断りにしない', async () => {
    act(() => setCardError(CARD, '別の失敗'))
    await show(model)
    fireEvent.click(row('Opus'))
    expect(screen.queryByTestId('relay-refused')).toBeNull()
    expect(row('Opus')).toHaveAttribute('data-pending', 'true')
  })

  it('返事が来なければ、しばらくして印を戻す', async () => {
    await show(model)
    vi.useFakeTimers()
    fireEvent.click(row('Opus'))
    act(() => vi.advanceTimersByTime(PICK_WAIT_MS + 10))
    expect(screen.getByTestId('relay-refused')).toHaveTextContent(RELAY_PICK_UNCONFIRMED)
    expect(row('Haiku')).toHaveAttribute('data-on', 'true')
  })

  it('rev の無い古い相手には、差のぶんの矢印を送り、新しいキーの操作は出さない', async () => {
    await show({ text: MODEL, requested_at: 7 })
    expect(keyButton('text:s')).toBeNull()
    fireEvent.click(row('Fable'))
    expect(sent()).toEqual(['up', 'up'])
    press('s')
    press(' ')
    expect(sent()).toEqual(['up', 'up'])
    press('ArrowDown')
    expect(sent()).toEqual(['up', 'up', 'down'])
  })

  it('「下にあと4件」は、見えていない項目までカーソルを送る', async () => {
    await show(model)
    fireEvent.click(screen.getByTestId('relay-more-below'))
    expect(sent()).toEqual(Array(6).fill('down'))
  })

  it('PC では方向キーのボタンを出さない', async () => {
    await show(model)
    expect(screen.queryByTestId('relay-pad')).toBeNull()
    expect(keyButton('up')).toBeNull()
    expect(keyButton('down')).toBeNull()
  })

  const padKeys = () =>
    [...screen.getByTestId('relay-pad').querySelectorAll('[data-key]')].map((one) => (one as HTMLElement).dataset.key)

  const status = {
    ...model,
    text: '  Settings  Status  Config  Usage\n\n  Version: 1\n  Session name: x\n\n  ←/→ to switch · Esc to close',
  }
  const tabbed = () => ({
    ...status,
    styled: status.text.split('\n').map((line, at) =>
      at === 0
        ? [{ t: '  Settings  ' }, { t: 'Status', v: true }, { t: '  Config  Usage' }]
        : [{ t: line }],
    ),
  })

  it('今のタブが分かる画面では、タブを押すと差の数だけ左右を送り、左右の段は出さない', async () => {
    await show(tabbed())
    const tabs = screen.getAllByTestId('relay-tab')
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Status', 'Config', 'Usage'])
    expect(screen.queryByTestId('relay-adjust')).toBeNull()
    fireEvent.click(tabs[0])
    expect(sent()).toEqual([])
    fireEvent.click(tabs[2])
    expect(sent()).toEqual(['right', 'right'])
    expect(tabs[2]).toHaveAttribute('data-pending', 'true')
  })

  it('今のタブが分からない画面では、左右の段を残してタブは押せない', async () => {
    await show(status)
    expect(screen.queryByTestId('relay-tab')).toBeNull()
    expect(screen.getByTestId('relay-adjust')).toHaveTextContent('タブを切り替え')
  })

  it('左右がタブに効かない画面（/config）では、タブを押せる形にしない', async () => {
    const text = '  Settings  Status  Config\n\n  ❯ Theme\n\n  ↓ to navigate · ↑ to switch tabs · Esc to go back'
    await show({
      ...model,
      text,
      styled: text.split('\n').map((line, at) =>
        at === 0 ? [{ t: '  Settings  Status  ' }, { t: 'Config', v: true }] : [{ t: line }],
      ),
    })
    expect(screen.getByTestId('relay-tabs')).toBeInTheDocument()
    expect(screen.queryByTestId('relay-tab')).toBeNull()
  })

  const overflow = () => {
    const body = screen.getByTestId('relay-body')
    Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 200 })
    return body
  }

  it('カーソルの無い画面は先頭から見せ、↑↓と PageDown は台の中を送る', async () => {
    await show(status)
    const body = overflow()
    expect(body.scrollTop).toBe(0)
    fireEvent.keyDown(screen.getByTestId('screen-relay'), { key: 'ArrowDown' })
    expect(body.scrollTop).toBe(40)
    fireEvent.keyDown(screen.getByTestId('screen-relay'), { key: 'PageDown' })
    expect(body.scrollTop).toBe(200)
    expect(sent()).toEqual([])
  })

  it('印の付いた行の一覧（mcp）の行を押すと pick を送る', async () => {
    await show({ ...model, text: fixture('v2.1.354/screens/mcp.txt') })
    fireEvent.click(screen.getAllByTestId('relay-line').find((one) => one.textContent?.includes('plugin:sample-a'))!)
    expect(sent()).toEqual([placed(fixture('v2.1.354/screens/mcp.txt'), 'plugin:sample-a')])
  })

  it('指で触る端末でも、行を押せる画面には矢印と数字の段を出さない', async () => {
    touch.value = true
    await show(model)
    expect(screen.queryByTestId('relay-pad')).toBeNull()
    expect(screen.queryByTestId('relay-focus-hint')).toBeNull()
  })

  it('指で触る端末の、選択肢に読めない画面には矢印4つと Tab を出す', async () => {
    touch.value = true
    await show({ ...model, text: fixture('v2.1.354/screens/settings-config.txt') })
    expect(padKeys()).toEqual(['left', 'up', 'down', 'right', 'tab'])
    fireEvent.click(keyButton('down')!)
    expect(sent()).toEqual(['down'])
  })

  it('effort は段として出し、押した段との差だけ左右を送る。今の段は何も送らない', async () => {
    touch.value = true
    await show({ ...model, text: fixture('v2.1.354/screens/select-effort.txt') })
    const levels = () => screen.getAllByTestId('relay-level')
    expect(levels().map((one) => one.textContent)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(levels()[1]).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('relay-ends')).toHaveTextContent('FasterSmarter')
    expect(screen.queryByTestId('relay-pad')).toBeNull()
    expect(screen.queryByTestId('relay-screen')).toBeNull()
    fireEvent.click(levels()[1])
    expect(sent()).toEqual([])
    fireEvent.click(levels()[3])
    expect(sent()).toEqual(['right', 'right'])
    expect(levels()[3]).toHaveAttribute('data-pending', 'true')
    fireEvent.click(levels()[2])
    expect(sent()).toEqual(['right', 'right', 'left'])
    fireEvent.click(keyButton('tab')!)
    expect(keyButton('tab')).toHaveTextContent('Ultracode を切り替える（いま off）')
    expect(sent().at(-1)).toBe('tab')
  })

  const textLine = (word: string) => screen.getAllByTestId('relay-line').find((one) => one.textContent?.includes(word))!

  it('文字の画面の行を押すと、行の位置を添えた pick を送る', async () => {
    const text = fixture('v2.1.354/screens/settings-config.txt')
    await show({ ...model, text })
    fireEvent.click(textLine('Show tips'))
    expect(sent()).toEqual([placed(text, 'Show tips')])
    expect(textLine('Show tips')).toHaveAttribute('data-pending', 'true')
  })

  it.each([
    ['mcp', 'sample-gui', ['enter']],
    ['settings-config', 'Auto-compact', []],
  ])('%s のカーソルの行をもう一度押すと %j', async (name, word, expected) => {
    await show({ ...model, text: fixture(`v2.1.354/screens/${name}.txt`) })
    fireEvent.click(textLine(word))
    expect(sent()).toEqual(expected)
  })

  it('Space で切り替える文字の画面では、カーソルの行をもう一度押すと space を送る', async () => {
    const text = fixture('v2.1.354/screens/settings-config.txt').replace(
      '↓ to navigate · ↑ to switch tabs · esc to go back',
      '↑/↓ to navigate · space to toggle · / to search · esc to close',
    )
    expect(text).toContain('space to toggle')
    await show({ ...model, text })
    fireEvent.click(textLine('Auto-compact '))
    expect(sent()).toEqual(['space'])
  })

  it('いまの行の印が2つある画面（/memory）は、サーバが断るので行を押せる形にしない', async () => {
    await show({ ...model, text: fixture('v2.1.354/screens/memory.txt') })
    expect(screen.queryByTestId('relay-line')).toBeNull()
    expect(screen.getByTestId('relay-screen')).toHaveTextContent('Open auto-memory folder')
  })

  it('古い相手の文字の画面は、行を押せない', async () => {
    await show({ text: fixture('v2.1.354/screens/memory.txt'), requested_at: 1 })
    expect(screen.queryByTestId('relay-line')).toBeNull()
  })

  it.each([
    ['settings-config', () => screen.getByTestId('relay-search')],
    ['resume', () => screen.getByTestId('relay-search')],
    ['permissions', () => keyButton('text:/')!],
  ])('指の端末でも、%s の検索欄を押すと文字を打つ欄へ焦点が入る', async (name, target) => {
    touch.value = true
    await show({ ...model, text: fixture(`v2.1.354/screens/${name}.txt`) })
    expect(document.activeElement).not.toBe(screen.getByTestId('relay-input'))
    fireEvent.click(target())
    expect(document.activeElement).toBe(screen.getByTestId('relay-input'))
    fireEvent.input(screen.getByTestId('relay-input'), { target: { value: 'a' } })
    expect(sent().at(-1)).toBe('text:a')
  })

  it('キーボードは、押した順にそのまま送る。ブラウザの大事なキーは奪わない', async () => {
    await show(model)
    for (const key of ['ArrowDown', 'ArrowDown', 'Enter', 'Escape', 'Tab', ' ', 's', '3']) {
      expect(press(key), key).toBe(false)
    }
    press('Tab', { shiftKey: true })
    press('a', { ctrlKey: true })
    expect(sent()).toEqual(['down', 'down', 'enter', 'esc', 'tab', 'space', 'text:s', 'text:3', 'shift+tab', 'ctrl+a'])
    keys.mockClear()
    for (const key of ['c', 'r', 't', 'w', 'n', 'd', 'z']) expect(press(key, { ctrlKey: true }), key).toBe(true)
    expect(press('a', { metaKey: true })).toBe(true)
    expect(sent()).toEqual([])
  })

  it('Enter の二度押しは1回だけ送る（次に出た確かめの窓まで決めてしまわない）。間を空ければ送る', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(10_000)
    await show(model)
    press('Enter')
    now.mockReturnValue(10_200)
    act(() => patchSessionRelay(CARD, { ...model, text: model.text.replace('Select model', 'Switch model?'), rev: 2 }))
    press('Enter')
    expect(sent()).toEqual(['enter'])
    now.mockReturnValue(10_400)
    press('Enter')
    expect(sent()).toEqual(['enter', 'enter'])
    now.mockRestore()
  })

  it('変換中は送らず、確定した文字を text: で送る', async () => {
    await show(model)
    const input = screen.getByTestId('relay-input')
    press('Enter', { keyCode: 229 })
    press('a', { isComposing: true })
    fireEvent.compositionEnd(input, { data: '検索' })
    expect(sent()).toEqual(['text:検索'])
  })

  it('面を押すと焦点が入り、焦点が無いあいだだけ案内を出す', async () => {
    const panel = await show(model)
    screen.getByTestId('relay-input').blur()
    fireEvent.blur(screen.getByTestId('relay-input'))
    expect(screen.getByTestId('relay-focus-hint')).toHaveTextContent(RELAY_FOCUS_HINT)
    fireEvent.click(within(panel).getByTestId('relay-title'))
    expect(document.activeElement).toBe(screen.getByTestId('relay-input'))
    expect(screen.queryByTestId('relay-focus-hint')).toBeNull()
    expect(panel).toHaveAttribute('data-keys', 'true')
  })

  it('消えかけの中継では、行もキーも押せず、何も送らない', async () => {
    const panel = await show({ ...model, fading: true })
    expect(panel).toHaveAttribute('data-fading', 'true')
    expect(rows().every((one) => (one as HTMLButtonElement).disabled)).toBe(true)
    expect([...panel.querySelectorAll('[data-testid="relay-key"]')].every((one) => (one as HTMLButtonElement).disabled)).toBe(true)
    press('Enter')
    expect(sent()).toEqual([])
    expect(screen.queryByTestId('relay-fading-note')).toBeNull()
    expect(await screen.findByTestId('relay-fading-note')).toHaveTextContent('キーは押せません')
  })

  it('複数選択は、選ばれた行をもう一度押すと切り替え（決定はしない）', async () => {
    await show({ ...model, text: fixture('v2.1.232/screens/multi-select.txt') })
    expect(rows().map((one) => one.getAttribute('role'))).toEqual(['checkbox', 'checkbox'])
    fireEvent.click(rows()[0])
    expect(sent()).toEqual(['space'])
  })

  it('選択肢として読めない画面は、色を運んだ等幅の文字で出し、操作は付ける', async () => {
    const text = '▔▔▔▔▔▔▔▔▔▔▔▔\n  Effort\n\n  low  medium\n\n  ←/→ to adjust · enter to save · esc to cancel'
    const styled = text.split('\n').map((line) => (line === '  low  medium' ? [{ t: '  ' }, { t: 'low', fg: '2', b: true }, { t: '  medium' }] : [{ t: line }]))
    const panel = await show({ text, styled, requested_at: 1, rev: 1 })
    const mono = within(panel).getByTestId('relay-screen')
    expect(mono.tagName).toBe('PRE')
    expect(mono.textContent).toBe('low  medium')
    const low = within(mono).getByText('low')
    expect(low.style.color).toBe('var(--relay-ansi-2)')
    expect(low.style.fontWeight).toBe('700')
    fireEvent.click(keyButton('right')!)
    fireEvent.click(keyButton('enter')!)
    expect(sent()).toEqual(['right', 'enter'])
  })

  it('タブの行は、色から今のタブが分かるときだけタブの部品にする', async () => {
    const text = '  Settings  Status   Config\n\n  値\n\n  esc to close'
    const styled = [[{ t: '  Settings  Status   ' }, { t: 'Config', v: true }], [{ t: '' }], [{ t: '  値' }], [{ t: '' }], [{ t: '  esc to close' }]]
    await show({ text, styled, requested_at: 1, rev: 1 })
    expect(within(screen.getByTestId('relay-tabs')).getByText('Config').closest('li')).toHaveAttribute('aria-current', 'page')
    act(() => patchSessionRelay(CARD, { text, requested_at: 1 }))
    await waitFor(() => expect(screen.queryByTestId('relay-tabs')).toBeNull())
    expect(screen.getAllByTestId('relay-screen')[0].textContent).toContain('Status   Config')
  })

  it('長い一覧では、選んでいる行を見える所へ運び、カーソルが動くたびに追う', async () => {
    const rectOf = (top: number, bottom: number) =>
      ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect
    const longText = (cursor: number) =>
      Array.from({ length: 30 }, (_, index) => `${index === cursor ? ' ❯' : '  '} ${index + 1}. 選択肢`).join('\n')
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.scrollTarget !== undefined) return rectOf(400, 420)
      if (this.dataset.testid === 'relay-body') return rectOf(0, 100)
      return rectOf(0, 0)
    })
    await show({ ...model, text: longText(25) })
    const scroller = screen.getByTestId('relay-body')
    await waitFor(() => expect(scroller.scrollTop).toBe(340))
    scroller.scrollTop = 0
    act(() => patchSessionRelay(CARD, { ...model, text: longText(26) }))
    await waitFor(() => expect(scroller.scrollTop).toBe(340))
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

describe('台への焦点', () => {
  function Session({ draft = '' }: { draft?: string }) {
    return (
      <>
        <div data-testid="session-view">
          <div data-testid="transcript-tree" tabIndex={0}>本文</div>
          <div data-testid="input-dock">
            <ScreenRelayDock cardId={CARD} />
            <textarea data-testid="composer-input" defaultValue={draft} />
          </div>
          <input data-testid="other-field" />
        </div>
        <input data-testid="outside" />
      </>
    )
  }
  const arrive = async () => {
    act(() => patchSessionRelay(CARD, model))
    await screen.findByTestId('screen-relay')
  }
  const leave = async () => {
    act(() => patchSessionRelay(CARD, null))
    await waitFor(() => expect(screen.queryByTestId('screen-relay')).toBeNull())
  }

  it('入力欄が空で、焦点が入力欄にあれば台へ移し、消えたら入力欄へ返す', async () => {
    render(<Session />)
    screen.getByTestId('composer-input').focus()
    await arrive()
    expect(document.activeElement).toBe(screen.getByTestId('relay-input'))
    await leave()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('composer-input')))
  })

  it('自分で開いたのではない選択画面は、空の入力欄からも焦点を奪わず、押せば選べると案内する', async () => {
    forgetAsks()
    render(<Session />)
    screen.getByTestId('composer-input').focus()
    await arrive()
    expect(document.activeElement).toBe(screen.getByTestId('composer-input'))
    expect(screen.getByTestId('relay-focus-hint')).toHaveTextContent(RELAY_FOCUS_HINT)
  })

  it('自分で開いたのではない選択画面が出た直後は、決めるキーを送らずに理由を出す。矢印は通し、間を空ければ決まる', async () => {
    forgetAsks()
    const now = vi.spyOn(performance, 'now').mockReturnValue(20_000)
    render(<Session />)
    await arrive()
    expect(document.activeElement).toBe(screen.getByTestId('relay-input'))
    now.mockReturnValue(20_300)
    press('Enter')
    press('1')
    press('s')
    expect(sent()).toEqual([])
    expect(screen.getByTestId('relay-refused')).toHaveTextContent('画面が出たばかり')
    press('ArrowDown')
    now.mockReturnValue(20_450)
    press('Enter')
    expect(sent()).toEqual(['down', 'enter'])
  })

  it('開いたまま別の画面へ替わった直後も、決めるキーを送らない。自分のキーで替わった時は送る', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(30_000)
    render(<Session />)
    await arrive()
    const other = async (title: string, rev: number) => {
      act(() => patchSessionRelay(CARD, { ...model, text: model.text.replace('Select model', title), rev }))
      await waitFor(() => expect(screen.getByTestId('relay-title')).toHaveTextContent(title))
    }
    now.mockReturnValue(35_000)
    await other('Delete everything?', 2)
    now.mockReturnValue(35_200)
    press('Enter')
    expect(sent()).toEqual([])
    now.mockReturnValue(36_000)
    press('ArrowDown')
    await other('Next page', 3)
    now.mockReturnValue(36_200)
    press('Enter')
    expect(sent()).toEqual(['down', 'enter'])
  })

  it('焦点が本文か body にあるときも移す', async () => {
    render(<Session />)
    screen.getByTestId('transcript-tree').focus()
    await arrive()
    expect(document.activeElement).toBe(screen.getByTestId('relay-input'))
  })

  it.each(['other-field', 'outside'])('%s に居る人からは奪わず、消えても焦点を動かさない', async (id) => {
    render(<Session />)
    screen.getByTestId(id).focus()
    await arrive()
    expect(document.activeElement).toBe(screen.getByTestId(id))
    await leave()
    expect(document.activeElement).toBe(screen.getByTestId(id))
  })

  it('書きかけがあれば奪わない', async () => {
    render(<Session draft="途中の文" />)
    screen.getByTestId('composer-input').focus()
    await arrive()
    expect(document.activeElement).toBe(screen.getByTestId('composer-input'))
  })

  it('指で触る端末では、キーボードを出さない所（台の面）へ移し、入力欄へは返さない', async () => {
    touch.value = true
    render(<Session />)
    await arrive()
    expect(document.activeElement).toBe(screen.getByTestId('screen-relay'))
    await leave()
    expect(document.activeElement).not.toBe(screen.getByTestId('composer-input'))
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

describe('閉じる操作の前後で打った字を落とさない', () => {
  const composer = () => screen.getByTestId('composer-input') as HTMLTextAreaElement
  const input = () => screen.getByTestId('relay-input') as HTMLTextAreaElement
  async function open(next: ScreenRelay = model) {
    render(
      <div data-testid="session-view">
        <ScreenRelayDock cardId={CARD} />
        <div data-testid="input-dock">
          <textarea data-testid="composer-input" />
        </div>
      </div>,
    )
    act(() => patchSessionRelay(CARD, next))
    await screen.findByTestId('screen-relay')
    await waitFor(() => expect(document.activeElement).toBe(input()))
  }
  const type = (...pressed: string[]) => {
    for (const key of pressed) fireEvent.keyDown(document.activeElement!, { key })
  }
  const fade = () => act(() => patchSessionRelay(CARD, { ...model, fading: true, rev: 2 }))

  it('消えかけになった瞬間に、焦点を入力欄へ返す', async () => {
    await open()
    fade()
    await waitFor(() => expect(document.activeElement).toBe(composer()))
  })

  it.each([['Enter'], ['Escape'], ['s']])(
    '%s の後、消えかけが届くまでに打った字は、端末へ送らず入力欄へ入れる',
    async (closing) => {
      await open()
      type(closing, 'n', 'e', 'x', 'x', 'Backspace', 't', ' ', '1', 'Enter')
      expect(sent()).toHaveLength(1)
      fade()
      await waitFor(() => expect(composer().value).toBe('next 1\n'))
      expect(document.activeElement).toBe(composer())
      expect(sent()).toHaveLength(1)
    },
  )

  it('台が続いていたら、貯めた字を端末へ送る', async () => {
    await open()
    type('Enter', 'a', 'b', 'Enter')
    act(() => patchSessionRelay(CARD, { ...model, rev: 2 }))
    await waitFor(() => expect(sent()).toEqual(['enter', 'text:ab', 'enter']))
    expect(composer().value).toBe('')
  })

  it('何も届かなければ、少し待って端末へ送る', async () => {
    await open()
    type('Enter', 'a')
    expect(sent()).toEqual(['enter'])
    await waitFor(() => expect(sent()).toEqual(['enter', 'text:a']), { timeout: 2000 })
  })

  it('貯めている間の矢印は、貯めた字の後に送る', async () => {
    await open()
    type('Enter', 'a', 'ArrowDown')
    expect(sent()).toEqual(['enter', 'text:a', 'down'])
  })

  it.each([
    ['消えかけになる', () => fade()],
    ['そのまま取り下げられる', () => act(() => patchSessionRelay(CARD, null))],
  ])('変換の途中で台が%sと、打ちかけの字を入力欄へ1回だけ入れる', async (_, close) => {
    await open()
    const typing = input()
    fireEvent.compositionStart(typing)
    typing.value = '次の指示'
    close()
    await waitFor(() => expect(composer().value).toBe('次の指示'))
    fireEvent.compositionEnd(typing, { data: '次の指示' })
    expect(composer().value).toBe('次の指示')
    expect(sent()).toEqual([])
  })

  it('指の端末では、消えかけでも入力欄へ焦点を移さない', async () => {
    touch.value = true
    render(
      <div data-testid="session-view">
        <ScreenRelayDock cardId={CARD} />
        <textarea data-testid="composer-input" />
      </div>,
    )
    act(() => patchSessionRelay(CARD, model))
    await screen.findByTestId('screen-relay')
    fireEvent.click(screen.getByTestId('relay-title'))
    fade()
    await waitFor(() => expect(screen.getByTestId('screen-relay')).toHaveAttribute('data-fading', 'true'))
    expect(document.activeElement).not.toBe(composer())
  })

  it('矢印の押しっぱなしは、配り直しが来るか 200ms 過ぎるまで次を送らない。押し直しは全部送る', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000)
    await open()
    const down = (repeat: boolean) => fireEvent.keyDown(input(), { key: 'ArrowDown', repeat })
    down(false)
    down(true)
    down(true)
    expect(sent()).toHaveLength(1)
    down(false)
    expect(sent()).toHaveLength(2)
    now.mockReturnValue(1199)
    down(true)
    expect(sent()).toHaveLength(2)
    now.mockReturnValue(1200)
    down(true)
    expect(sent()).toHaveLength(3)
    act(() => patchSessionRelay(CARD, { ...model, rev: 5 }))
    await waitFor(() => {
      down(true)
      expect(sent()).toHaveLength(4)
    })
    now.mockRestore()
  })

  it('同じ文の行が2つある画面でも、押した方の位置を添える', async () => {
    const text = '  Resume session\n\n  ❯ 同じ題\n    1 day ago\n\n    同じ題\n    2 days ago\n\n  enter to resume · esc to close'
    await open({ ...model, text })
    fireEvent.click(screen.getAllByTestId('relay-option')[1])
    expect(sent()).toEqual(['pick@5:同じ題'])
    expect(screen.getAllByTestId('relay-option')[1]).toHaveAttribute('data-pending', 'true')
  })
})
