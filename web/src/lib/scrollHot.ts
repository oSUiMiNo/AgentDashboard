/**
 * スクロールバーは、**その箱にポインタが載っている間だけ**見える
 * （利用者の指定・2026-12-02。作法は `index.css` の「アプリ全体で1つの作法に揃える」）。
 *
 * # なぜ `:hover` ではなく印を付けるのか
 *
 * **Chromium は、`:hover` が変わっても帯を描き直さない**（2026-12-02 に実測）。
 * `*:hover::-webkit-scrollbar-thumb { background: … }` を当てても、計算値は変わるのに
 * 画素は1つも変わらなかった——帯は合成器の側で描かれていて、`hover` の変化が
 * そこまで届かない。**印（`data-scroll-hot`）を付けたときは描き直る**ので、
 * ポインタが載った箱とその祖先に印を付け、離れたら外す。
 *
 * # 祖先まで付ける理由
 *
 * 入れ子の箱（区画の中の会話・吹き出しの中のカード）では、**外側の箱もいま触れている
 * 範囲**である。内側だけに付けると、外側の帯が指の下にあるのに消えたままになる。
 */
const 印 = 'data-scroll-hot'

let 付けている: Element[] = []

/** 印を、いまポインタが載っている箱とその祖先だけに付け替える。 */
function 付け替える(的: Element | null): void {
  const 次: Element[] = []
  // 文書の根（`html`）まで付くので、ページ自体の帯も「触れている間」だけ出る。
  // **`HTMLElement` で絞らない。** アイコン（`<svg>`）が `pointerover` の的になると、
  // 絞った側では祖先をたどれず、印を全部外してしまう（レビューで指摘・2026-12-03）
  for (let el = 的 instanceof Element ? 的 : null; el; el = el.parentElement) {
    次.push(el)
  }
  /*
    **変わった箱だけ触る。** スクロールすると、ポインタの下の要素は入れ替わるが、
    `html`・`body`・区画といった祖先はほとんど同じままである。毎回すべてを外して
    付け直すと、**画面の根の属性まで書き換わり**、そのたびに Chromium が画面全体の
    様式を計算し直す（2026-12-03 の実測：マークダウンのスクロールが1コマ約90ms）。
  */
  const 次に = new Set(次)
  const 今 = new Set(付けている)
  for (const el of 付けている) {
    if (!次に.has(el)) {
      el.removeAttribute(印)
    }
  }
  for (const el of 次) {
    if (!今.has(el)) {
      el.setAttribute(印, '')
    }
  }
  付けている = 次
}

/** 1回だけ据える（`main.tsx` が画面を作る前に呼ぶ）。 */
export function installScrollHot(): void {
  document.addEventListener(
    'pointerover',
    (event) => 付け替える(event.target instanceof Element ? event.target : null),
    { passive: true },
  )
  /*
    **窓の外へ出たときだけ、印を全部外す**（`pointerleave` は `html` に直接付ける。
    あれは伝わらない）。

    **`pointerout` で消してはいけない。** `relatedTarget` が `null` になるのは
    「窓の外へ出た」だけではない——**React が描き直して、指の下の要素が DOM から
    外れたとき**にもなる。あの画面は状態の問い合わせで何度も描き直すので、指を止めた
    まま帯が消える（2026-12-02 に実測：印が付いても数秒で外れていた）。
  */
  document.documentElement.addEventListener('pointerleave', () => 付け替える(null), {
    passive: true,
  })
  /*
    **指を離したら外す。** ホバーの無い機械（スマホ・タブレット）では `pointerleave` が
    次のタップまで来ないので、**触れたまま印が残り、帯が出たままになる**（2026-12-02 の
    レビュー対応で気づいた）。マウスは離した後もポインタが載っているので外さない
    ——`pointerType` で分ける。

    `pointercancel` も同じ（ブラウザがスクロール操作に切り替えたとき）。
  */
  document.addEventListener(
    'pointerup',
    (event) => {
      if (event.pointerType !== 'mouse') 付け替える(null)
    },
    { passive: true },
  )
  document.addEventListener('pointercancel', () => 付け替える(null), { passive: true })
}
