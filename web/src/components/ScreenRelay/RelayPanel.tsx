import { useEffect, useRef, useState } from 'react'
import { CloseGlyph } from '@/components/ui/glyphs'
import { useCoarsePointer } from '@/lib/pointer'
import {
  SCREEN_RELAY_STATUS_LABEL,
  type CardId,
  type RelayKeyName,
  type RelaySpan,
  type ScreenRelay,
} from '@/lib/protocol'
import { ASK_BY_KEY_MS, askedHere, noteAsk } from '@/lib/relayAsk'
import { arrowsBetween } from '@/lib/relayKeys'
import { parseRelayScreen, pickOf, spansOfLine, type ParsedRelay, type RelayBlock } from '@/lib/relayScreen'
import { getCardNotices, useCardNotices } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'
import { RelayChoices, RelayLevels } from './RelayChoices'
import { RelayControls } from './RelayControls'
import { RelayScreenText, type PressableRows } from './RelayScreenText'
import { useClosingHold } from './useClosingHold'
import { useRelayKeyboard } from './useRelayKeyboard'

export const RELAY_TITLE = 'ターミナルが選択を待っています'
export const STOPPED_TITLE = '巻き戻しを、途中で止めました'
export const STOPPED_RECORD_LABEL = '止めた時点の画面'
export const STOPPED_RECORD_NOTE =
  '止めた時点の記録です。ここからは操作できません。いまの状態はターミナルで見てください'
export const RELAY_FOCUS_HINT = 'クリックすると、キーボードで選べます'
export const RELAY_PICK_UNCONFIRMED = '動かせたか確かめられませんでした'
export const PICK_WAIT_MS = 6_000
export const FADING_NOTE_DELAY_MS = 500
export const DOUBLE_ENTER_MS = 300
export const FRESH_MS = 400
export const OWN_CHANGE_MS = 1_000
export const TOO_FRESH = '画面が出たばかりなので、送りませんでした。中身を見てから、もう一度押してください'

const EDGE_FADE = 20
const SCROLL_LINE = 40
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

const OFFLINE_NOTICE = 'サーバへ繋がっていないので、送れませんでした'

const SHELL =
  'relay-dock prompt-dock bg-popover relative flex max-h-[min(58dvh,30rem)] max-sm:max-h-[min(64dvh,34rem)] min-w-0 flex-col gap-2 rounded-xl p-3 shadow-[var(--lift-1)]'

function bringIntoView(container: HTMLElement, row: HTMLElement) {
  const box = container.getBoundingClientRect()
  const line = row.getBoundingClientRect()
  const margin = Math.max(0, Math.min(EDGE_FADE, (box.height - line.height) / 2))
  if (line.top < box.top + margin) {
    container.scrollTop -= box.top + margin - line.top
  } else if (line.bottom > box.bottom - margin) {
    container.scrollTop += line.bottom - (box.bottom - margin)
  }
}

function useFollowCursor(scroller: React.RefObject<HTMLDivElement | null>, key: string, toEnd: boolean) {
  useEffect(() => {
    const container = scroller.current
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
  }, [scroller, key, toEnd])
}

function Header({
  label,
  title,
  aside,
  onClose,
}: {
  label: string
  title: string
  aside?: React.ReactNode
  onClose?: () => void
}) {
  return (
    <header className="flex min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-1">
      <span className="prompt-state">{label}</span>
      <h2 data-testid="relay-title" className="min-w-0 flex-auto text-sm font-semibold break-words">
        {title}
      </h2>
      {aside}
      {onClose && (
        <button
          type="button"
          data-testid="relay-close"
          aria-label="閉じる"
          onClick={onClose}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex size-6 shrink-0 items-center justify-center rounded-sm outline-none focus-visible:ring-2"
        >
          <CloseGlyph className="size-3.5" />
        </button>
      )}
    </header>
  )
}

