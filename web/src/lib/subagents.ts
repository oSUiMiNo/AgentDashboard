import { taskNotices, type TaskOutcome } from '@/lib/machineMessage'
import { withoutPasteMarks } from '@/lib/pasteMarks'
import type { ModelId, NodeId, SubagentProgress, TreeNode } from '@/lib/protocol'

export type SubagentOutcome = 'running' | TaskOutcome

export interface SubagentEntry {
  id: NodeId
  agentType: string
  name: string | null
  depth: number
  startedAt: number
  lastAt: number
  toolCount: number
  model: ModelId | null
  effort: string | null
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

type Lookup = (id: NodeId) => TreeNode | undefined

function enclosingSubagent(lookup: Lookup, item: TreeNode): NodeId | null {
  const seen = new Set<NodeId>()
  let parent = item.parent
  while (parent !== null && !seen.has(parent)) {
    seen.add(parent)
    const up = lookup(parent)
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

export function promptOfSubagent(rows: readonly TreeNode[], id: NodeId): string | null {
  const launcherId = rows.find((row) => row.id === id)?.parent
  return promptOfLauncher(rows.find((row) => row.id === launcherId))
}

interface Activity {
  toolCount: number
  lastAt: number
}

function ownActivity(nodes: Nodes, children: Children, root: TreeNode): Activity {
  let lastAt = root.ts
  let toolCount = 0
  const stack = [...(children.get(root.id) ?? [])]
  while (stack.length > 0) {
    const id = stack.pop() as NodeId
    const inner = nodes.get(id)
    if (inner?.node.kind === 'subagent') {
      continue
    }
    for (const kid of children.get(id) ?? []) {
      stack.push(kid)
    }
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
  return { toolCount, lastAt }
}

interface Stop {
  at: number
  outcome: TaskOutcome
}

const noticeCache = new WeakMap<TreeNode, ReturnType<typeof taskNotices>>()

function noticesOf(item: TreeNode): ReturnType<typeof taskNotices> {
  let found = noticeCache.get(item)
  if (found === undefined) {
    const inner = item.node
    found = inner.kind === 'user_message' && inner.origin?.kind === 'task_notification' ? taskNotices(inner.text) : []
    noticeCache.set(item, found)
  }
  return found
}

function stoppedByAgent(nodes: Nodes): Map<string, Stop> {
  const stopped = new Map<string, Stop>()
  for (const item of nodes.values()) {
    for (const { id, outcome } of noticesOf(item)) {
      const before = stopped.get(id)
      if (before === undefined || item.ts >= before.at) {
        stopped.set(id, { at: item.ts, outcome })
      }
    }
  }
  return stopped
}

const ASYNC_LAUNCH = 'Async agent launched'

function resultText(result: unknown): string {
  if (typeof result === 'string') {
    return result
  }
  const first: unknown = Array.isArray(result) ? result[0] : null
  const text = typeof first === 'object' && first !== null ? (first as Record<string, unknown>).text : null
  return typeof text === 'string' ? text : ''
}

function launchedInBackground(parent: TreeNode | undefined, agentId: string): boolean {
  if (parent?.node.kind !== 'tool_call') {
    return false
  }
  const result = parent.node.result
  if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
    const record = result as Record<string, unknown>
    return record.isAsync === true && record.agentId === agentId
  }
  return resultText(result).startsWith(ASYNC_LAUNCH)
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

function guessedOutcome(item: TreeNode, parent: TreeNode | undefined, stop: Stop | undefined, lastAt: number): SubagentOutcome {
  const agentId = item.id.startsWith('agent:') ? item.id.slice('agent:'.length) : item.id
  const open = (parent?.node.kind === 'tool_call' && parent.node.status === 'pending') || launchedInBackground(parent, agentId)
  const running = open && (stop === undefined || lastAt > stop.at)
  return running ? 'running' : outcomeOf(parent, stop)
}

const PROGRESS_OUTCOMES: readonly SubagentOutcome[] = ['running', 'completed', 'failed', 'cancelled', 'stopped', 'unknown']

function progressOutcome(progress: SubagentProgress): SubagentOutcome {
  return PROGRESS_OUTCOMES.includes(progress.outcome) ? progress.outcome : 'unknown'
}

export interface SubagentSources {
  roster?: Nodes | null
  ended?: boolean
}

export function deriveSubagents(
  nodes: Nodes,
  children: Children,
  { roster = null, ended = false }: SubagentSources = {},
): SubagentEntry[] {
  const lookup: Lookup = (id) => nodes.get(id) ?? roster?.get(id)
  const rows: TreeNode[] = []
  for (const item of roster?.values() ?? []) {
    if (item.node.kind === 'subagent' && !nodes.has(item.id)) {
      rows.push(item)
    }
  }
  for (const item of nodes.values()) {
    if (item.node.kind === 'subagent') {
      rows.push(item)
    }
  }

  const parents = new Map<NodeId, NodeId | null>()
  const nested = new Map<NodeId, TreeNode[]>()
  for (const item of rows) {
    const parentId = enclosingSubagent(lookup, item)
    parents.set(item.id, parentId)
    if (parentId !== null) {
      const siblings = nested.get(parentId)
      if (siblings) {
        siblings.push(item)
      } else {
        nested.set(parentId, [item])
      }
    }
  }

  const totals = new Map<NodeId, Activity>()
  const totalOf = (item: TreeNode): Activity => {
    const known = totals.get(item.id)
    if (known) {
      return known
    }
    const progress = item.node.kind === 'subagent' ? item.node.progress : null
    const own = progress
      ? { toolCount: progress.tool_count, lastAt: progress.last_at }
      : ownActivity(nodes, children, item)
    totals.set(item.id, own)
    let { toolCount, lastAt } = own
    for (const child of nested.get(item.id) ?? []) {
      const inner = totalOf(child)
      toolCount += inner.toolCount
      if (!progress) {
        lastAt = Math.max(lastAt, inner.lastAt)
      }
    }
    const total = { toolCount, lastAt }
    totals.set(item.id, total)
    return total
  }

  let stops: Map<string, Stop> | null = null
  const entries: SubagentEntry[] = []
  for (const item of rows) {
    if (item.node.kind !== 'subagent') {
      continue
    }
    const parent = item.parent === null ? undefined : lookup(item.parent)
    const { toolCount, lastAt } = totalOf(item)
    const progress = item.node.progress
    let outcome: SubagentOutcome
    if (progress) {
      outcome = progressOutcome(progress)
    } else {
      stops ??= stoppedByAgent(nodes)
      outcome = guessedOutcome(item, parent, stops.get(item.id.replace(/^agent:/, '')), lastAt)
      if (outcome === 'running' && !nodes.has(item.id)) {
        outcome = 'unknown'
      }
    }
    if (ended && outcome === 'running') {
      outcome = progress ? 'stopped' : 'unknown'
    }
    entries.push({
      id: item.id,
      agentType: item.node.agent_type,
      name: nameOfLauncher(parent),
      depth: item.node.spawn_depth,
      startedAt: progress ? progress.started_at : item.ts,
      lastAt,
      toolCount,
      model: progress?.model ?? null,
      effort: progress?.effort ?? null,
      running: outcome === 'running',
      outcome,
      prompt: promptOfLauncher(parent),
      parentId: parents.get(item.id) ?? null,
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
