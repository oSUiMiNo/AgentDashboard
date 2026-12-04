/**
 * ファイルのパネルの幅を決める規則（設計§4）。
 *
 * # 測るのは呼び元、決めるのはここ
 *
 * **これは好みではなく必須である。** テスト環境（jsdom）は要素の幅を常に 800、左端を
 * 常に 0 で返す（`web/src/test/setup.ts`）。測る側と決める側が同じ関数に居ると、
 * テストを書いても**縮退した同じ数字しか通らず、何も確かめていない状態で緑になる**。
 * `web/src/stores/roam.ts` が同じ罠を踏んで「測るのは呼び元」と分離した前例を持つ。
 *
 * したがってここには**画面幅を引数で受け取る純関数だけ**を置く。`window` も `document`
 * も読まない（`lib/touch.ts` ／ `repeat.ts` ／ `flow.ts` と同じ作り）。
 *
 * # 覚える値と、当てる値を分ける
 *
 * [`normalizeWidth`] は**画面幅を見ない**。窓を狭めた状態で画面比まで当てた値を覚えると、
 * **窓を戻したときに元の幅へ戻れない**。画面比は「いま当てる幅」を出す [`resolveWidth`]
 * の側にだけ効かせる。
 */

/** 幅を変えられる区画。 */
export type PanelEdge = 'folder' | 'file'

export interface PanelRange {
  /** 既定の幅（px） */
  default: number
  /** 下限（px）。**画面比では持たない**——狭い画面では守れないため（設計§4） */
  min: number
  /** 上限（px・絶対値） */
  max: number
  /** 上限（画面幅に対する割合）。**絶対値との狭いほう**が効く */
  maxRatio: number
}

/**
 * 区画ごとの範囲（設計§4 の表）。
 *
 * 既定はどちらも**移設前の実装の値をそのまま採る**——フォルダは `md:w-80`（320px）、
 * 中身は横並び1区画ぶんの `w-[42rem]`（672px）。下限と上限は「いまの半分〜倍」を
 * それぞれの既定へ当てたもの。
 *
 * 画面比を足すのは「640px は、狭いノートでは画面の大半になる」ため（要件2）。
 * `DESIGN.md` §25.4 の 18〜26% を使わない理由は設計§4 にある。
 *
 * **直したときは、ここと設計§4 の表と単体テストの期待値の3つを揃えること。**
 */
export const PANEL_RANGE: Record<PanelEdge, PanelRange> = {
  folder: { default: 320, min: 160, max: 640, maxRatio: 0.4 },
  file: { default: 672, min: 336, max: 1344, maxRatio: 0.5 },
}

/**
 * セッションの面に残す幅（px）。**セッション専用画面では、中身の列の上限はこれが残るところまで**。
 *
 * サイドバーは広い窓では右のものを押しのける（`ProjectFiles/Sidebar.tsx`）ので、窓の
 * 割合だけで中身の列の上限を決めると、サイドバーが取った幅をセッションの面が全部
 * 引き受けて 0px まで潰れる（`DESIGN.md` §25.4）。指示を送る口が消えないために、
 * 押せる大きさをここで持つ。**エージェントの仮置き（利用者未承認）**。
 */
export const SESSION_MIN_PX = 240

/** 区画と区画の隙間（`gap-4`）。中身の列とセッションの間はこれ。 */
export const PANEL_GAP_PX = 16

/**
 * サイドバーと右のもの（中身の列・セッション）の隙間（取り合いの器の `gap-2`）。
 *
 * **区画どうしより狭い**（修正ラッシュ_2026-1206 要望13「サイドバーの右に謎の余白がある。
 * これ消して。」）。サイドバーは一段手前の面と影で境目を見せるので、16px も空けると
 * 何も無い帯に見えた。8px にして、セッションの中の余白 4px と合わせてアプリの左の余白
 * （12px）とそろえる。
 */
export const SIDEBAR_GAP_PX = 8

/**
 * アプリの地の左右の余白の合計（`App.tsx` の `main` の `md:pl-3`＋`md:pr-0` の左右ぶん）。
 *
 * **2026-12-02 に 48 → 12 へ詰めた**（利用者の要望「右の余白はゼロにして」「ビューの
 * 見える範囲はぎちぎちに右に伸ばして」）。左 12・右 0。中身の列の上限がそのぶん
 * 広がる方向なので、セッションの面が狭くなることはない。
 */
const PAGE_PADDING_PX = 12

/**
 * サイドバーが、右のものから取り上げている幅。**閉じていれば 0**。
 *
 * 中身の列の上限（[`panelBounds`] の第3引数）へ渡す。開閉も、いま当たっている
 * サイドバーの幅も呼び元だけが知っている（ここは `window` も状態も読まない）。
 */
export function sidebarTaken(open: boolean, folderWidth: number): number {
  return open ? folderWidth + SIDEBAR_GAP_PX : 0
}

/**
 * 幅を動かし始めるのに要る移動量（px）。
 *
 * **握るかどうかの判断には使わない**（設計§4）。握るのは1回目の `pointermove` で
 * 決まっているので、しきい値とは役割を分ける。
 */
export const DRAG_THRESHOLD_PX = 3

