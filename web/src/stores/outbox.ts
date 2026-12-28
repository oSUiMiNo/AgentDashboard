import { useSyncExternalStore } from 'react'

import type { Attachment } from '@/lib/attachments'
import { markComposerBusy } from '@/lib/composerBusy'
import { requestReturn } from '@/lib/composerBridge'
import { putDraft, readDraft } from '@/lib/drafts'
import { appendQueuedToDraft } from '@/lib/escRestore'
import type { CardId, NodeId } from '@/lib/protocol'
import { newOpId } from '@/lib/rewind'
import { dropUnreadSend, holdPreviews, type UnreadSend } from '@/lib/unreadSends'
import { useAuthStore } from '@/stores/auth'
import { dropSentEcho, restartSentEchoClock } from '@/stores/sentEcho'

export interface Outgoing {
  readonly op: string
  readonly cardId: CardId
  /** 入力欄にあった文。戻すときはこちら */
  readonly draft: string
  /** PC へ渡した文 */
  readonly plain: string
  readonly attachments: readonly Attachment[]
  /** 出している控えの吹き出し */
  readonly echo: NodeId | null
  stage: 'uploading' | 'sent'
  unread: UnreadSend | null
  afterSent: (() => void) | null
  replyLost: boolean
}

export const SENT_LIMIT = 20
/** セッションの終わりの知らせと、送信の断りはどちらが先に届くか決まっていない */
export const ENDED_GRACE_MS = 10_000
const TOO_LATE_MS = 15_000

const items = new Map<string, Outgoing>()
const returned = new Set<(item: Outgoing) => void>()
const listeners = new Set<() => void>()
const tooLate = new Map<string, () => void>()
const waiting = new Map<CardId, readonly Attachment[]>()
const waitingOwners = new Map<CardId, object>()
const NONE: readonly Attachment[] = []
let busy: (() => void) | null = null

function emit() {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function startOutgoing(init: {
  op?: string
  cardId: CardId
  draft: string
  plain: string
  attachments: readonly Attachment[]
  echo: NodeId | null
}): Outgoing {
  const item: Outgoing = {
    ...init,
    op: init.op ?? newOpId(),
    stage: 'uploading',
    unread: null,
    afterSent: null,
    replyLost: false,
  }
  items.set(item.op, item)
  holdPreviews(item, item.attachments)
  emit()
  return item
}

export function outgoingOf(op: string): Outgoing | undefined {
  return items.get(op)
}

export function outgoingByEcho(echo: NodeId): Outgoing | undefined {
  for (const item of items.values()) if (item.echo === echo) return item
  return undefined
}

export function handedOver(op: string): void {
  const item = items.get(op)
  if (item === undefined) return
  item.stage = 'sent'
  if (item.echo !== null) restartSentEchoClock(item.echo)
  emit()
}

export function isSendFull(cardId: CardId): boolean {
  return [...items.values()].filter((one) => one.cardId === cardId && !one.replyLost).length >= SENT_LIMIT
}

export function loseReplies(): void {
  for (const item of items.values()) if (item.stage === 'sent') item.replyLost = true
}

export function whenSent(op: string, then: () => void): boolean {
  const item = items.get(op)
  if (item === undefined) return false
  item.afterSent = then
  return true
}

/** 取り消した1件が、先に端末へ届いていたら呼ぶ */
export function whenTooLate(op: string, then: () => void): void {
  tooLate.set(op, then)
  setTimeout(() => tooLate.delete(op), TOO_LATE_MS)
}

export function sentOutgoing(op: string): void {
  dropOutgoing(op)?.afterSent?.()
  const then = tooLate.get(op)
  tooLate.delete(op)
  then?.()
}

export function dropOutgoing(op: string): Outgoing | undefined {
  const item = items.get(op)
  if (item === undefined) return undefined
  items.delete(op)
  holdPreviews(item, [])
  emit()
  return item
}

/** 吹き出しが本物の行に替わった（返事をしない古い PC でも片付く）。運んでいる途中の1件は残す */
export function dropOutgoingByEcho(echo: NodeId): void {
  const item = outgoingByEcho(echo)
  if (item?.stage === 'sent') dropOutgoing(item.op)
}

export function endOutgoingOf(cardId: CardId): void {
  const sent = [...items.values()].filter((one) => one.cardId === cardId && one.stage === 'sent')
  if (sent.length === 0) return
  setTimeout(() => sent.forEach((one) => dropOutgoing(one.op)), ENDED_GRACE_MS)
}

export function forgetOutgoingOf(cardId: CardId): void {
  for (const item of [...items.values()]) if (item.cardId === cardId) dropOutgoing(item.op)
  keepWaiting(cardId, NONE)
}

/** 断りで戻した1件を知らせる（入力欄の `↑`・Esc の控えを捨てるため） */
export function onOutgoingReturned(listener: (item: Outgoing) => void): () => void {
  returned.add(listener)
  return () => returned.delete(listener)
}

export function refuseOutgoing(ops: readonly string[]): void {
  for (const op of ops) {
    const item = items.get(op)
    if (item === undefined) continue
    for (const listener of returned) listener(item)
    if (item.unread !== null) dropUnreadSend(item.unread)
    giveBack(item.cardId, item.draft, item.attachments)
    if (item.echo !== null) dropSentEcho(item.echo)
    dropOutgoing(op)
  }
}

/** 入力欄が画面に無ければ、文は下書きへ、画像は次に入力欄が出るまで持っておく */
export function giveBack(cardId: CardId, draft: string, attachments: readonly Attachment[]): void {
  if (requestReturn(cardId, draft, attachments)) return
  const account = useAuthStore.getState().auth.account
  putDraft(cardId, account, appendQueuedToDraft(readDraft(cardId, account), [draft].filter(Boolean)))
  if (attachments.length > 0) keepWaiting(cardId, [...waitingImagesOf(cardId), ...attachments])
}

function keepWaiting(cardId: CardId, images: readonly Attachment[]) {
  let owner = waitingOwners.get(cardId)
  if (owner === undefined) waitingOwners.set(cardId, (owner = {}))
  if (images.length > 0) waiting.set(cardId, images)
  else waiting.delete(cardId)
  holdPreviews(owner, images)
  // 画像は読み直すと消えるので、抱えている間はタブを自分で読み直させない
  if (waiting.size > 0) busy ??= markComposerBusy()
  else {
    busy?.()
    busy = null
  }
}

export function waitingImagesOf(cardId: CardId): readonly Attachment[] {
  return waiting.get(cardId) ?? NONE
}

export function settleWaitingImages(cardId: CardId, held: readonly Attachment[]): void {
  const now = waitingImagesOf(cardId)
  const rest = now.filter((one) => !held.includes(one))
  if (rest.length !== now.length) keepWaiting(cardId, rest)
}

export function isUploading(cardId: CardId): boolean {
  for (const item of items.values()) if (item.cardId === cardId && item.stage === 'uploading') return true
  return false
}

export function useUploading(cardId: CardId): boolean {
  return useSyncExternalStore(subscribe, () => isUploading(cardId))
}

export function resetOutbox(): void {
  tooLate.clear()
  for (const op of [...items.keys()]) dropOutgoing(op)
  for (const cardId of [...waiting.keys()]) keepWaiting(cardId, NONE)
}
