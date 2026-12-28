import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Activity } from 'react'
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
  settleRelayRewind,
} from '@/stores/rewind'
import { useWsStore } from '@/stores/ws'
import { resetDockKeys } from '@/lib/dockKeys'
import { forgetAsks, noteCommand } from '@/lib/relayAsk'
import { PjtTabScopeProvider, type PjtTabScope } from '@/lib/pjtTabScope'
import { pickOf } from '@/lib/relayScreen'
import {
  OUTCOME_AUTO_CLOSE_MS,
  PICK_WAIT_MS,
  RELAY_PICK_UNCONFIRMED,
  RELAY_SENT,
  RELAY_SENT_SILENT,
  SYNC_IDLE_MS,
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
  resetDockKeys()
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
  const target = screen.getByTestId('relay-input')
  const passed = fireEvent.keyDown(target, { key, ...extra })
  fireEvent.keyUp(target, { key, ...extra })
  return passed
}

const sentBecomes = (expected: string[]) => waitFor(() => expect(sent()).toEqual(expected))
const PLAIN = { ...model, text: '  Output\n\n  esc to close' }

describe('画面の中継の台', () => {
  it('中継が無いときは何も描かず、消える向きの便で消える', async () => {
    render(<ScreenRelayDock cardId={CARD} />)
    expect(screen.queryByTestId('screen-relay')).toBeNull()
    act(() => patchSessionRelay(CARD, model))
    await screen.findByTestId('screen-relay')
    act(() => patchSessionRelay(CARD, null))
    await waitFor(() => expect(screen.queryByTestId('screen-relay')).toBeNull())
  })

  it('/model は日本語の見出し・説明・選択肢・残りの件数・調整・決める段に組み立て、端末の文字は貼らない', async () => {
    const panel = await show(model)
    expect(within(panel).getByTestId('relay-title')).toHaveTextContent('モデルを選ぶ')
    expect(within(panel).queryByTestId('decision-kind-detail')).toBeNull()
    expect(within(panel).getByTestId('relay-prose')).toHaveTextContent('選んだモデルは、新しい会話の既定になります')
    expect(rows()).toHaveLength(10)
    expect(row('Haiku')).toHaveAttribute('aria-checked', 'true')
    expect(within(row('Haiku')).getByTestId('relay-current')).toHaveTextContent('いまの値')
    expect(within(panel).queryByTestId('relay-confirm-hint')).toBeNull()
    expect(within(panel).getByTestId('relay-decide')).toBeInTheDocument()
    expect(within(panel).getByTestId('relay-cancel')).toBeInTheDocument()
    expect(screen.getByTestId('relay-more-below')).toHaveTextContent('下にあと4件')
    expect(screen.getByTestId('relay-adjust')).toHaveTextContent('考える深さ：Medium既定')
    expect([...panel.querySelectorAll('[data-testid="relay-actions"] [data-key]')].map((one) => (one as HTMLElement).dataset.key)).toEqual(['text:s'])
    expect(keyButton('text:s')).toHaveTextContent('この会話だけで使う')
    expect(within(panel).queryByTestId('relay-screen')).toBeNull()
    expect(panel).not.toHaveTextContent('Claude Code v2.1.354')
  })

  it('行を押すと印をすぐ移し、少し待って pick を1回送る。選ばれた行をもう一度押すと決定', async () => {
    await show(model)
    fireEvent.click(row('Sonnet'))
    expect(row('Sonnet')).toHaveAttribute('data-on', 'true')
    expect(row('Haiku')).toHaveAttribute('aria-checked', 'false')
    expect(sent()).toEqual([])
    await sentBecomes([placed(MODEL, '4.  Sonnet')])
    expect(row('Sonnet')).toHaveAttribute('data-pending', 'true')
    fireEvent.click(row('Sonnet'))
    expect(sent()).toHaveLength(1)
    const moved = MODEL.replace('    4.  Sonnet ', '  ❯ 4.  Sonnet ').replace('  ❯ 5.  Haiku', '    5.  Haiku')
    act(() => patchSessionRelay(CARD, { ...model, text: moved, rev: 2 }))
    await waitFor(() => expect(row('Sonnet')).toHaveAttribute('data-pending', 'false'))
    expect(row('Sonnet')).toHaveAttribute('data-on', 'true')
    fireEvent.click(row('Sonnet'))
    expect(sent().at(-1)).toBe('enter')
  })

  it('サーバが何も返さなくても、矢印と数字は印をすぐ動かし、止まってから pick を1回だけ送る', async () => {
    await show(model)
    vi.useFakeTimers()
    press('ArrowUp')
    expect(row('Sonnet')).toHaveAttribute('data-on', 'true')
    press('ArrowUp')
    expect(row('Fable')).toHaveAttribute('data-on', 'true')
    press('2')
    expect(row('Opus')).toHaveAttribute('data-on', 'true')
    press('ArrowDown')
    expect(row('Fable')).toHaveAttribute('data-on', 'true')
    expect(sent()).toEqual([])
    act(() => vi.advanceTimersByTime(SYNC_IDLE_MS + 10))
    expect(sent()).toEqual([placed(MODEL, '3.  Fable')])
  })

  it('探す欄に居る設定の画面でも、矢印を押すと印がすぐ次の行へ動く', async () => {
    const text = fixture('v2.1.354/screens/settings-config.txt')
    await show({ ...model, text })
    vi.useFakeTimers()
    const marked = () => screen.getAllByTestId('relay-line').find((line) => line.dataset.on === 'true')
    expect(marked()).toHaveTextContent('会話の自動の要約')
    press('ArrowDown')
    expect(marked()).toHaveTextContent('自動の要約を始める大きさ')
    expect(sent()).toEqual([])
    act(() => vi.advanceTimersByTime(SYNC_IDLE_MS + 10))
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toMatch(/^pick@\d+:Auto-compact window/u)
  })

  it('押して探す画面では、探す入口は欄1つだけで、押すと / を送る', async () => {
    await show({ ...model, text: fixture('v2.1.354/screens/permissions.txt') })
    expect(document.querySelectorAll('[data-key="text:/"]')).toHaveLength(1)
    fireEvent.click(screen.getByTestId('relay-search'))
    expect(sent()).toEqual(['text:/'])
  })

  it('会話が少ない再開の一覧でも、最後の会話の説明を一覧の下に重ねて出さない', async () => {
    await show({ ...model, text: fixture('v2.1.358/screens/resume-few.txt') })
    expect(screen.getAllByTestId('relay-option')).toHaveLength(3)
    expect(screen.getByTestId('relay-body')).not.toHaveTextContent('minutes ago')
  })

  it('探す欄は、案内の字・打った字・絞り込みの範囲を取り違えない', async () => {
    const few = fixture('v2.1.358/screens/resume-few.txt')
    await show({ ...model, text: few })
    const field = () => screen.getByTestId('relay-search')
    expect(field().querySelector('.relay-search-hint')).toHaveTextContent('打って探す')
    expect(field().querySelector('.relay-search-scope')).toHaveTextContent('project')
    act(() => patchSessionRelay(CARD, { ...model, text: few.replace('type to search', '表'), rev: 2 }))
    await waitFor(() => expect(field().querySelector('.relay-search-typed')).toHaveTextContent('表'))
    expect(field().querySelector('.relay-search-hint')).toBeNull()
  })

  it.each([
    ['検索を消す', 'esc to clear'],
    ['一つ前へ戻る', '↓ to navigate · esc to go back'],
  ])('窓を閉じない Esc（%s）では、カードをたたまず、続けて打った字も端末へ送る', async (_, footer) => {
    const lines = fixture('v2.1.354/screens/permissions.txt').trimEnd().split('\n')
    lines[lines.length - 1] = `  ${footer}`
    await show({ ...model, text: lines.join('\n') })
    press('Escape')
    expect(sent()).toEqual(['esc'])
    expect(screen.getByTestId('relay-search')).toBeInTheDocument()
    expect(screen.queryByTestId('relay-sent')).toBeNull()
  })

  it('見出しで分かれた一覧（/hooks）は、どのまとまりの行も押せて、見出しは押せない', async () => {
    await show({ ...model, text: fixture('v2.1.358/screens/hooks.txt') })
    const rows = screen.getAllByTestId('relay-line').map((row) => row.textContent)
    expect(rows).toHaveLength(20)
    expect(rows.filter((row) => /ToolUse|Notification|SessionStart|PromptSubmit/u.test(row ?? ''))).toEqual([])
    expect(rows[3]).toBe('f="$HOME/.claude/hooks/sample_slots/main.py"; if…Agent|Taskユーザー')
    expect(screen.getByText('PostToolUse')).toBeInTheDocument()
  })

  it('印の下に説明が付く一覧（/plugin）は、説明を同じ行の中に出し、1件を1行として押せる', async () => {
    await show({ ...model, text: fixture('v2.1.358/screens/plugin-discover.txt') })
    const rows = screen.getAllByTestId('relay-line').map((row) => row.textContent)
    expect(rows[0]).toBe('frontend-designAnthropic Directory · 入れた人 1.3MFrontend design skill for UI/UX implementation')
    expect(rows.every((row) => row?.includes('入れた人'))).toBe(true)
  })

  it('文字を打つ窓（/add-dir）は、例を薄く見せた打つ欄にし、打った字はその欄に出る', async () => {
    const text = fixture('v2.1.358/screens/add-dir.txt')
    const styled = (typed: string, dim: boolean) =>
      text.split('\n').map((line) =>
        line.trim().startsWith('>') ? [{ t: '  ' }, { t: '>', fg: '248' }, { t: ' ' }, { t: typed, d: dim }] : [{ t: line }],
      )
    await show({ ...model, text, styled: styled('../other-project', true) })
    expect(screen.getByTestId('relay-title')).toHaveTextContent('作業フォルダを足す')
    expect(screen.getByTestId('relay-entry')).toHaveTextContent(/^例：\.\.\/other-project$/u)
    expect(screen.queryByTestId('relay-screen')).toBeNull()
    expect(screen.getByTestId('relay-decide')).toHaveTextContent('足す')
    fireEvent.click(screen.getByTestId('relay-entry'))
    expect(screen.getByTestId('relay-input')).toHaveFocus()
    act(() => patchSessionRelay(CARD, { ...model, rev: 2, text: text.replace('../other-project', 'docs'), styled: styled('docs', false) }))
    await waitFor(() => expect(screen.getByTestId('relay-entry')).toHaveTextContent(/^docs$/u))
  })

  it('閉じ方が上、QR コードが下にある窓（/mobile）は、読み取れる QR コードと「閉じる」にする', async () => {
    await show({ ...model, text: fixture('v2.1.358/screens/mobile.txt') })
    expect(screen.getByTestId('relay-title')).toHaveTextContent('スマホに Claude を入れる')
    expect(screen.getByTestId('relay-qr').getAttribute('viewBox')).toBe('0 0 38 38')
    expect(screen.queryByTestId('relay-screen')).toBeNull()
    expect(screen.getByTestId('screen-relay')).not.toHaveTextContent('esc to close')
    expect(keyButton('esc')).toHaveTextContent('閉じる')
  })

  it('Chrome とのつなぎの窓（/chrome）は、説明・状態・選択肢のどれも日本語で出す', async () => {
    await show({ ...model, text: fixture('v2.1.358/screens/claude-in-chrome.txt') })
    const pairs = screen.getByTestId('relay-pairs')
    expect([...pairs.querySelectorAll('dt')].map((node) => node.textContent)).toEqual(['いまの状態', '拡張機能', 'いつも使うか'])
    expect([...pairs.querySelectorAll('dd')].map((node) => node.textContent)).toEqual(['この会話では使っていません', '見つかりません', 'いいえ'])
    expect(screen.getByTestId('screen-relay').textContent).not.toMatch(/Let Claude|Install|Manage|Reconnect|needs extension|Turn on|For one session/u)
  })

  it('文だけの窓（/fast・/workflows）は、端末の文字ではなく本文として出す', async () => {
    await show({ ...model, text: fixture('v2.1.358/screens/fast-mode.txt') })
    expect(screen.queryByTestId('relay-screen')).toBeNull()
    expect(screen.getByTestId('relay-notes')).toHaveTextContent('Opus 5.5 が速く答えます')
  })

  it('前の命令の跡（❯ /ide）が上に残っていても、罫線の下の窓だけを出す', async () => {
    await show({ ...model, text: fixture('v2.1.358/screens/vscode-welcome.txt') })
    expect(screen.getByTestId('relay-title')).toHaveTextContent('VS Code 用の Claude Code へようこそ')
    expect(screen.getByTestId('screen-relay')).not.toHaveTextContent('/ide')
    expect(screen.getByTestId('screen-relay')).not.toHaveTextContent('Usage: /output-style')
  })

  it('設定の Status は、名前と値の表と、折り返す注意の行で出し、横に送らせない', async () => {
    await show({ ...model, text: fixture('v2.1.358/screens/settings-status.txt') })
    expect(screen.getByTestId('relay-pairs').querySelectorAll('dt')).toHaveLength(17)
    expect(screen.getByTestId('relay-notes').querySelectorAll('p')).toHaveLength(4)
    expect(screen.queryByTestId('relay-screen')).toBeNull()
  })

  it('名前と値が並ぶ画面は、値の桁でそろえた端末の字でなく、名前と値の表で出す', async () => {
    const lines = [
      '  Settings  Status   Config   Usage',
      '',
      '  Version:            2.1.358',
      '  Setting sources:    User settings,',
      '                      Command line arguments',
      '',
      '  MCP servers:        3 connected, 5 failed',
      '',
      '  Esc to cancel',
    ]
    const styled = lines.map((line) =>
      line.includes('connected')
        ? [{ t: '  MCP servers:        ' }, { t: '3 connected', fg: '2' }, { t: ', ' }, { t: '5 failed', fg: '1' }]
        : [{ t: line }],
    )
    await show({ ...model, text: lines.join('\n'), styled })
    const pairs = screen.getByTestId('relay-pairs')
    expect([...pairs.querySelectorAll('dt')].map((node) => node.textContent)).toEqual(['Version', 'Setting sources', 'MCP servers'])
    expect([...pairs.querySelectorAll('dd')].map((node) => node.textContent)).toEqual([
      '2.1.358',
      'User settings, Command line arguments',
      '3 connected, 5 failed',
    ])
    expect(within(pairs).getByText('5 failed')).toHaveAttribute('style')
    expect(screen.queryByTestId('relay-screen')).toBeNull()
  })

  it('配り直しが届いても手元の印は残り、その行が消えたら端末の印に従う', async () => {
    await show(model)
    press('ArrowUp')
    act(() => patchSessionRelay(CARD, { ...model, rev: 2 }))
    expect(row('Sonnet')).toHaveAttribute('data-on', 'true')
    act(() => patchSessionRelay(CARD, { ...model, text: MODEL.replace(/^.*4\.  Sonnet.*\n/mu, ''), rev: 3 }))
    await waitFor(() => expect(row('Haiku')).toHaveAttribute('data-on', 'true'))
  })

  it('決めると decide@ を1回だけ送り、1行にたたむ。同じ窓が選択待ちのまま届き直したら戻す', async () => {
    await show({ ...model, decides: true })
    press('ArrowUp')
    vi.useFakeTimers()
    fireEvent.click(screen.getByTestId('relay-decide'))
    const line = placed(MODEL, '4.  Sonnet').replace('pick@', 'decide@')
    expect(sent()).toEqual([line])
    act(() => vi.advanceTimersByTime(SYNC_IDLE_MS + 10))
    expect(sent()).toEqual([line])
    expect(screen.getByTestId('relay-sent')).toHaveTextContent(RELAY_SENT)
    expect(screen.queryByTestId('relay-option')).toBeNull()
    act(() => vi.advanceTimersByTime(600))
    expect(screen.getByTestId('relay-sent')).toBeInTheDocument()
    act(() => patchSessionRelay(CARD, { ...model, decides: true, rev: 2 }))
    act(() => vi.advanceTimersByTime(100))
    expect(screen.queryByTestId('relay-sent')).toBeNull()
    expect(rows()).toHaveLength(10)
  })

  it('決めた後に何も届かなければ、返事が無いと出して、押して戻せる', async () => {
    await show({ ...model, decides: true })
    vi.useFakeTimers()
    fireEvent.click(screen.getByTestId('relay-decide'))
    act(() => vi.advanceTimersByTime(PICK_WAIT_MS + 10))
    const strip = screen.getByTestId('relay-sent')
    expect(strip).toHaveTextContent(RELAY_SENT_SILENT)
    fireEvent.click(within(strip).getByRole('button', { name: '戻す' }))
    expect(rows()).toHaveLength(10)
  })

  it('信用の窓は日本語の問いと2つの決める段になり、1回押すと決まる', async () => {
    const panel = await show({ ...model, decides: true, text: fixture('v2.1.358/screens/trust-folder.txt') })
    expect(within(panel).getByTestId('relay-title')).toHaveTextContent('このフォルダを信用しますか？')
    expect(rows().map((one) => one.textContent)).toEqual(expect.arrayContaining([expect.stringContaining('信用して進む'), expect.stringContaining('やめて終わる')]))
    fireEvent.click(rows().find((one) => one.textContent?.includes('信用して進む'))!)
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toMatch(/^decide@\d+:/u)
  })

  const 二回で決まる = async (after: string) => {
    await show(model)
    const at = () => rows().find((one) => one.getAttribute('data-on') === 'true')!
    fireEvent.click(at(), { detail: 1 })
    expect(sent()).toEqual([])
    expect(within(at()).getByTestId('relay-confirm-hint')).toHaveTextContent(after)
    fireEvent.click(at(), { detail: 1 })
    expect(sent()).toEqual(['enter'])
  }

  it('はじめから選ばれている行も、1回押しただけでは決まらない', async () => {
    await 二回で決まる('もう一度押すと決定')
  })

  it('指の端末でも、はじめから選ばれている行は、1回押しただけでは決まらない', async () => {
    touch.value = true
    await 二回で決まる('もう一度タップで決定')
  })

  it('カーソルの印が無い番号の画面でも、1回押しただけでは決まらない', async () => {
    await show({ ...model, text: '  Which one?\n    1. Alpha\n    2. Beta' })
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
    await waitFor(() => expect(sent()).toHaveLength(1))
    act(() => setCardError(CARD, 'その項目まで動かせませんでした'))
    await waitFor(() => expect(screen.getByTestId('relay-refused')).toHaveTextContent('その項目まで動かせませんでした'))
    expect(row('Haiku')).toHaveAttribute('data-on', 'true')
    expect(row('Opus')).toHaveAttribute('data-on', 'false')
  })

  it('裏の PJT タブへ回して戻っても、断られた理由は消えない', async () => {
    act(() => patchSessionRelay(CARD, model))
    const scope: PjtTabScope = { hidden: false, portal: null }
    const page = (mode: 'visible' | 'hidden') => {
      scope.hidden = mode === 'hidden'
      return (
        <PjtTabScopeProvider value={scope}>
          <Activity mode={mode}>
            <ScreenRelayDock cardId={CARD} />
          </Activity>
        </PjtTabScopeProvider>
      )
    }
    const view = render(page('visible'))
    await screen.findByTestId('screen-relay')
    fireEvent.click(row('Opus'))
    await waitFor(() => expect(sent()).toHaveLength(1))
    act(() => setCardError(CARD, 'その項目まで動かせませんでした'))
    await screen.findByTestId('relay-refused')
    view.rerender(page('hidden'))
    view.rerender(page('visible'))
    expect(screen.getByTestId('relay-refused')).toHaveTextContent('その項目まで動かせませんでした')
  })

  it('前から出ている断りは、押した行の断りにしない', async () => {
    act(() => setCardError(CARD, '別の失敗'))
    await show(model)
    fireEvent.click(row('Opus'))
    await waitFor(() => expect(row('Opus')).toHaveAttribute('data-pending', 'true'))
    expect(screen.queryByTestId('relay-refused')).toBeNull()
  })

  it('返事が来なければ、しばらくして印を戻す', async () => {
    await show(model)
    vi.useFakeTimers()
    fireEvent.click(row('Opus'))
    act(() => vi.advanceTimersByTime(SYNC_IDLE_MS + 10))
    act(() => vi.advanceTimersByTime(PICK_WAIT_MS + 10))
    expect(screen.getByTestId('relay-refused')).toHaveTextContent(RELAY_PICK_UNCONFIRMED)
    expect(row('Haiku')).toHaveAttribute('data-on', 'true')
  })

  it('前の窓で待っていた返事の時計は、次の窓の選択を消さず、断りも出さない', async () => {
    await show(model)
    vi.useFakeTimers()
    fireEvent.click(row('Opus'))
    act(() => vi.advanceTimersByTime(PICK_WAIT_MS - 100))
    act(() => patchSessionRelay(CARD, { ...model, requested_at: 8 }))
    act(() => vi.advanceTimersByTime(50))
    fireEvent.click(row('Opus'))
    act(() => vi.advanceTimersByTime(SYNC_IDLE_MS + 10))
    expect(sent()).toEqual([placed(MODEL, '2.  Opus'), placed(MODEL, '2.  Opus')])
    expect(screen.queryByTestId('relay-refused')).toBeNull()
    expect(row('Opus')).toHaveAttribute('data-on', 'true')
  })

  it('rev の無い古い相手には、差のぶんの矢印を送り、新しいキーの操作は出さない', async () => {
    await show({ text: MODEL, requested_at: 7 })
    expect(keyButton('text:s')).toBeNull()
    fireEvent.click(row('Fable'))
    await sentBecomes(['up', 'up'])
    press('s')
    press(' ')
    expect(sent()).toEqual(['up', 'up'])
    press('ArrowDown')
    await sentBecomes(['up', 'up', 'down'])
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
    expect(tabs.map((tab) => tab.textContent)).toEqual(['状態', '設定', '使った量'])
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
    const body = screen.getByTestId('relay-body').parentElement!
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
    await sentBecomes([placed(fixture('v2.1.354/screens/mcp.txt'), 'plugin:sample-a')])
  })

  it('指で触る端末でも、行を押せる画面には矢印と数字の段を出さない', async () => {
    touch.value = true
    await show(model)
    expect(screen.queryByTestId('relay-pad')).toBeNull()
    expect(screen.queryByTestId('relay-focus-hint')).toBeNull()
  })

  it('指で触る端末の、決める段が無い画面の矢印の段には「決定」も出す', async () => {
    touch.value = true
    await show({ ...model, text: 'Status\n\n  name   file\n  one    a.txt\n\n  Esc to cancel' })
    expect(screen.queryByTestId('relay-decide')).toBeNull()
    expect(padKeys()).toEqual(['left', 'up', 'down', 'right', 'tab', 'enter'])
  })

  it('指で触る端末の、選択肢に読めない画面には矢印4つと Tab を出し、決める段と同じ「決定」は重ねない', async () => {
    touch.value = true
    await show({ ...model, text: fixture('v2.1.354/screens/settings-config.txt') })
    expect(screen.getByTestId('relay-decide')).toBeInTheDocument()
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
    expect(screen.getByTestId('relay-ends')).toHaveTextContent('速い賢い')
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
    expect(keyButton('tab')).toHaveTextContent('Ultracodeいまオフ')
    expect(sent().at(-1)).toBe('tab')
  })

  const textLine = (word: string) => screen.getAllByTestId('relay-line').find((one) => one.textContent?.includes(word))!

  it('文字の画面の行を押すと、行の位置を添えた pick を送る', async () => {
    const text = fixture('v2.1.354/screens/settings-config.txt')
    await show({ ...model, text })
    fireEvent.click(textLine('使い方の助言を出す'))
    await sentBecomes([placed(text, 'Show tips')])
    expect(textLine('使い方の助言を出す')).toHaveAttribute('data-pending', 'true')
  })

  it.each([
    ['mcp', 'sample-gui', ['enter']],
    ['settings-config', '会話の自動の要約', ['pick@7:Auto-compact                                on']],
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
    fireEvent.click(textLine('会話の自動の要約'))
    expect(sent()).toEqual(['space'])
  })

  it('いまの行の印が2つある画面（/memory）は、サーバが断るので行を押せる形にしない', async () => {
    await show({ ...model, text: fixture('v2.1.354/screens/memory.txt') })
    expect(screen.queryByTestId('relay-line')).toBeNull()
    expect(screen.getByTestId('relay-screen')).toHaveTextContent('自動メモリのフォルダを開く')
  })

  it('古い相手の文字の画面は、行を押せない', async () => {
    await show({ text: fixture('v2.1.354/screens/memory.txt'), requested_at: 1 })
    expect(screen.queryByTestId('relay-line')).toBeNull()
  })

  it.each([
    ['settings-config', () => screen.getByTestId('relay-search')],
    ['resume', () => screen.getByTestId('relay-search')],
    ['permissions', () => screen.getByTestId('relay-search')],
  ])('指の端末でも、%s の検索欄を押すと文字を打つ欄へ焦点が入る', async (name, target) => {
    touch.value = true
    await show({ ...model, text: fixture(`v2.1.354/screens/${name}.txt`) })
    expect(document.activeElement).not.toBe(screen.getByTestId('relay-input'))
    fireEvent.click(target())
    expect(document.activeElement).toBe(screen.getByTestId('relay-input'))
    fireEvent.input(screen.getByTestId('relay-input'), { target: { value: 'a' } })
    expect(sent().at(-1)).toBe('text:a')
  })

  it('選ぶ物の無い画面では、キーボードは押した順にそのまま送る。ブラウザの大事なキーは奪わない', async () => {
    await show(PLAIN)
    for (const key of ['ArrowDown', 'ArrowDown', 'Tab', ' ', 's', '3']) {
      expect(press(key), key).toBe(false)
    }
    press('Tab', { shiftKey: true })
    press('a', { ctrlKey: true })
    expect(press('Enter')).toBe(false)
    expect(sent()).toEqual(['down', 'down', 'tab', 'space', 'text:s', '3', 'shift+tab', 'ctrl+a', 'enter'])
    keys.mockClear()
    for (const key of ['c', 'r', 't', 'w', 'n', 'd', 'z']) expect(press(key, { ctrlKey: true }), key).toBe(true)
    expect(press('a', { metaKey: true })).toBe(true)
    expect(sent()).toEqual([])
  })

  it('決めた後の Enter と Esc は、次の写しが来るまで送らない', async () => {
    await show(PLAIN)
    press('Escape')
    press('Escape')
    expect(sent()).toEqual(['esc'])
  })

  it('Enter の二度押しと、入れ替わった直後の Enter は送らない（次に出た確かめの窓まで決めてしまわない）', async () => {
    let time = 10_000
    vi.spyOn(performance, 'now').mockImplementation(() => time)
    vi.spyOn(Date, 'now').mockImplementation(() => time)
    await show(model)
    press('Enter')
    time = 10_200
    act(() => patchSessionRelay(CARD, { ...model, text: model.text.replace('Select model', 'Switch model?'), rev: 2 }))
    await waitFor(() => expect(screen.getByTestId('relay-title')).toHaveTextContent('Switch model?'))
    press('Enter')
    expect(sent()).toEqual(['enter'])
    time = 10_600
    press('Enter')
    expect(sent()).toEqual(['enter'])
    time = 11_300
    press('Enter')
    expect(sent()).toEqual(['enter', 'enter'])
  })

  it('変換中は送らず、確定した文字を text: で送る', async () => {
    await show(model)
    const input = screen.getByTestId('relay-input')
    press('Enter', { keyCode: 229 })
    press('a', { isComposing: true })
    fireEvent.compositionEnd(input, { data: '検索' })
    expect(sent()).toEqual(['text:検索'])
  })

  it('面を押すと焦点が台へ入る。字を打つ窓は入力欄へ、選ぶだけの窓は台の面へ', async () => {
    const panel = await show(model)
    ;(document.activeElement as HTMLElement).blur()
    fireEvent.click(within(panel).getByTestId('relay-title'))
    expect(document.activeElement).toBe(panel)
    expect(panel).toHaveAttribute('data-keys', 'true')
    act(() => patchSessionRelay(CARD, { ...PLAIN, rev: 2 }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('relay-input')))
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
    expect(rows()[0]).toHaveAttribute('aria-checked', 'false')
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
    fireEvent.click(screen.getByTestId('relay-decide'))
    expect(sent()).toEqual(['right', 'enter'])
  })

  it('タブの行はいつもタブの部品にし、色から分かるときだけ今のタブを塗る', async () => {
    const text = '  Settings  Status   Config\n\n  値\n\n  esc to close'
    const styled = [[{ t: '  Settings  Status   ' }, { t: 'Config', v: true }], [{ t: '' }], [{ t: '  値' }], [{ t: '' }], [{ t: '  esc to close' }]]
    await show({ text, styled, requested_at: 1, rev: 1 })
    expect(within(screen.getByTestId('relay-tabs')).getByText('設定').closest('li')).toHaveAttribute('aria-current', 'page')
    act(() => patchSessionRelay(CARD, { text, requested_at: 1 }))
    await waitFor(() => expect(screen.getByTestId('relay-tabs').querySelector('[aria-current]')).toBeNull())
    expect(screen.getByTestId('relay-tabs')).toHaveTextContent('状態設定')
    expect(screen.getByTestId('relay-notes').textContent).toBe('値')
  })

  it('長い一覧では、選んでいる行を見える所へ運び、カーソルが動くたびに追う', async () => {
    const rectOf = (top: number, bottom: number) =>
      ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect
    const longText = (cursor: number) =>
      Array.from({ length: 30 }, (_, index) => `${index === cursor ? ' ❯' : '  '} ${index + 1}. 選択肢`).join('\n')
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.scrollTarget !== undefined) return rectOf(400, 420)
      if (this.classList.contains('decision-body')) return rectOf(0, 100)
      return rectOf(0, 0)
    })
    await show({ ...model, text: longText(25) })
    const scroller = screen.getByTestId('relay-body').parentElement!
    await waitFor(() => expect(scroller.scrollTop).toBe(340))
    scroller.scrollTop = 0
    act(() => patchSessionRelay(CARD, { ...model, text: longText(26) }))
    await waitFor(() => expect(scroller.scrollTop).toBe(340))
  })

  it('上に隠れる行があるときは、選んでいる行の上の行が半分だけ見える所へ送る', async () => {
    const rectOf = (top: number, bottom: number) =>
      ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('decision-body')) return rectOf(0, 100)
      if (!this.classList.contains('decision-opt')) return rectOf(0, 0)
      const at = [...this.parentElement!.querySelectorAll('.decision-opt')].indexOf(this)
      const top = at * 40 - this.closest('.decision-body')!.scrollTop
      return rectOf(top, top + 40)
    })
    const text = Array.from({ length: 30 }, (_, index) => `${index === 25 ? ' ❯' : '  '} ${index + 1}. 選択肢`).join('\n')
    await show({ ...model, text })
    const scroller = screen.getByTestId('relay-body').parentElement!
    await waitFor(() => expect(scroller.scrollTop).toBe(980))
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
    expect(document.activeElement).toBe(screen.getByTestId('screen-relay'))
    await leave()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('composer-input')))
  })

  it('自分で開いたのではない選択画面は、空の入力欄からも焦点を奪わない', async () => {
    forgetAsks()
    render(<Session />)
    screen.getByTestId('composer-input').focus()
    await arrive()
    expect(document.activeElement).toBe(screen.getByTestId('composer-input'))
  })

  it('自分で開いたのではない選択画面が出た直後は、決めるキーを送らずに理由を出す。矢印は通し、間を空ければ決まる', async () => {
    forgetAsks()
    let time = 20_000
    vi.spyOn(performance, 'now').mockImplementation(() => time)
    render(<Session />)
    act(() => patchSessionRelay(CARD, { ...model, decides: true }))
    await screen.findByTestId('screen-relay')
    expect(document.activeElement).toBe(screen.getByTestId('screen-relay'))
    time = 20_300
    press('Enter')
    press('1')
    press('s')
    expect(sent()).toEqual([])
    expect(heldText()).toContain('送っていません')
    press('ArrowUp')
    expect(row('Sonnet')).toHaveAttribute('data-on', 'true')
    time = 21_000
    press('Enter')
    expect(sent()).toEqual([placed(MODEL, '4.  Sonnet').replace('pick@', 'decide@')])
  })

  it('開いたまま別の画面へ替わった直後も、決めるキーを送らない。自分のキーで替わった時も、入れ替わりの間は送らない', async () => {
    let time = 30_000
    vi.spyOn(performance, 'now').mockImplementation(() => time)
    vi.spyOn(Date, 'now').mockImplementation(() => time)
    render(<Session />)
    await arrive()
    const other = async (title: string, rev: number) => {
      act(() => patchSessionRelay(CARD, { ...model, text: model.text.replace('Select model', title), rev }))
      await waitFor(() => expect(screen.getByTestId('relay-title')).toHaveTextContent(title))
    }
    time = 35_000
    await other('Delete everything?', 2)
    time = 35_200
    press('Enter')
    expect(sent()).toEqual([])
    time = 36_000
    press('s')
    await other('Next page', 3)
    time = 36_200
    press('Enter')
    expect(sent()).toEqual(['text:s'])
    time = 37_100
    press('Enter')
    expect(sent()).toEqual(['text:s', 'enter'])
  })

  it('焦点が本文か body にあるときも移す', async () => {
    render(<Session />)
    screen.getByTestId('transcript-tree').focus()
    await arrive()
    expect(document.activeElement).toBe(screen.getByTestId('screen-relay'))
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
    await waitFor(() => expect(screen.getByTestId('screen-relay')).toContainElement(document.activeElement as HTMLElement))
  }
  const type = (...pressed: string[]) => {
    for (const key of pressed) {
      const target = document.activeElement!
      fireEvent.keyDown(target, { key })
      fireEvent.keyUp(target, { key })
    }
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

  const remove = () => act(() => patchSessionRelay(CARD, null))
  const later = (ms: number) => act(() => vi.advanceTimersByTime(ms))

  it('台が続いていたら、貯めた字は端末へ送らず入力欄へ入れる', async () => {
    await open()
    type('Enter', 'a', 'b', 'Enter')
    act(() => patchSessionRelay(CARD, { ...model, rev: 2 }))
    await waitFor(() => expect(composer().value).toBe('ab\n'))
    expect(screen.queryByTestId('relay-sent')).toBeNull()
    expect(sent()).toEqual(['enter'])
  })

  it('返事が来ないまま待つと、ためた字と焦点を入力欄へ渡し、続きが見える所に打てる。端末へは送らない', async () => {
    await open()
    vi.useFakeTimers()
    type('Enter', 'a')
    expect(composer().value).toBe('')
    later(PICK_WAIT_MS + 60_000)
    expect(screen.getByTestId('relay-sent')).toHaveTextContent(RELAY_SENT_SILENT)
    expect(composer().value).toBe('a')
    expect(composer()).toHaveFocus()
    remove()
    await act(async () => {})
    expect(composer().value).toBe('a')
    expect(sent()).toEqual(['enter'])
  })

  it('返事が無いと出たあと「戻す」で台を戻すと、貯めた字は入力欄へ入る', async () => {
    await open()
    vi.useFakeTimers()
    type('Enter', 'y', '2')
    later(PICK_WAIT_MS + 100)
    fireEvent.click(screen.getByRole('button', { name: '戻す' }))
    expect(composer().value).toBe('y2')
    expect(screen.queryByTestId('relay-sent')).toBeNull()
    expect(sent()).toEqual(['enter'])
  })

  it('1行の間の矢印は何も送らない', async () => {
    await open()
    type('Enter', 'a', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'Tab', 'Escape')
    expect(sent()).toEqual(['enter'])
    remove()
    await waitFor(() => expect(composer().value).toBe('a'))
    expect(sent()).toEqual(['enter'])
  })

  it('1行の間に貼り付けた字も持ち、台が消えると入力欄へ入る', async () => {
    await open()
    type('Enter')
    fireEvent.input(input(), { target: { value: 'まとめて貼る' } })
    remove()
    await waitFor(() => expect(composer().value).toBe('まとめて貼る'))
    expect(sent()).toEqual(['enter'])
  })

  it('次の窓が文字を打って探す窓なら、貯めた字は端末へ送る', async () => {
    await open()
    type('Enter', 'a', 'b')
    act(() =>
      patchSessionRelay(CARD, { text: fixture('v2.1.354/screens/settings-config.txt'), requested_at: 9, rev: 2 }),
    )
    await waitFor(() => expect(sent()).toEqual(['enter', 'text:ab']))
    expect(composer().value).toBe('')
  })

  it('変換の途中で次の窓が出たら、打ちかけの字は入力欄へ1回だけ入る', async () => {
    await open()
    type('Enter')
    const typing = input()
    fireEvent.compositionStart(typing)
    typing.value = '変換中の字'
    act(() => patchSessionRelay(CARD, next))
    await waitFor(() => expect(composer().value).toBe('変換中の字'))
    fireEvent.compositionEnd(typing, { data: '変換中の字' })
    expect(composer().value).toBe('変換中の字')
    expect(sent()).toEqual(['enter'])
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

  const compose = (word: string) => {
    fireEvent.compositionStart(input())
    input().value = word
    fireEvent.compositionEnd(input(), { data: word })
  }
  const next: ScreenRelay = {
    text: ' Switch model?\n\n ❯ 1. Yes, switch\n   2. No, go back\n\n Enter to confirm · Esc to cancel',
    requested_at: 8,
    rev: 2,
  }

  it.each([
    ['Enter', () => type('Enter')],
    ['Escape', () => type('Escape')],
    ['決めるボタン', () => fireEvent.click(screen.getByTestId('relay-decide'))],
    ['やめるボタン', () => fireEvent.click(screen.getByTestId('relay-cancel'))],
  ])('%sで決めて1行にたたまれている間は、打つ欄が焦点を持つ', async (_, decide) => {
    await open()
    expect(document.activeElement).toBe(screen.getByTestId('screen-relay'))
    decide()
    expect(screen.getByTestId('relay-sent')).toBeInTheDocument()
    expect(document.activeElement).toBe(input())
    fireEvent.click(screen.getByTestId('relay-sent'))
    expect(document.activeElement).toBe(input())
  })

  it.each([
    ['消えかけになる', () => fade()],
    ['そのまま取り下げられる', () => act(() => patchSessionRelay(CARD, null))],
  ])('1行の間に変換を始めて確定し、台が%sと、確定した字が入力欄へ1回だけ入る', async (_, close) => {
    await open()
    type('Enter')
    compose('次の指示')
    close()
    await waitFor(() => expect(composer().value).toBe('次の指示'))
    expect(document.activeElement).toBe(composer())
    expect(sent()).toHaveLength(1)
  })

  it.each([
    ['変換の途中で長く経って', 0, PICK_WAIT_MS + 1000],
    ['長く経った後に変換を始めて', PICK_WAIT_MS + 1000, 0],
  ])('%sも、打った字は落ちず、台が消えると入力欄へ入る', async (_, before, during) => {
    await open()
    vi.useFakeTimers()
    type('Enter')
    later(before)
    fireEvent.compositionStart(input())
    input().value = '長い指示'
    later(during)
    fireEvent.compositionEnd(input(), { data: '長い指示' })
    later(60_000)
    expect(sent()).toHaveLength(1)
    remove()
    later(50)
    await act(async () => {})
    expect(screen.queryByTestId('screen-relay')).toBeNull()
    expect(composer().value).toBe('長い指示')
    expect(sent()).toHaveLength(1)
  })

  it('台が消えずに次の窓が出たら、焦点は台の面へ戻り、打ちかけの字は入力欄へ、矢印がそのまま効く', async () => {
    await open()
    type('Enter')
    compose('はい')
    act(() => patchSessionRelay(CARD, next))
    await waitFor(() => expect(composer().value).toBe('はい'))
    expect(document.activeElement).toBe(screen.getByTestId('screen-relay'))
    expect(screen.queryByTestId('relay-sent')).toBeNull()
    expect(sent()).toEqual(['enter'])
    type('ArrowDown')
    expect(rows()[1]).toHaveAttribute('data-on', 'true')
  })

  it('次の窓が出た後は、何も打っていなければ字を貯めず、次に打った字はすぐ端末へ送る', async () => {
    await open()
    const decidedAt = performance.now()
    vi.spyOn(performance, 'now').mockImplementation(() => decidedAt)
    type('Enter')
    act(() => patchSessionRelay(CARD, next))
    await waitFor(() => expect(screen.queryByTestId('relay-sent')).toBeNull())
    type('a')
    expect(sent()).toEqual(['enter', 'text:a'])
  })

  it('入力欄に居る人が決めても、1行の間に焦点を奪わない', async () => {
    await open()
    composer().focus()
    type('Enter')
    expect(screen.getByTestId('relay-sent')).toBeInTheDocument()
    expect(document.activeElement).toBe(composer())
  })

  it('指の端末では、決めて1行になっても打つ欄へ焦点を移さない', async () => {
    touch.value = true
    render(
      <div data-testid="session-view">
        <ScreenRelayDock cardId={CARD} />
        <textarea data-testid="composer-input" />
      </div>,
    )
    act(() => patchSessionRelay(CARD, model))
    await screen.findByTestId('screen-relay')
    fireEvent.click(screen.getByTestId('relay-decide'))
    expect(screen.getByTestId('relay-sent')).toBeInTheDocument()
    expect(document.activeElement).not.toBe(input())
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
    act(() => patchSessionRelay(CARD, { ...PLAIN, rev: 2 }))
    await waitFor(() => expect(document.activeElement).toBe(input()))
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
    act(() => patchSessionRelay(CARD, { ...PLAIN, rev: 5 }))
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
    await sentBecomes(['pick@5:同じ題'])
    expect(screen.getAllByTestId('relay-option')[1]).toHaveAttribute('data-pending', 'true')
  })
})

const clock = (start = 100_000) => {
  let now = start
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  return (next: number) => {
    now = start + next
  }
}
const heldText = () => screen.queryByTestId('decision-held')?.textContent ?? ''
const click = (element: HTMLElement) => {
  fireEvent.pointerDown(element)
  fireEvent.pointerUp(element)
  fireEvent.click(element, { detail: 1 })
}
const onFace = (key: string) => {
  const face = screen.getByTestId('screen-relay')
  act(() => face.focus())
  fireEvent.keyDown(face, { key })
  fireEvent.keyUp(face, { key })
}
const v358 = (name: string) => fixture(`v2.1.358/screens/${name}.txt`)
const live = (text: string, extra: Partial<ScreenRelay> = {}): ScreenRelay => ({ text, requested_at: 7, rev: 1, decides: true, ...extra })
const onLine = () => screen.getAllByTestId('relay-line').find((line) => line.dataset.on === 'true')!
const swap = async (next: ScreenRelay, title: string) => {
  act(() => patchSessionRelay(CARD, next))
  await waitFor(() => expect(screen.getByTestId('relay-title')).toHaveTextContent(title))
}

describe('入れ替わりの歯止めは、どの口にも掛かり、止めたら必ず見せる', () => {
  it.each([
    ['やめる', () => screen.getByTestId('relay-cancel'), 'esc'],
    ['調整の →', () => within(screen.getByTestId('relay-adjust')).getAllByRole('button')[1], 'right'],
    ['操作のチップ', () => keyButton('text:s')!, 'text:s'],
  ])('入れ替わった直後の「%s」は送らず、理由を1行出す', async (_, target, key) => {
    const at = clock()
    await show(model)
    at(5_000)
    await swap({ ...model, text: MODEL.replace('Select model', 'Switch model?'), rev: 2 }, 'Switch model?')
    at(5_100)
    click(target())
    expect(sent()).toEqual([])
    expect(heldText()).toContain('送っていません')
    at(6_200)
    click(target())
    expect(sent()).toEqual([key])
  })

  it('入れ替わった直後の切り替えのチップも送らない', async () => {
    const at = clock()
    const effort = fixture('v2.1.354/screens/select-effort.txt')
    await show({ ...model, text: effort })
    at(5_000)
    await swap({ ...model, text: effort.replace('  Effort', '  Effort?'), rev: 2 }, 'Effort?')
    at(5_100)
    click(keyButton('tab')!)
    expect(sent()).toEqual([])
    expect(heldText()).toContain('送っていません')
  })

  it('自分で開いたのではない窓が出た直後の決めるキーは、歯止めと同じ1行で断る', async () => {
    forgetAsks()
    const at = clock()
    await show({ ...model, decides: true })
    at(300)
    press('s')
    expect(sent()).toEqual([])
    expect(heldText()).toContain('送っていません')
    expect(screen.queryByTestId('relay-refused')).toBeNull()
  })

  it('自分で開いた窓は、出た直後の押下も受ける', async () => {
    clock()
    noteCommand(CARD, '/model')
    await show(model)
    click(screen.getByTestId('relay-cancel'))
    expect(sent()).toEqual(['esc'])
  })
})

describe('閉じない Enter では、カードをたたまない', () => {
  const OPEN = v358('settings-config-open')

  it('設定の「開く」は、カードを残して行に送っている印を出し、返事までの2回目は送らずに知らせる', async () => {
    const at = clock()
    await show(live(OPEN))
    at(2_000)
    onFace('Enter')
    expect(sent()).toEqual([placed(OPEN, 'Auto-compact window').replace('pick@', 'decide@')])
    expect(screen.queryByTestId('relay-sent')).toBeNull()
    expect(within(onLine()).getByTestId('relay-pending')).toBeInTheDocument()
    at(3_000)
    onFace('Enter')
    expect(sent()).toHaveLength(1)
    expect(heldText()).toContain('送っています')
    onFace('ArrowDown')
    expect(onLine()).toHaveTextContent('手が空いた時の要約')
    act(() => patchSessionRelay(CARD, live(OPEN.replace('auto ›', '100k ›'), { rev: 2 })))
    await waitFor(() => expect(screen.queryByTestId('relay-pending')).toBeNull())
  })

  it('返事が無ければ、6秒で印を消して、もう一度決められる', async () => {
    await show(live(OPEN))
    vi.useFakeTimers()
    act(() => vi.advanceTimersByTime(2_000))
    onFace('Enter')
    act(() => vi.advanceTimersByTime(PICK_WAIT_MS + 10))
    expect(screen.queryByTestId('relay-pending')).toBeNull()
    onFace('Enter')
    expect(sent()).toHaveLength(2)
  })

  it.each([
    ['mcp', fixture('v2.1.354/screens/mcp.txt')],
    ['巻き戻しの一覧', fixture('v2.1.353/screens/rewind-menu-short.txt')],
    ['設定の切り替え', v358('settings-config-toggle')],
    ['タブのある選ぶ窓', v358('sandbox-list')],
  ])('%s の決定は、カードをたたまない', async (_, text) => {
    const at = clock()
    await show(live(text))
    at(2_000)
    click(screen.getByTestId('relay-decide'))
    expect(sent()).toHaveLength(1)
    expect(screen.queryByTestId('relay-sent')).toBeNull()
  })

  it.each([
    ['モデルの保存', MODEL],
    ['テーマの選択', fixture('v2.1.354/screens/theme.txt')],
    ['巻き戻しの確かめ', fixture('v2.1.353/screens/rewind-options-noedit.txt')],
  ])('%s は、押すと窓が閉じるのでたたむ', async (_, text) => {
    const at = clock()
    await show(live(text))
    at(2_000)
    click(screen.getByTestId('relay-decide'))
    expect(screen.getByTestId('relay-sent')).toBeInTheDocument()
  })
})

describe('開いた直後の窓（見出しに焦点）でも、行と Enter が効く', () => {
  const HEAD = fixture('v2.1.354/screens/settings-config.txt')
  const TOGGLE = v358('settings-config-toggle').replace('Auto-compact                                off', 'Auto-compact                                on')
  const listed = (text: string) => live(text, { rev: 2 })

  it('今の行を押しても pick を送る', async () => {
    await show(live(HEAD))
    click(onLine())
    await sentBecomes([placed(HEAD, 'Auto-compact  ')])
  })

  it('切り替えだけの窓では、「切り替える」に Enter の札と塗りが付き、Enter も同じ切り替えになる', async () => {
    const at = clock()
    await show(live(v358('settings-config-toggle')))
    at(2_000)
    const main = screen.getByTestId('relay-decide')
    expect(main).toHaveTextContent('切り替えるEnter')
    expect(main).toHaveAttribute('data-on', 'true')
    onFace('Enter')
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toMatch(/^toggle@\d+:Auto-compact /u)
  })

  it('Enter は、その行へ pick を送り、一覧に入ったら続けて1回だけ切り替える', async () => {
    const at = clock()
    await show(live(HEAD))
    at(2_000)
    onFace('Enter')
    expect(sent()).toEqual([placed(HEAD, 'Auto-compact  ')])
    expect(screen.queryByTestId('relay-sent')).toBeNull()
    at(2_200)
    onFace('Enter')
    expect(sent()).toHaveLength(1)
    expect(heldText()).toContain('送っています')
    act(() => patchSessionRelay(CARD, listed(TOGGLE)))
    await waitFor(() => expect(sent()).toHaveLength(2))
    expect(sent()[1]).toBe(placed(TOGGLE, 'Auto-compact  ').replace('pick@', 'toggle@'))
    act(() => patchSessionRelay(CARD, live(TOGGLE, { rev: 3 })))
    expect(sent()).toHaveLength(2)
  })

  it('一覧になるのが遅くても6秒までは決め、返事が無ければ、まだ決めていないと出す', async () => {
    await show(live(HEAD))
    vi.useFakeTimers()
    act(() => vi.advanceTimersByTime(2_000))
    onFace('Enter')
    act(() => vi.advanceTimersByTime(3_000))
    act(() => patchSessionRelay(CARD, listed(TOGGLE)))
    act(() => vi.advanceTimersByTime(100))
    expect(sent()).toHaveLength(2)
    act(() => patchSessionRelay(CARD, live(HEAD, { rev: 3 })))
    act(() => vi.advanceTimersByTime(2_000))
    onFace('Enter')
    act(() => vi.advanceTimersByTime(PICK_WAIT_MS + 10))
    act(() => patchSessionRelay(CARD, listed(TOGGLE)))
    act(() => vi.advanceTimersByTime(100))
    expect(sent()).toHaveLength(3)
    expect(screen.getByTestId('relay-refused')).toHaveTextContent('端末の返事が無かったので、まだ決めていません。もう一度押してください')
  })

  it('一覧になる前に別の行へ印を動かしたら、取り消す', async () => {
    const at = clock()
    await show(live(HEAD))
    at(2_000)
    onFace('Enter')
    onFace('ArrowDown')
    act(() => patchSessionRelay(CARD, listed(TOGGLE)))
    expect(sent().filter((key) => key.startsWith('toggle@'))).toEqual([])
  })

  it('決める段の主のボタンは、今の行で起きることを出す', async () => {
    await show(live(HEAD))
    expect(screen.getByTestId('relay-decide')).toHaveTextContent('切り替える')
    expect(screen.getByTestId('relay-cancel')).toHaveTextContent('戻る')
    act(() => patchSessionRelay(CARD, live(v358('settings-config-toggle'), { rev: 2 })))
    await waitFor(() => expect(screen.getByTestId('relay-title')).toHaveTextContent('設定'))
    expect(screen.getByTestId('relay-decide')).toHaveTextContent('切り替える')
    expect(document.querySelector('[data-testid="relay-toggles"] [data-key="space"]')).toBeNull()
    act(() => patchSessionRelay(CARD, live(v358('settings-config-open'), { rev: 3 })))
    await waitFor(() => expect(screen.getByTestId('relay-decide')).toHaveTextContent('開く'))
  })

  it('指の端末の「切り替える」も、同じ決め方になる', async () => {
    touch.value = true
    const at = clock()
    await show(live(v358('settings-config-toggle')))
    at(2_000)
    click(screen.getByTestId('relay-decide'))
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toMatch(/^toggle@\d+:Auto-compact /u)
  })
})

describe('巻き戻しの確かめの窓', () => {
  it('問い・戻す先の発言・起きること・注意を日本語で出し、英語の文を残さない', async () => {
    await show(live(fixture('v2.1.353/screens/rewind-options-edit.txt')))
    expect(screen.getByTestId('relay-title')).toHaveTextContent('どこまで戻しますか？')
    const quote = screen.getByTestId('relay-quote')
    expect(quote).toHaveTextContent('hello.txt の末尾に「!」を足す小さな作業の計画を立てて、ExitPlanMode で承認を求めて。')
    expect(quote.textContent).not.toContain('│')
    expect(screen.getByTestId('relay-when')).toHaveTextContent('3分前')
    const body = screen.getByTestId('relay-rewind')
    expect(body).toHaveTextContent('会話は、この発言の前に戻ります')
    expect(body).toHaveTextContent('ファイルを戻します')
    expect([...screen.getByTestId('relay-files').querySelectorAll('li')].map((one) => one.textContent)).toEqual([
      'hello.txt',
      'elegant-wiggling-naur-of-3ce88b61-7134-4055-931a-2aaea2b19880.md',
    ])
    expect(body).toHaveTextContent('+1 −12')
    expect(screen.getByTestId('decision-notice')).toHaveTextContent('ファイルは丸ごと戻ります。後からの変更も消えます')
    expect(screen.getByTestId('decision-notice')).toHaveTextContent('コマンドで変えたほかのファイルは戻りません')
    expect(rows().map((one) => one.querySelector('.relay-name')?.textContent)).toContain('ここまでを要約する')
    expect(screen.getByTestId('screen-relay').textContent).not.toMatch(/The conversation|The code will|Restore to|Restored files|ago\)/u)
    expect(rows()[0]).toHaveAttribute('data-on', 'true')
  })

  it('ファイルが1つ・3つ以上・数だけの形も読み、読めない文は原文のまま出す', async () => {
    const base = fixture('v2.1.353/screens/rewind-options-edit.txt')
    const line = 'The code will be restored +1 -12 in hello.txt and elegant-wiggling-naur-of-3ce88b61-7134-4055-931a-2aaea2b19880.md.'
    await show(live(base.replace(line, 'The code will be restored +3 -0 in a.txt, b.txt, and c.txt.')))
    const files = () => [...screen.getByTestId('relay-files').querySelectorAll('li')].map((one) => one.textContent)
    expect(files()).toEqual(['a.txt', 'b.txt', 'c.txt'])
    act(() => patchSessionRelay(CARD, live(base.replace(line, 'The code will be restored +3 -0 in 4 files.'), { rev: 2 })))
    await waitFor(() => expect(screen.getByTestId('relay-rewind')).toHaveTextContent('4個のファイル'))
    act(() => patchSessionRelay(CARD, live(base.replace(line, 'Something unusual happens to the code.'), { rev: 3 })))
    await waitFor(() => expect(screen.getByTestId('relay-rewind')).toHaveTextContent('Something unusual happens to the code.'))
    expect(screen.queryByTestId('relay-screen')).toBeNull()
  })

  const settleWith = async (label: string, name: string) => {
    await show(live(fixture('v2.1.353/screens/rewind-options-edit.txt')))
    const row = () => rows().find((one) => one.textContent?.includes(label))!
    fireEvent.click(row())
    fireEvent.click(row())
    expect(sent().at(-1)).toMatch(new RegExp(`^decide@\\d+:${name}$`, 'u'))
    act(() => settleRelayRewind(CARD))
  }

  it('「会話だけを戻す」を決めて窓が消えたら、戻したことを知らせる', async () => {
    await settleWith('会話だけを戻す', '2\\. Restore conversation')
    expect(screen.getByTestId('rewind-outcome-message')).toHaveTextContent('会話を、その発言の前の状態へ巻き戻しました')
  })

  it('「ここから先を要約する」を決めて窓が消えても、戻したとは言わない', async () => {
    await settleWith('ここから先を要約する', '4\\. Summarize from here')
    expect(screen.queryByTestId('rewind-outcome')).toBeNull()
  })

  it('要約の途中は「要約しています」と、やめるボタン', async () => {
    await show(live(fixture('v2.1.353/screens/rewind-summarizing.txt')))
    expect(screen.getByTestId('relay-title')).toHaveTextContent('要約しています')
    expect(screen.getByTestId('relay-rewind')).toHaveTextContent('この後のやり取りを、要約に置き換えます')
    expect(screen.getByTestId('screen-relay').textContent).not.toMatch(/Summarizing|Messages after/u)
    expect(keyButton('esc')).toHaveTextContent('やめる')
  })
})

describe('指の端末の操作の段', () => {
  it('キーの札を出さず、3つを超える操作は2つと「ほかの操作」にする', async () => {
    touch.value = true
    await show(live(fixture('v2.1.354/screens/resume.txt')))
    const chips = () => [...document.querySelectorAll('[data-testid="relay-actions"] [data-key]')].map((one) => (one as HTMLElement).dataset.key)
    expect(chips()).toEqual(['space', 'ctrl+a'])
    expect(screen.getByTestId('screen-relay').querySelector('[data-testid="relay-actions"] kbd')).toBeNull()
    fireEvent.click(screen.getByTestId('relay-more-actions'))
    expect(chips()).toEqual(['space', 'ctrl+a', 'ctrl+b', 'ctrl+w', 'ctrl+r', 'ctrl+e'])
  })

  it('PC では全部出す', async () => {
    await show(live(fixture('v2.1.354/screens/resume.txt')))
    expect(screen.queryByTestId('relay-more-actions')).toBeNull()
    expect(document.querySelectorAll('[data-testid="relay-actions"] [data-key]')).toHaveLength(6)
  })
})

describe('許可の窓の小さい穴', () => {
  it('隠れた行の知らせは、上か下かを言わない', async () => {
    await show(live(v358('permission-bash-short').replace(' Do you want', ' ↓ 3 more lines\n Do you want')))
    expect(screen.getByTestId('relay-body')).toHaveTextContent('長いため、3行はここに出ていません')
  })

  it('頭が読めない窓の見出しは、この操作を許可しますか？', async () => {
    await show(live('  Something\n  Do you want to proceed?\n  ❯ 1. Yes\n    2. No\n\n  Esc to cancel'))
    expect(screen.getByTestId('relay-title')).toHaveTextContent('この操作を許可しますか？')
  })

  it('作業役の許可の窓は「Esc」の札を出さない', async () => {
    await show(live(v358('permission-bash-subagent')))
    const deny = rows().find((one) => one.textContent?.includes('拒否'))!
    expect(deny.textContent).not.toContain('Esc')
  })
})

describe('道具の許可の窓は、日本語のカードになる', () => {
  const body = () => screen.getByTestId('screen-relay')

  it('外部の道具は、題とサーバーの名前・渡す値・折り畳んだ説明を出す', async () => {
    await show(live(v358('permission-mcp')))
    expect(screen.getByTestId('decision-kind')).toHaveTextContent('外部の道具')
    expect(screen.getByTestId('decision-kind-detail')).toHaveTextContent('notes')
    expect(screen.getByTestId('relay-title')).toHaveTextContent('Create Page')
    const args = screen.getByTestId('relay-args')
    expect([...args.querySelectorAll('dt')].map((one) => one.textContent)).toEqual(['title', 'body', 'tags'])
    expect(args.querySelector('dd')).toHaveTextContent(/^週次の打ち合わせ$/u)
    const about = screen.getByTestId('relay-about')
    expect(about.tagName).toBe('DETAILS')
    expect(about.querySelector('summary')).toHaveTextContent('この道具の説明')
    expect(about).toHaveTextContent('Create a page in the notes app.')
    expect(body().textContent).not.toMatch(/About the|Tool use|\(MCP\)/u)
    expect(body()).toHaveTextContent('このフォルダではもう聞かないnotes — Create Page')
  })

  it('改行のある値は、つなげず本文の面に出す', async () => {
    await show(live(v358('permission-mcp-multiline')))
    const long = screen.getByTestId('relay-arg-long')
    expect(long.textContent).toBe('# Agenda\n\n- progress\n- plan for next week\n- blockers')
  })

  it('折り返した長い値は、1つの文につなぐ', async () => {
    await show(live(v358('permission-mcp-long')))
    const long = screen.getByTestId('relay-arg-long').textContent!
    expect(long).not.toMatch(/[│\n]/u)
    expect(long.startsWith('進み具合の報告と、来週の予定の確認をする。')).toBe(true)
    expect(long).toContain('来週の予定の確認をする。進み具合')
  })

  it('値の無い道具は、値の欄を出さない', async () => {
    await show(live(v358('permission-mcp-empty')))
    expect(screen.getByTestId('relay-title')).toHaveTextContent('List Pages')
    expect(screen.queryByTestId('relay-args')).toBeNull()
    expect(screen.getByTestId('relay-about')).toHaveTextContent('List pages in the notes app.')
  })

  it('検索は、見出しに検索の言葉を出し、探す先を添える', async () => {
    await show(live(v358('permission-websearch-long')))
    expect(screen.getByTestId('decision-kind')).toHaveTextContent('ウェブ検索')
    expect(screen.getByTestId('relay-title')).toHaveTextContent(
      'how to handle tokio broadcast channel lagged receivers in axum websocket handlers without losing state updates',
    )
    expect(screen.getByTestId('relay-body')).toHaveTextContent('探す先docs.rs, tokio.rs')
    expect(body().textContent).not.toMatch(/Claude wants|only allowing|Web Search\(/u)
  })

  it('読み取りは、ファイルの名前とパス', async () => {
    await show(live(v358('permission-read')))
    expect(screen.getByTestId('decision-kind')).toHaveTextContent('ファイルの読み取り')
    expect(screen.getByTestId('relay-title')).toHaveTextContent('hostname')
    expect(screen.getByTestId('decision-path')).toHaveTextContent('/etc/hostname')
    expect(body()).toHaveTextContent('このセッションの間は許可/etcの読み取り')
    expect(body().textContent).not.toContain('Read(')
  })

  it('スキルは、名前と説明の文', async () => {
    await show(live(v358('permission-skill')))
    expect(screen.getByTestId('decision-kind')).toHaveTextContent('スキルの実行')
    expect(screen.getByTestId('relay-title')).toHaveTextContent('risky')
    expect(screen.getByTestId('relay-body')).toHaveTextContent('Summarize notes and post.')
    expect(body()).toHaveTextContent('このフォルダではもう聞かないrisky')
    expect(body().textContent).not.toMatch(/Use skill|Claude may use/u)
  })
})

describe('手元の印と端末の印がずれない', () => {
  const TOGGLE = v358('settings-config-toggle')
  const moved = (by: number, foot?: string) => {
    const lines = TOGGLE.split('\n')
    const first = lines.findIndex((line) => /^\s*❯ Auto-compact /u.test(line))
    lines[first] = lines[first].replace('  ❯ ', '    ')
    lines[first + by] = lines[first + by].replace(/^ {4}/u, '  ❯ ')
    const text = lines.join('\n')
    return foot ? text.replace('space to toggle', foot) : text
  }
  const line = (at: number) => screen.getAllByTestId('relay-line')[at]
  const terminal = async (by: number, rev: number, foot?: string) => {
    act(() => patchSessionRelay(CARD, live(moved(by, foot), { rev })))
    await waitFor(() => expect(within(line(by)).getByTestId('relay-cursor-line')).toBeInTheDocument())
  }

  it('操作の段の ↓ は、手元の印ごと次の行へ動かす', async () => {
    touch.value = true
    const at = clock()
    await show(live(TOGGLE))
    at(2_000)
    click(line(3))
    await waitFor(() => expect(sent()).toHaveLength(1))
    await terminal(3, 2)
    click(keyButton('down')!)
    expect(onLine()).toBe(line(4))
  })

  it('PageDown を送る時は手元の印を捨て、端末の印に従う', async () => {
    const at = clock()
    await show(live(TOGGLE))
    at(2_000)
    onFace('ArrowDown')
    await waitFor(() => expect(sent()).toHaveLength(1))
    await terminal(1, 2)
    onFace('PageDown')
    await terminal(9, 3)
    expect(onLine()).toBe(line(9))
  })

  it('値の列がある窓で端末より先の行を決める時は、着いてから、その行の案内で決める', async () => {
    const at = clock()
    await show(live(TOGGLE))
    at(2_000)
    click(line(8))
    onFace('Enter')
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toMatch(/^pick@/u)
    expect(screen.getByTestId('relay-decide')).not.toHaveTextContent(/切り替える|開く/u)
    expect(within(line(8)).getByTestId('relay-pending')).toBeInTheDocument()
    act(() => patchSessionRelay(CARD, live(moved(8, 'enter to open'), { rev: 2 })))
    await waitFor(() => expect(sent()).toHaveLength(2))
    expect(sent()[1]).toMatch(/^decide@/u)
  })
})

describe('端末の選択の小さい穴', () => {
  it('Shift+Tab を持つ許可の窓では、出た直後の Shift+Tab を止め、その行に札を出す', async () => {
    forgetAsks()
    const at = clock()
    await show(live(v358('permission-edit')))
    at(300)
    const face = screen.getByTestId('screen-relay')
    act(() => face.focus())
    fireEvent.keyDown(face, { key: 'Tab', shiftKey: true })
    expect(sent()).toEqual([])
    expect(heldText()).toContain('送っていません')
    const marked = rows().filter((one) => one.getAttribute('aria-keyshortcuts') === 'Shift+Tab')
    expect(marked).toHaveLength(1)
    expect(marked[0]).toHaveTextContent('書き換えを自動で許可')
    at(1_500)
    fireEvent.keyDown(face, { key: 'Tab', shiftKey: true })
    expect(sent()).toEqual(['shift+tab'])
  })

  it('Esc と「やめる」は、送っている間「閉じています」と出す', async () => {
    const at = clock()
    await show(model)
    at(2_000)
    click(screen.getByTestId('relay-cancel'))
    expect(screen.getByTestId('relay-sent')).toHaveTextContent('閉じています')
    expect(screen.getByTestId('relay-sent')).not.toHaveTextContent(RELAY_SENT)
  })

  it('操作の段の畳みは「たたむ」で、窓が替わると閉じた形に戻る', async () => {
    touch.value = true
    const RESUME = fixture('v2.1.354/screens/resume.txt')
    await show(live(RESUME))
    const chips = () => document.querySelectorAll('[data-testid="relay-actions"] [data-key]').length
    fireEvent.click(screen.getByTestId('relay-more-actions'))
    expect(screen.getByTestId('relay-more-actions')).toHaveTextContent('たたむ')
    expect(chips()).toBe(6)
    await swap(live(RESUME.replace('Resume session', 'Resume session here'), { rev: 2 }), '再開')
    await waitFor(() => expect(chips()).toBe(2))
    expect(screen.getByTestId('relay-more-actions')).toHaveTextContent('ほかの操作')
  })

  it('入れ替わった直後の行の1回目の押下も、理由を1行出す', async () => {
    const at = clock()
    await show(model)
    at(5_000)
    await swap({ ...model, text: MODEL.replace('Select model', 'Switch model?'), rev: 2 }, 'Switch model?')
    at(5_100)
    click(row('Sonnet'))
    expect(heldText()).toContain('送っていません')
  })
})

describe('キーで焦点を置いた行', () => {
  it('焦点の行へ印を動かし、端末の印も合わせる', async () => {
    await show(model)
    const original = Element.prototype.matches
    vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) {
      return selector === ':focus-visible' ? true : original.call(this, selector)
    })
    const other = screen.getAllByTestId('relay-option').find((one) => one.getAttribute('aria-current') !== 'true')!
    act(() => other.focus())
    expect(other).toHaveAttribute('aria-current', 'true')
    await waitFor(() => expect(sent()).toHaveLength(1))
    expect(sent()[0]).toMatch(/^pick@/u)
  })

  it('行に焦点がある時に矢印を押すと、焦点の輪を行に残さず、印だけを次の行へ動かす', async () => {
    await show(model)
    const rows = screen.getAllByTestId('relay-option')
    const at = rows.findIndex((one) => one.getAttribute('aria-current') === 'true')
    act(() => rows[at].focus())
    fireEvent.keyDown(rows[at], { key: 'ArrowDown' })
    expect(screen.getAllByTestId('relay-option')[at + 1]).toHaveAttribute('aria-current', 'true')
    expect(document.activeElement).not.toBe(rows[at])
    expect(document.activeElement).toBe(screen.getByTestId('screen-relay'))
  })
})

