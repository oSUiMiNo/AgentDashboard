/**
 * グループを作る・入れる小さな窓（一覧と左の列で同じ部品）。
 */

import { useState, type FormEvent, type ReactNode } from 'react'

import { Button } from '@/components/ui/button'
import { GroupGlyph } from '@/components/ui/glyphs'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { suggestByFolder } from '@/lib/projectGroups'
import { createPjtGroup, usePjtGroups } from '@/stores/projectGroups'
import { useProjects } from '@/stores/projects'

/** 名前を打って作る欄。断られたら理由を出して残る。 */
function NewGroup({
  projectIds,
  autoFocus = false,
  onDone,
}: {
  projectIds?: readonly string[]
  autoFocus?: boolean
  onDone: () => void
}) {
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (name.trim() === '' || busy) return
    setBusy(true)
    const reason = await createPjtGroup(name.trim(), projectIds)
    setBusy(false)
    setError(reason)
    if (reason === null) onDone()
  }
  return (
    <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-1.5">
      <div className="flex gap-1.5">
        <Input
          data-testid="pjt-group-new-name"
          aria-label="新しいグループの名前"
          placeholder="新しいグループ"
          maxLength={60}
          autoFocus={autoFocus}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <Button type="submit" size="sm" data-testid="pjt-group-new-submit" disabled={name.trim() === ''}>
          作る
        </Button>
      </div>
      {error !== null && (
        <p data-testid="pjt-group-new-error" role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
    </form>
  )
}

/** 一覧の先頭の行の「グループ」のボタン。作る・フォルダごとにまとめる。 */
export function GroupCreateButton() {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          data-testid="pjt-group-add-open"
          className="size-11 pointer-fine:size-8"
          aria-label="グループを作る"
          data-tip="グループを作る"
        >
          <GroupGlyph className="size-[18px]" />
        </Button>
      </PopoverTrigger>
      <PopoverContent data-testid="pjt-group-add" className="flex w-[min(20rem,90vw)] flex-col gap-3 p-3">
        {open && <CreateBody onDone={() => setOpen(false)} />}
      </PopoverContent>
    </Popover>
  )
}

function CreateBody({ onDone }: { onDone: () => void }) {
  const projects = useProjects()
  const groups = usePjtGroups()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // 分け方は登録した PJT 全部から決め、動かすのはまだグループに入っていない物だけ
  const suggestions = suggestByFolder(
    projects,
    groups.map((group) => group.name),
  )
    .map((each) => ({
      name: each.name,
      projects: each.projects.filter((project) => project.group_id === undefined),
    }))
    .filter((each) => each.projects.length >= 2)

  const apply = async () => {
    setBusy(true)
    for (const each of suggestions) {
      const reason = await createPjtGroup(
        each.name,
        each.projects.map((project) => project.id),
      )
      if (reason !== null) {
        setError(reason)
        setBusy(false)
        return
      }
    }
    setBusy(false)
    onDone()
  }

  return (
    <>
      <NewGroup autoFocus onDone={onDone} />
      {suggestions.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <p className="text-sm font-medium">フォルダごとにまとめる</p>
          <ul data-testid="pjt-group-folders" className="flex max-h-48 flex-col gap-0.5 overflow-y-auto">
            {suggestions.map((each) => (
              <li key={each.name} className="flex justify-between gap-3 text-xs">
                <span className="truncate">{each.name}</span>
                <span className="text-muted-foreground shrink-0 tabular-nums">{each.projects.length}</span>
              </li>
            ))}
          </ul>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="self-end"
            data-testid="pjt-group-folders-apply"
            disabled={busy}
            onClick={() => void apply()}
          >
            まとめる
          </Button>
        </div>
      )}
      {error !== null && (
        <p data-testid="pjt-group-folders-error" role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
    </>
  )
}

/** 選んだ PJT の入れ先を選ぶ。`onPick(null)` はグループなし。 */
export function GroupPicker({
  trigger,
  projectIds,
  onPick,
  onDone,
}: {
  trigger: ReactNode
  projectIds: readonly string[]
  onPick: (groupId: string | null) => void
  onDone?: () => void
}) {
  const [open, setOpen] = useState(false)
  const groups = usePjtGroups()
  const pick = (groupId: string | null) => {
    setOpen(false)
    onPick(groupId)
    onDone?.()
  }
  const 行 =
    'hover:bg-muted/60 focus-visible:ring-ring/50 flex min-h-8 items-center rounded-md px-2 text-left text-sm outline-none focus-visible:ring-3 pointer-coarse:min-h-11'
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        data-testid="pjt-group-picker"
        className="flex w-[min(16rem,90vw)] flex-col gap-0.5 p-2"
        onClick={(event) => event.stopPropagation()}
      >
        {groups.map((group) => (
          <button
            key={group.id}
            type="button"
            data-testid="pjt-group-pick"
            className={行}
            onClick={() => pick(group.id)}
          >
            <span className="truncate">{group.name}</span>
          </button>
        ))}
        {groups.length > 0 && (
          <button
            type="button"
            data-testid="pjt-group-pick-none"
            className={`text-muted-foreground ${行}`}
            onClick={() => pick(null)}
          >
            グループなし
          </button>
        )}
        <div className="pt-1.5">
          <NewGroup
            projectIds={projectIds}
            onDone={() => {
              setOpen(false)
              onDone?.()
            }}
          />
        </div>
      </PopoverContent>
    </Popover>
  )
}
