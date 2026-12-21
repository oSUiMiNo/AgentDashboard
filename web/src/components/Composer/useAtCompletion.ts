import { useEffect, useMemo, useState } from 'react'
import { atQueryAt, resolveHostDir, splitAtQuery, type AtQuery } from '@/lib/atMention'
import {
  EMPTY_INDEX,
  candidatesFor,
  ensureProjectIndex,
  type AtCandidate,
  type IndexFs,
  type ProjectIndex,
} from '@/lib/atCandidates'
import { listDir, readWholeFile, type DirEntry } from '@/lib/hostfs'

export const AT_LISTING_DEBOUNCE_MS = 40
export const AT_LISTING_CACHE_MS = 10_000

interface CachedListing {
  at: number
  entries: DirEntry[]
}

const listingCache = new Map<string, CachedListing>()

export function resetAtListingCacheForTests(): void {
  listingCache.clear()
}

interface Loaded {
  key: string
  entries: DirEntry[]
}

interface Args {
  text: string
  caret: number
  host: string
  cwd: string | undefined
  disabled: boolean
}

export interface AtCompletion {
  open: boolean
  query: AtQuery | null
  candidates: readonly AtCandidate[]
  selected: number | null
  partial: boolean
  select: (index: number | null) => void
  dismiss: (forText?: string) => void
}

export function useAtCompletion({ text, caret, host, cwd, disabled }: Args): AtCompletion {
  const query = useMemo(() => (disabled ? null : atQueryAt(text, caret)), [disabled, text, caret])
  const split = useMemo(() => (query === null ? null : splitAtQuery(query.query)), [query])
  const dirPath = useMemo(
    () => (cwd === undefined || split === null ? null : resolveHostDir(cwd, split.dirPart)),
    [cwd, split],
  )
  const key = dirPath === null ? null : `${host}\n${dirPath}`

  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [index, setIndex] = useState<ProjectIndex>(EMPTY_INDEX)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [dismissedFor, setDismissedFor] = useState<string | null>(null)

  useEffect(() => {
    if (dismissedFor !== null && dismissedFor !== text) {
      setDismissedFor(null)
    }
  }, [dismissedFor, text])

  useEffect(() => {
    if (key === null || dirPath === null) {
      return
    }
    const cached = listingCache.get(key)
    if (cached !== undefined && Date.now() - cached.at < AT_LISTING_CACHE_MS) {
      setLoaded({ key, entries: cached.entries })
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      listDir(host, dirPath, controller.signal).then(
        (listing) => {
          listingCache.set(key, { at: Date.now(), entries: listing.entries })
          setLoaded({ key, entries: listing.entries })
        },
        () => {
          if (!controller.signal.aborted) {
            setLoaded({ key, entries: [] })
          }
        },
      )
    }, AT_LISTING_DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [key, dirPath, host])

  const wantsIndex = query !== null && split !== null && split.dirPart === ''
  useEffect(() => {
    if (!wantsIndex || cwd === undefined) {
      return
    }
    const fs: IndexFs = {
      listDir: (path, signal) => listDir(host, path, signal),
      readText: async (path) => (await readWholeFile(host, path)).text,
    }
    return ensureProjectIndex(`${host}\n${cwd}`, cwd, fs, setIndex)
  }, [wantsIndex, host, cwd])

  const candidates = useMemo(() => {
    if (split === null || key === null || loaded === null || loaded.key !== key) {
      return []
    }
    return candidatesFor(split, loaded.entries, index.entries, index.ignore)
  }, [split, key, loaded, index])

  const queryText = query?.query ?? null
  useEffect(() => {
    setSelectedPath(null)
  }, [queryText])

  const selectedIndex = useMemo(() => {
    if (selectedPath === null) {
      return null
    }
    const found = candidates.findIndex((candidate) => candidate.path === selectedPath)
    return found < 0 ? null : found
  }, [selectedPath, candidates])

  const open =
    query !== null && candidates.length > 0 && dismissedFor !== text

  return {
    open,
    query,
    candidates,
    selected: selectedIndex,
    partial: wantsIndex && index.done && index.partial,
    select: (next) => setSelectedPath(next === null ? null : (candidates[next]?.path ?? null)),
    dismiss: (forText) => setDismissedFor(forText ?? text),
  }
}
