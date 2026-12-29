/**
 * ファイルの区画（設計§2・§3・§8。テスト計画フェーズ3・6・7）。
 *
 * **`ProjectFiles.test.tsx` を引き継いだもの。** あちらは「フォルダと中身を縦に積む器」
 * のテストで、器の役割が変わったのでここへ移した。**8本のうち7本はそのまま生きる**
 * ——起点・辿り方・コピーは何も変えていないため。1本だけ意味が変わる（下記）。
 *
 * ここで確かめないもの：**レイアウト**。jsdom は幅を常に 800・左端を常に 0 で返すので、
 * 位置から幅を出す経路は縮退した同じ数字しか通らない。当たることは E2E でしか言えない。
 */

import { requestOpenFile } from '@/lib/openFile'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fireEvent, act, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Activity, useRef, type ReactElement, type ReactNode } from 'react'
import { useFilesParts } from '@/components/ProjectFiles/useFilesParts'
import { resetListings } from '@/lib/folderListings'
import { PjtTabScopeProvider, type PjtTabScope } from '@/lib/pjtTabScope'

const ROOT = '/home/me/dev/app'

/** 場所ごとの遅れ（ミリ秒）。**返る順を押した順と入れ替える**ために使う。 */
let slow: Record<string, number> = {}

/**
 * 場所ごとに返す失敗の番号。**「無い」と「読めない」を撃ち分ける**ために使う。
 *
 * 復元が落ちる先は 404 のときだけなので、403・503 と区別できないとこの節は書けない。
 */
let 失敗: Record<string, number> = {}

/**
 * 覚えている場所を、テスト側から直に置く。綴りは実装から import しない。
 *
 * **`picks`（タブの並び）も置ける。** 前の版が書いた行（`pick` だけ）を作りたい
 * ときは `pick` だけ渡す——**そこが前方互換の検査そのもの**になる。
 */
function 覚えさせる(
  place: {
    expanded?: string[]
    dirSeen?: string | null
    dir?: string
    pick?: string
    picks?: string[]
  },
  project = ROOT,
) {
  globalThis.localStorage.setItem(
    'agentdashboard.project-files-place',
    JSON.stringify({ [JSON.stringify(['local', project])]: place }),
  )
}

/** 覚えている中身を読み戻す。**忘れたかどうか**を見るのに要る */
function 覚えている(project = ROOT): {
  dir?: unknown
  pick?: unknown
  picks?: unknown
  expanded?: unknown
} {
  const raw = globalThis.localStorage.getItem(
    'agentdashboard.project-files-place',
  )
  const table = JSON.parse(raw ?? '{}') as Record<string, never>
  return table[JSON.stringify(['local', project])] ?? {}
}

/**
 * **実物と同じ置き方をする。** `useFilesParts` は組み立て済みの2つを返すだけで、
 * どこへ置くかは画面が決める——**サイドバーはレールの外、中身の列はレールの中**
 * （`GroupView.tsx`）。ここで並べて置いてしまうと、置き場所の取り違えを見逃す。
 *
 * **名前だけ英語なのは、フックの規則に従うため。** `react-hooks(rules-of-hooks)` は
 * 「フックを呼ぶ関数は、大文字で始まる部品か `use` で始まるフック」しか認めない。
 */
function Placement({
  host,
  project,
  open,
  onToggle,
}: {
  host: string
  project: string
  open: boolean
  onToggle: () => void
}) {
  const { sidebar, column, 選んだ回数 } = useFilesParts({
    host,
    project,
    open,
    onToggle,
  })
  return (
    <>
      <div className="relative flex min-h-0 flex-1">
        {sidebar}
        <div data-testid="group-rail" className="flex min-h-0 min-w-0 flex-1 gap-4">
          {column}
        </div>
      </div>
      {/*
        **`選んだ回数` は画面には出ないが、ここでだけ覗く。**
        実物では `useSnapToFile` が受け取ってレールを寄せる（設計§5）——
        **寄ったかどうかは jsdom では言えない**ので、渡している数のほうを見る
      */}
      <span data-testid="picked-count">{選んだ回数}</span>
    </>
  )
}

/** サイドバーが開いている状態で置く。畳んだ状態を見たいテストは `open` を渡す。 */
function 置く(props: { project?: string; open?: boolean } = {}) {
  const toggles: string[] = []
  const view = render(
    <Placement
      host="local"
      project={props.project ?? ROOT}
      open={props.open ?? true}
      onToggle={() => toggles.push('toggle')}
    />,
  )
  return { view, toggles }
}

function 行(path: string): HTMLElement {
  const found = screen
    .queryAllByTestId('folder-entry')
    .find((row) => row.getAttribute('data-path') === path)
  if (found === undefined) {
    throw new Error(`行がありません：${path}`)
  }
  return found
}

function 子の一覧(path: string): HTMLElement | undefined {
  return screen
    .queryAllByTestId('folder-children')
    .find((list) => list.getAttribute('data-path') === path)
}

function 問い合わせた数(path: string): number {
  return (globalThis.fetch as unknown as { mock: { calls: [string][] } }).mock.calls
    .map(([url]) => url)
    .filter(
      (url) =>
        !url.includes('/file?') &&
        new URL(url, 'http://x').searchParams.get('path') === path,
    ).length
}

