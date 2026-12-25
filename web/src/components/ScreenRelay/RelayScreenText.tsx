import { spanStyle } from '@/lib/relayColor'
import type { RelaySpan } from '@/lib/protocol'
import { spansOfLine, type ParsedRelay } from '@/lib/relayScreen'
import { labelOf } from './relayWords'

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
    if (found) pairs.push({ name: found[2], lines: [{ at, from }], spaced: gap })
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
  return (
    <div data-testid="relay-notes" className="decision-plane relay-notes">
      {filled.map((at) => (
        <p key={at}>
          <Spans screen={screen} styled={styled} at={at} from={screen.lines[at].length - screen.lines[at].trimStart().length} />
        </p>
      ))}
    </div>
  )
}

function PairName({ name }: { name: string }) {
  const { name: shown, badge, note } = labelOf(name)
  const extra = badge ?? note
  return (
    <dt>
      {shown}
      {extra && <span className="relay-pair-extra">{extra}</span>}
    </dt>
  )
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
                <Spans screen={screen} styled={styled} at={start + at} from={from} />
              </span>
            ))}
          </dd>
        </div>
      ))}
    </dl>
  )
}
