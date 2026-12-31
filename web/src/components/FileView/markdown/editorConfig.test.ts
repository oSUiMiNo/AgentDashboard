import { EditorState } from '@codemirror/state'
import { drawSelection, EditorView } from '@codemirror/view'
import { describe, expect, it } from 'vitest'
import './editorConfig'

describe('コードの部品の見た目', () => {
  it('焦点が動くたびに文書の全部の要素が対象になる規則を持たない', () => {
    const rules = EditorState.create({ extensions: drawSelection() }).facet(EditorView.styleModule)
      .flatMap((module) => (module as unknown as { rules: string[] }).rules)
    expect(rules.some((rule) => rule.includes('.cm-line') && rule.includes('::selection'))).toBe(true)
    expect(rules.filter((rule) => /:focus\b[^{]*::selection/.test(rule))).toEqual([])
  })
})
