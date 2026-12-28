import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { arrange } from '@/lib/projectGroups'
import { clearReorderingStore, isReordering } from '@/stores/reordering'
import { forgetSectionCollapse } from '@/stores/sectionCollapse'
import { useSettingsStore } from '@/stores/settings'

import type { ColumnItem } from './columnRows'
import { PjtColumnSections } from './PjtColumnSections'

/** 左の列で、グループの見出しを掴んでいる間にグループが変わる */

const item = (id: string, groupId: string): ColumnItem =>
  ({ key: `local\n/dev/${id}`, host: 'local', project: `/dev/${id}`, projectId: id, groupId }) as ColumnItem

const nothing = () => {}

function column(ids: string[]) {
  const groups = ids.map((id, position) => ({ id, name: id, position }))
  const sections = arrange([item('a', 'g1'), item('b', 'g2')], groups)
  return (
    <ul>
      <PjtColumnSections
        sections={sections}
        grouped
        collapse={{}}
        scroller={{ get: () => null, axis: 'y' }}
        onOrder={async () => null}
        onMove={nothing}
        onGroupOrder={async () => null}
        activeKey={null}
        stop=""
        opened={new Set()}
        textOf={(one) => ({ name: one.project, pc: null })}
        path={(key) => key}
        onSelect={nothing}
        onClose={nothing}
        onFocus={nothing}
      />
    </ul>
  )
}

const rows = () => screen.queryAllByTestId('pjt-tab').length

function grabHeading(name: string) {
  const heading = screen
    .getAllByTestId('pjt-col-toggle')
    .find((one) => one.textContent?.startsWith(name)) as HTMLElement
  const pointer = { pointerType: 'mouse', pointerId: 1, button: 0, clientX: 10, clientY: 10 }
  act(() => void fireEvent.pointerDown(heading, pointer))
  act(() => void fireEvent.pointerMove(window, { pointerId: 1, clientX: 10, clientY: 40 }))
}

beforeEach(() => {
  localStorage.clear()
  forgetSectionCollapse()
  clearReorderingStore()
})

afterEach(cleanup)

describe('左の列で見出しを掴んでいる間', () => {
  it('掴んでいるグループが消えたら、残りの区切りを開き直す', async () => {
    const view = render(column(['g1', 'g2']))
    grabHeading('g1')
    expect(rows()).toBe(0)

    view.rerender(column(['g2']))

    await waitFor(() => expect(rows()).toBe(2))
    await waitFor(() => expect(isReordering()).toBe(false))
  })

  it('掴んでいない別のグループが消えても、運びは続く', async () => {
    const view = render(column(['g1', 'g2']))
    grabHeading('g1')

    view.rerender(column(['g1']))
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 400)))

    expect(rows()).toBe(0)
    expect(isReordering()).toBe(true)
  })
})

describe('左の列の区切りの動き', () => {
  it('動きの設定は、見出しを運ぶ時に動く区切りの要素に付く', () => {
    const before = useSettingsStore.getState().settings
    useSettingsStore.setState({ settings: { ...before, motion_quiet: 'still' } })
    render(column(['g1', 'g2']))
    const [first] = screen.getAllByTestId('pjt-col-section')
    expect(first).toHaveAttribute('data-reorder-item')
    expect(first).toHaveAttribute('data-quiet', 'still')
    act(() => useSettingsStore.setState({ settings: before }))
  })
})