function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), high)
}

/**
 * 中身の列を、これより狭くはしない（px）。セッションの面を守るために中身の列を
 * 縮めるとき、**縮めた先で読めなくならない**ための床。窓が窮屈で（`md` の下端〜800px 前後で
 * サイドバーが開いているとき）この床が効く間は、セッションの面は [`SESSION_MIN_PX`] より
 * 少し狭くなる（220px 台。0 まで潰れることは無い）。
 */
const FILE_FLOOR_PX = 160

/**
 * その画面幅で許される範囲。
 *
 * ```text
 * 上限 = min(絶対値の上限, 画面幅 × 割合)
 *        中身の列はさらに min(…, 画面幅 − 余白 − サイドバーが取った幅 − 隙間 − セッションの最小幅)
 * 下限 = min(絶対値の下限, 上限)     ← 下限が上限を超えないことを、式で保証する
 * ```
 *
 * 2行目があるのは、極端に狭い窓でも範囲が破綻しないようにするため。
 * **「起きないはず」を式の外に置かない**（設計§4）。
 *
 * # 中身の列だけ、サイドバーが取った幅を見る
 *
 * `taken` は**サイドバーが右へ押しのけた幅**（[`sidebarTaken`]。閉じていれば 0）。窓の
 * 割合だけでは、押しのけたぶんを見ないまま上限を決めてしまい、**セッションの面が潰れる**。
 * 窓が広くて割合のほうが狭いうちは、この項は効かない（広い窓の振る舞いは変えない）。
 * フォルダ（サイドバー自身）には効かせない。
 *
 * **`null` は「セッションが同じ行に並ばない」**（PJT 専用画面。セッションは 672px 固定で、
 * 並びの中で横へ送る）。この項を外し、窓の割合だけで決める——潰れる相手が居ないので、
 * 中身の列を縮める理由が無い。
 */
export function panelBounds(
  edge: PanelEdge,
  viewportWidth: number,
  taken: number | null = null,
): { min: number; max: number } {
  const range = PANEL_RANGE[edge]
  // **画面幅が読めないことと、画面が狭いことを混ぜない。** 0 や NaN を掛けると幅が
  // 消えるので、読めないときは割合の上限を諦めて絶対値だけにする
  const usable =
    Number.isFinite(viewportWidth) && viewportWidth > 0
      ? viewportWidth
      : Number.POSITIVE_INFINITY
  let limit = Math.min(range.max, usable * range.maxRatio)
  if (edge === 'file' && taken !== null && Number.isFinite(usable)) {
    const 残せる =
      usable - PAGE_PADDING_PX - Math.max(0, taken) - PANEL_GAP_PX - SESSION_MIN_PX
    limit = Math.min(limit, Math.max(残せる, FILE_FLOOR_PX))
  }
  // 切り捨てる。**割合を1pxでも超えない側へ倒す**
  const max = Math.floor(limit)
  const min = Math.min(range.min, max)
  return { min, max }
}

/**
 * 覚えるときの正規化。**画面幅を見ない。**
 *
 * 数値でない・`NaN`・`Infinity` は既定へ。負・範囲外は絶対値の下限／上限へ寄せる。
 * **表を丸ごと捨てないため**に、見るのは項目1件ぶんだけ（設計§5）。
 */
export function normalizeWidth(edge: PanelEdge, value: unknown): number {
  const range = PANEL_RANGE[edge]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return range.default
  }
  return Math.round(clamp(value, range.min, range.max))
}

/**
 * いま当てる幅。**覚えている値は書き換えない**——受け取って返すだけ。
 *
 * 同じ値を別の画面幅で渡せば、その画面幅なりの答えが返る。だから「窓を狭めて戻したら
 * 元の幅に戻る」が、状態を持たずに成立する。
 */
export function resolveWidth(
  edge: PanelEdge,
  wanted: number,
  viewportWidth: number,
  taken: number | null = null,
): number {
  const range = PANEL_RANGE[edge]
  const { min, max } = panelBounds(edge, viewportWidth, taken)
  if (!Number.isFinite(wanted)) {
    return Math.round(clamp(range.default, min, max))
  }
  return Math.round(clamp(wanted, min, max))
}

/**
 * つまんだ時点の幅と、指の横移動量から、次に当てる幅を出す。
 *
 * **向きは2つとも同じ。** サイドバーも中身の列も左端にあり、縁はその右側に
 * あるので、右へ引けば広がり左へ引けば縮む（設計§4）。
 *
 * **移動量が 0 なら 1px も動かない**——`startWidth` は既に範囲の中に居るので、clamp を
 * 通しても同じ値が返る。掴んだだけで幅が変わると、押し間違いで幅が動く。
 */
export function widthFromDrag(
  edge: PanelEdge,
  startWidth: number,
  deltaX: number,
  viewportWidth: number,
  taken: number | null = null,
): number {
  return resolveWidth(edge, startWidth + deltaX, viewportWidth, taken)
}

/**
 * その移動量で幅を動かすか。**握るかどうかとは別の判断**（設計§4）。
 */
export function passedThreshold(deltaX: number): boolean {
  return Math.abs(deltaX) >= DRAG_THRESHOLD_PX
}
