import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'

import { PlusGlyph, SearchGlyph } from '@/components/ui/glyphs'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { kindOf, projectDisplayName } from '@/lib/path'
import { arrange } from '@/lib/projectGroups'
import type { ProjectView } from '@/lib/protocol'
import { usePjtGroups } from '@/stores/projectGroups'
import { useProjects } from '@/stores/projects'
import { keyOf, tabKey, usePjtTabs } from '@/stores/pjtTabs'
import { useSettingsStore } from '@/stores/settings'

import { pcLabel } from './pcLabel'

/** 列の下の「＋」と、そこに開く PJT を探す窓。 */
export function PjtTabFinder({ onPick }: { onPick: (host: string, project: string) => void }) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="pjt-add"
          data-testid="pjt-tabs-add"
          aria-label="PJT を開く"
          data-tip="PJT を開く"
        >
          <PlusGlyph className="size-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        data-testid="pjt-tabs-finder"
        className="flex w-[min(300px,90vw)] flex-col gap-1.5 overflow-y-hidden rounded-xl border-0"
      >
        <FinderBody
          onPick={(project) => {
            setOpen(false)
            onPick(project.host, project.path)
          }}
        />
      </PopoverContent>
    </Popover>
  )
}

/** 開くたびに作り直されるので、打った字と選んでいる行は持ち越さない。 */
function FinderBody({ onPick }: { onPick: (project: ProjectView) => void }) {
  const projects = useProjects()
  const groups = usePjtGroups()
  const tabs = usePjtTabs((state) => state.tabs)
  const agents = useSettingsStore((state) => state.settings.agents)
  const [query, setQuery] = useState('')
  const [at, setAt] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const id = useId()

  const opened = new Set(tabs.map(keyOf))
  const word = query.trim().toLowerCase()
  // 一覧と同じ並び（グループ、グループなし、ハーネス）
  const listed = arrange(
    projects.map((project) => ({
      project,
      projectId: project.id,
      groupId: project.group_id,
      kind: kindOf(project),
    })),
    groups,
  ).flatMap((section) => section.items)
  const hits = listed
    .map(({ project }) => ({
      project,
      name: projectDisplayName(project.path, projects),
      pc: pcLabel(project.host, project.path, projects, agents),
      open: opened.has(tabKey(project.host, project.path)),
    }))
    .filter((one) => (word === '' ? !one.open : one.name.toLowerCase().includes(word)))
  const current = Math.min(at, hits.length - 1)

  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [current])

  const onKeyDown = (event: KeyboardEvent) => {
    // 変換を確かめる Enter では選ばない
    if (event.nativeEvent.isComposing) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setAt(Math.max(0, Math.min(hits.length - 1, current + step)))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const hit = hits[current]
      if (hit !== undefined) onPick(hit.project)
    }
  }

  return (
    <>
      <label className="bg-band text-muted-foreground flex h-[34px] shrink-0 items-center gap-2 rounded-lg px-2.5 pointer-coarse:h-11">
        <SearchGlyph className="size-3.5 shrink-0" />
        <input
          role="combobox"
          aria-expanded
          aria-controls={id}
          aria-activedescendant={current < 0 ? undefined : `${id}-${current}`}
          aria-label="PJT を探す"
          placeholder="PJT を探す"
          data-testid="pjt-tabs-finder-input"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setAt(0)
          }}
          onKeyDown={onKeyDown}
          className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-sm outline-none pointer-coarse:text-base"
        />
      </label>
      <div ref={list} id={id} role="listbox" data-edge-fade-y="" className="max-h-[270px] min-h-0 overflow-y-auto">
        {hits.map((hit, index) => (
          <button
            key={tabKey(hit.project.host, hit.project.path)}
            id={`${id}-${index}`}
            type="button"
            role="option"
            tabIndex={-1}
            aria-selected={index === current}
            data-testid="pjt-tabs-finder-item"
            data-tip={hit.project.path}
            onPointerMove={() => setAt(index)}
            onClick={() => onPick(hit.project)}
            className="aria-selected:bg-secondary flex h-[30px] w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-left text-[13px] pointer-coarse:h-11"
          >
            <span data-edge-fade="" className="min-w-0 flex-1 overflow-hidden whitespace-nowrap">
              {hit.name}
            </span>
            {hit.pc && <small className="text-muted-foreground shrink-0 text-[11.5px]">{hit.pc}</small>}
            {hit.open && <small className="text-muted-foreground shrink-0 text-[11.5px]">開いている</small>}
          </button>
        ))}
      </div>
      {hits.length === 0 && (
        <p className="text-muted-foreground px-2.5 py-1 text-[13px]">
          {word === '' && projects.length > 0 ? '全部開いています' : '見つかりません'}
        </p>
      )}
    </>
  )
}
