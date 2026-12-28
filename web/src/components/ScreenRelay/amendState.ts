import { pickOf, type ParsedRelay, type RelayOption } from '@/lib/relayScreen'

export type AmendSide = 'yes' | 'no'

export type AmendState = 'bare' | 'placeholder' | 'ours' | 'other' | null

const PLACEHOLDERS: Record<AmendSide, string> = {
  yes: 'Yes, and tell Claude what to do next',
  no: 'No, and tell Claude what to do differently',
}

const HEADS: Record<AmendSide, string> = { yes: 'Yes', no: 'No' }

const TAIL = 60

const squash = (text: string) => text.replace(/\s+/gu, '')

export function amendTarget(screen: ParsedRelay, side: AmendSide): number {
  const head = new RegExp(`^${HEADS[side]}\\b`, 'u')
  return screen.options.findIndex((option) => head.test(option.name))
}

export function optionText(screen: ParsedRelay, option: RelayOption): string {
  const first = screen.lines[option.line]
  const column = first.search(/\d/u)
  const rows = [pickOf(first).replace(/^\d+[.)]\s*/u, '')]
  for (let at = option.line + 1; at < screen.lines.length; at += 1) {
    const line = screen.lines[at]
    if (line.trim() === '' || line.length - line.trimStart().length <= column) break
    rows.push(line)
  }
  return squash(rows.join(''))
}

export function amendState(screen: ParsedRelay, side: AmendSide, typed: string): AmendState {
  const option = screen.options[amendTarget(screen, side)]
  if (!option) return null
  const text = optionText(screen, option)
  if (text === HEADS[side]) return 'bare'
  if (text === squash(PLACEHOLDERS[side])) return 'placeholder'
  if (!text.startsWith(`${HEADS[side]},`)) return null
  const wanted = squash(typed)
  return wanted !== '' && text.endsWith(wanted.slice(-TAIL)) ? 'ours' : 'other'
}

export function amendText(text: string): string {
  return text.trim().replace(/\s*\r?\n\s*|\t/gu, ' ')
}
