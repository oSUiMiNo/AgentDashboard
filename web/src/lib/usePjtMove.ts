/**
 * 枠をほかのグループへ移す（一覧と左の列で共通）。
 *
 * **返事を待たずに移した先へ出す。** 待つと、離した物が元の場所へ一瞬戻って見える。
 * 移動は1つずつ覚え、知らせ（`projects`）が同じになるか、断られるか、返事の後で
 * 知らせが来ないまま時間が切れたら手放す。
 */

import { useEffect, useMemo, useRef, useState } from 'react'

import { ECHO_TIMEOUT_MS } from '@/lib/useReorder'
import { movePjts } from '@/stores/projectGroups'
import { useProjects } from '@/stores/projects'

interface Movable {
  projectId?: string
  groupId?: string
}

interface Move {
  ids: readonly string[]
  to: string | null
}

export function usePjtMove<T extends Movable>(
  items: T[],
  /** 保存の結果。断られたら理由、通れば `null` */
  onResult: (reason: string | null) => void,
): { shown: T[]; move: (ids: readonly string[], to: string | null) => void } {
  const projects = useProjects()
  const [moves, setMoves] = useState<readonly Move[]>([])
  const alive = useRef(true)
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>())

  useEffect(() => {
    alive.current = true
    const pending = timers.current
    return () => {
      alive.current = false
      pending.forEach(clearTimeout)
      pending.clear()
    }
  }, [])

  const drop = (done: Move) => setMoves((now) => now.filter((each) => each !== done))

  const move = (ids: readonly string[], to: string | null) => {
    const next: Move = { ids, to }
    setMoves((now) => [...now, next])
    void movePjts(ids, to).then((reason) => {
      onResult(reason)
      if (!alive.current) return
      if (reason !== null) {
        drop(next)
        return
      }
      // 前の操作の返事を待つ間があるので、知らせを待つ時間は返事の後から数える
      const timer = setTimeout(() => {
        timers.current.delete(timer)
        drop(next)
      }, ECHO_TIMEOUT_MS)
      timers.current.add(timer)
    })
  }

  useEffect(() => {
    /*
      同じ枠を続けて移した時は、前の移動が片付くまで後の移動を片付けない。
      元の場所へ戻す移動は、知らせが届く前から「届いた」ように見えるため。
    */
    const earlier = new Set<string>()
    const arrived = new Set<Move>()
    for (const each of moves) {
      const 届いた =
        !each.ids.some((id) => earlier.has(id)) &&
        each.ids.every((id) => {
          const project = projects.find((one) => one.id === id)
          return project === undefined || (project.group_id ?? null) === each.to
        })
      if (届いた) arrived.add(each)
      else each.ids.forEach((id) => earlier.add(id))
    }
    if (arrived.size > 0) setMoves((now) => now.filter((each) => !arrived.has(each)))
  }, [moves, projects])

  const shown = useMemo(
    () =>
      moves.reduce((list, { ids, to }) => {
        const moving = new Set(ids)
        const byId = new Map(list.map((item) => [item.projectId, item]))
        return [
          ...list.filter((item) => !moving.has(item.projectId ?? '')),
          // サーバは送った順で末尾へ足す
          ...ids.flatMap((id) => {
            const item = byId.get(id)
            return item === undefined ? [] : [{ ...item, groupId: to ?? undefined }]
          }),
        ]
      }, items),
    [items, moves],
  )

  return { shown, move }
}
