/**
 * PJT タブごとの画面（`DESIGN.md` §63）。開いたタブの中身は `<Activity>` で残し、
 * 見えているタブにだけ本物の URL を渡す。一覧・設定などはタブにせず、そのまま描く。
 * 同じタブの中で別のパスへ移ると、前の画面は添付を抱えている間だけ裏に残る。
 */

import { Activity, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Routes, useLocation, useNavigate, type Location } from 'react-router'

import { composerBusyOn } from '@/lib/composerBusy'
import { PjtTabScopeProvider, type PjtTabScope } from '@/lib/pjtTabScope'
import { projectPath } from '@/lib/routes'
import {
  keyOf,
  registerPjtNavigator,
  setShownPjtTab,
  usePjtTabs,
  type PjtTab,
} from '@/stores/pjtTabs'
import { useProjectsSettled } from '@/stores/projects'
import { showPjtTab } from '@/stores/seenSessions'
import {
  getHarnessGroups,
  getProjectGroups,
  getSessionCard,
  useSessionSnapshotArrived,
} from '@/stores/sessions'

import { nextMounted, NOTHING_MOUNTED } from './mountedTabs'
import { useActivePjt } from './useActivePjt'

export function PjtPages({ children }: { children: ReactNode }) {
  const location = useLocation()
  const active = useActivePjt()
  const tabs = usePjtTabs((state) => state.tabs)
  const [mounted, setMounted] = useState(NOTHING_MOUNTED)
  const next = nextMounted(
    mounted,
    active?.key ?? null,
    location,
    tabs.map(keyOf),
    (id) => composerBusyOn(id) > 0,
  )
  if (next !== mounted) {
    setMounted(next)
  }

  const shown = active?.key ?? null
  useLayoutEffect(() => {
    setShownPjtTab(shown)
    return () => setShownPjtTab(null)
  }, [shown])

  const path = location.pathname + location.search
  useEffect(() => {
    if (active !== null) {
      usePjtTabs.getState().visit({ host: active.host, project: active.project, path })
    }
    // **居場所が変わったときだけ。** 列の控えの変化で走ると、閉じたタブを足し直す
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.key, path])

  const navigate = useNavigate()
  useEffect(() => registerPjtNavigator((to) => void navigate(to)), [navigate])
  useFirstTabs()

  return (
    <>
      {next.entries.map((entry) => (
        <TabPage
          key={entry.id}
          id={entry.id}
          tabKey={entry.tab}
          visible={entry.front && entry.tab === active?.key}
          location={entry.location}
        >
          {children}
        </TabPage>
      ))}
      {active === null && <Routes>{children}</Routes>}
    </>
  )
}

/** 生きたセッションがある PJT を、一覧の画面と同じ並びで。 */
function liveTabs(): PjtTab[] {
  return [...getProjectGroups(), ...getHarnessGroups()]
    .filter((group) =>
      group.cards.some((cardId) => {
        const meta = getSessionCard(cardId)
        if (!meta?.agent_connected) return false
        return meta.status.kind !== 'ended' && meta.status.kind !== 'unknown'
      }),
    )
    .map(({ host, project }) => ({ host, project, path: projectPath(host, project) }))
}

/** このブラウザで初めて使う時の並び。枠の一覧まで届いてから（並びは枠が決める） */
function useFirstTabs() {
  const arrived = useSessionSnapshotArrived()
  const settled = useProjectsSettled()
  useEffect(() => {
    if (arrived && settled) {
      usePjtTabs.getState().seed(liveTabs())
    }
  }, [arrived, settled])
}

interface Offset {
  top: number
  left: number
}

function TabPage({
  id,
  tabKey,
  visible,
  location,
  children,
}: {
  id: string
  tabKey: string
  visible: boolean
  location: Location
  children: ReactNode
}) {
  const [scope] = useState<PjtTabScope & { portal: HTMLDivElement }>(() => {
    const portal = document.createElement('div')
    portal.dataset.pjtTab = tabKey
    portal.style.display = 'contents'
    return { hidden: false, portal, screenKey: id }
  })
  scope.hidden = !visible

  useEffect(() => (visible ? showPjtTab(tabKey) : undefined), [visible, tabKey])

  useLayoutEffect(() => {
    document.body.append(scope.portal)
    return () => scope.portal.remove()
  }, [scope])

  // ブラウザによっては、隠すと送った位置が先頭へ戻る。戻っていたら入れ直す。
  // 要素は弱く持つ。画面の外の区画は中身を外すので、強く持つと外した履歴が丸ごと残る
  const [offsets] = useState(() => ({ at: new WeakMap<Element, Offset>(), seen: new Set<WeakRef<Element>>() }))
  useLayoutEffect(() => {
    scope.portal.style.display = visible ? 'contents' : 'none'
    if (!visible) return
    for (const ref of offsets.seen) {
      const element = ref.deref()
      const at = element?.isConnected ? offsets.at.get(element) : undefined
      if (!element || !at) {
        offsets.seen.delete(ref)
        if (element) offsets.at.delete(element)
      } else if (element.scrollTop === 0 && element.scrollLeft === 0) {
        element.scrollTop = at.top
        element.scrollLeft = at.left
      }
    }
  }, [scope, visible, offsets])

  // ブラウザのタブと同じく、戻ったらすぐ続きを打てる。指の画面ではキーボードが出るのでしない
  const focused = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (!visible || globalThis.matchMedia?.('(pointer: coarse)').matches) return
    const now = document.activeElement
    const free = now === null || now === document.body || now.closest('[data-testid="pjt-tabs"]')
    if (free && focused.current?.isConnected) {
      focused.current.focus({ preventScroll: true })
    }
  }, [visible])

  return (
    <PjtTabScopeProvider value={scope}>
      <Activity mode={visible ? 'visible' : 'hidden'}>
        <div
          className="contents"
          data-pjt-tab={tabKey}
          onFocusCapture={(event) => {
            focused.current = event.target as HTMLElement
          }}
          onScrollCapture={(event) => {
            const element = event.target as Element
            if (!offsets.at.has(element)) offsets.seen.add(new WeakRef(element))
            offsets.at.set(element, { top: element.scrollTop, left: element.scrollLeft })
          }}
        >
          <Routes location={location}>{children}</Routes>
        </div>
      </Activity>
    </PjtTabScopeProvider>
  )
}
