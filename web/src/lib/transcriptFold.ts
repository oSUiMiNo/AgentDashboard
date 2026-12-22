/**
 * 構造化ビューの「作業の記録」を畳むための、純粋な組み立て（設計§2・§3・§10）。
 *
 * # ここが持つもの
 *
 * - 行の単位（`FoldUnit`）と、連続した単位の区間（`FoldRun`）の型
 * - 区間を表示用の行へ投影する `projectFoldRun`（閉じていればしまった分だけを要約へ、
 *   開いていれば全員を元の順で）
 * - 畳みの一行の要約（`foldSummary`）と、その内訳（`foldSummaryParts`）
 * - まだ終わっていない物を外に残す判定（`isFoldHeld`）
 *
 * # ここに置かないもの
 *
 * 時刻・タイマー・DOM・React・状態遷移。**演出（いつ見せて、いつしまうか）は別の層**が
 * 持ち、この module は渡された段階（`phaseOf`）どおりに投影するだけにしてある。
 * 土台では保護された物を `held`、それ以外を `filed` としてつなぐ（設計§10）。
 */

import type { Node, NodeId, SessionStatus, TreeNode } from '@/lib/protocol'
import { machineShapeOf } from './machineMessage'
import { originOf } from './messageOrigin'

/** 行の段階（設計§2）。土台は `held` と `filed` だけを使う。 */
export type FoldPhase = 'held' | 'showing' | 'filing' | 'filed'

/** 差分の増減行数。 */
export interface ChangeCount {
  added: number
  removed: number
}

/** 畳みの一行に出す内訳。**件数は元ノード数**（ファイル数ではない）。 */
export interface FoldCounts {
  thinking: number
  remark: number
  bubble: number
  ran: number
  read: number
  edited: number
  used: number
  unknown: number
  subagent: number
  failed: number
}

/**
 * 表示用の行ではない、作業を区切るための中間データ（設計§10）。
 *
 * `thinking` と `subagent` は1ノード＝1単位、`activity` は束ねたツールコール・未知の
 * 記録の並びが1単位。`members` は**フィルタ前**の全IDで、表示するときだけ段階で絞る。
 */
export interface FoldUnit {
  kind: 'thinking' | 'remark' | 'bubble' | 'subagent' | 'activity'
  id: string
  branch: number
  depth: number
  members: readonly NodeId[]
  report?: boolean
}

/** 畳まない行に挟まれた、連続した作業単位の並び。 */
export interface FoldRun {
  id: string
  branch: number
  depth: number
  units: readonly FoldUnit[]
}

/**
 * 畳みの区間の名前空間。
 *
 * 会話本体は `main`。巻き戻し前の枝は枝番号を組にして、**同じ左隣のIDでも別の区間**に
 * なるようにする。
 */
export type FoldScope = 'main' | `rewound:${number}`

/** 畳みの一行（設計§3）。 */
export interface FoldRow {
  kind: 'fold'
  id: string
  branch: number
  depth: number
  expanded: boolean
  counts: FoldCounts
  diff: ChangeCount | null
  /** 要約に入った件数（元ノード数）。 */
  filedCount: number
}

export interface FoldEndRow {
  kind: 'fold-end'
  id: string
  foldId: string
  depth: number
}

/** 編集の結果を、ツールを開かずに見せる行（設計§7）。 */
export interface DiffPreviewRow {
  kind: 'diff-preview'
  id: string
  ownerId: NodeId
  activityId: string
  foldId: string
  depth: number
  expanded: boolean
}

/**
 * 行がどの畳みに属し、その行の操作がどの元IDを保護するか。
 *
 * 演出が「読んでいる行を含む作業を取り上げない」ために使う。土台では静的な属性として
 * 行へ載せるだけ。
 */
export interface FoldBinding {
  foldId: string
  ownerIds: readonly NodeId[]
}

/** `projectFoldRun` の戻り。 */
export interface FoldProjection {
  header: FoldRow | null
  visible: readonly { unit: FoldUnit; members: readonly NodeId[] }[]
}

/**
 * 畳みのID（設計§3）。
 *
 * **先頭は「しまったうちの先頭」ではなく、元の並びの先頭。** 左隣の畳まない行の安定IDを
 * 種にするので、中身が増減・回収・展開・差分の到着で変わらない。`null`（区間が列の
 * 先頭）と文字列を区別できるよう、`JSON.stringify` に配列ごと渡す。
 */
export function foldIdOf(branch: number, scope: FoldScope, leftBoundary: string | null): string {
  return `#fold:${JSON.stringify([branch, scope, leftBoundary])}`
}

export function firstInsideIdOf(foldId: string): string {
  return `${foldId}/first`
}

export const FOLD_ROW_PREFIX = '#fold:'
export const DIFF_PREVIEW_PREFIX = '#diff:'

