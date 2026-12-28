/**
 * PJT タブの列（`DESIGN.md` §63）：押す・閉じる・探して足す・出し入れする。
 * 裏のタブの中身が残るかは `PjtPages.test.tsx`。
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, useLocation, useNavigate, useParams } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Composer } from '@/components/Composer/Composer'
import { Sidebar } from '@/components/ProjectFiles/Sidebar'
import type { CardId, ProjectKind, SessionMeta } from '@/lib/protocol'
import {
  PJT_TABS_DOCK_QUERY,
  PJT_TABS_KEY,
  readPjtTabs,
  seenPaths,
  usePjtTabs,
} from '@/stores/pjtTabs'
import { applyProjectGroups, clearProjectGroups } from '@/stores/projectGroups'
import { applyProjectSnapshot, clearProjects } from '@/stores/projects'
import { forgetSectionCollapse } from '@/stores/sectionCollapse'
import { resetSeenSessions } from '@/stores/seenSessions'
import { applySessionSnapshot, clearSessions } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'
import { sessionMeta } from '@/test/sessionMeta'

import { PjtPages } from './PjtPages'
import { PjtTabStrip, PjtTabsToggle } from './PjtTabStrip'

let go: ReturnType<typeof useNavigate>
let at = ''
let wide = true

function Spy() {
  go = useNavigate()
  at = useLocation().pathname
  return null
}

function Page() {
  const { projectId = '' } = useParams()
  return (
    <div data-testid={`page-${projectId}`}>
      <Composer
        cardId={`card-${projectId}` as CardId}
        status={{ kind: 'waiting_input' }}
        host="local"
      />
    </div>
  )
}

const 置く = () =>
  render(
    <MemoryRouter>
      <Spy />
      <PjtTabsToggle />
      <PjtTabStrip />
      <PjtPages>
        <Route path="/" element={<p>中身</p>} />
        <Route path="/p/:host/:projectId" element={<Page />} />
      </PjtPages>
    </MemoryRouter>,
  )

const 開く = (path: string) => act(async () => void go(path))
const 三つ開く = async () => {
  登録('alpha', 'beta', 'gamma')
  置く()
  for (const name of ['alpha', 'beta', 'gamma']) await 開く(`/p/local/${name}`)
}
const 行 = (name: string) => screen.getByRole('button', { name })
const タブ = () => screen.queryAllByTestId('pjt-tab').map((one) => one.dataset.pjtKey?.split('\n')[1])
/** 画面を開いている行 */
const 開いている = () =>
  screen
    .queryAllByTestId('pjt-tab')
    .filter((one) => !one.hasAttribute('data-closed'))
    .map((one) => one.dataset.pjtKey?.split('\n')[1])
const タブの = (name: string) =>
  screen.getAllByTestId('pjt-tab').find((one) => one.dataset.pjtKey === `local\n${name}`)!
const 押す = (element: Element, init?: MouseEventInit) =>
  act(async () => void fireEvent.click(element, init))
const 閉じる = (name: string) => 押す(行(`${name} のタブを閉じる`))
const 添付する = (name: string) =>
  act(async () => {
    fireEvent.change(within(screen.getByTestId(`page-${name}`)).getByTestId('composer-file'), {
      target: { files: [new File([new Uint8Array(8)], 'a.png', { type: 'image/png' })] },
    })
  })

const 登録 = (...paths: (string | [string, ProjectKind])[]) =>
  act(() =>
    applyProjectSnapshot(
      paths.map((one, position) => {
        const [path, kind] = typeof one === 'string' ? [one, 'project' as const] : one
        return { id: path, host: 'local', path, kind, position, created_at: 0 }
      }),
    ),
  )

