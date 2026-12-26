/**
 * このブラウザの覚え（PJT タブの並び・見た印）を分ける相手のアカウント。
 *
 * アカウントの無い構成では常に `null` で、覚えの鍵は変わらない。
 */

import { useAuthStore, type AuthView } from '@/stores/auth'

let account: string | null = null
const listeners = new Set<() => void>()

function follow(auth: AuthView): void {
  // ログアウト中は前の人のまま持つ。同じ人が入り直すことがある
  if (auth.mode === 'account' && auth.account === null) return
  if (auth.account === account) return
  const before = account
  account = auth.account
  for (const listener of listeners) listener()
  // 別の人に替わった。WebSocket の線も一覧も前の人の物なので、画面ごと作り直す
  if (before !== null) location.reload()
}

useAuthStore.subscribe((state) => follow(state.auth))
follow(useAuthStore.getState().auth)

export function accountKey(base: string): string {
  return account === null ? base : `${base}.${account}`
}

/** アカウントが分かった・替わった時に呼ばれる。 */
export function onAccountKnown(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