/** 空の内訳。 */
export function emptyFoldCounts(): FoldCounts {
  return { thinking: 0, remark: 0, bubble: 0, ran: 0, read: 0, edited: 0, used: 0, unknown: 0, subagent: 0, failed: 0 }
}

/**
 * ツールの名前から、内訳の種類へ振り分ける（設計§3の語順と同じ分類）。
 *
 * **`tally`（ツールの見出しの組み立て）と共有する。** 2か所で分類を持つと、片方だけ
 * 直したときに要約と見出しで違う数になる。
 */
export function toolKindOf(
  node: Node,
): 'edited' | 'ran' | 'read' | 'used' | 'unknown' | null {
  if (node.kind === 'unknown') {
    return 'unknown'
  }
  if (node.kind !== 'tool_call') {
    return null
  }
  switch (node.name) {
    case 'Edit':
    case 'Write':
    case 'NotebookEdit':
      return 'edited'
    case 'Bash':
      return 'ran'
    case 'Read':
      return 'read'
    default:
      return 'used'
  }
}

/** ノード1件を内訳へ足す。**失敗は総数に二重加算しない**（設計§3）。 */
function addCount(counts: FoldCounts, node: Node): void {
  if (node.kind === 'thinking') {
    counts.thinking += 1
    return
  }
  if (node.kind === 'assistant_text') {
    counts.remark += 1
    return
  }
  if (node.kind === 'user_message') {
    counts.bubble += 1
    return
  }
  if (node.kind === 'subagent') {
    counts.subagent += 1
    return
  }
  const kind = toolKindOf(node)
  if (kind !== null) {
    counts[kind] += 1
  }
  if (node.kind === 'tool_call' && node.status === 'error') {
    counts.failed += 1
  }
}

/** 要約の1片。数と語を同じ関数から出すため、画面と `aria-label` で数が割れない。 */
export interface FoldSummaryPart {
  kind: keyof FoldCounts
  text: string
  count: number
}

/** 語順は固定（設計§3）。0件の種類は省く。 */
const FOLD_WORDS: { kind: Exclude<keyof FoldCounts, 'failed'>; label: string }[] = [
  { kind: 'thinking', label: '思考' },
  { kind: 'remark', label: '発言' },
  { kind: 'bubble', label: '吹き出し' },
  { kind: 'ran', label: 'コマンド' },
  { kind: 'read', label: '読み取り' },
  { kind: 'edited', label: '編集' },
  { kind: 'used', label: 'その他のツール' },
  { kind: 'unknown', label: '未知のレコード' },
  { kind: 'subagent', label: 'サブエージェント' },
]

/**
 * 要約の内訳を、語と数の組で返す（設計§3）。
 *
 * 失敗は**最後**に足す。種類の数に含まれているので、合計へは足さない。
 */
export function foldSummaryParts(counts: FoldCounts): FoldSummaryPart[] {
  const parts: FoldSummaryPart[] = []
  for (const { kind, label } of FOLD_WORDS) {
    const count = counts[kind]
    if (count > 0) {
      parts.push({ kind, text: `${label} ${count}`, count })
    }
  }
  if (counts.failed > 0) {
    parts.push({ kind: 'failed', text: `失敗 ${counts.failed}`, count: counts.failed })
  }
  return parts
}

/** 畳みの一行の要約。**まだ何も無いときは「作業の記録」**（設計§3）。 */
export function foldSummary(counts: FoldCounts): string {
  const parts = foldSummaryParts(counts)
  return parts.length === 0 ? '作業の記録' : parts.map((part) => part.text).join('・')
}

/**
 * 区間を、表示する行の材料へ投影する（設計§10）。
 *
 * - **閉じている**: `filed` のメンバーだけを要約へ。それ以外（保護・見せている途中）は
 *   元の順で `visible` に返す。中身が1つも残らない単位は返さない。
 * - **開いている**: 全員を元の順で `visible` に返す。要約の数は**完了分だけ**（設計§3）。
 * - 要約の行は、**しまえる物が1件でもある**ときにだけ作る。待ちだけの間は作らない。
 *
 * 時刻・DOM・React を読まない。**演出は `phaseOf` を差し替えるだけで乗る**。
 */
