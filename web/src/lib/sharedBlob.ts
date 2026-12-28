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
}

const EMPTY: SharedBlob = { url: null, error: null }
const entries = new Map<string, Entry>()

function reasonOf(err: unknown): string {
  if (err instanceof HostFsError && err.status === 404) {
    return 'この画像は保管期間を過ぎました'
  }
  return err instanceof Error ? err.message : '画像を読めませんでした'
}

function load(key: string, host: string, path: string): Entry {
  const entry: Entry = { found: EMPTY, users: new Set() }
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

function join(host: string, path: string, user: (found: SharedBlob) => void): () => void {
  const key = JSON.stringify([host, path])
  const entry = entries.get(key) ?? load(key, host, path)
  entry.users.add(user)
  user(entry.found)
  return () => {
    entry.users.delete(user)
    if (entry.users.size > 0) {
      return
    }
    entries.delete(key)
    if (entry.found.url !== null) {
      URL.revokeObjectURL(entry.found.url)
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

  return found
}
