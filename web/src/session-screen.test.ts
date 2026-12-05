import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * セッション画面の見た目を、**テキストとして**確かめる（細かい修正 設計§5）。
 *
 * jsdom はカスケードを解決しないので、画面から計算後の値を読むことはできない。
 * ここで見られるのは**そう書いてあること**まで——実際にどう見えるかは E2E と実機の目で
 * 確かめる（`e2e/transcript.spec.ts` ／ `e2e/dashboard.spec.ts`）。
 */
function 読む(name: string): string {
  return readFileSync(resolve(process.cwd(), 'src', name), 'utf8')
}
/** コメントを落とす。中に `{}` が入っているので、先に消さないと分割が狂う */
const 素 = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '')

const INDEX = 素(読む('index.css'))
const CONTROLS = 素(読む('controls.css'))
const SESSION = 読む('components/SessionView/SessionView.tsx')
const TERMINAL = 読む('components/TerminalPane/TerminalPane.tsx')
const TREE = 読む('components/TranscriptTree/TranscriptTree.tsx')
const ROW = 読む('components/TranscriptTree/TranscriptRow.tsx')
/** `DESIGN.md` はリポジトリの根に在る（`web/` からは1つ上） */
const DESIGN = readFileSync(resolve(process.cwd(), '..', 'DESIGN.md'), 'utf8')

describe('吹き出しの横幅（§5-1）', () => {
  it('下限があり、上限と同じ土俵で書いてある', () => {
    // 素の `20em` だと狭い画面で**下限が上限を追い越して枠から出る**。
    // `min()` で下限のほうを譲る。**数字より、この形が守りたいもの**である
    // （下限は 25 → 20 へ変わった。2026-09-05・利用者の指定）
    const 規則 = /\.speech-bubble \{([\s\S]*?)\n\}/.exec(INDEX)
    expect(規則, '.speech-bubble が見つからない').not.toBeNull()
    expect(規則![1]).toMatch(/min-width:\s*min\(20em,\s*70%\)/)
  })

  it('上限は、人が 70%・機械が 77%', () => {
    // **1.1倍は機械だけ**（2026-09-06・利用者の指定「人間の方は今のまま」）。
    // 数は字で書く——実装の定数から組み立てると、一緒に動いて通ってしまう
    expect(ROW).toContain("machine ? 'max-w-[77%]' : 'max-w-[70%]'")
  })
})

describe('吹き出しの形（2026-12-02・利用者の指定でしっぽをやめた）', () => {
  /*
    **突き出る「しっぽ」をやめ、話し手の側の角だけ丸みを落とす**
    （利用者の「飛び出ている（突き出している）形状ではなくして、他の３隅よりは丸くない
    （角ばっている）くらいの形で」）。

    **形は角丸だけで作る。** 擬似要素で外へ張り出させると、当たり判定の話（`clip-path`）や
    帯の擬似要素の取り合いがまた付いてくる。
  */
  it('突き出るしっぽを持たない', () => {
    expect(INDEX).not.toContain('.speech-bubble::after')
    expect(INDEX).not.toContain('.speech-bubble-machine::after')
    expect(INDEX).not.toContain('--bubble-tail')
  })

  it('人と機械で、話し手の側の角だけ丸みを落とす', () => {
    const 人 = /\.speech-bubble \{([\s\S]*?)\n\}/.exec(INDEX)
    expect(人, '.speech-bubble が見つからない').not.toBeNull()
    expect(人![1]).toContain('--bubble-square: 0.25rem')
    expect(人![1]).toContain('border-top-right-radius: var(--bubble-square)')
    // `0` にしない（切り落とした四角い箱に見えるため）
    expect(人![1]).not.toContain('border-top-right-radius: 0')

    const 機械 = /^\.speech-bubble-machine \{([\s\S]*?)\n\}/m.exec(INDEX)
    expect(機械, '.speech-bubble-machine が見つからない').not.toBeNull()
    expect(機械![1]).toContain('border-top-left-radius: var(--bubble-square)')
    // 右上は元の丸みへ戻す（人と左右を入れ替える）
    expect(機械![1]).toContain('border-top-right-radius: var(--bubble-radius)')
  })
})

