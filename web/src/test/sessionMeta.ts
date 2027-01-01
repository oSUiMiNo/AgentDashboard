import type { SessionMeta, SessionStatus } from '@/lib/protocol'

/** PJT タブの試験が使うセッションの雛形。 */
export function sessionMeta(card: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    card_id: card,
    project: '/dev/alpha',
    claude_session_id: null,
    resumed_from: null,
    permission_mode: 'default',
    model: null,
    model_label: null,
    model_requested: null,
    status: { kind: 'working' },
    subagent_active: 0,
    last_activity_at: 0,
    last_assistant_message: null,
    created_at: 0,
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

export const ALL_STATUSES: readonly SessionStatus[] = [
  { kind: 'starting' },
  { kind: 'working' },
  { kind: 'waiting_permission' },
  { kind: 'waiting_input' },
  { kind: 'waiting_subagents' },
  { kind: 'stalled' },
  { kind: 'ended', ok: true },
  { kind: 'unknown' },
]

/** 線の切れたカードの届き方の総当たり。この PC のカードは眠りを被せて届き、別の PC は値がそのまま届く */
export function disconnectedMetas(
  card: string,
  overrides: Partial<SessionMeta> = {},
): SessionMeta[] {
  return ALL_STATUSES.flatMap((status) => [
    sessionMeta(card, {
      ...overrides,
      agent_connected: false,
      status: { kind: 'ended', ok: true },
      stopped_from: status,
    }),
    sessionMeta(card, {
      ...overrides,
      agent_connected: false,
      agent_id: '11111111-1111-1111-1111-111111111111',
      status,
    }),
  ])
}