export function projectFoldRun(
  run: FoldRun,
  expanded: boolean,
  phaseOf: (id: NodeId) => FoldPhase,
  readNode: (id: NodeId) => TreeNode | undefined,
  changesOf: (node: TreeNode) => ChangeCount | null,
): FoldProjection {
  const counts = emptyFoldCounts()
  const visible: { unit: FoldUnit; members: NodeId[] }[] = []
  let filedCount = 0
  let completed = false
  let added = 0
  let removed = 0
  let hasDiff = false

  for (const unit of run.units) {
    const members: NodeId[] = []
    for (const id of unit.members) {
      const phase = phaseOf(id)
      const filed = phase === 'filed'
      if (phase !== 'held') {
        // **しまえる物が1件でもできた時点で場所を取る**（設計§3）。
        // 見せている途中は、演出の着地点として先に見出しを置く
        completed = true
      }
      if (filed) {
        filedCount += 1
        const node = readNode(id)
        if (node) {
          addCount(counts, node.node)
          const change = changesOf(node)
          if (change) {
            hasDiff = true
            added += change.added
            removed += change.removed
          }
        }
      }
      if (expanded || !filed) {
        members.push(id)
      }
    }
    if (members.length > 0) {
      visible.push({ unit, members })
    }
  }

  const header: FoldRow | null = completed
    ? {
        kind: 'fold',
        id: run.id,
        branch: run.branch,
        depth: run.depth,
        expanded,
        counts,
        diff: hasDiff ? { added, removed } : null,
        filedCount,
      }
    : null

  return { header, visible }
}

export function isFoldedBubble(node: Node): boolean {
  if (node.kind !== 'user_message' || node.command) {
    return false
  }
  const kind = originOf(node).kind
  if (kind === 'injected') {
    const shape = machineShapeOf(node.text)
    if (shape === 'context_usage' || shape === 'local_command_stdout') {
      return false
    }
  }
  return kind === 'peer' || kind === 'task_notification' || kind === 'injected' || kind === 'compact_summary' || kind === 'other'
}

export interface TalkPlaces {
  mid: ReadonlySet<string>
  reports: ReadonlySet<string>
}

const NO_REPLY = 'No response requested.'

interface BackgroundMarks {
  started: readonly string[]
  ended: readonly string[]
}

const NO_MARKS: BackgroundMarks = { started: [], ended: [] }
const marksCache = new WeakMap<TreeNode, BackgroundMarks>()
const LAUNCH_KEYS = ['backgroundTaskId', 'resumedAgentId', 'revivedAgentId'] as const

function backgroundMarks(item: TreeNode): BackgroundMarks {
  const known = marksCache.get(item)
  if (known) {
    return known
  }
  const { node } = item
  let marks = NO_MARKS
  if (node.kind === 'tool_call') {
    const result = node.result !== null && typeof node.result === 'object' ? (node.result as Record<string, unknown>) : null
    if (node.name === 'TaskStop') {
      const input = node.input as { task_id?: unknown; shell_id?: unknown } | null
      const id = input?.task_id ?? input?.shell_id
      marks = typeof id === 'string' ? { started: [], ended: [id] } : NO_MARKS
    } else if (result) {
      const keys = node.name === 'Monitor' ? [...LAUNCH_KEYS, 'taskId'] : LAUNCH_KEYS
      const started = keys.map((key) => result[key]).filter((id) => typeof id === 'string')
      if (typeof result.agentId === 'string' && (result.status === 'async_launched' || result.status === 'forked')) {
        started.push(result.agentId)
      }
      marks = started.length > 0 ? { started, ended: [] } : NO_MARKS
    }
  } else if (node.kind === 'user_message' && node.origin?.kind === 'task_notification' && node.text.includes('<status>')) {
    const ended = [...node.text.matchAll(/<task-id>\s*([\w.-]+)\s*<\/task-id>/gu)].map((hit) => hit[1]!)
    marks = { started: [], ended }
  }
  marksCache.set(item, marks)
  return marks
}

function isAgentWork(node: Node | undefined): boolean {
  return node?.kind === 'tool_call' || node?.kind === 'subagent'
}

function speaks(node: Node | undefined): boolean {
  return isAgentWork(node) || node?.kind === 'thinking' || (node?.kind === 'assistant_text' && node.text.trim() !== NO_REPLY)
}

function mayStartRequest(node: Node | undefined): boolean {
  if (node?.kind !== 'user_message') {
    return false
  }
  const kind = node.origin?.kind
  return kind === 'peer' || kind === 'other' || kind === 'injected'
}

function newRequestIds(
  ids: readonly string[],
  byId: ReadonlyMap<string, TreeNode>,
  children: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const found = new Set<string>()
  if (!ids.some((id) => mayStartRequest(byId.get(id)?.node))) {
    return found
  }
  const running = new Set<string>()
  const settle = (id: string): void => {
    const item = byId.get(id)
    if (!item) {
      return
    }
    const { started, ended } = backgroundMarks(item)
    for (const one of started) running.add(one)
    for (const one of ended) running.delete(one)
  }
  for (const id of ids) {
    if (running.size === 0 && mayStartRequest(byId.get(id)?.node)) {
      found.add(id)
    }
    settle(id)
    for (const child of children.get(id) ?? []) settle(child)
  }
  return found
}

