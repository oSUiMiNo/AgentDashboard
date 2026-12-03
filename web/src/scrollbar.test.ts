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
    expect(素).toMatch(/--scroll-ink:\s*rgb\(255 255 255 \/ 19%\);/)
    expect(素).toMatch(/--scroll-ink-hover:\s*rgb\(255 255 255 \/ 30%\);/)
  })

  it('全体のスクロールバーは、つまみだけで、矢印を出さない', () => {
    const バー = 規則('::-webkit-scrollbar')
    expect(バー, '全体の ::-webkit-scrollbar の規則が見つからない').not.toBeNull()
    expect(バー!).toMatch(/width:\s*var\(--scroll-band\)/)
    expect(バー!).toMatch(/height:\s*var\(--scroll-band\)/)
    // **帯そのものの地も塗らない。** 溝（`-track`）だけでなく帯の地も空けておくと、
    // 作法（つまみだけ見える）がブラウザの既定の塗りに左右されない
    expect(バー!).toMatch(/background:\s*transparent/)

    const 溝 = 規則('::-webkit-scrollbar-track,\n::-webkit-scrollbar-corner')
    expect(溝, '溝と角を透明にする規則が見つからない').not.toBeNull()
    expect(溝!).toMatch(/background:\s*transparent/)

    const ボタン = 規則('::-webkit-scrollbar-button')
    expect(ボタン, '矢印を消す規則が見つからない').not.toBeNull()
    expect(ボタン!).toContain('display: none')

    const つまみ = 規則('::-webkit-scrollbar-thumb')
    expect(つまみ).not.toBeNull()
    expect(つまみ!).toMatch(/background:\s*transparent/)
    expect(つまみ!).toContain('background-clip: content-box')
  })

  it('つまみは、その箱に触れている間だけ見える', () => {
    /*
      **2026-12-02 の利用者の指定。** 「スクロール対象の範囲にマウスオーバーしたときだけ
      表示し、他の時は見えないように」。

      **印（`data-scroll-hot`）で切り替える。** `:hover` では駄目だった——Chromium は
      帯を合成器の側で描き、`:hover` の変化では描き直さない（この日、画素で実測）。
      印は `lib/scrollHot.ts` が、載っている箱とその祖先に付ける。
    */
    const 触れた = 規則('[data-scroll-hot]::-webkit-scrollbar-thumb')
    expect(触れた, '触れた箱だけつまみを出す規則が見つからない').not.toBeNull()
    expect(触れた!).toMatch(/background:\s*var\(--scroll-ink\)/)

    const 深く = 規則('[data-scroll-hot]::-webkit-scrollbar-thumb:hover')
    expect(深く, 'つまみに載せたときの色の規則が見つからない').not.toBeNull()
    expect(深く!).toMatch(/background-color:\s*var\(--scroll-ink-hover\)/)
  })

  it('擬似要素を持たないブラウザも、触れたときだけ見える', () => {
    /*
      **Firefox は擬似要素の `:hover` が使えない**ので、`scrollbar-color` を箱ごとに
      渡し直す。`*` で全要素に透明を宣言しておくのが肝で、宣言を抜くと
      **親から色を受け継いで、触れていない箱まで見える**。
    */
    const 門の中 = /@supports not selector\(::-webkit-scrollbar\) \{\n([\s\S]*?)\n\}/
      .exec(素)
    expect(門の中, '標準プロパティの門が見つからない').not.toBeNull()
    expect(門の中![1]).toMatch(/scrollbar-color:\s*transparent transparent;/)
    expect(門の中![1]).toMatch(/\[data-scroll-hot\] \{\n\s*scrollbar-color:\s*var\(--scroll-ink\) transparent;/)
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
    // 全体の3つ（素・触れた箱・つまみに載せた）だけ。増やすなら、色は変数で差し替えること
    expect(全部.length, '箱ごとのつまみの色が戻っている').toBe(3)
  })

  it('端末（xterm）自身の帯も、触れている間だけ見える', () => {
    /*
      **xterm 6 は `::-webkit-scrollbar` ではなく自前の帯を描く**（`.xterm-scrollable-element >
      .scrollbar.vertical`）。そのままだと、書いた直後に見せて800msかけて消えるので、
      **触れていないのに見える時間**ができる。全体の作法へ合わせる（2026-12-02 の
      レビュー対応）。触る端末（hover の無い機械）は、そのままだと帯を一度も見せられない
      ので除く。
    */
    expect(素).toContain('.xterm .xterm-scrollable-element > .scrollbar.vertical')
    expect(素).toContain(
      '.xterm[data-scroll-hot][data-edge-y] .xterm-scrollable-element > .scrollbar.vertical',
    )
    expect(素).toMatch(/\.xterm\[data-scroll-hot\]\[data-edge-y\][\s\S]{0,180}opacity: 1 !important/)
  })

  it('端末のつまみは、他の箱と同じ「6px・角丸・地＋白19%」に揃える', () => {
    /*
      **2026-12-03 の利用者の指摘**：「ターミナルビューのスクロールバーの挙動がおかしい。
      なぜか角が四角いし、ドラッグで掴んだ時しか動かない」。

      xterm 6 のつまみは自前の `<div>`（`.slider`）なので、`::-webkit-scrollbar-thumb` の
      規則が届かない。既定は**帯いっぱいの14px・直角**で、さらに**つまみが帯の大半を
      覆う**ため、帯を押したつもりのクリックがつまみに当たって何も起きない
      （＝掴んでドラッグしたときだけ動くように見える）。

      寸法は xterm がインライン（`left: 0; width: 14px`）で書くので、`left: auto` と
      `!important` が要る。**見える幅を6pxへ細めると、左右に4pxずつ帯が残り、そこを押すと
      xterm 本来の頁送りが効く。**
    */
    const 規則 = 素.match(
      /\.xterm \.xterm-scrollable-element > \.scrollbar\.vertical > \.slider \{([^}]*)\}/,
    )
    expect(規則, 'つまみの規則が消えている（端末の帯が既定の14px・直角に戻る）').not.toBeNull()
    const 中身 = 規則![1]
    expect(中身).toContain('left: auto !important')
    // 右の位置は帯の幅（14px）から導く。直書きの 4px に戻すと、帯幅が変わったとき気づけない
    expect(中身).toContain('right: calc((14px - 6px) / 2) !important')
    expect(中身).toContain('width: 6px !important')
    expect(中身).toContain('border-radius: 999px !important')
    expect(中身).toContain('background: var(--scroll-ink) !important')
    // 触れたときは、他の箱と同じ 30%
    expect(素).toMatch(
      /\.xterm \.xterm-scrollable-element > \.scrollbar\.vertical > \.slider:hover[\s\S]{0,120}var\(--scroll-ink-hover\) !important/,
    )
  })

  it('端末の帯は、隠れている間はクリックを吸わない（触れば出て押せる）', () => {
    /*
      **隠れている帯に `pointer-events: auto` を残すと、右端の14pxがクリックを吸う。**
      スクロールバックがまだ無い端末（`data-edge-y` が付かない）では帯が一度も
      見えないので、**端末の文字を選べない帯**になる（2026-12-03 のレビュー）。

      隠れていても、指をその上へ運べば下の端末に `pointerover` が当たって印が付き、
      帯が現れて押せる（実測）。だから `none` のままでよい。

      **規則の中身をそれぞれ取り出して見る。** 同じ selecter が2つあるので、
      `[\s\S]{0,200}` の窓で探すと隣の規則の値を拾う（レビューで指摘）。
    */
    const 隠す = 素.match(/\.xterm \.xterm-scrollable-element > \.scrollbar\.vertical \{([^}]*)\}/)
    const 見せる = 素.match(
      /\.xterm\[data-scroll-hot\]\[data-edge-y\] \.xterm-scrollable-element > \.scrollbar\.vertical \{([^}]*)\}/,
    )
    expect(隠す, '隠す規則が消えている').not.toBeNull()
    expect(見せる, '見せる規則が消えている').not.toBeNull()
    expect(隠す![1]).toContain('opacity: 0 !important')
    expect(隠す![1]).toContain('pointer-events: none !important')
    expect(見せる![1]).toContain('opacity: 1 !important')
    expect(見せる![1]).toContain('pointer-events: auto !important')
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
