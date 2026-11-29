import { listDir, type DirListing } from '@/lib/hostfs'

export interface HarnessSpec {
  id: string
  label: string
  rel: string
}

export interface HarnessCandidate extends HarnessSpec {
  path: string
  shown: string
}

export const ハーネスの候補: readonly HarnessSpec[] = [
  { id: 'claude', label: 'Claude Code', rel: '.claude' },
  { id: 'codex', label: 'Codex CLI', rel: '.codex' },
  { id: 'opencode', label: 'OpenCode', rel: '.config/opencode' },
]

type ListDir = (host: string, path?: string) => Promise<DirListing>

export async function findHarnessCandidates(
  host: string,
  list: ListDir = listDir,
): Promise<HarnessCandidate[]> {
  let home: string
  try {
    home = (await list(host)).path.replace(/\/+$/, '')
  } catch {
    return []
  }
  const found = await Promise.all(
    ハーネスの候補.map(async (spec): Promise<HarnessCandidate | null> => {
      try {
        const listing = await list(host, `${home}/${spec.rel}`)
        return { ...spec, path: listing.path, shown: `~/${spec.rel}` }
      } catch {
        return null
      }
    }),
  )
  return found.filter((entry): entry is HarnessCandidate => entry !== null)
}
