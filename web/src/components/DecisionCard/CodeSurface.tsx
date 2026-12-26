import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { TokenNode } from 'react-diff-view'
import { copyToClipboard } from '@/lib/clipboard'
import { tokenizeCode } from '@/lib/highlight'
import { refocusCard } from './refocus'

const LINE_PX = 20
const SHOWN_ROWS = 10
const SPARE_ROWS = 3

export type DiffLine = { mark: ' ' | '+' | '-'; number: number | null; text: string }

function styleOf(value: unknown): CSSProperties | undefined {
  if (typeof value !== 'string') return undefined
  const style: Record<string, string> = {}
  for (const part of value.split(';')) {
    const at = part.indexOf(':')
    if (at < 0) continue
    const name = part.slice(0, at).trim().replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
    style[name] = part.slice(at + 1).trim()
  }
  return style
}

function renderTokens(nodes: readonly TokenNode[]): ReactNode {
  return nodes.map((node, index) => {
    if (node.type === 'text') return String(node.value ?? '')
    const properties = node.properties as { style?: unknown } | undefined
    return (
      <span key={index} style={styleOf(properties?.style)}>
        {renderTokens((node.children ?? []) as TokenNode[])}
      </span>
    )
  })
}

const HEAD_LINES = 40
const BLOCK_LINES = 150
const FIRST_STEP_LINES = 1
const STEP_LINES = 20
const SLICE_MS = 40

function blocksOf<T>(lines: readonly T[]): T[][] {
  const blocks = [lines.slice(0, HEAD_LINES)]
  for (let at = HEAD_LINES; at < lines.length; at += BLOCK_LINES) blocks.push(lines.slice(at, at + BLOCK_LINES))
  return blocks
}

function breathe(): Promise<void> {
  return new Promise((done) => requestAnimationFrame(() => setTimeout(done, 0)))
}

function useTokens(text: string, lang: string | null, wanted: number): TokenNode[][] {
  const source = useMemo(() => text.replace(/\r\n?/g, '\n').split('\n'), [text])
  const [done, setDone] = useState<{ source: string[]; lang: string; lines: TokenNode[][]; state: unknown } | null>(null)
  const current = done !== null && done.source === source && done.lang === lang ? done : null
  useEffect(() => {
    const goal = Math.min(wanted, source.length)
    const from = current?.lines.length ?? 0
    if (lang === null || from >= goal) return
    let alive = true
    void (async () => {
      if (from > 0) await breathe()
      let lines = current?.lines ?? []
      let state = current?.state
      const began = performance.now()
      do {
        if (!alive) return
        const step = source.slice(lines.length, lines.length + (lines.length < HEAD_LINES ? FIRST_STEP_LINES : STEP_LINES))
        const result = await tokenizeCode(step.join('\n'), lang, state)
        if (!result) return
        lines = lines.concat(step.map((_, index) => result.lines[index] ?? []))
        state = result.state
      } while (lines.length < goal && performance.now() - began < SLICE_MS)
      if (alive) setDone({ source, lang, lines, state })
    })()
    return () => {
      alive = false
    }
  }, [source, lang, wanted, current])
  return current?.lines ?? NO_TOKENS
}

const NO_TOKENS: TokenNode[][] = []

