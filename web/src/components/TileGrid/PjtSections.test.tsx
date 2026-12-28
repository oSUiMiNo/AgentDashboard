import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GroupCreateButton } from '@/components/PjtGroups/GroupMenus'
import { SectionSwitch } from '@/components/SectionSwitch/SectionSwitch'
import type { ProjectView, SessionStatus } from '@/lib/protocol'
import { applyProjectGroups, clearProjectGroups } from '@/stores/projectGroups'
import { applyProjectSnapshot, clearProjects, upsertProjects } from '@/stores/projects'
import { resetSeenSessions } from '@/stores/seenSessions'
import { forgetSectionCollapse } from '@/stores/sectionCollapse'
import { clearSelection, getSelection, toggleSelect } from '@/stores/selection'
import { useSettingsStore } from '@/stores/settings'
import { applySessionSnapshot, clearSessions, setAccountFilter } from '@/stores/sessions'
import { sessionMeta } from '@/test/sessionMeta'

import { TileGrid } from './TileGrid'

const project = (id: string, position: number, extra: Partial<ProjectView> = {}): ProjectView => ({
  id,
  host: 'local',
  path: `/dev/work/${id}`,
  kind: 'project',
  position,
  created_at: 0,
  ...extra,
})

const card = (id: string, path: string, status: SessionStatus, position = 0) =>
  sessionMeta(id, { project: path, status, position })

let sent: [string, string, unknown][] = []
let refusal: string | null = null

beforeEach(() => {
  clearSessions()
  localStorage.clear()
  forgetSectionCollapse()
  resetSeenSessions()
  sent = []
  refusal = null
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      sent.push([init?.method ?? 'GET', url, init?.body ? JSON.parse(init.body as string) : undefined])
      return refusal === null
        ? new Response(null, { status: 204 })
        : new Response(refusal, { status: 409 })
    }),
  )
})

afterEach(() => {
  cleanup()
  clearSelection()
  vi.unstubAllGlobals()
  clearSessions()
  clearProjects()
  clearProjectGroups()
})

const show = (node = <TileGrid />) => render(<MemoryRouter>{node}</MemoryRouter>)

const sections = () =>
  screen.queryAllByTestId('pjt-section').map((each) => ({
    key: each.getAttribute('data-section'),
    name: within(each).queryByTestId('pjt-group-name')?.textContent ?? null,
    boxes: within(each)
      .queryAllByTestId('project-group')
      .map((box) => box.getAttribute('data-project')?.split('/').pop()),
  }))

const 二つのグループ = () => {
  applyProjectGroups([
    { id: 'g1', name: '仕事', position: 0 },
    { id: 'g2', name: '空き', position: 1 },
  ])
  applyProjectSnapshot([project('a', 0, { group_id: 'g1' }), project('b', 1)])
}

