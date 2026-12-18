/**
 * PJT を追加する入口（設計§13。テスト計画 フェーズ4「一覧」）。
 *
 * ここが起動の唯一の入口になったので、**押せない・選べない状態が残ると
 * セッションを1本も起こせなくなる**。
 */

import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectAdd } from '@/components/ProjectAdd/ProjectAdd'
import type { ProjectView, SessionMeta } from '@/lib/protocol'
import { applyProjectSnapshot, clearProjects } from '@/stores/projects'
import { applySessionSnapshot, clearSessions } from '@/stores/sessions'
import { settingsFixture } from '@/test/fixtures'
import { useSettingsStore } from '@/stores/settings'

/** `/api/hosts/{host}/dir` の応答。**着いた先は必ず返す**（設計§26-2） */
function listing(path: string, names: string[], truncated = false) {
  return {
    path,
    entries: names.map((name) => ({
      name,
      kind: 'dir' as const,
      is_project: name === 'app',
    })),
    truncated,
  }
}

let dirCalls: string[] = []
/** `/dir/search`（PC 全体からの名前探し）へ飛んだ問い合わせ */
let searchCalls: string[] = []
/** 枠を足すときにサーバへ渡した中身。**宛先が落ちていないか**をここで見る */
let posted: { host: string; path: string } | null = null

