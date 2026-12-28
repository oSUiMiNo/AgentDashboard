import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { MAX_BUILT, paneZones, panesToDrop, type PaneZones } from '@/lib/nearPanes'
import { inHiddenTab, usePjtHiddenCheck } from '@/lib/pjtTabScope'

/**
 * **見えている区画だけ中身を作る**（`DESIGN.md` §63）。並びの全部を作ると、区画が数十本ある
 * PJT では画面を切り替えるたびに数秒ふさがる。
 *
 * - 窓に掛かる区画は、**画面に出る前に**作る（`useLayoutEffect` と、送った時の同期の描き直し）
 * - 左右1画面ぶんの隣は、手が空いた時に1つずつ作る
 * - 作った区画は残し、[`MAX_BUILT`] を超えたら長く見ていない物から戻す。**利用者が触った区画・
 *   添付を抱えた区画・焦点のある区画は戻さない**
 * - 並べ替えで掴んでいる間は、作る・戻すをしない
 *
 * 全部作るのは `IntersectionObserver` が無い環境だけ。**レールの幅が 0 の間は何もせず**、
 * 幅が出た知らせ（`ResizeObserver`）を待つ——畳まれた瞬間に測って全部作ると、そのまま残る。
 */

/** 区画の中で起きたら「触った」と数える出来事 */
const TOUCHES = ['pointerdown', 'keydown', 'input', 'paste', 'drop', 'focusin', 'wheel'] as const

type Built = ReadonlySet<string> | 'all'

const PANE = '[data-testid="session-view"]'

