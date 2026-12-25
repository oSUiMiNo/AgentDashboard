import { useMatch } from 'react-router'

import { hostOf } from '@/lib/reviveBudget'
import { tabKey } from '@/stores/pjtTabs'
import { useSessionCard } from '@/stores/sessions'

export interface ActivePjt {
  host: string
  project: string
  key: string
}

/** カードがどの PJT のものか。**消されたカードの「見つかりません」も、同じタブに出す** */
const 引けたカード = new Map<string, Omit<ActivePjt, 'key'>>()

/** いまの URL がどの PJT の画面か。一覧・設定と、まだ引けないカードは `null`。 */
export function useActivePjt(): ActivePjt | null {
  const group = useMatch('/p/:host/:projectId')?.params
  const cardId = useMatch('/s/:cardId')?.params.cardId
  const session = useSessionCard(cardId ?? '')
  let found: Omit<ActivePjt, 'key'> | undefined
  if (group?.host !== undefined && group.projectId !== undefined) {
    found = { host: group.host, project: group.projectId }
  } else if (session !== undefined && cardId !== undefined) {
    found = { host: hostOf(session.agent_id), project: session.project }
    引けたカード.set(cardId, found)
  } else if (cardId !== undefined) {
    found = 引けたカード.get(cardId)
  }
  return found === undefined ? null : { ...found, key: tabKey(found.host, found.project) }
}
