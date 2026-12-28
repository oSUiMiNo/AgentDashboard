/**
 * 一覧の箱の並び。グループの区切り（見出し＋箱）と、区切りをまたぐ掴み。
 *
 * 区切りの中の並べ替えは区切りごとの `useReorder`、区切りをまたぐ判定は `useSectionDrop`、
 * グループの順は見出しだけの `useReorder` が持つ。
 */

import { useRef, useState } from 'react'
import { flushSync } from 'react-dom'

import { GroupHeading } from '@/components/PjtGroups/GroupHeading'
import { useSectionState } from '@/components/PjtGroups/usePjtStates'
import { ProjectGroup } from '@/components/ProjectGroup/ProjectGroup'
import { boxKey as 鍵, sectionKey, type Section } from '@/lib/projectGroups'
import type { ProjectKind } from '@/lib/protocol'
import {
  REORDER_SETTLE_MS,
  useReorder,
  type Bound,
  type Scroller,
} from '@/lib/useReorder'
import { useSectionDrop, type SectionDrop } from '@/lib/useSectionDrop'
import { tabKey } from '@/stores/pjtTabs'
import { removePjtGroup, renamePjtGroup } from '@/stores/projectGroups'
import { setSectionCollapsed, useSectionCollapse } from '@/stores/sectionCollapse'
import type { ProjectGrouping } from '@/stores/sessions'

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
  const drop = useSectionDrop({
    accepts: (key) => grouped && key !== 'unregistered' && key !== 'harness',
    scroller,
  })

  const userIds = sections.flatMap((section) => (section.kind === 'user' ? [section.group.id] : []))
  const headings = useReorder({ ids: userIds, scroller, onCommit: onGroupOrder })
  /*
    **グループを運ぶ間は、全部の区切りを見出しだけにする。** 値は、掴んだ見出しが指の下から
    動かないように上へ足す余白
  */
  const [folded, setFolded] = useState<number | null>(null)
  const elements = useRef(new Map<string, HTMLElement>())
  const scroll = useRef(0)
  const unfold = useRef<ReturnType<typeof setTimeout> | null>(null)

  const grabHeading = (id: string): Bound => {
    const bound = headings.bind(id)
    return {
      onGrab: (origin) => {
        if (unfold.current !== null) clearTimeout(unfold.current)
        const element = elements.current.get(id)
        const box = scroller.get()
        const before = element?.getBoundingClientRect().top ?? 0
        scroll.current = box?.scrollTop ?? 0
        flushSync(() => setFolded(0))
        const moved = before - (element?.getBoundingClientRect().top ?? 0)
        if (moved > 0) flushSync(() => setFolded(moved))
        else if (box !== null) box.scrollTop -= moved
        bound.onGrab(origin)
      },
      onMove: bound.onMove,
      onDrop: () => {
        bound.onDrop()
        // 見出しが収まってから開き直す
        unfold.current = setTimeout(() => {
          unfold.current = null
          flushSync(() => setFolded(null))
          const box = scroller.get()
          if (box !== null) box.scrollTop = scroll.current
        }, REORDER_SETTLE_MS)
      },
    }
  }

  const byId = new Map(
    sections.flatMap((section) => (section.kind === 'user' ? [[section.group.id, section] as const] : [])),
  )
  const ordered = [
    ...headings.order.flatMap((id) => byId.get(id) ?? []),
    ...sections.filter((section) => section.kind !== 'user'),
  ]

  return (
    <div data-testid="tile-grid" className="flex flex-col gap-4">
      {folded !== null && folded > 0 && <div aria-hidden style={{ height: folded }} />}
      {ordered.map((section) => {
        const key = sectionKey(section)
        if (filtered && section.items.length === 0) return null
        const titled = section.kind !== 'ungrouped' || grouped
        const closed = titled && (collapse[key] ?? section.kind === 'unregistered')
        const body = !closed && folded === null
        const user = section.kind === 'user'
        return (
          <div
            key={key}
            ref={(element) => {
              drop.sectionRef(key)(element)
              if (user) headings.itemRef(key)(element)
              if (element === null) elements.current.delete(key)
              else elements.current.set(key, element)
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
                }
              : {})}
            className="data-[drop=true]:bg-foreground/[0.07] -mx-2 flex flex-col gap-2 rounded-xl px-2 transition-[background-color]"
          >
            {titled && (
              <SectionHeading
                section={section}
                collapsed={closed || folded !== null}
                onToggle={() => setSectionCollapsed('home', key, !closed)}
                grab={user ? grabHeading(key) : undefined}
              />
            )}
            {body &&
              (section.items.length === 0 ? (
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
              ))}
          </div>
        )
      })}
    </div>
  )
}

const HEADING_NAME = {
  ungrouped: 'グループなし',
  unregistered: '登録していないフォルダ',
  harness: 'ハーネス',
} as const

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
  const state = useSectionState(
    collapsed ? section.items.map((item) => tabKey(item.host, item.project)) : null,
  )
  const user = section.kind === 'user' ? section.group : null
  return (
    <GroupHeading
      name={user !== null ? user.name : HEADING_NAME[section.kind as keyof typeof HEADING_NAME]}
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
