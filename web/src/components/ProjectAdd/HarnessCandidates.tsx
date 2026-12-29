import { useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import { PlusGlyph } from '@/components/ui/glyphs'
import { findHarnessCandidates, type HarnessCandidate } from '@/lib/harness'
import { hasProject } from '@/stores/projects'

interface Props {
  host: string
  busy: boolean
  onPick: (path: string) => void
}

export function HarnessCandidates({ host, busy, onPick }: Props) {
  const [found, setFound] = useState<{ host: string; list: HarnessCandidate[] } | null>(null)

  useEffect(() => {
    let alive = true
    void findHarnessCandidates(host).then((list) => {
      if (alive) {
        setFound({ host, list })
      }
    })
    return () => {
      alive = false
    }
  }, [host])

  const list = found !== null && found.host === host ? found.list : null

  return (
    <div
      data-testid="harness-candidates"
      aria-busy={list === null}
      className="flex shrink-0 flex-col gap-1"
    >
      {list === null ? null : list.length === 0 ? (
        <p data-testid="harness-candidates-empty" className="text-muted-foreground text-xs">
          この PC には見つかりませんでした
        </p>
      ) : (
        <ul className="flex flex-col gap-1">
          {list.map((entry) => {
            const added = hasProject(host, entry.path, 'harness')
            const fromProject = !added && hasProject(host, entry.path, 'project')
            return (
              <li key={entry.id}>
                <Button
                  type="button"
                  variant="ghost"
                  data-testid="harness-candidate"
                  data-id={entry.id}
                  data-added={added ? 'true' : 'false'}
                  disabled={added || busy}
                  className="bg-card hover:bg-secondary h-auto min-h-11 w-full justify-between gap-3 px-3 py-1.5 text-left font-normal pointer-fine:min-h-10"
                  onClick={() => onPick(entry.path)}
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="text-sm font-medium">{entry.label}</span>
                    <span className="text-muted-foreground truncate text-xs" data-tip-cut={entry.path}>
                      {entry.shown}
                    </span>
                  </span>
                  {added ? (
                    <span className="text-muted-foreground shrink-0 text-xs">追加済み</span>
                  ) : (
                    <span className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs">
                      {fromProject && <span>PJT から移す</span>}
                      <PlusGlyph className="size-4" />
                    </span>
                  )}
                </Button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
