import { spanStyle } from '@/lib/relayColor'
import type { RelaySpan } from '@/lib/protocol'
import { spansOfLine, type ParsedRelay } from '@/lib/relayScreen'
import { labelOf, pairNameOf, pairValueOf, wordsOf } from './relayWords'

export function dropColumns(spans: readonly RelaySpan[], columns: number): RelaySpan[] {
  let left = columns
  const rest: RelaySpan[] = []
  for (const span of spans) {
    if (left >= span.t.length) {
      left -= span.t.length
      continue
    }
    rest.push(left > 0 ? { ...span, t: span.t.slice(left) } : span)
    left = 0
  }
  return rest
}

export function RelayScreenText({
  screen,
  styled,
  start,
  end,
  dedent = true,
}: {
  screen: ParsedRelay
  styled?: RelaySpan[][] | null
  start: number
  end: number
  dedent?: boolean
}) {
  const rows = screen.lines.slice(start, end)
  const indents = rows.filter((row) => row.trim() !== '').map((row) => row.length - row.trimStart().length)
  const columns = dedent && indents.length > 0 ? Math.min(...indents) : 0
  return (
    <pre data-testid="relay-screen" data-edge-fade="" className="relay-mono">
      {rows.map((row, index) => {
        const at = start + index
        const spans = spansOfLine(screen, styled, at)
        const body = spans
          ? dropColumns(spans, columns).map((span, nth) => (
              <span key={nth} style={spanStyle(span)}>
                {span.t}
              </span>
            ))
          : row.slice(columns)
        const cursor = at === screen.cursorLine
        const line = cursor ? (
          <span data-testid="relay-cursor-line" data-scroll-target="" className="relay-cursor-line">
            {body}
          </span>
        ) : (
          body
        )
        return (
          <span key={at}>
            {index > 0 && '\n'}
            {line}
          </span>
        )
      })}
    </pre>
  )
}

const PAIR = /^(\s*)([^\s:][^:]{0,40}):(\s{2,})(\S.*)$/u

interface Pair {
  name: string
  lines: { at: number; from: number }[]
  spaced: boolean
}

const STATE_MARK = /^(?:[\u25CB\u25CF\u25EF\u2714\u2718\u26A0]\s+)?/u

export function pairsOf(lines: readonly string[]): { pairs: Pair[]; rest: number } | null {
  const pairs: Pair[] = []
  let column = -1
  let gap = false
  let rest = 0
  for (const [at, line] of lines.entries()) {
    if (line.trim() === '') {
      gap = pairs.length > 0
      continue
    }
    const found = PAIR.exec(line)
    const from = found ? line.length - found[4].length : line.length - line.trimStart().length
    if (column < 0) column = from
    if (from !== column || (!found && (pairs.length === 0 || gap))) break
    if (found) pairs.push({ name: found[2], lines: [{ at, from: from + STATE_MARK.exec(found[4])![0].length }], spaced: gap })
    else pairs[pairs.length - 1].lines.push({ at, from })
    gap = false
    rest = at + 1
  }
  return pairs.length >= 3 ? { pairs, rest } : null
}

function Spans({ screen, styled, at, from }: { screen: ParsedRelay; styled?: RelaySpan[][] | null; at: number; from: number }) {
  const spans = spansOfLine(screen, styled, at)
  if (!spans) return screen.lines[at].slice(from)
  return dropColumns(spans, from).map((span, index) => (
    <span key={index} style={spanStyle(span)}>
      {span.t}
    </span>
  ))
}

export function RelayNotes({
  screen,
  styled,
  start,
  end,
}: {
  screen: ParsedRelay
  styled?: RelaySpan[][] | null
  start: number
  end: number
}) {
  const filled = screen.lines.slice(start, end).flatMap((line, index) => (line.trim() === '' ? [] : [start + index]))
  if (filled.length === 0) return null
  const words = (at: number) => {
    const text = screen.lines[at].trim()
    const said = wordsOf(text)
    return said === text ? null : said
  }
  return (
    <div data-testid="relay-notes" className="decision-plane relay-notes">
      {filled.map((at) => (
        <p key={at} data-spaced={at > filled[0] && screen.lines[at - 1].trim() === ''}>
          {words(at) ?? (
            <Spans screen={screen} styled={styled} at={at} from={screen.lines[at].length - screen.lines[at].trimStart().length} />
          )}
        </p>
      ))}
    </div>
  )
}

const SHAPED = /\S {2,}\S|^\s*\d+\s|[\u2500-\u259F]/u

export function isPlainText(lines: readonly string[]): boolean {
  const filled = lines.filter((line) => line.trim() !== '')
  const indents = filled.map((line) => line.length - line.trimStart().length)
  return filled.length > 0 && Math.max(...indents) - Math.min(...indents) <= 2 && !filled.some((line) => SHAPED.test(line.trim()))
}

export function qrOf(lines: readonly string[]): string[] | null {
  const filled = lines.filter((line) => line.trim() !== '')
  if (filled.length < 10 || !filled.every((line) => /^[ \u2580\u2584\u2588]+$/u.test(line))) return null
  const from = Math.min(...filled.map((line) => line.length - line.trimStart().length))
  return filled.map((line) => line.slice(from).trimEnd())
}

const QUIET = 4

