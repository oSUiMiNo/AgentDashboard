/**
 * 左の列の区切り（小さい見出し＋行）。並べ方と掴み方は一覧（`PjtSections`）と同じで、
 * 区切りの中は区切りごとの `useReorder`、区切りをまたぐのは `useSectionDrop`。
 */

import { memo, useCallback, useMemo, type KeyboardEvent } from 'react'

import { useHeadingGrip } from '@/components/PjtGroups/useHeadingGrip'
import { useSectionState } from '@/components/PjtGroups/usePjtStates'
import { ChevronGlyph } from '@/components/ui/glyphs'
import { isClosed, isTitled, sectionKey, sectionName, type Section } from '@/lib/projectGroups'
import { useHeadingFold } from '@/lib/useHeadingFold'
import { useReorder, type Bound, type Scroller } from '@/lib/useReorder'
import { useSectionDrop, type SectionDrop } from '@/lib/useSectionDrop'
import { useStableCallback } from '@/lib/useStableCallback'
import { setSectionCollapsed } from '@/stores/sectionCollapse'
import { useSettingsStore } from '@/stores/settings'

import { headKey, MOVE_KEYS, shownRows, type ColumnItem } from './columnRows'
import { PjtTabRow } from './PjtTabRow'
import { StateMark } from './StateMark'

interface RowText {
  name: string
  pc: string | null
}

interface Shared {
  activeKey: string | null
  stop: string
  opened: ReadonlySet<string>
  textOf: (item: ColumnItem) => RowText
  path: (key: string) => string
  onSelect: (key: string) => void
  onClose: (key: string) => void
  onFocus: (key: string) => void
}

interface Props extends Shared {
  sections: Section<ColumnItem>[]
  /** 利用者のグループが1つでもある */
  grouped: boolean
  collapse: Record<string, boolean>
  scroller: Scroller
  /** 区切りの中の新しい並び。理由を返せば元へ戻る */
  onOrder: (section: string, keys: readonly string[]) => Promise<string | null>
  onMove: (key: string, to: string) => void
  onGroupOrder: (next: readonly string[]) => Promise<string | null>
}

export function PjtColumnSections({
  sections,
  grouped,
  collapse,
  scroller,
  onOrder,
  onMove,
  onGroupOrder,
  ...shared
}: Props) {
  const drop = useSectionDrop({
    accepts: (key) => grouped && key !== 'unregistered' && key !== 'harness',
    scroller,
  })

  const userKey = sections.flatMap((one) => (one.kind === 'user' ? [one.group.id] : [])).join('\0')
  const userIds = useMemo(() => (userKey === '' ? [] : userKey.split('\0')), [userKey])
  const headings = useReorder({ ids: userIds, scroller, onCommit: onGroupOrder })
  const { folded, track, grab } = useHeadingFold(headings.bind, scroller, userIds)
  const quiet = useSettingsStore((store) => store.settings.motion_quiet)

  const byId = new Map(
    sections.flatMap((one) => (one.kind === 'user' ? [[one.group.id, one] as const] : [])),
  )
  const ordered = [
    ...headings.order.flatMap((id) => byId.get(id) ?? []),
    ...sections.filter((one) => one.kind !== 'user'),
  ]

  return (
    <>
      {folded !== null && folded > 0 && <li aria-hidden style={{ height: folded }} />}
      {ordered.map((section) => {
        const key = sectionKey(section)
        const user = section.kind === 'user'
        const closed = isClosed(section, grouped, collapse)
        return (
          <li
            key={key}
            ref={(element) => {
              drop.sectionRef(key)(element)
              if (user) headings.itemRef(key)(element)
              track(key, element)
            }}
            data-testid="pjt-col-section"
            data-section={key}
            data-section-kind={section.kind}
            {...(user
              ? {
                  'data-reorder-item': '',
                  'data-reorder-kind': 'section',
                  'data-reordering': headings.reordering ? 'true' : 'false',
                  'data-dragging': headings.dragging === key ? 'true' : undefined,
                  'data-quiet': quiet === 'lively' ? undefined : quiet,
                }
              : {})}
            className="pjt-section"
          >
            <ColumnSection
              {...shared}
              section={section}
              titled={isTitled(section, grouped)}
              closed={closed}
              folded={folded !== null}
              cross={grouped && (section.kind === 'user' || section.kind === 'ungrouped')}
              drop={drop}
              scroller={scroller}
              grab={user ? grab : undefined}
              onOrder={onOrder}
              onMove={onMove}
            />
          </li>
        )
      })}
    </>
  )
}

interface SectionProps extends Shared {
  section: Section<ColumnItem>
  titled: boolean
  closed: boolean
  /** グループを運んでいる間は、見出しだけ */
  folded: boolean
  /** 行を、ほかの区切りへ運べる */
  cross: boolean
  drop: SectionDrop
  scroller: Scroller
  grab?: (id: string) => Bound
  onOrder: Props['onOrder']
  onMove: Props['onMove']
}

