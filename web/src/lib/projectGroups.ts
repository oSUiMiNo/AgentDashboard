/**
 * PJT のグループの純関数。`window` も `document` もストアも読まない。
 */

import type { ProjectGroupView, ProjectKind, ProjectView } from '@/lib/protocol'
import { kindOf } from '@/lib/path'

/** 設定フォルダの枠がいつも入る、固定のグループの名前。サーバの同名の定数と同じ値。 */
export const HARNESS_GROUP_NAME = 'ハーネス'

/** 一覧の箱（`ProjectGrouping`）など、画面に並べる1件が持つ欄。 */
export interface Placeable {
  /** 記録のある枠の ID。無ければ「登録していないフォルダ」 */
  projectId?: string
  groupId?: string
  /** 枠の種類。`harness` は固定の「ハーネス」に入る */
  kind?: ProjectKind
}

/**
 * 画面に出す区切り1つ。**名前を変える・消す・掴んで出し入れできるのは `user` だけ**
 * （`group` を持つのも `user` だけ）。
 */
export type Section<T> =
  | { kind: 'user'; group: ProjectGroupView; items: T[] }
  | { kind: 'ungrouped'; items: T[] }
  | { kind: 'harness'; name: typeof HARNESS_GROUP_NAME; items: T[] }
  | { kind: 'unregistered'; items: T[] }

/**
 * 画面に出す順の区切りに分ける。順は、利用者のグループ（並び順）→ グループなし →
 * ハーネス → 登録していないフォルダ。区切りの中の順は、渡された順のまま。
 *
 * 利用者のグループは**中身が空でも出し**、グループなしも空でも出す（掴んだ枠の落とし先）。
 * ハーネスと登録していないフォルダは、中身が無ければ出さない。
 *
 * 一覧に無いグループを指すもの（便の届く順で一瞬起こりうる）は、グループなしに置く。
 */
export function arrange<T extends Placeable>(
  items: readonly T[],
  groups: readonly ProjectGroupView[],
): Section<T>[] {
  const buckets = new Map<string, T[]>(groups.map((group) => [group.id, []]))
  const ungrouped: T[] = []
  const harness: T[] = []
  const unregistered: T[] = []
  for (const item of items) {
    if (item.projectId === undefined) {
      unregistered.push(item)
    } else if (item.kind === 'harness') {
      harness.push(item)
    } else {
      const bucket = item.groupId === undefined ? undefined : buckets.get(item.groupId)
      ;(bucket ?? ungrouped).push(item)
    }
  }
  const sections: Section<T>[] = groups.map((group) => ({
    kind: 'user',
    group,
    items: buckets.get(group.id) ?? [],
  }))
  sections.push({ kind: 'ungrouped', items: ungrouped })
  if (harness.length > 0) {
    sections.push({ kind: 'harness', name: HARNESS_GROUP_NAME, items: harness })
  }
  if (unregistered.length > 0) {
    sections.push({ kind: 'unregistered', items: unregistered })
  }
  return sections
}

const SECTION_NAME = {
  ungrouped: 'グループなし',
  harness: HARNESS_GROUP_NAME,
  unregistered: '登録していないフォルダ',
} as const

/** 見出しに出す名前。 */
export const sectionName = <T>(section: Section<T>): string =>
  section.kind === 'user' ? section.group.name : SECTION_NAME[section.kind]

/** 区切りの鍵（畳みの覚え・落とし先の見分け）。 */
export const sectionKey = <T>(section: Section<T>): string =>
  section.kind === 'user' ? section.group.id : section.kind

/** 見出しを出すか。グループが1つも無い間は「グループなし」の見出しを出さない。 */
export const isTitled = <T>(section: Section<T>, grouped: boolean): boolean =>
  section.kind !== 'ungrouped' || grouped

/** 畳んでいるか。押していなければ、登録していないフォルダだけが畳まれている。 */
export const isClosed = <T>(
  section: Section<T>,
  grouped: boolean,
  collapse: Record<string, boolean>,
): boolean =>
  isTitled(section, grouped) && (collapse[sectionKey(section)] ?? section.kind === 'unregistered')

/** 箱の鍵は（PC, パス）の組（設計§13）。パスだけだと別の PC の同名 PJT と衝突する */
export const boxKey = (box: { host: string; project: string }) =>
  `${box.host}\u0000${box.project}`

/** `PUT /api/projects/layout` の中身。 */
export interface ProjectLayout {
  groups: { id: string; project_ids: string[] }[]
  ungrouped: string[]
}

/** いまの並びを、丸ごと送る形にする。**ここから組み替えて送る。** */
export function layoutOf(
  projects: readonly ProjectView[],
  groups: readonly ProjectGroupView[],
): ProjectLayout {
  const items = projects.map((project) => ({
    projectId: project.id,
    groupId: project.group_id,
    kind: project.kind,
  }))
  const layout: ProjectLayout = { groups: [], ungrouped: [] }
  for (const section of arrange(items, groups)) {
    if (section.kind === 'user') {
      layout.groups.push({
        id: section.group.id,
        project_ids: section.items.map((item) => item.projectId),
      })
    } else if (section.kind === 'ungrouped') {
      layout.ungrouped = section.items.map((item) => item.projectId)
    }
  }
  return layout
}

const listOf = (layout: ProjectLayout, groupId: string | null): readonly string[] =>
  groupId === null
    ? layout.ungrouped
    : (layout.groups.find((group) => group.id === groupId)?.project_ids ?? [])