function linesOfText(text: string): string[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function Surface({
  count,
  copy,
  testId,
  diff = false,
  expanded,
  onExpand,
  children,
}: {
  count: number
  copy: string
  testId?: string
  diff?: boolean
  expanded: boolean
  onExpand: () => void
  children: ReactNode
}) {
  const lines = useRef<HTMLDivElement>(null)
  const [rows, setRows] = useState(count)
  const [copied, setCopied] = useState<'idle' | 'done' | 'failed'>('idle')

  useLayoutEffect(() => {
    const element = lines.current
    if (!element || expanded || count > HEAD_LINES) return
    const measure = () => setRows(element.scrollHeight > 0 ? Math.round(element.scrollHeight / LINE_PX) : count)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [count, expanded])

  useEffect(() => {
    if (copied === 'idle') return
    const timer = setTimeout(() => setCopied('idle'), 1600)
    return () => clearTimeout(timer)
  }, [copied])

  const total = count > HEAD_LINES ? count : rows
  const clipped = !expanded && total > SHOWN_ROWS + SPARE_ROWS

  return (
    <div className="decision-code" data-diff={diff}>
      <div
        className="decision-code-clip"
        data-clipped={clipped}
        style={clipped ? { maxHeight: SHOWN_ROWS * LINE_PX } : undefined}
      >
        <div ref={lines} className="decision-code-lines" data-testid={testId}>
          {children}
        </div>
      </div>
      <button
        type="button"
        data-testid="code-copy"
        className="decision-chip decision-copy"
        onClick={(event) => {
          refocusCard(event)
          void copyToClipboard(copy).then((ok) => {
            setCopied(ok ? 'done' : 'failed')
            if (!ok) onExpand()
          })
        }}
      >
        {copied === 'done' ? 'コピーしました' : copied === 'failed' ? 'コピーできません' : 'コピー'}
      </button>
      {clipped && (
        <button
          type="button"
          data-testid="code-all"
          className="decision-chip decision-all"
          onClick={(event) => {
            refocusCard(event, true)
            onExpand()
          }}
        >
          全部見る　{total}行
        </button>
      )}
    </div>
  )
}

interface ChunkProps<T> {
  rows: T[]
  tokens: (TokenNode[] | undefined)[]
  start: number
  total: number
  far: boolean
}

function chunkStyle(rows: number): CSSProperties {
  return { '--rows': rows } as CSSProperties
}

function sameChunk<T>(same: (a: T, b: T) => boolean) {
  return (a: ChunkProps<T>, b: ChunkProps<T>) =>
    a.start === b.start &&
    a.total === b.total &&
    a.far === b.far &&
    a.rows.length === b.rows.length &&
    a.rows.every((row, index) => same(row, b.rows[index])) &&
    a.tokens.every((tokens, index) => tokens === b.tokens[index])
}

const CodeChunk = memo(function CodeChunk({ rows, tokens, start, total, far }: ChunkProps<string>) {
  return (
    <span className="decision-code-chunk" data-far={far} style={chunkStyle(rows.length)}>
      {rows.map((text, at) => (
        <span key={at} className="decision-code-row">
          <span className="decision-code-line">
            {start + at === 0 && <span aria-hidden className="decision-code-spacer" />}
            {text === '' ? <br /> : tokens[at] ? renderTokens(tokens[at]) : text}
          </span>
          {start + at < total - 1 && '\n'}
        </span>
      ))}
    </span>
  )
}, sameChunk<string>(Object.is))

const DiffChunk = memo(
  function DiffChunk({ rows, tokens, start, total, far, numbered }: ChunkProps<DiffLine> & { numbered: boolean }) {
    return (
      <span className="decision-code-chunk" data-far={far} style={chunkStyle(rows.length)}>
        {rows.map((line, at) => (
          <span key={at} className="decision-code-row">
            <span className="decision-diff-line" data-mark={line.mark} data-numbered={numbered}>
              {start + at === 0 && <span aria-hidden className="decision-code-spacer" />}
              {numbered && <span className="decision-diff-number">{line.number}</span>}
              <span className="decision-diff-mark">{line.mark}</span>
              {tokens[at] ? renderTokens(tokens[at]) : line.text}
            </span>
            {start + at < total - 1 && '\n'}
          </span>
        ))}
      </span>
    )
  },
  sameChunk<DiffLine>((a, b) => a.mark === b.mark && a.number === b.number && a.text === b.text),
)

function startOf(block: number): number {
  return block === 0 ? 0 : HEAD_LINES + (block - 1) * BLOCK_LINES
}

export function CodeSurface({ text, lang, testId }: { text: string; lang: string | null; testId?: string }) {
  const [expanded, setExpanded] = useState(false)
  const lines = useMemo(() => linesOfText(text), [text])
  const blocks = useMemo(() => blocksOf(lines), [lines])
  const tokens = useTokens(text, lang, expanded ? Number.POSITIVE_INFINITY : HEAD_LINES)
  return (
    <Surface count={lines.length} copy={text} testId={testId} expanded={expanded} onExpand={() => setExpanded(true)}>
      {blocks.slice(0, expanded ? undefined : 1).map((rows, at) => (
        <CodeChunk
          key={at}
          rows={rows}
          tokens={rows.map((_, index) => tokens[startOf(at) + index])}
          start={startOf(at)}
          total={lines.length}
          far={expanded}
        />
      ))}
    </Surface>
  )
}

export function DiffSurface({ lines, lang, testId }: { lines: readonly DiffLine[]; lang: string | null; testId?: string }) {
  const [expanded, setExpanded] = useState(false)
  const oldText = lines.filter((line) => line.mark !== '+').map((line) => line.text).join('\n')
  const newText = lines.filter((line) => line.mark !== '-').map((line) => line.text).join('\n')
  const head = lines.slice(0, HEAD_LINES)
  const wanted = (other: DiffLine['mark']) =>
    expanded ? Number.POSITIVE_INFINITY : head.filter((line) => line.mark !== other).length
  const oldTokens = useTokens(oldText, lang, wanted('+'))
  const newTokens = useTokens(newText, lang, wanted('-'))
  const numbered = lines.some((line) => line.number !== null)
  let oldAt = 0
  let newAt = 0
  const tokens = lines.map((line) => {
    const found = line.mark === '-' ? oldTokens[oldAt] : newTokens[newAt]
    if (line.mark !== '+') oldAt += 1
    if (line.mark !== '-') newAt += 1
    return found
  })
  return (
    <Surface count={lines.length} copy={newText} testId={testId} diff expanded={expanded} onExpand={() => setExpanded(true)}>
      {blocksOf(lines)
        .slice(0, expanded ? undefined : 1)
        .map((rows, at) => (
          <DiffChunk
            key={at}
            rows={rows}
            tokens={tokens.slice(startOf(at), startOf(at) + rows.length)}
            start={startOf(at)}
            total={lines.length}
            far={expanded}
            numbered={numbered}
          />
        ))}
    </Surface>
  )
}