beforeEach(() => {
  slow = {}
  失敗 = {}
  resetListings()
  globalThis.localStorage.clear()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.includes('/file?')) {
        const path = new URL(url, 'http://x').searchParams.get('path') ?? ''
        const 番号 = 失敗[path]
        if (番号 !== undefined) {
          return new Response('読めません', { status: 番号 })
        }
        return new Response(
          JSON.stringify({ path, text: '# 中身\n', truncated: false, bytes: 8 }),
          { status: 200 },
        )
      }
      const at = new URL(url, 'http://x').searchParams.get('path') ?? ROOT
      const 番号 = 失敗[at]
      if (番号 !== undefined) {
        return new Response('読めません', { status: 番号 })
      }
      const delay = slow[at] ?? 0
      if (delay > 0) {
        await new Promise((done) => setTimeout(done, delay))
      }
      return new Response(
        JSON.stringify({
          path: at,
          entries: [
            { name: 'MyDocs', kind: 'dir', is_project: false },
            { name: '計画.md', kind: 'file', is_project: false },
          ],
          truncated: false,
        }),
        { status: 200 },
      )
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('会話からファイルを開く', () => {
  it('PJT の中のパスはファイルの列で開き、外のパスは開かない', async () => {
    置く()
    await waitFor(() => expect(screen.getByTestId('folder-browser')).toHaveAttribute('data-path', ROOT))
    act(() => requestOpenFile('/home/me/dev/other/外.md'))
    expect(screen.queryByTestId('file-view')).toBeNull()
    act(() => requestOpenFile(`${ROOT}/計画.md`))
    expect(await screen.findByTestId('file-view')).toHaveAttribute('data-path', `${ROOT}/計画.md`)
  })
})

describe('サイドバー', () => {
  it('起点から始まり、起点より上の行は出ない（サイドバーのパンくずは出さない・2026-12-06 の要望）', async () => {
    置く()

    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toHaveAttribute(
        'data-path',
        ROOT,
      ),
    )
    await waitFor(() => expect(行(`${ROOT}/MyDocs`)).toBeInTheDocument())

    // **サイドバーではパンくずを出さない**（2026-12-06 の利用者の指定「ここ要らない」）。
    // 根の段のメニューは、画面の帯の PJT 名を右クリックすると出る
    expect(screen.getByTestId('folder-crumbs').className).toContain('hidden')
    const 根の段 = screen.getByTestId('folder-crumb')
    expect(根の段).toHaveAttribute('data-tip', ROOT)
    expect(screen.queryByTestId('folder-up')).toBeNull()
    expect(
      screen.getAllByTestId('folder-entry').map((row) => row.getAttribute('data-path')),
    ).toEqual([`${ROOT}/MyDocs`, `${ROOT}/計画.md`])
  })

  it('別の枠へ移ると、その枠の展開を引く', async () => {
    const other = '/home/me/dev/other'
    const { view } = 置く()
    await waitFor(() => expect(行(`${ROOT}/MyDocs`)).toBeInTheDocument())
    await userEvent.click(行(`${ROOT}/MyDocs`))
    await waitFor(() =>
      expect(行(`${ROOT}/MyDocs`)).toHaveAttribute('aria-expanded', 'true'),
    )

    覚えさせる({ expanded: [`${other}/MyDocs`], dirSeen: null }, other)
    view.rerender(
      <Placement host="local" project={other} open onToggle={() => {}} />,
    )
    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toHaveAttribute(
        'data-path',
        other,
      ),
    )
    await waitFor(() =>
      expect(行(`${other}/MyDocs`)).toHaveAttribute('aria-expanded', 'true'),
    )
    await waitFor(() => expect(子の一覧(`${other}/MyDocs`)).toBeDefined())

    // 落ち着いたあとも新しい枠のままで、元の枠の展開を持ち越さない
    await new Promise((done) => setTimeout(done, 50))
    expect(screen.getByTestId('folder-browser')).toHaveAttribute(
      'data-path',
      other,
    )
    expect(
      screen
        .getAllByTestId('folder-entry')
        .some((row) => (row.getAttribute('data-path') ?? '').startsWith(ROOT)),
    ).toBe(false)
  })

  it('速く展開と畳みを繰り返しても、古い応答が新しい表示を上書きしない', async () => {
    置く()
    await waitFor(() => expect(行(`${ROOT}/MyDocs`)).toBeInTheDocument())

    slow[`${ROOT}/MyDocs`] = 80
    await userEvent.click(行(`${ROOT}/MyDocs`))
    await userEvent.click(行(`${ROOT}/MyDocs`))

    await new Promise((done) => setTimeout(done, 150))
    expect(行(`${ROOT}/MyDocs`)).toHaveAttribute('aria-expanded', 'false')
    expect(子の一覧(`${ROOT}/MyDocs`)).toBeUndefined()
  })

  it('フォルダ行から相対パスをコピーできる', async () => {
    const written: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => void written.push(text)),
      },
    })

    置く()
    const rows = await screen.findAllByTestId('folder-copy')
    await userEvent.click(rows[0])

    // **フォルダは末尾に `/`**（入れ物だと一目で分かる）
    expect(written).toEqual(['MyDocs/'])
    // **ファイルには付かない。** 付けると、貼られた側で存在しない場所を指す
    await userEvent.click(rows[1])
    expect(written).toEqual(['MyDocs/', '計画.md'])
  })

  it('コピーを押しても展開は変わらない', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async () => undefined) },
    })
    const コピー = (path: string) =>
      document.querySelector<HTMLElement>(
        `[data-row-path="${path}"] [data-testid="folder-copy"]`,
      ) as HTMLElement

    置く()
    await waitFor(() => expect(行(`${ROOT}/MyDocs`)).toBeInTheDocument())
    await userEvent.click(行(`${ROOT}/MyDocs`))
    await waitFor(() => expect(行(`${ROOT}/MyDocs/MyDocs`)).toBeInTheDocument())
    const 前の数 = screen.getAllByTestId('folder-entry').length

    await userEvent.click(コピー(`${ROOT}/MyDocs`))
    await userEvent.click(コピー(`${ROOT}/MyDocs/MyDocs`))

    expect(行(`${ROOT}/MyDocs`)).toHaveAttribute('aria-expanded', 'true')
    expect(行(`${ROOT}/MyDocs/MyDocs`)).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getAllByTestId('folder-entry')).toHaveLength(前の数)
  })

  it('別のタブが覚えを書き換えても、サイドバーの展開は動かない', async () => {
    置く()
    await waitFor(() => expect(行(`${ROOT}/MyDocs`)).toBeInTheDocument())
    await userEvent.click(行(`${ROOT}/MyDocs`))
    await waitFor(() => expect(行(`${ROOT}/MyDocs/計画.md`)).toBeInTheDocument())
    await waitFor(() => expect(覚えている().expanded).toEqual([`${ROOT}/MyDocs`]))
    const 前の数 = screen.getAllByTestId('folder-entry').length
    const 前の問い合わせ = (globalThis.fetch as unknown as { mock: { calls: unknown[] } })
      .mock.calls.length

    覚えさせる({ expanded: [], dirSeen: null })
    act(() => {
      globalThis.dispatchEvent(
        new StorageEvent('storage', {
          key: 'agentdashboard.project-files-place',
          newValue: globalThis.localStorage.getItem('agentdashboard.project-files-place'),
          storageArea: globalThis.localStorage,
        }),
      )
    })
    await new Promise((done) => setTimeout(done, 50))

    expect(行(`${ROOT}/MyDocs`)).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getAllByTestId('folder-entry')).toHaveLength(前の数)
    expect(
      (globalThis.fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length,
    ).toBe(前の問い合わせ)
  })

  it('サイドバーが畳まれていれば、フォルダは出ない', () => {
    置く({ open: false })
    expect(screen.queryByTestId('project-files-panel')).toBeNull()
  })

  it('狭い画面用の「閉じる」は、切り替えボタンと同じ手を呼ぶ', async () => {
    const { toggles } = 置く()
    await userEvent.click(screen.getByTestId('project-files-close'))
    expect(toggles).toEqual(['toggle'])
  })
})

