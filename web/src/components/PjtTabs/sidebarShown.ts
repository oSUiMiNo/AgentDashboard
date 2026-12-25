import { useEffect, useSyncExternalStore } from 'react'

let shown = 0
const listeners = new Set<() => void>()

function add(by: number) {
  shown += by
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** 裏の PJT タブは `<Activity>` が effect を畳むので、見えているサイドバーだけが数に入る。 */
export function useMarkSidebarShown(): void {
  useEffect(() => {
    add(1)
    return () => add(-1)
  }, [])
}

export function useSidebarShown(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => shown > 0,
    () => false,
  )
}