beforeEach(() => {
  clearProjects()
  clearSessions()
  dirCalls = []
  searchCalls = []
  posted = null
  useSettingsStore.setState({
    settings: settingsFixture(),
    loading: false,
    lastError: null,
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/dir/search')) {
        searchCalls.push(url)
        return new Response(JSON.stringify({ hits: [], truncated: false }), { status: 200 })
      }
      if (url.startsWith('/api/hosts/')) {
        dirCalls.push(url)
        const asked = new URL(url, 'http://x').searchParams.get('path')
        // 省略＝ホーム。PC 側が解決した結果が返る、という形をそのまま真似る
        const at = asked ?? '/home/me'
        return new Response(
          JSON.stringify(listing(at, at === '/home/me' ? ['dev'] : ['app'])),
          { status: 200 },
        )
      }
      if (url === '/api/projects' && init?.method === 'POST') {
        posted = JSON.parse(String(init.body)) as { host: string; path: string }
        return new Response(
          JSON.stringify({
            project: { id: 'p1', host: 'local', path: '/x', created_at: 1, position: 0 },
            spawned: false,
          }),
          { status: 200 },
        )
      }
      return new Response('[]', { status: 200 })
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function openSheet() {
  render(<ProjectAdd disabled={false} />)
  await userEvent.click(screen.getByTestId('project-add-open'))
  return screen.getByTestId('project-add-sheet')
}

describe('PJT を追加', () => {
  it('押すまでシートは出ない', async () => {
    render(<ProjectAdd disabled={false} />)
    expect(screen.queryByTestId('project-add-sheet')).toBeNull()
  })

  it('打ち込む道で足せる', async () => {
    const sheet = await openSheet()
    await userEvent.type(
      within(sheet).getByTestId('project-add-path'),
      '/dev/app',
    )
    await userEvent.click(within(sheet).getByTestId('project-add-submit'))

    await waitFor(() => {
      const posted = vi
        .mocked(fetch)
        .mock.calls.find(([, init]) => (init as RequestInit)?.method === 'POST')
      expect(posted).toBeDefined()
    })
  })

  it('名前の一部で探せて、曖昧でも当たる（要望71）', async () => {
    applyProjectSnapshot([
      {
        id: 'p1',
        host: 'local',
        path: '/home/me/dev/Test_TTS-STT',
        created_at: 1,
        position: 0,
        kind: 'project',
      },
    ])
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    await userEvent.type(within(sheet).getByTestId('project-add-path'), 'tts')

    const rows = await within(sheet).findAllByTestId('project-add-result')
    const hit = rows.find((row) => row.textContent?.includes('Test_TTS-STT'))
    expect(hit).toBeDefined()
    expect(hit).toHaveAttribute('data-added', 'true')

    await userEvent.click(hit!)
    // 押すと、その場所へ移って確定の相手になる
    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toHaveAttribute(
        'data-path',
        '/home/me/dev/Test_TTS-STT',
      ),
    )
    expect(within(sheet).getByTestId('project-add-target')).toHaveTextContent(
      '/home/me/dev/Test_TTS-STT',
    )
  })

  it('検索の先頭を Enter で選べる（要望71）', async () => {
    applyProjectSnapshot([
      {
        id: 'p1',
        host: 'local',
        path: '/home/me/dev/Work/Mitanikogyo/route-optimization',
        created_at: 1,
        position: 0,
        kind: 'project',
      },
    ])
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    const input = within(sheet).getByTestId('project-add-path')
    await userEvent.type(input, 'route')
    await within(sheet).findAllByTestId('project-add-result')
    await userEvent.keyboard('{Enter}')

    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toHaveAttribute(
        'data-path',
        '/home/me/dev/Work/Mitanikogyo/route-optimization',
      ),
    )
  })

  it('場所の形を打ち込めば、その場所を開く行が先頭に出る（従来の道・要望71）', async () => {
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    await userEvent.type(within(sheet).getByTestId('project-add-path'), '/home/me/dev')
    const rows = await within(sheet).findAllByTestId('project-add-result')
    expect(rows[0]).toHaveAttribute('data-literal', 'true')

    await userEvent.keyboard('{Enter}')
    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toHaveAttribute(
        'data-path',
        '/home/me/dev',
      ),
    )
  })

  it('辿る道で足せる（着いた先が確定の相手になる）', async () => {
    const sheet = await openSheet()
    // 開いた時点でホームへ着いている（省略して問うている）
    await screen.findByTestId('folder-browser')
    expect(dirCalls[0]).not.toContain('path=')

    await userEvent.click(await screen.findByTestId('folder-entry'))
    await waitFor(() =>
      expect(within(sheet).getByTestId('project-add-target')).toHaveTextContent(
        '/home/me/dev',
      ),
    )
    expect(within(sheet).getByTestId('project-add-submit')).toBeEnabled()
  })

  it('1画面に1階層で、パンくずで上へ戻れる', async () => {
    await openSheet()
    await screen.findByTestId('folder-browser')
    // いま居る階層のぶんだけが出ている（木は展開しない）
    expect(screen.getAllByTestId('folder-entry')).toHaveLength(1)

    await userEvent.click(screen.getByTestId('folder-entry'))
    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toHaveAttribute(
        'data-path',
        '/home/me/dev',
      ),
    )

    expect(screen.getByTestId('folder-crumbs').textContent).toBe('/home/me/dev')
    const crumbs = screen.getAllByTestId('folder-crumb')
    await userEvent.click(crumbs[1])
    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toHaveAttribute(
        'data-path',
        '/home',
      ),
    )
  })

  it('最近使った場所が並び、追加済みが分かる', () => {
    const frames: ProjectView[] = [
      { id: 'p1', host: 'local', path: '/dev/already', created_at: 1, position: 0, kind: 'project' },
    ]
    applyProjectSnapshot(frames)
    render(<ProjectAdd disabled={false} />)
    void userEvent.click(screen.getByTestId('project-add-open'))

    return waitFor(() => {
      const items = screen.getAllByTestId('project-add-recent-item')
      expect(items).toHaveLength(1)
      expect(items[0]).toHaveAttribute('data-added', 'true')
      expect(items[0]).toHaveTextContent('追加済み')
    })
  })

  it('最近使った場所を押すと、そこへ移動して戻らない', async () => {
    // **回帰テスト。** 直す前は「一瞬だけ移動して元へ戻る」——辿り直す効果が
    // 変わる前の値を掴んでいたため、古い場所を引き直して上書きしていた
    applyProjectSnapshot([
      { id: 'p1', host: 'local', path: '/dev/already', created_at: 1, position: 0, kind: 'project' },
    ])
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    await userEvent.click(within(sheet).getByTestId('project-add-recent-item'))

    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toHaveAttribute(
        'data-path',
        '/dev/already',
      ),
    )
    // 押しただけで確定の相手になる（辿り着くのを待たせない）
    expect(within(sheet).getByTestId('project-add-target')).toHaveTextContent(
      '/dev/already',
    )

    // **戻らないこと。** 直す前はここで元の場所へ戻っていた
    await new Promise((done) => setTimeout(done, 50))
    expect(screen.getByTestId('folder-browser')).toHaveAttribute(
      'data-path',
      '/dev/already',
    )
  })

  it('同じ行をもう一度押しても、そこへ戻れる', async () => {
    applyProjectSnapshot([
      { id: 'p1', host: 'local', path: '/dev/already', created_at: 1, position: 0, kind: 'project' },
    ])
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    const row = within(sheet).getByTestId('project-add-recent-item')
    await userEvent.click(row)
    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toHaveAttribute(
        'data-path',
        '/dev/already',
      ),
    )

    // 掘ってから、同じ行をもう一度押す
    await userEvent.click(screen.getAllByTestId('folder-entry')[0])
    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toHaveAttribute(
        'data-path',
        '/dev/already/app',
      ),
    )

    await userEvent.click(row)
    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toHaveAttribute(
        'data-path',
        '/dev/already',
      ),
    )
  })

  it('フォルダ行から絶対パスをコピーできる', async () => {
    // 追加のシートには基準になる PJT がまだ無いので、**絶対パス**を取る
    const written: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async (text: string) => void written.push(text)) },
    })

    await openSheet()
    const copy = (await screen.findAllByTestId('folder-copy'))[0]
    await userEvent.click(copy)

    expect(written).toEqual(['/home/me/dev/'])
    // 押しても階層は動かない（開く的と分かれている）
    expect(screen.getByTestId('folder-browser')).toHaveAttribute(
      'data-path',
      '/home/me',
    )
  })

  it('写せない環境では、ここでも値を選べる形で出す', async () => {
    // **行・メニュー・コピーは `parts.tsx` を共有するので、片方だけ直る形が作れない**（設計§5）。
    // 部品ごとの側は `FolderBrowser.test.tsx`（追加シート）と `FolderTree.test.tsx`（サイドバー）が見ているので、ここは
    // **配線が生きていること**を1本で確かめる
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    })

    await openSheet()
    await userEvent.click((await screen.findAllByTestId('folder-copy'))[0])

    await waitFor(() =>
      expect(screen.getByTestId('folder-copy-fallback')).toHaveTextContent(
        '/home/me/dev/',
      ),
    )
  })

  it('PC が2台以上のときは選択が出て、既定が選ばれていない', async () => {
    useSettingsStore.setState({
      settings: settingsFixture({
        agents: [
          { id: 'a1', name: 'ノート', connected: true, last_seen_at: null, version: null },
          { id: 'a2', name: 'デスクトップ', connected: true, last_seen_at: null, version: null },
        ],
      }),
      loading: false,
      lastError: null,
    })
    const sheet = await openSheet()

    const picker = within(sheet).getByTestId('project-add-host') as HTMLSelectElement
    // **既定を作らない。** 勝手に1台目を選ぶと、意図しない PC を辿ることになる
    expect(picker.value).toBe('')
    // 選ぶまでは辿る先も決まらない
    expect(screen.queryByTestId('folder-browser')).toBeNull()
    await userEvent.type(within(sheet).getByTestId('project-add-path'), '/dev/app')
    expect(within(sheet).getByTestId('project-add-submit')).toBeDisabled()

    await userEvent.selectOptions(picker, 'a2')
    expect(within(sheet).getByTestId('project-add-submit')).toBeEnabled()
  })

  it('ローカルモード（PC が0台）では選択そのものを出さない', async () => {
    // `settingsFixture()` の `agents` は空＝ローカルモード
    const sheet = await openSheet()
    expect(within(sheet).queryByTestId('project-add-host')).toBeNull()
    // 辿る先はローカルとして決まっている
    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toBeInTheDocument(),
    )
  })

  it('登録が1台のときも選択は出さず、その PC を相手にする', async () => {
    useSettingsStore.setState({
      settings: settingsFixture({
        agents: [
          { id: 'a1', name: 'ノート', connected: true, last_seen_at: null, version: null },
        ],
      }),
      loading: false,
      lastError: null,
    })
    const sheet = await openSheet()

    expect(within(sheet).queryByTestId('project-add-host')).toBeNull()
    await waitFor(() => expect(dirCalls.length).toBeGreaterThan(0))
    // **`local` へ落ちないこと。** サーバモードに「ローカル」という単位は無い
    expect(dirCalls[0]).toContain('/api/hosts/a1/dir')
  })

  it('登録1台が寝ていても、その PC の枠を足せる', async () => {
    // 繋がっている PC だけを候補にしていたころは、ここで宛先が `local` へ落ちて
    // **一覧に出るが何もできない枠**ができていた（設計§17・§29）
    useSettingsStore.setState({
      settings: settingsFixture({
        agents: [
          { id: 'a1', name: 'ノート', connected: false, last_seen_at: null, version: null },
        ],
      }),
      loading: false,
      lastError: null,
    })
    const sheet = await openSheet()

    // 辿る道は塞がるが、打ち込む道は残る
    expect(within(sheet).getByTestId('project-add-asleep')).toBeInTheDocument()
    expect(screen.queryByTestId('folder-browser')).toBeNull()
    expect(dirCalls, '寝ている PC へは問い合わせないこと').toHaveLength(0)

    // 名前を打っても、寝ている PC へは名前探しを聞かない
    await userEvent.type(within(sheet).getByTestId('project-add-path'), 'mix')
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(searchCalls, '寝ている PC へは名前探しも聞かないこと').toHaveLength(0)
    await userEvent.clear(within(sheet).getByTestId('project-add-path'))

    await userEvent.type(within(sheet).getByTestId('project-add-path'), '/dev/app')
    await userEvent.click(within(sheet).getByTestId('project-add-submit'))

    await waitFor(() => expect(posted).not.toBeNull())
    expect(posted).toEqual({ host: 'a1', path: '/dev/app' })
  })

  it('寝ている PC も選択肢に並び、寝ていると分かる', async () => {
    useSettingsStore.setState({
      settings: settingsFixture({
        agents: [
          { id: 'a1', name: 'ノート', connected: true, last_seen_at: null, version: null },
          { id: 'a2', name: 'デスクトップ', connected: false, last_seen_at: null, version: null },
        ],
      }),
      loading: false,
      lastError: null,
    })
    const sheet = await openSheet()

    const picker = within(sheet).getByTestId('project-add-host') as HTMLSelectElement
    const labels = Array.from(picker.options).map((option) => option.textContent)
    expect(labels).toContain('ノート')
    expect(labels).toContain('デスクトップ（寝ています）')
  })

  it('検索が0件なら、いま開いている場所を登録しない（レビューで指摘）', async () => {
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')
    // 開いた時点ではホームが確定先になっている
    await waitFor(() =>
      expect(within(sheet).getByTestId('project-add-target')).toHaveTextContent('/home/me'),
    )

    await userEvent.type(within(sheet).getByTestId('project-add-path'), 'zzz')
    expect(await within(sheet).findByTestId('project-add-search-empty')).toBeInTheDocument()
    // **検索した場所ではなくホームを登録してしまう**ので、押せなくする
    expect(within(sheet).getByTestId('project-add-submit')).toBeDisabled()
  })

  it('選んでいる PC の履歴だけを候補にする（レビューで指摘）', async () => {
    useSettingsStore.setState({
      settings: settingsFixture({
        agents: [
          { id: 'a1', name: 'ノート', connected: true, last_seen_at: null, version: null },
          { id: 'a2', name: 'デスクトップ', connected: true, last_seen_at: null, version: null },
        ],
      }),
      loading: false,
      lastError: null,
    })
    applySessionSnapshot([
      sessionMeta('c1', '/home/a1-only/project', 'a1'),
      sessionMeta('c2', '/home/a2/project', 'a2'),
    ])
    const sheet = await openSheet()
    const picker = within(sheet).getByTestId('project-add-host') as HTMLSelectElement
    await userEvent.selectOptions(picker, 'a2')
    await screen.findByTestId('folder-browser')

    await userEvent.type(within(sheet).getByTestId('project-add-path'), 'a1-only')
    const rows = within(sheet).queryAllByTestId('project-add-result')
    // 別の PC でしか使っていないパスを、選んでいる PC の宛先で登録してしまうのを防ぐ。
    // **行の文字（名前＋親）で探さない**——順が逆で、漏れていても合格する（レビュー2回目）
    expect(rows.some((row) => row.getAttribute('data-path') === '/home/a1-only/project')).toBe(false)
  })

  it('ハーネスに登録したフォルダは、PJT の検索結果に出さない（レビューで指摘）', async () => {
    applyProjectSnapshot([
      {
        id: 'h1',
        host: 'local',
        path: '/home/me/.claude',
        created_at: 1,
        position: 0,
        kind: 'harness',
      },
    ])
    applySessionSnapshot([sessionMeta('c1', '/home/me/.claude')])
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    await userEvent.type(within(sheet).getByTestId('project-add-path'), 'claude')
    // 出すと、既にあるハーネスの枠が PJT へ移ってしまう
    await waitFor(() => expect(within(sheet).getByTestId('project-add-search-empty')).toBeInTheDocument())
    expect(within(sheet).queryAllByTestId('project-add-result')).toHaveLength(0)
  })

  it('ファイルへのリンクは、検索結果に出さない（レビューで指摘）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/hosts/')) {
          const asked = new URL(url, 'http://x').searchParams.get('path')
          const at = asked ?? '/home/me'
          return new Response(
            JSON.stringify({
              path: at,
              entries:
                asked === null
                  ? [
                      { name: 'link-to-file', kind: 'symlink', is_project: false },
                      { name: 'dev', kind: 'dir', is_project: false },
                    ]
                  : [],
              truncated: false,
            }),
            { status: 200 },
          )
        }
        return new Response('[]', { status: 200 })
      }),
    )
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    await userEvent.type(within(sheet).getByTestId('project-add-path'), 'link')
    // 一覧でも押せないリンクを、検索からだけ選べる形にしない
    expect(within(sheet).queryAllByTestId('project-add-result')).toHaveLength(0)
  })

  it('遅れて届いたホームの一覧が、選んだ場所を上書きしない（レビューで指摘）', async () => {
    let releaseHome: (() => void) | null = null
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/hosts/')) {
          const asked = new URL(url, 'http://x').searchParams.get('path')
          if (asked === null) {
            // ホームの答えを、選んだあとまで遅らせる
            await new Promise<void>((resolve) => {
              releaseHome = resolve
            })
          }
          const at = asked ?? '/home/me'
          return new Response(JSON.stringify(listing(at, asked === null ? ['dev'] : ['app'])), {
            status: 200,
          })
        }
        return new Response('[]', { status: 200 })
      }),
    )
    applyProjectSnapshot([
      {
        id: 'p1',
        host: 'local',
        path: '/picked',
        created_at: 1,
        position: 0,
        kind: 'project',
      },
    ])
    const sheet = await openSheet()
    await userEvent.click(within(sheet).getByTestId('project-add-recent-item'))
    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toHaveAttribute('data-path', '/picked'),
    )

    // 選んだあとに、遅れていたホームの答えを返す
    expect(releaseHome).not.toBeNull()
    releaseHome!()
    await new Promise((done) => setTimeout(done, 50))

    // 一覧も登録先も、選んだ場所のまま
    expect(screen.getByTestId('folder-browser')).toHaveAttribute('data-path', '/picked')
    expect(within(sheet).getByTestId('project-add-target')).toHaveTextContent('/picked')
  })

  it('ハーネスに登録したフォルダの親も、検索結果に出さない（レビュー2回目で指摘）', async () => {
    applyProjectSnapshot([
      {
        id: 'h1',
        host: 'local',
        path: '/home/me/.claude',
        created_at: 1,
        position: 0,
        kind: 'harness',
      },
    ])
    // ハーネスの**子**を材料にすると、親（.claude 自身）が祖先として候補に戻っていた
    applySessionSnapshot([sessionMeta('c1', '/home/me/.claude/skills/x')])
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    await userEvent.type(within(sheet).getByTestId('project-add-path'), 'claude')
    const rows = within(sheet).queryAllByTestId('project-add-result')
    expect(rows.some((row) => row.getAttribute('data-path') === '/home/me/.claude')).toBe(false)
  })

  it('検索中に下の一覧を辿ったら、探す字を片付けて表示中のフォルダを登録する（レビュー2回目で指摘）', async () => {
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')
    await waitFor(() =>
      expect(within(sheet).getByTestId('project-add-target')).toHaveTextContent('/home/me'),
    )

    await userEvent.type(within(sheet).getByTestId('project-add-path'), 'dev')
    const results = await within(sheet).findAllByTestId('project-add-result')
    expect(results.some((row) => row.getAttribute('data-path') === '/home/me/dev')).toBe(true)

    // 検索の結果ではなく、**下の一覧の行**を押して辿る
    await userEvent.click(screen.getAllByTestId('folder-entry')[0])
    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toHaveAttribute('data-path', '/home/me/dev'),
    )
    // 探す字は片付き、確定先は表示中のフォルダになる
    expect(within(sheet).getByTestId('project-add-path')).toHaveValue('')
    expect(within(sheet).getByTestId('project-add-target')).toHaveTextContent('/home/me/dev')
  })

  it('↓で選んだ候補を、追加ボタンも同じ相手にする（レビュー2回目で指摘）', async () => {
    applyProjectSnapshot([
      {
        id: 'p1',
        host: 'local',
        path: '/home/me/alpha',
        created_at: 1,
        position: 0,
        kind: 'project',
      },
    ])
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    await userEvent.type(within(sheet).getByTestId('project-add-path'), '/home/me/al')
    const rows = await within(sheet).findAllByTestId('project-add-result')
    // 先頭は打った字そのもの（場所として開く行）
    expect(rows[0]).toHaveAttribute('data-path', '/home/me/al')
    await userEvent.keyboard('{ArrowDown}')

    // 選んだ行・画面下の宛先・送信内容がそろう
    const selected = rows.find((row) => row.getAttribute('aria-selected') === 'true')
    expect(selected).toHaveAttribute('data-path', '/home/me/alpha')
    expect(within(sheet).getByTestId('project-add-target')).toHaveTextContent('/home/me/alpha')

    await userEvent.click(within(sheet).getByTestId('project-add-submit'))
    await waitFor(() => expect(posted).not.toBeNull())
    expect(posted).toEqual({ host: 'local', path: '/home/me/alpha' })
  })

  it('先頭の / が抜けたパスも、当たりが無ければそのまま開ける（レビュー2回目で指摘）', async () => {
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    await userEvent.type(
      within(sheet).getByTestId('project-add-path'),
      'home/example/new/project',
    )
    const rows = await within(sheet).findAllByTestId('project-add-result')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toHaveAttribute('data-literal', 'true')
    expect(within(sheet).getByTestId('project-add-target')).toHaveTextContent(
      'home/example/new/project',
    )

    await userEvent.click(within(sheet).getByTestId('project-add-submit'))
    await waitFor(() => expect(posted).not.toBeNull())
    expect(posted!.path).toBe('home/example/new/project')
  })

  it('ハーネスの設定フォルダは、正規化した先が同じなら PJT として足さない（レビュー2回目で指摘）', async () => {
    applyProjectSnapshot([
      {
        id: 'h1',
        host: 'local',
        path: '/home/me/.claude',
        created_at: 1,
        position: 0,
        kind: 'harness',
      },
    ])
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/hosts/')) {
          const asked = new URL(url, 'http://x').searchParams.get('path')
          const at = (asked ?? '/home/me').replace(/\/+$/, '') || '/'
          return new Response(JSON.stringify(listing(at, at === '/home/me' ? ['dev'] : ['app'])), {
            status: 200,
          })
        }
        return new Response('[]', { status: 200 })
      }),
    )
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    // 末尾の区切りを付けても、PC 側の正規化で同じフォルダになる
    await userEvent.type(within(sheet).getByTestId('project-add-path'), '/home/me/.claude/')
    await userEvent.click(within(sheet).getByTestId('project-add-submit'))

    await waitFor(() =>
      expect(within(sheet).getByTestId('project-add-error')).toHaveTextContent('設定フォルダ'),
    )
    expect(posted).toBeNull()
  })

  it('一覧を押したら、到着を待たずに古い検索と確定先を捨てる（レビュー3回目で指摘）', async () => {
    let releaseDev: (() => void) | null = null
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/hosts/')) {
          const asked = new URL(url, 'http://x').searchParams.get('path')
          if (asked === '/home/me/dev') {
            await new Promise<void>((resolve) => {
              releaseDev = resolve
            })
          }
          const at = asked ?? '/home/me'
          return new Response(JSON.stringify(listing(at, at === '/home/me' ? ['dev'] : ['app'])), {
            status: 200,
          })
        }
        return new Response('[]', { status: 200 })
      }),
    )
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')
    await waitFor(() =>
      expect(within(sheet).getByTestId('project-add-target')).toHaveTextContent('/home/me'),
    )

    await userEvent.type(within(sheet).getByTestId('project-add-path'), 'dev')
    await within(sheet).findAllByTestId('project-add-result')
    await userEvent.click(screen.getAllByTestId('folder-entry')[0])

    // 到着前でも、古い検索は消え、古い確定先では押せない
    await waitFor(() => expect(within(sheet).getByTestId('project-add-path')).toHaveValue(''))
    expect(within(sheet).getByTestId('project-add-submit')).toBeDisabled()

    releaseDev!()
    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toHaveAttribute('data-path', '/home/me/dev'),
    )
    expect(within(sheet).getByTestId('project-add-target')).toHaveTextContent('/home/me/dev')
  })

  it('後から候補が増えても、↓で選んだ候補を取り違えない（レビュー3回目で指摘）', async () => {
    applyProjectSnapshot([
      {
        id: 'p-b',
        host: 'local',
        path: '/work/needle-b',
        created_at: 1,
        position: 0,
        kind: 'project',
      },
    ])
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    await userEvent.type(within(sheet).getByTestId('project-add-path'), '/work/needle')
    await within(sheet).findAllByTestId('project-add-result')
    await userEvent.keyboard('{ArrowDown}')
    expect(
      within(sheet)
        .queryAllByTestId('project-add-result')
        .find((row) => row.getAttribute('aria-selected') === 'true'),
    ).toHaveAttribute('data-path', '/work/needle-b')

    // 後から、より上位に来る候補が届いても、選んだものは変わらない
    applyProjectSnapshot([
      {
        id: 'p-0',
        host: 'local',
        path: '/work/needle',
        created_at: 1,
        position: 0,
        kind: 'project',
      },
      {
        id: 'p-b',
        host: 'local',
        path: '/work/needle-b',
        created_at: 1,
        position: 1,
        kind: 'project',
      },
    ])
    await waitFor(() =>
      expect(
        within(sheet)
          .queryAllByTestId('project-add-result')
          .find((row) => row.getAttribute('aria-selected') === 'true'),
      ).toHaveAttribute('data-path', '/work/needle-b'),
    )
    expect(within(sheet).getByTestId('project-add-target')).toHaveTextContent('/work/needle-b')
  })

  it('PC を切り替えたら、前の PC で選んだ場所を確定先に残さない（レビュー2回目で指摘）', async () => {
    useSettingsStore.setState({
      settings: settingsFixture({
        agents: [
          { id: 'a1', name: 'ノート', connected: true, last_seen_at: null, version: null },
          { id: 'a2', name: 'デスクトップ', connected: true, last_seen_at: null, version: null },
        ],
      }),
      loading: false,
      lastError: null,
    })
    let releaseA2: (() => void) | null = null
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/hosts/')) {
          calls.push(url)
          const u = new URL(url, 'http://x')
          const hostId = u.pathname.split('/')[3]
          const asked = u.searchParams.get('path')
          if (hostId === 'a2' && asked === null) {
            await new Promise<void>((resolve) => {
              releaseA2 = resolve
            })
          }
          const at = asked ?? '/home/me'
          return new Response(
            JSON.stringify(listing(at, at === '/home/me' ? ['dev'] : ['app'])),
            { status: 200 },
          )
        }
        return new Response('[]', { status: 200 })
      }),
    )
    const sheet = await openSheet()
    const picker = within(sheet).getByTestId('project-add-host') as HTMLSelectElement
    await userEvent.selectOptions(picker, 'a1')
    await screen.findByTestId('folder-browser')
    await waitFor(() =>
      expect(within(sheet).getByTestId('project-add-target')).toHaveTextContent('/home/me'),
    )

    // a1 で掘って、確定先をホームの下へ進める
    await userEvent.click(screen.getAllByTestId('folder-entry')[0])
    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toHaveAttribute('data-path', '/home/me/dev'),
    )

    // a2 へ切り替える。a2 のホームはまだ返さない
    await userEvent.selectOptions(picker, 'a2')
    await waitFor(() => expect(releaseA2).not.toBeNull())
    // **前の PC の開始パスを、新しい PC に問い合わせない**（レビュー3回目で指摘）
    expect(
      calls.some(
        (url) =>
          url.includes('/api/hosts/a2/') && url.includes(encodeURIComponent('/home/me/dev')),
      ),
    ).toBe(false)
    // 前の PC のパスを、新しい PC の宛先に残さない
    expect(within(sheet).getByTestId('project-add-submit')).toBeDisabled()
    expect(within(sheet).getByTestId('project-add-target')).not.toHaveTextContent('/home/me/dev')

    releaseA2!()
    await waitFor(() =>
      expect(within(sheet).getByTestId('project-add-target')).toHaveTextContent('/home/me'),
    )
  })
})

