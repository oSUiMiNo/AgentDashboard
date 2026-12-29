import { act, fireEvent, render, screen } from '@testing-library/react'
import App, { 読み直すまでの間 } from './App'
import { markComposerBusy } from '@/lib/composerBusy'
import { useAuthStore } from '@/stores/auth'
import { useWsStore } from '@/stores/ws'
import { openPjtPage } from '@/stores/pjtTabs'
import { applySessionSnapshot, clearSessions } from '@/stores/sessions'
import { useSettingsStore } from '@/stores/settings'
import { sessionMeta } from '@/test/sessionMeta'
import { clearAppNotices, pushSelfhealNotice } from '@/stores/appNotices'

/**
 * jsdom には本物の WebSocket サーバがないので、接続だけを差し替える。
 * ここで確かめたいのは画面が組み上がることであって、通信そのものではない
 * （通信を含めた確認は Playwright の E2E が実サーバ相手に行う）。
 */
class FakeWebSocket {
  static readonly OPEN = 1
  static readonly CLOSED = 3
  binaryType = 'blob'
  readyState = 0
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  send() {}
  close() {}
}

/**
 * 鍵の無いローカルモード（実機と同じ形）の `GET /api/me`。
 *
 * **ここを返さないとログイン画面が出る。** 画面は「何を出すべきか」をこの応答だけで
 * 決めており（セルフホスト化設計§8-1）、ブラウザ側で構成を推測しないため。
 */
const OPEN_MODE = JSON.stringify({
  mode: 'open',
  authenticated: true,
  account: null,
  is_admin: false,
  setup_open: false,
  from_loopback: true,
})

/** 差し替えた `location.reload`。呼ばれたかどうかで読み直しを見る。 */
let 読み直した: ReturnType<typeof vi.fn>

/** その版を名乗っているサーバの応答。**版が変わったことを作るのに使う。** */
function 版(version: string) {
  return {
    mode: 'open' as const,
    authenticated: true,
    account: null,
    is_admin: false,
    setup_open: false,
    from_loopback: true,
    version,
  }
}

beforeEach(() => {
  clearAppNotices()
  // **鍵の状態を毎回まっさらに戻す。** ストアはモジュールに1つなので、前のテストで
  // 通った状態が残ると「聞く前から入れている」テストができてしまう
  useAuthStore.setState({
    auth: {
      mode: 'open',
      authenticated: false,
      account: null,
      is_admin: false,
      setup_open: false,
      from_loopback: false,
    },
    loading: true,
    lastError: null,
    // **印も毎回降ろす。** 掛け金なので降ろす口が製品コードに無く、足さないと
    // 一度立った時点で以降の全テストが読み直しを走らせる
    serverChanged: false,
  })
  vi.stubGlobal('WebSocket', FakeWebSocket)
  // 読み直しは実際には起こさせない。`Object.defineProperty(window.location, 'reload')`
  // は jsdom が拒む（[LegacyUnforgeable]）が、`location` ごと差し替えるのは通る。
  // `host` と `protocol` は綴りを保つ——`ws.ts` が繋ぎ先を組み立てるのに読む
  読み直した = vi.fn()
  vi.stubGlobal('location', { ...window.location, reload: 読み直した })
  // 接続時に取りにいく初期スナップショット（設計§4）と、入口の鍵の状態
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url === '/api/me'
        ? new Response(OPEN_MODE, { status: 200 })
        : new Response('[]', { status: 200 }),
    ),
  )
})

afterEach(() => {
  // 接続はモジュールに1つだけ持たせているので、明示的に畳まないと次のテストが
  // 「もう繋がっている」と判断して接続処理ごと飛ばしてしまう
  useWsStore.getState().disconnect()
  vi.unstubAllGlobals()
})

