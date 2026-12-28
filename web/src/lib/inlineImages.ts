export const FIRST_MARK = 0xe900
export const LAST_MARK = 0xe9ff
const SENT_MARK = /\[Image #(\d+)\]/gu

export const INLINE_THUMB = 'inline-block size-[1em] shrink-0 overflow-hidden rounded-[0.2em]'

export function isInlineMark(char: string): boolean {
  const code = char.codePointAt(0) ?? 0
  return code >= FIRST_MARK && code <= LAST_MARK
}

export function orderForSending<T extends { mark?: string | null }>(text: string, images: readonly T[]): T[] {
  const 場所 = (one: T) => (one.mark ? text.indexOf(one.mark) : -1)
  return [...images].sort((a, b) => 場所(a) - 場所(b))
}

export function splitInlineMarks(
  text: string,
  marks: readonly (string | null)[],
): { text: string; at: (number | null)[] } {
  const at: (number | null)[] = marks.map(() => null)
  let plain = ''
  let length = 0
  for (const char of text) {
    const index = marks.indexOf(char)
    if (index >= 0) {
      at[index] ??= length
      continue
    }
    plain += char
    length += 1
  }
  return { text: plain, at }
}

export function withoutInlineMarks(text: string, gone: readonly string[] | 'all'): string {
  let kept = ''
  for (const char of text) {
    if (gone === 'all' ? isInlineMark(char) : gone.includes(char)) continue
    kept += char
  }
  return kept
}

export function insertInlineMark(text: string, mark: string, at: number): { text: string; caret: number } {
  const before = withoutInlineMarks(text.slice(0, at), [mark])
  const after = withoutInlineMarks(text.slice(at), [mark])
  return { text: before + mark + after, caret: before.length + mark.length }
}

export function keepNewestMarks(before: string, after: string, caret: number): { text: string; caret: number } {
  let from = 0
  while (from < before.length && from < after.length && before[from] === after[from]) from += 1
  let to = after.length
  let tail = before.length
  while (to > from && tail > from && after[to - 1] === before[tail - 1]) {
    to -= 1
    tail -= 1
  }
  const inserted = new Set([...after.slice(from, to)].filter(isInlineMark))
  const seen = new Set<string>()
  let text = ''
  let moved = caret
  for (let index = 0; index < after.length; index += 1) {
    const char = after[index]!
    if (isInlineMark(char)) {
      const fresh = index >= from && index < to
      if (seen.has(char) || (inserted.has(char) && !fresh)) {
        if (index < caret) moved -= 1
        continue
      }
      seen.add(char)
    }
    text += char
  }
  return { text, caret: moved }
}

export function hasSentMarks(text: string): boolean {
  return text.search(SENT_MARK) >= 0
}

export function sentMarkImages(
  text: string,
  images: readonly { number?: number | null }[],
): ReadonlyMap<number, number> {
  if (images.length === 0) return new Map()
  const numbersIn = (part: string) => [...new Set([...part.matchAll(SENT_MARK)].map((found) => Number(found[1])))]
  const written = numbersIn(text)
  if (images.every((image) => typeof image.number === 'number')) {
    return new Map(
      images.flatMap((image, index) => (written.includes(image.number!) ? [[image.number!, index] as const] : [])),
    )
  }
  const lead = /^(?:\s*\[Image #\d+\])+/u.exec(text)?.[0] ?? ''
  const own = written.length === images.length ? written : numbersIn(lead)
  if (own.length !== images.length) return new Map()
  return new Map([...own].sort((a, b) => a - b).map((number, index) => [number, index]))
}

export function withoutSentMarks(text: string, numbers: ReadonlyMap<number, number>, instead = ''): string {
  return text.replace(/\[Image #(\d+)\] ?/gu, (whole, number: string) =>
    numbers.has(Number(number)) ? instead : whole,
  )
}

export function keepKnownMarks(text: string, known: readonly string[]): string {
  return [...text].filter((char) => !isInlineMark(char) || known.includes(char)).join('')
}

export function marksAsSpaces(text: string): string {
  return [...text].map((char) => (isInlineMark(char) ? ' ' : char)).join('')
}

export function normalizeInlineInput(
  before: string,
  after: string,
  caret: number,
  known: readonly string[],
): { text: string; caret: number } {
  const newest = keepNewestMarks(before, after, caret)
  return {
    text: keepKnownMarks(newest.text, known),
    caret: keepKnownMarks(newest.text.slice(0, newest.caret), known).length,
  }
}
