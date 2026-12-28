import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { Plugin, PluginKey } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'
import { $prose } from '@milkdown/kit/utils'
import { LEAD, LEAD_BRACKET_MARK, needsLeadBracketMarks, STARTS_WITH_BRACKET } from '@/lib/leadBracket'

export function leadBracketMarks(doc: ProseNode): Decoration[] {
  const marks: Decoration[] = []
  doc.descendants((node, at) => {
    if (!node.isTextblock) return true
    if (node.type.spec.code) return false
    const first = node.firstChild
    if (first?.isText && !first.marks.some((mark) => mark.type.spec.code) && STARTS_WITH_BRACKET.test(first.text ?? '')) {
      marks.push(Decoration.node(at, at + node.nodeSize, { [LEAD_BRACKET_MARK]: '' }))
    }
    let broke = false
    node.forEach((child, offset) => {
      const lead = broke && child.isText && !child.marks.some((mark) => mark.type.spec.code) ? LEAD.exec(child.text ?? '') : null
      if (lead) {
        const from = at + 1 + offset + lead[1].length
        marks.push(Decoration.inline(from, from + 1, { class: 'lead-bracket' }))
      }
      broke = child.type.name === 'hardbreak' || (broke && child.isText && child.text?.trim() === '')
    })
    return false
  })
  return marks
}

export const leadBracketPlugin = $prose(
  () =>
    new Plugin({
      key: new PluginKey('markdown-lead-bracket'),
      props: {
        decorations(state) {
          if (!needsLeadBracketMarks()) return null
          return DecorationSet.create(state.doc, leadBracketMarks(state.doc))
        },
      },
    }),
)
