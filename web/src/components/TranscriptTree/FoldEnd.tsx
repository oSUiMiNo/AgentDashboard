import { ChevronGlyph } from '@/components/ui/glyphs'
import type { FoldEndRow } from '@/lib/transcriptFold'

export function FoldEnd({ row, onToggle }: { row: FoldEndRow; onToggle: () => void }) {
  return (
    <div
      data-testid="transcript-row"
      data-kind="fold-end"
      data-fold-id={row.foldId}
      style={{ paddingLeft: `${row.depth * 1.25}rem` }}
      className="py-0.5 text-sm"
    >
      <button
        type="button"
        onClick={onToggle}
        className="hover:bg-muted/40 text-fold-muted flex w-full items-center gap-2 rounded px-1 text-left"
      >
        途中の作業を畳む
        <ChevronGlyph direction="up" className="size-3.5" />
      </button>
    </div>
  )
}