describe('ファイルの中身の列', () => {
  it('ファイルを選んでいないときは、列そのものが出ない', async () => {
    置く()
    await screen.findByTestId('folder-browser')

    expect(screen.queryByTestId('file-column')).toBeNull()
    expect(screen.queryByTestId('file-view')).toBeNull()
  })

  it('ファイルを押すと列が現れ、中身が出る', async () => {
    置く()

    /*
      **`button` ではなく `link`。** サイドバーのファイルの行は、ブラウザの新しいタブへ
      開けるように**本物のリンク**になった（イシュー「サイドバーのファイルを、中クリックで
      ブラウザの新しいタブに開く」）。**壊れて引けなくなったのではなく、役割が変わった。**

      以下この節でも同じ理由で `link` を引く。**フォルダの行はボタンのまま**（行き先の
      URL が無いのでリンクにできない）。
    */
    await userEvent.click(await screen.findByRole('link', { name: '計画.md' }))

    const view = await screen.findByTestId('file-view')
    expect(view).toHaveAttribute('data-path', `${ROOT}/計画.md`)
    expect(screen.getByTestId('file-column')).toBeInTheDocument()
    const 行 = screen.getByRole('link', { name: '計画.md' })
    expect(行).toHaveAttribute('aria-current', 'page')
    expect(行.className).toContain('folder-entry-current')
    // 基準は枠のパス。パネルの起点と同じものであることが要る
    // **基準は画面から `data-tip` へ移り**（要件26・設計§8-6）、**その `data-tip` は
    // 相対パスの chip からタブ帯へ引き継がれた**（タブの要件）
    expect(screen.queryByTestId('file-relative-base')).toBeNull()
    expect(screen.queryByTestId('file-relative-path')).toBeNull()
    expect(screen.getByTestId('file-tab')).toHaveAttribute(
      'data-tip',
      expect.stringContaining(ROOT),
    )
  })

  /*
    **`ProjectFiles.test.tsx` の「閉じると一覧だけに戻る」から意味が変わった1本。**

    移設前は縦に積んでいたので「閉じる＝下half が畳まれて一覧だけになる」だった。
    列に切り出したいまは「閉じる＝**列ごと消えてセッションが左へ寄る**」で、
    **サイドバーは開いたまま**である（設計§2）。
  */
  it('「閉じる」で列ごと消えるが、サイドバーは開いたまま', async () => {
    置く()

    await userEvent.click(await screen.findByRole('link', { name: '計画.md' }))
    await screen.findByTestId('file-view')

    await userEvent.click(screen.getByTestId('file-close'))

    expect(screen.queryByTestId('file-column')).toBeNull()
    expect(screen.getByTestId('project-files-panel')).toBeInTheDocument()
    expect(screen.getByTestId('folder-browser')).toBeInTheDocument()
  })

  it('ファイルを選んでもサイドバーは畳まれず、続けて別のファイルを開ける', async () => {
    // **利用者が名指しで決めた振る舞い**（2026-08-24）。実装の都合で変えないこと
    const { toggles } = 置く()

    await userEvent.click(await screen.findByRole('link', { name: '計画.md' }))
    await screen.findByTestId('file-view')

    expect(screen.getByTestId('project-files-panel')).toBeInTheDocument()
    // 畳む手は1度も呼ばれていない
    expect(toggles).toEqual([])
    // 一覧がそのまま残っているので、続けて別のファイルを押せる
    expect(screen.getByTestId('folder-browser')).toBeInTheDocument()
  })

  it('サイドバーを畳んでも、中身の列は残る', async () => {
    // 移設前は `picked` が `ProjectFiles` の中にあったので、パネルを畳むと消えていた。
    // 器へ上げたことで「ふだん（ファイルを開いている）」の並びが成立する（設計§2）
    const { view } = 置く()

    await userEvent.click(await screen.findByRole('link', { name: '計画.md' }))
    await screen.findByTestId('file-view')

    view.rerender(
      <Placement host="local" project={ROOT} open={false} onToggle={() => {}} />,
    )

    await waitFor(() =>
      expect(screen.queryByTestId('project-files-panel')).toBeNull(),
    )
    expect(screen.getByTestId('file-column')).toBeInTheDocument()
  })

  it('選んでいたファイルを覚えていて、置き直すと戻る', async () => {
    /*
      **以前は「覚えていない」ことを主張していた**（`イシューグループ_2026-0813-1804`
      の結論待ちとして）。結論が出たので反転させた——覚える側が正しい姿である。

      押した1枚と復元した1枚は**落とし方が違う**ので、ここで見ているのは復元した側。
    */
    const { view } = 置く()
    await userEvent.click(await screen.findByRole('link', { name: '計画.md' }))
    await screen.findByTestId('file-view')

    view.unmount()
    置く()

    const 戻った = await screen.findByTestId('file-view')
    expect(戻った).toHaveAttribute('data-path', `${ROOT}/計画.md`)
  })

  it('展開を覚えていて、置き直すと戻る', async () => {
    const { view } = 置く()
    await waitFor(() => expect(行(`${ROOT}/MyDocs`)).toBeInTheDocument())
    await userEvent.click(行(`${ROOT}/MyDocs`))
    await waitFor(() => expect(覚えている().expanded).toEqual([`${ROOT}/MyDocs`]))

    view.unmount()
    resetListings()
    置く()

    await waitFor(() =>
      expect(行(`${ROOT}/MyDocs`)).toHaveAttribute('aria-expanded', 'true'),
    )
    await waitFor(() => expect(行(`${ROOT}/MyDocs/計画.md`)).toBeInTheDocument())
  })

  it('サイドバーを畳んで開き直しても、展開を覚えている', async () => {
    const { view } = 置く()
    await waitFor(() => expect(行(`${ROOT}/MyDocs`)).toBeInTheDocument())
    await userEvent.click(行(`${ROOT}/MyDocs`))
    await waitFor(() =>
      expect(行(`${ROOT}/MyDocs`)).toHaveAttribute('aria-expanded', 'true'),
    )

    // 畳む → 開き直す。**「リロードでは覚えているのに畳むと戻る」を作らない**
    view.rerender(
      <Placement host="local" project={ROOT} open={false} onToggle={() => {}} />,
    )
    await waitFor(() => expect(screen.queryByTestId('project-files-panel')).toBeNull())
    view.rerender(
      <Placement host="local" project={ROOT} open onToggle={() => {}} />,
    )

    await waitFor(() =>
      expect(行(`${ROOT}/MyDocs`)).toHaveAttribute('aria-expanded', 'true'),
    )
    expect(子の一覧(`${ROOT}/MyDocs`)).toBeDefined()
  })

  it('枠が空文字から実体へ変わっても、前の枠のファイルを読みに行かない', async () => {
    /*
      **セッション専用画面は、セッションが届くまで枠が空文字である**（設計§5-6）。
      相手の変化を効果で拾うと「新しい枠＋古い開いていたファイル」の描画が1回
      コミットされ、中身の列が**前の枠のファイルを実際に取りに行く**。
      描画中に直していれば、その問い合わせは1本も出ない。
    */
    覚えさせる({ pick: `${ROOT}/計画.md` })
    const { view } = 置く({ project: '' })
    await new Promise((done) => setTimeout(done, 20))

    view.rerender(
      <Placement host="local" project={ROOT} open onToggle={() => {}} />,
    )
    await screen.findByTestId('file-view')

    // **出さないことは、回数でしか言えない**
    const calls = (globalThis.fetch as unknown as { mock: { calls: [string][] } })
      .mock.calls.map(([url]) => url)
    expect(calls.filter((url) => url.includes('/file?'))).toHaveLength(1)
  })

  it('サイドバーで展開しても、覚えを書いたことで読み直しは走らない', async () => {
    /*
      **覚えた値をツリーへ流し戻さない**（設計§5-2・6-4）。流すと受け取り物が変わる
      たびに読み直しの効果が走り、**展開1回につき問い合わせが2回**になる。
      跨いだ配置では1回あたり最大5秒かかるので、実害が出る。
    */
    置く()
    await waitFor(() => expect(行(`${ROOT}/MyDocs`)).toBeInTheDocument())

    await userEvent.click(行(`${ROOT}/MyDocs`))
    await waitFor(() => expect(行(`${ROOT}/MyDocs/計画.md`)).toBeInTheDocument())
    await new Promise((done) => setTimeout(done, 50))

    expect(問い合わせた数(`${ROOT}/MyDocs`)).toBe(1)
  })

  it('覚えていた展開中のフォルダが無ければ（404）、断り文を出さずに黙って畳む', async () => {
    覚えさせる({ expanded: [`${ROOT}/MyDocs`], dirSeen: null })
    失敗[`${ROOT}/MyDocs`] = 404
    置く()

    await waitFor(() => expect(問い合わせた数(`${ROOT}/MyDocs`)).toBe(1))
    await waitFor(() =>
      expect(行(`${ROOT}/MyDocs`)).toHaveAttribute('aria-expanded', 'false'),
    )
    // **断り文を出さない。** 覚えていた展開は利用者がいま押したものではない
    expect(screen.queryByTestId('folder-error')).toBeNull()
  })

  it('覚えていた展開中のフォルダが「読めない」だけなら、展開したまま理由を出す', async () => {
    覚えさせる({ expanded: [`${ROOT}/MyDocs`], dirSeen: null })
    失敗[`${ROOT}/MyDocs`] = 403
    置く()

    /*
      **畳まない。** 寝ている PC では同じ理由で失敗し続けるので、畳んで覚えから
      外すと、PC が起きたときに戻る先が消える（設計§6-3）。
    */
    expect(await screen.findByTestId('folder-error')).toHaveAttribute(
      'data-path',
      `${ROOT}/MyDocs`,
    )
    expect(行(`${ROOT}/MyDocs`)).toHaveAttribute('aria-expanded', 'true')
  })

  it('覚えていたファイルが読めなければ、列ごと畳む', async () => {
    覚えさせる({ pick: `${ROOT}/消えた.md` })
    失敗[`${ROOT}/消えた.md`] = 404
    置く()

    await screen.findByTestId('folder-browser')
    // **赤い1行を出したまま開かない。** 開いた瞬間に断り文で出迎えることになる
    await waitFor(() =>
      expect(screen.queryByTestId('file-column')).toBeNull(),
    )
  })

  it('覚えていた展開中のフォルダが「繋がっていない」だけなら、展開したまま理由を出す', async () => {
    覚えさせる({ expanded: [`${ROOT}/MyDocs`], dirSeen: null })
    失敗[`${ROOT}/MyDocs`] = 503
    置く()

    // **寝ている PC で記憶を消さない**（設計§6-3）
    expect(await screen.findByTestId('folder-error')).toHaveAttribute(
      'data-path',
      `${ROOT}/MyDocs`,
    )
    expect(行(`${ROOT}/MyDocs`)).toHaveAttribute('aria-expanded', 'true')
    expect(覚えている().expanded).toEqual([`${ROOT}/MyDocs`])
  })

  it('消えていた（404）枝は、覚えの展開から外れる', async () => {
    覚えさせる({ expanded: [`${ROOT}/MyDocs`], dirSeen: null })
    失敗[`${ROOT}/MyDocs`] = 404
    置く()

    await waitFor(() => expect(問い合わせた数(`${ROOT}/MyDocs`)).toBe(1))
    /*
      **専用の「忘れる」通知を持たずに済んでいること**（設計§6-2）。
      畳んだ並びが `onExpandedChange` で届くので、死んだ値はその場で外れる。
    */
    await waitFor(() => expect(覚えている().expanded).toEqual([]))
  })

  it('覚えていたファイルが「無い」ときは忘れ、「読めない」ときは忘れない', async () => {
    覚えさせる({ pick: `${ROOT}/消えた.md` })
    失敗[`${ROOT}/消えた.md`] = 404
    const 一度目 = 置く()
    // **忘れる＝行から鍵を消すのではなく `null` を書く**（`putPick(…, null)`）
    await waitFor(() => expect(覚えている().pick).toBeNull())
    一度目.view.unmount()

    // **寝ている PC で忘れると、起きたときに戻る先が消えている**（設計§6-5）
    globalThis.localStorage.clear()
    覚えさせる({ pick: `${ROOT}/眠い.md` })
    失敗[`${ROOT}/眠い.md`] = 503
    置く()
    await screen.findByTestId('folder-browser')
    await waitFor(() =>
      expect(screen.queryByTestId('file-column')).toBeNull(),
    )
    // **畳むのは全部の失敗で、忘れるのは「無い」ときだけ**
    expect(覚えている().pick).toBe(`${ROOT}/眠い.md`)
  })

  it('押したファイルが読めなければ、畳まずに理由を出す', async () => {
    失敗[`${ROOT}/計画.md`] = 404
    置く()

    await userEvent.click(await screen.findByRole('link', { name: '計画.md' }))

    // **押した1枚には知らせ先を渡していない。** 押した人には理由を見せる
    expect(await screen.findByTestId('file-error')).toBeInTheDocument()
    expect(screen.getByTestId('file-column')).toBeInTheDocument()
  })

  it('覚えが無ければ、中身の列は出ない', async () => {
    置く()
    await screen.findByTestId('folder-browser')
    expect(screen.queryByTestId('file-column')).toBeNull()
  })

  it('別の枠は、別の記憶を引く', async () => {
    const { view } = 置く()
    await userEvent.click(await screen.findByRole('link', { name: '計画.md' }))
    await screen.findByTestId('file-view')

    view.unmount()
    // **鍵に PJT が入っている**ので、隣の枠へは持ち越さない
    置く({ project: '/home/me/dev/other' })
    await screen.findByTestId('folder-browser')

    expect(screen.queryByTestId('file-column')).toBeNull()
  })

  it('`FileView` が `h-full` を持ったまま運ばれている', async () => {
    /*
      **高さの鎖**（設計§7）。クローズ済みイシュー `ファイルの中身をスクロールできない`
      は「器から高さを渡す形」を採らず、「**器の側で渡すと、別の場所へ置いた瞬間に
      同じ症状が復活する**」と書き残した。今回はまさに「別の場所へ置く」に当たる。

      **字でしか言えない。** 実際に遡れるかは jsdom に配置が無いので E2E でしか
      確かめられない（テスト計画フェーズ4）。
    */
    置く()
    await userEvent.click(await screen.findByRole('link', { name: '計画.md' }))

    const view = await screen.findByTestId('file-view')
    expect(view.className).toContain('h-full')
  })
})