function Note({ note }: { note?: string }) {
  return note ? (
    <p data-testid="relay-note" className="text-xs break-words text-amber-300">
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
    <p data-testid="relay-fading-note" className="text-muted-foreground text-xs break-words">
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
  return screen.tabs.findIndex((tab) => {
    const at = line.indexOf(tab, from)
    from = at + tab.length
    let column = 0
    return spans.some((span) => {
      const covers = at >= column && at < column + span.t.length
      column += span.t.length
      return covers && (span.v === true || span.bg !== undefined)
    })
  })
}

function Tabs({
  screen,
  styled,
  active,
  target,
  moving,
  disabled,
  onPick,
}: {
  screen: ParsedRelay
  styled?: RelaySpan[][] | null
  active: number
  target: number
  moving: boolean
  disabled: boolean
  onPick?: (index: number, clicks: number) => void
}) {
  if (screen.tabs === null || screen.titleLine === null) return null
  if (active < 0) {
    return (
      <RelayScreenText screen={screen} styled={styled} start={screen.titleLine} end={screen.titleLine + 1} />
    )
  }
  return (
    <ul data-testid="relay-tabs" className="flex shrink-0 flex-wrap gap-1">
      {screen.tabs.map((tab, index) => (
        <li key={tab} aria-current={index === target ? 'page' : undefined}>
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
              {tab}
            </button>
          ) : (
            <span className="relay-tab">{tab}</span>
          )}
        </li>
      ))}
    </ul>
  )
}

function Blocks({
  blocks,
  screen,
  styled,
  rows,
}: {
  blocks: RelayBlock[]
  screen: ParsedRelay
  styled?: RelaySpan[][] | null
  rows: PressableRows
}) {
  return blocks.map((block, index) =>
    block.kind === 'prose' ? (
      <p key={index} data-testid="relay-prose" className="text-muted-foreground text-xs break-words">
        {block.text}
      </p>
    ) : (
      <RelayScreenText
        key={index}
        screen={screen}
        styled={styled}
        start={block.start}
        end={block.end}
        rows={rows}
      />
    ),
  )
}

interface Pending {
  index: number
  pick: string
  seq: number
  requestedAt: number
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
  const extended = relay.rev !== undefined && relay.rev !== null
  const fading = relay.fading === true
  const coarse = useCoarsePointer()
  const panel = useRef<HTMLElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const entered = useRef(-Infinity)
  const [invited] = useState(() => askedHere(cardId))
  const fresh = useRef(invited ? -Infinity : performance.now())
  const acted = useRef(-Infinity)
  const [armed, setArmed] = useState<string | null>(null)
  const [asked, setAsked] = useState<Pending | null>(null)
  const [refused, setRefused] = useState<string | null>(null)
  const notices = useCardNotices(cardId)

  const pending = asked !== null && asked.requestedAt === relay.requested_at ? asked : null
  const slider = screen.slider
  const standing = slider
    ? slider.levels[slider.current]
    : screen.cursorLine >= 0
      ? pickOf(screen.lines[screen.cursorLine])
      : null
  const active = activeTab(screen, styled)
  const place = `${relay.requested_at}:${screen.title}:${active}`
  const placed = useRef(place)
  const tabbing = active >= 0 && screen.adjust?.label === TAB_SWITCH
  const twins =
    pending !== null &&
    (screen.options.length > 0
      ? screen.options.filter((option) => option.pick === pending.pick).length > 1
      : screen.pressable.filter((at) => pickOf(screen.lines[at]) === pending.pick).length > 1)
  const arrived =
    pending !== null &&
    (pending.pick === `tab:${screen.tabs?.[active]}` ||
      (standing === pending.pick &&
        (!twins || pending.index === (screen.options.length > 0 ? screen.cursor : screen.cursorLine))))
  const refusal = pending === null ? undefined : notices.find((notice) => notice.seq > pending.seq)?.message
  const moving = pending !== null && !arrived && refusal === undefined
  const target = moving ? pending.index : screen.cursor
  const level = moving ? pending.index : (slider?.current ?? -1)
  const marked = moving ? pending.index : screen.cursorLine
  const tabMoving = moving && pending.pick.startsWith('tab:')
  const tab = tabMoving ? pending.index : active

  useEffect(() => {
    if (arrived || refusal !== undefined) {
      setAsked(null)
      if (refusal !== undefined) setRefused(refusal)
    }
  }, [arrived, refusal])

  useEffect(() => {
    if (asked === null) return
    const timer = setTimeout(() => {
      setAsked(null)
      setRefused(RELAY_PICK_UNCONFIRMED)
    }, PICK_WAIT_MS)
    return () => clearTimeout(timer)
  }, [asked])

