import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * スクロールバーの作法が、**アプリ全体で1つ**であることを見張る。
 *
 * jsdom は CSS を当てないので、実際の見た目（太さ・色・矢印の有無）は撮らないと分からない。
 * ここは**決めた作法が消えていないこと**と、**箱ごとの上書きが戻っていないこと**を
 * テキストで見る（`index.css.test.ts` と同じ立場）。
 *
 * 2026-12-02 の総点検より前は、`.file-scroll`・`.slash-card`・Markdown のソースブロック
 * だけが自前の寸法を持ち、**それ以外のスクロール箱（一覧・会話・サイドバー・設定・
 * ダイアログ・メモ）はブラウザの既定のまま**だった。同じ画面に太さの違うバーが並び、
 * OS によっては上下の矢印まで出ていた。
 */
const INDEX = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')
const 素 = INDEX.replace(/\/\*[\s\S]*?\*\//g, '')

/** 規則の中身を、セレクタの `{` から対応する `}` まで取り出す。 */
function 規則(セレクタ: string): string | null {
  const 当たり = [...素.matchAll(new RegExp(`(^|\\n)${セレクタ.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{`, 'g'))]
  if (当たり.length !== 1) return null
  const 始め = 当たり[0].index! + 当たり[0][0].length
  const 終わり = 素.indexOf('\n}', 始め)
  return 素.slice(始め, 終わり)
}

describe('スクロールバーは、アプリ全体で1つの作法', () => {
  it('帯の太さ・つまみの色は :root の変数に1つだけ置く', () => {
    expect(素).toMatch(/--scroll-band:\s*12px;/)
    expect(素).toMatch(/--scroll-thumb:\s*rgb\(255 255 255 \/ 19%\);/)
    expect(素).toMatch(/--scroll-thumb-hover:\s*rgb\(255 255 255 \/ 30%\);/)
  })

  it('全体のスクロールバーは、つまみだけで、矢印を出さない', () => {
    const バー = 規則('::-webkit-scrollbar')
    expect(バー, '全体の ::-webkit-scrollbar の規則が見つからない').not.toBeNull()
    expect(バー!).toMatch(/width:\s*var\(--scroll-band\)/)
    expect(バー!).toMatch(/height:\s*var\(--scroll-band\)/)

    const 溝 = 規則('::-webkit-scrollbar-track,\n::-webkit-scrollbar-corner')
    expect(溝, '溝と角を透明にする規則が見つからない').not.toBeNull()
    expect(溝!).toMatch(/background:\s*transparent/)

    const ボタン = 規則('::-webkit-scrollbar-button')
    expect(ボタン, '矢印を消す規則が見つからない').not.toBeNull()
    expect(ボタン!).toContain('display: none')

    const つまみ = 規則('::-webkit-scrollbar-thumb')
    expect(つまみ).not.toBeNull()
    expect(つまみ!).toMatch(/background:\s*var\(--scroll-thumb\)/)
    expect(つまみ!).toContain('background-clip: content-box')

    const 載せた = 規則('::-webkit-scrollbar-thumb:hover')
    expect(載せた).not.toBeNull()
    expect(載せた!).toMatch(/background-color:\s*var\(--scroll-thumb-hover\)/)
  })

  it('つまみの色を、箱ごとに直書きしない', () => {
    /*
      **一度は3系統に分かれていた**（`.file-scroll` 19%・`.slash-card` 22%・
      `md-source-text` は地の12%）。色を1か所に寄せると、ダークの地を変えたときに
      全部が一緒に動く。ここは**全体の規則以外に `::-webkit-scrollbar-thumb` が
      無いこと**を数える（吹き出しの中は、変数の差し替えで対応する）。
    */
    const 全部 = [...素.matchAll(/::-webkit-scrollbar-thumb/g)]
    expect(全部.length, '較正が外れている（つまみの規則が0件）').toBeGreaterThan(0)
    // 全体の2つ（通常・hover）だけ。増やすなら、色は変数で差し替えること
    expect(全部.length, '箱ごとのつまみの色が戻っている').toBe(2)
  })

  it('標準プロパティは、擬似要素を持たないブラウザにだけ渡す', () => {
    /*
      **Chromium は `scrollbar-width` を見た瞬間に `::-webkit-scrollbar` を捨てる**
      （2026-09-06 に、これで帯の太さが1度も効かなかった）。全体へ広げた今も
      同じで、`@supports` の外に1つでも書くと、その要素だけ既定の太さへ戻る。
    */
    const 門の外 = 素.split('\n').filter((行) => /scrollbar-width:/.test(行))
    for (const 行 of 門の外) {
      const 位置 = 素.indexOf(行)
      const 手前 = 素.slice(0, 位置)
      expect(
        手前.lastIndexOf('@supports not selector(::-webkit-scrollbar)'),
        `@supports の外に scrollbar-width がある：${行.trim()}`,
      ).toBeGreaterThan(-1)
    }
  })

  it('横にだけ送る箱は、作法より強い規則でバーを消したまま', () => {
    const 隠す = /\.prose-dashboard pre > code::-webkit-scrollbar,\n\.prose-dashboard table::-webkit-scrollbar,[\s\S]*?\{\n\s*display: none;\n\}/.exec(素)
    expect(隠す, 'コード・表・タブ・[data-edge-fade] のバーを消す規則が見つからない').not.toBeNull()
  })
})
