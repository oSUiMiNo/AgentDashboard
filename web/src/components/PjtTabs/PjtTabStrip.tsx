/**
 * 画面の左端の PJT タブの列（`DESIGN.md` §63）。帯の下に置く。
 *
 * 広い窓では本文の左に並べ、狭い窓では帯のボタンで本文の上に被せる。
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'

import { GridGlyph } from '@/components/ui/glyphs'
import { projectDisplayName } from '@/lib/path'
import { composerBusyIn } from '@/lib/composerBusy'
import { isClosed, isTitled, sectionKey } from '@/lib/projectGroups'
import { moveItem } from '@/lib/reorder'
import { sameOrder, SentOrders } from '@/lib/sentOrders'
import { cardIdFromPath, HARNESS, HOME, projectPath } from '@/lib/routes'
import { usePjtMove } from '@/lib/usePjtMove'
import { useStableCallback } from '@/lib/useStableCallback'
import {
  keyOf,
  openPjtPage,
  parseTabKey,
  PJT_TABS_WIDTH,
  seenPaths,
  tabKey,
  usePjtTabs,
  type PjtTab,
} from '@/stores/pjtTabs'
import { pushReplyNotice } from '@/stores/appNotices'
import { orderPjtGroups, orderPjts, usePjtGroups } from '@/stores/projectGroups'
import { saveProjectOrder, useProjects, useProjectsSettled } from '@/stores/projects'
import { useSectionCollapse } from '@/stores/sectionCollapse'
import { getSessionCard, hasSessionSnapshotArrived, useLooseFolders } from '@/stores/sessions'
import { useSettingsStore } from '@/stores/settings'

import {
  columnItems,
  columnSections,
  headKey,
  neighborOf,
  shownRows,
  type ColumnItem,
} from './columnRows'
import { pcLabel } from './pcLabel'
import { PjtColumnSections } from './PjtColumnSections'
import { PjtTabFinder } from './PjtTabFinder'
import { useSidebarShown } from './sidebarShown'
import { useActivePjt } from './useActivePjt'
import { useDocked } from './useDocked'

export { PjtTabsToggle } from './PjtTabsToggle'

export function PjtTabStrip() {
  const hidden = usePjtTabs((state) => state.hidden)
  const drawer = usePjtTabs((state) => state.drawer)
  const docked = useDocked()
  const { pathname } = useLocation()

  // 行き先を選んだら、被さっている列は役目を終える
  useEffect(() => {
    usePjtTabs.getState().setDrawer(false)
  }, [pathname, docked])

  if (docked) return hidden ? null : <Column overlay={false} />
  return drawer ? <Drawer /> : null
}

function Drawer() {
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      // 開いている小さな面（＋の窓・確かめ）が先に受けた Esc は数えない
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      usePjtTabs.getState().setDrawer(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <>
      <div
        aria-hidden
        className="pjt-veil"
        data-testid="pjt-tabs-veil"
        onClick={() => usePjtTabs.getState().setDrawer(false)}
      />
      <Column overlay />
    </>
  )
}

/** そのタブを開き直す先。この画面で最後に居た場所。カードがもう無ければ、PJT の画面へ。 */
function pathOf(tab: PjtTab): string {
  const path = seenPaths.get(keyOf(tab)) ?? tab.path
  const card = cardIdFromPath(path)
  const gone = card !== undefined && hasSessionSnapshotArrived() && !getSessionCard(card)
  return gone ? projectPath(tab.host, tab.project) : path
}

const HOME_ROW = 'home'
/** `SentOrders` の控えの中で、グループの順を指す鍵（区切りの鍵とは重ならない） */
const GROUP_ORDER = 'groups'

