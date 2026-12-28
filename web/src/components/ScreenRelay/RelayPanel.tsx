import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { DecisionCard } from '@/components/DecisionCard/DecisionCard'
import { DecisionPair, type DecisionCursor, type SubAction } from '@/components/DecisionCard/DecisionPair'
import { subsBelow, walkPair, type PairChoice } from '@/components/DecisionCard/pairWalk'
import { Glyph, Spinner } from '@/components/DecisionCard/icons'
import { CloseGlyph } from '@/components/ui/glyphs'
import {
  DOCK_GUARD_MS,
  HELD_NOTICE_MS,
  useBornAt,
  useDecisionGate,
  useDockKeys,
  useKeyboardInUse,
  type DockKey,
} from '@/lib/dockKeys'
import { useKeptLayoutEffect } from '@/lib/pjtTabScope'
import { useCoarsePointer } from '@/lib/pointer'
import {
  SCREEN_RELAY_STATUS_LABEL,
  type CardId,
  type RelayKeyName,
  type RelaySpan,
  type ScreenRelay,
} from '@/lib/protocol'
import { ASK_BY_KEY_MS, askedHere, noteAsk } from '@/lib/relayAsk'
import { arrowsBetween, supportedByOldHost } from '@/lib/relayKeys'
import { readPermissionDialog, subChoiceOf } from '@/lib/relayPermission'
import { closesWindow, parseRelayScreen, pickOf, spansOfLine, type ParsedRelay } from '@/lib/relayScreen'
import { noteRelayRewind, relayRewindAction } from '@/stores/rewind'
import { getCardNotices, useCardNotices } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'
import { RelayAmend } from './RelayAmend'
import { RelayAsideBody } from './RelayAsideBody'
import { RelayChoices, RelayLevels } from './RelayChoices'
import { RelayAdjust, RelayControls } from './RelayControls'
import { followed, shownIndex, stepFrom, type LocalMark, type MarkItem } from './relayMark'
import { RelayPermissionBody } from './RelayPermissionBody'
import { RelayRewindBody, RelayRewindWarning } from './RelayRewindBody'
import { RelayBlocks, type LineRows } from './RelayRows'
import { RelayScreenText, RelayTaskDetail } from './RelayScreenText'
import { movementWordsOf, optionWordsOf, permissionHead, RELAY_TITLE, tabNameOf, windowHead } from './relayWords'
import { readRewindConfirm } from './rewindConfirm'
import { useAmend } from './useAmend'
import { useClosingHold } from './useClosingHold'
import { useRelayKeyboard } from './useRelayKeyboard'

export { RELAY_TITLE }
export const STOPPED_TITLE = '巻き戻しを、途中で止めました'
export const STOPPED_RECORD_LABEL = '止めた時点の画面'
export const STOPPED_RECORD_NOTE =
  '止めた時点の記録です。ここからは操作できません。いまの状態はターミナルで見てください'
export const RELAY_PICK_UNCONFIRMED = '動かせたか確かめられませんでした'
export const RELAY_SENT = '選んだ内容を送っています'
export const RELAY_SENT_SILENT = '端末の返事がまだありません'
export const RELAY_CLOSING = '閉じています'
export const AIM_UNANSWERED = '端末の返事が無かったので、まだ決めていません。もう一度押してください'
export const PICK_WAIT_MS = 6_000
export const SYNC_IDLE_MS = 150
export const SENT_SETTLE_MS = 600
export const FADING_NOTE_DELAY_MS = 500
export const DOUBLE_ENTER_MS = 300
export const FRESH_MS = DOCK_GUARD_MS
export const OWN_CHANGE_MS = 1_000
export const SENDING_WAIT = '送っています。返事を待っています'

const EDGE_FADE = 20
const SCROLL_LINE = 40
const SIDEWAYS = /[←→]\s+(?:to|for)\s|\barrow keys\b/iu
export const TAB_SWITCH = 'タブを切り替え'

const STEERS = new Set<RelayKeyName>([
  'up',
  'down',
  'left',
  'right',
  'tab',
  'shift+tab',
  'esc',
  'home',
  'end',
  'pageup',
  'pagedown',
  'backspace',
  'delete',
])

const JUMPS = new Set<RelayKeyName>(['tab', 'shift+tab', 'home', 'end', 'pageup', 'pagedown'])
const SHIFT_TAB = /\(shift\+tab\)/iu
const ON_ROW: Partial<Record<RelayKeyName, 'stop' | 'session' | 'toggle' | null>> = {
  'text:x': 'stop',
  'text:s': 'session',
  space: 'toggle',
  delete: null,
  backspace: null,
  'ctrl+r': null,
  'ctrl+e': null,
}

const OFFLINE_NOTICE = 'サーバへ繋がっていないので、送れませんでした'

function bringIntoView(container: HTMLElement, row: HTMLElement) {
  const box = container.getBoundingClientRect()
  const line = row.getBoundingClientRect()
  const margin = Math.max(0, Math.min(EDGE_FADE, (box.height - line.height) / 2))
  if (container.scrollTop > 0 && line.bottom - box.top + container.scrollTop <= box.height - margin) {
    container.scrollTop = 0
    return
  }
  const now = container.scrollTop
  const least = now + line.bottom - (box.bottom - margin)
  const most = now + line.top - (box.top + margin)
  const wanted = line.top < box.top + margin ? most : line.bottom > box.bottom - margin ? least : now
  const next = wanted > 0 ? (halfRowAbove(container, row, wanted, least, most) ?? wanted) : wanted
  if (next !== now) container.scrollTop = next
}

function halfRowAbove(container: HTMLElement, row: HTMLElement, wanted: number, least: number, most: number) {
  const top = container.getBoundingClientRect().top - container.scrollTop
  const middles = [...container.querySelectorAll<HTMLElement>('.decision-opt, .relay-line')]
    .filter((other) => other.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING)
    .map((other) => {
      const box = other.getBoundingClientRect()
      return box.top - top + box.height / 2
    })
    .filter((middle) => middle >= least && middle <= most)
  return middles.sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted))[0]
}

function scrollerOf(content: HTMLElement | null): HTMLElement | null {
  return content?.parentElement ?? null
}

