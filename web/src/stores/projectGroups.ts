/**
 * PJT のグループ（利用者が名前を付ける束）のストア。
 *
 * **持つのはグループの名前と順だけ。** どの枠が入るかは枠の側（[`ProjectView.group_id`]、
 * [`@/stores/projects`]）にある。画面に出す順は [`arrange`](@/lib/projectGroups) で組む。
 *
 * # 楽観更新はしない
 *
 * 口を叩く関数はストアを書き換えない。**書けてから配られる** `project_groups` で変わる
 * （枠の `saveProjectOrder` と同じ作法）。掴んで離した直後に元へ戻って見えないように
 * するのは掴んだ側（`useReorder` が手元の並びを見せ続ける）の仕事である。
 */

import { useSyncExternalStore } from 'react'
import type { ProjectGroupView } from '@/lib/protocol'
import type { ProjectLayout } from '@/lib/projectGroups'

let groups: ProjectGroupView[] = []
const listeners = new Set<() => void>()

function notify() {
  for (const listener of listeners) {
    listener()
  }
}

/** グループの一覧を丸ごと取り込む（接続時の取得と `project_groups` の便）。 */
export function applyProjectGroups(list: readonly ProjectGroupView[]) {
  groups = [...list].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
  notify()
}

/** テストの後始末用。 */
export function clearProjectGroups() {
  applyProjectGroups([])
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** いまのグループ（並び順）。 */
export function usePjtGroups(): ProjectGroupView[] {
  return useSyncExternalStore(
    subscribe,
    () => groups,
    () => groups,
  )
}

/** 購読しない読み取り。 */
export function getPjtGroups(): ProjectGroupView[] {
  return groups
}

/**
 * `GET /api/project-groups` を読む。**取り込みは呼んだ側**——枠の一覧と同じ瞬間に
 * 入れるため（`loadProjects`）。読めなければ `null`。
 */
export async function fetchPjtGroups(): Promise<ProjectGroupView[] | null> {
  try {
    const response = await fetch('/api/project-groups')
    if (!response.ok) {
      return null
    }
    const list = (await response.json()) as unknown
    return Array.isArray(list) ? (list as ProjectGroupView[]) : null
  } catch {
    return null
  }
}

/** 戻り値は断られた理由（利用者へそのまま出せる文）。通れば `null`。 */
async function send(
  method: 'POST' | 'PUT' | 'DELETE',
  url: string,
  body: unknown,
  failed: string,
): Promise<string | null> {
  try {
    const response = await fetch(url, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    })
    if (!response.ok) {
      return (await response.text()).trim() || failed
    }
    return null
  } catch {
    return failed
  }
}

/** グループを末尾に作り、`projectIds` の枠を入れる。 */
export function createPjtGroup(
  name: string,
  projectIds: readonly string[] = [],
): Promise<string | null> {
  return send(
    'POST',
    '/api/project-groups',
    { name, project_ids: projectIds },
    'グループを作れませんでした',
  )
}

export function renamePjtGroup(id: string, name: string): Promise<string | null> {
  return send('PUT', `/api/project-groups/${id}`, { name }, '名前を変えられませんでした')
}

/** グループだけを消す。中の PJT はグループなしへ戻る。 */
export function removePjtGroup(id: string): Promise<string | null> {
  return send('DELETE', `/api/project-groups/${id}`, undefined, 'グループを消せませんでした')
}

/**
 * グループの順・枠の所属・枠の順を丸ごと送る。
 *
 * **全部のグループと全部の PJT がちょうど1回ずつ要る**（絞り込みで隠れている枠も）。
 * 組み立ては [`layoutOf`](@/lib/projectGroups) から始める。
 */
export function savePjtLayout(layout: ProjectLayout): Promise<string | null> {
  return send('PUT', '/api/projects/layout', layout, '並べ替えを保存できませんでした')
}