describe('縁', () => {
  it('フォルダと中身の両方に出る', async () => {
    置く()
    await userEvent.click(await screen.findByRole('link', { name: '計画.md' }))
    await screen.findByTestId('file-view')

    const edges = screen
      .getAllByTestId('files-resizer')
      .map((el) => el.getAttribute('data-edge'))
    expect(edges.sort()).toEqual(['file', 'folder'])
  })

  it('ファイルを開いていなければ、縁はフォルダの1本だけ', async () => {
    置く()
    await screen.findByTestId('folder-browser')

    const edges = screen.getAllByTestId('files-resizer')
    expect(edges).toHaveLength(1)
    expect(edges[0]).toHaveAttribute('data-edge', 'folder')
  })
})

/**
 * サムネイルを出さない、の実体（`ファイル閲覧で画像とHTMLも表示する` 設計§7-5）。
 *
 * **「出さない」は見た目では確かめられない。** 出ていないことを目で見ても、
 * 「まだ描かれていないだけ」と区別が付かない。**呼び出しの回数で言う。**
 */
describe('一覧は画像を先読みしない', () => {
  it('画像だらけのフォルダを描いても、画像を1枚も取りに行かない', async () => {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url)
        return new Response(
          JSON.stringify({
            path: ROOT,
            entries: [
              { name: '一枚目.png', kind: 'file', is_project: false },
              { name: '二枚目.jpg', kind: 'file', is_project: false },
              { name: '三枚目.svg', kind: 'file', is_project: false },
            ],
            truncated: false,
          }),
          { status: 200 },
        )
      }),
    )

    置く()
    await screen.findByText('一枚目.png')

    // **一覧の1回だけ。** 画像の数だけ問答が走ると、跨いだ配置では
    // 1件あたり最大5秒の時間切れがその数だけ並ぶ。
    //
    // **数えるのは一覧と中身の問答だけ。** サイドバーはエクスプローラ・VSCode で開く口
    // （`/open`）も1回聞く（サイドバーにエクスプローラで開くボタンが欲しい 設計§7-6）が、
    // それは画像の先読みとは関係が無い
    const 一覧と中身 = calls.filter((url) => !url.endsWith('/open'))
    expect(一覧と中身).toHaveLength(1)
    expect(calls.filter((url) => url.includes('as=raw'))).toHaveLength(0)
  })
})

/**
 * 器が1つであることの台帳（設計§3）。
 *
 * # なぜ画面を描いて確かめないのか
 *
 * **「2箇所に写しがある」は、描いても分からない。** 写しは同じものを描くので、
 * 片方だけ見ても両方見ても、食い違うまでは正しく見える。**食い違ってから気づく**
 * のでは遅く、しかもそのとき片方は普通に動いているので「直った」と読める。
 *
 * だからテキストで見る。出所は `web/src/roam.test.ts` ／ `tile.test.ts` の
 * 「定義をテキストとして確かめる」と同じ考え方。
 */

describe('広い窓で押しのける（場所取り）', () => {
  /*
    **狭い窓は被さったまま、広い窓では被せない**（設計§2 の 2026-08-27 の変更）。
    押しのけているのは、パネルの隣に置いた「場所取り」——パネル自身はフローの外に
    居続ける（`Sidebar.tsx` の JSDoc）。

    **どれだけ押しのけたかは、ここでは測れない。** jsdom は幅を常に 800・左端を常に 0
    で返すので、位置から出す経路は縮退した同じ数字しか通らない。実際に右へずれることは
    E2E でしか言えない。ここで見るのは**居ることと、綴りと、読み上げに出ないこと**。
  */
  it('サイドバーが開いていると、場所取りが出る', async () => {
    置く()

    await waitFor(() =>
      expect(screen.getByTestId('sidebar-space')).toBeInTheDocument(),
    )
  })

  it('畳んでいれば、場所取りは出ない', () => {
    置く({ open: false })

    expect(screen.queryByTestId('sidebar-space')).toBeNull()
  })

  it('場所取りは、フォルダの幅ぶんの場所を取る', async () => {
    置く()

    // 既定は 320px（`panelWidth.ts` の `PANEL_RANGE`）。**この幅ぶん右がずれる**
    await waitFor(() =>
      expect(screen.getByTestId('sidebar-space')).toHaveStyle({ width: '320px' }),
    )
  })

  it('場所取りは、狭い窓では消える綴りになっている', async () => {
    置く()

    /*
      **`hidden md:block` が安全弁。** 狭い窓では `display:none` になるので、
      framer が当てるインラインの `width` が1ピクセルも効かない——`fixed inset-0` へ
      `width` が加わると `right` が捨てられ、**全幅のドロワーが 320px の帯に化ける**
      という罠（フェーズ1 の実測）を、これで踏まずに済む
    */
    const space = await screen.findByTestId('sidebar-space')
    expect(space).toHaveClass('hidden')
    expect(space).toHaveClass('md:block')
  })

  it('場所取りは、読み上げには出ない', async () => {
    置く()

    // 見せるものが何も無く、場所を作ることだけが仕事なので
    const space = await screen.findByTestId('sidebar-space')
    expect(space).toHaveAttribute('aria-hidden')
  })
})

