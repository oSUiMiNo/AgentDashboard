/**
 * PJT タブの列が覚えるもの（`DESIGN.md` §63）——並び・各タブの今いる場所・列の幅と出し入れ。
 *
 * 置き場所は `localStorage`。**書く前に読み直す**——ブラウザのタブを複数開いていると、
 * 手元の控えのまま丸ごと書けば、他の画面が足したタブを消す。
 */

import { create } from 'zustand'

import { composerBusyIn } from '@/lib/composerBusy'
import { accountKey, onAccountKnown } from '@/stores/browserAccount'

export interface PjtTab {
  host: string
  project: string
  /** そのタブが今いる場所（`/p/…` か `/s/…`） */
  path: string
}

export const PJT_TABS_KEY = 'agentdashboard.pjt-tabs'

export const PJT_TABS_WIDTH = { default: 200, min: 144, max: 320 }

/** 列を並べて置ける窓の幅。これより狭いと被さる形 */
export const PJT_TABS_DOCK_QUERY = '(min-width: 1100px)'
const DOCK_MIN_WIDTH = 1100

interface Saved {
  tabs: PjtTab[]
  width: number
  /** 利用者が隠した */
  hidden: boolean
  /** 最初の並びを作り終えた */
  seeded: boolean
}

export function tabKey(host: string, project: string): string {
  return `${host}\n${project}`
}

export function keyOf(tab: PjtTab): string {
  return tabKey(tab.host, tab.project)
}

/** 列が画面の左端で占めている幅。窓の幅から引いて使う */
export function pjtTabsInset(
  saved: Pick<Saved, 'width' | 'hidden'>,
  viewportWidth: number,
): number {
  return viewportWidth < DOCK_MIN_WIDTH || saved.hidden ? 0 : saved.width
}

export function clampTabsWidth(width: number): number {
  return Math.min(PJT_TABS_WIDTH.max, Math.max(PJT_TABS_WIDTH.min, Math.round(width)))
}

function isTab(value: unknown): value is PjtTab {
  if (typeof value !== 'object' || value === null) return false
  const { host, project, path } = value as Record<string, unknown>
  return (
    typeof host === 'string' &&
    host !== '' &&
    typeof project === 'string' &&
    project !== '' &&
    typeof path === 'string' &&
    (path.startsWith('/p/') || path.startsWith('/s/'))
  )
}

export function readPjtTabs(): Saved {
  const empty: Saved = {
    tabs: [],
    width: PJT_TABS_WIDTH.default,
    hidden: false,
    seeded: false,
  }
  let raw: unknown
  try {
    raw = JSON.parse(localStorage.getItem(accountKey(PJT_TABS_KEY)) ?? 'null')
  } catch {
    return empty
  }
  if (typeof raw !== 'object' || raw === null) return empty
  const { tabs, width, hidden, seeded } = raw as Record<string, unknown>
  const seen = new Set<string>()
  return {
    tabs: (Array.isArray(tabs) ? tabs : []).filter(isTab).filter((tab) => {
      if (seen.has(keyOf(tab))) return false
      seen.add(keyOf(tab))
      return true
    }),
    width: typeof width === 'number' && Number.isFinite(width) ? clampTabsWidth(width) : empty.width,
    hidden: hidden === true,
    seeded: seeded === true,
  }
}

/** **この画面**で各タブが最後に居た場所。覚えている値は他の画面の場所で上書きされうる */
export const seenPaths = new Map<string, string>()

let routerGo: ((path: string) => void) | null = null

/** ルーターの移動を預かる（`PjtPages`）。返るのは取り下げ */
export function registerPjtNavigator(go: (path: string) => void): () => void {
  routerGo = go
  return () => {
    if (routerGo === go) routerGo = null
  }
}

/** 一覧のカードと PJT の枠を、素の押し方で開く。**アプリの中のタブで開く** */
export function openPjtPage(path: string): void {
  if (routerGo === null) {
    location.assign(path)
  } else {
    routerGo(path)
  }
}

interface PjtTabsState extends Saved {
  /** 狭い窓で、列を被せて出しているか。覚えない */
  drawer: boolean
  setDrawer: (drawer: boolean) => void
  setHidden: (hidden: boolean) => void
  /** 幅を引っぱっている間の見た目だけを変える（離したら `setWidth`） */
  previewWidth: (width: number) => void
  setWidth: (width: number) => void
  /** その PJT のタブを今の場所にする。無ければ末尾に足す */
  visit: (tab: PjtTab) => void
  close: (key: string) => void
  reorder: (keys: readonly string[]) => void
  /** このブラウザで初めて使う時の並び。2回目からは何もしない */
  seed: (tabs: readonly PjtTab[]) => void
}

