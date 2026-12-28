import { releasePreview, type Attachment } from '@/lib/attachments'
import { hasSentMarks } from '@/lib/inlineImages'
import type { CardId } from '@/lib/protocol'
import { sameSentText } from '@/lib/sentText'
import { watchUserMessage } from '@/stores/transcript'

export interface UnreadSend {
  readonly cardId: CardId
  readonly plain: string
  readonly text: string
  readonly attachments: readonly Attachment[]
}

interface Watched extends UnreadSend {
  stop: (() => void) | null
}

export const UNREAD_LIMIT = 20

const holds = new Map<object, readonly Attachment[]>()
const sends: Watched[] = []

export function holdPreviews(owner: object, attachments: readonly Attachment[]): void {
  const before = holds.get(owner) ?? []
  if (attachments.length === 0) holds.delete(owner)
  else holds.set(owner, attachments)
  const kept = new Set([...holds.values()].flat().map((one) => one.id))
  for (const one of before) {
    if (kept.has(one.id)) continue
    kept.add(one.id)
    releasePreview(one)
  }
}

function watchFirst(cardId: CardId, plain: string): void {
  const first = sends.find((one) => one.cardId === cardId && one.plain.trim() === plain.trim())
  if (first === undefined || first.stop !== null) return
  first.stop = watchUserMessage(cardId, first.plain, () => dropUnreadSend(first), first.attachments.length)
}

export function addUnreadSend(send: UnreadSend): UnreadSend {
  const added: Watched = { ...send, stop: null }
  sends.push(added)
  holdPreviews(added, added.attachments)
  watchFirst(added.cardId, added.plain)
  while (sends.length > UNREAD_LIMIT) dropUnreadSend(sends[0]!)
  return added
}

export function dropUnreadSend(send: UnreadSend): void {
  const at = sends.findIndex((one) => one === send)
  if (at < 0) return
  const [gone] = sends.splice(at, 1)
  gone!.stop?.()
  watchFirst(gone!.cardId, gone!.plain)
  holdPreviews(gone!, [])
}

export function dropUnreadSendsOf(cardId: CardId): void {
  for (const one of sends.filter((send) => send.cardId === cardId)) dropUnreadSend(one)
}

export function findUnreadSends(cardId: CardId, texts: readonly string[]): (UnreadSend | undefined)[] {
  const left = sends.filter((one) => one.cardId === cardId)
  const found: (UnreadSend | undefined)[] = texts.map(() => undefined)
  for (const marked of [true, false]) {
    for (let at = texts.length - 1; at >= 0; at -= 1) {
      if (found[at] !== undefined || hasSentMarks(texts[at]!) !== marked) continue
      const index = left.findLastIndex((one) => sameSentText(texts[at]!, one.plain, one.attachments.length))
      if (index >= 0) [found[at]] = left.splice(index, 1)
    }
  }
  return found
}

export function resetUnreadSends(): void {
  for (const one of sends.splice(0)) one.stop?.()
  holds.clear()
}
