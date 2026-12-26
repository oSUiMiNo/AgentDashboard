import { isHumanPrompt } from '@/lib/rewind'
import type { CardId, NodeId, TreeNode } from '@/lib/protocol'
import { sameSentText } from '@/lib/sentText'

export interface Withdrawal {
  from: NodeId
  to: NodeId
}

const marks = new Map<CardId, Withdrawal>()

function answers(item: TreeNode): boolean {
  if (item.parent !== null) {
    return false
  }
  const kind = item.node.kind
  return kind === 'assistant_text' || kind === 'thinking' || kind === 'tool_call' || kind === 'subagent'
}

export function sentPromptAwaitingReply(byId: ReadonlyMap<NodeId, TreeNode>, text: string): NodeId | undefined {
  let found: NodeId | undefined
  for (const item of byId.values()) {
    if (isHumanPrompt(item) && item.node.kind === 'user_message' && sameSentText(item.node.text, text)) {
      found = item.id
    } else if (answers(item)) {
      found = undefined
    }
  }
  return found
}

export function markWithdrawn(cardId: CardId, byId: ReadonlyMap<NodeId, TreeNode>, from: NodeId): boolean {
  if (!byId.has(from)) {
    return false
  }
  let to = from
  for (const id of byId.keys()) {
    to = id
  }
  marks.set(cardId, { from, to })
  return true
}

function stillWithdrawn(byId: ReadonlyMap<NodeId, TreeNode>, mark: Withdrawal): boolean {
  if (!byId.has(mark.from)) {
    return false
  }
  let later = false
  for (const item of byId.values()) {
    if (!later) {
      later = item.id === mark.to
      continue
    }
    if (item.node.kind === 'user_message') {
      if (item.node.origin?.kind === 'interrupted') {
        return false
      }
      if (isHumanPrompt(item) || item.node.supersedes) {
        return true
      }
    } else if (answers(item)) {
      return false
    }
  }
  return true
}

export function withdrawalOf(cardId: CardId, byId: ReadonlyMap<NodeId, TreeNode>): Withdrawal | undefined {
  const mark = marks.get(cardId)
  if (mark === undefined || byId.size === 0) {
    return undefined
  }
  if (!stillWithdrawn(byId, mark)) {
    marks.delete(cardId)
    return undefined
  }
  return mark
}

export function clearWithdrawals() {
  marks.clear()
}
