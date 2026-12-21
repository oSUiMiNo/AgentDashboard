import { useLayoutEffect, useState, type RefObject } from 'react'

export const SHEET_BESIDE_MIN_PX = 672

export function useContainerBelow(ref: RefObject<HTMLElement | null>, limit: number): boolean {
  const [below, setBelow] = useState(false)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) {
      return
    }
    const measure = () => {
      const width = element.getBoundingClientRect().width
      setBelow(width > 0 && width < limit)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref, limit])
  return below
}
