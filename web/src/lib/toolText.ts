const ANSI = new RegExp('\\u001b(?:\\[[0-?]*[ -/]*[@-~]|\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)|[@-Z\\\\-_])', 'gu')

const OUTPUT_KEYS = ['content', 'result'] as const

export type ToolOutput = { text: string; stopped: boolean; truncated: boolean }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textOfBlocks(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) return null
  const texts = value.map((block) =>
    isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : null,
  )
  return texts.every((text) => text !== null) ? texts.join('\n') : null
}

function textOfRecord(result: Record<string, unknown>): string | null {
  if (typeof result.stdout === 'string') {
    if (result.isImage === true) return null
    return [result.stdout, result.stderr]
      .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
      .join('\n')
  }
  if (isRecord(result.file) && typeof result.file.content === 'string') return result.file.content
  for (const key of OUTPUT_KEYS) {
    const value = result[key]
    if (typeof value === 'string' && value !== '') return value
    const blocks = textOfBlocks(value)
    if (blocks !== null) return blocks
  }
  const names = result.filenames
  if (Array.isArray(names) && names.every((name) => typeof name === 'string')) return names.join('\n')
  return null
}

export function toolOutputOf(result: unknown): ToolOutput | null {
  const text =
    typeof result === 'string' ? result : isRecord(result) ? textOfRecord(result) : textOfBlocks(result)
  if (text === null) return null
  return {
    text: text.replace(ANSI, ''),
    stopped: isRecord(result) && result.interrupted === true,
    truncated: isRecord(result) && result.truncated === true,
  }
}

const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookRead', 'NotebookEdit'])

export function toolInputCopyOf(name: string, input: unknown): string {
  if (isRecord(input) && typeof input.command === 'string') return input.command
  if (isRecord(input) && FILE_TOOLS.has(name)) {
    const path = input.file_path ?? input.notebook_path
    if (typeof path === 'string') return path
  }
  return typeof input === 'string' ? input : JSON.stringify(input, null, 2)
}

export function toolResultCopyOf(result: unknown): string {
  return toolOutputOf(result)?.text ?? JSON.stringify(result, null, 2)
}
