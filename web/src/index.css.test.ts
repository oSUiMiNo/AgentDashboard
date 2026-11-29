import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * `index.css` の角丸の土台。
 *
 * jsdom は CSS を当てないので、実際に角が丸いかは E2E（`dashboard.spec.ts`）が見る。
 * ここは**土台の定義が消えていないこと**だけを、テキストで見張る。`--radius` が無いと
 * `calc(var(--radius) * N)` が無効になり、`rounded-sm`〜`rounded-4xl` が全部 0 に落ちる。
 */
const INDEX = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')

describe('角丸の土台', () => {
  it(':root に --radius が在る', () => {
    expect(INDEX).toMatch(/:root\s*\{[^}]*--radius:\s*[\d.]+rem\s*;/s)
  })

  it('--radius-* が読む土台は --radius だけ', () => {
    const 読む = [...INDEX.matchAll(/--radius-(?:sm|md|lg|xl|2xl|3xl|4xl):\s*([^;]+);/g)].map((m) => m[1])
    expect(読む.length).toBe(7)
    for (const 式 of 読む) {
      expect(式, '別の変数を読んでいると、土台の確かめが外れる').toMatch(/var\(--radius\)/)
    }
  })
})
