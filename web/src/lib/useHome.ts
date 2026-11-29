import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { kindOf } from '@/lib/path'
import { homeFor } from '@/lib/routes'
import { useProjects, useProjectsSettled } from '@/stores/projects'

/**
 * ✕ を押したときに行く一覧。**まだ決められないときは `null`。**
 *
 * 種類（PJT かハーネスか）は枠の一覧が持つ。読み込み直した直後は一覧がまだ届いておらず、
 * その枠が「無い」のか「まだ来ていない」のか分からない。**枠が見つかるか、一覧の取得が
 * 決着する（[`useProjectsSettled`]）まで `null` を返す**——ここで PJT の一覧と決めつけると、
 * ハーネスの枠の画面から ✕ で PJT の一覧へ落ちる。
 */
export function useHomeFor(host: string, project: string | undefined): string | null {
  const projects = useProjects()
  const settled = useProjectsSettled()
  const entry = projects.find((item) => item.host === host && item.path === project)
  if (entry) {
    return homeFor(kindOf(entry))
  }
  return settled ? homeFor('project') : null
}

/**
 * 一覧へ移る関数。**行き先が決まっていなければ、決まるまで待ってから移る。**
 *
 * 待つのは一覧の取得が決着するまでの短い間だけ。取得に失敗しても決着として数えるので
 * （`loadProjects`）、✕ が永久に効かなくなることは無い。
 */
export function useGoHome(home: string | null): () => void {
  const navigate = useNavigate()
  const [waiting, setWaiting] = useState(false)
  useEffect(() => {
    if (waiting && home !== null) {
      setWaiting(false)
      navigate(home)
    }
  }, [waiting, home, navigate])
  return useCallback(() => {
    if (home === null) {
      setWaiting(true)
      return
    }
    navigate(home)
  }, [home, navigate])
}