describe('区切りの出し方', () => {
  it('グループが無ければ「グループなし」の見出しを出さない', () => {
    applyProjectSnapshot([project('a', 0), project('b', 1)])
    show()
    expect(sections()).toEqual([{ key: 'ungrouped', name: null, boxes: ['a', 'b'] }])
    expect(screen.queryByTestId('pjt-group-heading')).toBeNull()
  })

  it('グループの順に並べ、空のグループは落とし先の字を出す', () => {
    二つのグループ()
    show()
    expect(sections()).toEqual([
      { key: 'g1', name: '仕事', boxes: ['a'] },
      { key: 'g2', name: '空き', boxes: [] },
      { key: 'ungrouped', name: 'グループなし', boxes: ['b'] },
    ])
    expect(screen.getByTestId('pjt-section-empty')).toHaveTextContent('ここへ PJT を運べます')
  })

  it('枠の記録が届くまでは、何も畳んで隠さない', () => {
    applySessionSnapshot([card('c1', '/tmp/loose', { kind: 'working' })])
    show()
    expect(screen.getByTestId('session-tile')).toBeInTheDocument()
    expect(screen.queryByTestId('pjt-group-heading')).toBeNull()
  })

  it('未登録のフォルダは下に畳んで置き、開くと箱が出る', async () => {
    applyProjectSnapshot([project('a', 0)])
    applySessionSnapshot([card('c1', '/tmp/loose', { kind: 'working' })])
    show()
    expect(sections().map((each) => [each.key, each.boxes])).toEqual([
      ['ungrouped', ['a']],
      ['unregistered', []],
    ])
    await userEvent.click(screen.getByTestId('pjt-group-toggle'))
    expect(sections()[1].boxes).toEqual(['loose'])
  })

  it('畳むと箱を描かず、読み込み直しても畳んだまま', async () => {
    二つのグループ()
    const view = show()
    await userEvent.click(screen.getAllByTestId('pjt-group-toggle')[0])
    expect(sections()[0].boxes).toEqual([])
    view.unmount()
    forgetSectionCollapse()
    show()
    expect(sections()[0].boxes).toEqual([])
  })

  it('グループを畳むと、中の枠とカードは選択から外れ、外の物は残る', async () => {
    二つのグループ()
    applySessionSnapshot([
      card('c1', '/dev/work/a', { kind: 'working' }),
      card('c2', '/dev/work/b', { kind: 'working' }),
    ])
    show()
    const toggle = () => userEvent.click(screen.getAllByTestId('pjt-group-toggle')[0])

    act(() => toggleSelect('card', 'c1'))
    act(() => toggleSelect('card', 'c2'))
    await toggle()
    expect(getSelection().ids).toEqual(['c2'])

    await toggle()
    act(() => clearSelection())
    act(() => toggleSelect('project', 'a'))
    act(() => toggleSelect('project', 'b'))
    await toggle()
    expect(getSelection().ids).toEqual(['b'])
  })

  it('選んだ枠を畳んだグループへ移すと、選択から外れる', async () => {
    二つのグループ()
    show()
    await userEvent.click(screen.getAllByTestId('pjt-group-toggle')[0])
    act(() => toggleSelect('project', 'b'))
    act(() => upsertProjects([project('b', 1, { group_id: 'g1' })]))
    expect(getSelection().ids).toEqual([])
  })

  it('動きの設定は、見出しを運ぶ時に動く区切りの要素に付く', () => {
    const before = useSettingsStore.getState().settings
    useSettingsStore.setState({ settings: { ...before, motion_quiet: 'still' } })
    二つのグループ()
    show()
    const [first] = screen.getAllByTestId('pjt-section')
    expect(first).toHaveAttribute('data-reorder-item')
    expect(first).toHaveAttribute('data-quiet', 'still')
    act(() => useSettingsStore.setState({ settings: before }))
  })

  it('畳んだ見出しに、中でいちばん強い状態の印を出す', async () => {
    二つのグループ()
    applySessionSnapshot([card('c1', '/dev/work/a', { kind: 'waiting_permission' })])
    show()
    const heading = screen.getAllByTestId('pjt-group-heading')[0]
    expect(within(heading).queryByText('確認待ち')).toBeNull()
    await userEvent.click(within(heading).getByTestId('pjt-group-toggle'))
    expect(within(heading).getByText('確認待ち')).toBeInTheDocument()
  })

  it('絞り込んでいる間は、空になった区切りを出さない', () => {
    二つのグループ()
    applySessionSnapshot([
      sessionMeta('c1', { project: '/dev/work/b', toml_account: 'しごと' }),
    ])
    act(() => setAccountFilter('しごと'))
    show()
    expect(sections().map((each) => each.key)).toEqual(['ungrouped'])
    act(() => setAccountFilter(null))
  })

  it('ハーネスの一覧には見出しを出さない', () => {
    applyProjectGroups([{ id: 'g1', name: '仕事', position: 0 }])
    applyProjectSnapshot([project('h', 0, { kind: 'harness', path: '/home/x/.claude' })])
    show(<TileGrid section="harness" />)
    expect(screen.getAllByTestId('project-group')).toHaveLength(1)
    expect(screen.queryByTestId('pjt-group-heading')).toBeNull()
  })

  it('PJT の数は、登録した PJT だけ', () => {
    applyProjectSnapshot([project('a', 0)])
    applySessionSnapshot([card('c1', '/tmp/loose', { kind: 'working' })])
    show(<SectionSwitch />)
    expect(screen.getByTestId('section-link-project')).toHaveTextContent('PJT1')
  })
})

describe('箱に出すカード', () => {
  const tiles = () =>
    screen.queryAllByTestId('tile-shell').map((each) => each.getAttribute('data-card-id'))

  beforeEach(() => {
    applyProjectSnapshot([project('a', 0)])
    applySessionSnapshot([
      card('c1', '/dev/work/a', { kind: 'waiting_input' }, 0),
      card('c2', '/dev/work/a', { kind: 'working' }, 1),
      card('c3', '/dev/work/a', { kind: 'waiting_permission' }, 2),
    ])
  })

  it('2枚まで出し、「ほか N」で全部を利用者の順に出し、押し直すと閉じる', async () => {
    show()
    expect(tiles()).toEqual(['c3', 'c2'])
    const more = screen.getByTestId('pjt-box-more')
    expect(more).toHaveTextContent('ほか 1')
    await userEvent.click(more)
    expect(tiles()).toEqual(['c1', 'c2', 'c3'])
    expect(screen.getByTestId('project-group')).toHaveAttribute('data-open', 'true')
    await userEvent.click(more)
    await waitFor(() => expect(tiles()).toEqual(['c3', 'c2']))
  })

  it('状態が変わると、出す2枚を選び直す', () => {
    show()
    act(() =>
      applySessionSnapshot([
        card('c1', '/dev/work/a', { kind: 'waiting_permission' }, 0),
        card('c2', '/dev/work/a', { kind: 'waiting_input' }, 1),
        card('c3', '/dev/work/a', { kind: 'waiting_permission' }, 2),
      ]),
    )
    return waitFor(() => expect(tiles()).toEqual(['c1', 'c3']))
  })
})

