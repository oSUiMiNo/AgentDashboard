import { useLayoutEffect, type RefObject } from 'react'

/** 行の右に空ける幅（px）を運ぶ CSS 変数。`tile.css` の `.tile-head` が読む。 */
export const OPS_RESERVE_VAR = '--tile-ops-reserve'

/** 操作の群の左端と、空ける幅のあいだに置く隙間（px）。 */
const OPS_GAP_PX = 8

/**
 * 行の右端が、操作の群の下へどれだけ潜るか（px）から、行の右に空ける幅を出す。
 * 潜らなければ空けない（0）。
 */
export function opsReserve(rowRight: number, opsLeft: number): number {
  const overlap = rowRight - opsLeft
  return overlap > 0 ? Math.ceil(overlap) + OPS_GAP_PX : 0
}

/**
 * カードの右上に浮く操作の群（`.tile-ops`）の下へ、①行の右寄せの札が潜らないように、
 * 行の右に空ける幅を**実寸から**出して変数で渡す。
 *
 * ボタンの数や寸法は増減するので（メモの印が足されて3つから4つになった）、幅を数字で
 * 書かない。測るのはここ、いつ空けるか（選んだ・乗った・焦点が入った）は `tile.css` が決める。
 * `ResizeObserver` が無い環境（jsdom）では、付いた時点の1回だけ測る。
 */
export function useOpsReserve(
  row: RefObject<HTMLElement | null>,
  ops: RefObject<HTMLElement | null>,
  present: boolean,
): void {
  useLayoutEffect(() => {
    const rowEl = row.current
    const opsEl = ops.current
    if (rowEl === null) {
      return
    }
    if (opsEl === null) {
      rowEl.style.removeProperty(OPS_RESERVE_VAR)
      return
    }
    const apply = () => {
      const reserve = opsReserve(
        rowEl.getBoundingClientRect().right,
        opsEl.getBoundingClientRect().left,
      )
      rowEl.style.setProperty(OPS_RESERVE_VAR, `${reserve}px`)
    }
    apply()
    if (typeof ResizeObserver !== 'function') {
      return
    }
    const watcher = new ResizeObserver(apply)
    watcher.observe(rowEl)
    watcher.observe(opsEl)
    return () => watcher.disconnect()
  }, [row, ops, present])
}