beforeEach(() => {
  clearSessions()
  clearProjects()
  clearProjectGroups()
  localStorage.clear()
  forgetSectionCollapse()
  // 最初の並びは作り済みにする（作る所は `pjtTabs.test.ts` と `PjtPages.test.tsx`）
  localStorage.setItem(PJT_TABS_KEY, JSON.stringify({ seeded: true }))
  resetSeenSessions()
  seenPaths.clear()
  usePjtTabs.setState({ ...readPjtTabs(), drawer: false })
  useWsStore.setState({ sendInput: vi.fn(() => true) } as never)
  wide = true
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === PJT_TABS_DOCK_QUERY && wide,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: vi.fn(() => 'blob:preview'),
    revokeObjectURL: vi.fn(),
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('列の中身', () => {
  it('タブが1枚も無くても「一覧」と「＋」が出て、一覧に居る間は「一覧」が選ばれている', async () => {
    置く()
    expect(screen.getByTestId('pjt-tabs-add')).toBeInTheDocument()
    expect(screen.getByTestId('pjt-tabs-home')).toHaveAttribute('aria-current', 'page')
    await 開く('/p/local/alpha')
    expect(screen.getByTestId('pjt-tabs-home')).not.toHaveAttribute('aria-current')
    expect(タブの('alpha')).toHaveAttribute('data-selected')
  })

  it('タブを押すとその PJT へ移る', async () => {
    await 三つ開く()
    await 押す(行('alpha'))
    expect(at).toBe('/p/local/alpha')
    expect(タブの('alpha')).toHaveAttribute('data-selected')
    expect(タブ()).toEqual(['alpha', 'beta', 'gamma'])
  })

  it('Ctrl を添えて押すと、移らずにブラウザの新しいタブで開く', async () => {
    const open = vi.fn()
    vi.stubGlobal('open', open)
    await 三つ開く()
    await 押す(行('alpha'), { ctrlKey: true })
    expect(open).toHaveBeenCalledWith('/p/local/alpha', '_blank', 'noopener')
    expect(at).toBe('/p/local/gamma')
  })

  it('同じ名前の PJT の番号は、名前とは別に置く（ぼかしで消えない）', async () => {
    登録('/a/note', '/b/note')
    置く()
    await 開く(`/p/local/${encodeURIComponent('/a/note')}`)
    const tab = タブの('/a/note')
    expect(tab.querySelector('.pjt-name')).toHaveTextContent(/^note$/)
    expect(tab.querySelector('.pjt-number')).toHaveTextContent(/^\(1\)$/)
  })

  it('同じパスの PJT が別の PC にもある時だけ、PC の名前を添える', async () => {
    act(() =>
      applyProjectSnapshot(
        ['pc-1', 'pc-2'].map((host, position) => ({
          id: host, host, path: '/dev/app', kind: 'project' as const, position, created_at: 0,
        })),
      ),
    )
    置く()
    await 開く(`/p/pc-1/${encodeURIComponent('/dev/app')}`)
    const 行の = () =>
      screen.getAllByTestId('pjt-tab').find((one) => one.dataset.pjtKey === 'pc-1\n/dev/app')!
    expect(行の()).toHaveTextContent('pc-1')
    act(() => clearProjects())
    expect(行の()).not.toHaveTextContent('pc-1')
  })

  it('裏の PJT の状態を、色の印と言葉で出す', async () => {
    await 三つ開く()
    const meta = (project: string, more: Partial<SessionMeta> = {}) =>
      sessionMeta(`card-${project}`, { project, ...more })
    act(() =>
      applySessionSnapshot([
        meta('alpha', { status: { kind: 'waiting_permission' } }),
        meta('beta'),
      ]),
    )
    expect(タブの('alpha')).toHaveAttribute('data-state', 'ask')
    expect(タブの('alpha')).toHaveTextContent('確認待ち')
    expect(タブの('beta')).toHaveAttribute('data-state', 'running')
    expect(within(タブの('beta')).getByText('動いている')).toBeInTheDocument()
    expect(タブの('gamma')).not.toHaveAttribute('data-state')
  })

  it('焦点のある間は ↑↓ で隣の行へ移り、Tab キーで入る行は1つ', async () => {
    await 三つ開く()
    const rows = () => [...screen.getByTestId('pjt-tabs').querySelectorAll('[data-pjt-row]')]
    const stops = () => rows().filter((row) => row.getAttribute('tabindex') === '0')
    expect(stops()).toEqual([行('gamma')])
    act(() => 行('gamma').focus())
    fireEvent.keyDown(行('gamma'), { key: 'ArrowUp' })
    expect(document.activeElement).toBe(行('beta'))
    expect(stops()).toEqual([行('beta')])
    fireEvent.keyDown(行('beta'), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(行('gamma'))
  })

  /** jsdom は `:focus-visible` を知らないので、焦点のある物を当てる */
  const 削除キー = async (name: string) => {
    const spy = vi.spyOn(Element.prototype, 'matches').mockImplementation(function (
      this: Element,
      selector: string,
    ) {
      return selector === ':focus-visible'
        ? this === document.activeElement
        : this.webkitMatchesSelector(selector)
    })
    await act(async () => void fireEvent.keyDown(行(name), { key: 'Delete' }))
    spy.mockRestore()
  }

  it('Delete で画面を閉じる。残る行では焦点もそのまま、消える行では次の行へ。Home と End で端へ', async () => {
    登録('alpha', 'beta')
    置く()
    for (const name of ['alpha', 'loose', 'zzz', 'beta']) await 開く(`/p/local/${name}`)
    await 押す(screen.getByRole('button', { name: '未登録のフォルダ' }))
    act(() => 行('alpha').focus())
    await 削除キー('alpha')
    expect(開いている()).toEqual(['beta', 'loose', 'zzz'])
    expect(document.activeElement).toBe(行('alpha'))
    await 削除キー('alpha')
    expect(document.activeElement).toBe(行('alpha'))

    act(() => 行('loose').focus())
    await 削除キー('loose')
    expect(タブ()).toEqual(['alpha', 'beta', 'zzz'])
    expect(document.activeElement).toBe(行('zzz'))

    fireEvent.keyDown(行('zzz'), { key: 'Home' })
    expect(document.activeElement).toBe(screen.getByTestId('pjt-tabs-home'))
    fireEvent.keyDown(screen.getByTestId('pjt-tabs-home'), { key: 'End' })
    expect(document.activeElement).toBe(行('zzz'))
  })

  it('指の長押しのあと離しても移らない。短く叩けば移る', async () => {
    await 三つ開く()
    vi.useFakeTimers()
    const 指 = { pointerType: 'touch', pointerId: 1, clientX: 0, clientY: 0, button: 0 }
    fireEvent.pointerDown(行('alpha'), 指)
    act(() => vi.advanceTimersByTime(500))
    expect(タブの('alpha')).toHaveAttribute('data-dragging')
    fireEvent.pointerUp(行('alpha'), 指)
    fireEvent.click(行('alpha'))
    expect(at).toBe('/p/local/gamma')

    fireEvent.pointerDown(行('alpha'), 指)
    fireEvent.pointerUp(行('alpha'), 指)
    await act(async () => void fireEvent.click(行('alpha')))
    expect(at).toBe('/p/local/alpha')
  })

  it('サイドバーが出ている間は、選んでいる1枚がその面の色へつながる', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<never>(() => {})))
    const nothing = () => {}
    const 画面 = (open: boolean) => (
      <MemoryRouter>
        <PjtTabStrip />
        {open && (
          <Sidebar
            host="local"
            project="/dev/alpha"
            loadExpanded={() => []}
            onExpandedChange={nothing}
            width={320}
            dragging={false}
            onPickFile={nothing}
            onClose={nothing}
            onGrab={nothing}
            onMove={nothing}
            onDrop={nothing}
          />
        )}
      </MemoryRouter>
    )
    const view = render(画面(true))
    expect(screen.getByTestId('pjt-tabs')).toHaveAttribute('data-next', 'raised')
    view.rerender(画面(false))
    expect(screen.getByTestId('pjt-tabs')).not.toHaveAttribute('data-next')
  })

  it('幅を引いている途中で列が消えても、文字を選べる状態へ戻り、幅を覚える', async () => {
    置く()
    const 縁 = screen.getByTestId('pjt-tabs-resizer')
    const 幅 = usePjtTabs.getState().width
    fireEvent.pointerDown(縁, { pointerId: 1, button: 0, clientX: 100 })
    fireEvent.pointerMove(縁, { pointerId: 1, clientX: 130 })
    expect(document.body.style.userSelect).toBe('none')
    expect(readPjtTabs().width).not.toBe(幅 + 30)

    await 押す(screen.getByTestId('pjt-tabs-toggle'))

    expect(screen.queryByTestId('pjt-tabs-resizer')).toBeNull()
    expect(document.body.style.userSelect).toBe('')
    expect(readPjtTabs().width).toBe(幅 + 30)
  })

  it('矢印キーで幅を変える', () => {
    置く()
    fireEvent.keyDown(screen.getByTestId('pjt-tabs-resizer'), { key: 'ArrowRight' })
    expect(readPjtTabs().width).toBe(216)
  })
})

