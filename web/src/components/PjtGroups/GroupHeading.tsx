/**
 * グループの見出し（一覧と左の列で同じ部品）。
 *
 * 押すと畳む・開く。`grab` があれば見出しを掴んで運べる（指は長押しから）。名前の変更と
 * 削除の口は、渡されたときだけ出す。
 */

import { useState, type KeyboardEvent, type ReactNode } from 'react'

import { RemoveConfirm } from '@/components/ProjectGroup/RemoveConfirm'
import { StateMark } from '@/components/PjtTabs/StateMark'
import type { PjtTabState } from '@/components/PjtTabs/tabState'
import { Button } from '@/components/ui/button'
import { ChevronGlyph, PencilGlyph, TrashGlyph } from '@/components/ui/glyphs'
import { NO_GRAB_ATTR, useGrip } from '@/lib/useGrip'
import { useLongPress } from '@/lib/useLongPress'
import type { Bound } from '@/lib/useReorder'
import { useSettingsStore } from '@/stores/settings'

interface Props {
  name: string
  /** 中の PJT の数 */
  count: number
  collapsed: boolean
  onToggle: () => void
  /** 畳んでいる間だけ出す、中でいちばん強い状態 */
  state?: PjtTabState | null
  /** 名前を変える。断られたら理由を返す */
  onRename?: (name: string) => Promise<string | null>
  /** グループを消す。断られたら理由を返す */
  onRemove?: () => Promise<string | null>
  grab?: Bound
  /** 右端に足すもの */
  children?: ReactNode
}

export function GroupHeading({
  name,
  count,
  collapsed,
  onToggle,
  state = null,
  onRename,
  onRemove,
  grab,
  children,
}: Props) {
  const quiet = useSettingsStore((store) => store.settings.motion_quiet)
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const grip = useGrip({
    enabled: grab !== undefined && draft === null,
    when: (event) => (event.pointerType === 'mouse' ? 'move' : 'hold'),
    onGrab: (origin) => grab?.onGrab(origin),
    onMove: (point) => grab?.onMove(point),
    onDrop: () => grab?.onDrop(),
  })
  const press = useLongPress(grip.arm)

  const commit = () => {
    const next = draft?.trim() ?? ''
    setDraft(null)
    if (next === '' || next === name) return
    void onRename?.(next).then(setError)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter') {
      commit()
    } else if (event.key === 'Escape') {
      // 一覧の Esc（選択を外す）へは渡さない
      event.preventDefault()
      setDraft(null)
    }
  }

  return (
    <div data-testid="pjt-group-heading">
      <div
        className="group/heading flex h-9 items-center gap-1 select-none"
        data-quiet={quiet === 'lively' ? undefined : quiet}
        style={{ WebkitTouchCallout: 'none' }}
        onPointerDown={(event) => {
          grip.handlers.onPointerDown(event)
          press.start(event)
        }}
        onPointerMove={press.move}
        onPointerUp={press.cancel}
        onPointerCancel={press.cancel}
        onLostPointerCapture={grip.handlers.onLostPointerCapture}
        onClickCapture={(event) => {
          if (press.swallow()) {
            event.preventDefault()
            event.stopPropagation()
            return
          }
          grip.handlers.onClickCapture(event)
        }}
        onContextMenu={(event) => {
          if (press.touching()) event.preventDefault()
        }}
        onClick={(event) => event.stopPropagation()}
      >
        {draft !== null ? (
          // 名前の字が動かないように、山形と数は置いたまま、名前の場所だけを入力欄にする
          <div className="flex min-w-0 items-center gap-2 pr-2 pl-1">
            <ChevronGlyph
              direction={collapsed ? 'right' : 'down'}
              className="text-muted-foreground size-3.5 shrink-0"
            />
            <input
              data-testid="pjt-group-name-input"
              aria-label="グループの名前"
              autoFocus
              maxLength={60}
              value={draft}
              onFocus={(event) => event.target.select()}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onKeyDown}
              onBlur={commit}
              {...{ [NO_GRAB_ATTR]: '' }}
              className="bg-input/40 focus-visible:ring-ring/50 field-sizing-content -ml-2 h-8 max-w-full min-w-24 rounded-md px-2 text-sm font-semibold outline-none focus-visible:ring-3"
            />
            <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{count}</span>
          </div>
        ) : (
          <h2 className="h-full min-w-0">
            <button
              type="button"
              data-testid="pjt-group-toggle"
              aria-expanded={!collapsed}
              onClick={onToggle}
              className="hover:bg-muted/40 focus-visible:ring-ring/50 flex h-full max-w-full items-center gap-2 rounded-md pr-2 pl-1 outline-none focus-visible:ring-3"
            >
              <ChevronGlyph
                direction={collapsed ? 'right' : 'down'}
                className="text-muted-foreground size-3.5 shrink-0"
              />
              <span data-testid="pjt-group-name" className="truncate text-sm font-semibold">
                {name}
              </span>
              <span
                data-testid="pjt-group-count"
                className="text-muted-foreground shrink-0 text-xs tabular-nums"
              >
                {count}
              </span>
            </button>
          </h2>
        )}
        {collapsed && state !== null && <StateMark state={state} />}
        {draft === null && (onRename !== undefined || onRemove !== undefined) && (
          <div
            {...{ [NO_GRAB_ATTR]: '' }}
            className="flex shrink-0 items-center opacity-0 transition-opacity group-hover/heading:opacity-100 has-[:focus-visible]:opacity-100 has-[[data-state=open]]:opacity-100 pointer-coarse:opacity-100"
          >
            {onRename !== undefined && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-testid="pjt-group-rename"
                aria-label={`グループ「${name}」の名前を変える`}
                title="名前を変える"
                className="text-muted-foreground hover:text-foreground size-8 pointer-coarse:size-11"
                onClick={() => {
                  setError(null)
                  setDraft(name)
                }}
              >
                <PencilGlyph className="size-4" />
              </Button>
            )}
            {onRemove !== undefined && (
              <RemoveConfirm
                問い={`グループ「${name}」を消しますか？`}
                添え書き="中の PJT はグループなしへ戻ります。"
                押す字="消す"
                testId="pjt-group-remove"
                onConfirm={() => {
                  void onRemove().then(setError)
                }}
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  data-testid="pjt-group-remove"
                  aria-label={`グループ「${name}」を消す`}
                  title="グループを消す"
                  className="text-muted-foreground hover:text-foreground size-8 pointer-coarse:size-11"
                >
                  <TrashGlyph className="size-4" />
                </Button>
              </RemoveConfirm>
            )}
          </div>
        )}
        {children}
      </div>
      {error !== null && (
        <p data-testid="pjt-group-error" role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
    </div>
  )
}