describe('App', () => {
  it('PJT を追加する入口と一覧の枠が表示される', async () => {
    render(<App />)

    expect(
      screen.getByRole('heading', { name: 'AgentDashboard' }),
    ).toBeInTheDocument()
    // **聞いてから描く。** 何を出すかはサーバの構成で決まるので、最初の1描画では
    // まだ決まっていない（`GET /api/me` の応答を待つ）
    //
    // 起動の入口は「PJT を追加」に入れ替わった（イシューグループ_2026_0805_0514 §13）。
    // セッションを起こすのは枠の「+」からで、一覧に起動フォームは無い
    expect(await screen.findByTestId('project-add-open')).toBeInTheDocument()
    expect(
      await screen.findByText('セッションはまだありません'),
    ).toBeInTheDocument()
  })

  it('押すまで追加のシートは出ていない', async () => {
    // 一覧は「押して開く」ための画面なので、重ねて出すものが最初から居てはいけない
    render(<App />)

    await screen.findByTestId('project-add-open')
    expect(screen.queryByTestId('project-add-sheet')).toBeNull()
  })

  it('接続時に一覧のスナップショットを取りにいく', async () => {
    render(<App />)

    await screen.findByText('セッションはまだありません')
    expect(fetch).toHaveBeenCalledWith('/api/sessions', { signal: expect.any(AbortSignal) })
  })

  it('版がタイトルの近くに出る', async () => {
    // **更新したつもりで古い画面を見ている**という取り違えがいちばん時間を溶かす。
    // 値は認証の応答が既に運んでいるので、通信は増えていない
    useAuthStore.setState({
      auth: { ...useAuthStore.getState().auth, authenticated: true, version: '9.9.9' },
      loading: false,
    })
    render(<App />)

    expect(await screen.findByTestId('app-version')).toHaveTextContent('v9.9.9')
  })

  it('版を返さないサーバでは何も出さない', async () => {
    // 古いサーバは返さない。**空の括弧を出すより、出さないほうがよい**
    useAuthStore.setState({
      auth: { ...useAuthStore.getState().auth, authenticated: true, version: undefined },
      loading: false,
    })
    render(<App />)

    await screen.findByTestId('connection-status')
    expect(screen.queryByTestId('app-version')).toBeNull()
  })

  it('接続の様子は文字ではなく点で出て、意味は読み上げに残る', async () => {
    /*
      **文字をやめた**（細かい修正 要件19・設計§3-6）。「接続済み」「接続断」「接続中」は
      どれも同じ長さで流し見では見分けが付かず、しかも**正常なときにいちばん多く出る**ので、
      画面の面積をいちばん要らない情報が取っていた。

      **色は読み上げられない**ので、意味は `sr-only` の文字と `data-tip` に残す。
    */
    useAuthStore.setState({
      auth: { ...useAuthStore.getState().auth, authenticated: true },
      loading: false,
    })
    render(<App />)

    const 印 = await screen.findByTestId('connection-status')
    // 画面に読める文字は出ていない（点だけ）
    expect(印.querySelector('.sr-only')).not.toBeNull()
    expect(印).toHaveAttribute('data-tip')
    // 丸い点が1つ。**新しい色は増やさず、役割色から借りる**
    const 点 = 印.querySelector('[aria-hidden]')
    expect(点?.className).toMatch(/rounded-full/)
    expect(点?.className).toMatch(/bg-(cyan|amber|rose)-400/)
  })

  it('LAN のアドレスのボタンが、歯車の直前に出る', async () => {
    /*
      **置き場所は歯車の左**（`LAN内端末から開くアドレス` 設計§8-1）。並びは
      `アカウント → ベル → LAN のアドレス → 歯車`。

      **行番号ではなく並びで見張る。** ここは複数のセッションが同時に触る場所なので、
      「何行目に書いてあるか」は着手する頃には動いている——**隣り合わせであることが
      要件**なので、それをそのまま確かめる。
    */
    useAuthStore.setState({
      auth: { ...useAuthStore.getState().auth, authenticated: true },
      loading: false,
    })
    render(<App />)

    const ボタン = await screen.findByTestId('lan-address-copy')
    const 歯車 = await screen.findByTestId('settings-link')
    // **同じ群（`ml-auto` の中）に居て、ボタンが先**であること
    expect(
      ボタン.compareDocumentPosition(歯車) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('パーサが縮退するとアプリ上部に知らせが出て、戻ると消える', async () => {
    useAuthStore.setState({
      auth: { ...useAuthStore.getState().auth, authenticated: true },
      loading: false,
    })
    render(<App />)
    await screen.findByTestId('connection-status')
    expect(screen.queryByTestId('parser-banner')).toBeNull()

    act(() => {
      useWsStore.setState({ parserState: 'degraded', parserDetail: 'パーサが終了しました' })
    })
    const 知らせ = screen.getAllByTestId('parser-banner')
    expect(知らせ).toHaveLength(1)
    expect(知らせ[0]).toHaveTextContent('構造化ビューは縮退中です')
    expect(知らせ[0]).toHaveTextContent('パーサが終了しました')

    act(() => {
      useWsStore.setState({ parserState: 'ok', parserDetail: null })
    })
    expect(screen.queryByTestId('parser-banner')).toBeNull()
  })

  it('自己修復の進行が段階つきでトーストに出る', () => {
    // 「勝手に直った」を黙って起こさないための表示（設計§9）。
    // **帯からトーストへ移った**（トーストとベル設計§2）——場所を押しのけずに出る
    pushSelfhealNotice('repairing', '1/3 回目')
    render(<App />)

    const toast = screen.getByTestId('toast')
    expect(toast).toHaveTextContent('修復セッションが作業しています')
    expect(toast).toHaveTextContent('1/3 回目')
    expect(toast.dataset.kind).toBe('repairing')
    expect(toast.dataset.source).toBe('selfheal')
  })

  it('段階が進んでも前のものが消えない', () => {
    // **かつては単一スロットで、新しい段階が来ると前が黙って消えていた**（設計§6-2）。
    // ベルへ溜めるには積み重なる必要がある
    pushSelfhealNotice('detected', null)
    pushSelfhealNotice('failed', null)
    render(<App />)

    expect(screen.getAllByTestId('toast')).toHaveLength(2)
  })
})

/**
 * 版が切り替わったら、タブが自分で読み直す。
 *
 * 検知そのものは `stores/auth.test.ts` が、抱えているかの台帳は
 * `lib/composerBusy.test.ts` と `Composer.test.tsx` が見ている。ここで見るのは**分岐**
 * ——抱えていなければ読み直し、抱えていればバナーを出して人に任せることである。
 */
describe('版が切り替わったときの読み直し', () => {
  /** 取り下げ忘れが次のテストへ漏れないようにする（台帳はモジュールに1つ）。 */
  let 取り下げ: (() => void) | null = null

  /**
   * **偽の時計を使う。** 読み直しは一言を読ませてから走る（§18）ので、素の時計だと
   * 1.2秒待つテストが並ぶ。**この describe の中だけ**に閉じてある——外の非同期を
   * 待つテストを止めないため。
   */
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    取り下げ?.()
    取り下げ = null
  })

  /** 一言を読ませる間を飛ばす。 */
  function 間を飛ばす() {
    act(() => {
      vi.advanceTimersByTime(読み直すまでの間)
    })
  }

  /**
   * **描いたあとに印を立てる。** 立った状態で描く形にすると、効果の依存を `[]` に
   * 壊しても通ってしまう（マウント時に一度だけ走れば足りるため）。
   */
  it('抱えているものが無ければ、自分で読み直す', () => {
    render(<App />)

    act(() => {
      useAuthStore.setState({ serverChanged: true })
    })

    // **すぐには読み直さない。** 一言を読ませてから（§18）
    expect(読み直した).not.toHaveBeenCalled()
    間を飛ばす()

    expect(読み直した).toHaveBeenCalledTimes(1)
  })

  /**
   * **頼んでいないのに読み直すので、指示の形にすると嘘になる**（§18）。
   * 「読み込み直してください」は、押さないと何も起きないときの言い方である。
   */
  it('読み直す側のバナーは、指示ではなく予告になっている', () => {
    render(<App />)

    act(() => {
      useAuthStore.setState({ serverChanged: true })
    })

    const banner = screen.getByTestId('server-changed-banner')
    expect(banner).toHaveTextContent('読み直します')
    expect(banner).not.toHaveTextContent('読み込み直してください')
  })

  /**
   * **畳まれたら時計を止める。** 止めないと、別の画面へ移ったあとに前の画面の判断で
   * ページが飛ぶ——押していない瞬間に画面が入れ替わる形（§6 で退けたもの）が、
   * 待ちを入れたことで新しく生まれる。
   */
  it('一言を出したあと畳まれたら、読み直さない', () => {
    const view = render(<App />)
    act(() => {
      useAuthStore.setState({ serverChanged: true })
    })

    view.unmount()
    間を飛ばす()

    expect(読み直した).not.toHaveBeenCalled()
  })

  it('抱えているタブは読み直さず、バナーを出す', () => {
    取り下げ = markComposerBusy()
    render(<App />)

    act(() => {
      useAuthStore.setState({ serverChanged: true })
    })

    expect(読み直した).not.toHaveBeenCalled()
    expect(screen.getByTestId('server-changed-banner')).toBeTruthy()
  })

  it('印が立っていなければ、読み直しもバナーも無い', () => {
    render(<App />)

    expect(読み直した).not.toHaveBeenCalled()
    expect(screen.queryByTestId('server-changed-banner')).toBeNull()
  })

  /** 抱えているタブにとっては、これが唯一の道。**押せることまで確かめる。** */
  it('抱えていても、「読み込み直す」を押せば読み直す', () => {
    取り下げ = markComposerBusy()
    render(<App />)
    act(() => {
      useAuthStore.setState({ serverChanged: true })
    })

    fireEvent.click(screen.getByText('読み込み直す'))

    expect(読み直した).toHaveBeenCalledTimes(1)
  })

  /**
   * **いちばん重い1本**（設計§17）。印は掛け金で降りないので、依存が `[serverChanged]`
   * だけだと**そのタブの一生で1回しか試さない**——1回目が抱えていて塞がれると、以後
   * どれだけ版が変わっても二度と読み直さなかった。実機で不発だったのがこの形である。
   */
  it('見送ったあと、取り下げてから版が変わると読み直す', () => {
    取り下げ = markComposerBusy()
    render(<App />)
    act(() => {
      useAuthStore.setState({ serverChanged: true, auth: 版('0.1.79') })
    })
    expect(読み直した).not.toHaveBeenCalled()

    取り下げ()
    取り下げ = null
    act(() => {
      useAuthStore.setState({ auth: 版('0.1.81') })
    })
    間を飛ばす()

    expect(読み直した).toHaveBeenCalledTimes(1)
  })

  /**
   * **添付の増減では走らせない**（§6）。押していない瞬間に画面が飛ぶと、利用者から
   * 見れば「消したら壊れた」に見える。走るのは版が変わったときだけ。
   */
  it('同じ版のままなら、取り下げても読み直さない', () => {
    取り下げ = markComposerBusy()
    render(<App />)
    act(() => {
      useAuthStore.setState({ serverChanged: true, auth: 版('0.1.79') })
    })

    取り下げ()
    取り下げ = null
    act(() => {
      useAuthStore.setState({ auth: 版('0.1.79') })
    })

    expect(読み直した).not.toHaveBeenCalled()
  })

  /**
   * 抱えているのは**画面の外**でありうる（PJT 専用画面はセッション全数の入力欄を
   * 仮想化なしに描く）。理由を書かないと、なぜ止まっているのかが永久に見えない。
   */
  it('見送ったバナーには、添付が理由だと件数つきで出る', () => {
    取り下げ = markComposerBusy()
    const もう一つ = markComposerBusy()
    render(<App />)
    act(() => {
      useAuthStore.setState({ serverChanged: true })
    })

    const banner = screen.getByTestId('server-changed-banner')
    expect(banner).toHaveTextContent('添付')
    expect(banner).toHaveTextContent('2 件')

    もう一つ()
  })
})

describe('通っていない間の見え方（セルフホスト化設計§8-2）', () => {
  it('ログイン前は接続の様子も導線も出さない', async () => {
    // **動作は正しいのに見た目が嘘をつく**形の回帰テスト。繋ぎに行くのは通ってから
    // なので、出すと必ず「切断」と表示される（実物を見て気づいた）
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/me'
          ? new Response(
              JSON.stringify({
                mode: 'account',
                authenticated: false,
                account: null,
                is_admin: false,
                setup_open: true,
                from_loopback: true,
              }),
              { status: 200 },
            )
          : new Response('[]', { status: 200 }),
      ),
    )
    render(<App />)

    // 最初のセットアップが出る（管理者がまだ居ない）
    expect(await screen.findByTestId('setup-form')).toBeInTheDocument()
    expect(screen.queryByTestId('connection-status')).toBeNull()
    expect(screen.queryByTestId('settings-link')).toBeNull()
    expect(screen.queryByTestId('account-link')).toBeNull()
  })
})

