/**
 * セッションの状態の強さ。**PJT タブ（`components/PjtTabs/tabState.ts`）と同じ見分け方・同じ順**
 * ——字の表（`STATE_WORD`）を書いた順が強い順。
 */

import { STATE_WORD, type PjtTabState } from '@/components/PjtTabs/tabState'
import { effectiveStatus, type SessionMeta } from '@/lib/protocol'
import { unseenOf } from '@/stores/seenSessions'

export const STATE_ORDER = Object.keys(STATE_WORD) as PjtTabState[]

export function sessionStateOf(meta: SessionMeta): PjtTabState | null {
  const kind = effectiveStatus(meta).kind
  if (kind === 'waiting_permission') return 'ask'
  if (
    kind === 'starting' ||
    kind === 'working' ||
    kind === 'waiting_subagents' ||
    kind === 'stalled'
  ) {
    return 'running'
  }
  return unseenOf(meta)
}

const rankOf = (state: PjtTabState | null) =>
  state === null ? STATE_ORDER.length : STATE_ORDER.indexOf(state)

export function strongestOf(states: Iterable<PjtTabState | null>): PjtTabState | null {
  let best: PjtTabState | null = null
  for (const state of states) {
    if (rankOf(state) < rankOf(best)) best = state
  }
  return best
}

/**
 * 畳んだ箱に出すカード。`limit` 枚以下なら利用者の並びのまま、超えるときは状態の強い順
 * （同じ強さは利用者の並び）に選び、その順で返す。
 */
export function pickShown<T>(
  cards: readonly T[],
  stateOf: (card: T) => PjtTabState | null,
  limit: number,
): readonly T[] {
  if (cards.length <= limit) return cards
  return cards
    .map((card, at) => ({ card, at, rank: rankOf(stateOf(card)) }))
    .sort((a, b) => a.rank - b.rank || a.at - b.at)
    .slice(0, limit)
    .map((each) => each.card)
}
