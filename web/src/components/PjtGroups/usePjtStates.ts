/** 状態で変わる所だけを描き直すための購読。**結果が変わった時だけ**知らせる。 */

import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'

import type { PjtTabState } from '@/components/PjtTabs/tabState'
import { pickShown, sessionStateOf, strongestOf } from '@/lib/pjtState'
import type { CardId } from '@/lib/protocol'
import { hostOf } from '@/lib/reviveBudget'
import { tabKey } from '@/stores/pjtTabs'
import { subscribeSeen } from '@/stores/seenSessions'
import { getSession, getSessions } from '@/stores/sessions'

const cardState = (cardId: CardId) => {
  const meta = getSession(cardId)
  return meta === undefined ? null : sessionStateOf(meta)
}

/** 焦点を持つカードと、出している並びの中の位置。 */
export interface FocusedCard {
  card: CardId
  at: number
  element: Element
}

/**
 * 箱に出すカード。`limit` 枚以下なら購読しても何も変わらない。
 * 焦点を持つカードと `kept`（選んでいるカード）は、状態が変わっても出したままにする。
 */
export function useShownCards(
  cards: readonly CardId[],
  limit: number,
  focused: FocusedCard | null = null,
  kept: readonly CardId[] = [],
): readonly CardId[] {
  /* 直前に出していた並び。残すカードを同じ位置に置く */
  const before = useRef<readonly CardId[]>([])
  const read = () => {
    if (cards.length <= limit) return ''
    // 焦点を持つ要素が消えると外れた知らせが来ないので、いまも持っているかを見る
    const keep = focused !== null && focused.element === document.activeElement ? focused : undefined
    return pickHolding(cards, limit, keep, kept, before.current).join('\u0000')
  }
  const picked = useSyncExternalStore(subscribeSeen, read, read)
  const shown = useMemo(
    () => (picked === '' ? cards : (picked.split('\u0000') as CardId[])),
    [cards, picked],
  )
  useEffect(() => {
    before.current = shown
  }, [shown])
  return shown
}

/** `pickShown` の、残すカードを何枚でも持てる形。 */
function pickHolding(
  cards: readonly CardId[],
  limit: number,
  focused: FocusedCard | undefined,
  kept: readonly CardId[],
  before: readonly CardId[],
): readonly CardId[] {
  const first = focused !== undefined && cards.includes(focused.card) ? [focused] : []
  // 枠より多く残したい時は、いま出ている方を先にする
  const rest = kept
    .filter((card) => card !== focused?.card && cards.includes(card))
    .map((card) => {
      const at = before.indexOf(card)
      return { card, at: at < 0 ? limit : at }
    })
    .sort((a, b) => a.at - b.at)
  const held = [...first, ...rest].slice(0, limit)
  const others = cards.filter((card) => !held.some((one) => one.card === card))
  const picked = pickShown(others, cardState, limit - held.length).slice()
  for (const one of held.sort((a, b) => a.at - b.at)) picked.splice(one.at, 0, one.card)
  return picked
}

/** 見出し1つぶんの、いちばん強い状態。数えるのは渡したカードだけ。`null` なら数えない。 */
export function useCardsState(cards: readonly CardId[] | null): PjtTabState | null {
  const read = () => (cards === null ? null : strongestOf(cards.map(cardState)))
  return useSyncExternalStore(subscribeSeen, read, read)
}

/** 見出し1つぶんの、いちばん強い状態。`pjts` は `tabKey(host, project)`。`null` なら数えない。 */
export function useSectionState(pjts: readonly string[] | null): PjtTabState | null {
  const keys = useMemo(() => (pjts === null ? null : new Set(pjts)), [pjts])
  const read = () => {
    if (keys === null || keys.size === 0) return null
    return strongestOf(
      (function* () {
        for (const meta of getSessions()) {
          if (keys.has(tabKey(hostOf(meta.agent_id), meta.project))) yield sessionStateOf(meta)
        }
      })(),
    )
  }
  return useSyncExternalStore(subscribeSeen, read, read)
}
