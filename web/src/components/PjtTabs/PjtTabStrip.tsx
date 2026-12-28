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
import { moveItem } from '@/lib/reorder'
import { cardIdFromPath, HARNESS, HOME, projectPath } from '@/lib/routes'
import { useStableCallback } from '@/lib/useStableCallback'
import { useReorder } from '@/lib/useReorder'
import {
  keyOf,
  openPjtPage,
  PJT_TABS_WIDTH,
  seenPaths,
  tabKey,
  usePjtTabs,
  type PjtTab,
} from '@/stores/pjtTabs'
import { useProjects } from '@/stores/projects'
import { getSessionCard, hasSessionSnapshotArrived } from '@/stores/sessions'
import { useSettingsStore } from '@/stores/settings'

import { pcLabel } from './pcLabel'
import { PjtTabFinder } from './PjtTabFinder'
import { PjtTabRow } from './PjtTabRow'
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

function Column({ overlay }: { overlay: boolean }) {
  const tabs = usePjtTabs((state) => state.tabs)
  const width = usePjtTabs((state) => state.width)
  const projects = useProjects()
  const agents = useSettingsStore((state) => state.settings.agents)
  const activeKey = useActivePjt()?.key ?? null
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const sidebar = useSidebarShown()
  const list = useRef<HTMLUListElement>(null)
  const [focused, setFocused] = useState<string | null>(null)
  const atHome = pathname === HOME || pathname === HARNESS

  // **並びが同じ間は、同じ配列と同じ道具を渡す**（行の `memo` が効くように）
  const idsKey = tabs.map(keyOf).join('\0')
  const ids = useMemo(() => (idsKey === '' ? [] : idsKey.split('\0')), [idsKey])
  const scroller = useMemo(() => ({ axis: 'y' as const, get: () => list.current }), [])
  const reorder = useReorder<string>({
    ids,
    onCommit: useStableCallback((keys: readonly string[]) => usePjtTabs.getState().reorder(keys)),
    scroller,
  })
  const byKey = new Map(tabs.map((tab) => [keyOf(tab), tab]))

  // Tab キーで入る行は1つ：焦点のある行、無ければ選んでいる行
  const has = (key: string | null) => key !== null && (byKey.has(key) || key === HOME_ROW)
  const stop =
    [focused, activeKey, atHome ? HOME_ROW : null].find(has) ??
    (tabs.length > 0 ? keyOf(tabs[0]) : HOME_ROW)

  // 選んでいる行が変わった時だけ見せる。閉じるたびに走らせると、送った位置が飛ぶ
  const revealed = useRef<string | null>(null)
  useLayoutEffect(() => {
    const row = list.current?.querySelector('[data-selected]')
    if (!row || revealed.current === activeKey) return
    revealed.current = activeKey
    row.scrollIntoView?.({ block: 'nearest' })
  }, [activeKey, tabs.length])

  const moved = useRef<string | null>(null)
  useLayoutEffect(() => {
    const key = moved.current
    moved.current = null
    if (key !== null) list.current?.querySelector<HTMLElement>(`[data-pjt-key="${CSS.escape(key)}"] [data-pjt-row]`)?.focus()
  }, [tabs])

  const select = useStableCallback((key: string) => {
    const tab = byKey.get(key)
    usePjtTabs.getState().setDrawer(false)
    if (tab !== undefined && key !== activeKey) openPjtPage(pathOf(tab))
  })

  const pathFor = useStableCallback((key: string) => {
    const tab = byKey.get(key)
    return tab === undefined ? HOME : pathOf(tab)
  })

  const close = useStableCallback((key: string) => {
    if (key === activeKey) {
      const at = tabs.findIndex((tab) => keyOf(tab) === key)
      const neighbor = tabs[at + 1] ?? tabs[at - 1]
      if (neighbor === undefined) navigate(HOME)
      else openPjtPage(pathOf(neighbor))
    }
    usePjtTabs.getState().close(key)
  })

  const pick = (host: string, project: string) => {
    usePjtTabs.getState().setDrawer(false)
    const tab = byKey.get(tabKey(host, project))
    if (tab === undefined) openPjtPage(projectPath(host, project))
    else if (keyOf(tab) !== activeKey) openPjtPage(pathOf(tab))
  }

  const onKeys = (event: KeyboardEvent<HTMLElement>) => {
    const row = (event.target as Element).closest<HTMLElement>('[data-pjt-row]')
    if (row === null || event.altKey || event.metaKey) return
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-pjt-row]')]
    const at = rows.indexOf(row)
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    const key = row.closest<HTMLElement>('[data-pjt-key]')?.dataset.pjtKey
    if (event.ctrlKey && event.shiftKey) {
      const from = key === undefined ? -1 : reorder.order.indexOf(key)
      if (step === 0 || from < 0) return
      event.preventDefault()
      usePjtTabs.getState().reorder(moveItem(reorder.order, from, from + step))
      moved.current = key ?? null
      return
    }
    if (event.ctrlKey || event.shiftKey) return
    if ((event.key === 'Delete' || event.key === 'Backspace') && key !== undefined && row.matches(':focus-visible')) {
      event.preventDefault()
      if (composerBusyIn(key) === 0) rows[at + 1]?.focus()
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
        {reorder.order.map((key) => {
          const tab = byKey.get(key)
          if (tab === undefined) return null
          return (
            <PjtTabRow
              key={key}
              tabKey={key}
              host={tab.host}
              project={tab.project}
              name={projectDisplayName(tab.project, projects)}
              pc={pcLabel(tab.host, tab.project, projects, agents)}
              selected={key === activeKey}
              tabStop={key === stop}
              reordering={reorder.reordering}
              dragging={reorder.dragging === key}
              itemRef={reorder.itemRef}
              bind={reorder.bind}
              path={pathFor}
              onSelect={select}
              onClose={close}
              onFocus={setFocused}
            />
          )
        })}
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
