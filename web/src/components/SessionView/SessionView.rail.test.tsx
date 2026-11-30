import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionView } from './SessionView'
import { RAIL_LABEL } from '@/lib/railPanes'
import type { SessionMeta } from '@/lib/protocol'
import { applySessionSnapshot, clearSessions } from '@/stores/sessions'
import { clearProjects } from '@/stores/projects'
import { useSettingsStore } from '@/stores/settings'
import { settingsFixture } from '@/test/fixtures'

/**
 * セッション専用画面のレール（`session-rail`）の面の行き来を、本物の区画で描いて見る。
 *
 * 横並び（`compact`）の区画は、レールを自分では持たず、PJT 専用画面のレールの面になる
 * （そちらは `GroupView.rail.test.tsx`）。
 */

const CARD = '11111111-2222-3333-4444-555555555555'
const NOW = 1_700_000_000_000

const META: SessionMeta = {
  card_id: CARD,
  project: '/home/example/dev/app',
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
}

function renderView(compact = false) {
  return render(
    <MemoryRouter>
      <SessionView cardId={CARD} compact={compact} />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  clearSessions()
  clearProjects()
  globalThis.localStorage.clear()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
  useSettingsStore.setState({ settings: settingsFixture(), loading: false, lastError: null })
  applySessionSnapshot([META])
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  clearSessions()
})

describe('セッション専用画面のレールの面', () => {
  it('レールに「面の並び」の読み上げが付く', () => {
    renderView()
    const rail = screen.getByTestId('session-rail')
    expect(rail).toHaveAttribute('role', 'group')
    expect(rail).toHaveAttribute('aria-label', RAIL_LABEL)
    expect(rail).not.toHaveAttribute('tabindex')
  })

  it('セッションの面が「N面中のM面目」を持ち、タブ停止になる', () => {
    renderView()
    const rail = screen.getByTestId('session-rail')
    const panes = rail.querySelectorAll(':scope > [data-rail-pane]')
    expect(panes).toHaveLength(1)
    expect(panes[0]).toHaveAttribute('aria-label', '1面中の1面目：セッション')
    expect(panes[0]).toHaveAttribute('role', 'group')
    expect(panes[0]).toHaveAttribute('tabindex', '0')
  })

  it('区画そのもの（section）は面ではない', () => {
    renderView()
    const view = screen.getByTestId('session-view')
    expect(view).not.toHaveAttribute('data-rail-pane')
    expect(view).not.toHaveAttribute('aria-label')
  })
})

describe('横並び（compact）の区画', () => {
  it('自分ではレールを持たず、区画そのものが面の印を持つ（親のレールが数える）', () => {
    renderView(true)
    expect(screen.queryByTestId('session-rail')).toBeNull()
    const view = screen.getByTestId('session-view')
    expect(view).toHaveAttribute('data-rail-pane')
    expect(view.getAttribute('data-rail-title')).toBe('app')
  })

  it('中のセッションの面の印は、レールの直接の子ではないので数えられない', () => {
    renderView(true)
    const view = screen.getByTestId('session-view')
    const inner = view.querySelector('[data-rail-pane][data-rail-title="セッション"]')
    expect(inner).not.toBeNull()
    expect(inner).not.toHaveAttribute('aria-label')
    expect(inner).not.toHaveAttribute('tabindex')
  })
})
