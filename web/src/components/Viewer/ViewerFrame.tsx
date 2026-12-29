import { useEffect, useRef, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { ArrowUpGlyph, ChevronGlyph } from '@/components/ui/glyphs'
import { useKeptLayoutEffect } from '@/lib/pjtTabScope'

const VIEWER_SURFACE = '[data-viewer-surface], [data-testid="transcript-tree"]'

const TYPING = 'input, textarea, select, [contenteditable="true"]'

const COMPOSER = '[data-testid="composer-input"]'

export function ViewerFrame({
  kind,
  label,
  focusKey,
  active,
  quiet,
  index,
  total,
  unit,
  onStep,
  onBack,
  backName,
  onDismiss,
  name,
  nameTitle,
  meta,
  listButton,
  children,
}: {
  kind: 'subagent' | 'changed-files'
  label: string
  focusKey: string
  active: boolean
  quiet?: string
  index: number
  total: number
  unit: string
  onStep: (delta: 1 | -1) => void
  onBack: () => void
  backName?: string
  onDismiss?: () => boolean
  name: string
  nameTitle?: string
  meta: ReactNode
  listButton: ReactNode
  children: ReactNode
}) {
  const rootRef = useRef<HTMLElement>(null)
  const latest = useRef({ active, onStep, onBack, onDismiss })
  latest.current = { active, onStep, onBack, onDismiss }
  const backTo = backName === undefined ? 'メインの会話' : `「${backName}」`

  useKeptLayoutEffect(() => {
    const root = rootRef.current
    if (!root || !latest.current.active) {
      return
    }
    const held = document.activeElement
    if (held?.matches(COMPOSER)) {
      return
    }
    if (held instanceof HTMLButtonElement && !held.disabled && held.closest('[data-viewer-nav]') && root.contains(held)) {
      return
    }
    const surface = root.querySelector<HTMLElement>(VIEWER_SURFACE) ?? root
    surface.tabIndex = -1
    surface.focus({ preventScroll: true })
  }, [focusKey])

  useEffect(() => {
    const root = rootRef.current
    if (!root) {
      return
    }
    const scope = root.closest<HTMLElement>('[data-testid="session-view"]') ?? root
    const onKey = (event: KeyboardEvent) => {
      if (!latest.current.active || event.defaultPrevented || event.isComposing) {
        return
      }
      const target = event.target as HTMLElement
      const mine =
        root.contains(target) ||
        target.closest('[data-testid="session-ops"]') !== null ||
        target === scope ||
        target.hasAttribute('data-rail-pane')
      if (event.ctrlKey || event.metaKey || event.shiftKey) {
        return
      }
      const step = event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')
      if (!(step && target.matches(COMPOSER)) && (!mine || target.matches(TYPING))) {
        return
      }
      if (event.key === 'Escape' && !event.altKey) {
        event.preventDefault()
        event.stopPropagation()
        if (!latest.current.onDismiss?.()) {
          latest.current.onBack()
        }
        return
      }
      if (step) {
        event.preventDefault()
        event.stopPropagation()
        latest.current.onStep(event.key === 'ArrowUp' ? -1 : 1)
      }
    }
    scope.addEventListener('keydown', onKey)
    return () => scope.removeEventListener('keydown', onKey)
  }, [])

  return (
    <section
      ref={rootRef}
      tabIndex={-1}
      data-testid={`${kind}-viewer`}
      aria-label={label}
      data-quiet={quiet}
      className="viewer bg-[var(--pane-face,var(--background))] @container absolute inset-0 flex min-h-0 min-w-0 flex-col gap-1.5 outline-none"
    >
      <div
        data-testid="viewer-head"
        className="viewer-head bg-muted/30 flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-lg px-1.5 py-1"
      >
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid={`${kind}-back`}
          aria-label={`${backTo}へ戻る`}
          data-tip={`${backTo}へ戻る`}
          data-tip-keys="Esc"
          onClick={onBack}
          className="shrink-0 gap-1 px-1.5"
        >
          <ArrowUpGlyph className="size-3.5 -rotate-90 stroke-2" />
          {backName === undefined ? (
            <span className="hidden @md:inline">{backTo}へ</span>
          ) : (
            <span className="hidden max-w-[min(14rem,30cqw)] min-w-0 @md:flex">
              「<span className="truncate">{backName}</span>」へ
            </span>
          )}
        </Button>
        <h3 className="line-clamp-2 min-w-0 flex-1 text-sm font-semibold wrap-anywhere @3xl:line-clamp-1" data-tip-cut={nameTitle ?? name}>
          {name}
        </h3>
        <div
          data-testid="viewer-meta"
          className="text-muted-foreground order-last flex min-w-0 basis-full flex-wrap items-center gap-x-3 gap-y-0.5 px-1.5 pb-0.5 text-xs tabular-nums @3xl:order-none @3xl:basis-auto @3xl:flex-nowrap @3xl:p-0"
        >
          {meta}
        </div>
        <div data-viewer-nav="" className="flex shrink-0 items-center">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="viewer-prev"
            aria-label={`前の${unit}`}
            data-tip={`前の${unit}`}
            data-tip-keys="Alt+↑"
            disabled={total === 0 || index === 0}
            onClick={() => onStep(-1)}
          >
            <ChevronGlyph direction="left" className="size-3.5" />
          </Button>
          <span data-testid="viewer-position" className="text-muted-foreground min-w-12 text-center text-xs tabular-nums">
            {index < 0 ? '–' : index + 1} / {total}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="viewer-next"
            aria-label={`次の${unit}`}
            data-tip={`次の${unit}`}
            data-tip-keys="Alt+↓"
            disabled={total === 0 || index === total - 1}
            onClick={() => onStep(1)}
          >
            <ChevronGlyph direction="right" className="size-3.5" />
          </Button>
        </div>
        {listButton}
      </div>
      {children}
    </section>
  )
}
