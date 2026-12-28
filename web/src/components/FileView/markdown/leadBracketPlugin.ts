import { Plugin, PluginKey } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'
import { $prose } from '@milkdown/kit/utils'
import { LEAD_BRACKET_MARK, needsLeadBracketMarks, STARTS_WITH_BRACKET } from '@/lib/leadBracket'

export const leadBracketPlugin = $prose(
  () =>
    new Plugin({
      key: new PluginKey('markdown-lead-bracket'),
      props: {
        decorations(state) {
          if (!needsLeadBracketMarks()) return null
          const marks: Decoration[] = []
          state.doc.descendants((node, at) => {
            if (!node.isTextblock) return true
            const first = node.firstChild
            if (
              !node.type.spec.code &&
              first?.isText &&
              !first.marks.some((mark) => mark.type.spec.code) &&
              STARTS_WITH_BRACKET.test(first.text ?? '')
            ) {
              marks.push(Decoration.node(at, at + node.nodeSize, { [LEAD_BRACKET_MARK]: '' }))
            }
            return false
          })
          return DecorationSet.create(state.doc, marks)
        },
      },
    }),
)
