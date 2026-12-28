import { Fragment } from 'react'
import { DiffSurface, type DiffLine } from '@/components/DecisionCard/CodeSurface'
import { RunningRing } from '@/components/ui/RunningRing'
import type { RelaySpan } from '@/lib/protocol'
import { CHECKED, spansOfLine, UNCHECKED, type ParsedRelay, type RelayBlock } from '@/lib/relayScreen'
import { RelayNotes, RelayPairs, RelayQr, RelayScreenText, RelayTaskDetail, isPlainText, pairsOf, qrOf } from './RelayScreenText'
import {
  isSettings,
  isTaskDetail,
  labelOf,
  settingNameOf,
  settingValueOf,
  sourceWordsOf,
  stateWordsOf,
  wordsOf,
  type Label,
} from './relayWords'

export interface LineRows {
  lines: ReadonlySet<number>
  target: number
  pending: number
  sending: number
  disabled: boolean
  hint: string | null
  onPress: (at: number, clicks: number) => void
  onSearch: (() => void) | null
}

const CURSOR_MARK = /^\s*[❯›\u25B6]\s*/u
const BORDER = /^[\s╭╮╰╯─┌┐└┘│]*$/u
const SIDES = /^\s*│\s?|\s?│\s*$/gu
const RULE = /[─━▔▁╌]{3,}/gu
const SEARCH_HINT = /^(type to search|Search\b.*…)$/iu
const DIFF_ROW = /^\s*(\d+)(?:\s([ +-])(.*))?$/u

const RUNNING = /\S\s{2,}running(?= · |$)/u
const TASK = /\S\s{2,}(?:running|completed|done|failed|killed|stopped)(?= · |$)/u
const TASK_MARK = /^[●✔✘✗✖]\s+/u
const COLUMNS = /\S\s{2,}\S/u

function textStartOf(line: string): number {
  return /^\s*(?:[❯›\u25B6]\s+)?/u.exec(line)![0].length
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length
}

function follows(next: string, first: string, said: string): boolean {
  const line = next.replace(SIDES, '')
  if (line.trim() === '' || CURSOR_MARK.test(line) || /\S\s{2,}\S/u.test(line.trim())) return false
  return indentOf(line) > indentOf(first) || (indentOf(line) === indentOf(first) && !/[.。!?！？]$/u.test(said))
}

function detailOf(next: string, row: string): boolean {
  const line = next.replace(SIDES, '')
  return line.trim() !== '' && !CURSOR_MARK.test(line) && !COLUMNS.test(line.trim()) && indentOf(line) > textStartOf(row)
}

function valueWordsOf(value: string): string {
  if (value === 'on') return 'オン'
  if (value === 'off') return 'オフ'
  return wordsOf(value.replace(/^Ask each time\b/u, '毎回聞く'))
}

const SOURCED = /^\[([^\]\s][^\]]+)\]\s+(\S.*)$/u
const ANY_TOOL = /^\*(?= · |$)/u
const PLAIN_COMMAND = /(?:^| · )command$/u


function cellsOf(line: string, userNamed: boolean): [Label, Label] {
  const marked = line.replace(CURSOR_MARK, '').trim()
  if (CHECKED.test(marked)) {
    const [name, value] = cellsOf(marked.replace(CHECKED, ''), userNamed)
    return [{ ...name, badge: '選択中' }, value]
  }
  const text = marked.replace(UNCHECKED, '')
  const sourced = SOURCED.exec(text)
  if (sourced) {
    const [command, ...where] = sourced[2].split(/\s{2,}/u)
    const when = where.join(' ').replace(PLAIN_COMMAND, '').replace(ANY_TOOL, 'すべての道具')
    return [{ name: command, badge: sourceWordsOf(sourced[1]) }, { name: when }]
  }
  const [name, ...rest] = text.split(/\s{2,}/u)
  const earlier = /^Earlier in this session \((\d+)\)$/u.exec(name)
  if (earlier) return [{ name: 'この会話の前の作業', badge: earlier[1] }, { name: '' }]
  if (TASK.test(line.trimEnd())) {
    const values = rest.map((value) => stateWordsOf(value.replace(/ \((\w+)\)$/u, ' $1')))
    return [{ name }, labelOf(values.map(valueWordsOf).join(' '))]
  }
  return [userNamed ? { name } : labelOf(wordsOf(name)), labelOf(rest.map(valueWordsOf).join(' '))]
}

