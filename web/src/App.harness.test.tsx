import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { BASE_TITLE } from '@/lib/documentTitle'
import type { ProjectView, SessionMeta } from '@/lib/protocol'
import { useAuthStore } from '@/stores/auth'
import { applyProjectSnapshot, clearProjects } from '@/stores/projects'
import { clearSelection, getSelection, toggleSelect } from '@/stores/selection'
import { applySessionSnapshot, clearSessions } from '@/stores/sessions'
import { useSettingsStore } from '@/stores/settings'
import { useWsStore } from '@/stores/ws'
import { settingsFixture } from '@/test/fixtures'

const CARD = '11111111-2222-3333-4444-555555555555'
const WORK_DIR = '/home/example/dev/家計簿'
const NOW = 1_700_000_000_000

const OPEN_MODE = JSON.stringify({
  mode: 'open',
  authenticated: true,
  account: null,
  is_admin: false,
  setup_open: false,
  from_loopback: true,
})

class FakeWebSocket {
  static readonly OPEN = 1
  static readonly CLOSED = 3
  binaryType = 'blob'
  readyState = 0
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  send() {}
  close() {}
}

function project(path: string, overrides: Partial<ProjectView> = {}): ProjectView {
  return {
    id: path,
    host: 'local',
    path,
    created_at: NOW,
    position: 0,
    kind: 'project',
    ...overrides,
  }
}

function meta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    card_id: CARD,
    project: WORK_DIR,
    claude_session_id: null,
    resumed_from: null,
    permission_mode: 'default',
    model: null,
    model_label: null,
    model_requested: null,
    status: { kind: 'working' },
    subagent_active: 0,
    last_activity_at: NOW,
    last_assistant_message: null,
    created_at: NOW,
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
    ...overrides,
  }
}


function 開く(path: string) {
  window.history.pushState({}, '', path)
  return render(<App />)
}

const HARNESS_DIR = '/home/example/.claude'
const HARNESS_CARD = '99999999-2222-3333-4444-555555555555'

beforeEach(() => {
  document.title = BASE_TITLE
  clearSelection()
  useSettingsStore.setState({ settings: settingsFixture() })
  useAuthStore.setState({
    auth: {
      mode: 'open',
      authenticated: false,
      account: null,
      is_admin: false,
      setup_open: false,
      from_loopback: false,
    },
    loading: true,
    lastError: null,
    serverChanged: false,
  })
  vi.stubGlobal('WebSocket', FakeWebSocket)
  const frames = [
    project(WORK_DIR, { position: 0 }),
    project(HARNESS_DIR, { position: 1, kind: 'harness' }),
  ]
  const cards = [meta(), meta({ card_id: HARNESS_CARD, project: HARNESS_DIR })]
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/me') {
        return new Response(OPEN_MODE, { status: 200 })
      }
      if (url === '/api/settings') {
        return new Response(JSON.stringify(settingsFixture()), { status: 200 })
      }
      if (url === '/api/projects') {
        return new Response(JSON.stringify(frames), { status: 200 })
      }
      if (url === '/api/sessions') {
        return new Response(JSON.stringify(cards), { status: 200 })
      }
      if (url.startsWith('/api/hosts/')) {
        return new Response(
          JSON.stringify({ path: HARNESS_DIR, entries: [], truncated: false }),
          { status: 200 },
        )
      }
      return new Response('[]', { status: 200 })
    }),
  )
  applyProjectSnapshot(frames)
  applySessionSnapshot(cards)
})

afterEach(() => {
  useWsStore.getState().disconnect()
  clearSessions()
  clearProjects()
  clearSelection()
  vi.unstubAllGlobals()
  window.history.pushState({}, '', '/')
  document.title = BASE_TITLE
})

function shownProjects(): string[] {
  return screen.queryAllByTestId('project-group').map((node) => node.getAttribute('data-project') ?? '')
}

