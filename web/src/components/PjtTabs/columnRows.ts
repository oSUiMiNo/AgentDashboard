/** 左の列に出す行（どれを・どの区切りに・どの順で）。 */

import { arrange, type Section } from '@/lib/projectGroups'
import { kindOf } from '@/lib/path'
import type { ProjectGroupView, ProjectKind, ProjectView } from '@/lib/protocol'
import { tabKey } from '@/stores/pjtTabs'
import type { LooseFolder } from '@/stores/sessions'

export interface ColumnItem {
  /** `tabKey(host, project)` */
  key: string
  host: string
  project: string
  /** 無ければ「未登録のフォルダ」 */
  projectId?: string
  groupId?: string
  kind?: ProjectKind
}

/** 登録した PJT の全部と、未登録のフォルダ（カードがある物と、開いている物）。 */
export function columnItems(
  projects: readonly ProjectView[],
  loose: readonly LooseFolder[],
  opened: readonly LooseFolder[],
): ColumnItem[] {
  const items: ColumnItem[] = projects.map((project) => ({
    key: tabKey(project.host, project.path),
    host: project.host,
    project: project.path,
    projectId: project.id,
    groupId: project.group_id,
    kind: kindOf(project),
  }))
  const have = new Set(items.map((item) => item.key))
  for (const { host, project } of [...loose, ...opened]) {
    const key = tabKey(host, project)
    if (have.has(key)) continue
    have.add(key)
    items.push({ key, host, project })
  }
  return items
}

/**
 * 区切りに分ける（順は一覧と同じ）。枠の記録が届くまでは、どれが未登録のフォルダかを
 * 言えないので、開いている物だけを見出し無しで並べる。
 */
export function columnSections(
  items: readonly ColumnItem[],
  groups: readonly ProjectGroupView[],
  settled: boolean,
  isOpen: (key: string) => boolean,
): Section<ColumnItem>[] {
  return settled
    ? arrange(items, groups)
    : [{ kind: 'ungrouped', items: items.filter((item) => isOpen(item.key)) }]
}

/** 閉じた行の次に移る先。見えている順で、すぐ下の開いている行。無ければすぐ上。 */
export function neighborOf(
  visible: readonly string[],
  key: string,
  isOpen: (key: string) => boolean,
): string | undefined {
  const at = visible.indexOf(key)
  if (at < 0) return undefined
  return (
    visible.slice(at + 1).find(isOpen) ??
    visible
      .slice(0, at)
      .reverse()
      .find(isOpen)
  )
}

/** 区切りの中で、いま出す行。畳んだ区切りには、選んでいる1行だけを残す */
export function shownRows(
  section: Section<ColumnItem>,
  closed: boolean,
  activeKey: string | null,
): ColumnItem[] {
  return closed ? section.items.filter((item) => item.key === activeKey) : section.items
}

/** 見出しに焦点がある時の、列の中の鍵（行の鍵とぶつからない） */
export const headKey = (key: string) => `head\n\n${key}`

/** `aria-keyshortcuts` の綴りと、`title` に添える字。その行で効く物だけを出す */
export const MOVE_KEYS = [
  'Control+Shift+ArrowUp Control+Shift+ArrowDown',
  '並べ替え：Ctrl+Shift+↑ ↓',
] as const
export const CLOSE_KEYS = ['Delete Backspace', '閉じる：Delete'] as const
