import { spanStyle } from '@/lib/relayColor'
import type { RelaySpan } from '@/lib/protocol'
import { spansOfLine, type ParsedRelay } from '@/lib/relayScreen'

function dropColumns(spans: readonly RelaySpan[], columns: number): RelaySpan[] {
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

export interface PressableRows {
  lines: ReadonlySet<number>
  target: number
  moving: boolean
  disabled: boolean
  hint: string | null
  onPress: (at: number, clicks: number) => void
}

export function RelayScreenText({
  screen,
  styled,
  start,
  end,
  dedent = true,
  rows: press,
}: {
  screen: ParsedRelay
  styled?: RelaySpan[][] | null
  start: number
  end: number
  dedent?: boolean
  rows?: PressableRows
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
        const typing = press !== undefined && row.includes('⌕')
        const pending = press !== undefined && press.moving && press.target === at
        return (
          <span key={at}>
            {index > 0 && '\n'}
            {typing || press?.lines.has(at) ? (
              <button
                type="button"
                tabIndex={-1}
                data-testid={typing ? 'relay-search' : 'relay-line'}
                data-typing={typing ? '' : undefined}
                data-pending={pending}
                disabled={press!.disabled}
                onClick={typing ? undefined : (event) => press!.onPress(at, event.detail)}
                className="relay-line"
              >
                {line}
                {cursor && press!.hint !== null && !typing && (
                  <span data-testid="relay-line-hint" className="relay-confirm relay-line-hint">
                    {press!.hint}
                  </span>
                )}
              </button>
            ) : (
              line
            )}
          </span>
        )
      })}
    </pre>
  )
}
