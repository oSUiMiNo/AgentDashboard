import type { Node, TreeNode } from '@/lib/protocol'
import { recordKeyOf } from '@/lib/rewound'

export type ImageNode = Extract<Node, { kind: 'image' }>

export function imagesByMessage(
  ids: readonly string[],
  byId: ReadonlyMap<string, TreeNode>,
): ReadonlyMap<string, readonly string[]> | null {
  let byRecord: Map<string, string[]> | null = null
  for (const id of ids) {
    if (byId.get(id)?.node.kind !== 'image') continue
    byRecord ??= new Map()
    const key = recordKeyOf(id)
    const same = byRecord.get(key)
    if (same) same.push(id)
    else byRecord.set(key, [id])
  }
  if (!byRecord) return null
  const owned = new Map<string, readonly string[]>()
  for (const id of ids) {
    if (byId.get(id)?.node.kind !== 'user_message') continue
    const key = recordKeyOf(id)
    const images = byRecord.get(key)
    if (!images) continue
    owned.set(id, images)
    byRecord.delete(key)
  }
  return owned.size > 0 ? owned : null
}

export function imageNodesOf(
  ids: readonly string[] | undefined,
  byId: ReadonlyMap<string, TreeNode>,
): readonly ImageNode[] {
  return (ids ?? []).flatMap((id) => {
    const node = byId.get(id)?.node
    return node?.kind === 'image' ? [node] : []
  })
}
