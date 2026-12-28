import { memo, useEffect, useMemo, useRef, type PointerEvent } from 'react'

import { RemoveConfirm } from '@/components/ProjectGroup/RemoveConfirm'
import { CloseGlyph } from '@/components/ui/glyphs'
import { composerBusyIn } from '@/lib/composerBusy'
import { openNewTab, wantsNewTab } from '@/lib/openInNewTab'
import { LONG_PRESS_MS, movedTooFar } from '@/lib/press'
import { useGrip } from '@/lib/useGrip'
import type { Bound } from '@/lib/useReorder'
import { useSettingsStore } from '@/stores/settings'

import { StateMark } from './StateMark'
import { STATE_WORD, usePjtTabState } from './tabState'

interface Props {
  tabKey: string
  host: string
  project: string
  name: string
  /** 同じパスの PJT が別の PC にもある時の、PC の名前 */
  pc: string | null
  /** 画面を開いている。開いていない行は薄い字で、✕ を出さない */
  open: boolean
  selected: boolean
  /** Tab キーで入れる行か（列の中で1つ） */
  tabStop: boolean
  reordering: boolean
  dragging: boolean
  itemRef: (key: string) => (element: HTMLElement | null) => void
  /** 掴めない行（登録していないフォルダ）には渡さない */
  bind?: (key: string) => Bound
  /** このタブを開き直す先（ブラウザの新しいタブで開くときに使う） */
  path: (key: string) => string
  onSelect: (key: string) => void
  onClose: (key: string) => void
  onFocus: (key: string) => void
}

/** **`memo` で包む**——移るたび・並びが変わるたびに、列の全部の行を描き直さない */
/** `aria-keyshortcuts` の綴りと、`title` に添える字。その行で効く物だけを出す */
export const MOVE_KEYS = [
  'Control+Shift+ArrowUp Control+Shift+ArrowDown',
  '並べ替え：Ctrl+Shift+↑ ↓',
] as const
const CLOSE_KEYS = ['Delete Backspace', '閉じる：Delete'] as const

