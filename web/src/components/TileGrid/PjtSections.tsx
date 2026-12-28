/**
 * 一覧の箱の並び。グループの区切り（見出し＋箱）と、区切りをまたぐ掴み。
 *
 * 区切りの中の並べ替えは区切りごとの `useReorder`、区切りをまたぐ判定は `useSectionDrop`、
 * グループの順は見出しだけの `useReorder` が持つ。
 */

import { useEffect } from 'react'

import { GroupHeading } from '@/components/PjtGroups/GroupHeading'
import { useCardsState } from '@/components/PjtGroups/usePjtStates'
import { ProjectGroup } from '@/components/ProjectGroup/ProjectGroup'
import {
  boxKey as 鍵,
  isClosed,
  isTitled,
  sectionKey,
  sectionName,
  type Section,
} from '@/lib/projectGroups'
import type { ProjectKind } from '@/lib/protocol'
import { useHeadingFold } from '@/lib/useHeadingFold'
import { useReorder, type Bound, type Scroller } from '@/lib/useReorder'
import { useSectionDrop, type SectionDrop } from '@/lib/useSectionDrop'
import { removePjtGroup, renamePjtGroup } from '@/stores/projectGroups'
import { setSectionCollapsed, useSectionCollapse } from '@/stores/sectionCollapse'
import { unselect } from '@/stores/selection'
import type { ProjectGrouping } from '@/stores/sessions'
import { useSettingsStore } from '@/stores/settings'

/** 箱は同じ大きさで、入るだけ横に並べる。1つでも横いっぱいには伸ばさない */
const GRID = 'grid grid-cols-[repeat(auto-fill,minmax(min(318px,100%),1fr))] gap-3'

interface BoxGridProps {
  items: ProjectGrouping[]
  kind: ProjectKind
  scroller: Scroller
  /** 区切りの中の新しい並び（[`鍵`]）を保存する。理由を返せば元へ戻る */
  onOrder: (next: readonly string[]) => Promise<string | null>
  /** ほかの区切りへ落とせるときだけ渡す */
  drop?: { key: string; track: SectionDrop; onDrop: (projectId: string, to: string) => void }
}

export function BoxGrid({ items, kind, scroller, onOrder, drop }: BoxGridProps) {
  // 並べ替えられるのは記録を持つ枠だけ。カードから逆算した箱は書き戻す先が無い
  const frames = items.filter((group) => group.projectId !== undefined)
  const others = items.filter((group) => group.projectId === undefined)
  const { order, dragging, bind, itemRef, reordering } = useReorder({
    ids: frames.map(鍵),
    scroller,
    onCommit: onOrder,
    away: drop?.track.away,
    onLost: drop?.track.cancel,
  })
  const byKey = new Map(frames.map((group) => [鍵(group), group]))
  const 並び = [
    ...order
      .map((key) => byKey.get(key))
      .filter((group): group is ProjectGrouping => group !== undefined),
    ...others,
  ]
  const grabOf = (group: ProjectGrouping): Bound | undefined => {
    const id = group.projectId
    if (id === undefined) return undefined
    const bound = bind(鍵(group))
    return drop === undefined
      ? bound
      : drop.track.track(drop.key, bound, (to) => drop.onDrop(id, to))
  }
  return (
    <div data-testid="pjt-boxes" className={GRID}>
      {並び.map((group) => (
        <ProjectGroup
          // 鍵は（PC, パス）の組（設計§13）。パスだけだと別の PC の同名 PJT と衝突する
          key={鍵(group)}
          host={group.host}
          project={group.project}
          projectId={group.projectId}
          kind={kind}
          cards={group.cards}
          grab={grabOf(group)}
          scroller={scroller}
          rootRef={itemRef(鍵(group))}
          dragging={dragging === 鍵(group)}
          reordering={reordering}
        />
      ))}
    </div>
  )
}

interface SectionsProps {
  sections: Section<ProjectGrouping>[]
  /** 利用者のグループが1つでもある。無ければ「グループなし」の見出しを出さない */
  grouped: boolean
  /** 一覧を絞り込んでいる。空になった区切りは出さない */
  filtered: boolean
  scroller: Scroller
  onOrder: (key: string, next: readonly string[]) => Promise<string | null>
  onMove: (projectId: string, to: string) => void
  onGroupOrder: (next: readonly string[]) => Promise<string | null>
}

