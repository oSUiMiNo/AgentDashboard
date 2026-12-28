import { useSyncExternalStore } from 'react'
import type { CardId } from '@/lib/protocol'
import { requestQueueFill, type QueuedImages } from '@/lib/composerBridge'
import { appendQueuedToDraft } from '@/lib/escRestore'
import { dropUnreadSend, findUnreadSends } from '@/lib/unreadSends'
import { giveBack } from '@/stores/outbox'
import { sendTerminalKey } from '@/lib/terminalBridge'
import { pushCardNotice } from '@/stores/sessions'
import { onQueuedChange, queuedItems, takenQueuedIds, type QueuedEnd } from '@/stores/transcript'

export const QUEUE_CONFIRM_MS = 8000

export const NO_TERMINAL_MESSAGE =
  '端末につながっていないので、操作できません。ターミナルを開いて、もう一度押してください'
export const CANCEL_TIMEOUT_MESSAGE =
  '待ちがまだ残っています。端末が ↑ を受け取れていないかもしれません。もう一度押してください'
export const SEND_NOW_TIMEOUT_MESSAGE =
  'まだ送られていません。もう一度押してください'
export const ALREADY_READ_MESSAGE = 'もう読まれていたので、取り消せませんでした'

export type QueueOpKind = 'cancel' | 'send-now'

export interface QueueOpView {
  busy: QueueOpKind | null
  error: string | null
}

const IDLE: QueueOpView = { busy: null, error: null }

interface Running {
  timer: ReturnType<typeof setTimeout>
  stop: () => void
}

const running = new Map<CardId, Running>()
const views = new Map<CardId, QueueOpView>()
const listeners = new Map<CardId, Set<() => void>>()

function publish(cardId: CardId, view: QueueOpView): void {
  if (view === IDLE) {
    views.delete(cardId)
  } else {
    views.set(cardId, view)
  }
  for (const listener of listeners.get(cardId) ?? []) {
    listener()
  }
}

function settle(cardId: CardId, view: QueueOpView): void {
  const current = running.get(cardId)
  if (current) {
    clearTimeout(current.timer)
    current.stop()
    running.delete(cardId)
  }
  publish(cardId, view)
}

function begin(
  cardId: CardId,
  kind: QueueOpKind,
  press: () => boolean,
  timeoutMessage: string,
  onGone: (texts: readonly string[], images: QueuedImages, ends: readonly QueuedEnd[]) => void,
): void {
  if (running.has(cardId)) {
    return
  }
  const items = queuedItems(cardId)
  if (items.length === 0) {
    return
  }
  const ids = items.map((item) => item.id)
  const texts = items.map((item) => item.text)
  const images = items.map((item) => item.images)
  if (!press()) {
    publish(cardId, { busy: null, error: NO_TERMINAL_MESSAGE })
    return
  }
  const stop = onQueuedChange(cardId, () => {
    if (!running.has(cardId)) {
      return
    }
    const taken = takenQueuedIds(cardId)
    if (!ids.every((id) => taken.has(id))) {
      return
    }
    settle(cardId, IDLE)
    onGone(texts, images, ids.map((id) => taken.get(id)))
  })
  const timer = setTimeout(() => {
    settle(cardId, { busy: null, error: timeoutMessage })
  }, QUEUE_CONFIRM_MS)
  running.set(cardId, { timer, stop })
  publish(cardId, { busy: kind, error: null })
}

export function cancelQueuedToComposer(cardId: CardId): void {
  begin(
    cardId,
    'cancel',
    () => sendTerminalKey(cardId, 'up') !== false,
    CANCEL_TIMEOUT_MESSAGE,
    (allTexts, allImages, ends) => {
      const texts = allTexts.filter((_, at) => ends[at] !== 'read')
      const images = allImages.filter((_, at) => ends[at] !== 'read')
      if (texts.length === 0) {
        pushCardNotice(cardId, ALREADY_READ_MESSAGE, 'send_input')
        return
      }
      const filled = images.some((one) => one && one.length > 0)
        ? requestQueueFill(cardId, texts, images)
        : requestQueueFill(cardId, texts)
      if (filled) return
      const found = findUnreadSends(cardId, texts)
      giveBack(
        cardId,
        appendQueuedToDraft('', texts.map((one, at) => found[at]?.text ?? one).filter(Boolean)),
        found.flatMap((one) => one?.attachments ?? []),
      )
      for (const one of found) if (one) dropUnreadSend(one)
    },
  )
}

export function sendQueuedNow(cardId: CardId): void {
  begin(
    cardId,
    'send-now',
    () => {
      if (sendTerminalKey(cardId, 'ctrl-x') === false) {
        return false
      }
      sendTerminalKey(cardId, 'ctrl-s')
      return true
    },
    SEND_NOW_TIMEOUT_MESSAGE,
    () => {},
  )
}

export function resetQueueOps(): void {
  for (const cardId of [...running.keys()]) {
    settle(cardId, IDLE)
  }
  views.clear()
}

export function useQueueOp(cardId: CardId): QueueOpView {
  return useSyncExternalStore(
    (listener) => {
      let set = listeners.get(cardId)
      if (!set) {
        set = new Set()
        listeners.set(cardId, set)
      }
      set.add(listener)
      return () => {
        set.delete(listener)
        if (set.size === 0) {
          listeners.delete(cardId)
        }
      }
    },
    () => views.get(cardId) ?? IDLE,
    () => IDLE,
  )
}
