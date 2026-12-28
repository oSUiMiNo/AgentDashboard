/**
 * 見出しを掴んでグループの順を変える間は、区切りを見出しだけにする（一覧と左の列で共通）。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

import { REORDER_SETTLE_MS, type Bound, type Scroller } from './useReorder'

export function useHeadingFold(
  bind: (id: string) => Bound,
  scroller: Scroller,
  /** 見出しの ID。掴んでいる物がここから消えたら、離した時と同じく開き直す */
  ids: readonly string[],
) {
  /* 値は、掴んだ見出しが指の下から動かないように上へ足す余白。畳んでいなければ `null` */
  const [folded, setFolded] = useState<number | null>(null)
  const elements = useRef(new Map<string, HTMLElement>())
  const scroll = useRef(0)
  const unfold = useRef<ReturnType<typeof setTimeout> | null>(null)
  const grabbed = useRef<string | null>(null)

  // 見出しが収まってから開き直す
  const reopen = useCallback(() => {
    grabbed.current = null
    unfold.current = setTimeout(() => {
      unfold.current = null
      flushSync(() => setFolded(null))
      const box = scroller.get()
      if (box !== null) box.scrollTop = scroll.current
    }, REORDER_SETTLE_MS)
  }, [scroller])

  useEffect(() => {
    if (grabbed.current !== null && !ids.includes(grabbed.current)) reopen()
  }, [ids, reopen])

  const track = (id: string, element: HTMLElement | null) => {
    if (element === null) elements.current.delete(id)
    else elements.current.set(id, element)
  }

  const grab = useCallback(
    (id: string): Bound => {
      const bound = bind(id)
      return {
        onGrab: (origin) => {
          if (unfold.current !== null) clearTimeout(unfold.current)
          grabbed.current = id
          const element = elements.current.get(id)
          const box = scroller.get()
          const before = element?.getBoundingClientRect().top ?? 0
          scroll.current = box?.scrollTop ?? 0
          flushSync(() => setFolded(0))
          const moved = before - (element?.getBoundingClientRect().top ?? 0)
          if (moved > 0) flushSync(() => setFolded(moved))
          else if (box !== null) box.scrollTop -= moved
          bound.onGrab(origin)
        },
        onMove: bound.onMove,
        onDrop: () => {
          bound.onDrop()
          if (grabbed.current !== null) reopen()
        },
      }
    },
    [bind, reopen, scroller],
  )

  return { folded, track, grab }
}
