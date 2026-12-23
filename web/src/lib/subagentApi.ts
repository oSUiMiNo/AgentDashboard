import type { CardId, NodeId, TreeNode } from '@/lib/protocol'
import { useAuthStore } from '@/stores/auth'

export type SubagentDetail = { ok: true; nodes: TreeNode[]; truncated: boolean } | { ok: false; reason: string }

const UNREADABLE = 'サーバの答えを読めませんでした'

function urlOf(cardId: CardId): string {
  return `/api/sessions/${encodeURIComponent(cardId)}/subagents`
}

function isTreeNode(value: unknown): value is TreeNode {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const { id, node } = value as { id?: unknown; node?: unknown }
  return typeof id === 'string' && typeof node === 'object' && node !== null && typeof (node as { kind?: unknown }).kind === 'string'
}

async function ask(url: string, signal?: AbortSignal): Promise<SubagentDetail> {
  let response: Response
  try {
    response = await fetch(url, { signal })
  } catch {
    return { ok: false, reason: 'サーバに繋がりませんでした' }
  }
  if (response.status === 401) {
    useAuthStore.getState().markSignedOut()
    return { ok: false, reason: 'ログインが切れています' }
  }
  if (!response.ok) {
    return {
      ok: false,
      reason: response.status === 404 ? 'サーバに記録が見つかりません' : `サーバから取れませんでした（${response.status}）`,
    }
  }
  let body: { nodes?: unknown; truncated?: unknown } | null
  try {
    body = await response.json()
  } catch {
    return { ok: false, reason: UNREADABLE }
  }
  const nodes = body?.nodes
  if (!Array.isArray(nodes) || !nodes.every(isTreeNode)) {
    return { ok: false, reason: UNREADABLE }
  }
  return { ok: true, nodes, truncated: body?.truncated === true }
}

export async function fetchSubagentRoster(cardId: CardId): Promise<TreeNode[] | null> {
  const answer = await ask(urlOf(cardId))
  return answer.ok ? answer.nodes : null
}

export function fetchSubagentDetail(cardId: CardId, nodeId: NodeId, signal: AbortSignal): Promise<SubagentDetail> {
  return ask(`${urlOf(cardId)}/${encodeURIComponent(nodeId)}`, signal)
}
