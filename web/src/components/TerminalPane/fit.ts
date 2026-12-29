/**
 * 端末の格子を、見ている入れ物の大きさに合わせる規則（設計§3）。
 *
 * # 測るのは呼び元、決めるのはここ
 *
 * **これは好みではなく必須である。** テスト環境（jsdom）は canvas の 2D 文脈を返さず、
 * 要素の幅も常に同じ値を返す（`web/src/test/setup.ts`）。測る側と決める側が同じ関数に
 * 居ると、テストを書いても縮退した同じ数字しか通らず、**何も確かめていない状態で緑に
 * なる**（`lib/reorder.ts` と同じ理由）。
 *
 * したがってここには**測った値を受け取って決めた値を返す純関数だけ**を置き、`window` も
 * `document` も読まない。例外は [`measureCharWidth`] だけで、こちらは `document` を
 * **呼び出しのときだけ** `globalThis` から取る（測れなければ -1 を返し、呼び側が既定へ倒す）。
 *
 * # 何を決めるか
 *
 * - 桁（列）は **120 で固定**する。同じセッションを PC とスマホで同時に開いたときに、
 *   後から開いた側が相手の端末の形を作り替える（引っ張り合い）のを避けるため（2026-08-18 の決定）。
 * - 文字の大きさは、**120 桁が入れ物の幅に収まる大きさ**まで下げる（[`fontSizeFor`]）。
 * - 行数は、入れ物の高さに収まる行数まで増やす（[`rowsFor`]）。縦は引っ張り合いの害が小さい。
 */

/** 桁（列）。全画面で同じ値。 */
export const GRID_COLS = 120

/** 行数の既定。高さを測れないとき・送る前の名乗りに使う。 */
export const DEFAULT_ROWS = 40

export const MIN_ROWS = 10

/** 文字の大きさの下限（px）。エージェントの仮置き（利用者未承認。方針 §10-1-1）。 */
export const MIN_FONT_SIZE = 4

/** 文字の大きさの上限（px）。広い区画で字を大きくしない。 */
export const MAX_FONT_SIZE = 10

/** 入れ物の内側の余白（`p-1` の一辺）。 */
export const CONTAINER_PADDING = 4

/** 端数で横へ 1px はみ出すのを避ける余裕。 */
export const WIDTH_SLACK = 2

/** 文字の大きさを決め直すまでの待ち（ms）。仮置き。 */
export const FONT_DEBOUNCE_MS = 100

/** 行数を送り直すまでの待ち（ms）。仮置き（方針 §6-1）。 */
export const ROWS_DEBOUNCE_MS = 150

/** 格子が使える横幅（px）。負や壊れた値は 0 に倒す。 */
export function availableWidth(containerClientWidth: number): number {
  if (!Number.isFinite(containerClientWidth)) return 0
  return Math.max(0, containerClientWidth - CONTAINER_PADDING * 2 - WIDTH_SLACK)
}

/**
 * 120 桁が `available` に収まる文字の大きさ（px）。
 *
 * **0.1px 切り下げ**（四捨五入でも切り上げでもない）。切り上げると 120 桁目がはみ出しうる。
 * `charWidthAt10` が測れていない（0 以下・NaN）ときは**縮めない**（上限を返す）。
 */
export function fontSizeFor(available: number, charWidthAt10: number): number {
  if (!Number.isFinite(charWidthAt10) || charWidthAt10 <= 0) return MAX_FONT_SIZE
  if (!Number.isFinite(available)) return MAX_FONT_SIZE
  const raw = (MAX_FONT_SIZE * available) / (charWidthAt10 * GRID_COLS)
  const floored = Math.floor(raw * 10) / 10
  return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, floored))
}

/** 入れ物の高さに収まる行数。最低1行。高さや行の高さを測れないときは既定。 */
export function rowsFor(containerClientHeight: number, cellHeight: number): number {
  if (!Number.isFinite(cellHeight) || cellHeight <= 0) return DEFAULT_ROWS
  if (!Number.isFinite(containerClientHeight)) return DEFAULT_ROWS
  return Math.max(
    1,
    Math.floor((containerClientHeight - CONTAINER_PADDING * 2) / cellHeight),
  )
}

export function steadyRows(fits: number, now: number): number {
  return fits >= MIN_ROWS ? fits : Math.max(MIN_ROWS, now)
}

/**
 * 1文字の幅（px、文字の大きさ `size` のとき）。測れなければ -1。
 *
 * `devicePixelRatio` は使わない——CSS px で測り、xterm も CSS px で描くため。
 */
export function measureCharWidth(fontFamily: string, size = 10): number {
  const doc =
    typeof globalThis.document === 'undefined' ? undefined : globalThis.document
  if (doc === undefined) return -1
  const canvas = doc.createElement('canvas')
  const context = canvas.getContext('2d')
  if (context === null) return -1
  context.font = `${size}px ${fontFamily}`
  const width = context.measureText('M'.repeat(GRID_COLS)).width / GRID_COLS
  if (!Number.isFinite(width) || width <= 0) return -1
  return width
}
