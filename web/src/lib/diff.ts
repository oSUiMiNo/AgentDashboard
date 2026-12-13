/**
 * Claude Code が書き出す差分（`structuredPatch`）を、差分表示ライブラリが読める形へ直す。
 *
 * トランスクリプトの Edit/Write の結果には `structuredPatch` という**構造化された差分**が
 * 入っている。unified diff の文字列ではないので、そのままでは `parseDiff` に渡せない。
 * 変換をこの1ファイルに閉じておけば、表示ライブラリを差し替えても影響が広がらない。
 *
 * 元の形（実データ）：
 * ```json
 * {"oldStart":1,"oldLines":4,"newStart":1,"newLines":4,
 *  "lines":[" 変わらない行","-消えた行","+増えた行"]}
 * ```
 * 行頭の1文字が種別で、残りが本文。
 */

import type { ChangeData, HunkData } from 'react-diff-view'
import type { Node } from '@/lib/protocol'

/** 差分を出せるツールのノード（`tool_call` だけ）。 */
type ToolCallNode = Extract<Node, { kind: 'tool_call' }>

/** `toolUseResult` に入っている差分のかたまり。 */
interface StructuredHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: string[]
}

/** ツールの結果から差分表示に必要なものだけ取り出したもの。 */
export interface DiffSource {
  filePath: string
  hunks: HunkData[]
  /** 新規作成なら `add`、既存の書き換えなら `modify` */
  diffType: 'add' | 'modify'
}

/** 差分を出せるツールか（名前ではなく結果の中身で判断する）。 */
export function toDiffSource(result: unknown): DiffSource | null {
  if (typeof result !== 'object' || result === null) {
    return null
  }
  const record = result as Record<string, unknown>
  const patch = record.structuredPatch
  if (!Array.isArray(patch) || patch.length === 0) {
    return null
  }

  const hunks = patch
    .filter(isStructuredHunk)
    .map(toHunk)
    .filter((hunk): hunk is HunkData => hunk !== null)
  if (hunks.length === 0) {
    return null
  }

  return {
    filePath: typeof record.filePath === 'string' ? record.filePath : '',
    hunks,
    // originalFile が空なら新規作成。表示の見出しを変えるためだけに使う
    diffType: record.originalFile ? 'modify' : 'add',
  }
}

function isStructuredHunk(value: unknown): value is StructuredHunk {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const hunk = value as Record<string, unknown>
  return (
    typeof hunk.oldStart === 'number' &&
    typeof hunk.newStart === 'number' &&
    Array.isArray(hunk.lines)
  )
}

function toHunk(source: StructuredHunk): HunkData | null {
  const changes: ChangeData[] = []
  let oldLineNumber = source.oldStart
  let newLineNumber = source.newStart

  for (const line of source.lines) {
    // 壊れた記録（文字列でない要素）で例外を出さない（設計§7）
    if (typeof line !== 'string') {
      continue
    }
    // 「\ No newline at end of file」は差分の注記であって行ではない
    if (line.startsWith('\\')) {
      continue
    }
    const marker = line.slice(0, 1)
    const content = line.slice(1)

    if (marker === '+') {
      changes.push({
        type: 'insert',
        content,
        isInsert: true,
        lineNumber: newLineNumber,
      })
      newLineNumber += 1
    } else if (marker === '-') {
      changes.push({
        type: 'delete',
        content,
        isDelete: true,
        lineNumber: oldLineNumber,
      })
      oldLineNumber += 1
    } else {
      changes.push({
        type: 'normal',
        content,
        isNormal: true,
        oldLineNumber,
        newLineNumber,
      })
      oldLineNumber += 1
      newLineNumber += 1
    }
  }

  if (changes.length === 0) {
    return null
  }

  return {
    // ライブラリが見出しに使うヘッダ。unified diff と同じ書式で組み立てる
    content: `@@ -${source.oldStart},${source.oldLines} +${source.newStart},${source.newLines} @@`,
    oldStart: source.oldStart,
    oldLines: source.oldLines,
    newStart: source.newStart,
    newLines: source.newLines,
    changes,
  }
}

/**
 * ツール1件から作れる差分の見せ方（設計§7）。
 *
 * **`null` は「差分という見せ方が無い」**（編集系でないツール・失敗・未完了）。
 * `unavailable` は編集系だが中身を作れない場合で、見出しに理由を出す。
 */
export type ToolDiff =
  | { kind: 'changes'; source: DiffSource; filePath: string; added: number; removed: number }
  | { kind: 'empty-create'; filePath: string }
  | {
      kind: 'unavailable'
      filePath: string
      reason: 'no-changes' | 'truncated' | 'unknown-form'
    }

