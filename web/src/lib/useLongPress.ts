/** 指だけの長押し。成立したら `arm`（掴みへ移る）を呼び、直後の `click` を捨てさせる。 */

import { useEffect, useRef, type PointerEvent } from 'react'

import { NO_GRAB_ATTR } from './useGrip'
import { LONG_PRESS_MS, movedTooFar } from './press'

export function useLongPress(arm: () => void) {
  const pending = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null)
  const touch = useRef(false)
  const armed = useRef(false)

  const cancel = () => {
    if (pending.current !== null) clearTimeout(pending.current.timer)
    pending.current = null
  }
  useEffect(() => () => clearTimeout(pending.current?.timer), [])

  return {
    cancel,
    start: (event: PointerEvent) => {
      cancel()
      armed.current = false
      touch.current = event.pointerType !== 'mouse'
      if (!touch.current || (event.target as Element).closest(`[${NO_GRAB_ATTR}]`)) return
      pending.current = {
        x: event.clientX,
        y: event.clientY,
        timer: setTimeout(() => {
          armed.current = true
          arm()
        }, LONG_PRESS_MS),
      }
    },
    move: (event: PointerEvent) => {
      const at = pending.current
      if (at !== null && movedTooFar(event.clientX - at.x, event.clientY - at.y)) cancel()
    },
    touching: () => touch.current,
    /** 掴んで離しただけの `click` を捨てる */
    swallow: () => {
      const was = armed.current
      armed.current = false
      return was
    },
  }
}
