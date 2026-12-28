import type { DockKey } from '@/lib/dockKeys'

export type PairChoice = { side: 'yes' | 'no'; sub: number }

type SubCounts = { yes: number; no: number }

export function subsBelow(card: HTMLElement | null): boolean {
  const pair = card?.querySelector('.decision-pair')
  return !!pair && getComputedStyle(pair).getPropertyValue('--subs-below').trim() === '1'
}

function walkStacked(choice: PairChoice, step: -1 | 1, subs: SubCounts): PairChoice {
  const side = subs.yes > 0 ? 'yes' : 'no'
  if (choice.sub < 0) return step > 0 && subs[side] > 0 ? { side, sub: 0 } : choice
  return { side, sub: Math.min(subs[side] - 1, choice.sub + step) }
}

export function walkPair(
  choice: PairChoice | null,
  key: DockKey,
  subs: SubCounts,
  below: () => boolean = () => false,
): PairChoice | null {
  if (key !== 'up' && key !== 'down' && key !== 'left' && key !== 'right') return null
  if (key === 'right') return { side: 'no', sub: -1 }
  if (key === 'left' || choice === null) return { side: 'yes', sub: -1 }
  const step = key === 'up' ? -1 : 1
  if ((subs.yes === 0 || subs.no === 0) && below()) return walkStacked(choice, step, subs)
  const order: PairChoice[] = (['yes', 'no'] as const).flatMap((side) =>
    Array.from({ length: subs[side] + 1 }, (_, at) => ({ side, sub: at - 1 })),
  )
  const from = order.findIndex((one) => one.side === choice.side && one.sub === choice.sub)
  return order[Math.min(order.length - 1, Math.max(0, from + step))]
}
