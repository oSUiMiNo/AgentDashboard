import { useState } from 'react'
import { HostFsError, readBlob } from '@/lib/hostfs'
import { useKeptEffect } from '@/lib/pjtTabScope'

export interface SharedBlob {
  url: string | null
  error: string | null
}

interface Entry {
  found: SharedBlob
  users: Set<(found: SharedBlob) => void>
  /** 手元の写しを先に置いた絵。行が入れ替わる隙に手放さない */
  placed: Blob | null
  pins: number
}

const PLACED_GRACE_MS = 200

const EMPTY: SharedBlob = { url: null, error: null }
const entries = new Map<string, Entry>()

function reasonOf(err: unknown): string {
  if (err instanceof HostFsError && err.status === 404) {
    return 'この画像は保管期間を過ぎました'
  }
  return err instanceof Error ? err.message : '画像を読めませんでした'
}

function load(key: string, host: string, path: string): Entry {
  const entry: Entry = { found: EMPTY, users: new Set(), placed: null, pins: 0 }
  entries.set(key, entry)
  const tell = (found: SharedBlob) => {
    entry.found = found
    for (const user of entry.users) {
      user(found)
    }
  }
  void (async () => {
    try {
      const { url } = await readBlob(host, path)
      if (entries.get(key) === entry) {
        tell({ url, error: null })
      } else {
        URL.revokeObjectURL(url)
      }
    } catch (err) {
      tell({ url: null, error: reasonOf(err) })
    }
  })()
  return entry
}

/** 置いた写しの URL は、初めて使う行が現れた時に作る */
function shown(entry: Entry): Entry {
  if (entry.placed !== null && entry.found.url === null) {
    entry.found = { url: URL.createObjectURL(entry.placed), error: null }
  }
  return entry
}

function discard(key: string, entry: Entry) {
  if (entry.users.size > 0 || entry.pins > 0 || entries.get(key) !== entry) {
    return
  }
  entries.delete(key)
  if (entry.found.url !== null) {
    URL.revokeObjectURL(entry.found.url)
  }
}

/**
 * 運ぶ前（運んだ直後）の手元の写しを、置き場所の名で先に置く。読みに行かずに出せる。
 * 返す手を呼ぶまで持ち続け、その後は使う行が無くなった時に手放す。
 */
export function preplaceBlob(host: string, path: string, bytes: Blob): () => void {
  const key = JSON.stringify([host, path])
  let entry = entries.get(key)
  if (!entry) {
    entry = { found: EMPTY, users: new Set(), placed: bytes, pins: 0 }
    entries.set(key, entry)
  }
  const held = entry
  held.pins += 1
  let released = false
  return () => {
    if (released) return
    released = true
    held.pins -= 1
    setTimeout(() => discard(key, held), PLACED_GRACE_MS)
  }
}

function join(host: string, path: string, user: (found: SharedBlob) => void): () => void {
  const key = JSON.stringify([host, path])
  const entry = shown(entries.get(key) ?? load(key, host, path))
  entry.users.add(user)
  user(entry.found)
  return () => {
    entry.users.delete(user)
    if (entry.placed !== null) {
      setTimeout(() => discard(key, entry), PLACED_GRACE_MS)
    } else {
      discard(key, entry)
    }
  }
}

export function useSharedBlob(host: string, path: string | null): SharedBlob {
  const [found, setFound] = useState<SharedBlob>(EMPTY)

  // 裏の PJT タブから戻るたびに読み直すと、絵が一度消えて読んでいた位置がずれる
  useKeptEffect(() => {
    // 前の置き場所の失敗や、捨てた blob: を残さない
    setFound(EMPTY)
    if (path === null) {
      return
    }
    return join(host, path, setFound)
  }, [host, path])

  // 手元に置いてある絵は、最初の描画から出す（「読み込み中…」を挟まない）
  const ready = path === null ? undefined : entries.get(JSON.stringify([host, path]))
  return ready?.placed ? shown(ready).found : found
}
