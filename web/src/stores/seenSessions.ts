/**
 * セッションをどこまで見たか（PJT タブの「新着」「エラー」の元。`DESIGN.md` §63）。
 *
 * **最後の活動の時刻では決めない。** 返事が終わって約60秒後の自動の知らせでも進むので、
 * 見終わったものがまた新着になる。見た印は中身（最後の返事の短いハッシュ・異常終了）で持つ。
 */

import { effectiveStatus, type CardId, type SessionMeta } from '@/lib/protocol'
import { hostOf } from '@/lib/reviveBudget'
import { accountKey, onAccountKnown } from '@/stores/browserAccount'
import { tabKey } from '@/stores/pjtTabs'
import { getSessions, hasSessionSnapshotArrived, subscribeSessionChanges } from '@/stores/sessions'

export const SEEN_SESSIONS_KEY = 'agentdashboard.seen-sessions'

/** 面がこれだけ映っていれば「画面に出ている」。横並びの端に少し覗いただけは数えない */
const SHOWN_RATIO = 0.25

interface Seen {
  reply?: string
  error?: true
}

type Marks = Record<string, Seen>

function readMarks(): Marks | null {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(accountKey(SEEN_SESSIONS_KEY)) ?? 'null')
    return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Marks) : null
  } catch {
    return null
  }
}

/** `null` は、このブラウザでまだ一度も控えていない */
let marks = readMarks()
/** 前の読み合わせに居たカード。`null` は一覧の写しをまだ読んでいない */
let known: Set<CardId> | null = null
/** 動いている・確認待ちのカードと、そうなった時点の見た印 */
const busy = new Map<CardId, string | undefined>()
const hashes = new Map<CardId, { message: string; hash: string }>()
const onScreen = new Map<CardId, number>()
const shownTabs = new Map<string, number>()
const listeners = new Set<() => void>()

/** 入力待ち（そのまま止まったものを含む）の時の、最後の返事の短いハッシュ（FNV-1a）。それ以外は `null` */
function replyMark(meta: SessionMeta): string | null {
  const message = meta.last_assistant_message
  // 入力待ちのまま止まったカードの返事も、読むまでは新着のまま
  const waiting =
    effectiveStatus(meta).kind === 'waiting_input' || meta.stopped_from?.kind === 'waiting_input'
  if (!message || !waiting) return null
  const held = hashes.get(meta.card_id)
  if (held?.message === message) return held.hash
  let value = 0x811c9dc5
  for (let at = 0; at < message.length; at += 1) {
    value = Math.imul(value ^ message.charCodeAt(at), 0x01000193)
  }
  const hash = `${message.length}.${(value >>> 0).toString(36)}`
  hashes.set(meta.card_id, { message, hash })
  return hash
}

function failed(meta: SessionMeta): boolean {
  return meta.status.kind === 'ended' && !meta.status.ok
}

/** まだ見ていない返事か異常終了があるか。 */
export function unseenOf(meta: SessionMeta): 'new' | 'error' | null {
  if (marks === null) return null
  if (failed(meta)) return marks[meta.card_id]?.error ? null : 'error'
  const reply = replyMark(meta)
  return reply !== null && marks[meta.card_id]?.reply !== reply ? 'new' : null
}

function pageShown(): boolean {
  return document.visibilityState !== 'hidden'
}

/** そのセッションの面が、いま利用者の目の前に在るか。 */
export function isSessionOnScreen(cardId: CardId): boolean {
  return onScreen.has(cardId) && pageShown()
}

/** 控えへ書く。**書く前に読み直す**（他の画面の分を消さない） */
function commit(changes: Map<string, Seen | null>): void {
  const next: Marks = { ...(readMarks() ?? marks) }
  for (const [cardId, seen] of changes) {
    if (seen === null) delete next[cardId]
    else next[cardId] = seen
  }
  marks = next
  try {
    localStorage.setItem(accountKey(SEEN_SESSIONS_KEY), JSON.stringify(next))
  } catch {
    // 覚えられなくても、この画面の印は動かす
  }
}

