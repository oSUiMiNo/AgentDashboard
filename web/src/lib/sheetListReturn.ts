import { useLayoutEffect, useRef, type RefObject } from 'react'

export const SHEET_KEY_ATTR = 'data-sheet-key'

export function findSheetEntry(list: HTMLElement, key: string): HTMLElement | null {
  for (const element of list.querySelectorAll<HTMLElement>(`[${SHEET_KEY_ATTR}]`)) {
    if (element.getAttribute(SHEET_KEY_ATTR) === key) {
      return element
    }
  }
  return null
}

export function useSheetListReturn(
  selected: string | null,
  rootRef: RefObject<HTMLElement | null>,
): { listRef: RefObject<HTMLDivElement | null>; remember: (key: string) => void } {
  const listRef = useRef<HTMLDivElement | null>(null)
  const memo = useRef<{ top: number; key: string } | null>(null)

  useLayoutEffect(() => {
    const remembered = selected === null ? memo.current : null
    if (selected === null) {
      memo.current = null
    }
    const list = listRef.current
    if (remembered !== null && list !== null) {
      list.scrollTop = remembered.top
      const entry = findSheetEntry(list, remembered.key)
      if (entry !== null) {
        entry.focus({ preventScroll: true })
        return
      }
    }
    rootRef.current?.focus()
  }, [selected, rootRef])

  return {
    listRef,
    remember: (key) => {
      memo.current = { top: listRef.current?.scrollTop ?? 0, key }
    },
  }
}