const withList = (
  layout: ProjectLayout,
  groupId: string | null,
  ids: string[],
): ProjectLayout =>
  groupId === null
    ? { ...layout, ungrouped: ids }
    : {
        ...layout,
        groups: layout.groups.map((group) =>
          group.id === groupId ? { ...group, project_ids: ids } : group,
        ),
      }

/** `ids` をこの順で `to`（`null` はグループなし）の末尾へ移す。 */
export function moveToGroup(
  layout: ProjectLayout,
  ids: readonly string[],
  to: string | null,
): ProjectLayout {
  const moving = new Set(ids)
  const without = (list: readonly string[]) => list.filter((id) => !moving.has(id))
  const rest: ProjectLayout = {
    groups: layout.groups.map((group) => ({ ...group, project_ids: without(group.project_ids) })),
    ungrouped: without(layout.ungrouped),
  }
  return withList(rest, to, [...listOf(rest, to), ...ids])
}

/**
 * 区切りの中の並びを入れ替える。`visible` は画面に出ている枠の新しい順で、
 * 絞り込みで隠れている枠の位置は動かさない。
 */
export function reorderWithin(
  layout: ProjectLayout,
  groupId: string | null,
  visible: readonly string[],
): ProjectLayout {
  const shown = new Set(visible)
  let at = 0
  const next = listOf(layout, groupId).map((id) => (shown.has(id) ? visible[at++] : id))
  return withList(layout, groupId, next)
}

/** グループの順を `ids` の順にする。 */
export function reorderGroups(layout: ProjectLayout, ids: readonly string[]): ProjectLayout {
  const rank = new Map(ids.map((id, at) => [id, at]))
  return {
    ...layout,
    groups: [...layout.groups].sort(
      (a, b) => (rank.get(a.id) ?? ids.length) - (rank.get(b.id) ?? ids.length),
    ),
  }
}

/** グループの名前の上限（字数）。サーバの `NAME_LIMIT` と同じ値。 */
const NAME_LIMIT = 60

export interface FolderSuggestion<T> {
  name: string
  projects: T[]
}

interface Folder {
  host: string
  parts: string[]
}

function partsOf(path: string): string[] {
  return path.split(/[\\/]/).filter((part) => part !== '')
}

/** 根（`/`）とドライブ（`C:`）より深いフォルダを、近い順に（自分自身を含む）。 */
function foldersOf(host: string, parts: string[]): Folder[] {
  const floor = /^[A-Za-z]:$/.test(parts[0] ?? '') ? 2 : 1
  const folders: Folder[] = []
  for (let length = parts.length; length >= floor; length -= 1) {
    folders.push({ host, parts: parts.slice(0, length) })
  }
  return folders
}

const keyOf = (folder: Folder) => `${folder.host}\u0000${folder.parts.join('/')}`

/**
 * 「フォルダごとにまとめる」の分け方。
 *
 * PJT ごとに、登録した PJT を2つ以上含む一番近い親フォルダ（自分自身を含む）を選ぶ。
 * 全体の半分より多くを含むフォルダ（例：開発用の置き場そのもの）は選ばない。PC が違えば
 * 別のフォルダとして数える。**1つしか入らないまとまりは作らない。**
 *
 * `all` には**登録した枠を全部**渡す（半分の判定の母数になる。設定フォルダはここで外す）。
 * `taken` は既にあるグループの名前で、同じ名前は作らない。
 */
export function suggestByFolder<T extends { host: string; path: string; kind?: ProjectKind }>(
  all: readonly T[],
  taken: readonly string[] = [],
): FolderSuggestion<T>[] {
  const projects = all.filter((project) => kindOf(project) === 'project')
  const ancestors = projects.map((project) => foldersOf(project.host, partsOf(project.path)))
  const counts = new Map<string, number>()
  for (const folders of ancestors) {
    for (const folder of folders) {
      counts.set(keyOf(folder), (counts.get(keyOf(folder)) ?? 0) + 1)
    }
  }

  const chosen = new Map<string, { folder: Folder; projects: T[] }>()
  projects.forEach((project, at) => {
    // 近い順なので、2つ以上になった最初が「一番近い」。そこが大きすぎれば、上はもっと大きい
    const folder = ancestors[at].find((each) => (counts.get(keyOf(each)) ?? 0) >= 2)
    if (folder === undefined || (counts.get(keyOf(folder)) ?? 0) * 2 > projects.length) {
      return
    }
    const key = keyOf(folder)
    const entry = chosen.get(key) ?? { folder, projects: [] }
    entry.projects.push(project)
    chosen.set(key, entry)
  })

  const found = [...chosen.values()].filter((entry) => entry.projects.length >= 2)
  const baseName = (folder: Folder) => folder.parts[folder.parts.length - 1]
  const used = new Set([...taken, HARNESS_GROUP_NAME])
  return found.map(({ folder, projects }) => {
    const base = baseName(folder)
    const shared = found.filter((other) => baseName(other.folder) === base).length > 1
    const parent = folder.parts[folder.parts.length - 2]
    const named = shared && parent !== undefined ? `${base}（${parent}）` : base
    let name = fit(named, '')
    for (let n = 2; used.has(name); n += 1) {
      name = fit(named, ` ${n}`)
    }
    used.add(name)
    return { name, projects }
  })
}

/** 上限の字数に収める（番号は残す）。 */
function fit(name: string, suffix: string): string {
  return [...name].slice(0, NAME_LIMIT - suffix.length).join('') + suffix
}
