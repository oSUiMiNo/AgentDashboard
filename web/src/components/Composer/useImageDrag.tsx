import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import type { Attachment } from '@/lib/attachments'
import type { MarkLayerHandle } from './InlineImageLayer'

const MOUSE_START_PX = 5
export const HOLD_MS = 200
const SCROLL_PX = 8
const EDGE_PX = 20
const EDGE_DWELL_MS = 250

export interface Held {
  one: Attachment
  touch: boolean
  dragging: boolean
}

interface Session {
  one: Attachment
  pointerId: number
  touch: boolean
  phase: 'pressed' | 'armed' | 'dragging' | 'cancelled'
  startX: number
  startY: number
  x: number
  y: number
  動いた: boolean
  end: () => void
}

interface Args {
  formRef: RefObject<HTMLFormElement | null>
  inputRef: RefObject<HTMLTextAreaElement | null>
  layerRef: RefObject<MarkLayerHandle | null>
  onDrop: (mark: string, index: number) => void
}

export function isPlaceImageKey(event: { key: string; altKey: boolean; isComposing: boolean }): boolean {
  return event.key === 'Enter' && event.altKey && !event.isComposing
}

function 次の押下を捨てる() {
  const eat = (event: Event) => {
    event.preventDefault()
    event.stopPropagation()
  }
  window.addEventListener('click', eat, { capture: true, once: true })
  setTimeout(() => window.removeEventListener('click', eat, { capture: true }), 0)
}

