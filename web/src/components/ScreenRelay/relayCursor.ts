export const RELAY_CURSOR_CHARS = '❯>*›\u25B6│'

const STRONG_CURSORS = '❯›\u25B6'
const NUMBERED_OPTION = /^(?:[1-9][.)．）、:]|\[[1-9]\])\s+\S/u

export function isCursorLine(line: string): boolean {
  const trimmed = line.trimStart()
  if (trimmed === '' || trimmed === line) return false
  const mark = trimmed[0]
  if (!RELAY_CURSOR_CHARS.includes(mark)) return false
  const rest = trimmed.slice(mark.length).trimStart()
  if (STRONG_CURSORS.includes(mark)) return rest !== ''
  return NUMBERED_OPTION.test(rest)
}

export function cursorLineIndexOf(lines: readonly string[]): number {
  return lines.findLastIndex(isCursorLine)
}

export function hasNumberedOptions(text: string): boolean {
  const lines = text.split('\n')
  const numbered = /^\s*(?:[❯>*›\u25B6│]\s*)?(?:[1-9][.)．）、:]|\[[1-9]\])\s+\S/u
  const index = cursorLineIndexOf(lines)
  if (index >= 0) return numbered.test(lines[index])
  return lines.some((line, at) => numbered.test(line) && numbered.test(lines[at + 1] ?? ''))
}
