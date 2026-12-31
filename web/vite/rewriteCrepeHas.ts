import type { Plugin } from 'vite'

/**
 * `@milkdown/crepe` の見た目から **`:has()`**（と、同じ重さを招く選択子）を外す。
 *
 * # なぜ外すのか
 *
 * `:has()` は、**中身のどこかの `class` が変わるたびに、画面の全部の要素の様式を
 * 計算し直させる**——「その祖先のどこかが当たるかもしれない」と Chromium が見るためで、
 * 当たり判定を狭められない（`@scope` で囲っても、`.bn-container` を前置しても、
 * 2026-12-03 の実測では効かなかった）。
 *
 * マークダウンのファイルビュアは、コードブロック1つにつき CodeMirror を1つ立てる。
 * スクロールすると、見えてくるブロックの `class` が変わる。そのたびに4万要素の様式を
 * 引き直し、**1コマ約90ms**を使っていた（ホイールが引っかかる正体）。
 *
 * # 置き換えの中身
 *
 * どれも**同じ意味を、当たり判定の狭い選択子で書ける**ものだけである。
 * 意味が変わるもの（表のセルの「中に選択された節がある」）は、JS 側
 * （`components/FileView/markdown/accessibility.ts`）が印を付け、ここではその印を読む。
 *
 * **`@milkdown/crepe` の版が上がって選択子が変わったら、ビルドを止める。**
 * 黙って置き換えが効かなくなると、重さだけが静かに戻る（画面は壊れないので気づけない）。
 */
type 置き換え = { ファイル: string; 前: string; 後: string }

const 置き換え表: 置き換え[] = [
  /*
    **`:focus-within` は「要素自身か、ほかの子」に焦点があるときにも真になる**
    （`:has(input:focus)` より少し広い）。検索欄は入力だけが焦点を持てるので同じ。
    画像の編集欄はボタンへ焦点が移るとハイライトが消えるが、そのときは編集の UI を
    触っているので受け入れる（レビューで指摘・2026-12-03）。
  */
  { ファイル: 'code-mirror.css', 前: ':has(input:focus)', 後: ':focus-within' },
  { ファイル: 'image-block.css', 前: ':has(input:focus)', 後: ':focus-within' },
  // 選択された節（`.ProseMirror-selectednode`）を含むセル。印は accessibility.ts が付ける
  { ファイル: 'table.css', 前: 'th:has(.ProseMirror-selectednode)', 後: 'th[data-has-selected]' },
  { ファイル: 'table.css', 前: 'td:has(.ProseMirror-selectednode)', 後: 'td[data-has-selected]' },
  // セルの掴み手の中のボタンにポインタが載っているか。掴み手そのものの `:hover` と同じ
  { ファイル: 'table.css', 前: '.cell-handle:has(.button-group:hover)', 後: '.cell-handle:hover' },
  // リンクの吹き出しが開いている間、道具箱を隠す。印は accessibility.ts が付ける
  {
    ファイル: 'toolbar.css',
    前: ".milkdown:has(.milkdown-link-preview[data-show='true'])",
    後: ".milkdown[data-link-open='true']",
  },
  {
    ファイル: 'toolbar.css',
    前: ".milkdown:has(.milkdown-link-edit[data-show='true'])",
    後: ".milkdown[data-link-open='true']",
  },
  /*
    **`:has()` ではないが、同じ重さを招くもの。** 根元の印（`data-dragging`）に「中の全部の」
    選択色を掛けているので、印が書かれるたびに文書の全部の要素の様式を計算し直す。印は
    最初の1打でも書かれ、96KB の文書でその1打が約0.8秒止まった（2026-12-31 の実測）。
    選ばれた節の選択色は別の規則が隠しているので、根元だけに狭める（途中に狭い選択子を
    挟んでも、右端が「全部」のままなら効かない）。
  */
  {
    ファイル: 'reset.css',
    前: "[data-dragging='true'] *::selection",
    後: "[data-dragging='true']::selection",
  },
  {
    ファイル: 'reset.css',
    前: "[data-dragging='true'] *::-moz-selection",
    後: "[data-dragging='true']::-moz-selection",
  },
]

/** 1つのファイルへ当てる。**当てる表に無いファイルは `null`。** */
export function 置き換える(ファイル: string, code: string): string | null {
  const 当てる = 置き換え表.filter((r) => r.ファイル === ファイル)
  if (当てる.length === 0) {
    /*
      **表に無いファイルでも、`:has()` があれば止める。** 版が上がって別の
      CSS（`list-item.css` など）に `:has()` が入ると、黙って重さだけが戻る
      （レビューで指摘・2026-12-03）。
    */
    if (code.includes(':has(')) {
      throw new Error(
        `@milkdown/crepe の ${ファイル} に、置き換え表に無い :has() があります` +
          '（`web/vite/rewriteCrepeHas.ts` に足してください）。',
      )
    }
    return null
  }
  let 後 = code
  for (const r of 当てる) {
    if (!後.includes(r.前)) {
      throw new Error(
        `@milkdown/crepe の ${ファイル} に「${r.前}」が見つかりません。` +
          '版が上がって選択子が変わった可能性があります。' +
          '`:has()` は画面全体の様式の作り直しを招くので、置き換えを保ってください' +
          '（`web/vite/rewriteCrepeHas.ts`）。',
      )
    }
    後 = 後.split(r.前).join(r.後)
  }
  if (後.includes(':has(')) {
    throw new Error(
      `@milkdown/crepe の ${ファイル} に、置き換えていない :has() が残っています` +
        '（`web/vite/rewriteCrepeHas.ts` に足してください）。',
    )
  }
  return 後
}

export function crepeHasを外す(): Plugin {
  return {
    name: 'agentdashboard:crepe-has',
    // **Vite の CSS の処理より先に**当てる（後だと選択子が組み替えられていて当たらない）
    enforce: 'pre',
    transform(code, id) {
      const [path] = id.split('?')
      if (!path.endsWith('.css') || !path.includes('/@milkdown/crepe/')) {
        return null
      }
      return 置き換える(path.slice(path.lastIndexOf('/') + 1), code)
    },
  }
}
