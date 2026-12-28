import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ProjectView, SessionStatus } from '@/lib/protocol'
import { applyProjectGroups, clearProjectGroups } from '@/stores/projectGroups'
import { applyProjectSnapshot, clearProjects, removeProject } from '@/stores/projects'
import { clearReorderingStore, isReordering } from '@/stores/reordering'
import { resetSeenSessions } from '@/stores/seenSessions'
import { forgetSectionCollapse } from '@/stores/sectionCollapse'
import { applySessionSnapshot, clearSessions, setAccountFilter } from '@/stores/sessions'
import { sessionMeta } from '@/test/sessionMeta'

import { TileGrid } from './TileGrid'

/** 掴んでいる間・絞り込んでいる間の区切り */

const project = (id: string, position: number, group?: string): ProjectView => ({
  id,
  host: 'local',
  path: `/dev/work/${id}`,
  kind: 'project',
  position,
  created_at: 0,
  group_id: group,
})

const card = (id: string, path: string, status: SessionStatus, account: string | null = null) =>
  sessionMeta(id, { project: path, status, toml_account: account })

beforeEach(() => {
  clearSessions()
  localStorage.clear()
  forgetSectionCollapse()
  resetSeenSessions()
  clearReorderingStore()
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  setAccountFilter(null)
  clearSessions()
  clearProjects()
  clearProjectGroups()
})

const show = () =>
  render(
    <MemoryRouter>
      <TileGrid />
    </MemoryRouter>,
  )

const section = (key: string) =>
  screen.getAllByTestId('pjt-section').find((each) => each.dataset.section === key) as HTMLElement
/** 見えている箱だけ。見出しを運ぶ間の箱は、隠して残す */
const boxes = () =>
  screen
    .queryAllByTestId('project-group')
    .filter((box) => box.closest('[hidden]') === null)
    .map((box) => box.dataset.project?.split('/').pop())

const pointer = { pointerType: 'mouse', pointerId: 1, button: 0, clientX: 10, clientY: 10 }
const grab = (element: Element, to = { clientX: 10, clientY: 40 }) => {
  act(() => void fireEvent.pointerDown(element, pointer))
  act(() => void fireEvent.pointerMove(window, { pointerId: 1, ...to }))
}
const release = () => act(() => void fireEvent.pointerUp(window, { pointerId: 1 }))
const grabHeading = (key: string) => grab(within(section(key)).getByTestId('pjt-group-toggle'))

const groups = (...ids: string[]) =>
  applyProjectGroups(ids.map((id, position) => ({ id, name: id, position })))

describe('見出しを掴んでいる間にグループが消える', () => {
  beforeEach(() => {
    groups('g1', 'g2')
    applyProjectSnapshot([project('a', 0, 'g1'), project('b', 1, 'g2'), project('c', 2)])
  })

  it('掴んでいるグループが消えたら、残りの区切りを元の開き具合に戻す', async () => {
    show()
    grabHeading('g1')
    expect(boxes()).toEqual([])

    act(() => groups('g2'))

    await waitFor(() => expect(boxes()).toEqual(['b', 'a', 'c']))
    await waitFor(() => expect(isReordering()).toBe(false))
  })

  it('掴んでいない別のグループが消えても、運びは続く', async () => {
    show()
    grabHeading('g1')

    act(() => groups('g1'))
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 400)))

    expect(boxes()).toEqual([])
    expect(isReordering()).toBe(true)
    release()
    await waitFor(() => expect(boxes()).toEqual(['a', 'b', 'c']))
  })

  it('絞り込みで空になっても、掴んでいる見出しは離すまで残す', async () => {
    applySessionSnapshot([
      card('c1', '/dev/work/a', { kind: 'working' }, 'x'),
      card('c2', '/dev/work/b', { kind: 'working' }, 'x'),
    ])
    setAccountFilter('x')
    show()
    grabHeading('g1')

    act(() => applySessionSnapshot([card('c2', '/dev/work/b', { kind: 'working' }, 'x')]))
    expect(section('g1')).toBeDefined()

    release()
    await waitFor(() => expect(boxes()).toEqual(['b']))
  })
})

describe('見出しを掴んで離した後の箱', () => {
  it('「ほか N」で開いた箱は、開いたまま', async () => {
    groups('g1', 'g2')
    applyProjectSnapshot([project('a', 0, 'g1'), project('b', 1, 'g2')])
    applySessionSnapshot(
      ['c1', 'c2', 'c3'].map((id) => card(id, '/dev/work/a', { kind: 'working' })),
    )
    show()
    act(() => void fireEvent.click(screen.getByTestId('pjt-box-more')))
    grabHeading('g1')
    expect(boxes()).toEqual([])

    release()
    await waitFor(() => expect(boxes()).toEqual(['a', 'b']))

    expect(screen.getByTestId('pjt-box-more')).toHaveAttribute('aria-expanded', 'true')
  })
})

describe('箱を掴んでいる間にその PJT が消える', () => {
  it.each([
    ['区切りにほかの箱が残る', [project('a', 0, 'g1'), project('d', 1, 'g1')]],
    ['区切りが空になる', [project('a', 0, 'g1')]],
  ])('%sときも、落とし先の印と並べ替えの印を残さない', async (_name, list) => {
    groups('g1', 'g2')
    applyProjectSnapshot(list)
    show()
    const rect = (top: number) => () => new DOMRect(0, top, 800, 100)
    Object.defineProperty(section('g1'), 'getBoundingClientRect', { configurable: true, value: rect(0) })
    Object.defineProperty(section('g2'), 'getBoundingClientRect', { configurable: true, value: rect(200) })
    const box = screen
      .getAllByTestId('project-group')
      .find((each) => each.dataset.project === '/dev/work/a') as HTMLElement
    grab(box, { clientX: 10, clientY: 250 })
    expect(section('g2').dataset.drop).toBe('true')

    act(() => removeProject('a'))

    expect(section('g2').dataset.drop).toBeUndefined()
    await waitFor(() => expect(isReordering()).toBe(false))
  })
})

describe('絞り込んでいる間の、畳んだ見出しの状態', () => {
  it('箱に入っていないカードの確認待ちは出さない', () => {
    groups('g1')
    applyProjectSnapshot([project('a', 0, 'g1')])
    applySessionSnapshot([
      card('c1', '/dev/work/a', { kind: 'working' }, 'x'),
      card('c2', '/dev/work/a', { kind: 'waiting_permission' }, 'y'),
    ])
    show()
    const heading = () => within(section('g1')).getByTestId('pjt-group-heading')
    act(() => void fireEvent.click(within(heading()).getByTestId('pjt-group-toggle')))
    expect(within(heading()).getByText('確認待ち')).toBeInTheDocument()

    act(() => setAccountFilter('x'))

    expect(within(heading()).queryByText('確認待ち')).toBeNull()
    expect(within(heading()).getByText('動いている')).toBeInTheDocument()
  })
})
