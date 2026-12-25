import type { SessionMeta } from '@/lib/protocol'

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
