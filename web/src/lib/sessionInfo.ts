import { formatTokens } from '@/lib/contextUsage'
import type { CardId } from '@/lib/protocol'

export type Compactions = { auto: number; manual: number; other: number }

export function tokenText(n: number): string {
  return formatTokens(n).replace(/m$/, 'M')
}

function 数か(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export async function fetchCompactions(cardId: CardId): Promise<Compactions | null> {
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(cardId)}/compactions`)
    if (!res.ok) {
      return null
    }
    const body: unknown = await res.json()
    if (typeof body !== 'object' || body === null) {
      return null
    }
    const { auto, manual, other } = body as Record<string, unknown>
    if (!数か(auto) || !数か(manual) || !数か(other)) {
      return null
    }
    return { auto, manual, other }
  } catch {
    return null
  }
}