/** いまの一覧と、画面に出ているものを突き合わせて、見た印を進める */
function reconcile(): void {
  if (!hasSessionSnapshotArrived()) return
  const first = marks === null
  const changes = new Map<string, Seen | null>()
  const current = new Set<CardId>()
  for (const meta of getSessions()) {
    const id = meta.card_id
    current.add(id)
    const before = marks?.[id]
    const seen: Seen = { ...before }
    const kind = effectiveStatus(meta).kind
    const looking = isSessionOnScreen(id)

    // `starting` は数えない。起こし直しただけのカードが新着にならないように
    if (
      kind === 'working' ||
      kind === 'stalled' ||
      kind === 'waiting_subagents' ||
      kind === 'waiting_permission'
    ) {
      if (!busy.has(id)) busy.set(id, before?.reply)
    } else if (busy.has(id)) {
      // 同じ文の返事が続いても新着になるように。他の画面が見た後の印は消さない
      if (kind === 'waiting_input' && !looking && seen.reply === busy.get(id)) delete seen.reply
      busy.delete(id)
    }

    const reply = replyMark(meta)
    if (reply !== null && (first || looking)) seen.reply = reply

    if (!failed(meta)) {
      delete seen.error
    } else if (
      first ||
      looking ||
      (pageShown() && shownTabs.has(tabKey(hostOf(meta.agent_id), meta.project)))
    ) {
      seen.error = true
    }

    if (seen.reply !== before?.reply || seen.error !== before?.error) {
      changes.set(id, seen.reply === undefined && !seen.error ? null : seen)
    }
  }
  // 最初の写しでは控え全部を、以後はこの画面で消えたカードだけを片付ける
  // （他の画面が先に知ったカードの印を消さない）
  for (const id of known ?? Object.keys(marks ?? {})) {
    if (!current.has(id)) {
      changes.set(id, null)
      busy.delete(id)
      hashes.delete(id)
    }
  }
  known = current
  if (first || changes.size > 0) commit(changes)
}

function notify(): void {
  for (const listener of listeners) listener()
}

function refresh(): void {
  reconcile()
  notify()
}

/** 一覧・見た印・画面に出ているものの、どれが変わっても知らせる。 */
export function subscribeSeen(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function count<K>(map: Map<K, number>, key: K, step: 1 | -1): void {
  const next = (map.get(key) ?? 0) + step
  if (next > 0) map.set(key, next)
  else map.delete(key)
}

/** セッションの面が画面に出ているかを見張る。返るのは後片付け。 */
export function watchSessionOnScreen(cardId: CardId, element: Element): () => void {
  let shown = false
  const set = (next: boolean) => {
    if (next === shown) return
    shown = next
    count(onScreen, cardId, next ? 1 : -1)
    refresh()
  }
  const observer = new IntersectionObserver(
    (entries) => {
      const last = entries[entries.length - 1]
      set(last.isIntersecting && last.intersectionRatio >= SHOWN_RATIO)
    },
    { threshold: [0, SHOWN_RATIO] },
  )
  observer.observe(element)
  return () => {
    observer.disconnect()
    set(false)
  }
}

/** その PJT のタブを表に出している間を申告する。返るのは取り下げ。 */
export function showPjtTab(key: string): () => void {
  count(shownTabs, key, 1)
  refresh()
  return () => {
    count(shownTabs, key, -1)
    refresh()
  }
}

/** テストの後始末用。控えを読み直し、この画面の覚えを捨てる。 */
export function resetSeenSessions(): void {
  marks = readMarks()
  known = null
  busy.clear()
  hashes.clear()
  onScreen.clear()
  shownTabs.clear()
}

onAccountKnown(() => {
  marks = readMarks()
  known = null
  busy.clear()
  notify()
})
subscribeSessionChanges(refresh)
globalThis.document?.addEventListener('visibilitychange', refresh)
// ここでは印を進めない。2つの窓が食い違ったまま書き合うと止まらなくなる
globalThis.addEventListener?.('storage', (event: StorageEvent) => {
  if (event.key !== accountKey(SEEN_SESSIONS_KEY)) return
  marks = readMarks()
  notify()
})