function ColumnSection({
  section,
  titled,
  closed,
  folded,
  cross,
  drop,
  scroller,
  grab,
  onOrder,
  onMove,
  activeKey,
  stop,
  opened,
  textOf,
  path,
  onSelect,
  onClose,
  onFocus,
}: SectionProps) {
  const key = sectionKey(section)
  const rows = folded ? [] : shownRows(section, closed, activeKey)

  // **並びが同じ間は、同じ配列と同じ道具を渡す**（行の `memo` が効くように）
  const idsKey = rows.flatMap((item) => (item.projectId === undefined ? [] : [item.key])).join('\0')
  const ids = useMemo(() => (idsKey === '' ? [] : idsKey.split('\0')), [idsKey])
  const reorder = useReorder<string>({
    ids,
    scroller,
    onCommit: useStableCallback((next: readonly string[]) => onOrder(key, next)),
    away: cross ? drop.away : undefined,
    onLost: drop.cancel,
  })
  const { bind } = reorder
  const { track } = drop
  const rowBind = useCallback(
    (row: string): Bound =>
      cross ? track(key, bind(row), (to) => onMove(row, to)) : bind(row),
    [bind, cross, key, onMove, track],
  )

  const byKey = new Map(rows.map((item) => [item.key, item]))
  const shown = [
    ...reorder.order.flatMap((id) => byKey.get(id) ?? []),
    ...rows.filter((item) => item.projectId === undefined),
  ]
  const allKey = section.items.map((item) => item.key).join('\0')
  const all = useMemo(() => (allKey === '' ? [] : allKey.split('\0')), [allKey])

  return (
    <>
      {titled && (
        <ColumnHeading
          section={key}
          name={sectionName(section)}
          collapsed={closed}
          pjts={all}
          tabStop={stop === headKey(key)}
          grab={grab}
          onFocus={onFocus}
        />
      )}
      {shown.length > 0 && (
        <ul className="pjt-rows">
          {shown.map((item) => {
            const { name, pc } = textOf(item)
            return (
              <PjtTabRow
                key={item.key}
                tabKey={item.key}
                host={item.host}
                project={item.project}
                name={name}
                pc={pc}
                open={opened.has(item.key)}
                selected={item.key === activeKey}
                tabStop={item.key === stop}
                reordering={reorder.reordering}
                dragging={reorder.dragging === item.key}
                itemRef={reorder.itemRef}
                bind={item.projectId === undefined ? undefined : rowBind}
                path={path}
                onSelect={onSelect}
                onClose={onClose}
                onFocus={onFocus}
              />
            )
          })}
        </ul>
      )}
    </>
  )
}

interface HeadingProps {
  section: string
  name: string
  collapsed: boolean
  /** 中の PJT（`tabKey`） */
  pjts: readonly string[]
  tabStop: boolean
  grab?: (id: string) => Bound
  onFocus: (key: string) => void
}

const ColumnHeading = memo(function ColumnHeading({
  section,
  name,
  collapsed,
  pjts,
  tabStop,
  grab,
  onFocus,
}: HeadingProps) {
  const quiet = useSettingsStore((store) => store.settings.motion_quiet)
  const state = useSectionState(collapsed ? pjts : null)
  const bound = useMemo(() => grab?.(section), [grab, section])
  const grip = useHeadingGrip(bound)
  const toggle = () => setSectionCollapsed('column', section, !collapsed)
  const onKeyDown = (event: KeyboardEvent) => {
    const close = event.key === 'ArrowLeft'
    if (!close && event.key !== 'ArrowRight') return
    event.preventDefault()
    if (close !== collapsed) toggle()
  }

  return (
    <div className="pjt-head" data-quiet={quiet === 'lively' ? undefined : quiet} {...grip}>
      <button
        type="button"
        data-testid="pjt-col-toggle"
        data-pjt-row=""
        tabIndex={tabStop ? 0 : -1}
        aria-expanded={!collapsed}
        data-tip-focus={grab === undefined ? undefined : MOVE_KEYS[1]}
        aria-keyshortcuts={grab === undefined ? undefined : MOVE_KEYS[0]}
        onClick={toggle}
        onKeyDown={onKeyDown}
        onFocus={() => onFocus(headKey(section))}
      >
        <ChevronGlyph direction={collapsed ? 'right' : 'down'} className="size-3 shrink-0" />
        <span className="pjt-head-name" data-testid="pjt-col-group-name" data-edge-fade="" data-tip-cut={name}>
          {name}
        </span>
        {state !== null && <StateMark state={state} />}
      </button>
    </div>
  )
})
