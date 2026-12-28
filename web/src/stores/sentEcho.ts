import { useSyncExternalStore } from 'react'

import type { Attachment } from '@/lib/attachments'
import { isMachine } from '@/lib/messageOrigin'
import type { CardId, NodeId, QueuedImage, TreeNode } from '@/lib/protocol'
import { sameSentText } from '@/lib/sentText'

export const SENT_ECHO_PREFIX = '#sent-echo:'
/** 起動を待って送る上限（サーバーの `input_box_wait_ms`。既定90秒）より後にする */
export const SENT_ECHO_STALE_MS = 100_000

export interface SentEchoInit {
  cardId: CardId
  /** PC へ渡した文。届いた記録と突き合わせる */
  plain: string
  /** 入力欄にあった文。「入力欄へ戻す」で戻す */
  draft: string
  /** 吹き出しに出す文 */
  text: string
  images: readonly QueuedImage[]
  attachments: readonly Attachment[]
  /** 送った時点で届いていた記録の最大の `ts`（サーバー側の時計） */
  after: number
  known: ReadonlySet<NodeId>
  /** 本物の行が別の置き場所の絵を持ってきたとき、手元の写しで引けるようにする */
  adopt?: (paths: readonly (string | null)[]) => void
  onGone?: () => void
}

export interface SentEcho extends SentEchoInit {
  readonly id: NodeId
  readonly at: number
}

interface Held extends SentEcho {
  /** 先に送った同じ文が読まれて届く発言の数。この控えには当てない */
  skip: number
  stale: boolean
  timer: ReturnType<typeof setTimeout>
}

const echoes = new Map<CardId, Held[]>()
const listeners = new Set<(cardId: CardId) => void>()
const NONE: readonly SentEcho[] = []
let count = 0

function emit(cardId: CardId) {
  for (const listener of listeners) listener(cardId)
}

export function onSentEchoChange(listener: (cardId: CardId) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function sentEchoesOf(cardId: CardId): readonly SentEcho[] {
  return echoes.get(cardId) ?? NONE
}

function staleAfter(held: () => Held) {
  return setTimeout(() => {
    held().stale = true
    emit(held().cardId)
  }, SENT_ECHO_STALE_MS)
}

export function putSentEcho(init: SentEchoInit): SentEcho {
  count += 1
  const held: Held = {
    ...init,
    id: `${SENT_ECHO_PREFIX}${count}`,
    at: Date.now(),
    skip: 0,
    stale: false,
    timer: staleAfter(() => held),
  }
  echoes.set(init.cardId, [...(echoes.get(init.cardId) ?? []), held])
  emit(init.cardId)
  return held
}

/** 100秒の時計を、サーバーへ渡した今から数え直す */
export function restartSentEchoClock(id: NodeId): void {
  for (const list of echoes.values()) {
    const held = list.find((one) => one.id === id)
    if (held === undefined) continue
    clearTimeout(held.timer)
    held.timer = staleAfter(() => held)
    if (held.stale) {
      held.stale = false
      emit(held.cardId)
    }
    return
  }
}

function remove(held: Held) {
  clearTimeout(held.timer)
  const rest = (echoes.get(held.cardId) ?? []).filter((one) => one !== held)
  if (rest.length > 0) echoes.set(held.cardId, rest)
  else echoes.delete(held.cardId)
}

export function dropSentEcho(id: NodeId): void {
  for (const list of echoes.values()) {
    const held = list.find((one) => one.id === id)
    if (held === undefined) continue
    remove(held)
    held.onGone?.()
    emit(held.cardId)
    return
  }
}

export function dropSentEchoesOf(cardId: CardId): void {
  for (const one of sentEchoesOf(cardId)) dropSentEcho(one.id)
}

export function resetSentEchoes(): void {
  for (const cardId of [...echoes.keys()]) dropSentEchoesOf(cardId)
}

/**
 * 届いた記録1件に当たる控えを、いちばん古いものから1件外して返す。
 *
 * 知らせは出さない（呼ぶ側が、本物の行を出すのと同じ反映で描き直す）。絵の手放しは
 * [`settleSentEcho`] で、本物の行の絵を引けるようにしてから行う。
 */
export function claimSentEcho(cardId: CardId, item: TreeNode, old: TreeNode | undefined): SentEcho | undefined {
  const list = echoes.get(cardId)
  if (list === undefined) return undefined
  const node = item.node
  const same = (text: string) => (one: Held) => sameSentText(text.trim(), one.plain.trim(), one.images.length)
  const fresh = (text: string) => (one: Held) =>
    item.ts >= one.after && !one.known.has(item.id) && same(text)(one)
  let held: Held | undefined
  if (node.kind === 'queued_message') {
    if (old === undefined) {
      if (!node.taken) held = list.find(fresh(node.text))
    } else if (old.node.kind === 'queued_message' && !old.node.taken && node.taken && node.ended !== 'withdrawn') {
      const waiting = list.find(same(node.text))
      if (waiting !== undefined) waiting.skip += 1
    }
  } else if (node.kind === 'user_message' && old === undefined && (node.command || !isMachine(node))) {
    held = list.find(fresh(node.command?.typed ?? node.text))
    if (held !== undefined && held.skip > 0) {
      held.skip -= 1
      return undefined
    }
  }
  if (held !== undefined) remove(held)
  return held
}

export function settleSentEcho(echo: SentEcho, paths: readonly (string | null)[]): void {
  echo.adopt?.(paths)
  echo.onGone?.()
}

export function useSentEchoStale(cardId: CardId, id: NodeId): SentEcho | null {
  return useSyncExternalStore(
    (listener) => onSentEchoChange(listener),
    () => echoes.get(cardId)?.find((one) => one.id === id && one.stale) ?? null,
    () => null,
  )
}