/** 編集系のツール名か（記録の中身からは区別できないときの手掛かり）。 */
function isEditToolName(name: string): boolean {
  return name === 'Edit' || name === 'Write' || name === 'NotebookEdit'
}

function filePathOf(node: ToolCallNode, result: unknown): string {
  if (typeof result === 'object' && result !== null) {
    const record = result as Record<string, unknown>
    if (typeof record.filePath === 'string' && record.filePath.length > 0) {
      return record.filePath
    }
  }
  const input = node.input
  if (typeof input === 'object' && input !== null) {
    const record = input as Record<string, unknown>
    for (const key of ['file_path', 'notebook_path', 'path']) {
      const value = record[key]
      if (typeof value === 'string' && value.length > 0) {
        return value
      }
    }
  }
  return 'ファイル'
}

function isTruncatedValue(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  return (value as Record<string, unknown>).__truncated === true
}

/**
 * 新規作成と確認できたか（設計§7）。
 *
 * **`originalFile` のキーが無いだけ、`input.content` があるだけで全緑にしない。**
 * 記録が自分で「作った」と名乗った場合と、旧内容が明示的に空の場合だけを新規とする。
 */
function isNewFile(result: unknown): boolean {
  if (typeof result !== 'object' || result === null) {
    return false
  }
  const record = result as Record<string, unknown>
  if (record.type === 'create') {
    return true
  }
  return 'originalFile' in record && record.originalFile === null
}

function createdContent(node: ToolCallNode, result: unknown): string | null {
  if (typeof result === 'object' && result !== null) {
    const record = result as Record<string, unknown>
    if (typeof record.content === 'string') {
      return record.content
    }
  }
  const input = node.input
  if (typeof input === 'object' && input !== null) {
    const record = input as Record<string, unknown>
    if (typeof record.content === 'string') {
      return record.content
    }
  }
  return null
}

/** 全行を足した行（緑）としての差分。新番号は1から。 */
function sourceOfCreation(filePath: string, content: string): DiffSource {
  const normalized = content.replace(/\r\n?/g, '\n')
  const all = normalized.split('\n')
  // 終端の改行が作る空の1要素だけを落とす。内部の空行は残す（設計§7）
  if (all.length > 0 && all[all.length - 1] === '') {
    all.pop()
  }
  const changes: ChangeData[] = all.map((line, index) => ({
    type: 'insert',
    content: line,
    isInsert: true,
    lineNumber: index + 1,
  }))
  return {
    filePath,
    diffType: 'add',
    hunks: [
      {
        content: `@@ -0,0 +1,${all.length} @@`,
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: all.length,
        changes,
      },
    ],
  }
}

/**
 * ツール1件ぶんの差分（設計§7）。
 *
 * **有効な `structuredPatch` があればそれだけを使う。** パッチから作り直さない・
 * 空パッチの新規作成を二重に足さない。編集系でも中身が作れないときは、理由つきで
 * `unavailable` を返し、偽の増減を出さない。
 */
export function diffForTool(node: ToolCallNode): ToolDiff | null {
  // 失敗・拒否・未完了では偽の差分や増減を作らない（設計§7）
  if (node.status !== 'ok') {
    return null
  }
  const filePath = filePathOf(node, node.result)
  const source = toDiffSource(node.result)
  if (source) {
    const { added, removed } = countChanges(source.hunks)
    return { kind: 'changes', source, filePath, added, removed }
  }
  if (!isEditToolName(node.name)) {
    return null
  }
  if (isTruncatedValue(node.input) || isTruncatedValue(node.result)) {
    return { kind: 'unavailable', filePath, reason: 'truncated' }
  }
  if (node.name === 'Write' && isNewFile(node.result)) {
    const content = createdContent(node, node.result)
    if (content !== null) {
      if (content.replace(/\r\n?/g, '\n').replace(/\n$/, '') === '') {
        return { kind: 'empty-create', filePath }
      }
      const created = sourceOfCreation(filePath, content)
      return {
        kind: 'changes',
        source: created,
        filePath,
        added: countChanges(created.hunks).added,
        removed: 0,
      }
    }
  }
  if (typeof node.result === 'object' && node.result !== null) {
    const record = node.result as Record<string, unknown>
    if ('originalFile' in record) {
      return { kind: 'unavailable', filePath, reason: 'no-changes' }
    }
  }
  return { kind: 'unavailable', filePath, reason: 'unknown-form' }
}

/**
 * 差分の1行（設計§7）。行番号は削除が旧番号、追加が新番号、前後は両方を持つ。
 */
