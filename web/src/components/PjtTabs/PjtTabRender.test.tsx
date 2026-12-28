import { act, cleanup, render } from '@testing-library/react'
import { MemoryRouter, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PJT_TABS_DOCK_QUERY, PJT_TABS_KEY, readPjtTabs, seenPaths, usePjtTabs } from '@/stores/pjtTabs'

import { PjtPages } from './PjtPages'
import { PjtTabStrip } from './PjtTabStrip'

/** 移った時に描き直す行は、選んだ行と離れた行だけ。**描いた回数で守る。** */
const drawn = vi.hoisted(() => new Set<string>())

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

let go: ReturnType<typeof useNavigate>
function Spy() {
  go = useNavigate()
  return null
}
const 開く = (name: string) => act(async () => void go(`/p/local/${name}`))

beforeEach(() => {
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
    render(
      <MemoryRouter>
        <Spy />
        <PjtTabStrip />
        <PjtPages>{null}</PjtPages>
      </MemoryRouter>,
    )
    for (const name of ['a', 'b', 'c', 'd', 'e']) await 開く(name)
    drawn.clear()
    const 書く = vi.spyOn(Storage.prototype, 'setItem')

    await 開く('b')

    expect([...drawn].sort()).toEqual(['b', 'e'])
    expect(書く).not.toHaveBeenCalled()
  })
})