describe('狭い窓の膜', () => {
  /*
    **地が黒い画面では、目で見ても膜の有無が分からない。** 参考の動画を最初は「膜は
    無い」と読み違え、**フレームの画素を測って初めて**分かった——ヘッダも本文も入力欄も
    255→131・32→17 と同じ比で落ちており、**画面全体を覆う約半分の黒**だった。

    だから**綴りで見張る**。見た目の確認では戻されても気づけない。
  */
  it('サイドバーを開くと、膜が出る', async () => {
    置く()

    const 膜 = await screen.findByTestId('sidebar-scrim')
    expect(膜).toHaveClass('bg-black/50')
    // 広い窓では敷かない（あちらは押しのけるので、裏に隠れるものが無い）
    expect(膜).toHaveClass('md:hidden')
  })

  it('畳んでいれば、膜は出ない', () => {
    置く({ open: false })

    expect(screen.queryByTestId('sidebar-scrim')).toBeNull()
  })

  it('膜を押すと畳む', async () => {
    /*
      **参考の動画では確かめられていない**（閉じるボタンしか押されていない）。それでも
      入れるのは、**膜が裏への操作を塞ぐ**から——押しても何も起きない膜は行き止まりに
      なる。閉じるボタンと合わせて出口を2つ持たせる
    */
    const { toggles } = 置く()

    await userEvent.click(await screen.findByTestId('sidebar-scrim'))

    expect(toggles).toEqual(['toggle'])
  })

  it('縁に焦点を置いて → を押した幅を、そのまま覚える', async () => {
    置く()
    const edge = (await screen.findAllByTestId('files-resizer')).find((each) => each.dataset.edge === 'folder')!
    const before = Number(edge.getAttribute('aria-valuenow'))
    fireEvent.keyDown(edge, { key: 'ArrowRight' })
    expect(Number(edge.getAttribute('aria-valuenow'))).toBe(before + 16)
    expect(localStorage.getItem('agentdashboard.project-files-width')).toContain(String(before + 16))
  })

  it('膜が出ている狭い窓では、Esc で畳む。広い窓では何もしない', async () => {
    const { toggles } = 置く()
    await screen.findByTestId('sidebar-scrim')
    const original = globalThis.matchMedia
    globalThis.matchMedia = ((query: string) => ({ ...original(query), matches: true })) as typeof globalThis.matchMedia
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(toggles).toEqual([])
    globalThis.matchMedia = original
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(toggles).toEqual(['toggle'])
  })

  it('膜は、読み上げには出ない', async () => {
    置く()

    expect(await screen.findByTestId('sidebar-scrim')).toHaveAttribute('aria-hidden')
  })
})

describe('器が1つであること', () => {
  /**
   * コメントを落とす。**中に `<aside>` と書いてある**ので、先に消さないと自分の
   * 説明文を拾ってしまう（出所は `roam.test.ts` の `素のCSS`）。
   */
  const 素のコード = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

  const 読む = (path: string) =>
    素のコード(readFileSync(resolve(process.cwd(), 'src', path), 'utf8'))

  const 画面 = {
    'PJT 専用画面': 読む('components/GroupView/GroupView.tsx'),
    'セッション専用画面': 読む('components/SessionView/SessionView.tsx'),
  }

  it('どちらの画面も、同じところで区画を組み立てている', () => {
    /*
      **器が1つの `<div>` であることではなく、状態が1箇所にあることを見る**
      （`useFilesParts` の JSDoc）。中身の列だけレールの中へ入れたので、
      2つの子は別々の親へ行く——それでも**組み立てているのは1箇所**である
    */
    for (const [名前, 中身] of Object.entries(画面)) {
      expect(中身, `${名前} が useFilesParts を使っていること`).toContain(
        'useFilesParts(',
      )
    }
  })

  /*
    **どちらの画面にもレールが在る**（`スマホでファイルビュアを開くと画面が崩れる`
    設計§2）。**2026-09-04 まではセッション専用画面に無く、ここも PJT 専用画面しか
    見ていなかった**——その結果、狭い窓でセッションの面が 0px まで潰れる不具合を、
    このテストは1度も捕まえられなかった。**片方だけ見る形に戻さないこと。**

    ここが見るのは**置き場所**だけ。**幅そのものは jsdom では測れない**（配置を
    持たないので 0 を返す）ので、E2E が受け持つ（設計§9）。
  */
  const レールの目印 = {
    'PJT 専用画面': 'data-testid="group-rail"',
    'セッション専用画面': 'data-testid="session-rail"',
  } as const

  /**
   * **レールを置いている場所**（呼び出し側）と、**そこへ何を渡しているか**。
   *
   * # 目印の位置では見られない
   *
   * セッション専用画面のレールは**ファイルの末尾で定義したローカル部品**なので、
   * `data-testid="session-rail"` が出てくるのは**呼び出し側よりずっと後ろ**である。
   * 目印から後ろを切り出す形だと、**呼び出し側でサイドバーをレールの中へ入れても
   * 素通りする**——「レールの外に置いてある」を主張しているのに、何も見張っていない
   * 状態になっていた（レビューで指摘され、実際に骨抜きだった）。
   *
   * **だから画面ごとに「レールが始まる字」と「列を渡す字」を持つ。**
   */
  const レール = {
    'PJT 専用画面': { 始まり: 'data-testid="group-rail"', 列: '{column}' },
    'セッション専用画面': { 始まり: '<SessionRail', 列: 'column={column}' },
  } as const
  const 取る = (名前: string) => レール[名前 as keyof typeof レール]

  it('中身の列は、どちらの画面でもレールへ渡っている', () => {
    for (const [名前, 中身] of Object.entries(画面)) {
      const { 始まり, 列 } = 取る(名前)
      const 位置 = 中身.indexOf(始まり)
      expect(位置, `${名前} にレールが在ること`).toBeGreaterThan(-1)
      expect(
        中身.slice(位置),
        `${名前} がレールへ列を渡していること`,
      ).toContain(列)
    }
  })

  it('サイドバーは、どちらの画面でもレールの外に置いてある', () => {
    /*
      一緒に流れると、横へ動かしたとき左から出ているものが画面から消える。

      **呼び出し側の並びで見る。** サイドバーはレールが始まる字より前に居なければ
      ならない——`{!compact && sidebar}` と `{sidebar}` で綴りが違うので、
      画面ごとの字ではなく `sidebar` という語の**最後の出現**で測る。
    */
    for (const [名前, 中身] of Object.entries(画面)) {
      const { 始まり } = 取る(名前)
      expect(
        中身.lastIndexOf('sidebar'),
        `${名前} のサイドバーがレールより前＝レールの外に居ること`,
      ).toBeLessThan(中身.indexOf(始まり))
    }
  })

  it('レールに位置の基準を持たせていない', () => {
    /*
      **十字ボタンの重なりの基準はセッションの面**（十字ボタン設計§10）。レールに
      `relative` を付けると、より近い祖先ができて基準がずれる。PJT 専用画面の
      レールも同じ理由で持っていない。

      ここは**実物の要素**を見たいので、呼び出し側ではなく目印の側から測る。
    */
    for (const [名前, 中身] of Object.entries(画面)) {
      const 目印 = レールの目印[名前 as keyof typeof レールの目印]
      const 開始 = 中身.indexOf(目印)
      expect(開始, `${名前} にレールの目印が在ること`).toBeGreaterThan(-1)
      // 目印からクラス名の終わりまでを切り出して、その中だけを見る
      const 断片 = 中身.slice(開始, 中身.indexOf('>', 開始))
      expect(断片, `${名前} のレールに relative が無いこと`).not.toMatch(
        /className="[^"]*\brelative\b/,
      )
    }
  })

  it('`<aside>` の写しが、どちらにも残っていない', () => {
    // 移設前はここに**クラス文字列まで一字一句同じもの**が2つあった。
    // 戻すと、片方だけ直る形がまた作れてしまう
    for (const [名前, 中身] of Object.entries(画面)) {
      expect(中身, `${名前} に <aside> が残っていないこと`).not.toContain(
        '<aside',
      )
      expect(中身, `${名前} に project-files-panel が残っていないこと`).not.toContain(
        'project-files-panel',
      )
    }
  })

  it('切り替えボタンも、どちらの画面も同じ部品を使っている', () => {
    for (const [名前, 中身] of Object.entries(画面)) {
      expect(中身, `${名前} が FilesToggle を使っていること`).toContain(
        '<FilesToggle',
      )
      expect(中身, `${名前} に ☰ の直書きが残っていないこと`).not.toContain(
        'project-files-toggle',
      )
    }
  })

  it('取り合いの器が、レールと中身の列の基準になっている', () => {
    // **サイドバーの基準ではない**（広い画面では `md:fixed` で窓に固定。要望51）。
    // ここへ `relative` を置くのは、レールと中身の列を寄せるため
    for (const [名前, 中身] of Object.entries(画面)) {
      expect(中身, `${名前} の取り合いの器に relative があること`).toContain(
        'className="relative flex min-h-0 flex-1"',
      )
    }
  })
})

