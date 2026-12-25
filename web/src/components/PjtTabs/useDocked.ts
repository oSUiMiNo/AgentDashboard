import { useSyncExternalStore } from 'react'

import { PJT_TABS_DOCK_QUERY, usePjtTabs } from '@/stores/pjtTabs'

function subscribeDock(listener: () => void): () => void {
  const list = globalThis.matchMedia?.(PJT_TABS_DOCK_QUERY)
  list?.addEventListener?.('change', listener)
  return () => list?.removeEventListener?.('change', listener)
}

/** 列を並べて置ける窓の幅か。測れない環境では広いとみなす。 */
export function useDocked(): boolean {
  return useSyncExternalStore(
    subscribeDock,
    () => globalThis.matchMedia?.(PJT_TABS_DOCK_QUERY).matches ?? true,
    () => true,
  )
}

/** 列が左端で占めている幅（px）。 */
export function usePjtTabsInset(): number {
  const docked = useDocked()
  const inset = usePjtTabs((state) => (state.hidden ? 0 : state.width))
  return docked ? inset : 0
}
