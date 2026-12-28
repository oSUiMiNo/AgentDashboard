import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PJT_TABS_DOCK_QUERY, PJT_TABS_KEY, readPjtTabs, seenPaths, usePjtTabs } from '@/stores/pjtTabs'
import { applyProjectGroups, clearProjectGroups } from '@/stores/projectGroups'
import { applyProjectSnapshot, clearProjects } from '@/stores/projects'
import { clearSessions } from '@/stores/sessions'

import { PjtPages } from './PjtPages'
import { PjtTabStrip } from './PjtTabStrip'

/** 移った時に描き直す行は、選んだ行と離れた行だけ。**描いた回数で守る。** */
const drawn = vi.hoisted(() => new Set<string>())
const headings = vi.hoisted(() => ({ drawn: 0 }))

vi.mock('./tabState', async (original) => {
  const actual = await original<typeof import('./tabState')>()
  return {
    ...actual,
    // 行が描かれるたびに1回呼ばれる
    usePjtTabState: (host: string, project: string, selected: boolean) => {
      drawn.add(project)
      return actual.usePjtTabState(host, project, selected)
    },
  }
})

vi.mock('@/components/PjtGroups/usePjtStates', async (original) => {
  const actual = await original<typeof import('@/components/PjtGroups/usePjtStates')>()
  return {
    ...actual,
    // 見出しが描かれるたびに1回呼ばれる
    useSectionState: (pjts: readonly string[] | null) => {
      headings.drawn += 1
      return actual.useSectionState(pjts as string[] | null)
    },
  }
})

let go: ReturnType<typeof useNavigate>
function Spy() {
  go = useNavigate()
  return null
}
const 開く = (name: string) => act(async () => void go(`/p/local/${name}`))
const 置く = () =>
  render(
    <MemoryRouter>
      <Spy />
      <PjtTabStrip />
      <PjtPages>{null}</PjtPages>
    </MemoryRouter>,
  )

beforeEach(() => {
  clearSessions()
  clearProjects()
  clearProjectGroups()
  localStorage.clear()
  localStorage.setItem(PJT_TABS_KEY, JSON.stringify({ seeded: true }))
  seenPaths.clear()
  usePjtTabs.setState({ ...readPjtTabs(), drawer: false })
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === PJT_TABS_DOCK_QUERY,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('PJT タブの列の描き直し', () => {
  it('開いたタブどうしを行き来しても、ほかの行は描き直さず、覚えも書かない', async () => {
    置く()
    for (const name of ['a', 'b', 'c', 'd', 'e']) await 開く(name)
    drawn.clear()
    const 書く = vi.spyOn(Storage.prototype, 'setItem')

    await 開く('b')

    expect([...drawn].sort()).toEqual(['b', 'e'])
    expect(書く).not.toHaveBeenCalled()
  })

  it('開いていない行と見出しは、開いたタブどうしを行き来しても描き直さない', async () => {
    act(() => {
      applyProjectGroups([{ id: 'g', name: 'G', position: 0 }])
      applyProjectSnapshot(
        ['a', 'b', 'c', 'd'].map((path, position) => ({
          id: path,
          host: 'local',
          path,
          kind: 'project' as const,
          position,
          created_at: 0,
          group_id: position < 2 ? 'g' : undefined,
        })),
      )
    })
    置く()
    await 開く('a')
    await 開く('c')
    // 数える相手（開いていない行と見出し）が出ていること
    expect(screen.getAllByTestId('pjt-tab')).toHaveLength(4)
    expect(screen.getAllByTestId('pjt-col-toggle')).toHaveLength(2)
    expect(headings.drawn).toBeGreaterThan(0)
    drawn.clear()
    headings.drawn = 0

    await 開く('a')

    expect([...drawn].sort()).toEqual(['a', 'c'])
    expect(headings.drawn).toBe(0)
  })
})
