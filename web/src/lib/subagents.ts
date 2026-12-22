import { taskNotificationOutcome, type TaskOutcome } from '@/lib/machineMessage'
import { withoutPasteMarks } from '@/lib/pasteMarks'
import type { NodeId, TreeNode } from '@/lib/protocol'

export type SubagentOutcome = 'running' | TaskOutcome

export interface SubagentEntry {
  id: NodeId
  agentType: string
  name: string | null
  depth: number
  startedAt: number
  lastAt: number
  toolCount: number
  running: boolean
  outcome: SubagentOutcome
  prompt: string | null
  parentId: NodeId | null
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

function promptOfLauncher(parent: TreeNode | undefined): string | null {
  if (parent?.node.kind !== 'tool_call') {
    return null
  }
  const input = parent.node.input
  if (typeof input !== 'object' || input === null) {
    return null
  }
  const value = (input as Record<string, unknown>).prompt
  return typeof value === 'string' && value.trim() !== '' ? withoutPasteMarks(value).trim() : null
}

function enclosingSubagent(nodes: Nodes, item: TreeNode): NodeId | null {
  const seen = new Set<NodeId>()
  let parent = item.parent
  while (parent !== null && !seen.has(parent)) {
    seen.add(parent)
    const up = nodes.get(parent)
    if (!up) {
      return null
    }
    if (up.node.kind === 'subagent') {
      return up.id
    }
    parent = up.parent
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

const TASK_ID = /<task-id>([^<]+)<\/task-id>/

interface Stop {
  at: number
  outcome: TaskOutcome
}

function stoppedByAgent(nodes: Nodes): Map<string, Stop> {
  const stopped = new Map<string, Stop>()
  for (const item of nodes.values()) {
    const inner = item.node
    if (inner.kind !== 'user_message' || inner.origin?.kind !== 'task_notification') {
      continue
    }
    const id = TASK_ID.exec(inner.text)?.[1]?.trim()
    if (id === undefined) {
      continue
    }
    const before = stopped.get(id)
    if (before === undefined || item.ts >= before.at) {
      stopped.set(id, { at: item.ts, outcome: taskNotificationOutcome(inner.text) ?? 'unknown' })
    }
  }
  return stopped
}

function launchedInBackground(parent: TreeNode | undefined, agentId: string): boolean {
  if (parent?.node.kind !== 'tool_call') {
    return false
  }
  const result = parent.node.result
  if (typeof result !== 'object' || result === null) {
    return false
  }
  const record = result as Record<string, unknown>
  return record.isAsync === true && record.agentId === agentId
}

function outcomeOf(parent: TreeNode | undefined, stop: Stop | undefined): TaskOutcome {
  if (stop !== undefined) {
    return stop.outcome
  }
  if (parent?.node.kind !== 'tool_call') {
    return 'unknown'
  }
  if (parent.node.status === 'error') {
    return 'failed'
  }
  return parent.node.status === 'ok' ? 'completed' : 'unknown'
}

export function deriveSubagents(nodes: Nodes, children: Children): SubagentEntry[] {
  const entries: SubagentEntry[] = []
  const stopped = stoppedByAgent(nodes)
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
    const agentId = item.id.startsWith('agent:') ? item.id.slice('agent:'.length) : item.id
    const stop = stopped.get(agentId)
    const backgroundRunning =
      launchedInBackground(parent, agentId) && (stop === undefined || lastAt > stop.at)
    const running =
      (parent?.node.kind === 'tool_call' && parent.node.status === 'pending') || backgroundRunning
    entries.push({
      id: item.id,
      agentType: item.node.agent_type,
      name: nameOfLauncher(parent),
      depth: item.node.spawn_depth,
      startedAt: item.ts,
      lastAt,
      toolCount,
      running,
      outcome: running ? 'running' : outcomeOf(parent, stop),
      prompt: promptOfLauncher(parent),
      parentId: enclosingSubagent(nodes, item),
    })
  }
  return entries.sort((a, b) => a.startedAt - b.startedAt)
}

export function orderSubagents(entries: readonly SubagentEntry[]): SubagentEntry[] {
  return [...entries].sort((a, b) => Number(b.running) - Number(a.running) || b.startedAt - a.startedAt)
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