/**
 * タブの並び（`サイドバーで開いたファイルを、タブで並べて切り替える` テスト計画
 * フェーズ2）。
 *
 * **この工事は「1枚しか持てない」を「並びを持つ」へ広げるものなので、落ちるのは境目
 * である。** 0枚・1枚・最後の1枚・既に開いているものをもう一度、の4つを厚く見る。
 */
describe('タブ', () => {
  /** サイドバーからファイルを開く。**中クリックの道は別イシューの担当** */
  async function 開く(name: string) {
    await userEvent.click(await screen.findByRole('link', { name }))
  }

  function タブの並び(): string[] {
    return screen
      .queryAllByTestId('file-tab')
      .map((el) => el.getAttribute('data-path') ?? '')
  }

  function 選ばれている(): string | null {
    const 当たり = screen
      .queryAllByTestId('file-tab')
      .find((el) => el.getAttribute('aria-selected') === 'true')
    return 当たり?.getAttribute('data-path') ?? null
  }

  function 回数(): number {
    return Number(screen.getByTestId('picked-count').textContent)
  }

  it('1枚選ぶとタブが1枚になり、列が出る', async () => {
    置く()
    await 開く('計画.md')

    await screen.findByTestId('file-view')
    expect(タブの並び()).toEqual([`${ROOT}/計画.md`])
    expect(選ばれている()).toBe(`${ROOT}/計画.md`)
  })

  it('続けて別のファイルを選ぶと2枚になり、前のものが残る', async () => {
    /*
      **この工事の本体。** これまでは前に見ていたものが黙って消えていた——
      `要件.md` と `計画.md` を見比べる、という**この道具の使われ方そのもの**が
      成立していなかった。
    */
    覚えさせる({ picks: [`${ROOT}/先.md`], pick: `${ROOT}/先.md` })
    置く()
    await screen.findByTestId('file-view')

    await 開く('計画.md')

    expect(タブの並び()).toEqual([`${ROOT}/先.md`, `${ROOT}/計画.md`])
    expect(選ばれている()).toBe(`${ROOT}/計画.md`)
  })

  it('既に開いているファイルを選ぶと、枚数は増えない', async () => {
    置く()
    await 開く('計画.md')
    await screen.findByTestId('file-view')

    await 開く('計画.md')

    expect(タブの並び()).toEqual([`${ROOT}/計画.md`])
  })

  it('既に開いているファイルを選んでも「選んだ回数」は増える', async () => {
    /*
      **ここが最も落ちやすい**（要件の完了条件2）。タブを入れると「同じファイルを
      押しても何も起きない」にしたくなるが、**枚数が増えるかどうかと、レールを寄せる
      かどうかは別の話である。**

      押すのは「そのファイルを見たい」という意思表示なので、いま開いているものと
      同じかどうかは関係ない——**セッション側へ払ったまま同じファイルを押した人が、
      何も起きないのを見ることになる**（`lib/snapToFile.ts`）。
    */
    置く()
    await 開く('計画.md')
    await screen.findByTestId('file-view')
    const 前 = 回数()

    await 開く('計画.md')

    expect(回数()).toBe(前 + 1)
  })

  it('復元で戻したときは「選んだ回数」が増えない', async () => {
    // **人が押した瞬間ではない**（設計§5）
    覚えさせる({ picks: [`${ROOT}/計画.md`], pick: `${ROOT}/計画.md` })
    置く()
    await screen.findByTestId('file-view')

    expect(回数()).toBe(0)
  })

  it('閉じたときも「選んだ回数」が増えない', async () => {
    置く()
    await 開く('計画.md')
    await screen.findByTestId('file-view')
    const 前 = 回数()

    await userEvent.click(screen.getByTestId('file-close'))

    expect(回数()).toBe(前)
  })

  it('選ばれているタブを閉じると、右隣へ移る', async () => {
    覚えさせる({
      picks: [`${ROOT}/a.md`, `${ROOT}/b.md`, `${ROOT}/c.md`],
      pick: `${ROOT}/b.md`,
    })
    置く()
    await screen.findByTestId('file-view')

    await userEvent.click(
      screen.getAllByTestId('file-tab-close').find(
        (el) => el.getAttribute('data-path') === `${ROOT}/b.md`,
      )!,
    )

    expect(タブの並び()).toEqual([`${ROOT}/a.md`, `${ROOT}/c.md`])
    expect(選ばれている()).toBe(`${ROOT}/c.md`)
  })

  it('いちばん右のタブを閉じると、左隣へ移る', async () => {
    覚えさせる({
      picks: [`${ROOT}/a.md`, `${ROOT}/b.md`],
      pick: `${ROOT}/b.md`,
    })
    置く()
    await screen.findByTestId('file-view')

    await userEvent.click(
      screen.getAllByTestId('file-tab-close').find(
        (el) => el.getAttribute('data-path') === `${ROOT}/b.md`,
      )!,
    )

    expect(選ばれている()).toBe(`${ROOT}/a.md`)
  })

  it('選ばれていないタブを閉じても、選択は動かない', async () => {
    覚えさせる({
      picks: [`${ROOT}/a.md`, `${ROOT}/b.md`],
      pick: `${ROOT}/b.md`,
    })
    置く()
    await screen.findByTestId('file-view')

    await userEvent.click(
      screen.getAllByTestId('file-tab-close').find(
        (el) => el.getAttribute('data-path') === `${ROOT}/a.md`,
      )!,
    )

    expect(選ばれている()).toBe(`${ROOT}/b.md`)
  })

  it('最後の1枚を閉じると、列ごと消える', async () => {
    // **空のタブ帯だけが残らない**（要件の完了条件4）
    置く()
    await 開く('計画.md')
    await screen.findByTestId('file-view')

    await userEvent.click(screen.getByTestId('file-tab-close'))

    expect(screen.queryByTestId('file-column')).toBeNull()
    expect(screen.getByTestId('folder-browser')).toBeInTheDocument()
  })

  it('「ファイルの列を閉じる」は、タブが何枚あっても全部畳む', async () => {
    // **タブの ✕ とは別物。** 10枚あるときに1枚ずつ閉じるのが苦行だから残してある
    覚えさせる({
      picks: [`${ROOT}/a.md`, `${ROOT}/b.md`, `${ROOT}/c.md`],
      pick: `${ROOT}/a.md`,
    })
    置く()
    await screen.findByTestId('file-view')

    await userEvent.click(screen.getByTestId('file-close'))

    expect(screen.queryByTestId('file-column')).toBeNull()
  })

  it('タブを押すと、そのタブへ移る', async () => {
    覚えさせる({
      picks: [`${ROOT}/a.md`, `${ROOT}/b.md`],
      pick: `${ROOT}/a.md`,
    })
    置く()
    await screen.findByTestId('file-view')

    await userEvent.click(
      screen
        .getAllByTestId('file-tab')
        .find((el) => el.getAttribute('data-path') === `${ROOT}/b.md`)!,
    )

    expect(選ばれている()).toBe(`${ROOT}/b.md`)
    expect(screen.getByTestId('file-view')).toHaveAttribute(
      'data-path',
      `${ROOT}/b.md`,
    )
  })

  it('復元したタブが読めなければ、そのタブだけ消える', async () => {
    // **他のタブは読めているので、巻き添えにしない**
    失敗 = { [`${ROOT}/壊.md`]: 500 }
    覚えさせる({
      picks: [`${ROOT}/壊.md`, `${ROOT}/生.md`],
      pick: `${ROOT}/壊.md`,
    })
    置く()

    await waitFor(() => {
      expect(タブの並び()).toEqual([`${ROOT}/生.md`])
    })
    expect(選ばれている()).toBe(`${ROOT}/生.md`)
  })

  it('人が押したタブが読めなくても、タブは残って理由が出る', async () => {
    // **押した人には理由を見せる**（設計§6-5）。畳むと何が起きたか分からない
    失敗 = { [`${ROOT}/計画.md`]: 500 }
    置く()
    await 開く('計画.md')

    expect(await screen.findByTestId('file-error')).toBeInTheDocument()
    expect(タブの並び()).toEqual([`${ROOT}/計画.md`])
  })

  it('復元したタブが「無い」ときだけ、覚えからも落ちる', async () => {
    // 寝ている PC で忘れると、起きたときに戻れなくなる（設計§6-5）
    失敗 = { [`${ROOT}/無い.md`]: 404 }
    覚えさせる({
      picks: [`${ROOT}/無い.md`, `${ROOT}/生.md`],
      pick: `${ROOT}/無い.md`,
    })
    置く()

    await waitFor(() => {
      expect(タブの並び()).toEqual([`${ROOT}/生.md`])
    })
    expect(覚えている().picks).toEqual([`${ROOT}/生.md`])
  })

  it('復元したタブが「読めない」だけなら、覚えには残る', async () => {
    失敗 = { [`${ROOT}/読めない.md`]: 503 }
    覚えさせる({
      picks: [`${ROOT}/読めない.md`, `${ROOT}/生.md`],
      pick: `${ROOT}/読めない.md`,
    })
    置く()

    await waitFor(() => {
      expect(タブの並び()).toEqual([`${ROOT}/生.md`])
    })
    expect(覚えている().picks).toEqual([
      `${ROOT}/読めない.md`,
      `${ROOT}/生.md`,
    ])
  })

  it('「読めない」で畳んだあと、別のタブを押しても覚えから消えない', async () => {
    /*
      **レビューで見つかった穴**（2026-09-08）。畳んだタブを状態から丸ごと外していた
      ので、**次に何か押した瞬間に、そのとき生きている並びで上書きされて消えていた**
      ——「寝ている PC で忘れると、起きたときに戻る先が消える」（設計§6-5）という
      保証が、**次の1クリックまでしか持たなかった。**

      いまは畳んだタブを**印つきで並びに残す**ので、どの手が書いても一緒に運ばれる。
    */
    失敗 = { [`${ROOT}/眠い.md`]: 503 }
    覚えさせる({
      picks: [`${ROOT}/眠い.md`, `${ROOT}/生.md`],
      pick: `${ROOT}/眠い.md`,
    })
    置く()

    await waitFor(() => {
      expect(タブの並び()).toEqual([`${ROOT}/生.md`])
    })

    // ここで1回押す。**これで消えていた**
    await userEvent.click(screen.getByTestId('file-tab'))

    expect(覚えている().picks).toEqual([`${ROOT}/眠い.md`, `${ROOT}/生.md`])
  })

  it('畳んだタブは帯に出ないが、押し直せば表へ戻る', async () => {
    // **人が「見たい」と言っているので、読めなかった過去より新しい意思表示が強い**
    失敗 = { [`${ROOT}/計画.md`]: 503 }
    覚えさせる({ picks: [`${ROOT}/計画.md`], pick: `${ROOT}/計画.md` })
    置く()

    await waitFor(() => {
      expect(screen.queryByTestId('file-column')).toBeNull()
    })

    失敗 = {}
    await 開く('計画.md')

    expect(タブの並び()).toEqual([`${ROOT}/計画.md`])
  })

  it('並べ替えると、順序が覚えに残る', async () => {
    // **読み込み直しても並びが戻る**ところまでが1組（利用者の指定・2026-09-08）
    覚えさせる({
      picks: [`${ROOT}/a.md`, `${ROOT}/b.md`, `${ROOT}/c.md`],
      pick: `${ROOT}/a.md`,
    })
    置く()
    await screen.findByTestId('file-view')

    screen.getAllByTestId('file-tab')[0]!.focus()
    await userEvent.keyboard('{Control>}{Shift>}{ArrowRight}{/Shift}{/Control}')

    expect(タブの並び()).toEqual([
      `${ROOT}/b.md`,
      `${ROOT}/a.md`,
      `${ROOT}/c.md`,
    ])
    expect(覚えている().picks).toEqual([
      `${ROOT}/b.md`,
      `${ROOT}/a.md`,
      `${ROOT}/c.md`,
    ])
    // **選択は動かさない。** 動かしたのは並びであって、見ているものではない
    expect(選ばれている()).toBe(`${ROOT}/a.md`)
  })

  it('畳んだタブは、並べ替えても居場所が変わらない', async () => {
    /*
      **位置は「帯に見えている並び」で来る。** 畳んだタブ（読めなくて隠しているもの）を
      そのまま全体の並びへ当てると1つずれ、**起きたときに戻る並びが押した覚えの無い形**
      になる。
    */
    失敗 = { [`${ROOT}/眠い.md`]: 503 }
    覚えさせる({
      picks: [`${ROOT}/眠い.md`, `${ROOT}/a.md`, `${ROOT}/b.md`],
      pick: `${ROOT}/眠い.md`,
    })
    置く()
    await waitFor(() => {
      expect(タブの並び()).toEqual([`${ROOT}/a.md`, `${ROOT}/b.md`])
    })

    screen.getAllByTestId('file-tab')[0]!.focus()
    await userEvent.keyboard('{Control>}{Shift>}{ArrowRight}{/Shift}{/Control}')

    expect(タブの並び()).toEqual([`${ROOT}/b.md`, `${ROOT}/a.md`])
    // 畳んだ1枚は先頭のまま
    expect(覚えている().picks).toEqual([
      `${ROOT}/眠い.md`,
      `${ROOT}/b.md`,
      `${ROOT}/a.md`,
    ])
  })

  it('相手が変わると、並びが作り直される', async () => {
    // **前の PJT のファイルを読みに行かない**（描画中に直す）
    /*
      **2行を一度に置く。** `覚えさせる` は表ごと書き換えるので、2回呼ぶと
      1つ目の行が消える（実際に踏んだ）。
    */
    globalThis.localStorage.setItem(
      'agentdashboard.project-files-place',
      JSON.stringify({
        [JSON.stringify(['local', ROOT])]: {
          picks: [`${ROOT}/a.md`],
          pick: `${ROOT}/a.md`,
        },
        [JSON.stringify(['local', '/home/me/dev/別'])]: {
          picks: ['/home/me/dev/別/b.md'],
          pick: '/home/me/dev/別/b.md',
        },
      }),
    )

    const { view } = 置く()
    await screen.findByTestId('file-view')
    expect(タブの並び()).toEqual([`${ROOT}/a.md`])

    view.rerender(
      <Placement
        host="local"
        project="/home/me/dev/別"
        open
        onToggle={() => {}}
      />,
    )

    await waitFor(() => {
      expect(タブの並び()).toEqual(['/home/me/dev/別/b.md'])
    })
  })

  it('読み込み直すと、開いていたタブが順序ごと戻る', async () => {
    // **`localStorage` に残るので、タブを開き直しても同じところから続けられる**
    置く()
    await 開く('計画.md')
    await screen.findByTestId('file-view')
    // **フォルダは押す的が違う**（リンクになるのはファイルだけ）
    await userEvent.click(await screen.findByRole('button', { name: 'MyDocs' }))
    await waitFor(() => expect(行(`${ROOT}/MyDocs/計画.md`)).toBeInTheDocument())
    await userEvent.click(行(`${ROOT}/MyDocs/計画.md`))

    const 覚え = 覚えている()
    expect(覚え.picks).toHaveLength(2)
    expect(覚え.pick).toBe(`${ROOT}/MyDocs/計画.md`)
  })
})

