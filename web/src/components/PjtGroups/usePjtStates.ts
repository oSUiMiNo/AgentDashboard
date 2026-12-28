/** 状態で変わる所だけを描き直すための購読。**結果が変わった時だけ**知らせる。 */

import { useMemo, useSyncExternalStore } from 'react'

import type { PjtTabState } from '@/components/PjtTabs/tabState'
import { pickShown, sessionStateOf, strongestOf } from '@/lib/pjtState'
import type { CardId } from '@/lib/protocol'
import { hostOf } from '@/lib/reviveBudget'
import { tabKey } from '@/stores/pjtTabs'
import { subscribeSeen } from '@/stores/seenSessions'
import { getSession, getSessions } from '@/stores/sessions'

const cardState = (cardId: CardId) => {
  const meta = getSession(cardId)
  return meta === undefined ? null : sessionStateOf(meta)
}

/** 箱に出すカード。`limit` 枚以下なら購読しても何も変わらない。 */
export function useShownCards(cards: readonly CardId[], limit: number): readonly CardId[] {
  const read = () =>
    cards.length <= limit ? '' : pickShown(cards, cardState, limit).join('\u0000')
  const picked = useSyncExternalStore(subscribeSeen, read, read)
  return useMemo(
    () => (picked === '' ? cards : (picked.split('\u0000') as CardId[])),
    [cards, picked],
  )
}

/** 見出し1つぶんの、いちばん強い状態。`pjts` は `tabKey(host, project)`。`null` なら数えない。 */
export function useSectionState(pjts: readonly string[] | null): PjtTabState | null {
  const keys = useMemo(() => (pjts === null ? null : new Set(pjts)), [pjts])
  const read = () => {
    if (keys === null || keys.size === 0) return null
    return strongestOf(
      (function* () {
        for (const meta of getSessions()) {
          if (keys.has(tabKey(hostOf(meta.agent_id), meta.project))) yield sessionStateOf(meta)
        }
      })(),
    )
  }
  return useSyncExternalStore(subscribeSeen, read, read)
}
