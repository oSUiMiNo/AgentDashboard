import type { NodeId, SessionStatus, TreeNode } from './protocol'
import { diffForTool } from './diff'
import { isFoldHeld, isFoldedBubble, toolKindOf } from './transcriptFold'

export const REVEAL_DEFAULTS = { normalMs: 4000, diffMs: 6000, maxReady: 4 }
export function remarkMsFor(text: string): number {
  return Math.min(15000, Math.max(6000, text.length * 80))
}
export type Source = 'stream' | 'snapshot' | 'legacy-first'
export type Blocker = 'outside' | 'hidden' | 'pointer' | 'focus' | 'selection' | 'detail'
export interface RevealEntry {
  phase: 'held' | 'showing' | 'filing'
  remainingMs: number
  runningSince: number | null
  readyOrder: number
  entered: boolean
  blockers: Set<Blocker>
  epoch: number
  eligible: boolean
  diff: boolean
  remark?: boolean
}

export interface FoldEpoch {
  epoch: number
  watermark: number
  maxTs: number
  branch: number
  order: number
  entries: Map<NodeId, RevealEntry>
  texts: Map<NodeId, boolean>
  finished: Set<NodeId>
  previousIds?: ReadonlySet<NodeId>
  uncertain: boolean
  status?: SessionStatus
  active: number
}

export function newFoldEpoch(epoch: number, watermark = 0): FoldEpoch {
  return {
    epoch, watermark, maxTs: watermark, branch: 0, order: 0, entries: new Map(), texts: new Map(),
    finished: new Set(), uncertain: false, active: 0,
  }
}

export function dueAt(entry: RevealEntry): number {
  return entry.runningSince === null ? Infinity : entry.runningSince + entry.remainingMs
}

export function cancelFiling(entry: RevealEntry, now: number) {
  if (entry.phase !== 'filing') return
  entry.phase = 'showing'
  entry.remainingMs = 600
  entry.runningSince = entry.blockers.size ? null : now
}

export function setBlocker(entry: RevealEntry, reason: Blocker, blocked: boolean, now: number) {
  if (entry.blockers.has(reason) === blocked) return
  if (blocked) {
    entry.blockers.add(reason)
    if (entry.runningSince !== null) {
      entry.remainingMs = Math.max(0, dueAt(entry) - now)
      entry.runningSince = null
    }
    cancelFiling(entry, now)
  } else {
    entry.blockers.delete(reason)
    if (!entry.blockers.size && entry.phase === 'showing') entry.runningSince = now
  }
}

export function startFiling(entry: RevealEntry, now: number, duration: number) {
  if (entry.phase !== 'showing' || dueAt(entry) > now) return
  entry.phase = 'filing'
  entry.remainingMs = duration
  entry.runningSince = now
}

export function limitReady(entries: FoldEpoch['entries'], limit = REVEAL_DEFAULTS.maxReady) {
  const own = [...entries].filter(([, e]) => !e.remark)
  if (own.length <= limit) return []
  const ready = own.filter(([, e]) => e.phase === 'showing' &&
    !e.blockers.has('pointer') && !e.blockers.has('focus') &&
    !e.blockers.has('selection') && !e.blockers.has('detail'))
  return ready.sort((a, b) => b[1].readyOrder - a[1].readyOrder).slice(limit).map(([id]) => id)
}

export interface FoldTree {
  byId: ReadonlyMap<string, TreeNode>
  children: ReadonlyMap<string, readonly string[]>
  reveal: FoldEpoch
}

function finishedAgent({ node }: TreeNode) {
  if (node.kind !== 'user_message' || node.origin?.kind !== 'task_notification') return
  const wrapper = /^\s*<task-notification>([\s\S]*?)<\/task-notification>\s*$/.exec(node.text)
  if (!wrapper) return
  const head = wrapper[1].split(/<(?:summary|result|usage)>/, 1)[0]
  if (!/<status>\s*(completed|failed|cancelled)\s*<\/status>/.test(head)) return
  const id = /<task-id>\s*([\w.-]+)\s*<\/task-id>/.exec(head)?.[1]
  return id ? `agent:${id}` : undefined
}