export const PjtTabRow = memo(function PjtTabRow({
  tabKey,
  host,
  project,
  name,
  pc,
  open,
  selected,
  tabStop,
  reordering,
  dragging,
  itemRef,
  bind,
  path,
  onSelect,
  onClose,
  onFocus,
}: Props) {
  const ref = useMemo(() => itemRef(tabKey), [itemRef, tabKey])
  const grip = useMemo(() => bind?.(tabKey), [bind, tabKey])
  const state = usePjtTabState(host, project, selected)
  const quiet = useSettingsStore((store) => store.settings.motion_quiet)
  const close = useRef<HTMLButtonElement>(null)
  const held = useGrip({
    enabled: grip !== undefined,
    when: (event) => (event.pointerType === 'mouse' ? 'move' : 'hold'),
    onGrab: (origin) => grip?.onGrab(origin),
    onMove: (point) => grip?.onMove(point),
    onDrop: () => grip?.onDrop(),
  })
  const press = useLongPress(held.arm)
  const keys = [
    ...(bind === undefined ? [] : [MOVE_KEYS]),
    ...(open ? [CLOSE_KEYS] : []),
  ]

  // 同名を分ける番号は、端のぼかしの外に置く
  const [, base, number] = /^(.*) (\(\d+\))$/.exec(name) ?? [null, name, null]
  const tabIndex = tabStop ? 0 : -1

  return (
    <li
      ref={ref}
      {...held.handlers}
      onPointerDown={(event) => {
        held.handlers.onPointerDown(event)
        if (grip !== undefined) press.start(event)
      }}
      onPointerMove={press.move}
      onPointerUp={press.cancel}
      onPointerCancel={press.cancel}
      onClickCapture={(event) => {
        if (press.swallow()) {
          event.preventDefault()
          event.stopPropagation()
          return
        }
        held.handlers.onClickCapture(event)
      }}
      onContextMenu={(event) => {
        if (press.touching()) event.preventDefault()
      }}
      data-testid="pjt-tab"
      data-pjt-key={tabKey}
      data-selected={selected || undefined}
      data-closed={!open || undefined}
      data-state={state ?? undefined}
      data-reorder-item={grip === undefined ? undefined : ''}
      data-reorder-kind="tab"
      data-reordering={reordering ? 'true' : 'false'}
      data-dragging={dragging ? 'true' : undefined}
      data-quiet={quiet === 'lively' ? undefined : quiet}
      className="pjt-tab"
    >
      <button
        type="button"
        className="pjt-tab-main"
        data-pjt-row=""
        tabIndex={tabIndex}
        title={[name, project, pc, state && STATE_WORD[state], keys.map(([, word]) => word).join('　')]
          .filter(Boolean)
          .join('\n')}
        aria-current={selected ? 'page' : undefined}
        aria-keyshortcuts={keys.map(([shortcut]) => shortcut).join(' ') || undefined}
        onFocus={() => onFocus(tabKey)}
        onClick={(event) => {
          if (wantsNewTab(event)) openNewTab(path(tabKey))
          else onSelect(tabKey)
        }}
        onMouseDown={(event) => {
          // 中ボタンは「閉じる」に使う。自動スクロールを始めさせない
          if (event.button === 1) event.preventDefault()
        }}
        onAuxClick={(event) => {
          // 閉じる道は ✕ の1本にする（添付の確かめもそこに付く）
          if (event.button === 1) close.current?.click()
        }}
      >
        <span className="pjt-name" data-edge-fade="">
          {base}
        </span>
        {number && <span className="pjt-number">{number}</span>}
        {pc && <span className="pjt-pc">{pc}</span>}
        {state !== null && <StateMark state={state} />}
      </button>
      {open && (
        <RemoveConfirm
          問い="タブを閉じますか"
          添え書き="送っていない添付は消えます。"
          押す字="閉じる"
          testId="pjt-tab-close"
          onConfirm={() => onClose(tabKey)}
        >
          <button
            ref={close}
            type="button"
            className="pjt-close"
            data-no-grab=""
            data-testid="pjt-tab-close"
            tabIndex={tabIndex}
            aria-label={`${name} のタブを閉じる`}
            title={`${name} のタブを閉じる`}
            onClick={(event) => {
              if (composerBusyIn(tabKey) === 0) {
                // 失う物が無ければ、確かめを開かせない
                event.preventDefault()
                onClose(tabKey)
              }
            }}
          >
            <CloseGlyph className="size-3" />
          </button>
        </RemoveConfirm>
      )}
    </li>
  )
})

/** 指の長押しで掴む。動いたら縦送りとみなしてやめる。 */
function useLongPress(arm: () => void) {
  const pending = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null)
  const touch = useRef(false)
  const armed = useRef(false)

  const cancel = () => {
    if (pending.current !== null) clearTimeout(pending.current.timer)
    pending.current = null
  }
  useEffect(() => () => clearTimeout(pending.current?.timer), [])

  return {
    cancel,
    start: (event: PointerEvent) => {
      cancel()
      armed.current = false
      touch.current = event.pointerType !== 'mouse'
      if (!touch.current || (event.target as Element).closest('[data-no-grab]')) return
      pending.current = {
        x: event.clientX,
        y: event.clientY,
        timer: setTimeout(() => {
          armed.current = true
          arm()
        }, LONG_PRESS_MS),
      }
    },
    move: (event: PointerEvent) => {
      const at = pending.current
      if (at !== null && movedTooFar(event.clientX - at.x, event.clientY - at.y)) cancel()
    },
    touching: () => touch.current,
    /** 掴んで離しただけの `click` では移らない */
    swallow: () => {
      const was = armed.current
      armed.current = false
      return was
    },
  }
}
