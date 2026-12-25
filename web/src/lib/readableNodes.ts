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

function withoutMarks(item: TreeNode): TreeNode {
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
