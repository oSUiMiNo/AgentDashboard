/**
 * 区切り（グループの見出し）の畳み・開き。画面ごと（一覧と左の列）・ブラウザごとに覚える。
 */

import { useSyncExternalStore } from 'react'

import { accountKey, onAccountKnown } from '@/stores/browserAccount'

export const SECTION_COLLAPSE_KEY = 'agentdashboard.pjt-sections'

export type SectionScreen = 'home' | 'column'

type Saved = Record<SectionScreen, Record<string, boolean>>

const listeners = new Set<() => void>()
let cache: Saved | null = null

function screenOf(raw: unknown): Record<string, boolean> {
  if (typeof raw !== 'object' || raw === null) return {}
  return Object.fromEntries(
    Object.entries(raw).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'),
  )
}

function read(): Saved {
  if (cache !== null) return cache
  let raw: unknown = null
  try {
    raw = JSON.parse(localStorage.getItem(accountKey(SECTION_COLLAPSE_KEY)) ?? 'null')
  } catch {
    // 壊れた控えは捨てる
  }
  const saved = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<Saved>
  cache = { home: screenOf(saved.home), column: screenOf(saved.column) }
  return cache
}

function notify(): void {
  for (const listener of listeners) listener()
}

export function setSectionCollapsed(screen: SectionScreen, key: string, collapsed: boolean): void {
  cache = null
  const now = read()
  cache = { ...now, [screen]: { ...now[screen], [key]: collapsed } }
  try {
    localStorage.setItem(accountKey(SECTION_COLLAPSE_KEY), JSON.stringify(cache))
  } catch {
    // 覚えられなくても、この画面では畳める
  }
  notify()
}

/** 控えを読み直す。 */
export function forgetSectionCollapse(): void {
  cache = null
  notify()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

onAccountKnown(forgetSectionCollapse)
globalThis.addEventListener?.('storage', (event: StorageEvent) => {
  if (event.key === accountKey(SECTION_COLLAPSE_KEY)) forgetSectionCollapse()
})

/** 画面ぶんの覚え。一度も押していない区切りは入っていない（既定は呼ぶ側が決める）。 */
export function useSectionCollapse(screen: SectionScreen): Record<string, boolean> {
  const snapshot = () => read()[screen]
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}
