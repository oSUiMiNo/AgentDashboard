/**
 * 画面の外にある箱へ `data-offscreen` を付ける（中の動きは `tile.css` が止める）。
 *
 * 見張りは全部の箱で1つ。`content-visibility` は、掴んで運ぶ時に絵が切れるので使わない。
 */

import { useEffect, type RefObject } from 'react'

let observer: IntersectionObserver | null = null

function shared(): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') return null
  observer ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const element = entry.target as HTMLElement
      if (entry.isIntersecting) delete element.dataset.offscreen
      else element.dataset.offscreen = 'true'
    }
  })
  return observer
}

export function useOffscreenMark(element: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const target = element.current
    const watcher = shared()
    if (target === null || watcher === null) return
    watcher.observe(target)
    return () => watcher.unobserve(target)
  }, [element])
}
