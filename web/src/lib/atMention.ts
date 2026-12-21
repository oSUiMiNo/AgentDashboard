export interface AtQuery {
    start: number
    end: number
    query: string
    quoted: boolean
}

const isSpace = (char: string | undefined): boolean => char !== undefined && /\s/.test(char)

function atHead(text: string, index: number): boolean {
  return index === 0 || isSpace(text[index - 1])
}

export function atQueryAt(text: string, caret: number): AtQuery | null {
  const position = Math.max(0, Math.min(caret, text.length))
  const lineStart = text.lastIndexOf('\n', position - 1) + 1
  const beforeCaret = text.slice(lineStart, position)

  const quoteAt = beforeCaret.lastIndexOf('@"')
  if (quoteAt >= 0 && !beforeCaret.slice(quoteAt + 2).includes('"')) {
    const start = lineStart + quoteAt
    if (atHead(text, start)) {
      const lineEnd = text.indexOf('\n', position)
      const limit = lineEnd < 0 ? text.length : lineEnd
      const close = text.indexOf('"', position)
      const end = close >= 0 && close < limit ? close + 1 : position
      return { start, end, query: text.slice(start + 2, position), quoted: true }
    }
  }

  let start = position
  while (start > 0 && !isSpace(text[start - 1])) {
    start -= 1
  }
  if (text[start] !== '@' || position <= start) {
    return null
  }
  let end = position
  while (end < text.length && !isSpace(text[end])) {
    end += 1
  }
  return { start, end, query: text.slice(start + 1, position), quoted: false }
}

export interface AtPick {
    path: string
  isDir: boolean
}

export interface AtApplied {
  text: string
  caret: number
}

export function applyAtPick(text: string, query: AtQuery, pick: AtPick): AtApplied {
  const needsQuote = /\s/.test(pick.path)
  const body = needsQuote ? `@"${pick.path}"` : `@${pick.path}`
  const tail = pick.isDir ? '' : ' '
  const consumeSpace = tail === ' ' && text[query.end] === ' '
  const end = consumeSpace ? query.end + 1 : query.end
  const replaced = `${body}${tail}`
  const caretBack = pick.isDir && needsQuote ? 1 : 0
  return {
    text: `${text.slice(0, query.start)}${replaced}${text.slice(end)}`,
    caret: query.start + replaced.length - caretBack,
  }
}

export interface AtSplit {
    dirPart: string
    namePart: string
}

export function splitAtQuery(query: string): AtSplit {
  const slash = query.lastIndexOf('/')
  if (slash < 0) {
    return { dirPart: '', namePart: query }
  }
  const dirPart = query.slice(0, slash + 1).replace(/^(\.\/)+/, '')
  return { dirPart, namePart: query.slice(slash + 1) }
}

function separatorOf(base: string): string {
  return base.includes('\\') && !base.includes('/') ? '\\' : '/'
}

export function resolveHostDir(base: string, relative: string): string | null {
  if (relative.startsWith('~')) {
    return null
  }
  const separator = separatorOf(base)
  const drive = /^([A-Za-z]:)[\\/]/.exec(base)
  const absoluteTyped = relative.startsWith('/')
  let prefix: string
  let stack: string[]
  if (drive !== null) {
    prefix = `${drive[1]}${separator}`
    stack = absoluteTyped ? [] : base.slice(3).split(/[\\/]/).filter(Boolean)
  } else {
    prefix = separator
    stack = absoluteTyped ? [] : base.split(/[\\/]/).filter(Boolean)
  }
  for (const part of relative.split('/')) {
    if (part === '' || part === '.') {
      continue
    }
    if (part === '..') {
      stack.pop()
      continue
    }
    stack.push(part)
  }
  return `${prefix}${stack.join(separator)}`
}
