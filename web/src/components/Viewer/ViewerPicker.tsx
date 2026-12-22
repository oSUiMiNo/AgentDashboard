import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode, type RefObject } from 'react'
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover'

const FILTER_OVER = 8
const ITEM = '[data-pick-key]'

export interface PickItem {
  key: string
  search: string
  testId: string
  attrs?: Record<`data-${string}`, string>
  title?: string
  body: ReactNode
}

export interface PickControls {
  current: string | null
  query: string
  onQuery: (query: string) => void
  pick: (key: string) => void
}

function findItem(root: ParentNode, key: string | null): HTMLElement | null {
  if (key === null) {
    return null
  }
  return [...root.querySelectorAll<HTMLElement>(ITEM)].find((one) => one.dataset.pickKey === key) ?? null
}

export function ViewerPicker({
  kind,
  title,
  open,
  onOpenChange,
  trigger,
  anchor,
  current,
  onPick,
  quiet,
  children,
}: {
  kind: 'subagent' | 'changed-files'
  title: string
  open: boolean
  onOpenChange: (open: boolean) => void
  trigger?: ReactElement
  anchor?: RefObject<HTMLElement | null>
  current: string | null
  onPick: (key: string) => void
  quiet?: string
  children: (controls: PickControls) => ReactNode
}) {
  const [query, setQuery] = useState('')
  const picked = useRef(false)
  const change = (next: boolean) => {
    if (next) {
      setQuery('')
      picked.current = false
    }
    onOpenChange(next)
  }
  return (
    <Popover open={open} onOpenChange={change}>
      {trigger && <PopoverTrigger asChild>{trigger}</PopoverTrigger>}
      {anchor && <PopoverAnchor virtualRef={anchor as RefObject<HTMLElement>} />}
      <PopoverContent
        data-testid={`${kind}-picker`}
        data-viewer-picker=""
        data-quiet={quiet}
        aria-label={title}
        tabIndex={-1}
        align="start"
        collisionPadding={8}
        className="viewer-picker flex max-h-[min(70dvh,36rem,var(--radix-popover-content-available-height))] w-[min(30rem,calc(100vw-1rem))] flex-col gap-1.5 overflow-hidden rounded-lg p-1.5 outline-none"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          const content = event.currentTarget as HTMLElement
          const target = findItem(content, current) ?? content.querySelector<HTMLElement>(ITEM) ?? content
          target.focus()
          target.scrollIntoView?.({ block: 'nearest' })
        }}
        onCloseAutoFocus={(event) => {
          if (picked.current) {
            picked.current = false
            event.preventDefault()
          } else if (anchor) {
            event.preventDefault()
            anchor.current?.focus()
          }
        }}
        onEscapeKeyDown={(event) => {
          if (query !== '') {
            event.preventDefault()
            setQuery('')
          }
        }}
      >
        <p className="text-muted-foreground shrink-0 px-1.5 pt-0.5 text-xs font-medium">{title}</p>
        {children({
          current,
          query,
          onQuery: setQuery,
          pick: (key) => {
            picked.current = key !== current
            onOpenChange(false)
            onPick(key)
          },
        })}
      </PopoverContent>
    </Popover>
  )
}

export function PickList({
  testId,
  items,
  controls,
  filterLabel,
  empty,
  footer,
}: {
  testId: string
  items: PickItem[]
  controls: PickControls
  filterLabel: string
  empty: ReactNode
  footer?: ReactNode
}) {
  const { current, query, onQuery, pick } = controls
  const rootRef = useRef<HTMLDivElement>(null)
  const lastKey = useRef<string | null>(null)
  const filterable = items.length > FILTER_OVER
  const needle = filterable ? query.trim().toLowerCase() : ''
  const shown = needle === '' ? items : items.filter((item) => item.search.toLowerCase().includes(needle))

  useLayoutEffect(() => {
    const root = rootRef.current
    const active = document.activeElement
    const picker = root?.closest<HTMLElement>('[data-viewer-picker]')
    if (!root || !picker || (active !== document.body && active !== picker)) {
      return
    }
    const target = findItem(root, lastKey.current) ?? findItem(root, current) ?? root.querySelector<HTMLElement>(ITEM)
    target?.focus()
  })

  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const root = rootRef.current
    if (!root || event.altKey || event.ctrlKey || event.metaKey) {
      return
    }
    const buttons = [...root.querySelectorAll<HTMLElement>(ITEM)]
    const filter = root.querySelector<HTMLInputElement>('input')
    const target = event.target as HTMLElement
    const inFilter = target === filter
    const at = buttons.indexOf(target)
    const composing = event.nativeEvent.isComposing || event.key === 'Process'
    if (filter && at >= 0 && (composing || (event.key.length === 1 && event.key !== ' '))) {
      filter.focus()
      filter.setSelectionRange(filter.value.length, filter.value.length)
      return
    }
    if (composing) {
      return
    }
    let next: HTMLElement | null | undefined
    if (event.key === 'ArrowDown') {
      next = inFilter ? buttons[0] : buttons[Math.min(at + 1, buttons.length - 1)]
    } else if (event.key === 'ArrowUp' && !inFilter) {
      next = at <= 0 ? filter : buttons[at - 1]
    } else if (event.key === 'Home' && !inFilter) {
      next = buttons[0]
    } else if (event.key === 'End' && !inFilter) {
      next = buttons[buttons.length - 1]
    } else if (event.key === 'Enter' && inFilter && shown[0]) {
      event.preventDefault()
      pick(shown[0].key)
      return
    } else {
      return
    }
    event.preventDefault()
    next?.focus()
    next?.scrollIntoView?.({ block: 'nearest' })
  }

  return (
    <div ref={rootRef} data-testid={testId} className="flex min-h-0 flex-col gap-1.5" onKeyDown={move}>
      {filterable && (
        <input
          type="search"
          data-testid="viewer-filter"
          aria-label={filterLabel}
          placeholder="絞り込み"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          className="bg-foreground/5 focus-visible:ring-ring placeholder:text-muted-foreground w-full shrink-0 rounded-md px-2.5 py-1.5 text-sm outline-none focus-visible:ring-2 pointer-coarse:min-h-11"
        />
      )}
      <div className="flex min-h-0 flex-col gap-1 overflow-y-auto">
        {items.length === 0 ? (
          empty
        ) : shown.length === 0 ? (
          <p data-testid="viewer-no-match" className="text-muted-foreground px-2 py-3 text-sm">
            一致するものはありません
          </p>
        ) : (
          shown.map((item) => (
            <button
              key={item.key}
              type="button"
              data-testid={item.testId}
              data-pick-key={item.key}
              {...item.attrs}
              data-on={current === item.key ? 'true' : undefined}
              aria-current={current === item.key ? 'true' : undefined}
              title={item.title}
              onFocus={() => {
                lastKey.current = item.key
              }}
              onClick={() => pick(item.key)}
              className="prompt-face flex w-full min-w-0 shrink-0 flex-col gap-1 rounded-lg px-3 py-2 text-left"
            >
              {item.body}
            </button>
          ))
        )}
        {footer}
      </div>
    </div>
  )
}
