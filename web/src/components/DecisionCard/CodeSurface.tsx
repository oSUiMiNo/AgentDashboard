import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { TokenNode } from 'react-diff-view'
import { copyToClipboard } from '@/lib/clipboard'
import { tokenizeCode } from '@/lib/highlight'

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

function useTokens(text: string, lang: string | null): TokenNode[][] | null {
  const [done, setDone] = useState<{ text: string; lang: string; lines: TokenNode[][] } | null>(null)
  useEffect(() => {
    if (lang === null) return
    let alive = true
    void tokenizeCode(text, lang).then((lines) => {
      if (alive && lines) setDone({ text, lang, lines })
    })
    return () => {
      alive = false
    }
  }, [text, lang])
  return done !== null && done.text === text && done.lang === lang ? done.lines : null
}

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
  children,
}: {
  count: number
  copy: string
  testId?: string
  diff?: boolean
  children: ReactNode
}) {
  const lines = useRef<HTMLDivElement>(null)
  const [rows, setRows] = useState(count)
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState<'idle' | 'done' | 'failed'>('idle')

  useLayoutEffect(() => {
    const element = lines.current
    if (!element) return
    const measure = () => setRows(element.scrollHeight > 0 ? Math.round(element.scrollHeight / LINE_PX) : count)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [count])

  useEffect(() => {
    if (copied === 'idle') return
    const timer = setTimeout(() => setCopied('idle'), 1600)
    return () => clearTimeout(timer)
  }, [copied])

  const clipped = !expanded && rows > SHOWN_ROWS + SPARE_ROWS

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
        onClick={() => {
          void copyToClipboard(copy).then((ok) => {
            setCopied(ok ? 'done' : 'failed')
            if (!ok) setExpanded(true)
          })
        }}
      >
        {copied === 'done' ? 'コピーしました' : copied === 'failed' ? 'コピーできません' : 'コピー'}
      </button>
      {clipped && (
        <button type="button" data-testid="code-all" className="decision-chip decision-all" onClick={() => setExpanded(true)}>
          全部見る　{rows}行
        </button>
      )}
    </div>
  )
}

export function CodeSurface({ text, lang, testId }: { text: string; lang: string | null; testId?: string }) {
  const lines = linesOfText(text)
  const tokens = useTokens(text, lang)
  return (
    <Surface count={lines.length} copy={text} testId={testId}>
      {lines.map((line, index) => (
        <span key={index} className="decision-code-row">
          <span className="decision-code-line">
            {index === 0 && <span aria-hidden className="decision-code-spacer" />}
            {tokens?.[index] ? renderTokens(tokens[index]) : line}
          </span>
          {index < lines.length - 1 && '\n'}
        </span>
      ))}
    </Surface>
  )
}

export function DiffSurface({ lines, lang, testId }: { lines: readonly DiffLine[]; lang: string | null; testId?: string }) {
  const oldText = lines.filter((line) => line.mark !== '+').map((line) => line.text).join('\n')
  const newText = lines.filter((line) => line.mark !== '-').map((line) => line.text).join('\n')
  const oldTokens = useTokens(oldText, lang)
  const newTokens = useTokens(newText, lang)
  const numbered = lines.some((line) => line.number !== null)
  let oldAt = 0
  let newAt = 0
  const rows = lines.map((line) => {
    const tokens = line.mark === '-' ? oldTokens?.[oldAt] : newTokens?.[newAt]
    if (line.mark !== '+') oldAt += 1
    if (line.mark !== '-') newAt += 1
    return { line, tokens }
  })
  return (
    <Surface count={lines.length} copy={newText} testId={testId} diff>
      {rows.map(({ line, tokens }, index) => (
        <span key={index} className="decision-code-row">
          <span className="decision-diff-line" data-mark={line.mark} data-numbered={numbered}>
            {index === 0 && <span aria-hidden className="decision-code-spacer" />}
            {numbered && <span className="decision-diff-number">{line.number}</span>}
            <span className="decision-diff-mark">{line.mark}</span>
            {tokens ? renderTokens(tokens) : line.text}
          </span>
          {index < rows.length - 1 && '\n'}
        </span>
      ))}
    </Surface>
  )
}
