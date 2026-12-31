import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * マークダウンのエディタの見た目に、**`:has()` を戻さない**。
 *
 * `:has()` は、中身の `class` が変わるたびに**画面全体の様式の作り直し**を招く。
 * コードブロック1つにつき CodeMirror が1つ立つファイルビュアでは、スクロールの
 * たびにそれが起きて**1コマ約90ms**を使っていた（2026-12-03 の実測）。代わりに
 * `accessibility.ts` が印（`data-checked`・`data-link-open`・`data-has-selected`）を
 * 写すので、ここではその印を読む。
 *
 * 外の見た目（`@milkdown/crepe`）は `web/vite/rewriteCrepeHas.ts` がビルド時に外す。
 */
const CSS = readFileSync(resolve(process.cwd(), 'src/components/FileView/markdown/editor.css'), 'utf8')
/** 注釈は除いて数える（説明のために `:has()` と書くことはある） */
const 素 = CSS.replace(/\/\*[\s\S]*?\*\//g, '')

describe('マークダウンのエディタの見た目', () => {
  it(':has() を使わない', () => {
    expect(素).not.toContain(':has(')
  })

  it('節を選んだ時に根元へ付く印に、規則を掛けない', () => {
    expect(素).not.toContain('ProseMirror-hideselection')
  })
})