describe('名前が変わったときのタブ（設計§8-6。TP4-5）', () => {
  it('フォルダの名前を変えると、その下のタブのパスが付け替わり、選択も付いてくる（閉じない・境界は越えない）', async () => {
    覚えさせる({
      picks: [
        `${ROOT}/MyDocs/x.md`,
        `${ROOT}/MyDocs/y.md`,
        `${ROOT}/MyDocs2/z.md`,
      ],
      pick: `${ROOT}/MyDocs/x.md`,
    })
    /*
      **この試験だけ口を差し替える。** `writable` を返し、改名の POST に答える
      必要があるため（下の `beforeEach` の口は一覧を固定で返す）
    */
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = new URL(url, 'http://x')
        if (url.includes('/entry/rename')) {
          const 元 = u.searchParams.get('path') ?? ''
          const 名前 = u.searchParams.get('name') ?? ''
          const 後 = 元.slice(0, 元.lastIndexOf('/') + 1) + 名前
          return new Response(JSON.stringify({ path: 後, kind: 'dir' }), {
            status: 200,
          })
        }
        if (url.includes('/file?')) {
          const path = u.searchParams.get('path') ?? ''
          return new Response(
            JSON.stringify({ path, text: '# 中身\n', truncated: false, bytes: 8 }),
            { status: 200 },
          )
        }
        const at = u.searchParams.get('path') ?? ROOT
        return new Response(
          JSON.stringify({
            path: at,
            entries:
              at === ROOT
                ? [
                    { name: 'MyDocs', kind: 'dir', is_project: false, writable: true },
                    { name: '計画.md', kind: 'file', is_project: false, writable: true },
                  ]
                : [],
            truncated: false,
            writable: at === ROOT,
          }),
          { status: 200 },
        )
      }),
    )
    置く()
    await screen.findByTestId('file-view')

    await userEvent.pointer({ keys: '[MouseRight]', target: 行(`${ROOT}/MyDocs`) })
    await userEvent.click(await screen.findByTestId('folder-menu-rename'))
    const 入力 = (await screen.findByTestId('folder-name-input')) as HTMLInputElement
    await userEvent.clear(入力)
    await userEvent.type(入力, 'MyDev{Enter}')

    await waitFor(() =>
      expect(覚えている().picks).toEqual([
        `${ROOT}/MyDev/x.md`,
        `${ROOT}/MyDev/y.md`,
        // **頭が同じ兄弟（`MyDocs2`）は巻き込まない**
        `${ROOT}/MyDocs2/z.md`,
      ]),
    )
    expect(覚えている().pick).toBe(`${ROOT}/MyDev/x.md`)
    // **閉じない**（2枚のまま）・選んでいる1枚の中身も付け替わる
    expect(screen.getByTestId('file-view')).toHaveAttribute(
      'data-path',
      `${ROOT}/MyDev/x.md`,
    )
  })

  it('フォルダを消すと、その下のタブは閉じ、兄弟のタブは残る（追記 2026-12-01）', async () => {
    覚えさせる({
      picks: [
        `${ROOT}/MyDocs/x.md`,
        `${ROOT}/MyDocs/y.md`,
        `${ROOT}/MyDocs2/z.md`,
      ],
      pick: `${ROOT}/MyDocs/x.md`,
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = new URL(url, 'http://x')
        const method = init?.method ?? 'GET'
        if (u.pathname.endsWith('/entry') && method === 'DELETE') {
          return new Response(
            JSON.stringify({ path: u.searchParams.get('path') ?? '', kind: 'dir' }),
            { status: 200 },
          )
        }
        if (url.includes('/file?')) {
          const path = u.searchParams.get('path') ?? ''
          return new Response(
            JSON.stringify({ path, text: '# 中身\n', truncated: false, bytes: 8 }),
            { status: 200 },
          )
        }
        const at = u.searchParams.get('path') ?? ROOT
        return new Response(
          JSON.stringify({
            path: at,
            entries:
              at === ROOT
                ? [
                    { name: 'MyDocs', kind: 'dir', is_project: false, writable: true },
                    { name: '計画.md', kind: 'file', is_project: false, writable: true },
                  ]
                : [],
            truncated: false,
            writable: at === ROOT,
          }),
          { status: 200 },
        )
      }),
    )
    置く()
    await screen.findByTestId('file-view')

    await userEvent.pointer({ keys: '[MouseRight]', target: 行(`${ROOT}/MyDocs`) })
    await userEvent.click(await screen.findByTestId('folder-menu-delete'))
    await userEvent.click(await screen.findByTestId('folder-menu-delete-confirm'))

    await waitFor(() =>
      expect(覚えている().picks).toEqual([
        // 頭が同じ兄弟（`MyDocs2`）は巻き込まない
        `${ROOT}/MyDocs2/z.md`,
      ]),
    )
    // 選んでいたタブは消えたので、残った先頭（兄弟のタブ）へ移る
    expect(覚えている().pick).toBe(`${ROOT}/MyDocs2/z.md`)
  })
})

