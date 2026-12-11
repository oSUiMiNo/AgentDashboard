import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const INDEX = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')
const 素 = INDEX.replace(/\/\*[\s\S]*?\*\//g, '')
const PREVIEW = readFileSync(
  resolve(process.cwd(), '../server/crates/server-core/src/preview_scroll.js'),
  'utf8',
)

function 規則(セレクタ: string): string | null {
  const 当たり = [...素.matchAll(new RegExp(`(^|\\n)${セレクタ.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{`, 'g'))]
  if (当たり.length !== 1) return null
  const 始め = 当たり[0].index! + 当たり[0][0].length
  const 終わり = 素.indexOf('\n}', 始め)
  return 素.slice(始め, 終わり)
}

function 変数(名前: string): string {
  const 当たり = new RegExp(`${名前}:\\s*([^;]+);`).exec(素)
  if (!当たり) throw new Error(`${名前} が index.css に無い`)
  return 当たり[1].trim()
}

describe('スクロールバーは場所を取らず、スクロールしている間だけ中身の上に重ねて出る（修正ラッシュ_2026-1206-0342 要望20）', () => {
  it('ブラウザのスクロールバーは、どの箱でも幅も高さも取らない', () => {
    const 全部 = 規則('*')
    expect(全部, '全体の scrollbar-width の規則が見つからない').not.toBeNull()
    expect(全部!).toMatch(/scrollbar-width:\s*none/)

    const バー = 規則('::-webkit-scrollbar')
    expect(バー, '全体の ::-webkit-scrollbar の規則が見つからない').not.toBeNull()
    expect(バー!).toMatch(/display:\s*none/)
    expect(バー!).toMatch(/width:\s*0/)
    expect(バー!).toMatch(/height:\s*0/)
  })

  it('箱ごとに帯の太さや色を戻す規則が残っていない', () => {
    expect(素).not.toMatch(/::-webkit-scrollbar-(thumb|track|corner|button)/)
    expect(素).not.toMatch(/scrollbar-color:/)
    expect(素).not.toMatch(/scrollbar-gutter:/)
    expect(素).not.toMatch(/--scroll-band|--scroll-ink|data-scroll-hot/)
    const 全部 = [...素.matchAll(/scrollbar-width:\s*([a-z]+)/g)].map((m) => m[1])
    expect(全部).toEqual(['none'])
  })

  it('つまみは平らな板：丸みも枠線も持たず、後ろをぼかして透かす（2026-12-06 の要望48）', () => {
    const つまみ = 規則('.overlay-scroll-thumb')
    expect(つまみ, 'つまみの規則が見つからない').not.toBeNull()
    expect(つまみ!).toMatch(/backdrop-filter:\s*var\(--glass-thumb-blur\)/)
    expect(つまみ!).toMatch(/-webkit-backdrop-filter:\s*var\(--glass-thumb-blur\)/)
    expect(つまみ!).toMatch(/border:\s*0;/)
    expect(つまみ!).toMatch(/border-radius:\s*0;/)
    expect(変数('--glass-thumb-edge')).toBe('transparent')
    // **白い文書の上でも消えない**（レビュー第2回）。外枠ではなく、内側の1本の線
    expect(変数('--glass-thumb-shadow')).toContain('inset')
    expect(変数('--glass-thumb-shadow')).not.toContain('0 0 0 1px rgb(0 0 0 / 14%)')
    expect(つまみ!).toMatch(/opacity:\s*0/)
    expect(つまみ!).toMatch(/pointer-events:\s*none/)
    expect(変数('--glass-thumb-blur')).toMatch(/blur\(/)
    expect(規則(".overlay-scroll-thumb[data-axis='y']")!).toMatch(/background-image:\s*var\(--glass-thumb-y\)/)
    expect(規則(".overlay-scroll-thumb[data-axis='x']")!).toMatch(/background-image:\s*var\(--glass-thumb-x\)/)
  })

  it('要望72：もっと透かし、ぼかしを減らして、後ろの情報がはっきり見える', () => {
    expect(変数('--glass-thumb-tint')).toBe('rgb(255 255 255 / 2%)')
    expect(変数('--glass-thumb-tint-hot')).toBe('rgb(255 255 255 / 6%)')
    const ぼかし = /blur\(([\d.]+)px\)/.exec(変数('--glass-thumb-blur'))
    expect(ぼかし, 'ぼかしの値が読めない').not.toBeNull()
    // 14px では後ろの字が読めなかった。わずかなゆがみだけ残す
    expect(Number(ぼかし![1])).toBeLessThanOrEqual(2)
  })

  it('つまみの層は、場所も背景も持たない', () => {
    const 層 = 規則('.overlay-scroll-layer')
    expect(層).not.toBeNull()
    expect(層!).toMatch(/position:\s*fixed/)
    expect(層!).toMatch(/pointer-events:\s*none/)
    expect(層!).not.toMatch(/background/)
    const 枠 = 規則('.overlay-scroll-frame')
    expect(枠).not.toBeNull()
    expect(枠!).not.toMatch(/background|opacity|filter|mask|clip-path/)
  })

  it('出ている間だけ、つまみを押せる', () => {
    const 出す = 規則('.overlay-scroll-frame[data-shown] > .overlay-scroll-thumb[data-active]')
    expect(出す).not.toBeNull()
    expect(出す!).toMatch(/opacity:\s*1/)
    expect(出す!).toMatch(/pointer-events:\s*auto/)
  })

  it('端末（xterm）のつまみも同じガラスで、スクロールしている間だけ出る', () => {
    const 帯 = 規則('.xterm .xterm-scrollable-element > .scrollbar.vertical')
    expect(帯).not.toBeNull()
    expect(帯!).toMatch(/opacity:\s*0 !important/)
    expect(帯!).toMatch(/pointer-events:\s*none !important/)
    expect(帯!).toMatch(/background:\s*transparent !important/)
    expect(素).toMatch(
      /\.xterm\[data-overlay-scrolling\]\[data-edge-y\] \.xterm-scrollable-element > \.scrollbar\.vertical,/,
    )
    expect(素).not.toMatch(/@media \(hover: hover\) and \(pointer: fine\) \{\n\s*\.xterm/)

    const つまみ = 規則('.xterm .xterm-scrollable-element > .scrollbar.vertical > .slider')
    expect(つまみ).not.toBeNull()
    expect(つまみ!).toMatch(/width:\s*10px !important/)
    expect(つまみ!).toMatch(/border-radius:\s*0 !important/)
    expect(つまみ!).toMatch(/background-image:\s*var\(--glass-thumb-y\) !important/)
    expect(つまみ!).toMatch(/border:\s*0 !important/)
    expect(つまみ!).toMatch(/backdrop-filter:\s*var\(--glass-thumb-blur\)/)
  })

  it('プレビュー（iframe）の中のつまみも、アプリと同じガラスの値を持つ', () => {
    const 平ら = (値: string) => 値.replace(/\s+/g, ' ')
    for (const 名前 of [
      '--glass-thumb-y',
      '--glass-thumb-x',
      '--glass-thumb-tint',
      '--glass-thumb-tint-hot',
      '--glass-thumb-edge',
      '--glass-thumb-shadow',
      '--glass-thumb-blur',
    ]) {
      expect(平ら(PREVIEW), `プレビューの係（preview_scroll.js）に ${名前} と同じ値が無い`).toContain(
        `${名前}:${平ら(変数(名前))}`,
      )
    }
  })
})