describe('閉じる', () => {
  it('今のタブを閉じると下の隣へ、下が無ければ上へ、最後の1つなら一覧へ移る', async () => {
    await 三つ開く()
    await 押す(行('beta'))
    await 閉じる('beta')
    expect(at).toBe('/p/local/gamma')
    await 閉じる('gamma')
    expect(at).toBe('/p/local/alpha')
    await 閉じる('alpha')
    expect(at).toBe('/')
    expect(開いている()).toEqual([])
    // 閉じても、登録した PJT の行は残る
    expect(タブ()).toEqual(['alpha', 'beta', 'gamma'])
    expect(screen.queryByTestId('pjt-tab-close-ask')).toBeNull()
  })

  it('中ボタンでも閉じる。裏のタブを閉じても、今の画面は動かない', async () => {
    await 三つ開く()
    await act(async () => {
      fireEvent(行('alpha'), new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    })
    expect(開いている()).toEqual(['beta', 'gamma'])
    expect(タブ()).toEqual(['alpha', 'beta', 'gamma'])
    expect(at).toBe('/p/local/gamma')
  })

  it('裏のタブを閉じても、列の送った位置を選んでいる行へ戻さない', async () => {
    const reveal = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
    await 三つ開く()
    expect(reveal).toHaveBeenCalled()
    reveal.mockClear()
    await 閉じる('alpha')
    expect(reveal).not.toHaveBeenCalled()
    await 押す(行('beta'))
    expect(reveal).toHaveBeenCalledTimes(1)
    reveal.mockRestore()
  })

  it('添付を抱えたタブは、失うことを確かめてから閉じる', async () => {
    置く()
    await 開く('/p/local/alpha')
    await 添付する('alpha')
    await 開く('/p/local/beta')

    await 閉じる('alpha')
    expect(screen.getByTestId('pjt-tab-close-ask')).toHaveTextContent('添付')
    await 押す(screen.getByTestId('pjt-tab-close-cancel'))
    expect(タブ()).toEqual(['alpha', 'beta'])

    await 閉じる('alpha')
    await 押す(screen.getByTestId('pjt-tab-close-confirm'))
    expect(タブ()).toEqual(['beta'])
    expect(at).toBe('/p/local/beta')
  })
})

describe('＋ の窓', () => {
  const 開ける = async () => {
    await 押す(screen.getByTestId('pjt-tabs-add'))
    return screen.getByTestId('pjt-tabs-finder-input')
  }
  const 候補 = () => screen.queryAllByTestId('pjt-tabs-finder-item').map((one) => one.textContent)

  it('空の時は、まだタブに無い PJT を一覧の並び（PJT、次にハーネス）で出す', async () => {
    登録(['/h/.claude', 'harness'], '/dev/alpha', '/dev/beta', '/dev/Gamma')
    置く()
    await 開く(`/p/local/${encodeURIComponent('/dev/beta')}`)
    await 開ける()
    expect(候補()).toEqual(['alpha', 'Gamma', '.claude'])
  })

  it('打つと開いている物も出て、大文字小文字を分けない。無ければそう言う', async () => {
    登録('/dev/alpha', '/dev/Gamma')
    置く()
    await 開く(`/p/local/${encodeURIComponent('/dev/alpha')}`)
    const input = await 開ける()
    fireEvent.change(input, { target: { value: 'A' } })
    expect(候補()).toEqual(['alpha開いている', 'Gamma'])
    fireEvent.change(input, { target: { value: 'gamma' } })
    expect(候補()).toEqual(['Gamma'])
    fireEvent.change(input, { target: { value: 'zzz' } })
    expect(候補()).toEqual([])
    expect(screen.getByTestId('pjt-tabs-finder')).toHaveTextContent('見つかりません')
  })

  it('グループに入れた PJT が、入っていない PJT より先に出る（一覧と同じ順）', async () => {
    act(() => {
      applyProjectGroups([{ id: 'g1', name: '一', position: 0 }])
      applyProjectSnapshot([
        { id: '/h/.claude', host: 'local', path: '/h/.claude', kind: 'harness', position: 0, created_at: 0 },
        { id: '/dev/alpha', host: 'local', path: '/dev/alpha', kind: 'project', position: 1, created_at: 0 },
        { id: '/dev/beta', host: 'local', path: '/dev/beta', kind: 'project', group_id: 'g1', position: 2, created_at: 0 },
      ])
    })
    置く()
    await 開ける()
    expect(候補()).toEqual(['beta', 'alpha', '.claude'])
  })

  it('空の時に、どの PJT も開いてあれば、そう言う', async () => {
    登録('/dev/alpha')
    置く()
    await 開く(`/p/local/${encodeURIComponent('/dev/alpha')}`)
    await 開ける()
    expect(候補()).toEqual([])
    expect(screen.getByTestId('pjt-tabs-finder')).toHaveTextContent('全部開いています')
  })

  it('↑↓ と Enter で選ぶ。無いタブは足し、有るタブはそこへ移る', async () => {
    登録('/dev/alpha', '/dev/beta', '/dev/gamma')
    置く()
    let input = await 開ける()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    await act(async () => void fireEvent.keyDown(input, { key: 'Enter' }))
    expect(at).toBe(`/p/local/${encodeURIComponent('/dev/beta')}`)
    expect(screen.queryByTestId('pjt-tabs-finder')).toBeNull()

    await 開く(`/p/local/${encodeURIComponent('/dev/alpha')}`)
    input = await 開ける()
    fireEvent.change(input, { target: { value: 'beta' } })
    await act(async () => void fireEvent.keyDown(input, { key: 'Enter' }))
    expect(at).toBe(`/p/local/${encodeURIComponent('/dev/beta')}`)
    expect(開いている()).toEqual(['/dev/alpha', '/dev/beta'])
  })
})

describe('出し入れ', () => {
  const 切替 = () => screen.getByTestId('pjt-tabs-toggle')

  it('広い窓では隠して覚え、もう一度押すと戻る', async () => {
    置く()
    await 押す(切替())
    expect(screen.queryByTestId('pjt-tabs')).toBeNull()
    expect(readPjtTabs().hidden).toBe(true)
    await 押す(切替())
    expect(screen.getByTestId('pjt-tabs')).toBeInTheDocument()
    expect(readPjtTabs().hidden).toBe(false)
  })

  it('狭い窓では被せて出し、幕・Esc・行き先を選ぶことで閉じる。覚えた形は変えない', async () => {
    wide = false
    置く()
    await 開く('/p/local/alpha')
    const 出す = async () => {
      expect(screen.queryByTestId('pjt-tabs')).toBeNull()
      await 押す(切替())
      expect(screen.getByTestId('pjt-tabs')).toHaveAttribute('data-overlay')
      expect(screen.queryByTestId('pjt-tabs-resizer')).toBeNull()
    }

    await 出す()
    await 押す(screen.getByTestId('pjt-tabs-veil'))
    await 出す()
    await act(async () => void fireEvent.keyDown(window, { key: 'Escape' }))
    await 出す()
    await 押す(行('alpha'))
    await 出す()
    await 押す(screen.getByTestId('pjt-tabs-home'))
    expect(at).toBe('/')
    await 出す()
    await 押す(切替())
    expect(screen.queryByTestId('pjt-tabs')).toBeNull()
    expect(readPjtTabs().hidden).toBe(false)
  })
})

describe('全部の PJT と区切り', () => {
  /** 区切りごとの [見出し, 行のパス] */
  const 区切り = () =>
    screen
      .queryAllByTestId('pjt-col-section')
      .map((section) => [
        within(section).queryByTestId('pjt-col-group-name')?.textContent ?? '',
        within(section)
          .queryAllByTestId('pjt-tab')
          .map((one) => one.dataset.pjtKey!.split('\n')[1]),
      ])
  const 見出し = (name: string) =>
    screen.getAllByTestId('pjt-col-toggle').find((one) => one.textContent?.startsWith(name))!
  const グループ = (
    groups: [string, string][],
    projects: [string, { group?: string; kind?: ProjectKind }?][],
  ) =>
    act(() => {
      applyProjectGroups(groups.map(([id, name], position) => ({ id, name, position })))
      applyProjectSnapshot(
        projects.map(([path, more], position) => ({
          id: path,
          host: 'local',
          path,
          kind: more?.kind ?? 'project',
          group_id: more?.group,
          position,
          created_at: 0,
        })),
      )
    })
  it('登録した PJT は開いていなくても全部出て、開いていない行には ✕ が無い', async () => {
    登録('alpha', 'beta', 'gamma')
    置く()
    await 開く('/p/local/beta')
    expect(タブ()).toEqual(['alpha', 'beta', 'gamma'])
    expect(開いている()).toEqual(['beta'])
    expect(within(タブの('alpha')).queryByTestId('pjt-tab-close')).toBeNull()
    expect(within(タブの('beta')).getByTestId('pjt-tab-close')).toBeInTheDocument()
    await 押す(行('alpha'))
    expect(at).toBe('/p/local/alpha')
    expect(開いている()).toEqual(['alpha', 'beta'])
  })

  it('開いていない行の中ボタンは何もしない', async () => {
    登録('alpha', 'beta')
    置く()
    await 開く('/p/local/beta')
    await act(async () => {
      fireEvent(行('alpha'), new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    })
    expect(at).toBe('/p/local/beta')
    expect(開いている()).toEqual(['beta'])
  })

  it('Ctrl+Shift+↑↓ で、行は区切りの中を、見出しはグループどうしを動かし、焦点が付いていく', async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    // 先の試験が貯めたログの送信も、この `fetch` に来うる
    const 送った = () =>
      fetch.mock.calls
        .filter(([url]) => url === '/api/projects/layout')
        .map(([url, init]) => [url, JSON.parse(init!.body as string)])
    const 運ぶ = (element: Element, key: string) =>
      act(async () => void fireEvent.keyDown(element, { key, ctrlKey: true, shiftKey: true }))
    const g1: [string, string] = ['g1', '一']
    const g2: [string, string] = ['g2', '二']
    グループ([g1, g2], [['a', { group: 'g1' }], ['b', { group: 'g1' }], ['c', { group: 'g2' }], ['d']])
    置く()

    act(() => 行('b').focus())
    await 運ぶ(行('b'), 'ArrowDown')
    expect(送った()).toEqual([])
    await 運ぶ(行('b'), 'ArrowUp')
    expect(送った()).toEqual([
      [
        '/api/projects/layout',
        { op: 'order', group_id: 'g1', project_ids: ['b', 'a'] },
      ],
    ])
    グループ([g1, g2], [['b', { group: 'g1' }], ['a', { group: 'g1' }], ['c', { group: 'g2' }], ['d']])
    expect(区切り()[0]).toEqual(['一', ['b', 'a']])
    expect(document.activeElement).toBe(行('b'))

    fetch.mockClear()
    const 頭 = (name: string) => screen.getByRole('button', { name })
    act(() => 頭('グループなし').focus())
    await 運ぶ(頭('グループなし'), 'ArrowUp')
    expect(送った()).toEqual([])
    act(() => 頭('二').focus())
    await 運ぶ(頭('二'), 'ArrowUp')
    expect(送った()).toEqual([
      [
        '/api/projects/layout',
        { op: 'groups', group_ids: ['g2', 'g1'] },
      ],
    ])
    グループ([g2, g1], [['b', { group: 'g1' }], ['a', { group: 'g1' }], ['c', { group: 'g2' }], ['d']])
    expect(区切り()[0]).toEqual(['二', ['c']])
    expect(document.activeElement).toBe(頭('二'))
  })

  it('グループ → グループなし → ハーネス → 未登録のフォルダの順で、最後だけ畳んである', async () => {
    グループ(
      [
        ['g1', '一'],
        ['g2', '二'],
      ],
      [
        ['a'],
        ['b', { group: 'g2' }],
        ['c', { group: 'g1' }],
        ['h', { kind: 'harness' }],
      ],
    )
    置く()
    await 開く('/p/local/zzz')
    await 開く('/p/local/a')
    expect(区切り()).toEqual([
      ['一', ['c']],
      ['二', ['b']],
      ['グループなし', ['a']],
      ['ハーネス', ['h']],
      ['未登録のフォルダ', []],
    ])
    await 押す(見出し('未登録のフォルダ'))
    expect(区切り().at(-1)).toEqual(['未登録のフォルダ', ['zzz']])
  })

  it('グループが無ければ「グループなし」の見出しは出さない', async () => {
    登録('a', 'b')
    置く()
    await 開く('/p/local/a')
    expect(区切り()).toEqual([['', ['a', 'b']]])
  })

  it('未登録のフォルダは、開いていなくてもセッションがあれば出る', async () => {
    登録('a')
    置く()
    act(() => applySessionSnapshot([sessionMeta('card-x', { project: 'loose' })]))
    await 押す(見出し('未登録のフォルダ'))
    expect(区切り().at(-1)).toEqual(['未登録のフォルダ', ['loose']])
  })

  it('畳んだ区切りは行を作らない。選んでいる行だけは残す', async () => {
    グループ([['g1', '一']], [['a', { group: 'g1' }], ['b', { group: 'g1' }], ['c']])
    置く()
    await 開く('/p/local/c')
    await 押す(見出し('一'))
    expect(見出し('一')).toHaveAttribute('aria-expanded', 'false')
    expect(タブ()).toEqual(['c'])
    await 開く('/p/local/b')
    expect(区切り()[0]).toEqual(['一', ['b']])
  })

  it('閉じた後は、見えている順で下の開いている PJT へ。畳んだ中の行は飛ばす', async () => {
    グループ([['g1', '一']], [['a', { group: 'g1' }], ['b'], ['c'], ['d']])
    置く()
    for (const name of ['a', 'd', 'b']) await 開く(`/p/local/${name}`)
    await 閉じる('b')
    expect(at).toBe('/p/local/d')
    await 押す(見出し('一'))
    await 閉じる('d')
    // 上の a は畳んだ中なので、移る先が無い
    expect(at).toBe('/')
  })

  const 運ぶ = (element: Element, key: string) =>
    act(async () => void fireEvent.keyDown(element, { key, ctrlKey: true, shiftKey: true }))
  /** 並びの口を偽って、送った中身を順に返す */
  const 並びの口 = (status = 204) => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(status === 204 ? null : '断り', { status }))
    vi.stubGlobal('fetch', fetch)
    return () =>
      fetch.mock.calls
        .filter(([url]) => url === '/api/projects/layout')
        .map(([, init]) => JSON.parse(init!.body as string))
  }
  const 三行 = (...order: string[]) =>
    グループ([['g1', '一']], order.map((path) => [path, { group: 'g1' }]))

  it('知らせが届く前に2回押すと2つ分動いた並びを送り、焦点は1つずつ届いても付いていく', async () => {
    const 送った = 並びの口()
    三行('a', 'b', 'c')
    置く()
    act(() => 行('c').focus())
    await 運ぶ(行('c'), 'ArrowUp')
    await 運ぶ(行('c'), 'ArrowUp')
    await vi.waitFor(() =>
      expect(送った().map((body) => body.project_ids)).toEqual([
        ['a', 'c', 'b'],
        ['c', 'a', 'b'],
      ]),
    )
    三行('a', 'c', 'b')
    expect(document.activeElement).toBe(行('c'))
    act(() => 行('c').blur())
    三行('c', 'a', 'b')
    expect(document.activeElement).toBe(行('c'))
  })

  it('グループの見出しも、知らせが届く前に2回押すと2つ分動いた並びを送る', async () => {
    const 送った = 並びの口()
    const 三組 = () =>
      グループ(
        [['g1', '一'], ['g2', '二'], ['g3', '三']],
        [['a', { group: 'g1' }], ['b', { group: 'g2' }], ['c', { group: 'g3' }]],
      )
    三組()
    置く()
    const 頭 = () => screen.getByRole('button', { name: '三' })
    act(() => 頭().focus())
    await 運ぶ(頭(), 'ArrowUp')
    await 運ぶ(頭(), 'ArrowUp')
    await vi.waitFor(() =>
      expect(送った().map((body) => body.group_ids)).toEqual([
        ['g1', 'g3', 'g2'],
        ['g3', 'g1', 'g2'],
      ]),
    )
  })

  it('届いた並びを別の道で元へ戻された後は、戻った並びから1歩動かす', async () => {
    const 送った = 並びの口()
    三行('a', 'b', 'c')
    置く()
    act(() => 行('c').focus())
    await 運ぶ(行('c'), 'ArrowUp')
    三行('a', 'c', 'b')
    三行('a', 'b', 'c')
    await 運ぶ(行('b'), 'ArrowUp')
    await vi.waitFor(() =>
      expect(送った().map((body) => body.project_ids)).toEqual([
        ['a', 'c', 'b'],
        ['b', 'a', 'c'],
      ]),
    )
  })

  it('動かした後に外へ移した焦点は、並びが届いても奪わない', async () => {
    並びの口()
    三行('a', 'b')
    置く()
    const outside = document.body.appendChild(document.createElement('input'))
    act(() => 行('b').focus())
    await 運ぶ(行('b'), 'ArrowUp')
    act(() => outside.focus())
    三行('b', 'a')
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  it('断られた後は、無関係な並びの変更で焦点が動かない', async () => {
    const 送った = 並びの口(409)
    三行('a', 'b', 'c')
    置く()
    act(() => 行('b').focus())
    await 運ぶ(行('b'), 'ArrowUp')
    await vi.waitFor(() => expect(送った()).toHaveLength(1))
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    act(() => 行('c').focus())
    三行('a', 'c', 'b')
    expect(document.activeElement).toBe(行('c'))
  })

  it('↑↓ は見出しにも止まり、←→ で畳んで開く', async () => {
    グループ([['g1', '一']], [['a', { group: 'g1' }], ['b']])
    置く()
    await 開く('/p/local/b')
    act(() => 行('b').focus())
    fireEvent.keyDown(行('b'), { key: 'ArrowUp' })
    expect(document.activeElement).toBe(見出し('グループなし'))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(行('a'))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(見出し('一'))
    expect(見出し('一')).toHaveAttribute('tabindex', '0')
    fireEvent.keyDown(見出し('一'), { key: 'ArrowLeft' })
    expect(見出し('一')).toHaveAttribute('aria-expanded', 'false')
    fireEvent.keyDown(見出し('一'), { key: 'ArrowRight' })
    expect(見出し('一')).toHaveAttribute('aria-expanded', 'true')
  })
})
