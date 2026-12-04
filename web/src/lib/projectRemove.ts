import { useSyncExternalStore } from 'react'
import type { CardId } from '@/lib/protocol'
import { LOCAL_HOST } from '@/lib/routes'
import { getCardNotices, getSession, getSessions, subscribeSessionList } from '@/stores/sessions'

export const 外しきる待ちの上限 = 15_000

export function 枠のセッション(host: string, project: string): CardId[] {
  return getSessions()
    .filter((meta) => (meta.agent_id ?? LOCAL_HOST) === host && meta.project === project)
    .map((meta) => meta.card_id)
}

export function useProjectSessionCount(host: string, project: string): number {
  return useSyncExternalStore(
    subscribeSessionList,
    () => 枠のセッション(host, project).length,
    () => 0,
  )
}

export async function PJTを消す(
  projectId: string,
  cards: readonly CardId[],
  archive: (cardId: CardId) => boolean | void,
  待つ上限 = 外しきる待ちの上限,
): Promise<string | null> {
  const 始め = Date.now()
  for (const cardId of cards) {
    if (archive(cardId) === false) {
      return '繋がっていないので、中のセッションを外せませんでした。繋がり直してからもう一度押してください'
    }
  }
  while (cards.some((cardId) => getSession(cardId) !== undefined)) {
    const 断り = cards
      .flatMap((cardId) => getCardNotices(cardId))
      .find((notice) => notice.kind === 'archive' && notice.createdAt >= 始め)
    if (断り !== undefined) {
      return `中のセッションを外せませんでした：${断り.message}`
    }
    if (Date.now() - 始め > 待つ上限) {
      return '中のセッションを外しきれませんでした。少し待ってからもう一度押してください'
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  try {
    const response = await fetch(`/api/projects/${projectId}`, { method: 'DELETE' })
    if (!response.ok) {
      return (await response.text()).trim() || '消せませんでした'
    }
    return null
  } catch {
    return '消せませんでした'
  }
}
