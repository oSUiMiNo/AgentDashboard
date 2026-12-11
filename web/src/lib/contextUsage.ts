/**
 * コンテキスト残量の見せ方を決める側（コンテキスト残量設計§6）。
 *
 * **ここは純関数だけを置く。** `window` も `document` も読まない——測る側と混ざると、
 * jsdom が矩形を固定で返すぶん**何も確かめないまま緑になる**（並べ替えが同じ理由で
 * `reorder.ts` と `useReorder.ts` に割れている）。
 */

/**
 * トークン数を `/context` と同じ見た目へ畳む（`241.5k` ／ `1m`）。
 *
 * **利用者が突き合わせるのは `/context` の表示なので、桁の畳み方をあちらに合わせる。**
 * 実測では見出しが `241.5k / 1m tokens (24%)` の形で出る。
 *
 * 末尾の `.0` は落とす——分母はちょうど `1000000` で届くので、落とさないと
 * `1.0m` になって実物と食い違う。
 */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) {
    return `${trimZero(n / 1_000_000)}m`
  }
  if (n >= 1_000) {
    return `${trimZero(n / 1_000)}k`
  }
  return String(n)
}

function trimZero(value: number): string {
  const s = value.toFixed(1)
  return s.endsWith('.0') ? s.slice(0, -2) : s
}

/**
 * `/context` の表示（`447.7k` ／ `1m`）をトークン数へ戻す。読めなければ `null`。
 *
 * **`formatTokens` の逆で、丸めは 0.1k まで。** 表示の桁をそのまま使うので、
 * 元の値との差は最大でも 50 トークンである。
 */
export function parseTokens(text: string): number | null {
  const m = /^\s*([\d.]+)\s*([km]?)\s*$/i.exec(text)
  if (!m) {
    return null
  }
  const value = Number(m[1])
  if (!Number.isFinite(value)) {
    return null
  }
  const unit = m[2].toLowerCase()
  return Math.round(value * (unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1))
}

/**
 * ゲージの右に出す窓を決める。
 *
 * # 割合の分母は、モデルの最大ではない
 *
 * `context_window_size` は**モデルの最大**（1M など）で、`used_percentage` は
 * **自動圧縮の窓**（既定 400k。読み込みの多いセッションでは会話ごとに引き上げられる）
 * に対する割合である。最大をそのまま右へ出すと「74%」と「1M」が食い違う。
 *
 * - `hint`：`/context` の報告から読めた窓。**割合と釣り合うときだけ**使う
 * - それ以外：`total_input_tokens × 100 ÷ used_percentage` で逆算する
 *
 * **最大値へ戻さない。** 使用量が少ないと、最大でも割合が偶然一致する（5,500 トークン・
 * 1% は 1M でも 550k でも 1% に丸まる）。そこで最大を採ると、**要望70で直した
 * 「1M と出る嘘」が小さい使用量で戻る**（レビューで指摘）。割合が分かる限りは逆算し、
 * 分からない（0%）ときだけ `null`（「まだ分からない」）にする。
 *
 * **逆算は CLI が割合を整数へ丸めているぶんだけ誤差を持つ**（74% なら ±0.7%）。
 */
export function windowForGauge(
  usage: {
    used_percentage: number
    total_input_tokens: number
    context_window_size: number
  },
  hint: number | null,
): number | null {
  const { used_percentage: percent, total_input_tokens: used, context_window_size: max } = usage
  const matches = (window: number): boolean =>
    window > 0 && Math.round((used * 100) / window) === percent
  if (hint !== null && matches(hint)) {
    return hint
  }
  if (used <= 0 || percent <= 0) {
    return null
  }
  /*
    **逆算がモデルの最大を超えないようにする**（レビュー2回目で指摘）。割合が
    最大に対する値だった場合（v2.1.336 より前の CLI。自動圧縮を切っている場合）、
    小さい割合では逆算が最大を超える（14,900 トークン・1% で 1.49M）。分母は
    モデルの窓より大きくなりえないので、最大で頭打ちにする
  */
  const derived = Math.round((used * 100) / percent)
  return max > 0 ? Math.min(derived, max) : derived
}
