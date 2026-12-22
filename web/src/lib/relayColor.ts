import type { CSSProperties } from 'react'
import type { RelaySpan } from '@/lib/protocol'

const CUBE = [0, 95, 135, 175, 215, 255]

export function relayColor(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  if (/^#[0-9a-f]{6}$/i.test(value)) return value
  if (!/^\d{1,3}$/.test(value)) return undefined
  const index = Number(value)
  if (index > 255) return undefined
  if (index < 16) return `var(--relay-ansi-${index})`
  const channels =
    index < 232
      ? [Math.floor((index - 16) / 36), Math.floor((index - 16) / 6) % 6, (index - 16) % 6].map((step) => CUBE[step])
      : Array<number>(3).fill(8 + (index - 232) * 10)
  return `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`
}

function tooDark(color: string): boolean {
  if (!color.startsWith('#')) return false
  const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 110
}

export function spanStyle(span: RelaySpan): CSSProperties {
  let color = relayColor(span.fg)
  let background = relayColor(span.bg)
  if (color && !background && tooDark(color)) {
    color = `color-mix(in srgb, ${color} 45%, var(--foreground))`
  }
  if (span.v) {
    ;[color, background] = [background ?? 'var(--popover)', color ?? 'var(--foreground)']
  }
  if (span.d) {
    color = color ? `color-mix(in srgb, ${color} 65%, var(--popover))` : 'var(--muted-foreground)'
  }
  return {
    color,
    backgroundColor: background,
    fontWeight: span.b ? 700 : undefined,
    fontStyle: span.i ? 'italic' : undefined,
    textDecoration: span.u ? 'underline' : undefined,
  }
}
