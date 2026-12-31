import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { 置き換える } from '../../../../vite/rewriteCrepeHas.ts'

/**
 * `@milkdown/crepe` の見た目から `:has()` を外した状態を保つ。
 *
 * **`:has()` は画面全体の様式の作り直しを招く**（`rewriteCrepeHas.ts` の説明）。
 * 版が上がって選択子が変わったとき、ビルドは `置き換える` が投げて止まるが、
 * **その手前で気づけるよう**、本物の CSS に当てて確かめる。
 *
 * **置き場所は `web/src` の下**（道具の隣の `web/vite/` ではない）。回帰の台帳の検査
 * （`server/crates/core/tests/regressions.rs` の「テストの置き場所が増減していない」）は
 * `web/src` と `web/e2e` の外の試験を、台帳から名指しできないものとして断る。
 */
describe('Crepe の見た目に :has() を残さない', () => {
  const 置き場所 = path.resolve(process.cwd(), 'node_modules/@milkdown/crepe/lib/theme/common')

  for (const ファイル of ['code-mirror.css', 'image-block.css', 'table.css', 'toolbar.css']) {
    it(`${ファイル} から :has() が消える`, () => {
      const code = readFileSync(path.join(置き場所, ファイル), 'utf8')
      const 後 = 置き換える(ファイル, code)
      expect(後).not.toBeNull()
      expect(後).not.toContain(':has(')
    })
  }

  it('表に無いファイルでも、:has() があれば止まる', () => {
    expect(() => 置き換える('list-item.css', '.a:has(.b){}')).toThrow()
  })

  it('表に無く、:has() も無いファイルは、そのまま（触らない）', () => {
    expect(置き換える('list-item.css', '.a{}')).toBeNull()
  })

  it('ブロックを運ぶ印が付いても、文書の全部の要素は対象にならない', () => {
    const 後 = 置き換える('reset.css', readFileSync(path.join(置き場所, 'reset.css'), 'utf8'))
    expect(後).toContain("[data-dragging='true']::selection")
    expect(後).not.toMatch(/\[data-dragging='true'\][^,{]* (?:\*|::)/)
  })
})