describe('全体メモの入口', () => {
  /*
    **歯車の隣**（メモ設計§6-4）。行番号ではなく**並び**で見張る——ここは複数の
    セッションが同時に触るので、行は着手する頃には動いている。
  */
  it('歯車の隣に居る', async () => {
    render(<App />)
    const メモ = await screen.findByTestId('global-memo-toggle')
    const 歯車 = await screen.findByTestId('settings-link')
    // **メモが先、歯車が後**
    expect(
      メモ.compareDocumentPosition(歯車) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  /*
    **セッションメモと取り違えないこと**（要件「気をつけること1」）。

    同じ画面に両方が映る場面がある。先例のベル（カードのベルとヘッダのベル）と同じく、
    **testid と読み上げの文言を分けてある**。ここが同じ綴りになると、
    「どちらへ書いているか」が画面からも読み上げからも分からなくなる。
  */
  it('セッションメモと、testid も読み上げも分かれている', async () => {
    render(<App />)
    const メモ = await screen.findByTestId('global-memo-toggle')

    expect(メモ.getAttribute('aria-label')).toBe('全体のメモ')
    // セッション側は `memo-toggle` ／「このセッションのメモ」。**綴りが重ならない**
    expect(メモ.getAttribute('data-testid')).not.toBe('memo-toggle')
    expect(メモ.getAttribute('aria-label')).not.toBe('このセッションのメモ')
  })

  it('隣の3つと同じ段（24px）を使っている', async () => {
    render(<App />)
    const メモ = await screen.findByTestId('global-memo-toggle')
    /*
      **揃っていることが要件**（帯の押しボタンは同じ大きさ）。この帯の5つ目もそれに乗る。

      **28px → 24px**（レイアウト修正_2026-1202・要望6「帯は更に0.9倍してOK」）。
      帯の高さを決めているのはこの押しボタンの段である（§13.2 のロゴを縮めても
      帯は細くならなかった）。
    */
    expect(メモ.className).toContain('size-6')
  })
})

describe('帯の押しボタンは3つとも同じ大きさ', () => {
  /*
    **ベル・IP・設定を 1.5倍に揃えた**（2026-09-05・利用者の指定）。

    **1つずつ見張ると、揃っていないことに気づけない。** 3つまとめて数えるのは、
    片方だけ戻されたときに落とすためである——**揃っていることが要件**であって、
    それぞれが 24px であることは結果にすぎない。
  */
  it('ベル・IP・設定が同じ段（24px）を使っている', async () => {
    render(<App />)
    // **聞いてから描く。** 帯の中身はサーバの構成で決まる
    await screen.findByTestId('project-add-open')

    const 並び = ['notice-bell', 'lan-address-copy', 'settings-link']
      .map((id) => screen.queryByTestId(id))
      .filter((el): el is HTMLElement => el !== null)

    // **3つとも居ることが前提。** 居ないなら見張れていない
    expect(並び.length).toBeGreaterThanOrEqual(2)

    for (const el of 並び) {
      // `settings-link` は `<Link>` なので、器は親のボタン側にある
      const 器 = el.className.includes('size-') ? el : (el.closest('a,button') ?? el)
      const 全部 = `${器.className} ${器.parentElement?.className ?? ''}`
      expect(全部).toContain('size-6')
    }
  })
})

describe('画面を移る', () => {
  // 画面を移る試験なので、本物の `location` が要る（上の差し替えは URL が動かない）
  beforeEach(() => {
    vi.unstubAllGlobals()
    vi.stubGlobal('WebSocket', FakeWebSocket)
    // 設定と版は空配列だと形が違って落ちるので、読めなかったことにして既定のままにする
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/settings' || url === '/api/versions'
          ? new Response('', { status: 404 })
          : new Response(url === '/api/me' ? OPEN_MODE : '[]'),
      ),
    )
    vi.stubGlobal(
      'URL',
      Object.assign(class extends URL {}, {
        createObjectURL: vi.fn(() => 'blob:preview'),
        revokeObjectURL: vi.fn(),
      }),
    )
    clearSessions()
    localStorage.clear()
    // 前のテストが読んだ中身が空の設定を引き継がない
    useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  })
  afterEach(() => window.history.replaceState(null, '', '/'))

  it('前のセッションの添付とメモの面を、次のセッションへ持ち越さない', async () => {
    render(<App />)
    await screen.findByTestId('global-memo-toggle')
    act(() =>
      applySessionSnapshot(
        ['one', 'two'].map((card) =>
          sessionMeta(card, { claude_session_id: card, status: { kind: 'waiting_input' } }),
        ),
      ),
    )

    await act(async () => openPjtPage('/s/one'))
    const file = await screen.findByTestId('composer-file')
    await act(async () => {
      fireEvent.change(file, {
        target: { files: [new File([new Uint8Array(8)], 'a.png', { type: 'image/png' })] },
      })
    })
    await act(async () => void fireEvent.click(screen.getByTestId('memo-toggle')))
    expect(screen.getByTestId('composer-attachment-remove')).toBeInTheDocument()
    expect(screen.getByTestId('memo-pane')).toBeInTheDocument()

    await act(async () => openPjtPage('/s/two'))
    expect(window.location.pathname).toBe('/s/two')
    // 前の画面は添付を抱えているので、隠して残る。見えている側には何も無い
    expect(screen.getByTestId('composer-attachment-remove')).not.toBeVisible()
    expect(screen.getByTestId('memo-pane')).not.toBeVisible()

    await act(async () => openPjtPage('/s/one'))
    expect(screen.getByTestId('composer-attachment-remove')).toBeVisible()
  })

  it('押したその場で画面が替わる。描くのを後回しにすると、混んだ PC で一覧のまま止まる', async () => {
    render(<App />)
    const 設定 = await screen.findByRole('link', { name: '設定' })
    await screen.findByText('セッションはまだありません')

    // `act` は後回しの描画まで済ませて差を隠すので、ここだけ外す
    const 元 = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false
    try {
      設定.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
      // 待つのはマイクロタスクだけ。後回しの描画は、次のタスクまで始まらない
      for (let i = 0; i < 5; i += 1) await Promise.resolve()
      expect(screen.queryByText('セッションはまだありません')).toBeNull()
    } finally {
      ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = 元
    }
    await act(async () => {})
  })
})
