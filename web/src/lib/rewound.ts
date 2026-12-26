import type { NodeId, TreeNode } from '@/lib/protocol'

const NONE: ReadonlySet<NodeId> = new Set()

export function rewoundIdsOf(
  byId: ReadonlyMap<NodeId, TreeNode>,
  dropped?: { from: NodeId; to: NodeId },
): ReadonlySet<NodeId> {
  const marks: { id: NodeId; from: NodeId }[] = []
  for (const item of byId.values()) {
    if (item.node.kind === 'user_message' && item.node.supersedes) {
      marks.push({ id: item.id, from: item.node.supersedes })
    }
  }
  const withdrawn = new Set<string>()
  for (const item of byId.values()) {
    if (item.node.kind === 'user_message' && item.node.cancelled) {
      withdrawn.add(recordKeyOf(item.id))
    }
  }
  if (marks.length === 0 && withdrawn.size === 0 && dropped === undefined) {
    return NONE
  }

  const order: NodeId[] = []
  const position = new Map<NodeId, number>()
  const recordStart = new Map<string, number>()
  for (const id of byId.keys()) {
    const at = order.length
    order.push(id)
    position.set(id, at)
    const key = recordKeyOf(id)
    if (!recordStart.has(key)) {
      recordStart.set(key, at)
    }
  }

  const delta = new Int32Array(order.length + 1)
  for (const mark of marks) {
    const end = recordStart.get(recordKeyOf(mark.id)) ?? position.get(mark.id)
    if (end === undefined) {
      continue
    }
    const start = position.get(mark.from) ?? 0
    if (start >= end) {
      continue
    }
    delta[start] += 1
    delta[end] -= 1
  }
  const first = dropped === undefined ? undefined : position.get(dropped.from)
  const last = dropped === undefined ? undefined : position.get(dropped.to)
  if (first !== undefined && last !== undefined && first <= last) {
    delta[first] += 1
    delta[last + 1] -= 1
  }

  const rewound = new Set<NodeId>()
  let depth = 0
  for (let at = 0; at < order.length; at += 1) {
    depth += delta[at]
    if (depth > 0) {
      rewound.add(order[at])
    }
  }
  for (const key of interrupted(byId, order, recordStart, withdrawn)) {
    withdrawn.delete(key)
  }
  if (withdrawn.size > 0) {
    for (const id of order) {
      if (withdrawn.has(recordKeyOf(id))) {
        rewound.add(id)
      }
    }
  }
  return rewound
}

function interrupted(
  byId: ReadonlyMap<NodeId, TreeNode>,
  order: readonly NodeId[],
  recordStart: ReadonlyMap<string, number>,
  keys: ReadonlySet<string>,
): string[] {
  const marked: string[] = []
  for (const key of keys) {
    for (let at = recordStart.get(key) ?? order.length; at < order.length; at += 1) {
      if (recordKeyOf(order[at]) === key) {
        continue
      }
      const node = byId.get(order[at])?.node
      const origin = node?.kind === 'user_message' ? node.origin?.kind : undefined
      if (origin === 'injected') {
        continue
      }
      if (origin === 'interrupted') {
        marked.push(key)
      }
      break
    }
  }
  return marked
}

export function recordKeyOf(id: NodeId): string {
  const dot = id.lastIndexOf('.')
  return dot < 0 ? id : id.slice(0, dot)
}

export const REWOUND_BRANCH_OFFSET = 0.5

export function effectiveBranch(
  item: Pick<TreeNode, 'id' | 'branch'>,
  rewound: ReadonlySet<NodeId>,
): number {
  return rewound.has(item.id) ? item.branch - REWOUND_BRANCH_OFFSET : item.branch
}