describe('ハーネスの一覧', () => {
  it('PJT の一覧にはハーネスの枠が出ない', async () => {
    開く('/')

    await screen.findByTestId('section-switch')

    expect(shownProjects()).toEqual([WORK_DIR])
  })

  it('/harness を直接開くと、ハーネスの枠だけが出て、切り替えの印もそちらに付く', async () => {
    開く('/harness')

    await screen.findByTestId('section-switch')

    expect(shownProjects()).toEqual([HARNESS_DIR])
    expect(screen.getByTestId('section-link-harness')).toHaveAttribute('aria-current', 'page')
  })

  it('切り替えを押すと一覧が入れ替わり、URL も動く', async () => {
    開く('/')
    await screen.findByTestId('section-switch')

    await userEvent.click(screen.getByTestId('section-link-harness'))

    await waitFor(() => expect(shownProjects()).toEqual([HARNESS_DIR]))
    expect(window.location.pathname).toBe('/harness')

    await userEvent.click(screen.getByTestId('section-link-project'))

    await waitFor(() => expect(shownProjects()).toEqual([WORK_DIR]))
    expect(window.location.pathname).toBe('/')
  })

  it('切り替えたら、一覧の部品は作り直され、前の状態を持ち越さない', async () => {
    開く('/')
    await screen.findByTestId('section-switch')
    const before = screen.getByTestId('tile-grid')

    await userEvent.click(screen.getByTestId('section-link-harness'))

    await waitFor(() => expect(shownProjects()).toEqual([HARNESS_DIR]))
    expect(screen.getByTestId('tile-grid')).not.toBe(before)
  })

  it('切り替えたら、見えなくなった枠やカードの選択は持ち越さない', async () => {
    開く('/')
    await screen.findByTestId('section-switch')
    act(() => toggleSelect('card', CARD))
    expect(getSelection().ids).toEqual([CARD])

    await userEvent.click(screen.getByTestId('section-link-harness'))

    await waitFor(() => expect(shownProjects()).toEqual([HARNESS_DIR]))
    expect(getSelection().ids).toEqual([])
  })

  it('別の画面から一覧へ戻っただけでは、選択を消さない', async () => {
    開く('/')
    await screen.findByTestId('section-switch')
    act(() => toggleSelect('card', CARD))

    act(() => {
      window.history.pushState({}, '', `/p/local/${encodeURIComponent(WORK_DIR)}`)
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(await screen.findByTestId('group-view')).toBeInTheDocument()
    act(() => window.history.back())

    await screen.findByTestId('section-switch')
    expect(window.location.pathname).toBe('/')
    expect(getSelection().ids).toEqual([CARD])
  })

  it('追加ボタンの名前も、一覧の種類に合わせて入れ替わる', async () => {
    開く('/')
    expect(await screen.findByTestId('project-add-open')).toHaveAttribute('aria-label', 'PJT を追加')

    await userEvent.click(screen.getByTestId('section-link-harness'))

    await waitFor(() =>
      expect(screen.getByTestId('project-add-open')).toHaveAttribute(
        'aria-label',
        '設定フォルダを追加',
      ),
    )
  })

  it('ハーネスの枠の画面を読み込み直しても開き、✕ は置かない（戻る道はロゴ）', async () => {
    開く(`/p/local/${encodeURIComponent(HARNESS_DIR)}`)

    expect(await screen.findByTestId('group-view')).toBeInTheDocument()
    expect(screen.queryByTestId('close-group')).toBeNull()
    // **アプリの帯のロゴは残る**（一覧へ戻る道。ハーネスでは PJT の一覧へ行く）
    expect(screen.getByRole('link', { name: 'AgentDashboard' })).toBeInTheDocument()
  })

  it('ハーネスのカードのセッション専用画面の ✕ も、ハーネスの一覧へ戻る', async () => {
    開く(`/s/${HARNESS_CARD}`)

    const close = await screen.findByTestId('close-session')
    await userEvent.click(close)

    await waitFor(() => expect(window.location.pathname).toBe('/harness'))
  })

  it('PJT のカードのセッション専用画面の ✕ は、PJT の一覧へ戻る', async () => {
    開く(`/s/${CARD}`)

    await userEvent.click(await screen.findByTestId('close-session'))

    await waitFor(() => expect(window.location.pathname).toBe('/'))
  })
})
