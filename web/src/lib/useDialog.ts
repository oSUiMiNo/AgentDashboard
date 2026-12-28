import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'

const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])'
const INNER_MENU = '[data-radix-popper-content-wrapper] [role="menu"], [data-radix-popper-content-wrapper] [role="listbox"]'

export function isImeKey(event: { isComposing: boolean; keyCode: number }): boolean {
  return event.isComposing || event.keyCode === 229
}

export function useDialog(ref: RefObject<HTMLElement | null>, onClose: () => void, first?: string) {
  const close = useRef(onClose)
  useLayoutEffect(() => {
    close.current = onClose
  })
  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    const opener = document.activeElement
    if (!dialog.contains(opener)) {
      const coarse = window.matchMedia?.('(pointer: coarse)').matches === true
      const target = first && !coarse ? dialog.querySelector<HTMLElement>(first) : null
      ;(target ?? dialog).focus({ preventScroll: true })
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeKey(event) || document.querySelector(INNER_MENU)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        close.current()
        return
      }
      if (event.key !== 'Tab') return
      const stops = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => element.getClientRects().length > 0)
      const active = document.activeElement
      const inside = active !== dialog && dialog.contains(active)
      const edge = event.shiftKey ? stops[0] : stops.at(-1)
      if (stops.length === 0 || (inside && active !== edge) || (active === dialog && !event.shiftKey)) return
      event.preventDefault()
      ;(event.shiftKey ? stops.at(-1) : stops[0])?.focus()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      const active = document.activeElement
      const lost = active === null || active === document.body || dialog.contains(active)
      if (lost && opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    }
  }, [ref, first])
}
