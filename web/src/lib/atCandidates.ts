import type { DirEntry } from '@/lib/hostfs'
import { resolveHostDir, type AtSplit } from '@/lib/atMention'

export interface AtCandidate {
    path: string
  name: string
    dir: string
  isDir: boolean
}

export const NEVER_SHOWN_NAMES: ReadonlySet<string> = new Set(['.git'])

export const HEAVY_NAMES: ReadonlySet<string> = new Set([
  'node_modules',
  'target',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '.parcel-cache',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.gradle',
  '.idea',
  '.terraform',
  'coverage',
  'vendor',
])

export const MAX_INDEX_DEPTH = 4
export const MAX_INDEX_LISTINGS = 60
export const INDEX_CONCURRENCY = 4
export const MAX_INDEX_ENTRIES = 6000
export const INDEX_TTL_MS = 30_000

export function ignoreNamesFrom(gitignore: string): Set<string> {
  const names = new Set<string>()
  for (const raw of gitignore.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#') || line.startsWith('!')) {
      continue
    }
    const bare = line.replace(/^\//, '').replace(/\/$/, '')
    if (bare === '' || /[*?[\]/\\]/.test(bare)) {
      continue
    }
    names.add(bare)
  }
  return names
}

export type MatchTier = 0 | 1 | 2

export function matchTier(name: string, query: string): MatchTier | null {
  if (query === '') {
    return 0
  }
  const lowerName = name.toLowerCase()
  const lowerQuery = query.toLowerCase()
  if (lowerName.startsWith(lowerQuery)) {
    return 0
  }
  if (lowerName.includes(lowerQuery)) {
    return 1
  }
  if (lowerQuery.length < 2) {
    return null
  }
  let cursor = 0
  for (const char of lowerQuery) {
    const found = lowerName.indexOf(char, cursor)
    if (found < 0) {
      return null
    }
    cursor = found + 1
  }
  return 2
}

interface Ranked {
  candidate: AtCandidate
  back: 0 | 1
  tier: MatchTier
  depth: number
}

function comparerFor(namePart: string): (a: Ranked, b: Ranked) => number {
  const byLength = namePart !== ''
  return (a, b) =>
    a.back - b.back ||
    a.tier - b.tier ||
    a.depth - b.depth ||
    Number(b.candidate.isDir) - Number(a.candidate.isDir) ||
    (byLength ? a.candidate.name.length - b.candidate.name.length : 0) ||
    a.candidate.name.localeCompare(b.candidate.name)
}

function candidateOf(dirPart: string, name: string, isDir: boolean): AtCandidate {
  return { path: `${dirPart}${name}${isDir ? '/' : ''}`, name, dir: dirPart, isDir }
}

export interface IndexedEntry {
  path: string
  name: string
  dir: string
  isDir: boolean
}

export function candidatesFor(
  split: AtSplit,
  listing: readonly DirEntry[],
  indexed: readonly IndexedEntry[],
  ignore: ReadonlySet<string>,
): AtCandidate[] {
  const wantsDot = split.namePart.startsWith('.')
  const ranked: Ranked[] = []
  const seen = new Set<string>()

  for (const entry of listing) {
    if (NEVER_SHOWN_NAMES.has(entry.name)) {
      continue
    }
    const tier = matchTier(entry.name, split.namePart)
    if (tier === null) {
      continue
    }
    const isDir = entry.kind === 'dir'
    const back =
      HEAVY_NAMES.has(entry.name) || ignore.has(entry.name) || (entry.name.startsWith('.') && !wantsDot)
        ? 1
        : 0
    const candidate = candidateOf(split.dirPart, entry.name, isDir)
    seen.add(candidate.path)
    ranked.push({ candidate, back, tier, depth: 0 })
  }

  if (split.dirPart === '' && split.namePart !== '') {
    for (const entry of indexed) {
      if (seen.has(entry.path) || entry.dir === '') {
        continue
      }
      const tier = matchTier(entry.name, split.namePart)
      if (tier === null) {
        continue
      }
      ranked.push({
        candidate: { path: entry.path, name: entry.name, dir: entry.dir, isDir: entry.isDir },
        back: 0,
        tier,
        depth: entry.dir.split('/').length - 1,
      })
    }
  }

  return ranked.sort(comparerFor(split.namePart)).map((one) => one.candidate)
}

