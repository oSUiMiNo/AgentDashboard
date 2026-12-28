/**
 * 掴んだ物を、ほかの区切りへ落とす（一覧と左の列で共通）。
 *
 * 区切りの中の並べ替えは、区切りごとの [`useReorder`] が持つ。ここが見るのは「指がいま
 * どの区切りの上か」だけで、ほかの区切りの上に居る間は [`away`] が真になり、区切りの中の
 * 並べ替えは止まる。
 *
 * - 区切りの要素には [`sectionRef`] を付ける。落とし先の面は `data-drop="true"`
 * - `useReorder` の `bind(id)` は [`track`] に通し、`useReorder` には [`away`] を渡す
 * - 区切りの矩形は**掴んだ瞬間に1回だけ**測る。端の自動送りのぶんは指の側を写して補正する
 */

import { useCallback, useMemo, useRef } from 'react'

import type { Point } from './reorder'
import type { Bound, Scroller } from './useReorder'

interface Band {
  key: string
  top: number
  bottom: number
  left: number
  right: number
}

interface Held {
  from: string
  bands: Band[]
  scroll0: Point
  over: string | null
}

export interface SectionDrop {
  sectionRef: (key: string) => (element: HTMLElement | null) => void
  /** 掴んだ物の区切りと、落とした先を知らせる相手を足した `bind` */
  track: (from: string, bound: Bound, onDrop: (to: string) => void) => Bound
  /** いま指が、掴んだ物の区切りではない落とし先の上に居るか */
  away: (point: Point) => boolean
  /** 掴んでいる物が消えた。落とさずに、落とし先の印を消す */
  cancel: () => void
}

interface Options {
  /** この区切りへ落とせるか */
  accepts: (key: string) => boolean
  scroller?: Scroller
}

/** 区切りのあいだの隙間（px）。指がここに居ても、近い方の区切りとして扱う */
const SLACK_PX = 8

export function useSectionDrop({ accepts, scroller }: Options): SectionDrop {
  const elements = useRef(new Map<string, HTMLElement>())
  const refs = useRef(new Map<string, (element: HTMLElement | null) => void>())
  const held = useRef<Held | null>(null)
  const acceptsRef = useRef(accepts)
  acceptsRef.current = accepts

  const sectionRef = useCallback((key: string) => {
    let ref = refs.current.get(key)
    if (ref === undefined) {
      ref = (element) => {
        if (element === null) elements.current.delete(key)
        else elements.current.set(key, element)
      }
      refs.current.set(key, ref)
    }
    return ref
  }, [])

  const scrollNow = useCallback((): Point => {
    const box = scroller?.get() ?? null
    return box === null ? { x: 0, y: 0 } : { x: box.scrollLeft, y: box.scrollTop }
  }, [scroller])

  const mark = useCallback((key: string | null) => {
    const now = held.current
    if (now === null || now.over === key) return
    if (now.over !== null) delete elements.current.get(now.over)?.dataset.drop
    if (key !== null) {
      const element = elements.current.get(key)
      if (element !== undefined) element.dataset.drop = 'true'
    }
    now.over = key
  }, [])

  const away = useCallback(
    (point: Point): boolean => {
      const now = held.current
      if (now === null) return false
      const scroll = scrollNow()
      const x = point.x + scroll.x - now.scroll0.x
      const y = point.y + scroll.y - now.scroll0.y
      const within = (slack: number) => (band: Band) =>
        x >= band.left - slack &&
        x <= band.right + slack &&
        y >= band.top - slack &&
        y <= band.bottom + slack
      // 区切りが詰まっている所では、指が実際に乗っている区切りを先にする
      const found = now.bands.find(within(0)) ?? now.bands.find(within(SLACK_PX))
      const key =
        found !== undefined && found.key !== now.from && acceptsRef.current(found.key)
          ? found.key
          : null
      mark(key)
      return key !== null
    },
    [mark, scrollNow],
  )

  const track = useCallback(
    (from: string, bound: Bound, onDrop: (to: string) => void): Bound => ({
      onGrab: (origin) => {
        bound.onGrab(origin)
        const bands: Band[] = []
        for (const [key, element] of elements.current) {
          const box = element.getBoundingClientRect()
          bands.push({ key, top: box.top, bottom: box.bottom, left: box.left, right: box.right })
        }
        held.current = { from, bands, scroll0: scrollNow(), over: null }
      },
      onMove: (point) => {
        away(point)
        bound.onMove(point)
      },
      onDrop: () => {
        const to = held.current?.over ?? null
        bound.onDrop()
        mark(null)
        held.current = null
        if (to !== null) onDrop(to)
      },
    }),
    [away, mark, scrollNow],
  )

  const cancel = useCallback(() => {
    mark(null)
    held.current = null
  }, [mark])

  return useMemo(
    () => ({ sectionRef, track, away, cancel }),
    [sectionRef, track, away, cancel],
  )
}
