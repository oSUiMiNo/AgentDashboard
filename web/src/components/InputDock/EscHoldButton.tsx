import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, Ref } from 'react'
import { Button } from '@/components/ui/button'

export const ESC_HOLD_MS = 1500

export const ESC_HAPTIC_MS = 12

export const ESC_DOUBLE_MS = 500

const スイッチ = { switch: '' } as Record<string, string>

function 鳴らす(): void {
  try {
    navigator.vibrate?.(ESC_HAPTIC_MS)
  } catch {
    return
  }
}

interface Props {
  ref?: Ref<HTMLButtonElement>
  disabled: boolean
  touch: boolean
  onFire: () => void
  onDoubleTap: () => void
}

export function EscHoldButton({ ref, disabled, touch, onFire, onDoubleTap }: Props) {
  const [holding, setHolding] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fired = useRef(false)
  const tappedAt = useRef(-Infinity)
  const 元の焦点 = useRef<Element | null>(null)
  const 止めてある = useRef(disabled)
  止めてある.current = disabled
  const 揺らせる = typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function'

  const やめる = () => {
    if (timer.current !== null) {
      clearTimeout(timer.current)
      timer.current = null
    }
    setHolding(false)
  }

  const 離した = () => {
    const tapped = timer.current !== null
    やめる()
    if (!tapped) {
      return
    }
    const now = Date.now()
    if (now - tappedAt.current > ESC_DOUBLE_MS) {
      tappedAt.current = now
      return
    }
    tappedAt.current = -Infinity
    fired.current = true
    鳴らす()
    onDoubleTap()
  }

  useEffect(() => () => {
    if (timer.current !== null) {
      clearTimeout(timer.current)
    }
  }, [])

  useEffect(() => {
    if (!disabled) {
      return
    }
    if (timer.current !== null) {
      clearTimeout(timer.current)
      timer.current = null
    }
    setHolding(false)
  }, [disabled])

  return (
    <span
      data-testid="esc-hold"
      className="relative inline-flex shrink-0"
      style={{ '--esc-hold-ms': `${ESC_HOLD_MS}ms` } as CSSProperties}
      onMouseDown={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        if (disabled || (event.pointerType === 'mouse' && event.button !== 0)) {
          return
        }
        やめる()
        fired.current = false
        元の焦点.current = document.activeElement
        setHolding(true)
        timer.current = setTimeout(() => {
          timer.current = null
          setHolding(false)
          if (止めてある.current) {
            return
          }
          fired.current = true
          tappedAt.current = -Infinity
          鳴らす()
          onFire()
        }, ESC_HOLD_MS)
      }}
      onPointerMove={(event) => {
        if (timer.current === null) {
          return
        }
        const 枠 = event.currentTarget.getBoundingClientRect()
        if (
          event.clientX < 枠.left ||
          event.clientX > 枠.right ||
          event.clientY < 枠.top ||
          event.clientY > 枠.bottom
        ) {
          やめる()
        }
      }}
      onPointerUp={離した}
      onPointerCancel={やめる}
      onPointerLeave={やめる}
      onContextMenu={(event) => event.preventDefault()}
    >
      <Button
        ref={ref}
        type="button"
        variant="ghost"
        size="sm"
        data-testid="esc-key"
        data-holding={holding ? 'true' : undefined}
        aria-label="中断"
        title={`${ESC_HOLD_MS / 1000}秒押し続けると、走っている作業を止めます。2回続けて押すと、巻き戻す発言を選べます`}
        disabled={disabled}
        onClick={(event) => {
          if (event.detail === 0) {
            onFire()
          }
        }}
        className="group/esc border-foreground/10 bg-input/30 text-muted-foreground hover:bg-input/50 hover:text-foreground relative h-9.5 touch-manipulation overflow-hidden rounded-xl px-3 text-xs select-none [-webkit-touch-callout:none]"
      >
        <span
          aria-hidden
          data-testid="esc-hold-fill"
          className="bg-foreground/20 pointer-events-none absolute inset-0 origin-left scale-x-0 transition-transform duration-150 ease-out group-data-[holding=true]/esc:scale-x-100 group-data-[holding=true]/esc:duration-(--esc-hold-ms) group-data-[holding=true]/esc:ease-linear"
        />
        <span className="relative">Esc</span>
      </Button>
      {touch && !disabled && !揺らせる && (
        <label
          aria-hidden
          data-testid="esc-hold-touch"
          className="absolute inset-0 cursor-pointer touch-manipulation select-none [-webkit-touch-callout:none]"
          onClick={(event) => {
            if (!fired.current) {
              event.preventDefault()
            }
            fired.current = false
          }}
        >
          <input
            type="checkbox"
            tabIndex={-1}
            className="sr-only"
            onFocus={(event) => {
              const 戻す = 元の焦点.current
              if (戻す instanceof HTMLElement && 戻す !== event.currentTarget) {
                戻す.focus({ preventScroll: true })
              } else {
                event.currentTarget.blur()
              }
            }}
            {...スイッチ}
          />
        </label>
      )}
    </span>
  )
}
