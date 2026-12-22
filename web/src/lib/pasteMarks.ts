const MARK_LINE = /^[ \t]*<\/?pasted_content(?: id="[^"\n]*")?>[ \t]*(?:\r?\n|$)/gmu

export function withoutPasteMarks(text: string): string {
  if (!text.includes('pasted_content')) {
    return text
  }
  const bare = text.replace(MARK_LINE, '')
  return bare === text ? text : bare.replace(/^(?:[ \t]*\n)+|\s+$/gu, '')
}