  const searching = screen.search && screen.cursor < 0
  const transmit = (key: RelayKeyName) => {
    const sent = useWsStore.getState().relayKey(cardId, key, relay.requested_at)
    if (sent) {
      acted.current = performance.now()
      noteAsk(cardId, ASK_BY_KEY_MS)
    }
    setRefused(sent ? null : OFFLINE_NOTICE)
    return sent
  }
  const hold = useClosingHold(panel, input, {
    rev: relay.rev,
    requestedAt: relay.requested_at,
    fading,
    coarse,
    send: transmit,
  })
  const closes = (key: RelayKeyName) =>
    key === 'enter' ||
    key === 'esc' ||
    (key === 'text:s' && !searching && screen.actions.some((action) => action.key === key))
  const press = (key: RelayKeyName) => {
    if (fading) return
    if (key === 'enter') {
      const now = performance.now()
      if (now - entered.current < DOUBLE_ENTER_MS) return
      entered.current = now
    }
    setAsked(null)
    if (transmit(key) && extended && closes(key)) hold.start()
  }
  const strike = (key: RelayKeyName) => {
    if (!STEERS.has(key) && performance.now() - fresh.current < FRESH_MS) {
      setRefused(TOO_FRESH)
      return
    }
    press(key)
  }
  const pickKey = (line: number, label: string): RelayKeyName => `pick@${screen.offset + line}:${label}`
  const toggles = screen.checkbox
  const againLabel = (toggle: boolean) => `もう一度${coarse ? 'タップで' : '押すと'}${toggle ? '切り替え' : '決定'}`
  const here = (label: string) => `${place}:${label}`
  const arm = (label: string, clicks: number) => {
    setArmed(here(label))
    return clicks === 0 || armed === here(label)
  }
  const decides = (['enter', 'space'] as const).find((key) => screen.actions.some((action) => action.key === key))
  const pick = (index: number, clicks: number) => {
    if (fading || clicks > 1 || (moving && pending.index === index)) return
    const option = screen.options[index]
    const again = arm(option.pick, clicks)
    if (!moving && index === screen.cursor) {
      if (screen.checkbox) {
        if (extended) press('space')
      } else if (again) press('enter')
      return
    }
    if (screen.cursor < 0 && !(searching && extended)) {
      if (searching) press('down')
      else if (again && option.number !== null && option.number <= 9) press(String(option.number) as RelayKeyName)
      return
    }
    ask(
      index,
      option.pick,
      !extended
        ? arrowsBetween(target, index)
        : searching
          ? ['down', pickKey(option.line, option.pick)]
          : [pickKey(option.line, option.pick)],
    )
  }
  const ask = (index: number, label: string, keys: RelayKeyName[]) => {
    const seq = Math.max(0, ...getCardNotices(cardId).map((notice) => notice.seq))
    if (keys.map(transmit).every(Boolean)) {
      setAsked({ index, pick: label, seq, requestedAt: relay.requested_at })
    }
  }
  const pickLevel = (index: number, clicks: number) => {
    if (fading || clicks > 1 || slider === null || index === level) return
    const keys = arrowsBetween(level, index).map((key): RelayKeyName => (key === 'up' ? 'left' : 'right'))
    ask(index, slider.levels[index], keys)
  }
  const pressLine = (at: number, clicks: number) => {
    if (fading || clicks > 1 || (moving && pending.index === at)) return
    const label = pickOf(screen.lines[at])
    const again = arm(label, clicks)
    if (!moving && at === screen.cursorLine) {
      if (decides && again) press(decides)
      return
    }
    ask(at, label, [pickKey(at, label)])
  }
  const pickTab = (index: number, clicks: number) => {
    if (fading || clicks > 1 || index === tab || screen.tabs === null) return
    const keys = arrowsBetween(tab, index).map((key): RelayKeyName => (key === 'up' ? 'left' : 'right'))
    ask(index, `tab:${screen.tabs[index]}`, keys)
  }
  const scroll = (pressed: string) => {
    const container = scroller.current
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
    if (fading || target < 0) return
    const steps = direction === 'up' ? target + 1 : screen.options.length - target
    setAsked(null)
    for (let step = 0; step < steps; step += 1) transmit(direction)
  }

  const { hasKeys, panelProps, inputProps } = useRelayKeyboard(panel, input, {
    coarse,
    extended,
    asked: invited,
    onKey: strike,
    onScroll: scroll,
    rev: relay.rev,
    hold,
  })

  const structured = screen.options.length > 0
  useFollowCursor(
    scroller,
    `${target}:${screen.lines[screen.cursorLine] ?? relay.text}`,
    !extended && !structured && screen.offset === 0,
  )
  useEffect(() => {
    if (placed.current === place) return
    placed.current = place
    if (performance.now() - acted.current > OWN_CHANGE_MS) fresh.current = performance.now()
    if (screen.cursorLine < 0 && scroller.current) scroller.current.scrollTop = 0
  }, [place, screen.cursorLine])
  const rows: PressableRows = {
    lines: new Set(extended ? screen.pressable : []),
    target: marked,
    moving,
    disabled: fading,
    onPress: pressLine,
    hint:
      !moving && decides && armed === here(pickOf(screen.lines[screen.cursorLine] ?? ''))
        ? againLabel(decides === 'space')
        : null,
  }

