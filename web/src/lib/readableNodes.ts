import { withoutPasteMarks } from '@/lib/pasteMarks'
import type { TreeNode } from '@/lib/protocol'

export const REPORT_TOOL = 'SubagentHandback'

const reportRows = new WeakSet<TreeNode>()

export function isReportRow(item: TreeNode): boolean {
  return reportRows.has(item)
}

const BACKSTAGE_RECORDS = new Set([
  'api-request',
  'api-request-blob',
  'api-request-route',
  'api-request-shape',
  'atis-latch',
  'session-owner',
  'call-started',
  'tools-used',
  'data-flow-records',
  'data-flow-incomplete',
  'derived-from',
  'cost-state',
  'custom-title',
  'agent-name',
])

function reportOf(item: TreeNode): string | null {
  const node = item.node
  if (node.kind !== 'tool_call' || node.name !== REPORT_TOOL || node.status === 'error') {
    return null
  }
  const message = (node.input as { message?: unknown } | null)?.message
  return typeof message === 'string' && message.trim() !== '' ? message : null
}

const SAYS_NOTHING = [
  /^<system-reminder>\s*Your final report is delivered through SubagentHandback\b/u,
  /^\s*\[Image: original \d+x\d+, displayed at [^\]\n]*\]\s*$/u,
  /^\s*<local-command-caveat>(?:(?!<\/local-command-caveat>)[\s\S])*<\/local-command-caveat>\s*$/u,
  /^\s*<local-command-stdout>\s*(?:\(no content\)\s*)?<\/local-command-stdout>\s*$/u,
]

function saysNothing(item: TreeNode): boolean {
  const node = item.node
  return (
    node.kind === 'user_message' &&
    node.origin?.kind === 'injected' &&
    SAYS_NOTHING.some((shape) => shape.test(node.text))
  )
}

const TERMINAL_STYLE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, 'gu')

const SHELL_INPUT = /^\s*<bash-input>([\s\S]*)<\/bash-input>\s*$/u
const SHELL_OUTPUT = /^\s*<bash-stdout>([\s\S]*?)<\/bash-stdout>\s*(?:<bash-stderr>([\s\S]*?)<\/bash-stderr>\s*)?$/u

function fenced(text: string): string {
  let longest = 2
  for (const run of text.matchAll(/`+/gu)) longest = Math.max(longest, run[0].length)
  const fence = '`'.repeat(longest + 1)
  return `${fence}\n${text}\n${fence}`
}

function shellOf(item: TreeNode): TreeNode | null {
  const node = item.node
  if (node.kind !== 'user_message' || node.origin?.kind === 'human') {
    return null
  }
  const ran = SHELL_INPUT.exec(node.text)
  if (ran) {
    const typed = `!${ran[1].trim()}`
    return { ...item, node: { ...node, text: typed, command: { typed, expansion: null } } }
  }
  const printed = SHELL_OUTPUT.exec(node.text)
  if (!printed) {
    return null
  }
  const output = [printed[1], printed[2] ?? '']
    .map((part) => part.replace(TERMINAL_STYLE, ''))
    .filter((part) => part.trim() !== '' && part.trim() !== '(no content)')
    .reduce((before, part) => (before === '' || before.endsWith('\n') ? before + part : `${before}\n${part}`), '')
  const body = output === '' ? '出力なし' : fenced(output.replace(/^(?:[^\S\n]*\n)+|\s+$/gu, ''))
  return { ...item, node: { ...node, origin: { kind: 'injected' }, text: body, printed: output } }
}

const STOPPED: Record<string, string> = {
  '[Request interrupted by user]': 'あなたが返事を止めました',
  '[Request interrupted by user for tool use]': 'あなたがツールの実行を止めました',
}

const STOPPED_SUBAGENT: Record<string, string> = {
  '[Request interrupted by user]': '作業が途中で止められました',
  '[Request interrupted by user for tool use]': 'ツールの実行が途中で止められました',
}

function stoppedOf(item: TreeNode): TreeNode | null {
  const node = item.node
  if (node.kind !== 'user_message') {
    return null
  }
  const inside = node.origin?.kind === 'subagent_prompt'
  if (!inside && node.origin?.kind !== 'interrupted') {
    return null
  }
  const words = inside ? STOPPED_SUBAGENT : STOPPED
  const said = node.text.trim()
  const text = Object.hasOwn(words, said) ? words[said] : undefined
  return text === undefined ? null : { ...item, node: { ...node, origin: { kind: 'interrupted' }, text } }
}

function withoutMarks(item: TreeNode): TreeNode {
  if (item.node.kind === 'user_message' && item.node.printed !== undefined) {
    return item
  }
  const worded = shellOf(item) ?? stoppedOf(item)
  if (worded) {
    return worded
  }
  const node = item.node
  if (node.kind !== 'user_message' && node.kind !== 'queued_message') {
    return item
  }
  const text = withoutPasteMarks(node.text)
  return text === node.text ? item : { ...item, node: { ...node, text } }
}

export function readableNodes(items: TreeNode[]): TreeNode[] {
  const kept: TreeNode[] = []
  for (const item of items) {
    if ((item.node.kind === 'unknown' && BACKSTAGE_RECORDS.has(item.node.record_type)) || saysNothing(item)) {
      continue
    }
    const report = reportOf(item)
    if (report === null) {
      kept.push(withoutMarks(item))
      continue
    }
    const said: TreeNode = { ...item, node: { kind: 'assistant_text', text: report } }
    reportRows.add(said)
    kept.push(said)
  }
  return kept
}