describe('ハーネスに設定フォルダを追加', () => {
  const HOME_DIR = '/home/me'
  let existing: string[] = []
  let bodies: Record<string, unknown>[] = []

  function stubHost(dirs: string[], respond?: () => Response) {
    existing = dirs
    bodies = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.startsWith('/api/hosts/')) {
          const asked = new URL(url, 'http://x').searchParams.get('path')
          const at = asked ?? HOME_DIR
          if (asked !== null && asked !== HOME_DIR && !existing.includes(asked)) {
            return new Response('見つかりません', { status: 404 })
          }
          return new Response(JSON.stringify(listing(at, ['sub'])), { status: 200 })
        }
        if (url === '/api/projects' && init?.method === 'POST') {
          bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
          return respond !== undefined
            ? respond()
            : new Response(
                JSON.stringify({
                  project: {
                    id: 'h1',
                    host: 'local',
                    path: '/x',
                    created_at: 1,
                    position: 0,
                    kind: 'harness',
                  },
                  spawned: false,
                }),
                { status: 200 },
              )
        }
        return new Response('[]', { status: 200 })
      }),
    )
  }

  async function openHarnessSheet() {
    render(<ProjectAdd disabled={false} kind="harness" />)
    await userEvent.click(screen.getByTestId('project-add-open'))
    return screen.getByTestId('project-add-sheet')
  }

  it('追加ボタンは設定フォルダと言い、シートの題名だけがハーネスと言う', async () => {
    stubHost([])
    render(<ProjectAdd disabled={false} kind="harness" />)
    expect(screen.getByTestId('project-add-open')).toHaveAttribute(
      'aria-label',
      '設定フォルダを追加',
    )

    await userEvent.click(screen.getByTestId('project-add-open'))

    const sheet = screen.getByTestId('project-add-sheet')
    expect(sheet).toHaveAttribute('aria-label', 'ハーネスに設定フォルダを追加')
    expect(within(sheet).getByRole('heading')).toHaveTextContent(
      'ハーネスに設定フォルダを追加',
    )
  })

  it('候補は、この PC で引けたものだけが表の順に並ぶ', async () => {
    stubHost([`${HOME_DIR}/.codex`, `${HOME_DIR}/.claude`])
    const sheet = await openHarnessSheet()

    const rows = await within(sheet).findAllByTestId('harness-candidate')

    expect(rows.map((row) => row.getAttribute('data-id'))).toEqual(['claude', 'codex'])
    expect(rows[0]).toHaveTextContent('Claude Code')
    expect(rows[0]).toHaveTextContent('~/.claude')
  })

  it('候補を押すだけで、種類つきで足せてシートが閉じる', async () => {
    stubHost([`${HOME_DIR}/.claude`])
    const sheet = await openHarnessSheet()

    await userEvent.click((await within(sheet).findAllByTestId('harness-candidate'))[0])

    await waitFor(() => expect(screen.queryByTestId('project-add-sheet')).toBeNull())
    expect(bodies).toEqual([{ host: 'local', path: `${HOME_DIR}/.claude`, kind: 'harness' }])
  })

  it('追加済みの候補は押せず、PJT にある候補は移すと分かる', async () => {
    stubHost([`${HOME_DIR}/.claude`, `${HOME_DIR}/.codex`])
    applyProjectSnapshot([
      { id: 'h', host: 'local', path: `${HOME_DIR}/.claude`, created_at: 1, position: 0, kind: 'harness' },
      { id: 'p', host: 'local', path: `${HOME_DIR}/.codex`, created_at: 1, position: 1, kind: 'project' },
    ])
    const sheet = await openHarnessSheet()

    const rows = await within(sheet).findAllByTestId('harness-candidate')

    expect(rows[0]).toBeDisabled()
    expect(rows[0]).toHaveAttribute('data-added', 'true')
    expect(rows[0]).toHaveTextContent('追加済み')
    expect(rows[1]).toBeEnabled()
    expect(rows[1]).toHaveTextContent('PJT から移す')
    expect(rows[1].textContent).not.toContain('ハーネス')
    await userEvent.click(rows[1])
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({ path: `${HOME_DIR}/.codex`, kind: 'harness' })
  })

  it('候補が1つも無ければ、見つからなかったと言い、打ち込みとフォルダ選びは残る', async () => {
    stubHost([])
    const sheet = await openHarnessSheet()

    expect(await within(sheet).findByTestId('harness-candidates-empty')).toHaveTextContent(
      '見つかりませんでした',
    )
    expect(within(sheet).getByTestId('project-add-path')).toBeInTheDocument()
    expect(await within(sheet).findByTestId('folder-browser')).toBeInTheDocument()
  })

  it('最近使った場所は出さない', async () => {
    stubHost([])
    applyProjectSnapshot([
      { id: 'p', host: 'local', path: '/dev/app', created_at: 1, position: 0, kind: 'project' },
    ])
    const sheet = await openHarnessSheet()

    await within(sheet).findByTestId('harness-candidates')

    expect(within(sheet).queryByTestId('project-add-recent')).toBeNull()
  })

  it('打ち込んだパスも、種類つきで足せる', async () => {
    stubHost([])
    const sheet = await openHarnessSheet()

    await userEvent.type(within(sheet).getByTestId('project-add-path'), '/home/me/.claude')
    await userEvent.click(within(sheet).getByTestId('project-add-submit'))

    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toEqual({ host: 'local', path: '/home/me/.claude', kind: 'harness' })
  })

  it('PJT のシートの本文には、種類の欄を載せない', async () => {
    stubHost([])
    render(<ProjectAdd disabled={false} />)
    await userEvent.click(screen.getByTestId('project-add-open'))
    const sheet = screen.getByTestId('project-add-sheet')

    await userEvent.type(within(sheet).getByTestId('project-add-path'), '/dev/app')
    await userEvent.click(within(sheet).getByTestId('project-add-submit'))

    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toEqual({ host: 'local', path: '/dev/app' })
    expect(within(sheet).queryByTestId('harness-candidates')).toBeNull()
  })

  it('PJT の最近使った場所に、ハーネスの枠のパスもそのカードの作業フォルダも出さない', async () => {
    stubHost([])
    applyProjectSnapshot([
      { id: 'h', host: 'local', path: '/home/me/.claude', created_at: 1, position: 0, kind: 'harness' },
      { id: 'p', host: 'local', path: '/dev/app', created_at: 1, position: 1, kind: 'project' },
    ])
    applySessionSnapshot([
      sessionMeta('c1', '/home/me/.claude'),
      sessionMeta('c2', '/dev/other'),
    ])
    render(<ProjectAdd disabled={false} />)
    await userEvent.click(screen.getByTestId('project-add-open'))

    const items = await screen.findAllByTestId('project-add-recent-item')

    const shown = items.map((item) => item.textContent)
    expect(shown.some((text) => text?.includes('/dev/app'))).toBe(true)
    expect(shown.some((text) => text?.includes('/dev/other'))).toBe(true)
    expect(shown.some((text) => text?.includes('.claude'))).toBe(false)
  })
})