describe('PJT タブの裏から戻る', () => {
  const タブたち = () => screen.queryAllByTestId('file-tab').map((tab) => tab.textContent)

  function Tab器({ 表 }: { 表: boolean }) {
    const scope = useRef<PjtTabScope>({ hidden: false, portal: null })
    scope.current.hidden = !表
    return (
      <PjtTabScopeProvider value={scope.current}>
        <Activity mode={表 ? 'visible' : 'hidden'}>
          <Placement host="local" project={ROOT} open={false} onToggle={() => {}} />
        </Activity>
      </PjtTabScopeProvider>
    )
  }

  it('裏に居る間に別の画面で足したファイルが、戻ると並びに出る', async () => {
    覚えさせる({ picks: [`${ROOT}/a.md`], pick: `${ROOT}/a.md` })
    const view = render(<Tab器 表 />)
    await waitFor(() => expect(タブたち()).toEqual(['a.md']))

    view.rerender(<Tab器 表={false} />)
    覚えさせる({ picks: [`${ROOT}/a.md`, `${ROOT}/b.md`], pick: `${ROOT}/b.md` })
    view.rerender(<Tab器 表 />)
    await waitFor(() => expect(タブたち()).toEqual(['a.md', 'b.md']))

    act(() => requestOpenFile(`${ROOT}/c.md`))
    expect(覚えている().picks).toEqual([`${ROOT}/a.md`, `${ROOT}/b.md`, `${ROOT}/c.md`])
  })

  it('覚えの行が無ければ、戻っても並びは消えない', async () => {
    覚えさせる({ picks: [`${ROOT}/a.md`], pick: `${ROOT}/a.md` })
    const view = render(<Tab器 表 />)
    await waitFor(() => expect(タブたち()).toEqual(['a.md']))

    view.rerender(<Tab器 表={false} />)
    globalThis.localStorage.clear()
    view.rerender(<Tab器 表 />)

    expect(タブたち()).toEqual(['a.md'])
  })

  it('同じ並びなら、戻っても押した1枚の印（復元ではない）が保たれる', () => {
    覚えさせる({ picks: [`${ROOT}/a.md`], pick: `${ROOT}/a.md` })
    const scope: PjtTabScope = { hidden: false, portal: null }
    let 表 = true
    function Wrapper({ children }: { children: ReactNode }) {
      scope.hidden = !表
      return (
        <PjtTabScopeProvider value={scope}>
          <Activity mode={表 ? 'visible' : 'hidden'}>{children}</Activity>
        </PjtTabScopeProvider>
      )
    }
    const { result, rerender } = renderHook(
      () => useFilesParts({ host: 'local', project: ROOT, open: false, onToggle: () => {} }),
      { wrapper: Wrapper },
    )
    const 読めない時の手 = () =>
      (result.current.column as ReactElement<{ onUnreadable?: unknown }>).props.onUnreadable
    expect(読めない時の手()).toBeDefined()
    act(() => requestOpenFile(`${ROOT}/a.md`))
    expect(読めない時の手()).toBeUndefined()

    表 = false
    rerender()
    表 = true
    rerender()

    expect(読めない時の手()).toBeUndefined()
  })
})
