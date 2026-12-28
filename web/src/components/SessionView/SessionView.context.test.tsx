import { act, cleanup, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionView } from './SessionView'
import { useOpenSubagent } from '@/lib/subagentSheetContext'
import type { SessionMeta } from '@/lib/protocol'
import { applySessionSnapshot, clearSessions } from '@/stores/sessions'
import { useSettingsStore } from '@/stores/settings'
import { settingsFixture } from '@/test/fixtures'

/**
 * 履歴の行は、サブエージェントを開く関数を context で受け取る。**区画が描き直されても
 * 同じ関数を渡す**——作り直すと、全部の行がマークダウンを読み直す（画面の固まりの元）。
 */
const 受け取った: unknown[] = []

vi.mock('@/components/TranscriptTree/TranscriptTree', () => ({
  TranscriptTree: function 受け取るだけ() {
    受け取った.push(useOpenSubagent())
    return null
  },
}))

const CARD = '11111111-2222-3333-4444-555555555555'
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
}

beforeEach(() => {
  受け取った.length = 0
  clearSessions()
  useSettingsStore.setState({ settings: settingsFixture(), loading: false, lastError: null })
  applySessionSnapshot([META])
})

afterEach(() => {
  cleanup()
  clearSessions()
})

describe('履歴の行へ渡す口', () => {
  it('区画が描き直されても、同じ関数を渡す', () => {
    render(
      <MemoryRouter>
        <SessionView cardId={CARD} compact />
      </MemoryRouter>,
    )
    act(() => {
      applySessionSnapshot([{ ...META, last_activity_at: 1_700_000_060_000 }])
    })
    expect(受け取った.length).toBeGreaterThan(1)
    expect(受け取った[0]).toBeTypeOf('function')
    expect(new Set(受け取った).size).toBe(1)
  })
})
