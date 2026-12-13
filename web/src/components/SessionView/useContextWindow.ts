import { useMemo } from 'react'

import { readContextReport, windowOfReport } from '@/lib/contextReport'
import { windowForGauge } from '@/lib/contextUsage'
import { CONTEXT_USAGE_HEAD } from '@/lib/machineMessage'
import type { CardId, ContextUsage } from '@/lib/protocol'
import { type FlatRow, useTranscript } from '@/stores/transcript'

/**
 * 履歴の末尾から、いちばん新しい `/context` の報告の窓を探す。
 *
 * **報告は人が `/context` を打ったときだけ履歴に載る。** 無ければ `null` で、
 * 呼ぶ側は割合とトークン数から逆算した値へ倒す。
 *
 * **人が貼り付けた同じ文面は報告として使わない**（レビューで指摘）。`/context` の
 * 報告は claude が `isMeta` で入れるので `origin` が `injected` になる。人が打った・
 * 貼った発言は `human` / `unmarked` なので、ここで弾く。`origin` を持たない古い PC は
 * 報告を使わず、逆算へ倒す（嘘を出さない側）。
 *
 * 走査は末尾からで、**先頭40字だけを見て切り上げる**——本文全体を走査すると、
 * 大きな貼り付けを1件読むたびに履歴の長さぶんの文字列処理になる。
 */
function latestReportWindow(rows: FlatRow[]): number | null {
  /*
    **過去の枝（巻き戻し前）の報告は使わない**（レビュー2回目で指摘）。巻き戻しの
    見出しを開くと古い枝の行も並ぶので、現在の枝に報告が無いと、古い枝の 1M を
    拾ってゲージが変わってしまう。枝の番号がいちばん新しい行だけを見る
  */
  let latest = 0
  for (const row of rows) {
    // **畳みの行も枝を持つ**（設計§2）。最新の枝が畳みだけになった場合に、
    // 古い枝の `/context` を拾わないよう、要約の枝も数える
    if (row.kind === 'node' || row.kind === 'fold') {
      if (row.branch > latest) {
        latest = row.branch
      }
    }
  }
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]
    if (row.kind !== 'node' || row.node.kind !== 'user_message') {
      continue
    }
    if (row.branch < latest) {
      continue
    }
    if (row.node.origin?.kind !== 'injected') {
      continue
    }
    if (!row.node.text.slice(0, 40).trimStart().startsWith(CONTEXT_USAGE_HEAD)) {
      continue
    }
    const report = readContextReport(row.node.text)
    return report === null ? null : windowOfReport(report)
  }
  return null
}

/**
 * ゲージの右に出す窓（`/context` の見出しの分母）。
 *
 * **`/context` の報告があれば、その値を最優先する。** 無ければ割合から逆算する
 * （[`windowForGauge`]）。どちらも `used_percentage` と釣り合わなければ使わない。
 */
export function useContextWindow(cardId: CardId, usage: ContextUsage | null): number | null {
  const rows = useTranscript(cardId)
  return useMemo(
    () => (usage === null ? null : windowForGauge(usage, latestReportWindow(rows))),
    [usage, rows],
  )
}
