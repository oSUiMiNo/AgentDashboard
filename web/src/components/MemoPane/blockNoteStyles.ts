/**
 * メモのブロックエディタ（BlockNote）の見た目を、**開いている間だけ**借りる。
 *
 * # なぜ静かに `import` しないのか
 *
 * BlockNote の `style.css` は **`:has()` を38か所**使っている。`:has()` は
 * **文書全体の様式の作り直し**を招く——中身の一部の `class` が変わるたびに、
 * Chromium は「その祖先のどこかが当たるかもしれない」と見て、画面の全部の要素の
 * 様式を計算し直す。2026-12-03 に実測したところ、マークダウンのファイル
 * （計測に使った文書はコードブロック300個・要素およそ4万）をスクロールする間、
 * **1コマあたり中央値83ms**を様式の計算に使い、ホイールが引っかかっていた。
 *
 * **BlockNote はメモを書くときしか要らない。** ところが静かに `import` すると、
 * その `:has()` がアプリ全体の様式に常駐し、メモを一度も開いていなくても
 * ファイルビュアのスクロールが重くなる。だから**見た目だけを、開いている間だけ**
 * `<style>` として差し込み、閉じたら外す。
 *
 * # 数えるのは、同時に開くことがあるから
 *
 * メモは「書くところ」と「直すところ」で**2つのエディタが同時に立つ**ことがある。
 * 片方が閉じただけで見た目を外すと、もう片方が素の HTML になる。**借りている数を
 * 数え、0になったときだけ外す。**
 */
import blockNoteCss from '@blocknote/shadcn/style.css?inline'
import interCss from '@blocknote/core/fonts/inter.css?inline'

/** いま何人が借りているか。 */
let 借りている = 0

/** 差し込んだ1枚。**借りている数が0のときだけ `null`。** */
let 要素: HTMLStyleElement | null = null

/**
 * 見た目を借りる。**返り値を呼ぶと返す**（`useLayoutEffect` の後片付けにそのまま渡す）。
 *
 * **`useLayoutEffect` から呼ぶこと。** 最初の描画の前に差し込まれるので、
 * エディタが素の HTML で一瞬見えることがない。
 */
export function メモの見た目を借りる(): () => void {
  借りている += 1
  if (要素 === null) {
    要素 = document.createElement('style')
    要素.dataset.blocknoteStyles = ''
    要素.textContent = `${interCss}\n${blockNoteCss}`
    document.head.appendChild(要素)
  }
  let 返した = false
  return () => {
    if (返した) {
      return
    }
    返した = true
    借りている -= 1
    if (借りている <= 0 && 要素 !== null) {
      要素.remove()
      要素 = null
      借りている = 0
    }
  }
}
