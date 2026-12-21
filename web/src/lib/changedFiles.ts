/**
 * このセッションで変えたファイルの一覧（操作の強化 設計§4-7。`/diff` 相当）。
 *
 * 履歴の `Edit`・`Write`・`MultiEdit`・`NotebookEdit` のツール呼び出しを、
 * **ファイルごと**に束ねる。新しい通信は要らない。
 *
 * # 数える・数えない
 *
 * | ツールの状態 | 扱い |
 * |---|---|
 * | 成功（`ok`） | 変更として数える |
 * | 失敗（`error`） | **数えない**。件数だけ `failed` に残し、画面が1行で断る |
 * | 実行中（`pending`） | 数えない。結果が届けば次の描画から数える |
 *
 * 差分の読み出しは `diffForTool` 1か所（設計§7）。プレビュー・まとめ行と同じ結果を見る。
 *
 * # サブエージェントの中の編集
 *
 * **混ぜて数え、1件ごとに印を付ける**（エージェントの仮置き）。サブエージェントが変えた
 * ファイルは、このセッションが変えたファイルでもあるため。
 */

import type { NodeId, TreeNode } from '@/lib/protocol'
import { diffForTool, type DiffSource } from '@/lib/diff'

export const EDIT_TOOL_NAMES: ReadonlySet<string> = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

export const UNKNOWN_PATH = '（パス不明）'

export interface FileChange {
  nodeId: NodeId
  ts: number
  tool: string
  source: DiffSource | null
  unreadable: 'empty-create' | 'no-changes' | 'truncated' | 'unknown-form' | null
  added: number
  removed: number
  subagentId: NodeId | null
}

export interface ChangedFile {
  path: string
  changes: FileChange[]
  added: number
  removed: number
  lastAt: number
  subagentChanges: number
}

export interface ChangedFiles {
  files: ChangedFile[]
  failed: number
  pending: number
}

export const NO_CHANGED_FILES: ChangedFiles = { files: [], failed: 0, pending: 0 }

export function inputPathOf(input: unknown): string | null {
  if (typeof input !== 'object' || input === null) {
    return null
  }
  const record = input as Record<string, unknown>
  for (const key of ['file_path', 'notebook_path', 'path']) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) {
      return value
    }
  }
  return null
}

function nearestSubagent(nodes: ReadonlyMap<NodeId, TreeNode>, item: TreeNode): NodeId | null {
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

export function deriveChangedFiles(nodes: ReadonlyMap<NodeId, TreeNode>): ChangedFiles {
  const byPath = new Map<string, ChangedFile>()
  let failed = 0
  let pending = 0
  for (const item of nodes.values()) {
    const call = item.node
    if (call.kind !== 'tool_call' || !EDIT_TOOL_NAMES.has(call.name)) {
      continue
    }
    if (call.status === 'error') {
      failed += 1
      continue
    }
    if (call.status === 'pending') {
      pending += 1
      continue
    }
    const diff = diffForTool(call)
    const diffPath = diff?.filePath
    const resolvedPath =
      diffPath !== undefined && diffPath !== 'ファイル' ? diffPath : (inputPathOf(call.input) ?? UNKNOWN_PATH)
    const change: FileChange = {
      nodeId: item.id,
      ts: item.ts,
      tool: call.name,
      source: diff?.kind === 'changes' ? diff.source : null,
      unreadable:
        diff === null
          ? 'unknown-form'
          : diff.kind === 'changes'
            ? null
            : diff.kind === 'empty-create'
              ? 'empty-create'
              : diff.reason,
      added: diff?.kind === 'changes' ? diff.added : 0,
      removed: diff?.kind === 'changes' ? diff.removed : 0,
      subagentId: nearestSubagent(nodes, item),
    }
    const known = byPath.get(resolvedPath)
    if (known) {
      known.changes.push(change)
    } else {
      byPath.set(resolvedPath, {
        path: resolvedPath,
        changes: [change],
        added: 0,
        removed: 0,
        lastAt: 0,
        subagentChanges: 0,
      })
    }
  }
  const files: ChangedFile[] = []
  for (const file of byPath.values()) {
    file.changes.sort((a, b) => a.ts - b.ts)
    for (const change of file.changes) {
      file.added += change.added
      file.removed += change.removed
      file.lastAt = Math.max(file.lastAt, change.ts)
      if (change.subagentId !== null) {
        file.subagentChanges += 1
      }
    }
    files.push(file)
  }
  files.sort((a, b) => b.lastAt - a.lastAt)
  return { files, failed, pending }
}

export function splitPath(path: string): { name: string; dir: string } {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  if (cut < 0) {
    return { name: path, dir: '' }
  }
  return { name: path.slice(cut + 1), dir: path.slice(0, cut) }
}