export interface ProjectIndex {
  entries: IndexedEntry[]
  ignore: ReadonlySet<string>
  done: boolean
  partial: boolean
}

export interface IndexFs {
  listDir(path: string, signal?: AbortSignal): Promise<{ entries: DirEntry[]; truncated: boolean }>
  readText(path: string): Promise<string>
}

export const EMPTY_INDEX: ProjectIndex = {
  entries: [],
  ignore: new Set(),
  done: false,
  partial: false,
}

export async function crawlProject(
  fs: IndexFs,
  cwd: string,
  onProgress: (index: ProjectIndex) => void,
): Promise<ProjectIndex> {
  let ignore: ReadonlySet<string> = new Set()
  const gitignorePath = resolveHostDir(cwd, '.gitignore')
  if (gitignorePath !== null) {
    try {
      ignore = ignoreNamesFrom(await fs.readText(gitignorePath))
    } catch {
      ignore = new Set()
    }
  }

  const entries: IndexedEntry[] = []
  let partial = false
  let listings = 0
  let level: string[] = ['']

  const snapshot = (done: boolean): ProjectIndex => ({
    entries: [...entries],
    ignore,
    done,
    partial,
  })

  for (let depth = 0; depth < MAX_INDEX_DEPTH && level.length > 0; depth += 1) {
    const next: string[] = []
    for (let from = 0; from < level.length; from += INDEX_CONCURRENCY) {
      const room = MAX_INDEX_LISTINGS - listings
      if (room <= 0 || entries.length >= MAX_INDEX_ENTRIES) {
        partial = true
        break
      }
      const chunk = level.slice(from, from + Math.min(INDEX_CONCURRENCY, room))
      listings += chunk.length
      const results = await Promise.all(
        chunk.map(async (dirPart) => {
          const path = resolveHostDir(cwd, dirPart)
          if (path === null) {
            return null
          }
          try {
            return await fs.listDir(path)
          } catch {
            return null
          }
        }),
      )
      results.forEach((result, index) => {
        if (result === null) {
          partial = true
          return
        }
        if (result.truncated) {
          partial = true
        }
        const dirPart = chunk[index]!
        for (const entry of result.entries) {
          if (
            NEVER_SHOWN_NAMES.has(entry.name) ||
            HEAVY_NAMES.has(entry.name) ||
            ignore.has(entry.name) ||
            entry.name.startsWith('.')
          ) {
            continue
          }
          if (entries.length >= MAX_INDEX_ENTRIES) {
            partial = true
            break
          }
          const isDir = entry.kind === 'dir'
          const found = candidateOf(dirPart, entry.name, isDir)
          entries.push({ path: found.path, name: entry.name, dir: dirPart, isDir })
          if (isDir) {
            if (depth + 1 < MAX_INDEX_DEPTH) {
              next.push(`${dirPart}${entry.name}/`)
            } else {
              partial = true
            }
          }
        }
      })
      onProgress(snapshot(false))
    }
    level = next
  }
  if (level.length > 0) {
    partial = true
  }
  return snapshot(true)
}

interface IndexSlot {
  index: ProjectIndex
  startedAt: number
  listeners: Set<(index: ProjectIndex) => void>
}

const slots = new Map<string, IndexSlot>()

export function resetProjectIndexesForTests(): void {
  slots.clear()
}

export function ensureProjectIndex(
  key: string,
  cwd: string,
  fs: IndexFs,
  listener: (index: ProjectIndex) => void,
  now: () => number = Date.now,
): () => void {
  let slot = slots.get(key)
  if (slot === undefined || (slot.index.done && now() - slot.startedAt > INDEX_TTL_MS)) {
    const fresh: IndexSlot = {
      index: EMPTY_INDEX,
      startedAt: now(),
      listeners: slot?.listeners ?? new Set(),
    }
    slots.set(key, fresh)
    slot = fresh
    void crawlProject(fs, cwd, (progress) => {
      fresh.index = progress
      fresh.listeners.forEach((one) => one(progress))
    }).then((finished) => {
      fresh.index = finished
      fresh.listeners.forEach((one) => one(finished))
    })
  }
  slot.listeners.add(listener)
  listener(slot.index)
  const joined = slot
  return () => {
    joined.listeners.delete(listener)
  }
}