/** 幅を引いている間は、他の画面の幅で上書きしない */
let previewing = false

/** 最後の保存に失敗した。覚えのほうが古いので、手元を正とする */
let unsaved = false

/** 今この画面に出ているタブ */
let shown: string | null = null

export function setShownPjtTab(key: string | null): void {
  shown = key
}

/**
 * 覚えを読み直した、いまの並び。**他の画面が閉じたタブでも、ここで見ている物と、
 * 送っていない添付を抱えた物は残す**——閉じる前の確かめは、押した画面の添付しか数えない。
 */
function latest(mine: Saved): Saved {
  const { tabs, width, hidden, seeded } = mine
  if (unsaved) return { tabs, width, hidden, seeded }
  const saved = readPjtTabs()
  const have = new Set(saved.tabs.map(keyOf))
  const kept = [...saved.tabs]
  tabs.forEach((tab, at) => {
    const key = keyOf(tab)
    if (!have.has(key) && (key === shown || composerBusyIn(key) > 0)) {
      kept.splice(at, 0, tab)
    }
  })
  return { ...saved, tabs: kept }
}

/** 覚えにも手元にも、もう同じ中身がある */
function sameAsKept(next: Saved, { tabs, width, hidden, seeded }: Saved): boolean {
  const text = JSON.stringify(next)
  if (text !== JSON.stringify({ tabs, width, hidden, seeded })) return false
  try {
    return localStorage.getItem(accountKey(PJT_TABS_KEY)) === text
  } catch {
    return false
  }
}

export const usePjtTabs = create<PjtTabsState>()((set, get) => {
  const update = (change: (saved: Saved) => Partial<Saved>) => {
    const saved = latest(get())
    const next = { ...saved, ...change(saved) }
    // 中身が同じなら、書かないし描き直させない（タブを行き来するたびに通る）
    if (!unsaved && sameAsKept(next, get())) return
    try {
      localStorage.setItem(accountKey(PJT_TABS_KEY), JSON.stringify(next))
      unsaved = false
    } catch {
      // 覚えられなくても、この画面の列は動かす
      unsaved = true
    }
    set(previewing ? { ...next, width: get().width } : next)
  }
  return {
    ...readPjtTabs(),
    drawer: false,
    setDrawer: (drawer) => set({ drawer }),
    setHidden: (hidden) => update(() => ({ hidden })),
    previewWidth: (width) => {
      previewing = true
      set({ width: clampTabsWidth(width) })
    },
    setWidth: (width) => {
      previewing = false
      update(() => ({ width: clampTabsWidth(width) }))
    },
    visit: (tab) => {
      seenPaths.set(keyOf(tab), tab.path)
      update(({ tabs }) => ({
        tabs: tabs.some((one) => keyOf(one) === keyOf(tab))
          ? tabs.map((one) => (keyOf(one) === keyOf(tab) ? tab : one))
          : [...tabs, tab],
      }))
    },
    close: (key) => {
      seenPaths.delete(key)
      update(({ tabs }) => ({ tabs: tabs.filter((one) => keyOf(one) !== key) }))
    },
    reorder: (keys) =>
      update(({ tabs }) => {
        const rank = (tab: PjtTab) => {
          const at = keys.indexOf(keyOf(tab))
          return at === -1 ? keys.length : at
        }
        return { tabs: [...tabs].sort((a, b) => rank(a) - rank(b)) }
      }),
    seed: (found) => {
      if (latest(get()).seeded) return
      update(({ tabs }) => {
        // 先に URL で開いた PJT は消さない
        const have = new Map(tabs.map((tab) => [keyOf(tab), tab]))
        const keys = new Set(found.map(keyOf))
        return {
          seeded: true,
          tabs: [
            ...found.map((tab) => have.get(keyOf(tab)) ?? tab),
            ...tabs.filter((tab) => !keys.has(keyOf(tab))),
          ],
        }
      })
    },
  }
})

onAccountKnown(() => {
  seenPaths.clear()
  unsaved = false
  usePjtTabs.setState(readPjtTabs())
})

globalThis.addEventListener?.('storage', (event: StorageEvent) => {
  if (event.key !== null && event.key !== accountKey(PJT_TABS_KEY)) return
  const { width, ...saved } = latest(usePjtTabs.getState())
  usePjtTabs.setState(previewing ? saved : { ...saved, width })
})
