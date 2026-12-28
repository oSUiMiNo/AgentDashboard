import { inputPathOf } from '@/lib/changedFiles'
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
      'この発言を送る前の状態へ、会話とファイルを戻します。ファイルは丸ごとこの発言の前の中身へ戻るので、この後に誰が変えた分（あなたの手直し・他のセッションの編集）も消えます。Bash で変えた別のファイルは戻りません',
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
      'ファイルだけを、この発言の前の中身へ丸ごと戻します。会話は今のままです。この後に誰が変えた分（あなたの手直し・他のセッションの編集）も消えます。Bash で変えた別のファイルは戻りません',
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
  hasPendingEdits: boolean
  editedFiles: readonly string[]
}

const HEADS_BUCKET_CHARS = 8

function collapseSpaces(text: string): string {
  return text.split(/\s+/).filter((word) => word !== '').join(' ')
}

function withoutTrailingEllipsis(text: string): string {
  return text.replace(/…+$/u, '')
}

export function headsMatch(menuText: string, second: string): boolean {
  const left = Array.from(collapseSpaces(withoutTrailingEllipsis(menuText)))
  const right = Array.from(collapseSpaces(second))
  if (left.length === 0 || right.length === 0) {
    return false
  }
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left]
  const required = Math.min(HEADS_BUCKET_CHARS, longer.length)
  if (shorter.length < required) {
    return false
  }
  for (let index = 0; index < shorter.length; index += 1) {
    if (shorter[index] !== longer[index]) {
      return false
    }
  }
  return true
}

export function quotes(quote: string, text: string): boolean {
  const cut = /…\s*$/u.test(quote)
  const shown = quote.replace(/…\s*$/u, '').replace(/\s+/gu, '')
  const whole = text.replace(/\s+/gu, '')
  return shown !== '' && (cut ? whole.startsWith(shown) : whole === shown)
}

function headBucket(head: string): string {
  return Array.from(collapseSpaces(head)).slice(0, HEADS_BUCKET_CHARS).join('')
}

function matchableHead(head: string): string {
  return collapseSpaces(withoutTrailingEllipsis(head))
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

export function isHumanPrompt(item: TreeNode): boolean {
  return item.node.kind === 'user_message' && !item.node.command && !isMachine(item.node)
}

const NO_REWOUND: ReadonlySet<NodeId> = new Set()

export interface RewindSource {
  byId: ReadonlyMap<NodeId, TreeNode>
  rewound?: ReadonlySet<NodeId>
  pendingRewound?: ReadonlySet<NodeId>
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
  let latestBranch = 0
  for (const item of source.byId.values()) {
    if (item.parent === null) {
      latestBranch = Math.max(latestBranch, item.branch)
    }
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
  const pendingRewound = source.pendingRewound ?? NO_REWOUND
  const active = humans.filter(
    (item) => branchOf(item) >= latestBranch && !pendingRewound.has(item.id),
  )
  const activeIds = new Set(active.map((item) => item.id))

  const edited = new Set<NodeId>()
  const pendingEdited = new Set<NodeId>()
  const pathsByOwner = new Map<NodeId, Set<string>>()
  for (const item of source.byId.values()) {
    if (item.node.kind !== 'tool_call' || !EDIT_TOOL_NAMES.has(item.node.name)) {
      continue
    }
    const owner = ownerPromptAt(humans, rootTsOf(source, item))
    if (owner === null || !activeIds.has(owner.id)) {
      continue
    }
    if (item.node.status === 'error') {
      continue
    }
    edited.add(owner.id)
    if (item.node.status === 'pending') {
      pendingEdited.add(owner.id)
      continue
    }
    const path = inputPathOf(item.node.input)
    if (path !== null) {
      let paths = pathsByOwner.get(owner.id)
      if (!paths) {
        paths = new Set()
        pathsByOwner.set(owner.id, paths)
      }
      paths.add(path)
    }
  }

  const newestFirst: RewindTargetInfo[] = []
  const laterHeads = new Map<string, string[]>()
  const filesFromHere = new Set<string>()
  let pendingFromHere = false
  for (let index = active.length - 1; index >= 0; index -= 1) {
    const item = active[index]
    const text = item.node.kind === 'user_message' ? item.node.text : ''
    const head = textHeadOf(text)
    const bucket = headBucket(head)
    const sameTextAfter = (laterHeads.get(bucket) ?? []).filter((other) =>
      headsMatch(other, head),
    ).length
    const laterBucket = headBucket(matchableHead(head))
    const later = laterHeads.get(laterBucket) ?? []
    later.push(head)
    laterHeads.set(laterBucket, later)
    for (const path of pathsByOwner.get(item.id) ?? []) {
      filesFromHere.add(path)
    }
    if (pendingEdited.has(item.id)) {
      pendingFromHere = true
    }
    newestFirst.push({
      nodeId: item.id,
      target: {
        nth_from_latest: active.length - 1 - index,
        text_head: head,
        same_text_after: sameTextAfter,
      },
      text,
      hasEdits: edited.has(item.id),
      hasPendingEdits: pendingFromHere,
      editedFiles: [...filesFromHere].sort(),
    })
  }
  const result = new Map<NodeId, RewindTargetInfo>()
  for (let index = newestFirst.length - 1; index >= 0; index -= 1) {
    result.set(newestFirst[index].nodeId, newestFirst[index])
  }
  return result
}

export function newOpId(): string {
  const cryptoApi = globalThis.crypto
  if (typeof cryptoApi?.randomUUID === 'function') {
    return cryptoApi.randomUUID()
  }
  const bytes = new Uint8Array(16)
  if (typeof cryptoApi?.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes)
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256)
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
