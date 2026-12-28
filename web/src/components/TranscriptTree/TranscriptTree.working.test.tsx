import { act, render, waitFor, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionMeta, SessionStatus, TreeNode } from '@/lib/protocol'
import { applySessionSnapshot, clearSessions, upsertSession } from '@/stores/sessions'
import { useSettingsStore } from '@/stores/settings'
import { appendNodes, clearAllTranscripts, updateFoldStatus } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'
import { settingsFixture } from '@/test/fixtures'
import { TranscriptTree } from './TranscriptTree'

const CARD = '11111111-2222-3333-4444-555555555555'
const NOW = 1_700_000_000_000

function meta(status: SessionStatus): SessionMeta {
  return {
    card_id: CARD,
    project: '/home/example/dev/app',
    claude_session_id: null,
    resumed_from: null,
    permission_mode: null,
    model: null,
    model_label: null,
    model_requested: null,
    status,
    subagent_active: 0,
    last_activity_at: NOW,
    last_assistant_message: null,
    created_at: NOW - 60_000,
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
}

function 行(id: string): TreeNode {
  return { id, parent: null, node: { kind: 'assistant_text', text: '返事です' }, ts: NOW, branch: 0 }
}

beforeEach(() => {
  clearAllTranscripts()
  clearSessions()
  useWsStore.setState({ subscribeTranscript: () => () => {} } as never)
  useSettingsStore.setState({ settings: settingsFixture() })
})

afterEach(() => {
  clearAllTranscripts()
  clearSessions()
})

async function 置く(status: SessionStatus, 件数 = 1) {
  applySessionSnapshot([meta(status)])
  appendNodes(
    CARD,
    Array.from({ length: 件数 }, (_, i) => 行(`a${i}`)),
  )
  render(<TranscriptTree cardId={CARD} />)
  await waitFor(() =>
    expect(document.querySelectorAll('[data-testid="transcript-row"]').length).toBe(件数),
  )
}

const 走る人 = () => document.querySelector('[data-testid="transcript-working"]')

describe('作業中の走る人（修正ラッシュ_2026-1206-0342 要望17）', () => {
  it('作業中は、履歴のいちばん下に走る人だけが出る。言葉は読み上げにだけ渡す', async () => {
    await 置く({ kind: 'working' })
    expect(走る人()).not.toBeNull()
    expect(走る人()).toHaveAttribute('role', 'status')
    expect(screen.getByText('作業中')).toHaveClass('sr-only')
    expect(走る人()?.querySelectorAll('.transcript-working-run i')).toHaveLength(3)
    expect(走る人()).not.toHaveAttribute('data-slow')
  })

  it('停滞はゆっくり走る', async () => {
    await 置く({ kind: 'stalled' })
    expect(走る人()).toHaveAttribute('data-slow', 'true')
  })

  it.each<SessionStatus>([
    { kind: 'waiting_input' },
    { kind: 'waiting_permission' },
    { kind: 'waiting_subagents' },
    { kind: 'starting' },
    { kind: 'ended', ok: true },
    { kind: 'unknown' },
  ])('$kind のときは出さない', async (status) => {
    await 置く(status)
    expect(走る人()).toBeNull()
  })

  it('作業が終わると消える', async () => {
    await 置く({ kind: 'working' })
    expect(走る人()).not.toBeNull()
    act(() => upsertSession(meta({ kind: 'waiting_input' })))
    await waitFor(() => expect(走る人()).toBeNull())
  })

  it('履歴が1件も無いときは出さない（「まだ履歴がありません」と並べない）', () => {
    applySessionSnapshot([meta({ kind: 'working' })])
    render(<TranscriptTree cardId={CARD} />)
    expect(走る人()).toBeNull()
  })

  it('静けさの設定を渡す（止める段では CSS が1コマ目で止める）', async () => {
    useSettingsStore.setState({ settings: settingsFixture({ motion_quiet: 'still' }) })
    await 置く({ kind: 'working' })
    expect(走る人()).toHaveAttribute('data-quiet', 'still')
  })
})

describe('実行中の物に付く、回る輪', () => {
  const ツール = (status: 'pending' | 'ok'): TreeNode => ({
    id: 't1',
    parent: 'a1',
    node: { kind: 'tool_call', name: 'Bash', input: { command: 'make' }, status, result: null, subagent: null },
    ts: NOW,
    branch: 0,
  })

  async function 道具を置く(status: SessionStatus, result: 'pending' | 'ok') {
    applySessionSnapshot([meta(status)])
    appendNodes(CARD, [行('a1'), ツール(result)])
    updateFoldStatus(CARD, status, 0)
    render(<TranscriptTree cardId={CARD} />)
    await waitFor(() => expect(document.querySelector('[data-kind="activity"]')).not.toBeNull())
    return document.querySelector<HTMLElement>('[data-kind="activity"]')!
  }

  it('動いている間は「実行中」の行に輪が付き、開いた中のツールの行にも付く', async () => {
    const 要約 = await 道具を置く({ kind: 'working' }, 'pending')
    expect(要約).toHaveTextContent('実行中 1件')
    expect(要約.querySelector('.running-ring')).not.toBeNull()
    act(() => 要約.querySelector('button')!.click())
    await waitFor(() =>
      expect(document.querySelector('[data-kind="tool_call"] .running-ring')).not.toBeNull(),
    )
  })

  it('許可を待っている間と、終わった後は輪を出さない', async () => {
    const 要約 = await 道具を置く({ kind: 'waiting_permission' }, 'pending')
    expect(要約).toHaveTextContent('承認待ち 1件')
    expect(document.querySelector('.running-ring')).toBeNull()
    act(() => {
      upsertSession(meta({ kind: 'working' }))
      updateFoldStatus(CARD, { kind: 'working' }, 0)
      appendNodes(CARD, [ツール('ok')])
    })
    await waitFor(() => expect(document.querySelector('[data-kind="fold"]')).not.toBeNull())
    act(() => document.querySelector<HTMLElement>('[data-kind="fold"] button')!.click())
    await waitFor(() => expect(document.querySelector('[data-kind="activity"]')).toHaveTextContent('実行済み'))
    expect(document.querySelector('.running-ring')).toBeNull()
  })
})
