import { useEffect, useRef, useState } from 'react'
import type { AtCandidate } from '@/lib/atCandidates'
import { mouseMoved } from '@/lib/pointer'
import { MAX_VISIBLE } from './SlashMenu'
import { keepSelectedInView, useMenuRoom } from './useMenuRoom'

interface Props {
  candidates: readonly AtCandidate[]
  selected: number | null
  partial: boolean
  onPick: (candidate: AtCandidate) => void
  onHover: (index: number) => void
}

export function visibleStart(before: number, selected: number | null, total: number): number {
  if (selected === null) {
    return 0
  }
  const last = Math.max(0, total - MAX_VISIBLE)
  let start = Math.min(before, last)
  if (selected < start) {
    start = selected
  } else if (selected >= start + MAX_VISIBLE) {
    start = selected - MAX_VISIBLE + 1
  }
  return Math.max(0, Math.min(start, last))
}

export function AtMenu({ candidates, selected, partial, onPick, onHover }: Props) {
  const [前の先頭, 先頭を覚える] = useState(0)
  const 先頭 = visibleStart(前の先頭, selected, candidates.length)
  if (先頭 !== 前の先頭) {
    先頭を覚える(先頭)
  }
  const 見せる = candidates.slice(先頭, 先頭 + MAX_VISIBLE)
  const 溢れ = candidates.length - 見せる.length
  const 枠 = useRef<HTMLDivElement>(null)
  const 一覧 = useRef<HTMLUListElement>(null)
  const 余地 = useMenuRoom(枠)
  useEffect(() => {
    keepSelectedInView(一覧.current, selected === null ? null : selected - 先頭)
  }, [selected, 余地, 先頭])

  return (
    <div
      ref={枠}
      data-testid="at-menu"
      className="absolute bottom-full left-0 z-50 mb-1 flex w-full flex-col overflow-hidden rounded-md border shadow-md"
      style={{ background: 'var(--color-popover)', maxHeight: 余地 ?? undefined }}
    >
      <ul
        ref={一覧}
        role="listbox"
        aria-label="ファイルとフォルダの候補"
        className="min-h-0 flex-1 overflow-y-auto p-1"
      >
        {見せる.map((candidate, 相対) => {
          const index = 先頭 + 相対
          const 選択中 = index === selected
          return (
            <li
              key={candidate.path}
              role="option"
              aria-selected={選択中}
              data-value={candidate.path}
              data-kind={candidate.isDir ? 'dir' : 'file'}
              data-selected={選択中 ? 'true' : undefined}
              className={`flex min-h-12 cursor-default flex-col justify-center gap-0.5 rounded-sm py-1.5 pr-2 text-xs select-none ${
                選択中 ? 'border-l-2 pl-[calc(0.5rem-2px)]' : 'border-l-0 pl-2'
              }`}
              style={
                選択中
                  ? {
                      background:
                        'color-mix(in oklch, var(--color-popover), var(--color-foreground) 10%)',
                      borderLeftColor: 'var(--accent-edge, currentColor)',
                    }
                  : { background: 'transparent' }
              }
              onMouseMove={(event) => mouseMoved(event.nativeEvent) && onHover(index)}
              onMouseDown={(event) => {
                event.preventDefault()
                onPick(candidate)
              }}
            >
              <span className="flex items-baseline gap-2">
                <span className="min-w-0 truncate font-medium">
                  {candidate.name}
                  {candidate.isDir ? '/' : ''}
                </span>
                <span className="text-muted-foreground shrink-0 text-[0.65rem]">
                  {candidate.isDir ? 'フォルダ' : 'ファイル'}
                </span>
              </span>
              {candidate.dir !== '' && (
                <span className="text-muted-foreground truncate text-[0.65rem] leading-tight">
                  {candidate.dir}
                </span>
              )}
            </li>
          )
        })}
      </ul>

      {(溢れ > 0 || partial) && (
        <div className="text-muted-foreground shrink-0 border-t px-2 py-1 text-[0.65rem] leading-tight">
          {溢れ > 0 && <p data-testid="at-menu-more">ほか {溢れ} 件あります</p>}
          {partial && (
            <p data-testid="at-menu-partial">
              深いフォルダは途中までしか探していません。「/」で降りると絞れます
            </p>
          )}
        </div>
      )}
    </div>
  )
}
