import type { CardId } from '@/lib/protocol'
import { LOCAL_HOST } from '@/lib/routes'
import { getSession, getSessions } from '@/stores/sessions'

export const 外しきる待ちの上限 = 15_000

export function 枠のセッション(host: string, project: string): CardId[] {
  return getSessions()
    .filter((meta) => (meta.agent_id ?? LOCAL_HOST) === host && meta.project === project)
    .map((meta) => meta.card_id)
}

export async function PJTを消す(
  projectId: string,
  cards: readonly CardId[],
  archive: (cardId: CardId) => void,
  待つ上限 = 外しきる待ちの上限,
): Promise<string | null> {
  for (const cardId of cards) {
    archive(cardId)
  }
  const 始め = Date.now()
  while (cards.some((cardId) => getSession(cardId) !== undefined)) {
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