function Column({ overlay }: { overlay: boolean }) {
  const tabs = usePjtTabs((state) => state.tabs)
  const width = usePjtTabs((state) => state.width)
  const projects = useProjects()
  const settled = useProjectsSettled()
  const groups = usePjtGroups()
  const loose = useLooseFolders()
  const collapse = useSectionCollapse('column')
  const agents = useSettingsStore((state) => state.settings.agents)
  const activeKey = useActivePjt()?.key ?? null
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const sidebar = useSidebarShown()
  const list = useRef<HTMLUListElement>(null)
  const [focused, setFocused] = useState<string | null>(null)
  const atHome = pathname === HOME || pathname === HARNESS

  // タブを行き来しても居場所が変わるだけ。開いている顔ぶれが同じなら、行は組み直さない
  const openKey = tabs.map(keyOf).join('\0')
  const opened = useMemo(() => new Set(openKey === '' ? [] : openKey.split('\0')), [openKey])
  const items = useMemo(
    () => columnItems(projects, loose, [...opened].map(parseTabKey)),
    [projects, loose, opened],
  )
  const { shown: placed, move } = usePjtMove(items, (reason) => {
    if (reason !== null) pushReplyNotice(reason)
  })
  const isOpen = (key: string) => opened.has(key)
  const sections = columnSections(placed, groups, settled, isOpen)
  const grouped = groups.length > 0
  const visible = sections.flatMap((section) =>
    shownRows(section, isClosed(section, grouped, collapse), activeKey).map((item) => item.key),
  )

  const scroller = useMemo(() => ({ axis: 'y' as const, get: () => list.current }), [])

  // Tab キーで入る行は1つ：焦点のある行、無ければ選んでいる行
  const heads = new Set(
    sections.flatMap((one) => (isTitled(one, grouped) ? [headKey(sectionKey(one))] : [])),
  )
  const has = (key: string | null) =>
    key !== null && (visible.includes(key) || heads.has(key) || key === HOME_ROW)
  const stop = [focused, activeKey, atHome ? HOME_ROW : null].find(has) ?? visible[0] ?? HOME_ROW

  // 選んでいる行が変わった時だけ見せる。閉じるたびに走らせると、送った位置が飛ぶ
  const revealed = useRef<string | null>(null)
  useLayoutEffect(() => {
    const row = list.current?.querySelector('[data-selected]')
    // 枠の記録が届くと区切りが組み直るので、届いた後にもう一度見せる
    const at = `${settled}\n${activeKey}`
    if (!row || revealed.current === at) return
    revealed.current = at
    row.scrollIntoView?.({ block: 'nearest' })
  }, [activeKey, tabs.length, settled])

  const tabOf = (key: string) => tabs.find((tab) => keyOf(tab) === key)
  const pathTo = (key: string) => {
    const tab = tabOf(key)
    if (tab !== undefined) return pathOf(tab)
    const { host, project } = parseTabKey(key)
    return projectPath(host, project)
  }

  /** 記録のある行だけ。区切りの中で動かせるのはこれだけ */
  const rowKeys = (section: (typeof sections)[number] | undefined) =>
    section?.items.flatMap((item) => (item.projectId === undefined ? [] : [item.key])) ?? []
  const groupIds = sections.flatMap((one) => (one.kind === 'user' ? [one.group.id] : []))

  // 送ったがまだ届いていない並び。区切りごとと、グループの順
  const sent = useRef(new Map<string, SentOrders>())
  const ordersOf = (of: string) => {
    const orders = sent.current.get(of) ?? new SentOrders()
    sent.current.set(of, orders)
    return orders
  }

  // キーで動かした行は、並びが変わって DOM が差し直されると焦点を失う。動いた後に戻す
  const moved = useRef<{ row: string; of: string } | null>(null)
  const orderKey = sections
    .flatMap((one) => [sectionKey(one), ...one.items.map((item) => item.key)])
    .join('\0')
  const arriving = JSON.stringify([
    [GROUP_ORDER, groupIds],
    ...sections.map((one) => [sectionKey(one), rowKeys(one)]),
  ])
  useLayoutEffect(() => {
    const held = moved.current
    const current = new Map(JSON.parse(arriving) as [string, string[]][])
    // 届いたその時に覚えから外す。次に押すまで待つと、ほかの道で元へ戻された並びを見落とす
    let waiting = false
    for (const [of, orders] of sent.current) {
      const now = current.get(of) ?? []
      const arrived = sameOrder(orders.from(now), now)
      if (of === held?.of) waiting = !arrived
    }
    if (held === null) return
    // 続けて押した分は1つずつ届き、そのたびに差し直されうる
    if (!waiting) moved.current = null
    const active = document.activeElement
    if (active === null || active === document.body || list.current?.closest('nav')?.contains(active)) {
      list.current?.querySelector<HTMLElement>(held.row)?.focus()
    }
  }, [orderKey, arriving])

  const send = (of: string, row: string, next: readonly string[], save: () => Promise<string | null>) => {
    const orders = ordersOf(of)
    orders.push(next)
    moved.current = { row, of }
    void save().then((reason) => {
      if (reason === null) return
      orders.forget()
      moved.current = null
    })
  }

  const select = useStableCallback((key: string) => {
    usePjtTabs.getState().setDrawer(false)
    if (key !== activeKey) openPjtPage(pathTo(key))
  })

  const pathFor = useStableCallback(pathTo)

  const close = useStableCallback((key: string) => {
    if (key === activeKey) {
      const neighbor = neighborOf(visible, key, isOpen)
      if (neighbor === undefined) navigate(HOME)
      else openPjtPage(pathTo(neighbor))
    }
    usePjtTabs.getState().close(key)
  })

  const focus = useStableCallback((key: string) => setFocused(key))

  const pick = (host: string, project: string) => {
    select(tabKey(host, project))
  }

  const textOf = (item: ColumnItem) => ({
    name: projectDisplayName(item.project, projects),
    pc: pcLabel(item.host, item.project, projects, agents),
  })

  const idOf = (key: string) => items.find((item) => item.key === key)?.projectId

  const order = useStableCallback(async (section: string, keys: readonly string[]) => {
    const ids = keys.flatMap((key) => idOf(key) ?? [])
    // ハーネスはグループの外なので、枠の順だけを送る（一覧のハーネスと同じ）
    const reason =
      section === 'harness'
        ? await saveProjectOrder(ids)
        : await orderPjts(section === 'ungrouped' ? null : section, ids)
    if (reason !== null) pushReplyNotice(reason)
    return reason
  })

  const moveTo = useStableCallback((key: string, to: string) => {
    const id = idOf(key)
    if (id !== undefined) move([id], to === 'ungrouped' ? null : to)
  })

  const groupOrder = useStableCallback(async (next: readonly string[]) => {
    const reason = await orderPjtGroups(next)
    if (reason !== null) pushReplyNotice(reason)
    return reason
  })

  const stepRow = (key: string, step: number) => {
    const section = sections.find((one) => one.items.some((item) => item.key === key))
    if (section === undefined || isClosed(section, grouped, collapse)) return
    const of = sectionKey(section)
    const keys = ordersOf(of).from(rowKeys(section))
    const at = keys.indexOf(key)
    const next = moveItem(keys, at, at + step)
    if (next === keys) return
    send(of, `[data-pjt-key="${CSS.escape(key)}"] [data-pjt-row]`, next, () => order(of, next))
  }

  const stepGroup = (id: string, step: number) => {
    const ids = ordersOf(GROUP_ORDER).from(groupIds)
    const at = ids.indexOf(id)
    const next = moveItem(ids, at, at + step)
    if (next === ids) return
    send(GROUP_ORDER, `[data-section="${CSS.escape(id)}"] .pjt-head [data-pjt-row]`, next, () => groupOrder(next))
  }

  const onKeys = (event: KeyboardEvent<HTMLElement>) => {
    const row = (event.target as Element).closest<HTMLElement>('[data-pjt-row]')
    if (row === null || event.altKey || event.metaKey) return
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-pjt-row]')]
    const at = rows.indexOf(row)
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    const key = row.closest<HTMLElement>('[data-pjt-key]')?.dataset.pjtKey
    if (event.ctrlKey && event.shiftKey) {
      if (step === 0) return
      const section = row.closest<HTMLElement>('[data-section]')?.dataset.section
      if (key !== undefined) stepRow(key, step)
      else if (section !== undefined) stepGroup(section, step)
      else return
      event.preventDefault()
      return
    }
    if (event.ctrlKey || event.shiftKey) return
    if ((event.key === 'Delete' || event.key === 'Backspace') && key !== undefined && row.matches(':focus-visible')) {
      event.preventDefault()
      // 登録した PJT の行は閉じても残るので、焦点もそのまま
      if (idOf(key) === undefined && composerBusyIn(key) === 0) rows[at + 1]?.focus()
      row.parentElement?.querySelector<HTMLElement>('[data-testid="pjt-tab-close"]')?.click()
      return
    }
    const to = step !== 0 ? rows[at + step] : event.key === 'Home' ? rows[0] : event.key === 'End' ? rows.at(-1) : undefined
    if (step === 0 && to === undefined) return
    event.preventDefault()
    to?.focus()
  }

  return (
    <nav
      aria-label="PJT タブ"
      data-testid="pjt-tabs"
      data-overlay={overlay || undefined}
      // 選んでいる1枚は、右隣の面の色へつながる
      data-next={sidebar ? 'raised' : undefined}
      className="pjt-col"
      style={{ '--pjt-col-w': `${width}px` } as CSSProperties}
      onKeyDown={onKeys}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(null)
      }}
    >
      <Link
        to={HOME}
        className="pjt-home"
        data-testid="pjt-tabs-home"
        data-pjt-row=""
        tabIndex={stop === HOME_ROW ? 0 : -1}
        aria-current={atHome ? 'page' : undefined}
        onFocus={() => setFocused(HOME_ROW)}
        onClick={() => usePjtTabs.getState().setDrawer(false)}
      >
        <GridGlyph className="size-3.5 shrink-0" />
        一覧
      </Link>
      <ul ref={list} data-edge-fade-y="" className="pjt-list">
        <PjtColumnSections
          sections={sections}
          grouped={grouped}
          collapse={collapse}
          scroller={scroller}
          onOrder={order}
          onMove={moveTo}
          onGroupOrder={groupOrder}
          activeKey={activeKey}
          stop={stop}
          opened={opened}
          textOf={textOf}
          path={pathFor}
          onSelect={select}
          onClose={close}
          onFocus={focus}
        />
      </ul>
      <PjtTabFinder onPick={pick} />
      {!overlay && <Resizer width={width} />}
    </nav>
  )
}

