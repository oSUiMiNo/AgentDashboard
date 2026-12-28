import { useSyncExternalStore } from 'react'

import { effectiveStatus } from '@/lib/protocol'
import { hostOf } from '@/lib/reviveBudget'
import { tabKey } from '@/stores/pjtTabs'
import { isSessionOnScreen, subscribeSeen, unseenOf } from '@/stores/seenSessions'
import { getSessions } from '@/stores/sessions'

export type PjtTabState = 'ask' | 'error' | 'new' | 'running'

export const STATE_WORD: Record<PjtTabState, string> = {
  ask: '確認待ち',
  error: 'エラー',
  new: '新着',
  running: '動いている',
}

/** 強い順 */
const ORDER: readonly PjtTabState[] = ['ask', 'error', 'new', 'running']

interface States {
  /** 1つの PJT のセッションのうち、いちばん強い1つ */
  strongest: Map<string, PjtTabState>
  /** 画面に出ていないセッションが確認を待っている PJT */
  askingOffScreen: Set<string>
}

let states: States | null = null

/** 全部のタブで1回の計算を分け合う（タブごとに全セッションを数え直さない） */
function read(): States {
  if (states !== null) return states
  const strongest = new Map<string, PjtTabState>()
  const askingOffScreen = new Set<string>()
  for (const meta of getSessions()) {
    const kind = effectiveStatus(meta).kind
    let state: PjtTabState | null = unseenOf(meta)
    if (kind === 'waiting_permission') {
      state = 'ask'
    } else if (
      kind === 'starting' ||
      kind === 'working' ||
      kind === 'waiting_subagents' ||
      kind === 'stalled'
    ) {
      state = 'running'
    }
    if (state === null) continue
    const key = tabKey(hostOf(meta.agent_id), meta.project)
    if (state === 'ask' && !isSessionOnScreen(meta.card_id)) askingOffScreen.add(key)
    const now = strongest.get(key)
    if (now === undefined || ORDER.indexOf(state) < ORDER.indexOf(now)) strongest.set(key, state)
  }
  // 聞く人が居ない間は、変わっても捨てる合図が来ないので覚えない
  if (listeners.size > 0) states = { strongest, askingOffScreen }
  return { strongest, askingOffScreen }
}

const listeners = new Set<() => void>()
let unsubscribe: (() => void) | null = null

function subscribe(listener: () => void): () => void {
  unsubscribe ??= subscribeSeen(() => {
    states = null
    for (const one of listeners) one()
  })
  if (listeners.size === 0) states = null
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      states = null
      unsubscribe?.()
      unsubscribe = null
    }
  }
}

function stateOf(key: string, selected: boolean): PjtTabState | null {
  const now = read()
  // 選んでいるタブは中身が右に見えているので、画面の外で待っているものだけを出す
  if (selected) return now.askingOffScreen.has(key) ? 'ask' : null
  return now.strongest.get(key) ?? null
}

/** タブに出す状態。**結果が変わった時だけ描き直す**（便は毎秒何度も届く）。 */
export function usePjtTabState(
  host: string,
  project: string,
  selected: boolean,
): PjtTabState | null {
  return useSyncExternalStore(
    subscribe,
    () => stateOf(tabKey(host, project), selected),
    () => null,
  )
}
