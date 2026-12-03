import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { 置き換える } from './rewriteCrepeHas.ts'

/**
 * `@milkdown/crepe` の見た目から `:has()` を外した状態を保つ。
 *
 * **`:has()` は画面全体の様式の作り直しを招く**（`rewriteCrepeHas.ts` の説明）。
 * 版が上がって選択子が変わったとき、ビルドは `置き換える` が投げて止まるが、
 * **その手前で気づけるよう**、本物の CSS に当てて確かめる。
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

  it('置き換えの表に無いファイルは、そのまま（触らない）', () => {
    expect(置き換える('reset.css', '.a:has(.b){}')).toBeNull()
  })
})