  const hintOf = (index: number) => {
    if (fading || (toggles && !extended)) return null
    const ready = armed === here(screen.options[index].pick)
    if (index !== target && !(ready && !moving && screen.cursor < 0)) return null
    if (toggles) return coarse ? againLabel(true) : 'Space で切り替え'
    if (ready) return againLabel(false)
    return coarse ? '選択中' : 'Enter で決定'
  }
  const title = screen.title ?? RELAY_TITLE

  return (
    <section
      ref={panel}
      data-testid="screen-relay"
      data-fading={fading}
      data-keys={hasKeys && !coarse}
      tabIndex={-1}
      aria-label={SCREEN_RELAY_STATUS_LABEL}
      className={SHELL}
      {...panelProps}
    >
      <textarea
        ref={input}
        data-testid="relay-input"
        aria-label={`${title}：ターミナルの選択をキーボードで操作する`}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        rows={1}
        tabIndex={-1}
        className="sr-only"
        {...inputProps}
      />
      <Header
        label={SCREEN_RELAY_STATUS_LABEL}
        title={title}
        onClose={onClose}
        aside={
          !coarse && !hasKeys && !fading ? (
            <span data-testid="relay-focus-hint" className="text-muted-foreground text-xs">
              {RELAY_FOCUS_HINT}
            </span>
          ) : null
        }
      />
      <Tabs
        screen={screen}
        styled={styled}
        active={active}
        target={tab}
        moving={tabMoving}
        disabled={fading}
        onPick={tabbing ? pickTab : undefined}
      />
      <div ref={scroller} data-edge-fade-y="" data-testid="relay-body" className="prompt-body relay-body">
        <Note note={note} />
        {screen.history && (
          <details className="shrink-0">
            <summary className="text-muted-foreground cursor-pointer text-xs">前の画面の文字</summary>
            <RelayScreenText screen={screen} styled={styled} start={screen.history.start} end={screen.history.end} />
          </details>
        )}
        <Blocks blocks={screen.before} screen={screen} styled={styled} rows={rows} />
        {slider && (
          <RelayLevels
            slider={slider}
            label={title}
            target={level}
            moving={moving}
            disabled={fading}
            onPick={pickLevel}
          />
        )}
        {structured && (
          <RelayChoices
            screen={screen}
            label={title}
            target={target}
            moving={moving}
            disabled={fading}
            hintOf={hintOf}
            onPick={pick}
            onReveal={reveal}
          />
        )}
        <Blocks blocks={screen.after} screen={screen} styled={styled} rows={rows} />
      </div>
      <div className="prompt-actions flex flex-col gap-2">
        {refused !== null && (
          <p role="alert" data-testid="relay-refused" className="text-xs break-words text-amber-300">
            {refused}
          </p>
        )}
        {fading && <FadingNote />}
        <RelayControls
          screen={screen}
          extended={extended}
          coarse={coarse}
          disabled={fading}
          searching={searching}
          tabbed={tabbing}
          onKey={press}
        />
      </div>
    </section>
  )
}

export function RecordPanel({ text, note, onClose }: { text: string; note?: string; onClose: () => void }) {
  const screen = parseRelayScreen(text)
  const scroller = useRef<HTMLDivElement>(null)
  useFollowCursor(scroller, text, true)
  const whole = {
    ...screen,
    lines: text.split('\n'),
    offset: 0,
    cursorLine: screen.cursorLine < 0 ? -1 : screen.cursorLine + screen.offset,
  }
  return (
    <section data-testid="screen-relay-stopped" aria-label={STOPPED_RECORD_LABEL} className={SHELL}>
      <Header label={STOPPED_RECORD_LABEL} title={STOPPED_TITLE} onClose={onClose} />
      <div ref={scroller} data-edge-fade-y="" className="prompt-body relay-body">
        <Note note={note} />
        <RelayScreenText screen={whole} start={0} end={whole.lines.length} dedent={false} />
      </div>
      <p data-testid="relay-record-note" className="text-muted-foreground text-xs break-words">
        {STOPPED_RECORD_NOTE}
      </p>
    </section>
  )
}
