import { useEffect, useRef, useState, type RefObject } from 'react'

import { ChangedFilesEntry } from '@/components/ChangedFilesSheet/ChangedFilesSheet'
import { Button } from '@/components/ui/button'
import { InfoGlyph } from '@/components/ui/glyphs'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import type { CardId, ContextUsage, SessionCost } from '@/lib/protocol'
import { type Compactions, fetchCompactions, tokenText } from '@/lib/sessionInfo'
import { formatDuration } from '@/lib/time'
import { useContextWindow } from './useContextWindow'

type 圧縮の数 = { state: 'loading' } | { state: 'unknown' } | { state: 'known'; value: Compactions }

function 行({ label, testId, children }: { label: string; testId: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd data-testid={testId} className="flex items-baseline gap-2 tabular-nums">
        {children}
      </dd>
    </>
  )
}

function 回数({ label, count, testId }: { label: string; count: number; testId: string }) {
  return (
    <span data-testid={testId} className="inline-flex items-baseline gap-1">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-foreground font-medium">{count}</span>
      <span className="text-muted-foreground">回</span>
    </span>
  )
}

export function SessionInfo({
  cardId,
  usage,
  cost,
  triggerRef,
  onChangedFiles,
}: {
  cardId: CardId
  usage: ContextUsage | null
  cost: SessionCost | null
  triggerRef: RefObject<HTMLButtonElement | null>
  onChangedFiles: () => void
}) {
  const [open, setOpen] = useState(false)
  const 一覧へ渡した = useRef(false)
  const [圧縮, set圧縮] = useState<圧縮の数>({ state: 'loading' })
  const 窓 = useContextWindow(cardId, usage)

  useEffect(() => {
    if (!open) {
      return
    }
    let 生きている = true
    set圧縮({ state: 'loading' })
    void fetchCompactions(cardId).then((value) => {
      if (生きている) {
        set圧縮(value === null ? { state: 'unknown' } : { state: 'known', value })
      }
    })
    return () => {
      生きている = false
    }
  }, [open, cardId])

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          ref={triggerRef}
          data-testid="session-info"
          aria-label="このセッションの情報"
          data-tip="セッションの情報"
          className="ops-raised shrink-0"
        >
          <InfoGlyph />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        data-testid="session-info-card"
        align="center"
        collisionPadding={8}
        className="w-max max-w-[min(22rem,90vw)] min-w-56 p-3"
        onCloseAutoFocus={(event) => {
          if (一覧へ渡した.current) {
            一覧へ渡した.current = false
            event.preventDefault()
          }
        }}
      >
        <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-5 gap-y-2.5 text-xs">
          <行 label="コンテキスト" testId="session-info-tokens">
            {usage === null ? (
              <span className="text-muted-foreground">—</span>
            ) : (
              <>
                <span className="text-foreground font-medium">
                  {tokenText(usage.total_input_tokens)}
                  {窓 !== null && (
                    <span className="text-muted-foreground font-normal">
                      {' / '}
                      {tokenText(窓)}
                    </span>
                  )}
                </span>
                <span className="text-muted-foreground">{usage.used_percentage}%</span>
              </>
            )}
          </行>
          <行 label="費用" testId="session-info-cost">
            {cost === null ? (
              <span className="text-muted-foreground">—</span>
            ) : (
              <span className="text-foreground font-medium">
                ${(cost.total_cost_cents / 100).toFixed(2)}
              </span>
            )}
          </行>
          <行 label="時間" testId="session-info-duration">
            {cost === null ? (
              <span className="text-muted-foreground">—</span>
            ) : (
              <span className="text-foreground font-medium">
                {formatDuration(cost.total_duration_ms)}
              </span>
            )}
          </行>
          <行 label="コード" testId="session-info-lines">
            {cost === null ? (
              <span className="text-muted-foreground">—</span>
            ) : (
              <>
                <span className="font-medium text-emerald-400">+{cost.total_lines_added}</span>
                <span className="font-medium text-rose-400">-{cost.total_lines_removed}</span>
              </>
            )}
          </行>
          <行 label="圧縮" testId="session-info-compactions">
            {圧縮.state === 'loading' ? (
              <span className="text-muted-foreground">…</span>
            ) : 圧縮.state === 'unknown' ? (
              <span className="text-muted-foreground">—</span>
            ) : (
              <>
                <回数 label="自動" count={圧縮.value.auto} testId="session-info-compactions-auto" />
                <回数 label="手動" count={圧縮.value.manual} testId="session-info-compactions-manual" />
                {圧縮.value.other > 0 && (
                  <回数 label="その他" count={圧縮.value.other} testId="session-info-compactions-other" />
                )}
              </>
            )}
          </行>
        </dl>
        {cost !== null && (
          <p className="text-muted-foreground mt-3 text-[0.65rem]">
            費用は Claude Code が手元で計算した概算です
          </p>
        )}
        <div className="mt-3">
          <ChangedFilesEntry
            cardId={cardId}
            onOpen={() => {
              一覧へ渡した.current = true
              setOpen(false)
              onChangedFiles()
            }}
          />
        </div>
      </PopoverContent>
    </Popover>
  )
}
