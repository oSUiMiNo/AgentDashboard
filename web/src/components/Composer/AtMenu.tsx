import { useEffect, useRef } from 'react'
import type { AtCandidate } from '@/lib/atCandidates'
import { MAX_VISIBLE } from './SlashMenu'
import { keepSelectedInView, useMenuRoom } from './useMenuRoom'

interface Props {
  candidates: readonly AtCandidate[]
  selected: number | null
  partial: boolean
  onPick: (candidate: AtCandidate) => void
  onHover: (index: number) => void
}

export function AtMenu({ candidates, selected, partial, onPick, onHover }: Props) {
  const 見せる = candidates.slice(0, MAX_VISIBLE)
  const 溢れ = candidates.length - 見せる.length
  const 枠 = useRef<HTMLDivElement>(null)
  const 一覧 = useRef<HTMLUListElement>(null)
  const 余地 = useMenuRoom(枠)
  useEffect(() => {
    keepSelectedInView(一覧.current, selected)
  }, [selected, 余地])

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
        {見せる.map((candidate, index) => {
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
              onMouseEnter={() => onHover(index)}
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
