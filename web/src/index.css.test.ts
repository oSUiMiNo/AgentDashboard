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

describe('吹き出しの中のスラッシュコマンドの字', () => {
  it('シアンそのものより暗く、色味を落とした色で描く', () => {
    const 色 = /\.slash-command\s*\{[^}]*?\bcolor:\s*oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)/.exec(INDEX)
    expect(色, '.slash-command の字の色が oklch(…) で書かれている').not.toBeNull()
    const [明るさ, 色味, 色相] = 色!.slice(1).map(Number)
    expect(明るさ).toBeGreaterThan(0.74)
    expect(明るさ).toBeLessThan(0.8)
    expect(色味).toBeLessThan(0.08)
    expect(色相).toBeGreaterThan(195)
    expect(色相).toBeLessThan(225)
  })
})

describe('端のぼかしの変数', () => {
  it('書く変数は全部、中の要素へ引き継がない', () => {
    const 素 = INDEX.replace(/\/\*[\s\S]*?\*\//g, '')
    const 規則 = [...素.matchAll(/(\[data-edge(?:-y)?='\w+'\]) \{([^}]*)\}/g)]
    const 書く = new Set(規則.flatMap((m) => [...m[2].matchAll(/(--[\w-]+):/g)].map((v) => v[1])))
    expect([...書く].sort()).toEqual(['--edge-x-mask', '--edge-y-mask'])
    // `--edge-start`・`--edge-end` は `lib/edgeFade.ts` が箱へ直に書く
    for (const 名 of [...書く, '--edge-start', '--edge-end']) {
      expect(素, 名).toMatch(new RegExp(`@property ${名} \\{[^}]*inherits: false;`))
    }
  })
})