export function talkPlaces(
  ids: readonly string[],
  byId: ReadonlyMap<string, TreeNode>,
  children: ReadonlyMap<string, readonly string[]>,
): TalkPlaces {
  const mid = new Set<string>()
  const reports = new Set<string>()
  const newRequests = newRequestIds(ids, byId, children)
  const childNodes = (id: string) => (children.get(id) ?? []).map((child) => byId.get(child)?.node)
  let work = false
  let spoke = false
  let replied = false
  let silent: string[] = []
  for (let index = ids.length - 1; index >= 0; index -= 1) {
    const id = ids[index]!
    const node = byId.get(id)?.node
    if (!node) {
      continue
    }
    const bubble = isFoldedBubble(node)
    if (node.kind === 'image' || newRequests.has(id) || (node.kind === 'user_message' && !bubble)) {
      work = spoke = replied = false
      silent = []
      continue
    }
    if (bubble) {
      replied ||= spoke || childNodes(id).some(speaks)
      work = false
      continue
    }
    const own = childNodes(id).some(isAgentWork)
    if (node.kind === 'assistant_text') {
      const empty = node.text.trim() === NO_REPLY
      const answered = !empty && silent.length > 0 && !own && !work
      if (!answered && (own || work || replied)) {
        mid.add(id)
        if (!own && !work && !empty) reports.add(id)
      } else if (empty) {
        silent.push(id)
      }
      if (!empty) {
        for (const one of answered ? silent : silent.slice(1)) mid.add(one)
        silent = []
      }
    }
    if (own || isAgentWork(node)) {
      work = true
    }
    if (own || speaks(node)) {
      spoke = true
    }
  }
  return { mid, reports }
}

/** まだ終わっていない物を外に残すための材料（設計§5・§10）。 */
export interface FoldHoldInput {
  node: TreeNode
  byId: ReadonlyMap<string, TreeNode>
  children: ReadonlyMap<string, readonly string[]>
  /** カードのセッション状態。**土台では渡さない**（演出側がつなぐ）。 */
  status?: SessionStatus
  /** 終了を確認できたID。**土台では渡さない**。 */
  finished?: ReadonlySet<NodeId>
  active?: number
  candidate?: boolean
}

/**
 * その単位を、まだしまわずに外へ出しておくか（設計§5・§10）。
 *
 * 土台が守るのは「結果の届いていないツール」と「そのツールにぶら下がるサブエージェント」。
 * 承認待ち・質問は `pending` の間に含まれる。**カードの状態が来ていないので、待ちの
 * 対象が一意でない場合は保護しない**——演出側が `status` を渡して強める。
 */
export function isFoldHeld({ node, byId, children, status, finished, active = 0, candidate }: FoldHoldInput): boolean {
  const inner = node.node
  if (inner.kind !== 'subagent' && inner.kind !== 'tool_call') return false
  if (inner.kind === 'tool_call' && inner.status === 'pending') return true
  if (status?.kind === 'waiting_permission') return true
  const tool = inner.kind === 'tool_call' ? inner : node.parent ? byId.get(node.parent)?.node : undefined
  const agent = tool?.kind === 'tool_call' && (tool.name === 'Agent' || tool.name === 'Task' || !!tool.subagent)
  if (inner.kind === 'tool_call' && !agent && !children.has(node.id)) return false
  if (finished?.has(node.id)) return false
  if (tool?.kind === 'tool_call' && tool.status === 'pending') return true
  if (agent) {
    const result = tool.result as { agentId?: unknown; status?: unknown } | null
    const key = typeof result?.agentId === 'string' ? `agent:${result.agentId}` : undefined
    if ((key && finished?.has(key)) || children.get(node.id)?.some(id => finished?.has(id))) return false
    const async = result?.status === 'async_launched' || (tool.input as { run_in_background?: boolean } | null)?.run_in_background
    const uncertain = status?.kind === 'waiting_subagents' || active > 0
    if ((async || uncertain) && tool.status !== 'error' && result?.status !== 'completed' && candidate &&
      status?.kind !== 'ended' && (status?.kind !== 'waiting_input' || active > 0)) return true
  } else if (inner.kind === 'subagent' && candidate && status && status.kind !== 'ended' &&
    (status.kind !== 'waiting_input' || active > 0)) return true
  return hasPendingInside(node.id, byId, children, new Set())
}

function hasPendingInside(
  id: string,
  byId: ReadonlyMap<string, TreeNode>,
  children: ReadonlyMap<string, readonly string[]>,
  seen: Set<string>,
): boolean {
  if (seen.has(id)) {
    return false
  }
  seen.add(id)
  for (const childId of children.get(id) ?? []) {
    const child = byId.get(childId)
    if (!child) {
      continue
    }
    if (child.node.kind === 'tool_call' && child.node.status === 'pending') {
      return true
    }
    if (hasPendingInside(childId, byId, children, seen)) {
      return true
    }
  }
  return false
}