const SERVER = /^([\u2718\u2714\u25EF\u26A0])\s+(.*)$/u

function serverOf(glyph: string, value: string): { state: 'up' | 'down' | 'signin' | 'own'; words: string } {
  if (glyph === '\u2718') return { state: 'down', words: 'つながりません' }
  if (glyph === '\u26A0') return { state: 'signin', words: 'サインインが要る' }
  if (glyph === '\u25EF') return { state: 'own', words: value === '' ? 'エージェント専用' : value }
  return { state: 'up', words: value === '' ? 'つながっています' : value }
}

type Marked = 'servers' | 'skills' | 'plugins' | 'settings' | null

function settingCells(line: string): [Label, Label] {
  const [name, ...rest] = line.replace(CURSOR_MARK, '').trim().split(/\s{2,}/u)
  return [{ name: settingNameOf(name) }, settingValueOf(rest.join(' '))]
}

function originalOf(line: string): string | undefined {
  const name = line.replace(CURSOR_MARK, '').trim().split(/\s{2,}/u)[0]
  return settingNameOf(name) === name ? undefined : name
}

function Cells({ line, marked, detail }: { line: string; marked: Marked; detail: string }) {
  const [name, value] = marked === 'settings' ? settingCells(line) : cellsOf(line, marked !== null)
  const running = RUNNING.test(line.trimEnd())
  const task = TASK.test(line.trimEnd())
  const server = marked === 'servers' || marked === 'skills' ? SERVER.exec(name.name) : null
  const status = server && marked === 'servers' ? serverOf(server[1], value.name) : null
  const off = server !== null && marked === 'skills' && server[1] !== '\u2714'
  const badge = off ? 'オフ' : (name.badge ?? value.badge)
  const note = [name.note, value.note, detail].filter(Boolean).join('・')
  return (
    <>
      <span className="relay-cell">{server ? server[2] : task ? name.name.replace(TASK_MARK, '') : name.name}</span>
      {status ? (
        <span className="relay-value" data-state={status.state}>
          {status.words}
        </span>
      ) : (
        value.name !== '' && (
          <span className="relay-value">
            {running && <RunningRing className="mr-1.5 align-[-0.1em]" />}
            {value.name}
          </span>
        )
      )}
      {badge && <span className="relay-badge">{badge}</span>}
      {note !== '' && <span className="relay-note">{note}</span>}
    </>
  )
}

