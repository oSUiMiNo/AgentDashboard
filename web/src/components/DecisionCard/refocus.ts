import type { MouseEvent } from 'react'

export function refocusCard(event: MouseEvent<HTMLElement>, vanishes = false): void {
  if (event.detail === 0 && !vanishes) return
  event.currentTarget.closest<HTMLElement>('.decision-card')?.focus({ preventScroll: true })
}
