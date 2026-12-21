import { useLayoutEffect, useState, type RefObject } from 'react'

const MARGIN_PX = 4

function clippers(anchor: HTMLElement): HTMLElement[] {
  const found: HTMLElement[] = []
  for (let node = anchor.parentElement; node !== null; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node)
    if (overflowY !== 'visible') {
      found.push(node)
    }
  }
  return found
}

export function roomAbove(menu: HTMLElement): number | null {
  const anchor = menu.offsetParent
  if (!(anchor instanceof HTMLElement)) {
    return null
  }
  let top = 0
  for (const node of clippers(anchor)) {
    top = Math.max(top, node.getBoundingClientRect().top)
  }
  const viewportTop = window.visualViewport?.offsetTop ?? 0
  top = Math.max(top, viewportTop)
  const left = anchor.getBoundingClientRect().top - top - MARGIN_PX
  return Math.max(0, left)
}

export function useMenuRoom(menuRef: RefObject<HTMLElement | null>): number | null {
  const [room, setRoom] = useState<number | null>(null)
  useLayoutEffect(() => {
    const menu = menuRef.current
    if (!menu) {
      return
    }
    const measure = () => {
      setRoom((before) => {
        const next = roomAbove(menu)
        return before === next ? before : next
      })
    }
    measure()
    window.addEventListener('resize', measure)
    window.visualViewport?.addEventListener('resize', measure)
    const watched: HTMLElement[] = []
    const anchor = menu.offsetParent
    if (anchor instanceof HTMLElement) {
      watched.push(anchor, ...clippers(anchor))
    }
    const observer = new ResizeObserver(measure)
    for (const node of watched) {
      observer.observe(node)
    }
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
      window.visualViewport?.removeEventListener('resize', measure)
    }
  }, [menuRef])
  return room
}

export function keepSelectedInView(list: HTMLElement | null, index: number | null): void {
  if (list === null || index === null) {
    return
  }
  list.children[index]?.scrollIntoView?.({ block: 'nearest' })
}
