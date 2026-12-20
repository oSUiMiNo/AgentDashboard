import type { NodeId, TreeNode } from '@/lib/protocol'

export interface SubagentEntry {
  id: NodeId
  agentType: string
  name: string | null
  depth: number
  startedAt: number
  lastAt: number
  toolCount: number
  running: boolean
}

type Nodes = ReadonlyMap<NodeId, TreeNode>
type Children = ReadonlyMap<string, readonly string[]>

const NAME_KEYS = ['name', 'description'] as const

function nameOfLauncher(parent: TreeNode | undefined): string | null {
  if (parent?.node.kind !== 'tool_call') {
    return null
  }
  const input = parent.node.input
  if (typeof input !== 'object' || input === null) {
    return null
  }
  const record = input as Record<string, unknown>
  for (const key of NAME_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
  }
  return null
}

export function descendantIds(children: Children, rootId: NodeId): NodeId[] {
  const found: NodeId[] = []
  const stack = [...(children.get(rootId) ?? [])].reverse()
  while (stack.length > 0) {
    const id = stack.pop()
    if (id === undefined) {
      continue
    }
    found.push(id)
    const kids = children.get(id)
    if (kids) {
      for (let i = kids.length - 1; i >= 0; i -= 1) {
        stack.push(kids[i])
      }
    }
  }
  return found
}

export function deriveSubagents(nodes: Nodes, children: Children): SubagentEntry[] {
  const entries: SubagentEntry[] = []
  for (const item of nodes.values()) {
    if (item.node.kind !== 'subagent') {
      continue
    }
    const parent = item.parent === null ? undefined : nodes.get(item.parent)
    let lastAt = item.ts
    let toolCount = 0
    for (const id of descendantIds(children, item.id)) {
      const inner = nodes.get(id)
      if (!inner) {
        continue
      }
      if (inner.node.kind === 'tool_call') {
        toolCount += 1
      }
      if (Number.isFinite(inner.ts) && inner.ts > lastAt) {
        lastAt = inner.ts
      }
    }
    entries.push({
      id: item.id,
      agentType: item.node.agent_type,
      name: nameOfLauncher(parent),
      depth: item.node.spawn_depth,
      startedAt: item.ts,
      lastAt,
      toolCount,
      running: parent?.node.kind === 'tool_call' && parent.node.status === 'pending',
    })
  }
  return entries.sort((a, b) => a.startedAt - b.startedAt)
}

export function elapsedMs(entry: SubagentEntry, now: number): number {
  const end = entry.running ? now : entry.lastAt
  return Math.max(0, end - entry.startedAt)
}

export function formatElapsedShort(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) {
    return `${seconds}秒`
  }
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) {
    return `${minutes}分${String(seconds % 60).padStart(2, '0')}秒`
  }
  const hours = Math.floor(minutes / 60)
  return `${hours}時間${String(minutes % 60).padStart(2, '0')}分`
}
