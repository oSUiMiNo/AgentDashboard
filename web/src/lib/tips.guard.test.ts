import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const SRC = path.resolve(import.meta.dirname, '..')
/** `title` が DOM へ届かない部品（見出しの文）と、読み上げに名前が要る `iframe` */
const OWN_TITLE = new Set(['iframe', 'ViewerPicker', 'DecisionCard'])

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return files(full)
    return full.endsWith('.tsx') && !full.endsWith('.test.tsx') ? [full] : []
  })
}

export function titlesIn(name: string, source: string): string[] {
  const root = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const found: string[] = []
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && !OWN_TITLE.has(node.tagName.getText())) {
      for (const one of node.attributes.properties) {
        if (ts.isJsxSpreadAttribute(one) && /[{,(\s]title\s*[:,}]/.test(one.getText())) {
          found.push(`${name}:${root.getLineAndCharacterOfPosition(one.getStart()).line + 1} <${node.tagName.getText()}>`)
        }
        if (ts.isJsxAttribute(one) && one.name.getText() === 'title') {
          found.push(`${name}:${root.getLineAndCharacterOfPosition(one.getStart()).line + 1} <${node.tagName.getText()}>`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return found
}

describe('マウスを載せた時の説明は、共通の吹き出しで出す', () => {
  it('見張りは、書かれた title を見つける', () => {
    expect(titlesIn('見本.tsx', '<><button title="保存" /><iframe title="中身" /></>')).toEqual(['見本.tsx:1 <button>'])
    expect(titlesIn('見本.tsx', '<span {...(a ? {} : { title: "時刻" })} />')).toEqual(['見本.tsx:1 <span>'])
  })

  it('画面の JSX に、ブラウザ任せの title が無い（data-tip を使う）', () => {
    const all = files(SRC)
    expect(all.length).toBeGreaterThan(50)
    expect(all.flatMap((file) => titlesIn(path.relative(SRC, file), readFileSync(file, 'utf8')))).toEqual([])
  })
})