describe('機械の吹き出しの地（2026-09-06・鮮やかにした）', () => {
  // **行頭に錨を打つ。** `.speech-bubble.speech-bubble-machine {`（文字の大きさを
  // 上書きしている2クラスの規則）にも同じ字面が含まれるので、錨が無いと**先に
  // 書いてあるほうへ当たる**。ここで読みたいのは、地の色を持つ単クラスの規則である
  const 規則 = /^\.speech-bubble-machine \{([\s\S]*?)\n\}/m.exec(INDEX)

  it('濁っていた古い色は、どこにも残っていない', () => {
    // 前は `#4a3410`＝C=0.060 で、人の青（C=0.106）の56%しか彩度が無かった
    expect(INDEX).not.toContain('#4a3410')
  })

  it('採用した色になっている', () => {
    expect(規則, '.speech-bubble-machine が見つからない').not.toBeNull()
    expect(規則![1]).toContain('#714904')
  })

  it('地は1箇所でしか持たない', () => {
    // 本体・しっぽ・中のコードが全部この1変数から引く（設計§6-4）。
    // **2箇所になった時点でずれる**
    expect((INDEX.match(/#714904/g) ?? []).length).toBe(1)
  })
})

describe('種別ごとの地（2026-09-06・利用者の指定）', () => {
  /*
    **規則の中身を取り出して見る**（`DESIGN.md` §40.6）。`INDEX` 全体を探すと、
    別の場所の同じ字に当たって**消しても落ちない**——同じ空振りを3度踏んでいる。
  */
  const 取り出す = (種別: string) =>
    new RegExp(
      `\\.speech-bubble\\.speech-bubble-machine\\[data-origin='${種別}'\\] \\{([\\s\\S]*?)\\n\\}`,
    ).exec(INDEX)

  it('サブエージェントの報告は、利用者が名指しした地になる', () => {
    // 数は字で書く。実装の定数から組み立てると、一緒に動いて通ってしまう
    //
    // **この色だけ、小さい字の床（4.5）を満たしていない**（地 4.10／コード地 3.51／
    // 名乗り 3.57）。利用者が「コントラストは若干妥協」と明示したうえで名指しした
    // `#D17A0F` と、その1つ前の `#9F5000` の**中点**である（`DESIGN.md` §45.6）。
    // **満たしていないことを承知で置いている**ので、「床を満たすように直す」と
    // 読んで勝手に暗くしないこと
    const 規則 = 取り出す('task_notification')
    expect(規則, "[data-origin='task_notification'] が見つからない").not.toBeNull()
    expect(規則![1]).toContain('#b86508')
  })

  it('他セッションからは、渡された朱を暗くした地になる', () => {
    const 規則 = 取り出す('peer')
    expect(規則, "[data-origin='peer'] が見つからない").not.toBeNull()
    expect(規則![1]).toContain('#bb3924')
  })

  it('その他の機械は、琥珀のまま', () => {
    // 利用者の指定は「**その他は今のままでOK**」。**種別ごとの規則は2つだけ**で、
    // 3つ目が生えたら「その他は今のまま」が破れている
    const 種別つき = INDEX.match(/\.speech-bubble-machine\[data-origin=/g) ?? []
    expect(種別つき.length).toBe(2)
  })

  it('どの地も1箇所でしか持たない', () => {
    expect((INDEX.match(/#b86508/g) ?? []).length).toBe(1)
    expect((INDEX.match(/#bb3924/g) ?? []).length).toBe(1)
  })

  it('名乗りの行は、地から作る', () => {
    /*
      **琥珀を直に書くと、朱やオレンジの上で濁る。** 地が3色になった以上、
      名乗りも地から引かないと1箇所主義が破れる（設計§16-2）。
    */
    const 規則 = /\.speech-bubble-machine \[data-testid='origin-label'\] \{([\s\S]*?)\n\}/.exec(
      INDEX,
    )
    expect(規則, 'origin-label の規則が見つからない').not.toBeNull()
    expect(規則![1]).toContain('var(--bubble-ground)')
    // TSX 側に色が残っていると、CSS と2箇所になって必ずずれる
    expect(ROW).not.toContain('text-amber-200/80')
  })
})

describe('コードの見せ方（2026-09-06・参考へそっくり寄せた）', () => {
  it('インラインとブロックが同じ地を使う', () => {
    /*
      **参考（ChatGPT）は2つを同色にしている**——実測でどちらも `#2e5183` だった。
      前はブロックだけ暗くしており（地＋黒12%）、**そこが最も食い違っていた**。
    */
    const code = /\.prose-dashboard code \{([\s\S]*?)\n\}/.exec(INDEX)
    const pre = /\.prose-dashboard pre \{([\s\S]*?)\n\}/.exec(INDEX)
    expect(code![1]).toContain('var(--code-ground')
    expect(pre![1]).toContain('var(--code-ground')
    // 暗くする書き方が残っていないこと
    expect(INDEX).not.toContain('black 12%')
  })

  it('吹き出しの中では、地から実測どおりの割合で作る', () => {
    /*
      参考の実測を sRGB で解くと、**どちらも「地＋白」の単純な混色**だった。

      ```
      #173e76 + 白10% = #2e5183   （インライン／ブロック）
      #173e76 + 白19% = #436390   （つまみ）
      ```

      **`in srgb` で書く。** 係数を sRGB のチャンネル値から解いたので、`in oklch` に
      すると同じ数字でも別の色になる
    */
    const 規則 = /\.speech-bubble \{\n\s*--code-ground([\s\S]*?)\n\}/.exec(INDEX)
    expect(規則, '--code-ground を定める規則が見つからない').not.toBeNull()
    expect(規則![0]).toContain('in srgb, var(--bubble-ground) 90%, white')
    expect(規則![0]).toContain('in srgb, var(--bubble-ground) 81%, white')
  })

  it('コードと表は横スクロールバーを出さず、見切れている側をぼかす', () => {
    /*
      **2026-09-30 に覆った。** 前は参考（2026-09-06）どおり 12px の帯を出していたが、
      利用者の指定で出さなくした（見切れている側をぼかせば送れることは分かる、帯の分だけ
      下に余白ができる）。スクロールしているのは `pre` ではなく中の `code`——`pre` の地と
      角丸まで一緒に薄くしないため。
    */
    expect(INDEX).toMatch(/\.prose-dashboard pre \{[^}]*overflow: hidden;/)
    expect(INDEX).toMatch(/\.prose-dashboard pre code \{[^}]*display: block; overflow-x: auto;/)
    const 隠す = /\.prose-dashboard pre > code::-webkit-scrollbar,\n\.prose-dashboard table::-webkit-scrollbar,[\s\S]*?\{\n\s*display: none;\n\}/.exec(INDEX)
    expect(隠す, 'コードと表のスクロールバーを隠す規則が見つからない').not.toBeNull()
    expect(INDEX).toMatch(/\[data-edge='end'\] \{\n\s*--edge-x-mask: linear-gradient\(to right/)
    expect(INDEX).toMatch(/\[data-edge='start'\] \{\n\s*--edge-x-mask: linear-gradient\(to right/)
    // **横と縦が同じ箱に要るときは、2枚を交差させる**（エディタの横送りと縦送り）
    expect(INDEX).toMatch(
      /\[data-edge\]\[data-edge-y\] \{\n\s*mask-image: var\(--edge-x-mask\), var\(--edge-y-mask\);/,
    )
    expect(INDEX).not.toMatch(/\.prose-dashboard pre::-webkit-scrollbar/)
  })

  it('標準プロパティは、擬似要素を持たないブラウザにだけ渡す', () => {
    /*
      **これが「太さが足りない」の原因だった**（2026-09-06）。`scrollbar-width` /
      `scrollbar-color` を初期値以外にすると、**Chromium は `::-webkit-scrollbar` を
      丸ごと無視する**。前は両方を素で書いていたので `height` が1度も効かず、
      Chromium が決めた `thin` の細さがそのまま出ていた。

      **数えるのは「素で書かれた `scrollbar-width` が0個」。** 規則を1つ直しても
      別の規則に残っていれば意味が無いので、**ファイル全体で数える**——ここだけは
      全体を見るのが正しい（上の空振りとは向きが逆で、**残っていたら落とす**）。
    */
    const 素 = INDEX.replace(/\/\*[\s\S]*?\*\//g, '')
    const 全部 = [...素.matchAll(/scrollbar-width:/g)]
    expect(全部.length, 'scrollbar-width が1つも無い（較正が外れている）').toBeGreaterThan(0)
    for (const 当たり of 全部) {
      const 手前 = 素.slice(0, 当たり.index)
      const 直前の門 = 手前.lastIndexOf('@supports not selector(::-webkit-scrollbar)')
      expect(直前の門, `素で書かれた scrollbar-width がある（位置 ${当たり.index}）`).toBeGreaterThan(-1)
      // その門の中に居ること——門より後に閉じ括弧だけの行が来ていたら外へ出ている
      expect(手前.slice(直前の門)).not.toMatch(/\n\}\n\}/)
    }
  })
})

describe('APIのエラーの地（§14-2）', () => {
  it('エラーの器だけが地を持ち、地は薄いまま', () => {
    /*
      **赤い字だけでは「もう少し目立たせて」に届かない**（利用者の指定）。この器は
      普段 `--shell-ground` が透明で字が浮いているので、エラーのときだけ地を1枚持たせる。

      **`INDEX` 全体に対して探さないこと。** `--shell-ground` は `.body-shell` 側にも
      あるので、**エラーの規則から消しても文字列は残る**——同じ空振りを2度踏んでいる
      （2026-09-06）。**規則の中身を取り出してから見る。**
    */
    const 規則 = /\.body-shell-error \{([\s\S]*?)\n\}/.exec(INDEX)
    expect(規則, 'エラーの器の規則が見つからない').not.toBeNull()
    // 色は既にこの画面がエラーへ当てているもの。新しい色を増やしていない
    expect(規則![1]).toContain('var(--color-red-400)')
    // **地は薄いまま。** 濃くすると赤い字とのコントラストが 4.5:1 へ寄り、
    // 目立たせるはずが読めなくなる
    const 濃さ = /var\(--color-red-400\)\s+(\d+)%/.exec(規則![1])
    expect(濃さ, '地の濃さが読み取れない').not.toBeNull()
    expect(Number(濃さ![1])).toBeLessThanOrEqual(20)
    // 地を持たせたぶん、字が縁に貼り付かないよう縦の余白を足す
    expect(規則![1]).toContain('padding:')
  })

  it('縁も影も足していない（§33 を踏まない）', () => {
    // 器そのものが装飾として立ち上がると「情報より装飾が目立つ」へ寄る。
    // **地1枚と字の色の2つで足りる**
    const 規則 = /\.body-shell-error \{([\s\S]*?)\n\}/.exec(INDEX)
    expect(規則![1]).not.toMatch(/border:|box-shadow:|outline:/)
  })
})

describe('読まれる前の取り消し（§15-2）', () => {
  it('地は待ちと同じで、区別は打ち消し線という形で付ける', () => {
    /*
      **同じ言葉で説明できる状態は同じ色にする**（`DESIGN.md` §11.2）。待ちも取り消しも
      「claude に読まれていない」の一言で説明できるので、地は同じ。**分けるのは形。**
    */
    const 地 = /\.speech-bubble\.speech-bubble-cancelled \{([\s\S]*?)\n\}/.exec(INDEX)
    expect(地, '取り消しの地の規則が見つからない').not.toBeNull()
    expect(地![1]).toContain('calc(c * 0.3)')
    const 待ち = /\.speech-bubble\.speech-bubble-queued \{([\s\S]*?)\n\}/.exec(INDEX)
    expect(地![1].trim(), '待ちと同じ地であること').toBe(待ち![1].trim())
  })

  it('打ち消し線は、クラスではなく data-testid の本文へ当てる', () => {
    /*
      **`row-body` はクラスではない。** `.row-body` と書くと**永久に当たらず**、型検査も
      素通りする——実際に一度そう書いた（同じ空振りをスクロールバーで2度踏んでいる）。
    */
    const 線 = /\.speech-bubble-cancelled \[data-testid='row-body'\] \{([\s\S]*?)\n\}/.exec(INDEX)
    expect(線, '打ち消し線の規則が見つからない（セレクタが当たっていない）').not.toBeNull()
    expect(線![1]).toContain('line-through')
    // **字は読めるまま。** 線で潰さない
    expect(線![1]).toContain('text-decoration-color')
  })
})

describe('「履歴」の帯（§5-2）', () => {
  it('帯が消えている', () => {
    // 件数以外に何も出していなかった（要件2）
    expect(TREE).not.toContain('transcript-heading')
    expect(INDEX).not.toContain('.transcript-heading')
  })

  it('新しい帯を建てていない', () => {
    // **消したものの代わりに別の帯を建てると、消したかったものがそのまま戻る**
    expect(TREE).not.toMatch(/transcript-(band|header|title)\b/)
  })

  it('床の見出しは、画面の帯が引き受けている', () => {
    // §13.2 の Section Title（15〜18px / Semibold）。`text-[15px]`
    const h2 = /data-testid="project-name"\s*\n\s*className="([^"]*)"/.exec(SESSION)
    expect(h2, 'project-name の見出しが見つからない').not.toBeNull()
    expect(h2![1]).toContain('text-[15px]')
    expect(h2![1]).toContain('font-semibold')
  })

  it('履歴の器は、四角い枠を持たない', () => {
    /*
      **2026-12-02 に利用者の指定で外した**（「個の枠線要らない。消す分、内容の表示を
      少し広くして」「隣り合ってるターミナルどうし（構造化ビューどうし）の区切り線は
      残しといてね」）。前は §12.3 の「紙の厚み」として `border` と影を4辺へ置いていたが、
      区画の区切り線と二重になり、読む面の左右も細っていた。

      **区画どうしの区切り線は、ここの話ではない**——あちらは区画の器が持つ。
    */
    const 器 = /className="(transcript-panel[^"]*)"/.exec(TREE)
    expect(器, '履歴の器の class が見つからない').not.toBeNull()
    expect(器![1]).not.toMatch(/\b(border|rounded)\b/)
    expect(INDEX).not.toMatch(/\.transcript-panel \{[\s\S]*?box-shadow:/)
  })

  it('構造化ビューと端末は、横に送らない', () => {
    /*
      **2026-12-02 の利用者の指定**（「構造化ビューで下に横のスクロールバーが出るタイミングが
      時々ある…横スクロールしなくてよい仕組みにして。構造化ビューとターミナルビューの
      横スクロールは撤廃して」）。

      帯だけ消すと**端の字が読めなくなる**ので、両方やる——器は `overflow-x: hidden`、
      長い語は `overflow-wrap: anywhere`（`pre` は除く。あちらは折らずに横へ送る §40.8）。
    */
    const 器 = /className="(transcript-panel[^"]*)"/.exec(TREE)![1]
    expect(器).toContain('overflow-x-hidden')
    expect(器).toContain('overflow-y-auto')
    expect(器).not.toMatch(/\boverflow-auto\b/)
    expect(TERMINAL).toContain('overflow-x-hidden')
    expect(INDEX).toMatch(/\.prose-dashboard \{\n\s*overflow-wrap: anywhere;/)
    expect(INDEX).toMatch(/\.prose-dashboard pre,[\s\S]{0,60}\{?[\s\S]{0,40}overflow-wrap: normal;/)
  })
})

describe('選択の印（§5-3・2026-09-06 に器から記号へ移した）', () => {
  it('器には、縦線も地の変化も残っていない', () => {
    /*
      **【2026-09-06】利用者の指定で、器の印を外した**（「畳み込みを展開した際に
      吹き出しの色が変わる仕様は無しにしてほしい。あと左の水色の縦線もいらない」）。

      **2026-09-04 の「行から器へ移す」では足りなかった**ということである。移した先でも
      「ださい」が残ったので、**器から降ろした**。
    */
    expect(INDEX).not.toMatch(/\[data-body-open='true'\] \.row-shell \{/)
    expect(INDEX).not.toMatch(/\[data-expanded='true'\] \.row-shell \{/)
    // 行そのものへ当てる規則も無いこと（こちらは 2026-09-04 に外したまま）
    expect(INDEX).not.toMatch(/\[data-body-open='true'\] \{/)
  })

  it('Selected は、開いた行の記号が Primary Accent になることで残っている', () => {
    /*
      **消したのは置き場所であって Selected ではない。** §27.3 の候補のうち利用者が
      却下したのは「背景 Tint」と「左側の Accent」の2つで、**「状態バッジ」は残っている**
      ——記号（`›` / `⌄`）がそれにあたる。

      これが無いと `DESIGN.md` §8 の床「目に見える反応3つ」が2つに落ちる。
    */
    const 規則 =
      /\[data-testid='transcript-row'\]\[data-expanded='true'\] \.chevron-mark \{([\s\S]*?)\n\}/.exec(
        INDEX,
      )
    expect(規則, '記号へ当てる規則が見つからない').not.toBeNull()
    // 新しい色を増やしていない（`.slash-command` と同じシアン）
    expect(規則![1]).toContain('#3dd9e6')
  })

  it('記号は3箇所すべてが印を持っている', () => {
    // **1つでも付け忘れると、その種別だけ開いても印が出ない**——2026-09-04 に
    // 器へ移したときも、同じ形で「ツールコールと未知の行だけ印が出ない」を踏んでいる
    expect(ROW.match(/chevron-mark/g) ?? []).toHaveLength(3)
  })

  it('本文を持つ種別は、どれも器を持っている', () => {
    /*
      **印は器から降りたが、器そのものは残す。** ここは帯を敷く場所でもあるので、
      外すと畳みの見た目が壊れる。

      内訳：`MarkdownBody` が4（吹き出し・`body-shell`・素を字下げの有無で2度）、
      ツールコールが1、未知が1。**サブエージェントは本文を持たない**ので対象外。
    */
    expect(ROW.match(/row-shell/g) ?? []).toHaveLength(6)
    expect(ROW).toContain('speech-bubble row-shell')
    expect(ROW).toContain('body-shell row-shell')
    expect(ROW).toContain('row-shell mt-1 ml-6 space-y-2')
    // **器ごとに名指しで見る。** 以前は `row-shell[^"]*max-h-64` という緩い並びで
    // 見ていたが、コメント中の語をまたいで一致し、**器を消しても緑**になっていた
    expect(ROW).toContain('record-scope row-shell mt-1 ml-6 text-xs')
    expect(ROW).toContain('max-h-64 overflow-auto')
  })

  it('Hover と Pressed はそのまま残っている', () => {
    // 印を作り直しても、§8 の床「目に見える反応3つ」の他の2つを巻き添えにしない
    // Hover は Tailwind なので TSX 側、Pressed は `index.css` の §27.4
    expect(ROW).toContain('hover:bg-muted/40')
    expect(INDEX).toContain('scale(0.99)')
  })

  it('押せない見出しは、乗せても明るくならない', () => {
    // 2026-12-03。開けない行（子の無い思考・画像など）の見出しは札にすぎない。素の `hover:` だと
    // `disabled` でも明るくなり、押せるものに見える（ガイドラインの床「押せないものを押せる見た目にしない」）
    expect(ROW).toContain('enabled:hover:bg-muted/40 flex w-full')
  })
})

describe('ターミナルの背景（§5-4）', () => {
  it('古い色がどこにも残っていない', () => {
    // **同じ色が2箇所に別々に書かれていた。** 片方だけ直すと、端末の外周にだけ古い色が残る
    expect(素(TERMINAL)).not.toContain('#0b0f14')
  })

  it('端末側はアプリの地と同じ値で塗る（透明にしない）', () => {
    // 透かすと裏の要素が透けて文字が読めなくなる。**同じ色で塗る**ほうが結果が安定する
    expect(TERMINAL).toContain("theme: { background: '#121214' }")
    expect(素(TERMINAL)).not.toMatch(/background:\s*'transparent'/)
  })

  it('入れ物の側は変数から取る（リテラルを増やさない）', () => {
    expect(TERMINAL).toContain('bg-background')
  })
})

describe('操作列（§5-5）', () => {
  it('絵の大きさが 14px に揃っている', () => {
    // ゴミ箱だけ無指定で 16px になっていた
    expect(SESSION).toContain('<TrashGlyph className="size-3.5" />')
    // 電源の絵は共有部品の側にある（フェーズ1で `ui/power-button.tsx` へ切り出した）
    expect(読む('components/ui/power-button.tsx')).toContain('<PowerGlyph className="size-3.5" />')
  })

  it('群の間は、群の中より広い', () => {
    // `DESIGN.md` §15.3「細線1本で区切らず、**間隔で群を切る**」
    expect(SESSION).toContain('ml-3 flex shrink-0 items-center gap-2')
  })

  it('平らな器を、電源側の質感へ寄せてある', () => {
    expect(CONTROLS).toMatch(/\.ops-raised \{[\s\S]*?box-shadow:/)
    // 拡大縮小・終了・**枝分かれ**（ブランチ設計§7-2）・**メモ**の4つ。電源は別の器を持っている
    expect(SESSION.match(/ops-raised/g) ?? []).toHaveLength(4)
  })

  it('塗るのは電源の点灯だけ（4つとも同じ盛り上がりにしない）', () => {
    // `DESIGN.md` §15.1。寄せた器は**輪郭だけ**で、地を塗らない
    const 規則 = /\.ops-raised \{([\s\S]*?)\n\}/.exec(CONTROLS)
    expect(規則![1]).not.toMatch(/\n\s*background:\s*(?!image)/)
    expect(規則![1]).not.toContain('--power-lit')
  })

  it('28px の箱の外へはみ出さない（枠は内側に描く）', () => {
    // `dashboard.spec.ts` が「ボタンの見た目を変えても行の高さは変わらない」を見張っている
    const 規則 = /\.ops-raised \{([\s\S]*?)\n\}/.exec(CONTROLS)
    expect(規則![1]).not.toMatch(/\n\s*border:/)
    expect(規則![1]).toContain('inset 0 0 0 1px')
  })

  it('電源を大きくしていない', () => {
    expect(CONTROLS).toContain('inline-size: 1.75rem')
  })
})

describe('区画のあいだの仕切り線（項目4・`DESIGN.md`「区画のあいだの仕切り線」）', () => {
  /** 線を引く規則の中身。**素**（コメントを落としたもの）から採る */
  const 線の規則 = () => {
    const m =
      /section\[data-reorder-kind='section'\] ~ section\[data-reorder-kind='section'\]::before \{([\s\S]*?)\n\}/.exec(
        INDEX,
      )
    expect(m, '仕切り線の規則が見つからない').not.toBeNull()
    return m![1]
  }

  it('平らな区間の濃さが、床（既存の中立の境界色）を下回っていない', () => {
    // **起点をそのまま床にする**ので、ゼロへ落ちる形が構造的に作れない。
    // 台形の「平らな区間」＝グラデーションの中間2つの停止点である
    const 中身 = 線の規則()
    expect(中身).toMatch(/var\(--border\)\s+var\(--rail-divider-fade\)/)
    expect(中身).toMatch(/var\(--border\)\s+calc\(100% - var\(--rail-divider-fade\)\)/)
  })

  it('平らな区間の濃さが、天井を上回っていない', () => {
    // **床だけを見張ると、濃くなりすぎる向きの壊れ方が素通りする。**
    // 色を直書きせず `--border` だけを使っていれば、天井（白の15%）は自動的に満たされる
    const 中身 = 線の規則()
    expect(中身, '色を直書きしている').not.toMatch(/oklch\(|rgba?\(|#[0-9a-fA-F]{3,8}\b/)
  })

  it('先頭の判定が `:not(:first-child)` で書かれていない', () => {
    // レールには**区画以外の兄弟**（ファイルの列・並べ替え失敗の知らせ・
    // 「セッションはありません」の1行）が混ざる。素朴に「最初の子でなければ出す」と
    // 書くと、**区画が1本しか無いのに線が出る**
    // **セレクタそのものを見る。** 「見つからなければ素通り」という書き方にすると、
    // 実装が `:not(:first-child)` へ変わったときに**当たりが消えて緑のまま**になる
    expect(INDEX, '区画の選び方に :first-child が混ざっている').not.toMatch(
      /data-reorder-kind='section'[^{]*:first-child/,
    )
  })

  it('アクセント色を使っていない', () => {
    // 「必達要素と最低数（Floor）」が「アクセント色が**細い線**と小バッジにしか
    // 出ていない」を**不合格例として名指ししている**
    const 中身 = 線の規則()
    expect(中身).not.toMatch(/cyan|--primary|--accent/)
  })

  it('先頭の区画には線が出ない（区画そのものを名指しした一般兄弟結合子）', () => {
    // 「**前に区画がある区画**」だけを選ぶ。前に何本の非区画があっても関係しない。
    // **1本のときも0本のときも自動で満たされる**
    expect(INDEX).toContain(
      "section[data-reorder-kind='section'] ~ section[data-reorder-kind='section']::before",
    )
  })

  it('線が隙間の中央に立つ（区画の縁に貼り付いていない）', () => {
    // 隙間は 16px（レールの `gap-4`）。中央は区画の左端から 8px 左なので、
    // **`0` や `-1px` なら縁に貼り付いている**
    const 中身 = 線の規則()
    const left = /left:\s*(-?[\d.]+)px/.exec(中身)
    expect(left, '`left` が px で書かれていない').not.toBeNull()
    expect(Number(left![1])).toBeLessThan(-6)
    expect(Number(left![1])).toBeGreaterThan(-10)
  })

  it('掴んでいる区画の線が消える', () => {
    // 掴んだ区画は縮んで傾くので、線が付いていくと**境目ではなく装飾に見える**
    const m =
      /section\[data-reorder-kind='section'\]\[data-dragging='true'\]::before \{([\s\S]*?)\n\}/.exec(
        INDEX,
      )
    expect(m, '掴んでいるときの規則が見つからない').not.toBeNull()
    expect(m![1]).toMatch(/opacity:\s*0/)
  })

  it('中身の列の縁は、セッション同士の線と同じ形（溶ける長さ・色）で引く（要望25）', () => {
    const m = /\.rail-divider-line \{([^}]*)\}/.exec(INDEX)
    expect(m, '`.rail-divider-line` の規則が見つからない').not.toBeNull()
    expect(m![1]).toContain('--divider-ink: var(--border)')
    expect(m![1]).toMatch(/var\(--divider-ink\)\s+var\(--rail-divider-fade\)/)
    expect(m![1]).toMatch(/var\(--divider-ink\)\s+calc\(100% - var\(--rail-divider-fade\)\)/)
  })

  it('どちらの線も、右へ影を落として浮く（要望26）', () => {
    const m = /section\[data-reorder-kind='section'\] ~ section\[data-reorder-kind='section'\]::after,\s*\.rail-divider-line::after \{([^}]*)\}/.exec(INDEX)
    expect(m, '線の影の規則が見つからない').not.toBeNull()
    expect(m![1]).toContain('var(--divider-shade)')
    expect(m![1]).toContain('var(--rail-divider-fade)')
  })

  it('溶ける区間が固定長で書かれている', () => {
    // **割合だと区画の高さで平らな区間が動き、上の床の検査ができなくなる**
    const m = /--rail-divider-fade:\s*([^;]+);/.exec(INDEX)
    expect(m, '`--rail-divider-fade` が見つからない').not.toBeNull()
    expect(m![1].trim()).toMatch(/^\d+(\.\d+)?px$/)
  })

  it('`DESIGN.md` に天井と床の両方が書かれている', () => {
    // **抑制だけ書くと実装はゼロへ落ちる**（色が丸ごと抜けた前例がある）。
    // 節は**見出し文**で探す——`## 40` の中に `40.x` と `42.x` が同居しており、
    // 番号で指すと別の節に当たる
    const 節 = /#### 40\.7 区画のあいだの仕切り線[\s\S]*?\n---\n/.exec(DESIGN)
    expect(節, '仕切り線の節が見つからない').not.toBeNull()
    expect(節![0], '床（白の10%）が書かれていない').toContain('10%')
    expect(節![0], '天井（白の15%）が書かれていない').toContain('15%')
  })
})