export function RelayQr({ rows }: { rows: readonly string[] }) {
  const size = Math.max(rows.length * 2, ...rows.map((row) => row.length))
  const path = rows
    .flatMap((row, y) =>
      [...row].map((mark, x) => {
        const top = mark === '\u2584' ? 1 : 0
        const height = mark === '\u2588' ? 2 : 1
        return mark === ' ' ? '' : `M${x + QUIET} ${y * 2 + top + QUIET}h1v${height}h-1z`
      }),
    )
    .join('')
  return (
    <svg
      data-testid="relay-qr"
      role="img"
      aria-label="QR コード"
      viewBox={`0 0 ${size + QUIET * 2} ${size + QUIET * 2}`}
      shapeRendering="crispEdges"
      className="relay-qr"
    >
      <path d={path} />
    </svg>
  )
}

function PairName({ name }: { name: string }) {
  const { name: shown, badge, note } = labelOf(pairNameOf(name))
  const extra = badge ?? note
  return (
    <dt>
      {shown}
      {extra && <span className="relay-pair-extra">{extra}</span>}
    </dt>
  )
}

function PairValue({
  name,
  screen,
  styled,
  at,
  from,
}: {
  name: string
  screen: ParsedRelay
  styled?: RelaySpan[][] | null
  at: number
  from: number
}) {
  const text = screen.lines[at].slice(from).trimEnd()
  const said = pairValueOf(name, text)
  if (said === text) return <Spans screen={screen} styled={styled} at={at} from={from} />
  const spans = spansOfLine(screen, styled, at)
  const last = spans && dropColumns(spans, from).findLast((span) => span.t.trim() !== '')
  return <span style={last ? spanStyle(last) : undefined}>{said}</span>
}

export function RelayPairs({
  pairs,
  screen,
  styled,
  start,
}: {
  pairs: readonly Pair[]
  screen: ParsedRelay
  styled?: RelaySpan[][] | null
  start: number
}) {
  return (
    <dl data-testid="relay-pairs" className="decision-plane decision-kv relay-pairs">
      {pairs.map((pair) => (
        <div key={pair.lines[0].at} className="contents" data-spaced={pair.spaced}>
          <PairName name={pair.name} />
          <dd>
            {pair.lines.map(({ at, from }, nth) => (
              <span key={at}>
                {nth > 0 && ' '}
                {pair.lines.length === 1 ? (
                  <PairValue name={pair.name} screen={screen} styled={styled} at={start + at} from={from} />
                ) : (
                  <Spans screen={screen} styled={styled} at={start + at} from={from} />
                )}
              </span>
            ))}
          </dd>
        </div>
      ))}
    </dl>
  )
}

const STATUS_FIELD = /^\s*Status:/u

export function RelayTaskDetail({
  screen,
  styled,
  start,
  end,
}: {
  screen: ParsedRelay
  styled?: RelaySpan[][] | null
  start: number
  end: number
}) {
  const lines = screen.lines
  const status = start + lines.slice(start, end).findIndex((line) => STATUS_FIELD.test(line))
  const heading = lines.findIndex(
    (line, at) => at > status && at < end && lines[at - 1].trim() === '' && /^\s*(?:Output|No output yet)\s*$/u.test(line),
  )
  const indent = lines[status].length - lines[status].trimStart().length
  const fields: { name: string; at: number; from: number; rows: string[] }[] = []
  for (let at = status; at < (heading < 0 ? end : heading); at += 1) {
    const found = PAIR.exec(lines[at])
    if (found && found[1].length === indent) {
      const from = lines[at].length - found[4].length
      fields.push({ name: found[2], at, from, rows: [found[4]] })
      continue
    }
    const last = fields[fields.length - 1]
    last.rows.push(lines[at].slice(Math.min(lines[at].length - lines[at].trimStart().length, last.from)))
  }
  let outputFrom = heading < 0 ? end : lines[heading].trim() === 'Output' ? heading + 1 : heading
  let outputTo = end
  while (outputFrom < outputTo && lines[outputFrom].trim() === '') outputFrom += 1
  while (outputTo > outputFrom && lines[outputTo - 1].trim() === '') outputTo -= 1
  const head = lines.slice(start, status)
  return (
    <>
      {!head.every((line) => /^(?:shell)?$/u.test(line.trim())) && (
        <RelayNotes screen={screen} styled={styled} start={start} end={status} />
      )}
      <dl data-testid="relay-pairs" className="decision-plane decision-kv relay-pairs">
        {fields.map((field) => (
          <div key={field.at} className="contents">
            <PairName name={field.name} />
            <dd>
              {field.name === 'Command' ? (
                <pre data-testid="relay-command" data-edge-fade="" className="relay-mono">
                  {field.rows.join('\n').trimEnd()}
                </pre>
              ) : (
                <PairValue name={field.name} screen={screen} styled={styled} at={field.at} from={field.from} />
              )}
            </dd>
          </div>
        ))}
      </dl>
      {heading >= 0 && lines[heading].trim() === 'Output' && <p className="decision-note">出力</p>}
      {outputTo - outputFrom === 1 && lines[outputFrom].trim() === 'No output yet' ? (
        <p className="decision-note">{wordsOf('No output yet')}</p>
      ) : (
        outputFrom < outputTo && <RelayScreenText screen={screen} styled={styled} start={outputFrom} end={outputTo} />
      )}
    </>
  )
}
