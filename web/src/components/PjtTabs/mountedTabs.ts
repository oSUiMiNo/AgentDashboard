import type { Location } from 'react-router'

/** 中身を残しておくタブの数。超えた分は、直近に見ていない順に畳む（押せば作り直す） */
export const MOUNTED_MAX = 8

/** 残している画面1つ。**単位は「PJT のタブ＋パス」** */
export interface Screen {
  /** `screenKey` */
  id: string
  tab: string
  location: Location
  /** そのタブで最後に出した画面か */
  front: boolean
}

export interface Mounted {
  /** 描く順。**並べ替えない**——DOM を動かすと、残しているスクロール位置が飛ぶ */
  entries: readonly Screen[]
  /** 残しているタブの、見た順（新しいものが先頭） */
  recent: readonly string[]
}

export const NOTHING_MOUNTED: Mounted = { entries: [], recent: [] }

export function screenKey(tab: string, pathname: string): string {
  return `${tab}\n${pathname}`
}

/** 次に残しておく画面。変わらなければ同じものを返す。 */
export function nextMounted(
  now: Mounted,
  active: string | null,
  location: Location,
  open: readonly string[],
  /** その画面に、畳むと失う物（添付）があるか */
  holds: (id: string) => boolean = () => false,
): Mounted {
  const keep = (tab: string) => tab === active || open.includes(tab)
  let entries = now.entries.filter((entry) => keep(entry.tab))
  let recent = now.recent.filter(keep)
  if (active !== null) {
    const id = screenKey(active, location.pathname)
    const shown: Screen = { id, tab: active, location, front: true }
    if (!entries.some((entry) => entry.id === id)) {
      entries = [...entries, shown]
    }
    entries = entries.map((entry) => {
      if (entry.id === id) {
        return entry.front && entry.location === location ? entry : shown
      }
      return entry.tab === active && entry.front ? { ...entry, front: false } : entry
    })
    // 同じタブの前の画面は、添付を抱えている間だけ残す
    entries = entries.filter((entry) => entry.front || holds(entry.id))
    recent = [active, ...recent.filter((tab) => tab !== active)].filter(
      (tab, at) => at < MOUNTED_MAX || entries.some((entry) => entry.tab === tab && holds(entry.id)),
    )
    entries = entries.filter((entry) => recent.includes(entry.tab))
  }
  const same =
    entries.length === now.entries.length &&
    entries.every((entry, at) => entry === now.entries[at]) &&
    recent.length === now.recent.length &&
    recent.every((tab, at) => tab === now.recent[at])
  return same ? now : { entries, recent }
}
