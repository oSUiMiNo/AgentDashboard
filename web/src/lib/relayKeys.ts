import type { RelayKeyName } from '@/lib/protocol'

export const RELAY_TEXT_LIMIT = 64

export interface KeyPress {
  key: string
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
  shiftKey: boolean
}

const NAMED: Record<string, RelayKeyName> = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Enter: 'enter',
  Escape: 'esc',
  Tab: 'tab',
}

const EXTENDED_NAMED: Record<string, RelayKeyName> = {
  ' ': 'space',
  Backspace: 'backspace',
  Delete: 'delete',
  Home: 'home',
  End: 'end',
  PageUp: 'pageup',
  PageDown: 'pagedown',
}

const LEFT_TO_BROWSER = new Set(['c', 'd', 'z', 'r', 't', 'w', 'n', 'v'])

export function relayKeyOf(press: KeyPress, extended: boolean): RelayKeyName | null {
  if (press.metaKey || press.altKey) return null
  if (press.ctrlKey) {
    const letter = press.key.toLowerCase()
    if (!extended || press.shiftKey || !/^[a-z]$/.test(letter) || LEFT_TO_BROWSER.has(letter)) return null
    return `ctrl+${letter}`
  }
  if (press.key === 'Tab' && press.shiftKey) return extended ? 'shift+tab' : null
  if (Object.hasOwn(NAMED, press.key)) return NAMED[press.key]
  if (Object.hasOwn(EXTENDED_NAMED, press.key)) return extended ? EXTENDED_NAMED[press.key] : null
  if ([...press.key].length !== 1) return null
  if (/^[1-9]$/.test(press.key)) return press.key as RelayKeyName
  return extended ? `text:${press.key}` : null
}

export function textKeys(text: string): RelayKeyName[] {
  const chars = [...text.replace(/\p{Cc}/gu, '')]
  const keys: RelayKeyName[] = []
  for (let at = 0; at < chars.length; at += RELAY_TEXT_LIMIT) {
    keys.push(`text:${chars.slice(at, at + RELAY_TEXT_LIMIT).join('')}`)
  }
  return keys
}

export function arrowsBetween(from: number, to: number): RelayKeyName[] {
  return Array.from({ length: Math.abs(to - from) }, () => (to < from ? 'up' : 'down'))
}

export function supportedByOldHost(key: RelayKeyName): boolean {
  return /^(up|down|left|right|tab|enter|esc|[1-9])$/.test(key)
}