describe('グループを作る・直す・入れる', () => {
  it('名前を Enter で変え、Esc は戻す', async () => {
    二つのグループ()
    show()
    const rename = () => userEvent.click(screen.getAllByTestId('pjt-group-rename')[0])
    await rename()
    await userEvent.keyboard('捨てる{Escape}')
    expect(sent).toEqual([])
    await rename()
    await userEvent.keyboard('遊び{Enter}')
    expect(sent).toEqual([['PUT', '/api/project-groups/g1', { name: '遊び' }]])
  })

  it('断られたら理由を出す', async () => {
    二つのグループ()
    refusal = '同じ名前のグループがあります'
    show()
    await userEvent.click(screen.getAllByTestId('pjt-group-rename')[0])
    await userEvent.keyboard('空き{Enter}')
    expect(await screen.findByTestId('pjt-group-error')).toHaveTextContent('同じ名前のグループがあります')
  })

  it('消すのは確かめてから', async () => {
    二つのグループ()
    show()
    await userEvent.click(screen.getAllByTestId('pjt-group-remove')[0])
    expect(sent).toEqual([])
    await userEvent.click(screen.getByTestId('pjt-group-remove-confirm'))
    expect(sent).toEqual([['DELETE', '/api/project-groups/g1', undefined]])
  })

  it('名前を打って作る', async () => {
    applyProjectSnapshot([project('a', 0)])
    show(<GroupCreateButton />)
    await userEvent.click(screen.getByTestId('pjt-group-add-open'))
    await userEvent.keyboard('道具{Enter}')
    expect(sent).toEqual([['POST', '/api/project-groups', { name: '道具', project_ids: [] }]])
  })

  it('フォルダごとにまとめる：名前と数を先に見せ、まだ入っていない PJT だけを入れる', async () => {
    applyProjectGroups([{ id: 'g1', name: 'work', position: 0 }])
    applyProjectSnapshot([
      project('a', 0),
      project('b', 1),
      project('c', 2, { group_id: 'g1' }),
      project('x', 3, { path: '/srv/x' }),
      project('y', 4, { path: '/opt/y' }),
      project('z', 5, { path: '/mnt/z' }),
    ])
    show(<GroupCreateButton />)
    await userEvent.click(screen.getByTestId('pjt-group-add-open'))
    expect(screen.getByTestId('pjt-group-folders')).toHaveTextContent('work 22')
    await userEvent.click(screen.getByTestId('pjt-group-folders-apply'))
    expect(sent).toEqual([['POST', '/api/project-groups', { name: 'work 2', project_ids: ['a', 'b'] }]])
  })

  it('まとめて選んで、ほかのグループへ入れる。返事を待たずに移った先へ出す', async () => {
    二つのグループ()
    show()
    act(() => toggleSelect('project', 'b'))
    await userEvent.click(screen.getByTestId('bulk-group'))
    await userEvent.click(screen.getAllByTestId('pjt-group-pick')[1])
    expect(sent).toEqual([
      [
        'PUT',
        '/api/projects/layout',
        { op: 'move', project_ids: ['b'], group_id: 'g2' },
      ],
    ])
    expect(sections().find((each) => each.key === 'g2')?.boxes).toEqual(['b'])
    act(() => upsertProjects([project('b', 1, { group_id: 'g2' })]))
    expect(sections().find((each) => each.key === 'g2')?.boxes).toEqual(['b'])
  })

  it('移すのを断られたら元へ戻し、理由を出す', async () => {
    二つのグループ()
    refusal = '並べ替えを保存できませんでした'
    show()
    act(() => toggleSelect('project', 'b'))
    await userEvent.click(screen.getByTestId('bulk-group'))
    await userEvent.click(screen.getAllByTestId('pjt-group-pick')[0])
    expect(await screen.findByTestId('project-order-error')).toBeInTheDocument()
    expect(sections().find((each) => each.key === 'ungrouped')?.boxes).toEqual(['b'])
  })

  it('帯の「上へ／下へ」は区切りの中で動く', async () => {
    applyProjectGroups([{ id: 'g1', name: '仕事', position: 0 }])
    applyProjectSnapshot([
      project('a', 0, { group_id: 'g1' }),
      project('b', 1),
      project('c', 2, { group_id: 'g1' }),
    ])
    show()
    act(() => toggleSelect('project', 'a'))
    expect(screen.getByTestId('bulk-move-back')).toBeDisabled()
    fireEvent.click(screen.getByTestId('bulk-move-forward'))
    await waitFor(() =>
      expect(sent).toEqual([
        ['PUT', '/api/projects/layout', { op: 'order', group_id: 'g1', project_ids: ['c', 'a'] }],
      ]),
    )
  })
})
