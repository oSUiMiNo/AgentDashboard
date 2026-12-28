/**
 * 枠をほかのグループへ移す（一覧と左の列で共通）。
 *
 * **返事を待たずに移した先へ出す。** 待つと、離した物が元の場所へ一瞬戻って見える。
 * 返事（`projects`）が同じになるか、断られたら手放す。
 */

import { useEffect, useMemo, useState } from 'react'

import { layoutOf, moveToGroup } from '@/lib/projectGroups'
import { ECHO_TIMEOUT_MS } from '@/lib/useReorder'
import { getPjtGroups, savePjtLayout } from '@/stores/projectGroups'
import { getProjects, useProjects } from '@/stores/projects'

interface Movable {
  projectId?: string
  groupId?: string
}

export function usePjtMove<T extends Movable>(
  items: T[],
  /** 保存の結果。断られたら理由、通れば `null` */
  onResult: (reason: string | null) => void,
): { shown: T[]; move: (ids: readonly string[], to: string | null) => void } {
  const projects = useProjects()
  const [moving, setMoving] = useState<{ ids: readonly string[]; to: string | null } | null>(null)

  const move = (ids: readonly string[], to: string | null) => {
    setMoving({ ids, to })
    void savePjtLayout(moveToGroup(layoutOf(getProjects(), getPjtGroups()), ids, to)).then(
      (reason) => {
        onResult(reason)
        if (reason !== null) setMoving(null)
      },
    )
  }

  useEffect(() => {
    if (moving === null) return
    const 届いた = moving.ids.every((id) => {
      const project = projects.find((each) => each.id === id)
      return project === undefined || (project.group_id ?? null) === moving.to
    })
    if (届いた) {
      setMoving(null)
      return
    }
    const timer = setTimeout(() => setMoving(null), ECHO_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [moving, projects])

  const shown = useMemo(() => {
    if (moving === null) return items
    const ids = new Set(moving.ids)
    const moved = (item: T) => ids.has(item.projectId ?? '')
    return [
      ...items.filter((item) => !moved(item)),
      ...items.filter(moved).map((item) => ({ ...item, groupId: moving.to ?? undefined })),
    ]
  }, [items, moving])

  return { shown, move }
}
