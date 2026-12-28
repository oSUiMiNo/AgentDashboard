/**
 * 履歴の検索（操作の強化 設計§4-7）。
 *
 * # 何を探すか
 *
 * 画面に出ている行ではなく、**履歴のノードの本文**を探す。畳みの中・巻き戻し前の枝・
 * サブエージェントの中の本文も、同じ木の中にあるので同じ道で当たる。
 * 当たった先をどう見せるか（畳みを開く・位置へ運ぶ）は `stores/historyReveal.ts` の仕事で、
 * ここは**純関数だけ**を持つ。
 *
 * # 件数の数え方
 *
 * 1つのノードに語が何度出てきても、**当たりは1件**（1件が「跳ぶ先1つ」）。
 * ノード内の出現回数は `occurrences` に残す。
 *
 * # 大きな履歴でも重くしない
 *
 * ノードごとの「探す用の本文」は `TreeNode` の参照を鍵にした `WeakMap` へ置く。届いた結果で
 * ノードが差し替わったときだけ作り直され、入力のたびに全部を平らにし直さない。
 */

import { sentMarkImages, withoutSentMarks } from '@/lib/inlineImages'
import { imageNodesOf, imagesByMessage, type ImageNode } from '@/lib/messageImages'
import type { Node, NodeId, TreeNode } from '@/lib/protocol'

export interface SearchEntry {
  id: NodeId
  ts: number
  folded: string
}

export interface SearchHit {
  id: NodeId
  occurrences: number
}

const SKIPPED_RESULT_KEYS: ReadonlySet<string> = new Set(['originalFile', 'structuredPatch'])
const MAX_DEPTH = 8
const MAX_CHARS_PER_NODE = 400_000

export function foldCase(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    const low = ch.toLowerCase()
    out += low.length === 1 ? low : ch
  }
  return out
}

function collectLeaves(value: unknown, skipKeys: ReadonlySet<string>, out: string[], depth: number): void {
  if (depth > MAX_DEPTH || value === null || value === undefined) {
    return
  }
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    out.push(String(value))
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectLeaves(item, skipKeys, out, depth + 1)
    }
    return
  }
  if (typeof value === 'object') {
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (!skipKeys.has(key)) {
        collectLeaves(inner, skipKeys, out, depth + 1)
      }
    }
  }
}

const NO_KEYS: ReadonlySet<string> = new Set()

const NO_IMAGES: readonly ImageNode[] = []
const imagesOfNode = new WeakMap<Node, readonly ImageNode[]>()

function withoutAttachedMarks(text: string, images: readonly ImageNode[]): string {
  return withoutSentMarks(text, sentMarkImages(text, images), ' ')
}

export function searchableTextOf(node: Node, images = imagesOfNode.get(node) ?? NO_IMAGES): string {
  switch (node.kind) {
    case 'user_message': {
      const typed = node.command?.typed
      const text = withoutAttachedMarks(node.text, images)
      return typed ? `${withoutAttachedMarks(typed, images)}\n${text}` : text
    }
    case 'assistant_text':
    case 'thinking':
      return node.text
    case 'queued_message':
      return node.taken ? '' : node.text
    case 'tool_call': {
      const parts: string[] = [node.name]
      collectLeaves(node.input, NO_KEYS, parts, 0)
      collectLeaves(node.result, SKIPPED_RESULT_KEYS, parts, 0)
      const joined = parts.join('\n')
      return joined.length > MAX_CHARS_PER_NODE ? joined.slice(0, MAX_CHARS_PER_NODE) : joined
    }
    default:
      return ''
  }
}

const foldedByNode = new WeakMap<TreeNode, { key: string; folded: string }>()

function foldedTextOf(item: TreeNode, images: readonly ImageNode[]): string {
  const key = images.map((image) => image.number ?? '?').join(',')
  const known = foldedByNode.get(item)
  if (known?.key === key) {
    return known.folded
  }
  const folded = foldCase(searchableTextOf(item.node, images))
  foldedByNode.set(item, { key, folded })
  return folded
}

export function buildSearchEntries(nodes: ReadonlyMap<NodeId, TreeNode>): SearchEntry[] {
  const entries: SearchEntry[] = []
  const owned = imagesByMessage([...nodes.keys()], nodes)
  for (const item of nodes.values()) {
    const images = imageNodesOf(owned?.get(item.id), nodes)
    imagesOfNode.set(item.node, images)
    const folded = foldedTextOf(item, images)
    if (folded !== '') {
      entries.push({ id: item.id, ts: Number.isFinite(item.ts) ? item.ts : 0, folded })
    }
  }
  return entries.sort((a, b) => a.ts - b.ts)
}

export function normalizeQuery(query: string): string {
  return foldCase(query.trim())
}

export function excerptAround(text: string, query: string, radius = 28): string | null {
  const needle = normalizeQuery(query)
  if (needle === '') {
    return null
  }
  const at = foldCase(text).indexOf(needle)
  if (at < 0) {
    return null
  }
  const start = Math.max(0, at - radius)
  const end = Math.min(text.length, at + needle.length + radius)
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim()
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`
}

export function countOccurrences(haystack: string, needle: string): number {
  if (needle === '') {
    return 0
  }
  let count = 0
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at < 0) {
      return count
    }
    count += 1
    from = at + needle.length
  }
}

export function findHits(entries: readonly SearchEntry[], query: string): SearchHit[] {
  const needle = normalizeQuery(query)
  if (needle === '') {
    return []
  }
  const hits: SearchHit[] = []
  for (const entry of entries) {
    if (entry.folded.indexOf(needle) >= 0) {
      hits.push({ id: entry.id, occurrences: countOccurrences(entry.folded, needle) })
    }
  }
  return hits
}

export function stepIndex(current: number, count: number, direction: 1 | -1): number {
  if (count <= 0) {
    return -1
  }
  if (current < 0) {
    return direction === 1 ? 0 : count - 1
  }
  return (current + direction + count) % count
}

export interface FindKeyEvent {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
  isComposing: boolean
}

export function isHistoryFindShortcut(event: FindKeyEvent): boolean {
  if (event.isComposing || event.altKey || event.shiftKey) {
    return false
  }
  if (!event.ctrlKey && !event.metaKey) {
    return false
  }
  return event.key.toLowerCase() === 'f'
}

export function createEntryCache(): (nodes: ReadonlyMap<NodeId, TreeNode>) => SearchEntry[] {
  let refs: TreeNode[] = []
  let cached: SearchEntry[] = []
  return (nodes) => {
    const next = [...nodes.values()]
    if (next.length === refs.length && next.every((item, i) => item === refs[i])) {
      return cached
    }
    refs = next
    cached = buildSearchEntries(nodes)
    return cached
  }
}

let jumpCounter = 0

export function nextJumpNonce(): number {
  jumpCounter += 1
  return jumpCounter
}