function useFollowCursor(content: React.RefObject<HTMLDivElement | null>, key: string, toEnd: boolean) {
  useEffect(() => {
    const container = scrollerOf(content.current)
    if (!container) return
    const follow = () => {
      const row = container.querySelector<HTMLElement>('[data-scroll-target]')
      if (row) {
        bringIntoView(container, row)
      } else if (toEnd) {
        container.scrollTop = container.scrollHeight
      }
    }
    follow()
    if (typeof ResizeObserver === 'undefined') return
    const size = () => `${container.clientWidth}x${container.clientHeight}/${container.scrollHeight}`
    let seen = size()
    const observer = new ResizeObserver(() => {
      if (seen === size()) return
      seen = size()
      follow()
    })
    observer.observe(container)
    for (const child of container.children) observer.observe(child)
    return () => observer.disconnect()
  }, [content, key, toEnd])
}

function CloseButton({ onClose }: { onClose: () => void }) {
  return (
    <button type="button" data-testid="relay-close" aria-label="閉じる" onClick={onClose} className="relay-close">
      <CloseGlyph className="size-3.5" />
    </button>
  )
}

function Note({ note }: { note?: string }) {
  return note ? (
    <p data-testid="relay-note" className="relay-warning">
      {note}
    </p>
  ) : null
}

function FadingNote() {
  const [late, setLate] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), FADING_NOTE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [])
  return late ? (
    <p data-testid="relay-fading-note" className="decision-note">
      ターミナルの選択が消えたようです。画面が変わるまで、キーは押せません
    </p>
  ) : null
}

function activeTab(screen: ParsedRelay, styled: RelaySpan[][] | null | undefined): number {
  if (screen.tabs === null || screen.titleLine === null) return -1
  const line = screen.lines[screen.titleLine]
  const spans = spansOfLine(screen, styled, screen.titleLine)
  if (!spans) return -1
  let from = line.indexOf(screen.title ?? '') + (screen.title?.length ?? 0)
  const covering = screen.tabs.map((tab) => {
    const at = line.indexOf(tab, from)
    from = at + tab.length
    let column = 0
    return spans.find((span) => {
      const covers = at >= column && at < column + span.t.length
      column += span.t.length
      return covers
    })
  })
  const painted = covering.findIndex((span) => span?.v === true || span?.bg !== undefined)
  if (painted >= 0) return painted
  const bold = covering.filter((span) => span?.b === true)
  return bold.length === 1 ? covering.indexOf(bold[0]) : -1
}

function Tabs({
  screen,
  target,
  moving,
  disabled,
  onPick,
}: {
  screen: ParsedRelay
  target: number
  moving: boolean
  disabled: boolean
  onPick?: (index: number, clicks: number) => void
}) {
  if (screen.tabs === null) return null
  return (
    <ul data-testid="relay-tabs" className="relay-tabs">
      {screen.tabs.map((tab, index) => (
        <li key={tab} aria-current={index === target && target >= 0 ? 'page' : undefined}>
          {onPick ? (
            <button
              type="button"
              tabIndex={-1}
              data-testid="relay-tab"
              data-pending={moving && index === target}
              disabled={disabled}
              onClick={(event) => onPick(index, event.detail)}
              className="relay-tab"
            >
              {tabNameOf(tab)}
            </button>
          ) : (
            <span className="relay-tab">{tabNameOf(tab)}</span>
          )}
        </li>
      ))}
    </ul>
  )
}