function sessionMeta(cardId: string, project: string, agentId: string | null = null): SessionMeta {
  return {
    card_id: cardId,
    project,
    claude_session_id: null,
    resumed_from: null,
    permission_mode: null,
    model: null,
    model_label: null,
    model_requested: null,
    status: { kind: 'working' },
    subagent_active: 0,
    last_activity_at: 1,
    last_assistant_message: null,
    created_at: 1,
    hooks_seen: true,
    agent_id: agentId,
    agent_connected: true,
    account: null,
    toml_account: null,
    session_title: null,
    position: 0,
    nickname: null,
    branched_from: null,
    context_usage: null,
    rate_limits: null,
    cost: null,
  }
}

describe('PC 全体からの名前探し', () => {
  /** 検索の答えにだけ在るフォルダを返す fetch。一覧は `/home/me` の中に `dev` だけ */
  function stubSearch(
    onSearch: (url: string) => Response | Promise<Response>,
  ): { searched: string[] } {
    const searched: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/dir/search')) {
          searched.push(url)
          return onSearch(url)
        }
        if (url.startsWith('/api/hosts/')) {
          const asked = new URL(url, 'http://x').searchParams.get('path')
          const at = asked ?? '/home/me'
          return new Response(
            JSON.stringify(listing(at, at === '/home/me' ? ['dev'] : ['app'])),
            { status: 200 },
          )
        }
        return new Response('[]', { status: 200 })
      }),
    )
    return { searched }
  }

  const hit = (path: string) => ({ path, is_project: false })

  it('下の一覧が別の場所でも、検索の答えにだけ在るフォルダが候補に出る', async () => {
    const { searched } = stubSearch(
      () =>
        new Response(
          JSON.stringify({ hits: [hit('/home/me/Dev/MusicMix')], truncated: false }),
          { status: 200 },
        ),
    )
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    await userEvent.type(within(sheet).getByTestId('project-add-path'), 'mix')

    const rows = await within(sheet).findAllByTestId('project-add-result')
    expect(rows.some((row) => row.getAttribute('data-path') === '/home/me/Dev/MusicMix')).toBe(true)
    // 打ち終えてから1回だけ聞く（1字ごとには聞かない）
    expect(searched).toHaveLength(1)
    expect(searched[0]).toContain('/api/hosts/local/dir/search?q=mix')
  })

  it('場所の形の入力と空の入力では聞かない', async () => {
    const { searched } = stubSearch(
      () => new Response(JSON.stringify({ hits: [], truncated: false }), { status: 200 }),
    )
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    await userEvent.type(within(sheet).getByTestId('project-add-path'), '/home/me/x')
    await new Promise((resolve) => setTimeout(resolve, 400))

    expect(searched).toHaveLength(0)
  })

  it('答えが返る前に検索語が変わったら、古い答えは捨てる', async () => {
    const gate: { release?: () => void } = {}
    const { searched } = stubSearch((url) => {
      if (url.endsWith('q=mi')) {
        return new Promise<Response>((resolve) => {
          gate.release = () =>
            resolve(
              new Response(
                JSON.stringify({ hits: [hit('/home/me/Dev/MixOld')], truncated: false }),
                { status: 200 },
              ),
            )
        })
      }
      return new Response(
        JSON.stringify({ hits: [hit('/home/me/Dev/MixNew')], truncated: false }),
        { status: 200 },
      )
    })
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')
    const input = within(sheet).getByTestId('project-add-path')

    await userEvent.type(input, 'mi')
    await waitFor(() => expect(searched).toHaveLength(1))
    // 先の問い合わせが返らないうちに、検索語を変える
    await userEvent.type(input, 'x')
    await waitFor(() =>
      expect(
        within(sheet)
          .getAllByTestId('project-add-result')
          .some((row) => row.getAttribute('data-path') === '/home/me/Dev/MixNew'),
      ).toBe(true),
    )

    // 遅れて古い答えが届いても、候補に入らない（`MixOld` は新しい検索語 `mix` にも当たる名前
    // なので、混ざるなら見える）
    gate.release?.()
    await new Promise((resolve) => setTimeout(resolve, 50))
    const paths = within(sheet)
      .getAllByTestId('project-add-result')
      .map((row) => row.getAttribute('data-path'))
    expect(paths).toContain('/home/me/Dev/MixNew')
    expect(paths).not.toContain('/home/me/Dev/MixOld')
  })

  it('検索が失敗しても落ちず、手元の材料だけで続ける', async () => {
    applyProjectSnapshot([
      { id: 'p1', host: 'local', path: '/home/me/dev/mixer', created_at: 1, position: 0, kind: 'project' },
    ])
    const { searched } = stubSearch(
      () => new Response('版が古い', { status: 409 }),
    )
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    await userEvent.type(within(sheet).getByTestId('project-add-path'), 'mix')

    await waitFor(() => expect(searched).toHaveLength(1))
    const rows = await within(sheet).findAllByTestId('project-add-result')
    expect(rows.some((row) => row.getAttribute('data-path') === '/home/me/dev/mixer')).toBe(true)
  })

  it('通信が切れても落ちない', async () => {
    const { searched } = stubSearch(() => {
      throw new TypeError('Failed to fetch')
    })
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    await userEvent.type(within(sheet).getByTestId('project-add-path'), 'dev')

    await waitFor(() => expect(searched).toHaveLength(1))
    expect(await within(sheet).findAllByTestId('project-add-result')).not.toHaveLength(0)
  })

  it('シートを閉じたら、走っている問い合わせを止める', async () => {
    let aborted = false
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes('/dir/search')) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              aborted = true
              reject(new DOMException('aborted', 'AbortError'))
            })
          })
        }
        const asked = new URL(url, 'http://x').searchParams.get('path')
        return Promise.resolve(
          new Response(JSON.stringify(listing(asked ?? '/home/me', ['dev'])), { status: 200 }),
        )
      }),
    )
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    await userEvent.type(within(sheet).getByTestId('project-add-path'), 'mix')
    await waitFor(() =>
      expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/dir/search'))).toBe(true),
    )
    await userEvent.click(within(sheet).getByTestId('project-add-close'))

    await waitFor(() => expect(aborted).toBe(true))
  })

  it('ハーネスの枠は、PJT のシートの検索の答えにも出さない', async () => {
    applyProjectSnapshot([
      { id: 'h1', host: 'local', path: '/home/me/.claude', created_at: 1, position: 0, kind: 'harness' },
    ])
    stubSearch(
      () =>
        new Response(
          JSON.stringify({ hits: [hit('/home/me/.claude'), hit('/home/me/.claude-mix')], truncated: false }),
          { status: 200 },
        ),
    )
    const sheet = await openSheet()
    await screen.findByTestId('folder-browser')

    await userEvent.type(within(sheet).getByTestId('project-add-path'), 'claude')

    await waitFor(() =>
      expect(
        within(sheet)
          .getAllByTestId('project-add-result')
          .some((row) => row.getAttribute('data-path') === '/home/me/.claude-mix'),
      ).toBe(true),
    )
    expect(
      within(sheet)
        .getAllByTestId('project-add-result')
        .some((row) => row.getAttribute('data-path') === '/home/me/.claude'),
    ).toBe(false)
  })
})
