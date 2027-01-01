/**
 * 履歴のノードを、画面に行として出るところまで開く（操作の強化 設計§4-7）。
 *
 * 検索の当たり・変更ファイルの一覧からの「履歴で見る」が使う。**畳み・まとめ行・入れ子・
 * 巻き戻し前の枝**は、利用者が押して開くものと同じ開け閉め（`toggleFold` ほか）を呼んで開く。
 * 別の経路で開閉の状態を持たない。
 *
 * # 1回の呼び出しの中で繰り返す理由
 *
 * 開くたびに行の並びが作り直され、**開いて初めて現れる畳み**（サブエージェントの中の畳み）がある。
 * 「いま見えている行」から次に開くものを1つ決め、開き、並びを取り直す、を目当ての行が出るまで
 * 繰り返す。1回の判断で全部を決めようとしない。
 */

import type { CardId, NodeId } from '@/lib/protocol'
import type { FlatRow, NodeRow, RewoundRow } from '@/stores/transcript'
import {
  buildFoldRuns,
  getNode,
  getRows,
  isInRewoundBranch,
  toggleActivity,
  toggleAgentDetail,
  toggleBody,
  toggleFold,
  toggleNode,
  toggleRewound,
} from '@/stores/transcript'

const MAX_STEPS = 60

function ancestorChain(cardId: CardId, nodeId: NodeId): NodeId[] {
  const chain: NodeId[] = [nodeId]
  const seen = new Set<NodeId>(chain)
  let parent = getNode(cardId, nodeId)?.parent ?? null
  while (parent !== null && !seen.has(parent)) {
    seen.add(parent)
    chain.push(parent)
    parent = getNode(cardId, parent)?.parent ?? null
  }
  return chain
}

function nodeRowOf(rows: readonly FlatRow[], nodeId: NodeId): NodeRow | undefined {
  return rows.find(
    (row): row is NodeRow =>
      row.kind === 'node' && (row.id === nodeId || !!row.images?.some((image) => image.id === nodeId)),
  )
}

function openInside(cardId: CardId, row: NodeRow): void {
  if (row.node.kind === 'tool_call' && row.expandable && !row.expanded) {
    toggleNode(cardId, row.id)
  }
  // サブエージェントのカードは、入力と結果が末尾の1行に畳まれている
  const detail = getRows(cardId).find((one) => one.kind === 'agent-detail' && one.ownerId === row.id)
  if (detail?.kind === 'agent-detail' && !detail.expanded) {
    toggleAgentDetail(cardId, row.id)
  }
  if (row.foldable && !row.bodyOpen) {
    toggleBody(cardId, row.id)
  }
}

function openOneBlocker(cardId: CardId, rows: readonly FlatRow[], chain: readonly NodeId[]): boolean {
  const inChain = new Set(chain)

  const owners = buildFoldRuns(cardId)
  for (const row of rows) {
    if (row.kind === 'fold' && !row.expanded && (owners.get(row.id) ?? []).some((id) => inChain.has(id))) {
      toggleFold(cardId, row.id)
      return true
    }
  }

  for (const row of rows) {
    if (row.kind === 'activity' && !row.expanded && row.members.some((id) => inChain.has(id))) {
      toggleActivity(cardId, row.id)
      return true
    }
  }

  for (const id of chain.slice(1)) {
    const ancestor = nodeRowOf(rows, id)
    if (ancestor && ancestor.expandable && !ancestor.expanded) {
      toggleNode(cardId, ancestor.id)
      return true
    }
  }

  const rewound = rows.find((row): row is RewoundRow => row.kind === 'rewound')
  if (rewound && !rewound.expanded) {
    if (isInRewoundBranch(cardId, chain[0]!)) {
      toggleRewound(cardId)
      return true
    }
  }
  return false
}

export function revealNode(cardId: CardId, nodeId: NodeId): boolean {
  if (getNode(cardId, nodeId) === undefined) {
    return false
  }
  const chain = ancestorChain(cardId, nodeId)
  for (let step = 0; step < MAX_STEPS; step += 1) {
    const rows = getRows(cardId)
    const target = nodeRowOf(rows, nodeId)
    if (target) {
      openInside(cardId, target)
      return true
    }
    if (!openOneBlocker(cardId, rows, chain)) {
      return false
    }
  }
  return false
}