/** 列の右の縁。引っぱって幅を変える（矢印キーでも）。離した時点で覚える。 */
function Resizer({ width }: { width: number }) {
  const held = useRef<{ x: number; width: number } | null>(null)
  const [dragging, setDragging] = useState(false)

  const end = () => {
    if (held.current === null) return
    held.current = null
    setDragging(false)
  }

  // 引いている最中に列が消えると `pointerup` が来ないので、戻すのと覚えるのは後片付けで
  useEffect(() => {
    if (!dragging) return
    const 控え = document.body.style.userSelect
    document.body.style.userSelect = 'none'
    return () => {
      document.body.style.userSelect = 控え
      usePjtTabs.getState().setWidth(usePjtTabs.getState().width)
    }
  }, [dragging])

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="PJT タブの列の幅"
      aria-valuenow={width}
      aria-valuemin={PJT_TABS_WIDTH.min}
      aria-valuemax={PJT_TABS_WIDTH.max}
      tabIndex={0}
      data-testid="pjt-tabs-resizer"
      data-dragging={dragging || undefined}
      className="pjt-resizer"
      onPointerDown={(event: PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.currentTarget.setPointerCapture?.(event.pointerId)
        held.current = { x: event.clientX, width }
        setDragging(true)
      }}
      onPointerMove={(event) => {
        const start = held.current
        if (start !== null) {
          usePjtTabs.getState().previewWidth(start.width + event.clientX - start.x)
        }
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        const step = event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0
        if (step === 0) return
        event.preventDefault()
        usePjtTabs.getState().setWidth(width + step)
      }}
    />
  )
}
