/**
 * 読み直すと消えるものを抱えた入力欄の台帳（設計§6）。
 *
 * # なぜ要るのか
 *
 * 版が切り替わるとサーバごと入れ替わるので、開いているタブは自分で読み直す。
 * ところが**添付した画像だけは読み直すと消える**——`File` はページを跨いで持てないので、
 * `Composer` は意図して覚えていない（書きかけの文は `lib/drafts.ts` が `localStorage`
 * に置くので消えない）。**消えるものを抱えたタブは、読み直さずに人へ渡す。**
 *
 * 判定するのは `App.tsx` の `ServerChangedBanner` だが、添付は `Composer` の
 * ローカル状態なので親からは見えない。しかも `GroupView` は**カードの数だけ**入力欄を
 * 横並びにする（上限なし）。**どれか1つでも抱えていれば読み直さない**を1箇所で言える
 * 場所が要る。
 *
 * # 鍵はカードではなく、札そのもの
 *
 * 手本の `lib/terminalBridge.ts` は `Map<CardId, …>` で引くが、あちらは**カード単位の
 * 読み手が3つある**（`useSelecting` ／ `sendTerminalKey` ／ `hasWatcher`）ためである。
 * こちらの読み手の問いは「1つでもあるか」と「その PJT タブ・画面にいくつあるか」だけ。
 * `cardId` を受け取っても**どこからも読まれない値**になるので、取らない。
 *
 * **札を鍵にすると、本人確認が要らなくなる。** `terminalBridge` の `registerTerminal` は
 * 解除のときに `terminals.get(cardId) === send` を確かめている——同じカードで登録し直された
 * とき、古い解除が新しい登録を巻き添えにしないためである。札は登録ごとに別物なので、
 * その道が原理的に無い。**同じ解除を二度呼んでも無害**（`Set.delete` は冪等）。
 *
 * # 既定へ戻すときは、行そのものを消す
 *
 * `false` を置く形にすると、長く開いたタブに**触ったカードの数だけ**行が溜まる
 * （`terminalBridge` の `applySelecting` が同じ理由で行を消している）。ここは
 * `Set.delete` しか無いので、その形にしかならない。
 *
 * # 購読（`useSyncExternalStore`）は作らない
 *
 * 判定は**印が立った瞬間の1回だけ**で、変化を追う必要が無い（設計§6「判定は1度だけ。
 * あとから読み直さない」）。追えるようにすると「添付を1枚外したら画面が飛ぶ」が書けて
 * しまい、要件が退けた形になる——押していない瞬間に画面が入れ替わると、利用者から見れば
 * 「消したら壊れた」に見える。
 */

/**
 * 抱えている入力欄の札と、それがどの画面に在るか（PJT タブの外は `undefined`）。
 * 画面の名前は「タブの名前＋改行＋パス」。
 *
 * 鍵の中身に意味は無く、**登録ごとに別物であること**だけが要る（上の「札を鍵にする」）。
 */
const 抱えている = new Map<object, string | undefined>()

/**
 * 抱えていることを申告する。**返るのは取り下げ。**
 *
 * `useEffect` の `return` にそのまま置ける形にしてある。
 */
export function markComposerBusy(screenKey?: string): () => void {
  const 札 = {}
  抱えている.set(札, screenKey)
  return () => {
    抱えている.delete(札)
  }
}

function countBusy(mine: (screen: string) => boolean): number {
  let 数 = 0
  for (const 画面 of 抱えている.values()) {
    if (画面 !== undefined && mine(画面)) 数 += 1
  }
  return 数
}

/** その画面で抱えている札の数。**裏の画面を捨てる判断に使う。** */
export function composerBusyOn(screenKey: string): number {
  return countBusy((画面) => 画面 === screenKey)
}

/** その PJT タブの全部の画面で抱えている札の数。**タブを閉じる判断に使う。** */
export function composerBusyIn(tabKey: string): number {
  return countBusy((画面) => 画面 === tabKey || 画面.startsWith(`${tabKey}\n`))
}

/** 1つでも抱えていれば真。**判定する側はこれだけ見る。** */
export function anyComposerBusy(): boolean {
  return 抱えている.size > 0
}

/**
 * 抱えている入力欄の数。**画面へ理由を出すためだけに在る。**
 *
 * 判定そのものは [`anyComposerBusy`] で足りる。それでも数を出すのは、**抱えているのが
 * 画面の外にありうる**ためである——PJT 専用画面はセッション全数の入力欄を仮想化なしに
 * 描くので、横スクロールの外にある入力欄が読み直しを止めていても、利用者には見えない。
 * 「なぜ止まっているのか」と「いくつ片付ければよいか」に、この1つで答えられる。
 *
 * **どのカードが抱えているかは出さない。** 鍵の持ち物を `CardId` にする工事に
 * 対して、**バナーは画面の最上段・カードは横スクロールのレールの中**なので、名前が
 * 分かっても飛べない。名指しは別イシューへ切り出す。
 */
export function composerBusyCount(): number {
  return 抱えている.size
}