export function useNearPanes(
  railRef: RefObject<HTMLDivElement | null>,
  ids: readonly string[],
  reordering: boolean,
): (id: string) => boolean {
  const [built, setBuilt] = useState<Built>(() =>
    typeof IntersectionObserver === 'undefined' ? 'all' : new Set(),
  )
  const current = useRef(built)
  const seen = useRef(new Map<string, number>())
  const touched = useRef(new Set<string>())
  const tick = useRef(0)
  const idle = useRef<(() => void) | null>(null)
  const held = useRef(reordering)
  held.current = reordering
  const isHidden = usePjtHiddenCheck()

  const commit = useCallback((next: Built) => {
    current.current = next
    setBuilt(next)
  }, [])

  const sectionsOf = useCallback(
    (rail: HTMLElement) => [...rail.children].filter((one): one is HTMLElement => one.matches(PANE)),
    [],
  )

  const zonesOf = useCallback((rail: HTMLElement, sections: HTMLElement[]): PaneZones | null => {
    const view = rail.getBoundingClientRect()
    if (view.right - view.left <= 0) return null
    return paneZones(
      view,
      sections.map((section) => {
        const box = section.getBoundingClientRect()
        return { id: section.dataset.cardId ?? '', left: box.left, right: box.right }
      }),
    )
  }, [])

  /** 戻してはいけない区画か */
  const pinned = useCallback((section: HTMLElement | undefined, id: string) => {
    if (touched.current.has(id)) return true
    if (section === undefined) return false
    return (
      section.contains(document.activeElement) ||
      section.querySelector('[data-testid="composer-attachment"]') !== null
    )
  }, [])

  /** 上限を超えたぶんを戻す。`visible` と、触った区画は残す。`keepNear` なら隣も残す */
  const trim = useCallback(
    (next: Set<string>, sections: HTMLElement[], zones: PaneZones, max: number, keepNear = false) => {
      const byId = new Map(sections.map((section) => [section.dataset.cardId ?? '', section]))
      const visible = new Set(zones.visible)
      const near = new Set(zones.near)
      for (const id of panesToDrop(
        next,
        (id) => visible.has(id) || (keepNear && near.has(id)) || pinned(byId.get(id), id),
        near,
        seen.current,
        max,
      )) {
        next.delete(id)
      }
    },
    [pinned],
  )

  // 隣を1つずつ。手が空くのを待ち、1つ作ったら次を予約する
  const prebuild = useCallback(() => {
    if (idle.current !== null) return
    const run = () => {
      idle.current = null
      const rail = railRef.current
      const now = current.current
      if (!rail || now === 'all' || held.current || inHiddenTab(rail)) return
      const sections = sectionsOf(rail)
      const zones = zonesOf(rail, sections)
      const id = zones?.near.find((one) => !now.has(one))
      if (zones === null || id === undefined) return
      const next = new Set(now)
      // 1つぶん空ける。空けられない（全部が隣か触った区画）なら、ここで止める。
      // **隣を作るために別の隣を戻さない**——戻した方を次に作り、いつまでも入れ替え続ける
      trim(next, sections, zones, MAX_BUILT - 1, true)
      if (next.size >= MAX_BUILT) return
      next.add(id)
      seen.current.set(id, ++tick.current)
      commit(next)
      prebuild()
    }
    if (typeof requestIdleCallback === 'function') {
      const handle = requestIdleCallback(run, { timeout: 500 })
      idle.current = () => cancelIdleCallback(handle)
    } else {
      const handle = setTimeout(run, 50)
      idle.current = () => clearTimeout(handle)
    }
  }, [commit, railRef, sectionsOf, trim, zonesOf])

  /** 見えている区画を作る。`sync` なら、画面に出る前に描き切る */
  const measure = useCallback(
    (sync: boolean) => {
      const rail = railRef.current
      const now = current.current
      if (!rail || now === 'all' || held.current || inHiddenTab(rail)) return
      const sections = sectionsOf(rail)
      if (sections.length === 0) return
      const zones = zonesOf(rail, sections)
      if (zones === null) return
      const present = new Set(sections.map((section) => section.dataset.cardId ?? ''))
      const next = new Set([...now].filter((id) => present.has(id)))
      for (const id of zones.visible) {
        next.add(id)
        seen.current.set(id, ++tick.current)
      }
      trim(next, sections, zones, MAX_BUILT)
      if (next.size !== now.size || [...next].some((id) => !now.has(id))) {
        if (sync) flushSync(() => commit(next))
        else commit(next)
      }
      if (zones.near.some((id) => !next.has(id))) prebuild()
    },
    [commit, prebuild, railRef, sectionsOf, trim, zonesOf],
  )

  // 裏へ回ったことを覚える。表へ戻る時は、送り位置が入れ直されてから測る
  const wasHidden = useRef(false)
  useLayoutEffect(
    () => () => {
      wasHidden.current = isHidden()
    },
    [isHidden],
  )

  const order = ids.join(' ')
  useLayoutEffect(() => {
    if (wasHidden.current) {
      wasHidden.current = false
    } else {
      // layout effect の中の state の書き換えは、画面に出る前に描かれる
      measure(false)
    }
    // 親（`PjtPages`）の送り位置の入れ直しは、この後に走る
    let live = true
    queueMicrotask(() => {
      if (live) measure(true)
    })
    return () => {
      live = false
    }
  }, [measure, order, reordering])

  useEffect(() => {
    const rail = railRef.current
    if (!rail) return
    const onScroll = () => measure(true)
    const onTouch = (event: Event) => {
      if (!(event.target instanceof Element)) return
      // 縦のホイールは区画の中を読んでいる。横はレールを送っているだけ
      if (
        event instanceof WheelEvent &&
        (event.defaultPrevented || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY))
      ) {
        return
      }
      const section = event.target.closest<HTMLElement>(PANE)
      if (!section || !rail.contains(section)) return
      // 区画そのものへの焦点とキーは、面の送り（`useRailPanes`）
      if (event.target === section && (event.type === 'keydown' || event.type === 'focusin')) return
      const id = section.dataset.cardId
      if (id !== undefined) touched.current.add(id)
    }
    rail.addEventListener('scroll', onScroll, { passive: true })
    for (const type of TOUCHES) rail.addEventListener(type, onTouch, { capture: true, passive: true })
    const resize =
      typeof ResizeObserver === 'undefined'
        ? null
        : // 窓が広がって見えた区画は、その絵が出る前に作る
          new ResizeObserver(() => queueMicrotask(() => measure(true)))
    resize?.observe(rail)
    return () => {
      rail.removeEventListener('scroll', onScroll)
      for (const type of TOUCHES) rail.removeEventListener(type, onTouch, { capture: true })
      resize?.disconnect()
      idle.current?.()
      idle.current = null
    }
  }, [measure, railRef])

  // 送る以外で区画が窓へ入る（前の列が閉じた等）ときは、こちらが拾う
  useEffect(() => {
    const rail = railRef.current
    if (!rail || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(() => measure(false), { root: rail })
    for (const section of sectionsOf(rail)) observer.observe(section)
    return () => observer.disconnect()
  }, [measure, order, railRef, sectionsOf])

  return useCallback((id: string) => built === 'all' || built.has(id), [built])
}
