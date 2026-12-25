import { Fragment } from 'react'
import { DiffSurface, type DiffLine } from '@/components/DecisionCard/CodeSurface'
import type { RelaySpan } from '@/lib/protocol'
import type { ParsedRelay, RelayBlock } from '@/lib/relayScreen'
import { RelayNotes, RelayPairs, RelayScreenText, pairsOf } from './RelayScreenText'
import { labelOf, wordsOf, type Label } from './relayWords'

export interface LineRows {
  lines: ReadonlySet<number>
  target: number
  pending: number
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

function indentOf(line: string): number {
  return line.length - line.trimStart().length
}

function follows(next: string, first: string, said: string): boolean {
  const line = next.replace(SIDES, '')
  if (line.trim() === '' || CURSOR_MARK.test(line) || /\S\s{2,}\S/u.test(line.trim())) return false
  return indentOf(line) > indentOf(first) || (indentOf(line) === indentOf(first) && !/[.。!?！？]$/u.test(said))
}

function valueWordsOf(value: string): string {
  if (value === 'on') return 'オン'
  if (value === 'off') return 'オフ'
  return wordsOf(value.replace(/^Ask each time\b/u, '毎回聞く'))
}

function cellsOf(line: string): [Label, Label] {
  const [name, ...rest] = line.replace(CURSOR_MARK, '').trim().split(/\s{2,}/u)
  const earlier = /^Earlier in this session \((\d+)\)$/u.exec(name)
  if (earlier) return [{ name: 'この会話の前の作業', badge: earlier[1] }, { name: '' }]
  return [labelOf(wordsOf(name)), labelOf(rest.map(valueWordsOf).join(' '))]
}

const SERVER = /^([\u2718\u2714\u25EF\u26A0])\s+(.*)$/u

function serverOf(glyph: string, value: string): { state: 'up' | 'down' | 'signin' | 'own'; words: string } {
  if (glyph === '\u2718') return { state: 'down', words: 'つながりません' }
  if (glyph === '\u26A0') return { state: 'signin', words: 'サインインが要る' }
  if (glyph === '\u25EF') return { state: 'own', words: value === '' ? 'エージェント専用' : value }
  return { state: 'up', words: value === '' ? 'つながっています' : value }
}

function Cells({ line, servers }: { line: string; servers: boolean }) {
  const [name, value] = cellsOf(line)
  const server = servers ? SERVER.exec(name.name) : null
  const status = server ? serverOf(server[1], value.name) : null
  const badge = name.badge ?? value.badge
  const note = [name.note, value.note].filter(Boolean).join('・')
  return (
    <>
      <span className="relay-cell">{server ? server[2] : name.name}</span>
      {status ? (
        <span className="relay-value" data-state={status.state}>
          {status.words}
        </span>
      ) : (
        value.name !== '' && <span className="relay-value">{value.name}</span>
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
  const servers = screen.title === 'MCP servers'
  let gap = false
  for (let at = start; at < end; at += 1) {
    const raw = screen.lines[at].replace(SIDES, '')
    if (BORDER.test(raw)) {
      gap = shown.length > 0
      continue
    }
    const text = raw.trim()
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
    const body = cursor ? (
      <span data-testid="relay-cursor-line" className="relay-cursor-line">
        <Cells line={raw} servers={servers} />
      </span>
    ) : (
      <Cells line={raw} servers={servers} />
    )
    if (rows.lines.has(at)) {
      shown.push(
        <button
          key={at}
          type="button"
          tabIndex={-1}
          data-testid="relay-line"
          data-on={on}
          data-pending={at === rows.pending}
          data-scroll-target={on ? '' : undefined}
          disabled={rows.disabled}
          onClick={(event) => rows.onPress(at, event.detail)}
          className={`relay-line${spaced}`}
        >
          {body}
          {on && rows.hint !== null && (
            <span data-testid="relay-line-hint" className="relay-confirm">
              {rows.hint}
            </span>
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
    const lines = screen.lines.slice(block.start, block.end)
    const listed = lines.some(
      (line, at) => rows.lines.has(block.start + at) || CURSOR_MARK.test(line) || line.includes('⌕'),
    )
    if (listed) return <ListBlock key={index} screen={screen} start={block.start} end={block.end} rows={rows} />
    const diff = diffOf(lines)
    if (diff) return <DiffSurface key={index} lines={diff} lang={null} testId="relay-screen" />
    const table = pairsOf(lines)
    if (table) {
      return (
        <Fragment key={index}>
          <RelayPairs pairs={table.pairs} screen={screen} styled={styled} start={block.start} />
          <RelayNotes screen={screen} styled={styled} start={block.start + table.rest} end={block.end} />
        </Fragment>
      )
    }
    return <RelayScreenText key={index} screen={screen} styled={styled} start={block.start} end={block.end} />
  })
}