export function PjtSections({
  sections,
  grouped,
  filtered,
  scroller,
  onOrder,
  onMove,
  onGroupOrder,
}: SectionsProps) {
  const collapse = useSectionCollapse('home')
  const quiet = useSettingsStore((state) => state.settings.motion_quiet)
  const drop = useSectionDrop({
    accepts: (key) => grouped && key !== 'unregistered' && key !== 'harness',
    scroller,
  })

  const userIds = sections.flatMap((section) => (section.kind === 'user' ? [section.group.id] : []))
  const headings = useReorder({ ids: userIds, scroller, onCommit: onGroupOrder })
  // **グループを運ぶ間は、全部の区切りを見出しだけにする**
  const {
    folded,
    track: trackHeading,
    grab: grabHeading,
  } = useHeadingFold(headings.bind, scroller, userIds)

  // 見えない物を選んだままにすると、まとめて操作が道連れにする（畳んだ所へ運び込んだ物も）
  useEffect(() => {
    const hidden = sections
      .filter((section) => isClosed(section, grouped, collapse))
      .flatMap((section) => section.items)
    unselect('card', hidden.flatMap((item) => item.cards))
    unselect('project', hidden.flatMap((item) => item.projectId ?? []))
  }, [sections, grouped, collapse])

  const byId = new Map(
    sections.flatMap((section) => (section.kind === 'user' ? [[section.group.id, section] as const] : [])),
  )
  const ordered = [
    ...headings.order.flatMap((id) => byId.get(id) ?? []),
    ...sections.filter((section) => section.kind !== 'user'),
  ]

  return (
    <div data-testid="tile-grid" className="flex flex-col gap-4">
      {/* 空の要素が1つ増えると隙間も1つ増えるので、下の余白で打ち消す */}
      {folded !== null && folded > 0 && <div aria-hidden className="-mb-4" style={{ height: folded }} />}
      {ordered.map((section) => {
        const key = sectionKey(section)
        // 掴んでいる見出しは外さない（外れると離した合図が届かない）
        if (filtered && section.items.length === 0 && headings.dragging !== key) return null
        const titled = isTitled(section, grouped)
        const closed = isClosed(section, grouped, collapse)
        const user = section.kind === 'user'
        return (
          <div
            key={key}
            ref={(element) => {
              drop.sectionRef(key)(element)
              if (user) headings.itemRef(key)(element)
              trackHeading(key, element)
            }}
            data-testid="pjt-section"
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
            className="data-[drop=true]:bg-foreground/[0.07] flex flex-col gap-2 rounded-xl transition-[background-color,box-shadow] data-[drop=true]:shadow-[0_0_0_6px_color-mix(in_oklab,var(--foreground)_7%,transparent)]"
          >
            {titled && (
              <SectionHeading
                section={section}
                collapsed={closed || folded !== null}
                onToggle={() => setSectionCollapsed('home', key, !closed)}
                grab={user ? grabHeading(key) : undefined}
              />
            )}
            {!closed && (
              // 見出しを運ぶ間も外さない（外すと、箱の打ちかけや開き具合が消える）
              <div hidden={folded !== null}>
                {section.items.length === 0 ? (
                  <p data-testid="pjt-section-empty" className="text-muted-foreground/70 px-1 pb-3 text-xs">
                    ここへ PJT を運べます
                  </p>
                ) : (
                  <BoxGrid
                    items={section.items}
                    kind="project"
                    scroller={scroller}
                    onOrder={(next) => onOrder(key, next)}
                    drop={
                      grouped && section.kind !== 'unregistered'
                        ? { key, track: drop, onDrop: onMove }
                        : undefined
                    }
                  />
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function SectionHeading({
  section,
  collapsed,
  onToggle,
  grab,
}: {
  section: Section<ProjectGrouping>
  collapsed: boolean
  onToggle: () => void
  grab?: Bound
}) {
  // 絞り込みで箱に出ていないカードは数えない
  const state = useCardsState(collapsed ? section.items.flatMap((item) => item.cards) : null)
  const user = section.kind === 'user' ? section.group : null
  return (
    <GroupHeading
      name={sectionName(section)}
      count={section.items.length}
      collapsed={collapsed}
      onToggle={onToggle}
      state={state}
      grab={grab}
      onRename={user === null ? undefined : (name) => renamePjtGroup(user.id, name)}
      onRemove={user === null ? undefined : () => removePjtGroup(user.id)}
    />
  )
}
