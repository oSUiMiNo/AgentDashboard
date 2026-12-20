import { isMachine } from '@/lib/messageOrigin'
import type { NodeId, RewindAction, RewindTarget, SessionStatus, TreeNode } from '@/lib/protocol'
import { turnRunning } from '@/lib/escRestore'
import { effectiveBranch } from '@/lib/rewound'

export const TEXT_HEAD_LENGTH = 60

export const EDIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'Edit',
  'Write',
  'NotebookEdit',
  'MultiEdit',
])

export interface RewindOption {
  action: RewindAction
  label: string
  description: string
  touchesCode: boolean
}

export const REWIND_OPTIONS: readonly RewindOption[] = [
  {
    action: 'restore_both',
    label: '会話もコードも戻す',
    description:
      'この発言を送る前の状態へ、会話とファイルを戻します。戻るのは Claude がファイルの編集の道具で変えた分だけです（Bash で変えたもの・他のセッションや自分の編集は戻りません）',
    touchesCode: true,
  },
  {
    action: 'restore_conversation',
    label: '会話だけ戻す',
    description: 'この発言を送る前まで会話を戻します。ファイルは今のままです',
    touchesCode: false,
  },
  {
    action: 'restore_code',
    label: 'コードだけ戻す',
    description:
      'ファイルだけをこの発言の前の状態へ戻します。会話は今のままです（Bash で変えたもの・他のセッションや自分の編集は戻りません）',
    touchesCode: true,
  },
  {
    action: 'summarize_from',
    label: 'ここから先を要約',
    description: 'この発言から後ろの会話を要約して、圧縮します',
    touchesCode: false,
  },
  {
    action: 'summarize_up_to',
    label: 'ここより前を要約',
    description: 'この発言より前の会話を要約して、圧縮します',
    touchesCode: false,
  },
]

export const NO_CODE_OPTIONS_NOTE =
  'この発言の後にファイルの編集が無いので、コードを戻す選択肢は出ません'

export interface RewindTargetInfo {
  nodeId: NodeId
  target: RewindTarget
  text: string
  hasEdits: boolean
}

export function optionsFor(hasEdits: boolean): readonly RewindOption[] {
  return hasEdits ? REWIND_OPTIONS : REWIND_OPTIONS.filter((option) => !option.touchesCode)
}

export function textHeadOf(text: string): string {
  return Array.from(text).slice(0, TEXT_HEAD_LENGTH).join('')
}

export type RewindBlock = 'ended' | 'running' | 'prompt' | 'relay' | 'rewinding'

export const REWIND_BLOCK_REASON: Record<RewindBlock, string> = {
  ended: 'このセッションは終了しているので、巻き戻せません',
  running: 'Claude が作業している間は、巻き戻せません。終わるまで待つか、Esc で止めてください',
  prompt: '答えを待っている質問・許可・計画の確認があるので、先に答えてください',
  relay: 'ターミナルが選択を待っているので、先にそちらへ答えてください',
  rewinding: '巻き戻しを実行中です。終わるまで待ってください',
}

export function rewindBlockOf(input: {
  status: SessionStatus
  hasPrompt: boolean
  hasRelay: boolean
  rewinding: boolean
}): RewindBlock | null {
  if (input.status.kind === 'ended') {
    return 'ended'
  }
  if (input.rewinding) {
    return 'rewinding'
  }
  if (input.hasPrompt) {
    return 'prompt'
  }
  if (input.hasRelay) {
    return 'relay'
  }
  if (turnRunning(input.status.kind)) {
    return 'running'
  }
  return null
}

function isHumanPrompt(item: TreeNode): boolean {
  return item.node.kind === 'user_message' && !item.node.command && !isMachine(item.node)
}

const NO_REWOUND: ReadonlySet<NodeId> = new Set()

export interface RewindSource {
  byId: ReadonlyMap<NodeId, TreeNode>
  rewound?: ReadonlySet<NodeId>
}

function rootTsOf(source: RewindSource, start: TreeNode): number {
  const seen = new Set<NodeId>()
  let cursor = start
  while (cursor.parent !== null && !seen.has(cursor.id)) {
    seen.add(cursor.id)
    const next = source.byId.get(cursor.parent)
    if (!next) {
      break
    }
    cursor = next
  }
  return cursor.ts
}

function ownerPromptAt(sortedHumans: readonly TreeNode[], ts: number): TreeNode | null {
  let owner: TreeNode | null = null
  for (const human of sortedHumans) {
    if (human.ts > ts) {
      break
    }
    owner = human
  }
  return owner
}

export function computeRewindTargets(source: RewindSource): Map<NodeId, RewindTargetInfo> {
  const humans: TreeNode[] = []
  for (const item of source.byId.values()) {
    if (isHumanPrompt(item)) {
      humans.push(item)
    }
  }
  if (humans.length === 0) {
    return new Map()
  }
  humans.sort((a, b) => a.ts - b.ts)
  const rewound = source.rewound ?? NO_REWOUND
  const branchOf = (item: TreeNode) => effectiveBranch(item, rewound)
  const latestBranch = humans.reduce((max, item) => Math.max(max, branchOf(item)), 0)
  const active = humans.filter((item) => branchOf(item) >= latestBranch)
  const activeIds = new Set(active.map((item) => item.id))

  const edited = new Set<NodeId>()
  for (const item of source.byId.values()) {
    if (item.node.kind !== 'tool_call' || !EDIT_TOOL_NAMES.has(item.node.name)) {
      continue
    }
    const owner = ownerPromptAt(humans, rootTsOf(source, item))
    if (owner !== null && activeIds.has(owner.id)) {
      edited.add(owner.id)
    }
  }

  const result = new Map<NodeId, RewindTargetInfo>()
  active.forEach((item, index) => {
    const text = item.node.kind === 'user_message' ? item.node.text : ''
    result.set(item.id, {
      nodeId: item.id,
      target: { nth_from_latest: active.length - 1 - index, text_head: textHeadOf(text) },
      text,
      hasEdits: edited.has(item.id),
    })
  })
  return result
}
