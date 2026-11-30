import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GroupView } from '@/components/GroupView/GroupView'
import { RAIL_LABEL } from '@/lib/railPanes'
import type { SessionMeta } from '@/lib/protocol'
import { applySessionSnapshot, clearSessions } from '@/stores/sessions'
import { clearProjects } from '@/stores/projects'
import { useSettingsStore } from '@/stores/settings'
import { settingsFixture } from '@/test/fixtures'

/**
 * PJT 専用画面のレールを、**本物のセッションの区画で**描いて、面の行き来が入っていることを見る。
 *
 * `GroupView.test.tsx` は区画を差し替えている（配置を見るため）。差し替えた区画には面の印が
 * 無いので、**配線は本物でしか確かめられない**。
 */

const HOST = 'local'
const PROJECT = '/home/example/dev/app'
const NOW = 1_700_000_000_000

function meta(cardId: string, position: number): SessionMeta {
  return {
    card_id: cardId,
    project: PROJECT,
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
    position,
    nickname: null,
    branched_from: null,
    context_usage: null,
    rate_limits: null,
    cost: null,
  }
}

function show() {
  return render(
    <MemoryRouter>
      <GroupView host={HOST} project={PROJECT} />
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
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ path: PROJECT, entries: [], truncated: false }), {
          status: 200,
        }),
    ),
  )
  useSettingsStore.setState({ settings: settingsFixture(), loading: false, lastError: null })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  clearSessions()
})

describe('PJT 専用画面のレールの面', () => {
  it('レールに「面の並び」の読み上げが付く', () => {
    applySessionSnapshot([meta('c1', 0), meta('c2', 1)])
    show()

    const rail = screen.getByTestId('group-rail')
    expect(rail).toHaveAttribute('role', 'group')
    expect(rail).toHaveAttribute('aria-label', RAIL_LABEL)
    expect(rail).not.toHaveAttribute('tabindex')
  })

  it('セッションの区画が「N面中のM面目」を持ち、タブ停止は最初の1つだけ', () => {
    applySessionSnapshot([meta('c1', 0), meta('c2', 1), meta('c3', 2)])
    show()

    const views = screen.getAllByTestId('session-view')
    expect(views).toHaveLength(3)
    views.forEach((view, index) => {
      expect(view.getAttribute('aria-label')).toBe(`3面中の${index + 1}面目：app`)
      expect(view).toHaveAttribute('role', 'group')
      expect(view).toHaveAttribute('aria-roledescription', '面')
    })
    expect(views.map((view) => view.getAttribute('tabindex'))).toEqual(['0', null, null])
  })

  it('区画に焦点を当てて → を押すと、次の区画へ焦点が移る', () => {
    applySessionSnapshot([meta('c1', 0), meta('c2', 1)])
    show()
    const rail = screen.getByTestId('group-rail')
    rail.scrollTo = vi.fn()
    const [first, second] = screen.getAllByTestId('session-view')

    first!.focus()
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(first!, { key: 'ArrowRight' })

    expect(document.activeElement).toBe(second)
    expect(second).toHaveAttribute('tabindex', '0')
    expect(first).not.toHaveAttribute('tabindex')
    expect(rail.scrollTo).toHaveBeenCalledTimes(1)
  })

  it('セッションが 0 本でも、レールは読み上げの名前を持つ（面が無いだけ）', () => {
    show()
    const rail = screen.getByTestId('group-rail')
    expect(rail).toHaveAttribute('role', 'group')
    expect(rail.querySelectorAll('[data-rail-pane]')).toHaveLength(0)
  })
})
