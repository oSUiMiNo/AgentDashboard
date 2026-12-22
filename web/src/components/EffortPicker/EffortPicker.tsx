/**
 * セッションのエフォート（モデルがどれだけ考えるか）を表示し、切り替える部品。
 *
 * # 値の出どころと確定
 *
 * いまの段階は `statusLine` が告げる値（`SessionMeta.effort`）で、切替はサーバが `/effort` の
 * 画面を動かして行う（このセッションの間だけ。設定ファイルを書き換えない）。**確定は
 * `statusLine` の側が告げる**ので、選んだ直後は「切替中」の面で出して無効化し、新しい値が
 * 届いたら確定表示へ戻る。モデルが指定の段階に対応しないときは、使える最高段階へ落ちた値が
 * 告げられる（それも「届いた」として確定する）。
 *
 * # 値が無いとき
 *
 * 受け付けないモデル、またはまだ分からないときは、隠さず `—` で無効のまま出す。隠すと
 * 「モデルを替えたら欄が消えた」ことが利用者に分からない。
 */

import { useEffect, useRef, useState } from 'react'

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@/components/ui/select'
import { EFFORT_LEVELS, NEUTRAL_FACE, type CardId, type EffortLevel } from '@/lib/protocol'
import { useCardNotices, useSessionEffort } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'

interface Props {
  cardId: CardId
}

/** 選んでから、新しい値が届かないときに切替中をやめるまでの時間（ミリ秒）。 */
export const EFFORT_SWITCH_TIMEOUT_MS = 8_000

const NOTES: Record<EffortLevel, string> = {
  low: '速さ優先・ほとんど考えない',
  medium: '軽めに考える',
  high: '標準の深さ',
  xhigh: '深く考える（難しい実装向け）',
  max: '最大まで考える（遅く・多く使う）',
}

/** どの選択肢にも当たらない値（`radix-ui` の Select は空文字を未選択として予約している）。 */
const 言い当てられない = '__unknown__'

interface Pending {
  level: string
  /** 選んだ時点で出ていた値。**これと違う値が届いたら確定とみなす** */
  from: string | null
  refusedBefore: number
}

export function EffortPicker({ cardId }: Props) {
  const effort = useSessionEffort(cardId)
  const setEffort = useWsStore((state) => state.setEffort)
  const [pending, setPending] = useState<Pending | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const current = effort ?? null
  const refused = useCardNotices(cardId).findLast((notice) => notice.kind === 'effort')?.seq ?? 0

  useEffect(() => {
    if (pending !== null && (current !== pending.from || refused !== pending.refusedBefore)) {
      setPending(null)
    }
  }, [current, pending, refused])

  useEffect(() => {
    if (pending === null) {
      return
    }
    timer.current = setTimeout(() => setPending(null), EFFORT_SWITCH_TIMEOUT_MS)
    return () => {
      if (timer.current !== null) {
        clearTimeout(timer.current)
        timer.current = null
      }
    }
  }, [pending])

  if (effort === undefined) {
    return null
  }

  const unavailable = current === null
  const switching = pending !== null

  return (
    <Select
      value={pending?.level ?? current ?? 言い当てられない}
      onValueChange={(next) => {
        setPending({ level: next, from: current, refusedBefore: refused })
        setEffort(cardId, next)
      }}
      disabled={unavailable || switching}
    >
      <SelectTrigger
        data-testid="effort-picker"
        data-effort={current ?? ''}
        data-requested={pending?.level ?? ''}
        aria-label="エフォート"
        title="エフォート（モデルがどれだけ考えるか）"
        className={`w-20 ${
          switching
            ? 'border-amber-500/15 bg-amber-500/20 text-amber-300'
            : NEUTRAL_FACE
        }`}
      >
        {switching ? `${pending.level}…` : (current ?? '—')}
      </SelectTrigger>
      <SelectContent>
        {EFFORT_LEVELS.map((level) => (
          <SelectItem
            key={level}
            value={level}
            data-testid="effort-option"
            data-value={level}
            note={NOTES[level]}
          >
            {level}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
