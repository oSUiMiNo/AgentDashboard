import type { DockKey } from '@/lib/dockKeys'

export type PairChoice = { side: 'yes' | 'no'; sub: number }

export function walkPair(choice: PairChoice | null, key: DockKey, subs: { yes: number; no: number }): PairChoice | null {
  if (key !== 'up' && key !== 'down' && key !== 'left' && key !== 'right') return null
  if (key === 'right') return { side: 'no', sub: -1 }
  if (key === 'left' || choice === null) return { side: 'yes', sub: -1 }
  const order: PairChoice[] = (['yes', 'no'] as const).flatMap((side) =>
    Array.from({ length: subs[side] + 1 }, (_, at) => ({ side, sub: at - 1 })),
  )
  const from = order.findIndex((one) => one.side === choice.side && one.sub === choice.sub)
  return order[Math.min(order.length - 1, Math.max(0, from + (key === 'up' ? -1 : 1)))]
}