describe('大きい2つのボタンを矢印で歩く', () => {
  const onButton = () => rows().find((one) => one.getAttribute('data-on') === 'true')!.textContent
  const BASH = v358('permission-bash-short')

  it('許可の窓は 許可 → 下の小さい物 → 拒否 の順に ↑↓、← → は大きいボタンへ。矢印は端末へ送らない', async () => {
    await show(live(BASH))
    const walk = (key: string) => {
      press(key)
      return onButton()
    }
    expect(onButton()).toContain('許可')
    expect(walk('ArrowDown')).toContain('次から聞かないbash cmd.txt')
    expect(walk('ArrowDown')).toContain('自動モードに切り替えて許可')
    expect(walk('ArrowDown')).toContain('拒否')
    expect(walk('ArrowDown')).toContain('拒否')
    expect(walk('ArrowUp')).toContain('自動モードに切り替えて許可')
    expect(walk('ArrowLeft')).toContain('許可')
    expect(walk('ArrowRight')).toContain('拒否')
    expect(walk('ArrowRight')).toContain('拒否')
    expect(sent().filter((key) => !key.startsWith('pick@'))).toEqual([])
  })

  it('信用の窓は、端末の並びと逆でも → が右の「やめて終わる」、← が左の「信用して進む」', async () => {
    await show(live(v358('trust-folder')))
    press('ArrowLeft')
    expect(onButton()).toContain('信用して進む')
    press('ArrowRight')
    expect(onButton()).toContain('やめて終わる')
    press('ArrowUp')
    expect(onButton()).toContain('信用して進む')
    press('ArrowDown')
    expect(onButton()).toContain('やめて終わる')
    expect(sent().filter((key) => !key.startsWith('pick@'))).toEqual([])
  })

  it('一覧の下の「決める」「戻る」も ←→ で移り、Enter は印の付いた方を押す。↑↓ で一覧へ戻ると「決める」に戻る', async () => {
    await show(live(fixture('v2.1.353/screens/rewind-options-edit.txt')))
    const on = () => document.querySelector('.decision-pair button[data-on="true"]')?.textContent
    expect(on()).toBe('決めるEnter')
    press('ArrowRight')
    expect(on()).toBe('戻るEnterEsc')
    press('ArrowDown')
    expect(on()).toBe('決めるEnter')
    expect(rows()[1]).toHaveAttribute('data-on', 'true')
    press('ArrowRight')
    press('ArrowLeft')
    expect(on()).toBe('決めるEnter')
    expect(sent().filter((key) => !key.startsWith('pick@'))).toEqual([])
    press('ArrowRight')
    press('Enter')
    expect(sent().at(-1)).toBe('esc')
  })

  it('端末の側で ←→ を使う窓では、今までどおり端末へ送る', async () => {
    await show(live(v358('plugin-discover')))
    press('ArrowRight')
    expect(sent()).toContain('right')
  })
})

