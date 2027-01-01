import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const INDEX = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')
const 素 = INDEX.replace(/\/\*[\s\S]*?\*\//g, '')
const PREVIEW = readFileSync(
  resolve(process.cwd(), '../server/crates/server-core/src/preview_scroll.js'),
  'utf8',
)
const LENS = readFileSync(resolve(process.cwd(), 'src/lib/scrollLens.js'), 'utf8')
const 隠す指定 = /opacity|filter|mask|clip-path/

function 規則(セレクタ: string): string | null {
  const 当たり = [...素.matchAll(new RegExp(`(^|\\n)${セレクタ.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{`, 'g'))]
  if (当たり.length !== 1) return null
  const 始め = 当たり[0].index! + 当たり[0][0].length
  const 終わり = 素.indexOf('\n}', 始め)
  return 素.slice(始め, 終わり)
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

  it('つまみは「つかむ所」だけ：地・影・丸み・枠線を持たない', () => {
    const つまみ = 規則('.overlay-scroll-thumb')
    expect(つまみ, 'つまみの規則が見つからない').not.toBeNull()
    expect(つまみ!).toMatch(/border:\s*0;/)
    expect(つまみ!).toMatch(/border-radius:\s*0;/)
    expect(つまみ!).not.toMatch(/background|box-shadow|transition/)
    expect(つまみ!).toMatch(/pointer-events:\s*none/)
    expect(素).not.toMatch(/--glass-thumb/)
  })

  it('つまみの見た目はぼかしを使わず、後ろの画素を変位で曲げる', () => {
    expect(LENS).toContain('feDisplacementMap')
    expect(LENS).toContain("'backdrop-filter': `url(#${id})`")
    expect(LENS).not.toContain('blur(')
    expect(LENS).not.toContain('feGaussianBlur')
  })

  it('場の部品は、プレビューへそのまま埋め込める形：書き出しは1つで、import が無い', () => {
    expect(LENS.match(/^\s*export\b/gm)).toHaveLength(1)
    expect(LENS).toMatch(/^export function createScrollLens\(doc\)/m)
    expect(LENS).not.toMatch(/^\s*import\b|\bimport\(/m)
    expect(LENS.toLowerCase()).not.toContain('</script')
    expect(PREVIEW).toContain('/*SCROLL_LENS*/')
    expect(PREVIEW.toLowerCase()).not.toContain('</script')
  })

  it('場の祖先（つまみ・枠・層）に、後ろを見えなくする指定を付けない', () => {
    for (const セレクタ of [
      '.overlay-scroll-layer',
      '.overlay-scroll-frame',
      '.overlay-scroll-thumb',
      '.overlay-scroll-frame[data-shown] > .overlay-scroll-thumb[data-active]',
      '.overlay-scroll-terminal',
    ]) {
      const 中身 = 規則(セレクタ)
      expect(中身, `${セレクタ} の規則が見つからない`).not.toBeNull()
      expect(中身!, セレクタ).not.toMatch(隠す指定)
    }
  })

  it('強制カラーでは、出ているつまみと端末のつまみを塗って見せる', () => {
    const 始め = 素.indexOf('@media (forced-colors: active)')
    expect(始め).toBeGreaterThan(-1)
    const 中身 = 素.slice(始め, 素.indexOf('\n}', 始め))
    expect(中身).toMatch(
      /\.overlay-scroll-frame\[data-shown\] > \.overlay-scroll-thumb\[data-active\] \{\s*background:\s*CanvasText;/,
    )
    expect(中身).toMatch(/> \.scrollbar\.vertical > \.slider \{\s*background:\s*CanvasText !important;/)
  })

  it('つまみの層は、場所も背景も持たない', () => {
    const 層 = 規則('.overlay-scroll-layer')
    expect(層).not.toBeNull()
    expect(層!).toMatch(/position:\s*fixed/)
    expect(層!).toMatch(/pointer-events:\s*none/)
    expect(層!).not.toMatch(/background/)
    const 枠 = 規則('.overlay-scroll-frame')
    expect(枠).not.toBeNull()
    expect(枠!).not.toMatch(/background/)
  })

  it('出ている間だけ、つまみを押せる', () => {
    const 出す = 規則('.overlay-scroll-frame[data-shown] > .overlay-scroll-thumb[data-active]')
    expect(出す).not.toBeNull()
    expect(出す!).toMatch(/pointer-events:\s*auto/)
  })

  it('端末（xterm）のつまみも地を持たず、帯はスクロールしている間だけ出る', () => {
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
    expect(つまみ!).toMatch(/border:\s*0 !important/)
    expect(つまみ!).toMatch(/background:\s*transparent !important/)
    expect(つまみ!).not.toMatch(/box-shadow|backdrop-filter|background-image/)
  })

  it('プレビュー（iframe）の中のつまみも、地やガラスの値を持たず、同じ場を入れる', () => {
    expect(PREVIEW).not.toMatch(/--glass-thumb|backdrop-filter|box-shadow|background-image|blur\(|opacity:/)
    expect(PREVIEW).toContain('createScrollLens(document)')
  })
})