export function reconcileReveal(tree: FoldTree, item: TreeNode, old: TreeNode | undefined, source: Source) {
  const { reveal: r } = tree
  const { id, node, ts, branch } = item
  const valid = Number.isFinite(ts) && ts > 0
  if (valid) {
    r.maxTs = Math.max(r.maxTs, ts)
    if (source !== 'stream') {
      r.watermark = Math.max(r.watermark, ts)
      r.uncertain = false
    }
  }
  if (branch > r.branch) {
    r.branch = branch
    for (const key of r.entries.keys()) if ((tree.byId.get(key)?.branch ?? 0) < branch) r.entries.delete(key)
    for (const key of r.texts.keys()) if ((tree.byId.get(key)?.branch ?? 0) < branch) r.texts.delete(key)
  }
  if (branch < r.branch) return
  const done = finishedAgent(item)
  if (done) r.finished.add(done)
  const fresh = !old && source === 'stream' && valid && ts > r.watermark && !r.previousIds?.has(id)
  if (r.uncertain && fresh && node.kind === 'user_message' &&
    (node.origin?.kind === 'human' || node.origin?.kind === 'unmarked' || !node.origin)) r.uncertain = false
  if (node.kind === 'assistant_text') {
    if (fresh && !r.uncertain) r.texts.set(id, false)
    return
  }
  if (isFoldedBubble(node)) {
    if (fresh && !r.uncertain) {
      r.entries.set(id, {
        phase: 'held', remainingMs: 0, runningSince: null, readyOrder: 0, entered: false,
        blockers: new Set(['outside']), epoch: r.epoch, eligible: true, diff: false, remark: true,
      })
    }
    return
  }
  if (!toolKindOf(node) && node.kind !== 'subagent' && !(node.kind === 'thinking' && node.text.trim())) return
  const entry = r.entries.get(id)
  const pending = node.kind === 'tool_call' && node.status === 'pending'
  const completion = old?.node.kind === 'tool_call' && old.node.status === 'pending' && !pending
  if (completion) r.entries.delete(id)
  if (old && !completion) return
  const eligible = source === 'stream' && (completion ? entry?.eligible : fresh && !r.uncertain)
  if (!pending && !eligible && node.kind !== 'subagent' && !(node.kind === 'tool_call' && (node.name === 'Agent' || node.name === 'Task'))) return
  r.entries.set(id, {
    phase: 'held', remainingMs: 0, runningSince: null, readyOrder: 0,
    entered: !!entry?.entered && node.kind === 'tool_call' && !diffForTool(node),
    blockers: new Set(['outside']), epoch: r.epoch, eligible: !!eligible || (pending && source !== 'stream'), diff: false,
  })
}

export function held(tree: FoldTree, item: TreeNode): boolean {
  const r = tree.reveal
  if (item.node.kind === 'assistant_text' || isFoldedBubble(item.node)) {
    return (tree.children.get(item.id) ?? []).some(childId => {
      const child = tree.byId.get(childId)
      return !!child && (child.node.kind === 'tool_call' || child.node.kind === 'subagent') && held(tree, child)
    })
  }
  if (item.node.kind !== 'tool_call' && item.node.kind !== 'subagent') return false
  const candidate = r.entries.has(item.id)
  return isFoldHeld({ byId: tree.byId, children: tree.children, node: item, status: candidate ? r.status : undefined,
    finished: r.finished, active: r.active, candidate })
}

export function resolveHeld(tree: FoldTree) {
  const r = tree.reveal
  let changed = false
  for (const [id, entry] of r.entries) {
    const item = tree.byId.get(id)
    if (!item) continue
    if (held(tree, item)) {
      if (entry.phase !== 'held') {
        changed = true
        entry.phase = 'held'
        entry.runningSince = null
        entry.blockers.add('outside')
      }
      continue
    }
    if (entry.phase !== 'held') continue
    changed = true
    if (!entry.eligible) {
      r.entries.delete(id)
      continue
    }
    const node = item.node
    if ((r.status?.kind === 'waiting_input' || r.status?.kind === 'ended') &&
      (node.kind === 'subagent' || (node.kind === 'tool_call' && ['Agent', 'Task'].includes(node.name)))) r.finished.add(id)
    entry.diff = node.kind === 'tool_call' && diffForTool(node)?.kind === 'changes'
    entry.phase = 'showing'
    entry.remainingMs = node.kind === 'assistant_text' || node.kind === 'user_message' ? remarkMsFor(node.text)
      : entry.diff ? REVEAL_DEFAULTS.diffMs : REVEAL_DEFAULTS.normalMs
    entry.readyOrder = ++r.order
  }
  return changed
}
