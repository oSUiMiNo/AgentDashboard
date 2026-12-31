import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { Plugin, PluginKey } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'
import { $prose } from '@milkdown/kit/utils'
import { LEAD, LEAD_BRACKET_MARK, needsLeadBracketMarks, STARTS_WITH_BRACKET } from '@/lib/leadBracket'

type Mark = { from: number, to: number, attrs: Record<string, string>, node: boolean }

// 一番上の階層のブロックごとの印（位置はブロックの頭から）。中身が同じブロックは読み直さない
const blockMarks = new WeakMap<ProseNode, Mark[]>()

function collect(node: ProseNode, at: number, marks: Mark[]) {
  if (!node.isTextblock) {
    node.forEach((child, offset) => collect(child, at + 1 + offset, marks))
    return
  }
  if (node.type.spec.code) return
  const first = node.firstChild
  if (first?.isText && !first.marks.some((mark) => mark.type.spec.code) && STARTS_WITH_BRACKET.test(first.text ?? '')) {
    marks.push({ from: at, to: at + node.nodeSize, attrs: { [LEAD_BRACKET_MARK]: '' }, node: true })
  }
  let broke = false
  node.forEach((child, offset) => {
    const lead = broke && child.isText && !child.marks.some((mark) => mark.type.spec.code) ? LEAD.exec(child.text ?? '') : null
    if (lead) {
      const from = at + 1 + offset + lead[1].length
      marks.push({ from, to: from + 1, attrs: { class: 'lead-bracket' }, node: false })
    }
    broke = child.type.name === 'hardbreak' || (broke && child.isText && child.text?.trim() === '')
  })
}

export function leadBracketMarks(doc: ProseNode): Decoration[] {
  const decorations: Decoration[] = []
  doc.forEach((block, offset) => {
    let marks = blockMarks.get(block)
    if (!marks) {
      marks = []
      collect(block, 0, marks)
      blockMarks.set(block, marks)
    }
    for (const { from, to, attrs, node } of marks) {
      decorations.push(node
        ? Decoration.node(offset + from, offset + to, attrs)
        : Decoration.inline(offset + from, offset + to, attrs))
    }
  })
  return decorations
}

export const leadBracketPlugin = $prose(
  () => {
    let last: { doc: ProseNode, set: DecorationSet } | null = null
    return new Plugin({
      key: new PluginKey('markdown-lead-bracket'),
      props: {
        decorations(state) {
          if (!needsLeadBracketMarks()) return null
          if (last?.doc !== state.doc) last = { doc: state.doc, set: DecorationSet.create(state.doc, leadBracketMarks(state.doc)) }
          return last.set
        },
      },
    })
  },
)