function ListBlock({
  screen,
  start,
  end,
  rows,
}: {
  screen: ParsedRelay
  start: number
  end: number
  rows: LineRows
}) {
  const shown: React.ReactNode[] = []
  const marked: Marked =
    screen.title === 'MCP servers'
      ? 'servers'
      : screen.title === 'Skills'
        ? 'skills'
        : screen.title === 'Plugins'
          ? 'plugins'
          : isSettings(screen)
            ? 'settings'
            : null
  let gap = false
  for (let at = start; at < end; at += 1) {
    const raw = screen.lines[at].replace(SIDES, '')
    if (BORDER.test(raw)) {
      gap = shown.length > 0
      continue
    }
    const text = raw.trim()
    const line = at
    const on = at === rows.target
    const cursor = at === screen.cursorLine
    const spaced = gap ? ' relay-gap' : ''
    gap = false
    if (text.includes('⌕')) {
      const asked = text.replace(/^.*⌕\s*/u, '')
      const scope: string[] = []
      while (at + 1 < end && screen.lines[at + 1].trim() !== '' && indentOf(screen.lines[at + 1]) > indentOf(screen.lines[at])) {
        scope.push(screen.lines[(at += 1)].replace(SIDES, '').trim())
      }
      shown.push(
        <button
          key={at}
          type="button"
          tabIndex={-1}
          data-testid="relay-search"
          data-typing=""
          data-live={rows.onSearch === null}
          data-key={rows.onSearch ? 'text:/' : undefined}
          disabled={rows.disabled}
          onClick={rows.onSearch ?? undefined}
          className={`relay-search${spaced}`}
        >
          {asked === '' || SEARCH_HINT.test(asked) ? (
            <span className="relay-search-hint">{wordsOf(asked || 'type to search')}</span>
          ) : (
            <span className="relay-search-typed">{asked}</span>
          )}
          {scope.length > 0 && <span className="relay-search-scope">{scope.join(' ')}</span>}
          {rows.onSearch && (
            <kbd aria-hidden className="decision-kbd">
              /
            </kbd>
          )}
        </button>,
      )
      continue
    }
    const described: string[] = []
    const row = rows.lines.has(at)
    while (row && at + 1 < end && detailOf(screen.lines[at + 1], raw) && !rows.lines.has(at + 1)) {
      described.push(screen.lines[(at += 1)].replace(SIDES, '').trim())
    }
    const detail = marked === 'skills' || marked === 'plugins' ? described.join(' ') : wordsOf(described.join(' '))
    const body = cursor ? (
      <span data-testid="relay-cursor-line" className="relay-cursor-line">
        <Cells line={raw} marked={marked} detail={detail} />
      </span>
    ) : (
      <Cells line={raw} marked={marked} detail={detail} />
    )
    if (row) {
      shown.push(
        <button
          key={line}
          type="button"
          tabIndex={-1}
          data-testid="relay-line"
          data-on={on}
          data-pending={line === rows.pending || line === rows.sending}
          data-scroll-target={on ? '' : undefined}
          title={marked === 'settings' ? originalOf(raw) : undefined}
          disabled={rows.disabled}
          onClick={(event) => rows.onPress(line, event.detail)}
          className={`relay-line${spaced}`}
        >
          {body}
          {line === rows.sending ? (
            <span data-testid="relay-pending" className="relay-confirm">
              送っています
            </span>
          ) : (
            on &&
            rows.hint !== null && (
              <span data-testid="relay-line-hint" className="relay-confirm">
                {rows.hint}
              </span>
            )
          )}
        </button>,
      )
    } else if (CURSOR_MARK.test(raw) || /\S\s{2,}\S/u.test(text)) {
      shown.push(
        <div key={at} data-on={on} data-scroll-target={on ? '' : undefined} className={`relay-line relay-still${spaced}`}>
          {body}
        </div>,
      )
    } else {
      const warn = text.startsWith('\u26A0')
      const words = [text]
      while (warn && at + 1 < end && follows(screen.lines[at + 1], raw, words[words.length - 1]) && !rows.lines.has(at + 1)) {
        words.push(screen.lines[(at += 1)].replace(SIDES, '').trim())
      }
      shown.push(
        <p key={at} data-warn={warn || undefined} className={`relay-label${spaced}`}>
          {wordsOf(words.join(' '))}
        </p>,
      )
    }
  }
  return (
    <div data-testid="relay-screen" className="relay-lines">
      {shown}
    </div>
  )
}

function diffOf(lines: string[]): DiffLine[] | null {
  const filled = lines.filter((line) => line.trim() !== '')
  if (filled.length === 0 || !filled.every((line) => DIFF_ROW.test(line))) return null
  if (!filled.some((line) => /^\s*\d+\s[+-]/u.test(line))) return null
  return filled.map((line) => {
    const [, number, mark, text] = DIFF_ROW.exec(line)!
    return { number: Number(number), mark: (mark ?? ' ') as DiffLine['mark'], text: text ?? '' }
  })
}