function QuestionSteps({ screen }: { screen: ParsedRelay }) {
  const strip = screen.lines.find((line) => /^\s*←.*→\s*$/u.test(line))
  if (!strip) return null
  const steps = strip
    .trim()
    .slice(1, -1)
    .split(/\s{2,}/u)
    .map((step) => step.trim())
    .filter((step) => step !== '')
  return (
    <ul data-testid="relay-steps" className="relay-tabs">
      {steps.map((step) => {
        const done = step.startsWith('\u2612')
        const word = step.replace(/^[\u2610\u2612\u2714]\s*/u, '')
        return (
          <li key={step}>
            <span className="relay-tab" data-done={done}>
              {word === 'Submit' ? '送る' : word}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

interface Asked {
  kind: 'row' | 'level' | 'tab' | 'toggle'
  index: number
  pick: string
  seq: number
  requestedAt: number
}

interface Sending {
  stamp: string
  index: number
  seq: number
  aim?: true
}

interface Aimed {
  pick: string
  index: number
  timer: ReturnType<typeof setTimeout>
}

interface Decided {
  seq: number
  shape: string
  stamp: string
  key: RelayKeyName
}

export function LivePanel({
  cardId,
  relay,
  note,
  onClose,
}: {
  cardId: CardId
  relay: ScreenRelay
  note?: string
  onClose?: () => void
}) {
  const styled = relay.styled
  const screen = parseRelayScreen(relay.text, styled)
  const permission = readPermissionDialog(screen)
  const extended = relay.rev !== undefined && relay.rev !== null
  const atomic = relay.decides === true
  const fading = relay.fading === true
  const coarse = useCoarsePointer()
  const keyboard = useKeyboardInUse()
  const panel = useRef<HTMLElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const entered = useRef(-Infinity)
  const [invited] = useState(() => askedHere(cardId))
  const fresh = useRef(invited ? -Infinity : performance.now())
  const acted = useRef(-Infinity)
  const bornAt = useBornAt(panel)
  const [firstBorn] = useState(bornAt)
  const [armed, setArmed] = useState<string | null>(null)
  const [mark, setMark] = useState<LocalMark | null>(null)
  const [asked, setAsked] = useState<Asked | null>(null)
  const [wanted, setWanted] = useState<Record<string, boolean>>({})
  const [refused, setRefused] = useState<string | null>(null)
  const [decided, setDecided] = useState<Decided | null>(null)
  const [settled, setSettled] = useState(false)
  const [silent, setSilent] = useState(false)
  const [sending, setSending] = useState<Sending | null>(null)
  const [nag, setNag] = useState<string | null>(null)
  const aimed = useRef<Aimed | null>(null)
  const sent = useRef<number | null>(null)
  const syncTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const notices = useCardNotices(cardId)

  const slider = screen.slider
  const structured = screen.options.length > 0
  const items: MarkItem[] = structured
    ? screen.options
    : screen.pressable.map((at) => ({ pick: pickOf(screen.lines[at]), line: at }))
  const cursorAt = structured ? screen.cursor : screen.pressable.indexOf(screen.cursorLine)
  const standing = slider
    ? slider.levels[slider.current]
    : screen.cursorLine >= 0
      ? pickOf(screen.lines[screen.cursorLine])
      : null
  const active = activeTab(screen, styled)
  const named = screen.title?.replace(/\s*\(\d+ of \d+\)$/u, '') ?? ''
  const place = `${relay.requested_at}:${named}:${active}`
  const placed = useRef(place)
  const [footed, setFooted] = useState<{ place: string; side: 'yes' | 'no' }>({ place, side: 'yes' })
  const foot = footed.place === place ? footed.side : 'yes'
  const toFoot = (side: 'yes' | 'no') => setFooted((now) => (now.place === place && now.side === side ? now : { place, side }))
  const tabbing = active >= 0 && screen.adjust?.label === TAB_SWITCH
  const searching = screen.search && screen.cursor < 0

  const pending = asked !== null && asked.requestedAt === relay.requested_at ? asked : null
  const twins = pending !== null && items.filter((item) => item.pick === pending.pick).length > 1
  const arrived =
    pending !== null &&
    (pending.pick === `tab:${screen.tabs?.[active]}` ||
      (standing === pending.pick && (!twins || pending.index === cursorAt)))
  const refusal = pending === null ? undefined : notices.find((notice) => notice.seq > pending.seq)?.message
  const moving = pending !== null && !arrived && refusal === undefined
  const level = moving && pending.kind === 'level' ? pending.index : (slider?.current ?? -1)
  const tabMoving = moving && pending.kind === 'tab'
  const tab = tabMoving ? pending.index : active

  const warned = permission !== null && (permission.reason.length > 0 || permission.autoDenySeconds !== null)
  const fallback = permission && warned ? screen.options.indexOf(permission.no) : cursorAt
  const live = mark !== null && mark.place === place && !followed(items, mark, cursorAt) ? mark : null
  const shown = shownIndex(items, live, fallback)
  const markedLine = shown >= 0 && items[shown] ? items[shown].line : screen.cursorLine
  const rowPending = moving && pending.kind === 'row' ? pending.index : -1

  const plain = permission ? null : windowHead(screen)
  const head = permission ? permissionHead(permission) : plain!
  const special = plain?.special ?? null
  const question = plain?.icon === 'question' && screen.aside === null

  const shape = `${named}|${items.map((item) => item.pick).join('/')}|${permission?.heading ?? ''}|${JSON.stringify(permission?.body ?? null)}`
  const stamp = `${relay.rev}:${relay.requested_at}:${relay.text}`
  const decidedRefusal = decided === null ? undefined : notices.find((notice) => notice.seq > decided.seq)?.message
  const collapsed =
    decided !== null &&
    decidedRefusal === undefined &&
    (fading || (decided.shape === shape && !(settled && decided.stamp !== stamp)))
  useLayoutEffect(() => {
    panel.current?.querySelector('[data-testid="relay-title"]')?.toggleAttribute('data-user-text', question)
  }, [question, head.title])
  const shifting = screen.options.some((option) => SHIFT_TAB.test(`${option.name} ${option.detail}`))
  const shiftSub = permission?.yesSubs.findIndex((option) => SHIFT_TAB.test(`${option.name} ${option.detail}`)) ?? -1
  useLayoutEffect(() => {
    panel.current?.querySelectorAll('.decision-sub').forEach((button, at) => {
      if (keyboard && at === shiftSub) button.setAttribute('aria-keyshortcuts', 'Shift+Tab')
      else button.removeAttribute('aria-keyshortcuts')
    })
  })
  const identity = `${relay.requested_at}|${named}|${permission?.heading ?? ''}|${JSON.stringify(permission?.body ?? null)}`
  const gate = useDecisionGate(cardId, identity)
  const yesNo = permission
    ? { yes: screen.options.indexOf(permission.yes), no: screen.options.indexOf(permission.no) }
    : special
      ? {
          yes: screen.options.findIndex((option) => /^Yes\b/u.test(option.name)),
          no: screen.options.findIndex((option) => /^(No|Not now)\b/u.test(option.name)),
        }
      : null
  const under: Record<'yes' | 'no', number[]> = permission
    ? { yes: permission.yesSubs.map((option) => screen.options.indexOf(option)), no: [] }
    : {
        yes: [],
        no: screen.options.flatMap((_, index) => (index === yesNo?.yes || index === yesNo?.no ? [] : [index])),
      }
  const choiceOf = (index: number): PairChoice | null => {
    if (yesNo === null) return null
    if (index === yesNo.yes) return { side: 'yes', sub: -1 }
    if (index === yesNo.no) return { side: 'no', sub: -1 }
    if (under.yes.includes(index)) return { side: 'yes', sub: under.yes.indexOf(index) }
    return under.no.includes(index) ? { side: 'no', sub: under.no.indexOf(index) } : null
  }
  const optionAt = ({ side, sub }: PairChoice) => (sub < 0 ? yesNo![side] : under[side][sub])
  const sendingRefusal = sending === null ? undefined : notices.find((notice) => notice.seq > sending.seq)?.message
  const waiting = sending !== null && sending.stamp === stamp && sendingRefusal === undefined ? sending : null
  const showing = sending !== null && (sending.aim || sending.stamp === stamp) && sendingRefusal === undefined ? sending : null
  const busy = () => waiting !== null || aimed.current !== null
  const dropAim = () => {
    if (aimed.current !== null) clearTimeout(aimed.current.timer)
    aimed.current = null
  }

  useEffect(() => () => clearTimeout(aimed.current?.timer), [])

  useEffect(() => {
    if (sending === null) return
    const timer = setTimeout(() => setSending(null), PICK_WAIT_MS)
    return () => clearTimeout(timer)
  }, [sending])

  useLayoutEffect(() => {
    if (sending === null) return
    if (sendingRefusal !== undefined) {
      dropAim()
      setRefused(sendingRefusal)
    }
    if (sendingRefusal !== undefined || (!sending.aim && sending.stamp !== stamp)) setSending(null)
  }, [sending, sendingRefusal, stamp])

  useEffect(() => {
    if (nag === null) return
    const timer = setTimeout(() => setNag(null), HELD_NOTICE_MS)
    return () => clearTimeout(timer)
  }, [nag])

  useKeptLayoutEffect(() => {
    dropAim()
    setSending(null)
    sent.current = null
    setAsked(null)
    setWanted((before) => (Object.keys(before).length === 0 ? before : {}))
    setRefused(null)
  }, [relay.requested_at])

  useLayoutEffect(() => {
    if (mark !== null && live === null) setMark(null)
  }, [mark, live])

  useLayoutEffect(() => {
    if (sent.current !== null && sent.current === cursorAt) sent.current = null
  }, [cursorAt, stamp])

  useLayoutEffect(() => {
    if (!arrived && refusal === undefined) return
    setAsked(null)
    sent.current = null
    if (refusal !== undefined) {
      setRefused(refusal)
      setWanted({})
      setMark(null)
    }
  }, [arrived, refusal])

  useEffect(() => {
    if (asked === null) return
    const timer = setTimeout(() => {
      setAsked(null)
      sent.current = null
      setMark(null)
      setRefused((before) => (before === AIM_UNANSWERED ? before : RELAY_PICK_UNCONFIRMED))
    }, PICK_WAIT_MS)
    return () => clearTimeout(timer)
  }, [asked])

  useEffect(() => {
    if (Object.keys(wanted).length === 0) return
    const timer = setTimeout(() => setWanted({}), PICK_WAIT_MS)
    return () => clearTimeout(timer)
  }, [wanted])

  useEffect(() => {
    if (decided === null) return
    setSettled(false)
    setSilent(false)
    const settle = setTimeout(() => setSettled(true), SENT_SETTLE_MS)
    const quiet = setTimeout(() => setSilent(true), PICK_WAIT_MS)
    return () => {
      clearTimeout(settle)
      clearTimeout(quiet)
    }
  }, [decided])

  useLayoutEffect(() => {
    if (decided === null || collapsed) return
    setDecided(null)
    if (decidedRefusal !== undefined) {
      setRefused(decidedRefusal)
      noteRelayRewind(cardId, null)
    }
  }, [decided, collapsed, decidedRefusal])

  const transmit = (key: RelayKeyName) => {
    const done = useWsStore.getState().relayKey(cardId, key, relay.requested_at)
    if (done) {
      acted.current = performance.now()
      noteAsk(cardId, ASK_BY_KEY_MS)
    }
    setRefused(done ? null : OFFLINE_NOTICE)
    return done
  }
  const hold = useClosingHold(panel, input, {
    fading,
    waiting: collapsed,
    silent: collapsed && silent,
    searching,
    coarse,
    send: transmit,
  })

  const latestSeq = () => Math.max(0, ...getCardNotices(cardId).map((notice) => notice.seq))
  const ask = (kind: Asked['kind'], index: number, label: string, keys: RelayKeyName[]) => {
    const seq = latestSeq()
    if (!keys.map(transmit).every(Boolean)) return false
    setAsked({ kind, index, pick: label, seq, requestedAt: relay.requested_at })
    return true
  }
  const pickKey = (line: number, label: string): RelayKeyName => `pick@${screen.offset + line}:${label}`

  const stopSync = () => {
    if (syncTimer.current !== null) clearTimeout(syncTimer.current)
    syncTimer.current = null
  }
  const syncTo = (index: number) => {
    stopSync()
    const item = items[index]
    const from = sent.current ?? cursorAt
    const heading = extended && screen.heading
    if (!item || cursorAt < 0 || (index === from && !heading) || (heading && aimed.current?.pick === item.pick)) return
    const keys = extended ? [pickKey(item.line, item.pick)] : arrowsBetween(from, index)
    if (ask('row', index, item.pick, keys)) sent.current = index
  }
  const syncShown = useRef(() => {})
  useLayoutEffect(() => {
    syncShown.current = () => syncTo(shown)
  })
  useEffect(() => {
    if (live === null || live.follow !== null || fading) return
    syncTimer.current = setTimeout(() => syncShown.current(), SYNC_IDLE_MS)
    return stopSync
  }, [live?.pick, live?.line, live?.follow, fading])
  const flush = () => {
    if (syncTimer.current !== null) syncShown.current()
  }

  const markAt = (index: number, follow: LocalMark['follow'] = null) => {
    const item = items[index]
    if (!item) return
    setRefused(null)
    setMark({ pick: item.pick, line: item.line, place, follow })
  }

  const onRow = (key: RelayKeyName, at: number): RelayKeyName | null => {
    if (!extended || !Object.hasOwn(ON_ROW, key) || !screen.actions.some((action) => action.key === key)) return key
    if (items.length === 0 || (key !== 'text:x' && cursorAt < 0)) return key
    const item = items[at]
    if (!item) return null
    const placed = ON_ROW[key]
    if (atomic && placed) return `${placed}@${screen.offset + item.line}:${item.pick}`
    if (at === (sent.current ?? cursorAt) && rowPending < 0) return key
    markAt(at)
    syncTo(at)
    return null
  }

  const press = (pressed: RelayKeyName, at = shown) => {
    if (fading) return
    const key = onRow(pressed, at)
    if (key === null) return
    const committing =
      /^(decide|toggle|stop|session)@/u.test(key) || ((key === 'enter' || key === 'space') && screen.actions.some((action) => action.key === key))
    if (committing && busy()) {
      setNag(stamp)
      return
    }
    if (key === 'enter' || key.startsWith('decide@')) {
      const now = performance.now()
      if (now - entered.current < DOUBLE_ENTER_MS) return
      entered.current = now
    }
    if (!/^(decide|stop|session)@/u.test(key) && key !== 'esc') flush()
    stopSync()
    setAsked(null)
    const closing = closesWindow(screen, key, {
      whole: permission !== null || special !== null,
      searching,
      byNumber: structured && screen.cursor < 0 && !searching,
    })
    const seq = latestSeq()
    if (!transmit(key)) return
    noteRelayRewind(cardId, null)
    if (JUMPS.has(key)) {
      setMark(null)
      sent.current = null
    }
    if (!closing) {
      if (committing) setSending({ stamp, index: at, seq })
      return
    }
    const option = key === 'enter' || key.startsWith('decide@') ? screen.options[key === 'enter' ? cursorAt : at] : undefined
    const action = option && relayRewindAction(option.name)
    const confirm = action ? readRewindConfirm(screen, relay.text) : null
    if (action && confirm) noteRelayRewind(cardId, { action, quote: confirm.quote, ago: confirm.ago })
    if (extended) hold.start()
    const focused = document.activeElement
    if (focused !== input.current && panel.current?.contains(focused)) panel.current.focus({ preventScroll: true })
    setDecided({ seq, shape, stamp, key })
  }

  const headed = extended && !structured && screen.heading
  const lineAct = (['enter', 'space'] as const).find((key) => screen.actions.some((action) => action.key === key))
  const rowsDecide = !structured && items.length > 0 && shown >= 0 && (lineAct === 'space' || screen.heading)
  const offRow = (index: number) =>
    extended && !structured && screen.valued && lineAct !== undefined && cursorAt >= 0 && index >= 0 && index !== cursorAt
  const toggle = (index: number) => {
    const option = screen.options[index]
    if (!extended || !option) {
      syncTo(index)
      return
    }
    const next = !(wanted[option.pick] ?? option.checked === true)
    stopSync()
    const done =
      atomic && cursorAt >= 0
        ? ask('toggle', index, option.pick, [`toggle@${screen.offset + option.line}:${option.pick}`])
        : index === (sent.current ?? cursorAt) && rowPending < 0
          ? transmit('space')
          : (syncTo(index), false)
    if (done) {
      sent.current = index === cursorAt ? null : index
      setWanted((before) => ({ ...before, [option.pick]: next }))
    }
  }
  const aim = (index: number) => {
    const item = items[index]
    if (fading || !item) return
    if (busy()) {
      setNag(stamp)
      return
    }
    const seq = latestSeq()
    markAt(index)
    stopSync()
    if (!(pending?.kind === 'row' && pending.pick === item.pick)) {
      if (!ask('row', index, item.pick, [pickKey(item.line, item.pick)])) return
      sent.current = index
    }
    aimed.current = {
      pick: item.pick,
      index,
      timer: setTimeout(() => {
        aimed.current = null
        sent.current = null
        setSending(null)
        setAsked(null)
        setRefused(AIM_UNANSWERED)
      }, PICK_WAIT_MS),
    }
    setSending({ stamp, index, seq, aim: true })
  }
  const decide = (index: number) => {
    if (fading) return
    const item = items[index]
    if (!item || (screen.checkbox && structured)) {
      press('enter')
      return
    }
    if ((headed && cursorAt >= 0) || offRow(index)) {
      aim(index)
      return
    }
    if (structured && cursorAt < 0) {
      const option = screen.options[index]
      if (searching) press('down')
      else if (option.number !== null && option.number <= 9) press(String(option.number) as RelayKeyName)
      return
    }
    const act = structured ? 'enter' : lineAct
    if (!act) return
    if (atomic && cursorAt >= 0) {
      press(`${act === 'space' ? 'toggle' : 'decide'}@${screen.offset + item.line}:${item.pick}`, index)
      return
    }
    if (index === (sent.current ?? cursorAt) && rowPending < 0) {
      press(act, index)
      return
    }
    markAt(index)
    syncTo(index)
  }
  const confirm = () => {
    if ((headed && shown >= 0) || offRow(shown)) aim(shown)
    else if (shown >= 0 && (structured || lineAct === 'enter' || rowsDecide)) decide(shown)
    else press('enter')
  }
  const tap = (key: RelayKeyName) => {
    if (key === 'tab' && amendable) openAmend('pointer')
    else if (!gate.locked('pointer')) press(key)
  }
  const pad = (key: RelayKeyName) => {
    const arrow = key === 'up' || key === 'down'
    if (arrow && !screen.heading && items.length > 0 && cursorAt >= 0) {
      move(key)
    } else if (key !== 'enter') {
      press(key)
      if (arrow) {
        setMark(null)
        sent.current = null
      }
    } else if (!gate.locked('pointer')) {
      confirm()
    }
  }

  useLayoutEffect(() => {
    const aiming = aimed.current
    if (aiming === null) return
    if (items[shown]?.pick !== aiming.pick) {
      dropAim()
      setSending(null)
    } else if (
      !screen.heading &&
      lineAct &&
      items[cursorAt]?.pick === aiming.pick &&
      (cursorAt === aiming.index || items.filter((item) => item.pick === aiming.pick).length < 2)
    ) {
      dropAim()
      setSending(null)
      decide(cursorAt)
    }
  }, [stamp, shown])

  const amendable =
    extended &&
    permission !== null &&
    cursorAt >= 0 &&
    screen.actions.some((action) => action.key === 'tab' && action.verb === 'amend')
  const amend = useAmend({
    screen,
    identity,
    stamp,
    cursorAt,
    fading,
    latestSeq,
    refusalSince: (seq) => notices.find((notice) => notice.seq > seq)?.message,
    send: transmit,
    aim: (index) => {
      if (index === cursorAt) return
      markAt(index)
      syncTo(index)
    },
    finish: () => {
      stopSync()
      setMark(null)
      sent.current = null
      press('enter')
    },
    fail: (message) => {
      stopSync()
      setAsked(null)
      setMark(null)
      sent.current = null
      if (message !== null) setRefused(message)
    },
  })
  const amending = amend.side !== null && !collapsed
  const openAmend = (by: 'key' | 'pointer') => {
    if (fading || gate.locked(by)) return
    setRefused(null)
    amend.open(yesNo !== null && shown === yesNo.no ? 'no' : 'yes')
  }
  const closeAmend = () => {
    amend.back()
    setRefused(null)
    panel.current?.focus({ preventScroll: true })
  }

  const here = (label: string) => `${place}:${label}`
  const arm = (label: string, clicks: number) => {
    setArmed(here(label))
    return clicks === 0 || armed === here(label)
  }
  const pick = (index: number, clicks: number) => {
    const item = items[index]
    if (fading || clicks > 1 || !item) return
    const same = index === shown
    const deciding = (same && (clicks === 0 || armed === here(item.pick))) || (screen.checkbox && structured)
    const locked = (deciding || gate.arming) && gate.locked('pointer')
    const again = !locked && !gate.arming && arm(item.pick, clicks)
    if (structured && cursorAt < 0) {
      markAt(index)
      const option = screen.options[index]
      if (searching) {
        if (!extended) press('down')
        else ask('row', index, item.pick, ['down', pickKey(item.line, item.pick)])
      } else if (again && same && option.number !== null && option.number <= 9) {
        press(String(option.number) as RelayKeyName)
      }
      return
    }
    markAt(index)
    if (locked) return
    if (screen.checkbox && structured) {
      toggle(index)
      return
    }
    if (same && again) decide(index)
  }
  const pressLine = (at: number, clicks: number) => pick(screen.pressable.indexOf(at), clicks)
  const markByFocus = (index: number) => {
    if (!fading) markAt(index)
  }
  const pickLevel = (index: number, clicks: number) => {
    if (fading || clicks > 1 || slider === null || index === level) return
    flush()
    const keys = arrowsBetween(level, index).map((key): RelayKeyName => (key === 'up' ? 'left' : 'right'))
    ask('level', index, slider.levels[index], keys)
  }
  const pickTab = (index: number, clicks: number) => {
    if (fading || clicks > 1 || index === tab || screen.tabs === null) return
    flush()
    const keys = arrowsBetween(tab, index).map((key): RelayKeyName => (key === 'up' ? 'left' : 'right'))
    ask('tab', index, `tab:${screen.tabs[index]}`, keys)
  }
  const move = (direction: 'up' | 'down') => {
    const more = structured
      ? { above: screen.moreAbove || screen.search, below: screen.moreBelow }
      : { above: true, below: true }
    const step = stepFrom(shown, direction, items.length, more)
    if (step === null) return
    if ('index' in step) {
      markAt(step.index)
      return
    }
    markAt(shown, direction)
    syncTo(shown)
    press(direction)
  }
  const strike = (key: RelayKeyName) => {
    if (fading || collapsed) return
    if (amending) {
      if (key === 'esc') closeAmend()
      return
    }
    if (key === 'tab' && amendable) {
      openAmend('key')
      return
    }
    const granting = shifting && key === 'shift+tab'
    const deciding = granting || key === 'enter' || key === 'esc' || key === 'space' || /^(text:)?[1-9]$/u.test(key)
    const young = (granting || !STEERS.has(key)) && performance.now() - fresh.current < FRESH_MS
    if ((deciding || young) && gate.locked('key', young)) return
    const vertical = key === 'up' || key === 'down'
    const paged = cursorAt < 0 || screen.moreAbove || screen.moreBelow
    if (yesNo !== null && (key === 'left' || key === 'right' || (vertical && !paged))) {
      const next = walkPair(choiceOf(shown), key, { yes: under.yes.length, no: under.no.length }, () => subsBelow(panel.current))
      const index = next === null ? shown : optionAt(next)
      if (index !== shown) markAt(index)
      return
    }
    if (vertical) toFoot('yes')
    if (footWalks && (key === 'left' || key === 'right')) {
      toFoot(key === 'left' ? 'yes' : 'no')
      return
    }
    if (foot === 'no' && key === 'enter') {
      press('esc')
      return
    }
    if (vertical && items.length > 0 && cursorAt >= 0) {
      move(key)
      return
    }
    if ((key === 'left' || key === 'right') && slider) {
      const next = level + (key === 'left' ? -1 : 1)
      if (next >= 0 && next < slider.levels.length) {
        pickLevel(next, 1)
        return
      }
    }
    if ((key === 'left' || key === 'right') && tabbing && screen.tabs) {
      const next = tab + (key === 'left' ? -1 : 1)
      if (next >= 0 && next < screen.tabs.length) {
        pickTab(next, 1)
        return
      }
    }
    if ((key === 'enter' || key === 'space') && ((headed && shown >= 0) || offRow(shown))) {
      aim(shown)
      return
    }
    if (key === 'enter' && shown >= 0 && (structured || lineAct !== undefined)) {
      decide(shown)
      return
    }
    if (key === 'space' && screen.checkbox && structured && extended && shown >= 0) {
      toggle(shown)
      return
    }
    const digit = /^(?:text:)?([1-9])$/u.exec(key)
    if (digit && structured && cursorAt >= 0 && !searching) {
      const index = screen.options.findIndex((option) => option.number === Number(digit[1]))
      if (index >= 0) {
        markAt(index)
        return
      }
    }
    press(key)
  }
  const scroll = (pressed: string) => {
    const container = scrollerOf(content.current)
    if (!screen.scrolls || !container || container.scrollHeight <= container.clientHeight) return false
    const page = Math.max(SCROLL_LINE, container.clientHeight - SCROLL_LINE)
    const steps: Record<string, number> = {
      ArrowUp: -SCROLL_LINE,
      ArrowDown: SCROLL_LINE,
      PageUp: -page,
      PageDown: page,
    }
    if (!Object.hasOwn(steps, pressed)) return false
    container.scrollTop += steps[pressed]
    return true
  }
  const reveal = (direction: 'up' | 'down') => {
    if (fading || shown < 0) return
    const steps = direction === 'up' ? shown + 1 : screen.options.length - shown
    markAt(shown, direction)
    syncTo(shown)
    setAsked(null)
    for (let step = 0; step < steps; step += 1) transmit(direction)
  }

  const onDockKey = (key: DockKey, event: KeyboardEvent) => {
    if (amending && key !== 'esc') return false
    if ((key === 'up' || key === 'down') && scroll(event.key)) return true
    const name = (key.startsWith('digit:') ? key.slice('digit:'.length) : key) as RelayKeyName
    if (!extended && !supportedByOldHost(name)) return false
    strike(name)
    return true
  }
  useDockKeys(panel, onDockKey, {
    enabled: !fading && !collapsed,
    bornAt: invited && bornAt === firstBorn ? 0 : bornAt,
    gate,
    leaveComposerEsc: permission?.agentType != null,
  })

  const typing =
    screen.search ||
    (!structured && slider === null && permission === null) ||
    screen.options[screen.cursor]?.name.startsWith('Type something') === true
  const enterAction = screen.actions.find((action) => action.key === 'enter')
  const paired = permission !== null || structured || enterAction !== undefined || rowsDecide
  const sideways =
    slider !== null || screen.tabs !== null || screen.adjust !== null || screen.lines.some((line) => SIDEWAYS.test(line))
  const footWalks =
    yesNo === null &&
    paired &&
    !sideways &&
    !screen.search &&
    screen.entry < 0 &&
    screen.options[screen.cursor]?.name.startsWith('Type something') !== true
  const tabListed =
    screen.actions.some((action) => action.key === 'tab' || action.key === 'shift+tab') ||
    screen.movement.some((line) => /tab/iu.test(line))
  const { hasKeys, panelProps, inputProps } = useRelayKeyboard(panel, input, {
    leaves: (key) => !typing && !tabListed && (key === 'tab' || (key === 'shift+tab' && !shifting)),
    amending,
    coarse,
    typing: typing || collapsed,
    extended,
    asked: invited,
    onKey: strike,
    onScroll: scroll,
    rev: relay.rev,
    hold,
  })

  useFollowCursor(
    content,
    `${shown}:${screen.lines[screen.cursorLine] ?? relay.text}`,
    !extended && !structured && screen.offset === 0,
  )
  useEffect(() => {
    if (placed.current === place) return
    placed.current = place
    if (performance.now() - acted.current > OWN_CHANGE_MS) fresh.current = performance.now()
    const container = scrollerOf(content.current)
    if (screen.cursorLine < 0 && container) container.scrollTop = 0
  }, [place, screen.cursorLine])

  const unsettled = !screen.heading && offRow(shown)
  const againWords = `もう一度${coarse ? 'タップで' : '押すと'}`
  const rows: LineRows = {
    lines: new Set(extended ? screen.pressable : []),
    target: markedLine,
    pending: rowPending >= 0 ? (items[rowPending]?.line ?? -1) : -1,
    sending: showing !== null && !structured ? (items[showing.index]?.line ?? -1) : -1,
    disabled: fading,
    onPress: pressLine,
    onSearch: extended && screen.search && screen.actions.some((action) => action.key === 'text:/') ? () => tap('text:/') : null,
    hint:
      shown >= 0 && (lineAct || screen.heading) && armed === here(items[shown]?.pick ?? '')
        ? `${againWords}${lineAct === 'space' && !unsettled ? '切り替え' : '決定'}`
        : null,
  }
  const hintOf = (index: number) =>
    !fading && !screen.checkbox && index === shown && armed === here(screen.options[index].pick)
      ? `${againWords}決定`
      : null

  const escAction = screen.actions.find((action) => action.key === 'esc')
  const actions = screen.actions.filter(
    (action) =>
      (extended || supportedByOldHost(action.key)) &&
      !(paired && (action.key === 'enter' || action.key === 'esc')) &&
      !(rowsDecide && lineAct === 'space' && action.key === 'space'),
  )
  const current = rowsDecide ? screen.lines[markedLine]?.replace(/^\s*\u276F?\s*/u, '').trim().split(/\s{2,}/u)[1] : undefined
  const doing = unsettled
    ? '決める'
    : lineAct === 'space'
      ? '切り替える'
      : (enterAction?.label ??
        (current === undefined ? '決める' : /^(on|off|true|false)$/u.test(current) ? '切り替える' : '開く'))
  const waitingNote = showing !== null && !items[showing.index] ? '送っています' : undefined

  const pressPair = (index: number) => () => {
    if (gate.locked('pointer')) return
    markAt(index)
    decide(index)
  }
  const pair = () => {
    if (!paired) return null
    if (yesNo !== null) {
      const at = choiceOf(shown)
      const cursor: DecisionCursor = at === null ? null : at.sub < 0 ? at.side : at
      const onFocusSide = (side: 'yes' | 'no' | PairChoice) => markAt(typeof side === 'string' ? yesNo[side] : optionAt(side))
      if (permission) {
        const command = permission.body?.kind === 'code' ? permission.body.text : null
        const subs: SubAction[] = permission.yesSubs.map((option, nth) => ({
          ...subChoiceOf(option, command),
          ...(permission.kind === 'fetch' && subChoiceOf(option, command).code ? { tail: 'の読み取り' } : {}),
          testId: 'relay-option',
          disabled: fading,
          onDecide: pressPair(under.yes[nth]),
        }))
        return (
          <DecisionPair
            yes={{ label: '許可', testId: 'relay-option', disabled: fading, onDecide: pressPair(yesNo.yes), subs }}
            no={{ label: '拒否', testId: 'relay-option', tone: 'deny', disabled: fading, onDecide: pressPair(yesNo.no) }}
            cursor={cursor}
            hideEsc={permission.agentType != null}
            onFocusSide={onFocusSide}
          />
        )
      }
      const subs: SubAction[] = under.no.map((index) => ({
        icon: 'check',
        label: optionWordsOf(screen.options[index].name, special),
        testId: 'relay-option',
        disabled: fading,
        onDecide: pressPair(index),
      }))
      return (
        <DecisionPair
          yes={{
            label: optionWordsOf(screen.options[yesNo.yes].name, special),
            testId: 'relay-option',
            disabled: fading,
            onDecide: pressPair(yesNo.yes),
          }}
          no={{
            label: optionWordsOf(screen.options[yesNo.no].name, special),
            testId: 'relay-option',
            tone: 'plain',
            disabled: fading,
            onDecide: pressPair(yesNo.no),
            subs,
          }}
          cursor={cursor}
          onFocusSide={onFocusSide}
        />
      )
    }
    return (
      <DecisionPair
        yes={{
          label: doing,
          testId: 'relay-decide',
          disabled: fading,
          note: waitingNote,
          onDecide: () => {
            if (!gate.locked('pointer')) confirm()
          },
        }}
        no={{
          label: escAction?.label ?? 'やめる',
          testId: 'relay-cancel',
          tone: 'plain',
          disabled: fading,
          onDecide: () => tap('esc'),
        }}
        cursor={foot}
        onFocusSide={(side) => {
          if (typeof side === 'string') toFoot(side)
        }}
      />
    )
  }

  const movement = coarse ? [] : movementWordsOf(screen.movement, items.length > 0, screen.tabs !== null)
  const checking = screen.checkbox && structured
  const rest = actions.filter((action) => !(checking && action.key === 'space'))
  const toggles = rest.filter((action) => action.label.includes('切り替え'))
  const others = rest.filter((action) => !action.label.includes('切り替え') && !(rows.onSearch && action.key === 'text:/'))
  const listed = permission === null && special === null && structured
  const windowKey = `${relay.requested_at}|${named}|${permission?.heading ?? ''}`
  const rewind = permission || screen.task ? null : readRewindConfirm(screen, relay.text)

  return (
    <DecisionCard
      testId="screen-relay"
      label={SCREEN_RELAY_STATUS_LABEL}
      icon={head.icon}
      kind={head.kind}
      kindDetail={head.kindDetail}
      title={head.title}
      path={head.path}
      tone={warned || plain?.warn ? 'warn' : 'plain'}
      aside={onClose ? <CloseButton onClose={onClose} /> : undefined}
      arming={gate.arming}
      held={gate.held ?? (nag === stamp ? SENDING_WAIT : null)}
      sectionProps={{
        ref: panel,
        className: 'relay-dock',
        'data-fading': fading,
        'data-keys': hasKeys && !coarse,
        'data-sent': collapsed,
        ...panelProps,
      }}
      footer={
        <>
          <textarea
            ref={input}
            data-testid="relay-input"
            aria-label={`${head.title}：ターミナルの選択をキーボードで操作する`}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            rows={1}
            tabIndex={-1}
            className="sr-only"
            {...inputProps}
          />
          {collapsed ? (
            <div className="decision-sent" data-testid="relay-sent" role="status">
              <span aria-hidden className="decision-sent-mark">
                <Spinner />
              </span>
              <b>{decided?.key === 'esc' ? RELAY_CLOSING : RELAY_SENT}</b>
              <span className="decision-sent-title" data-poor={silent}>
                {silent ? RELAY_SENT_SILENT : head.title}
              </span>
              {silent && (
                <button type="button" className="decision-chip" onClick={() => setDecided(null)}>
                  戻す
                </button>
              )}
            </div>
          ) : amending ? (
            <>
              {refused !== null && (
                <p role="alert" data-testid="relay-refused" className="relay-warning">
                  {refused}
                </p>
              )}
              <RelayAmend
                side={amend.side!}
                text={amend.text}
                sending={amend.sending}
                disabled={fading}
                onChange={amend.write}
                onSubmit={() => {
                  if (gate.locked('pointer')) return
                  setRefused(null)
                  amend.submit()
                }}
                onBack={closeAmend}
              />
            </>
          ) : (
            <>
              {refused !== null && (
                <p role="alert" data-testid="relay-refused" className="relay-warning">
                  {refused}
                </p>
              )}
              {fading && <FadingNote />}
              {screen.adjust && !tabbing && <RelayAdjust label={screen.adjust.label} disabled={fading} onKey={tap} />}
              <RelayControls
                testId="relay-toggles"
                windowKey={windowKey}
                actions={toggles}
                movement={[]}
                padded={coarse && !structured && slider === null && permission === null}
                padDecides={!paired}
                padTurns={!screen.adjust || tabbing}
                paired
                disabled={fading}
                searching={searching}
                onKey={tap}
                onPad={pad}
              />
              {pair()}
              <RelayControls
                windowKey={windowKey}
                actions={others}
                movement={movement}
                padded={false}
                padDecides={false}
                padTurns={false}
                paired={paired}
                disabled={fading}
                searching={searching}
                onKey={tap}
              />
            </>
          )}
        </>
      }
    >
      {collapsed ? null : (
        <div ref={content} data-testid="relay-body" className="relay-content">
          <Note note={note} />
          {permission ? (
            <RelayPermissionBody permission={permission} />
          ) : screen.aside ? (
            <RelayAsideBody aside={screen.aside} />
          ) : screen.task ? (
            <RelayTaskDetail screen={screen} task={screen.task} styled={styled} />
          ) : rewind ? (
            <>
              <RelayRewindBody rewind={rewind} />
              <RelayRewindWarning rewind={rewind} />
              {listed && (
                <RelayChoices
                  screen={screen}
                  label={head.title}
                  target={shown}
                  pending={rowPending}
                  sending={showing?.index ?? -1}
                  checkedOf={() => false}
                  disabled={fading}
                  revealable={!fading && screen.cursor >= 0}
                  special={special}
                  hintOf={hintOf}
                  onPick={pick}
                  onMark={markByFocus}
                  onReveal={reveal}
                />
              )}
            </>
          ) : (
            <>
              <Tabs
                screen={screen}
                target={tab}
                moving={tabMoving}
                disabled={fading}
                onPick={tabbing ? pickTab : undefined}
              />
              {question && <QuestionSteps screen={screen} />}
              {screen.history && !plain?.known && (
                <details className="shrink-0">
                  <summary className="decision-note cursor-pointer">前の画面の文字</summary>
                  <RelayScreenText screen={screen} styled={styled} start={screen.history.start} end={screen.history.end} />
                </details>
              )}
              {plain?.intro ? (
                <div className="decision-plane relay-intro">
                  {plain.intro.map((line) => (
                    <p key={line} data-testid="relay-prose">
                      {line}
                    </p>
                  ))}
                  {plain.url && <p className="decision-url">{plain.url}</p>}
                </div>
              ) : (
                <RelayBlocks
                  blocks={
                    question
                      ? screen.before.filter((block) => block.kind === 'prose' || !/←.*→/u.test(screen.lines[block.start]))
                      : screen.before
                  }
                  screen={screen}
                  styled={styled}
                  rows={rows}
                />
              )}
              {slider && (
                <RelayLevels
                  slider={slider}
                  label={head.title}
                  target={level}
                  moving={moving}
                  disabled={fading}
                  onPick={pickLevel}
                />
              )}
              {listed && (
                <RelayChoices
                  screen={screen}
                  label={head.title}
                  target={shown}
                  pending={rowPending}
                  sending={showing !== null && structured ? showing.index : -1}
                  checkedOf={(option) => wanted[option.pick] ?? option.checked === true}
                  disabled={fading}
                  revealable={!fading && screen.cursor >= 0}
                  special={special}
                  hintOf={hintOf}
                  onPick={pick}
                  onMark={markByFocus}
                  onReveal={reveal}
                />
              )}
              <RelayBlocks blocks={screen.after} screen={screen} styled={styled} rows={rows} />
            </>
          )}
        </div>
      )}
    </DecisionCard>
  )
}

export function RecordPanel({ text, note, onClose }: { text: string; note?: string; onClose: () => void }) {
  const screen = parseRelayScreen(text)
  const content = useRef<HTMLDivElement>(null)
  useFollowCursor(content, text, true)
  const whole = {
    ...screen,
    lines: text.split('\n'),
    offset: 0,
    cursorLine: screen.cursorLine < 0 ? -1 : screen.cursorLine + screen.offset,
  }
  return (
    <section data-testid="screen-relay-stopped" aria-label={STOPPED_RECORD_LABEL} className="decision-card relay-dock">
      <header className="decision-head">
        <span className="decision-tile" aria-hidden>
          <Glyph name="list" />
        </span>
        <div className="decision-titles">
          <div className="decision-kind">
            <b>{STOPPED_RECORD_LABEL}</b>
          </div>
          <h2 data-testid="relay-title" className="decision-title">
            {STOPPED_TITLE}
          </h2>
        </div>
        <div className="decision-aside">
          <CloseButton onClose={onClose} />
        </div>
      </header>
      <div className="decision-body">
        <div ref={content} className="relay-content">
          <Note note={note} />
          <RelayScreenText screen={whole} start={0} end={whole.lines.length} dedent={false} />
        </div>
      </div>
      <p data-testid="relay-record-note" className="decision-note">
        {STOPPED_RECORD_NOTE}
      </p>
    </section>
  )
}
