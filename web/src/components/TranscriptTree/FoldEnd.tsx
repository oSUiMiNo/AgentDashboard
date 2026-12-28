import { ChevronGlyph } from '@/components/ui/glyphs'
import type { FoldEndRow } from '@/lib/transcriptFold'

export function FoldEnd({ row, onToggle, label = '途中の作業を畳む' }: { row: FoldEndRow; onToggle: () => void; label?: string }) {
  return (
    <div
      data-testid="transcript-row"
      data-kind="fold-end"
      data-fold-id={row.foldId}
      style={{ paddingLeft: `${row.depth * 1.25}rem` }}
      className="pt-1 text-sm"
    >
      <button
        type="button"
        onClick={onToggle}
        className="text-fold-muted flex w-full items-center gap-2 px-2 text-left"
      >
        {label}
        <ChevronGlyph direction="up" className="size-3.5" />
      </button>
    </div>
  )
}
