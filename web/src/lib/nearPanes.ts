/**
 * PJT 専用画面のレールで、**どの区画の中身を作るか**を決める（`DESIGN.md` §63）。
 *
 * **`window` も `document` も読まない純関数だけ**——測る側は `useNearPanes.ts`。
 */

/** 中身を持つ区画の上限。超えたら、長く見ていない物から軽い形へ戻す */
export const MAX_BUILT = 8

export interface PaneSpan {
  id: string
  left: number
  right: number
}

export interface PaneZones {
  /** 窓に掛かっている区画 */
  visible: string[]
  /** 左右1画面ぶんの隣。**近い順** */
  near: string[]
}

/** 端が1px 触れるだけのものは「掛かっていない」とする */
const EDGE = 1

export function paneZones(view: { left: number; right: number }, panes: readonly PaneSpan[]): PaneZones {
  const width = view.right - view.left
  const overlaps = (pane: PaneSpan, margin: number) =>
    pane.right > view.left - margin + EDGE && pane.left < view.right + margin - EDGE
  const distance = (pane: PaneSpan) => Math.max(view.left - pane.right, pane.left - view.right, 0)
  const visible = panes.filter((pane) => overlaps(pane, 0)).map((pane) => pane.id)
  const near = panes
    .filter((pane) => !overlaps(pane, 0) && overlaps(pane, width))
    .sort((a, b) => distance(a) - distance(b))
    .map((pane) => pane.id)
  return { visible, near }
}

/**
 * 上限を超えたぶん、軽い形へ戻す区画を選ぶ。
 *
 * - `keep`（見えている・利用者が触った）は戻さない。上限を超えたままでよい
 * - `near`（隣）は、ほかに戻すものが無いときだけ
 * - 同じ中では、最後に見たのが古い順
 */
export function panesToDrop(
  built: Iterable<string>,
  keep: (id: string) => boolean,
  near: ReadonlySet<string>,
  seen: ReadonlyMap<string, number>,
  max: number = MAX_BUILT,
): string[] {
  const all = [...built]
  const excess = all.length - max
  if (excess <= 0) return []
  return all
    .filter((id) => !keep(id))
    .sort((a, b) => Number(near.has(a)) - Number(near.has(b)) || (seen.get(a) ?? 0) - (seen.get(b) ?? 0))
    .slice(0, excess)
}