describe('一言そえて答えるは、手元の入力欄', () => {
  const BASH = v358('permission-bash-short')
  const at = (cursor: 1 | 4, one = 'Yes', four = 'No') =>
    BASH.replace(' ❯ 1. Yes', `${cursor === 1 ? ' ❯' : '  '} 1. ${one}`).replace('   4. No', `${cursor === 4 ? ' ❯' : '  '} 4. ${four}`)
  const box = () => screen.getByTestId('relay-amend') as HTMLTextAreaElement
  const write = (text: string) => fireEvent.change(box(), { target: { value: text } })
  const submit = () => fireEvent.click(screen.getByTestId('relay-amend-send'))
  const terminal = (text: string, rev: number, extra: Partial<ScreenRelay> = {}) =>
    act(() => patchSessionRelay(CARD, live(text.replace(' tab to amend ·', ''), { rev, ...extra })))

  it('Tab でも押しても、端末へは送らずに入力欄へ。Esc と「戻る」は元のカードへ、書いた字は残る', async () => {
    await show(live(BASH))
    expect(press('Tab')).toBe(false)
    expect(sent()).toEqual([])
    expect(box()).toHaveAccessibleName('許可して、次にすることを伝える')
    expect(document.activeElement).toBe(box())
    expect(screen.getByTestId('relay-amend-send')).toHaveTextContent('許可する')
    write('先に一覧を見せて')
    fireEvent.keyDown(box(), { key: 'Escape' })
    expect(screen.queryByTestId('relay-amend')).toBeNull()
    fireEvent.click(keyButton('tab')!)
    expect(box()).toHaveValue('先に一覧を見せて')
    fireEvent.click(screen.getByTestId('relay-amend-back'))
    expect(rows().length).toBeGreaterThan(0)
    expect(sent()).toEqual([])
  })

  it('入力欄の字は、端末へ送らない', async () => {
    await show(live(BASH))
    press('Tab')
    for (const key of ['a', '1', ' ', 'Enter', 'ArrowUp', 'Tab']) fireEvent.keyDown(box(), { key })
    expect(sent()).toEqual([])
    expect(box()).toBeInTheDocument()
  })

  it('許可に一言：tab → 名前が変わったら字 → 打った字が出たら enter', async () => {
    await show(live(BASH))
    press('Tab')
    write('終わったら\n知らせて')
    submit()
    await sentBecomes(['tab'])
    terminal(at(1, 'Yes, and tell Claude what to do next'), 2)
    await sentBecomes(['tab', 'text:終わったら 知らせて'])
    terminal(at(1, 'Yes, 終わったら'), 3)
    expect(sent()).toHaveLength(2)
    terminal(at(1, 'Yes, 終わったら 知らせて'), 4)
    await sentBecomes(['tab', 'text:終わったら 知らせて', 'enter'])
    expect(screen.getByTestId('relay-sent')).toBeInTheDocument()
  })

  it('印が拒否なら拒否に添える。印を端末で合わせてから tab。折り返した続きまで見て決める', async () => {
    await show(live(BASH))
    press('ArrowRight')
    press('Tab')
    expect(box()).toHaveAccessibleName('拒否して、代わりにすることを伝える')
    expect(screen.getByTestId('relay-amend-send')).toHaveTextContent('拒否する')
    const text = '今は実行しないで、先にフォルダの中身を一覧で見せて。そのあとで同じ結果を画面に出すだけの形に書き直して、もう一度たずねてください。'
    write(text)
    submit()
    await waitFor(() => expect(sent().at(-1)).toMatch(/^pick@/u))
    expect(sent()).not.toContain('tab')
    terminal(at(4).replace('   1. Yes', '   1. Yes'), 2)
    await waitFor(() => expect(sent().at(-1)).toBe('tab'))
    terminal(at(4, 'Yes', 'No, and tell Claude what to do differently'), 3)
    await waitFor(() => expect(sent().at(-1)).toMatch(/^text:/u))
    expect(sent().filter((key) => key.startsWith('text:')).map((key) => key.slice(5)).join('')).toBe(text)
    terminal(at(4, 'Yes', `No, ${text.slice(0, 40)}`), 4)
    expect(sent()).not.toContain('enter')
    terminal(at(4, 'Yes', `No, ${text.slice(0, 40)}\n          ${text.slice(40)}`), 5)
    await waitFor(() => expect(sent().at(-1)).toBe('enter'))
  })

  it('4秒たっても次の形にならなければ止めて断り、書いた字は残す', async () => {
    await show(live(BASH))
    press('Tab')
    write('先に見せて')
    vi.useFakeTimers()
    submit()
    expect(sent()).toEqual(['tab'])
    act(() => vi.advanceTimersByTime(4_100))
    expect(screen.getByTestId('relay-refused')).toHaveTextContent('ターミナルが受け取りませんでした')
    expect(box()).toHaveValue('先に見せて')
    terminal(at(1, 'Yes, and tell Claude what to do next'), 2)
    expect(sent()).toEqual(['tab'])
    expect(document.activeElement).toBe(box())
  })

  it('送る前に別の確認に替わったら、入力欄を閉じる', async () => {
    await show(live(BASH))
    press('Tab')
    write('先に見せて')
    act(() => patchSessionRelay(CARD, live(BASH.replace('bash cmd.txt\n╌', 'rm -r build\n╌'), { rev: 2 })))
    await waitFor(() => expect(screen.queryByTestId('relay-amend')).toBeNull())
    expect(sent()).toEqual([])
  })

  it('送りかけて端末に字が残ったまま「戻る」と、tab を送って消す', async () => {
    await show(live(BASH))
    press('Tab')
    write('先に見せて')
    submit()
    await sentBecomes(['tab'])
    terminal(at(1, 'Yes, and tell Claude what to do next'), 2)
    await sentBecomes(['tab', 'text:先に見せて'])
    fireEvent.click(screen.getByTestId('relay-amend-back'))
    expect(sent()).toEqual(['tab', 'text:先に見せて', 'tab'])
  })

  it('途中で別の確認に替わったら、送らずに閉じる', async () => {
    await show(live(BASH))
    press('Tab')
    write('先に見せて')
    submit()
    await sentBecomes(['tab'])
    terminal(BASH.replace('bash cmd.txt\n╌', 'rm -r build\n╌'), 2)
    await waitFor(() => expect(screen.queryByTestId('relay-amend')).toBeNull())
    expect(sent()).toEqual(['tab'])
  })
})

describe('端末の案内に Tab が無い確認では、Tab をブラウザに任せる', () => {
  it.each(['trust-folder', 'permission-webfetch'])('%s', async (name) => {
    await show(live(v358(name)))
    expect(press('Tab')).toBe(true)
    expect(press('Tab', { shiftKey: true })).toBe(true)
    expect(sent()).toEqual([])
  })

  it('案内が「shift+tab」の許可の窓では、Shift+Tab は今までどおり送る', async () => {
    await show(live(v358('permission-edit')))
    press('Tab', { shiftKey: true })
    expect(sent()).toEqual(['shift+tab'])
  })
})