export function useImageDrag({ formRef, inputRef, layerRef, onDrop }: Args) {
  const [held, setHeld] = useState<Held | null>(null)
  const ghostRef = useRef<HTMLImageElement>(null)
  const lineRef = useRef<HTMLDivElement>(null)
  const session = useRef<Session | null>(null)
  const drop = useRef(onDrop)
  drop.current = onDrop

  const hitAt = (now: Session) => layerRef.current?.hit(now.x, now.y, now.touch ? 14 : 4) ?? null

  const 描く = () => {
    const now = session.current
    const ghost = ghostRef.current
    const line = lineRef.current
    if (now === null || ghost === null || line === null) return
    const hit = now.phase === 'dragging' ? hitAt(now) : null
    if (hit === null) {
      line.style.display = 'none'
    } else {
      line.style.display = 'block'
      line.style.left = `${hit.x - 1}px`
      line.style.top = `${hit.top}px`
      line.style.height = `${hit.height}px`
    }
    const size = ghost.offsetWidth || 40
    const left = now.touch ? (hit?.x ?? now.x) - size / 2 : now.x + 12
    const top = now.touch ? (hit === null ? now.y - 48 : hit.top - 18) - size : now.y - size - 10
    ghost.style.left = `${Math.min(Math.max(4, left), window.innerWidth - size - 4)}px`
    ghost.style.top = `${Math.max(4, top)}px`
  }

  useLayoutEffect(描く)

  const finish = () => {
    const now = session.current
    if (now === null) return
    session.current = null
    now.end()
    document.documentElement.classList.remove('inline-image-dragging')
    setHeld(null)
  }
  const finishRef = useRef(finish)
  finishRef.current = finish

  const start = (event: ReactPointerEvent<HTMLElement>, one: Attachment) => {
    if (event.button !== 0 || !event.isPrimary || !one.mark) return
    finishRef.current()
    const touch = event.pointerType !== 'mouse'
    let hold: ReturnType<typeof setTimeout> | null = null
    let frame: number | null = null
    let 端に来た時: number | null = null

    const 送る = (time: number) => {
      frame = requestAnimationFrame(送る)
      const now = session.current
      const input = inputRef.current
      if (now === null || input === null || now.phase !== 'dragging') return
      let 描き直す = now.動いた
      now.動いた = false
      const box = input.getBoundingClientRect()
      const edge = Math.min(EDGE_PX, box.height / 3)
      const over = now.y < box.top + edge ? now.y - (box.top + edge) : Math.max(0, now.y - (box.bottom - edge))
      if (over === 0) {
        端に来た時 = null
      } else if (hitAt(now) !== null) {
        端に来た時 ??= time
        if (time - 端に来た時 >= EDGE_DWELL_MS) {
          const before = input.scrollTop
          input.scrollTop = before + Math.sign(over) * Math.min(10, 2 + Math.abs(over) / 3)
          if (input.scrollTop !== before) 描き直す = true
        }
      }
      if (描き直す) 描く()
    }

    const begin = (now: Session) => {
      now.phase = 'dragging'
      document.documentElement.classList.add('inline-image-dragging')
      window.getSelection()?.removeAllRanges()
      setHeld({ one: now.one, touch: now.touch, dragging: true })
      frame = requestAnimationFrame(送る)
    }

    const move = (moved: PointerEvent) => {
      const now = session.current
      if (now === null || moved.pointerId !== now.pointerId || now.phase === 'cancelled') return
      now.x = moved.clientX
      now.y = moved.clientY
      now.動いた = true
      const far = Math.hypot(now.x - now.startX, now.y - now.startY)
      if (now.phase === 'pressed') {
        if (!now.touch && far >= MOUSE_START_PX) begin(now)
        else if (now.touch && far > SCROLL_PX) finishRef.current()
      } else if (now.phase === 'armed' && far > 3) {
        begin(now)
      }
    }
    const up = (released: PointerEvent) => {
      const now = session.current
      if (now === null || released.pointerId !== now.pointerId) return
      now.x = released.clientX
      now.y = released.clientY
      const hit = now.phase === 'dragging' ? hitAt(now) : null
      if (now.phase === 'dragging' || now.phase === 'cancelled') 次の押下を捨てる()
      const mark = now.one.mark
      finishRef.current()
      if (hit !== null && mark) drop.current(mark, hit.index)
    }
    const cancel = (lost: PointerEvent) => {
      if (lost.pointerId === session.current?.pointerId) finishRef.current()
    }
    const key = (pressed: KeyboardEvent) => {
      const now = session.current
      if (pressed.key !== 'Escape' || now === null) return
      if (now.phase !== 'dragging' && now.phase !== 'armed') return
      pressed.preventDefault()
      pressed.stopImmediatePropagation()
      now.phase = 'cancelled'
      document.documentElement.classList.remove('inline-image-dragging')
      setHeld(null)
    }
    const blur = () => finishRef.current()

    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('keydown', key, true)
    window.addEventListener('blur', blur)

    const now: Session = {
      one,
      pointerId: event.pointerId,
      touch,
      phase: 'pressed',
      startX: event.clientX,
      startY: event.clientY,
      x: event.clientX,
      y: event.clientY,
      動いた: false,
      end: () => {
        if (hold !== null) clearTimeout(hold)
        if (frame !== null) cancelAnimationFrame(frame)
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        window.removeEventListener('pointercancel', cancel)
        window.removeEventListener('keydown', key, true)
        window.removeEventListener('blur', blur)
      },
    }
    session.current = now
    if (touch) {
      hold = setTimeout(() => {
        now.phase = 'armed'
        setHeld({ one, touch, dragging: false })
      }, HOLD_MS)
    }
  }

  useEffect(() => {
    const form = formRef.current
    if (form === null) return
    const stop = (event: TouchEvent) => {
      const now = session.current
      if (now?.touch && now.phase !== 'pressed' && event.cancelable) event.preventDefault()
    }
    form.addEventListener('touchmove', stop, { passive: false })
    return () => form.removeEventListener('touchmove', stop)
  }, [formRef])

  useEffect(() => () => finishRef.current(), [])

  const onContextMenu = (event: { preventDefault: () => void }) => {
    if (session.current?.touch) event.preventDefault()
  }

  const overlay =
    held === null
      ? null
      : createPortal(
          <>
            <div ref={lineRef} data-testid="composer-inline-line" className="composer-inline-line" />
            <img
              ref={ghostRef}
              data-testid="composer-inline-ghost"
              src={held.one.preview}
              alt=""
              className="composer-inline-ghost"
            />
          </>,
          document.body,
        )

  return { held, start, onContextMenu, overlay }
}