function EntryBlock({
  screen,
  styled,
  start,
  end,
  rows,
}: {
  screen: ParsedRelay
  styled?: RelaySpan[][] | null
  start: number
  end: number
  rows: LineRows
}) {
  const paragraphs: string[][] = [[]]
  for (const line of screen.lines.slice(start, screen.entry)) {
    if (line.trim() === '') paragraphs.push([])
    else paragraphs[paragraphs.length - 1].push(line.trim())
  }
  const label = wordsOf(paragraphs.pop()!.join(' '))
  const value = screen.lines[screen.entry].replace(/^\s*>\s?/u, '')
  const spans = spansOfLine(screen, styled, screen.entry)?.filter((span) => span.t.trim() !== '' && span.t.trim() !== '>')
  const example = spans !== undefined && spans.length > 0 && spans.every((span) => span.d === true)
  const typed = example ? '' : value.trimEnd()
  const rest = screen.lines.slice(screen.entry + 1, end).some((line) => line.trim() !== '')
  return (
    <>
      {paragraphs
        .filter((lines) => lines.length > 0)
        .map((lines) => (
          <p key={lines[0]} data-testid="relay-prose" className="decision-note">
            {wordsOf(lines.join(' '))}
          </p>
        ))}
      <div className="relay-entry">
        {label !== '' && <span className="relay-entry-label">{label}</span>}
        <button
          type="button"
          tabIndex={-1}
          data-testid="relay-entry"
          data-typing=""
          data-live
          disabled={rows.disabled}
          className="relay-search"
        >
          <span className={typed === '' ? 'relay-search-hint' : 'relay-search-typed'}>
            {typed !== '' ? typed : example ? `例：${value.trim().replace(/^e\.g\.,\s*/u, '').replace(/ or /gu, ' か ')}` : ''}
          </span>
        </button>
      </div>
      {rest && (
        <RelayBlocks
          blocks={[{ kind: 'mono', start: screen.entry + 1, end }]}
          screen={{ ...screen, entry: -1 }}
          styled={styled}
          rows={rows}
        />
      )}
    </>
  )
}

function leadOf(lines: readonly string[]): number {
  const blank = lines.findIndex((line, at) => at > 0 && line.trim() === '')
  if (blank < 0 || !isPlainText(lines.slice(0, blank)) || pairsOf(lines) !== null) return 0
  return pairsOf(lines.slice(blank + 1)) === null ? 0 : blank + 1
}

function kindOnly(lines: readonly string[]): boolean {
  return lines.every((line) => /^(?:shell)?$/u.test(line.trim()))
}

export function RelayBlocks({
  blocks,
  screen,
  styled,
  rows,
}: {
  blocks: RelayBlock[]
  screen: ParsedRelay
  styled?: RelaySpan[][] | null
  rows: LineRows
}) {
  return blocks.map((block, index) => {
    if (block.kind === 'prose') {
      const text = block.text.replace(RULE, '').trim()
      return text === '' ? null : (
        <p key={index} data-testid="relay-prose" className="decision-note">
          {wordsOf(text)}
        </p>
      )
    }
    if (screen.entry >= block.start && screen.entry < block.end) {
      return <EntryBlock key={index} screen={screen} styled={styled} start={block.start} end={block.end} rows={rows} />
    }
    const lines = screen.lines.slice(block.start, block.end)
    const listed = lines.some(
      (line, at) => rows.lines.has(block.start + at) || CURSOR_MARK.test(line) || line.includes('⌕'),
    )
    if (listed) return <ListBlock key={index} screen={screen} start={block.start} end={block.end} rows={rows} />
    const diff = diffOf(lines)
    if (diff) return <DiffSurface key={index} lines={diff} lang={null} testId="relay-screen" />
    const qr = qrOf(lines)
    if (qr) return <RelayQr key={index} rows={qr} />
    if (isTaskDetail(screen) && lines.some((line) => /^\s*Status:/u.test(line))) {
      return <RelayTaskDetail key={index} screen={screen} styled={styled} start={block.start} end={block.end} />
    }
    const lead = leadOf(lines)
    const table = pairsOf(lines.slice(lead))
    if (table) {
      const from = block.start + lead
      return (
        <Fragment key={index}>
          {lead > 0 && !kindOnly(lines.slice(0, lead)) && <RelayNotes screen={screen} styled={styled} start={block.start} end={from} />}
          <RelayPairs pairs={table.pairs} screen={screen} styled={styled} start={from} />
          <RelayNotes screen={screen} styled={styled} start={from + table.rest} end={block.end} />
        </Fragment>
      )
    }
    if (isPlainText(lines)) {
      return <RelayNotes key={index} screen={screen} styled={styled} start={block.start} end={block.end} />
    }
    return <RelayScreenText key={index} screen={screen} styled={styled} start={block.start} end={block.end} />
  })
}