export interface PreviewLine {
  kind: 'normal' | 'insert' | 'delete' | 'gap'
  oldLine: number | null
  newLine: number | null
  content: string
}

export interface DiffPreviewLines {
  lines: PreviewLine[]
  /** 切り詰める前の表示行数（`…` を含む）。 */
  total: number
  truncated: boolean
}

/**
 * 差分の先頭を、指定の行数までに縮める（設計§7）。
 *
 * **一つのツールの全 hunk 合計**で数える。変更を含まない先頭の文脈は最大2行に抑え、
 * 離れた箇所の間は `…` を1行分として入れる。前後の番号は詰め直さない。
 * 長い置換で削除だけで枠が尽きないよう、末尾の削除を1行残して追加を1行入れる。
 */
export function previewLines(source: DiffSource, maxLines = 16): DiffPreviewLines {
  const first = source.hunks[0]
  // 最初の変更より前の文脈は2行まで（数えるのは先頭の塊の先頭だけ）
  let leading = 0
  if (first) {
    for (const change of first.changes) {
      if (change.type !== 'normal') {
        break
      }
      leading += 1
    }
  }
  const skip = Math.max(0, leading - 2)

  // **表示行の総数は、変更の件数から O(hunk) で出す。** 大きな差分でも
  // 全行の文字を作らない（設計§7の「整形済みの行を持たない」）
  let total = 0
  source.hunks.forEach((hunk, index) => {
    total += hunk.changes.length
    if (index > 0) {
      total += 1
    }
  })
  total = Math.max(0, total - skip)

  const lines: PreviewLine[] = []
  /** 窓のすぐ次（削除と追加の入れ替えの判断に使う）。 */
  let firstAfter: PreviewLine | null = null
  /** 窓の後ろで最初に現れる追加（長い削除の並びの後ろ）。 */
  let nextInsert: PreviewLine | null = null
  let skipped = 0

  outer: for (let index = 0; index < source.hunks.length; index += 1) {
    if (index > 0) {
      if (lines.length < maxLines) {
        lines.push({ kind: 'gap', oldLine: null, newLine: null, content: '…' })
      } else if (firstAfter === null) {
        firstAfter = { kind: 'gap', oldLine: null, newLine: null, content: '…' }
        break
      }
    }
    for (const change of source.hunks[index]!.changes) {
      if (index === 0 && change.type === 'normal' && skipped < skip) {
        skipped += 1
        continue
      }
      const line = toPreviewLine(change)
      if (lines.length < maxLines) {
        lines.push(line)
        continue
      }
      if (firstAfter === null) {
        firstAfter = line
      }
      if (line.kind === 'insert') {
        nextInsert = line
        break outer
      }
      if (line.kind !== 'delete') {
        // 削除の並びが切れたら、後ろに追加があっても入れ替えの対象にしない
        break outer
      }
    }
  }

  // 削除だけで枠が尽きたら、**削除を1行残して**、追加を1行入れる（設計§7）。
  // 追加が窓のすぐ次なら入れ替え、離れていれば `…` を挟む。
  if (total > maxLines && lines[lines.length - 1]?.kind === 'delete') {
    let trailingDeletes = 0
    for (let i = lines.length - 1; i >= 0 && lines[i].kind === 'delete'; i -= 1) {
      trailingDeletes += 1
    }
    if (firstAfter?.kind === 'insert' && trailingDeletes > 1) {
      lines.pop()
      lines.push(firstAfter)
    } else if (nextInsert && trailingDeletes > 1) {
      const canPop = Math.min(2, trailingDeletes - 1)
      lines.length -= canPop
      if (canPop === 2) {
        lines.push({ kind: 'gap', oldLine: null, newLine: null, content: '…' })
      }
      lines.push(nextInsert)
    }
  }

  return { lines, total, truncated: total > maxLines }
}

function toPreviewLine(change: ChangeData): PreviewLine {
  if (change.type === 'insert') {
    return { kind: 'insert', oldLine: null, newLine: change.lineNumber ?? null, content: change.content }
  }
  if (change.type === 'delete') {
    return { kind: 'delete', oldLine: change.lineNumber ?? null, newLine: null, content: change.content }
  }
  return {
    kind: 'normal',
    oldLine: change.oldLineNumber ?? null,
    newLine: change.newLineNumber ?? null,
    content: change.content,
  }
}

/** 差分の増減行数（折り畳んだままでも規模が分かるように出す）。 */
export function countChanges(hunks: HunkData[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const hunk of hunks) {
    for (const change of hunk.changes) {
      if (change.type === 'insert') {
        added += 1
      } else if (change.type === 'delete') {
        removed += 1
      }
    }
  }
  return { added, removed }
}
