import { NavLink } from 'react-router'

import type { ProjectKind } from '@/lib/protocol'
import { HARNESS, HOME } from '@/lib/routes'
import { useHarnessGroups, useProjectGroups } from '@/stores/sessions'

const BASE =
  'flex min-h-11 items-center gap-2 rounded-lg px-3 text-sm font-medium outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 pointer-fine:min-h-9'
const CURRENT = 'bg-secondary text-foreground'
const OTHER = 'text-muted-foreground hover:bg-card hover:text-foreground'

function Link({
  to,
  kind,
  label,
  count,
}: {
  to: string
  kind: ProjectKind
  label: string
  count: number
}) {
  return (
    <NavLink
      to={to}
      end
      data-testid={`section-link-${kind}`}
      className={({ isActive }) => `${BASE} ${isActive ? CURRENT : OTHER}`}
    >
      <span>{label}</span>
      <span className="text-xs tabular-nums">{count}</span>
    </NavLink>
  )
}

export function SectionSwitch() {
  // 登録していないフォルダは PJT に数えない
  const projectCount = useProjectGroups().filter((group) => group.projectId !== undefined).length
  const harnessCount = useHarnessGroups().length
  return (
    <nav
      data-testid="section-switch"
      aria-label="一覧の切り替え"
      className="flex items-center gap-1"
    >
      <Link to={HOME} kind="project" label="PJT" count={projectCount} />
      <Link to={HARNESS} kind="harness" label="ハーネス" count={harnessCount} />
    </nav>
  )
}
