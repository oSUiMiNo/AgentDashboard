import { useSettingsStore } from './settings'

/**
 * 設定ストア（テスト計画フェーズ5「設定」）。
 *
 * 保存先が**サーバ**であることがこの機能の要点なので、「サーバへ書きにいくこと」と
 * 「サーバの応答で手元を作り直すこと」を固定する。ブラウザに持つと別のタブで
 * 食い違う（設計§8）。
 */

const INITIAL = useSettingsStore.getState().settings

beforeEach(() => {
  useSettingsStore.setState({
    settings: INITIAL,
    loading: true,
    lastError: null,
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('設定ストア', () => {
  it('サーバから読んだ値で作り直す', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              always_bypass_permissions: true,
              available_modes: ['default', 'bypassPermissions'],
            }),
            { status: 200 },
          ),
      ),
    )

    await useSettingsStore.getState().load()

    expect(fetch).toHaveBeenCalledWith('/api/settings')
    expect(useSettingsStore.getState().settings.always_bypass_permissions).toBe(
      true,
    )
    expect(useSettingsStore.getState().loading).toBe(false)
  })

  /*
    **旧版へ巻き戻したときに、面が落ちない**（レビュー対応5）。

    `version select` は実在する道なので、**古いサーバが `memo_limits` を返さない**
    ことがある。`undefined` のまま持つと**メモの面が丸ごと落ちる**——`??=` の列に
    他の4つが並んでいるのは、まさにこの事故を防ぐためである。
  */
  it('memo_limits を返さない旧版でも、既定で埋めて面を落とさない', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              always_bypass_permissions: false,
              available_modes: ['default'],
              // **memo_limits が無い。** 旧版のサーバはこのキーを知らない
            }),
            { status: 200 },
          ),
      ),
    )

    await useSettingsStore.getState().load()

    const limits = useSettingsStore.getState().settings.memo_limits
    expect(limits).toBeDefined()
    expect(limits.retention_days).toBeGreaterThan(0)
    expect(limits.max_bytes).toBeGreaterThan(0)
  })

  /*
    **ファイル閲覧の上限も、旧版は返さない**（ファイル閲覧の上限 テスト計画フェーズ6
    「古いサーバ（欄が無い答え）でも壊れない」）。

    選択肢を空で埋めるのは、選べない版で選べる顔をしないため。変えてよいとも言わない。
  */
  it('file_view を返さない旧版でも、暫定値で埋めて設定のカードを落とさない', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              always_bypass_permissions: false,
              available_modes: ['default'],
            }),
            { status: 200 },
          ),
      ),
    )

    await useSettingsStore.getState().load()

    const fileView = useSettingsStore.getState().settings.file_view
    expect(fileView).toBeDefined()
    expect(fileView.choices).toEqual([])
    expect(fileView.editable).toBe(false)
    expect(fileView.max_bytes).toBe(3 * 1024 * 1024)
    // 見せ方の対応も同じ形に落ちる（旧版は返さない）
    expect(useSettingsStore.getState().settings.file_modes).toEqual({})
  })

  /*
    **保存の応答も旧版なら欄が欠ける**（設計に無い。フェーズ6 で塞いだ落ち方）。

    以前は `load()` だけが欠けを埋め、`update()` は応答を**そのまま**入れていた。旧版の
    サーバで別の項目（ここではメモの保持）を保存すると、応答に `file_view` が無いまま入り、
    設定のカードが `undefined.choices` で落ちる。
  */
  it('保存の応答に file_view が無くても（旧版）、保存の後に埋まっている', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              always_bypass_permissions: false,
              available_modes: ['default'],
              memo_limits: { retention_days: 30, max_bytes: 1024 },
            }),
            { status: 200 },
          ),
      ),
    )

    const saved = await useSettingsStore
      .getState()
      .update({ memo_retention_days: 30 })

    expect(saved).toBe(true)
    const settings = useSettingsStore.getState().settings
    expect(settings.memo_limits.retention_days).toBe(30)
    expect(settings.file_view).toBeDefined()
    expect(settings.file_view.choices).toEqual([])
    expect(settings.file_modes).toEqual({})
  })

  it('読めなくても既定値のまま動く', async () => {
    // サーバが居なくても画面は出す。既定は**スキップしない側**（設計§9）
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('繋がらない')
      }),
    )

    await useSettingsStore.getState().load()

    expect(useSettingsStore.getState().settings.always_bypass_permissions).toBe(
      false,
    )
    expect(useSettingsStore.getState().loading).toBe(false)
  })

  it('トグルはサーバへ書きにいき、応答で手元を作り直す', async () => {
    // 引数の型を明示する。省略すると mock.calls の要素が空タプルとして推論され、
    // 「何を送ったか」を型どおりには読めなくなる
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            always_bypass_permissions: true,
            available_modes: ['default'],
          }),
          { status: 200 },
        ),
    )
    vi.stubGlobal('fetch', fetchMock)

    await useSettingsStore.getState().update({ always_bypass_permissions: true })

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/settings')
    expect(init?.method).toBe('PUT')
    expect(init?.body).toBe('{"always_bypass_permissions":true}')
    expect(useSettingsStore.getState().settings.always_bypass_permissions).toBe(
      true,
    )
  })

  it('静けさの段も、押した瞬間に手元へ映る', async () => {
    // **選んだ瞬間に一覧のカードの動きが変わる**ので、往復を待たせると「選んだのに
    // 効かない」ように見える。サーバの応答が返る前の時点で確かめる
    let 応答: (value: Response) => void = () => {}
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Promise<Response>((resolve) => (応答 = resolve))),
    )

    const 待ち = useSettingsStore.getState().update({ motion_quiet: 'still' })
    expect(useSettingsStore.getState().settings.motion_quiet).toBe('still')

    応答(new Response(JSON.stringify({ motion_quiet: 'still' }), { status: 200 }))
    await 待ち
  })

  it('軽いモードも、押した瞬間に手元へ映る（応答を待つ間にチェックが戻らない）', async () => {
    let 応答: (value: Response) => void = () => {}
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Promise<Response>((resolve) => (応答 = resolve))),
    )

    const 待ち = useSettingsStore.getState().update({ light_sessions: true })
    expect(useSettingsStore.getState().settings.light_sessions).toBe(true)

    応答(new Response(JSON.stringify({ light_sessions: true }), { status: 200 }))
    await 待ち
    expect(useSettingsStore.getState().settings.light_sessions).toBe(true)
  })

  it('light_sessions を返さない旧版でも、オフで埋めてチェックが宙に浮かない', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ always_bypass_permissions: false }), {
            status: 200,
          }),
      ),
    )

    await useSettingsStore.getState().load()

    expect(useSettingsStore.getState().settings.light_sessions).toBe(false)
  })

  it('軽いモードの保存に失敗したら、押した値を元へ戻す', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('書き込めません', { status: 500 })),
    )

    await useSettingsStore.getState().update({ light_sessions: true })

    expect(useSettingsStore.getState().lastError).toContain('保存できません')
    expect(useSettingsStore.getState().settings.light_sessions).toBe(false)
  })

  it('保存に失敗したら黙らずに理由を残す', async () => {
    // 黙って戻ると「変えたのに効かない」という追いにくい状態になる
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('書き込めません', { status: 500 })),
    )

    await useSettingsStore.getState().update({ always_bypass_permissions: true })

    expect(useSettingsStore.getState().lastError).toContain('保存できません')
    expect(useSettingsStore.getState().settings.always_bypass_permissions).toBe(
      false,
    )
  })
})

/**
 * PC の在席（PCが戻っても画面は繋がっていないと言い続ける）。
 *
 * `load` は入場時・WebSocket が開くたび・PC の在席が変わるたびに重なって走る。
 * **先に始めた古い答えが後から返っても、新しい答えを上書きしてはいけない。**
 */
describe('PC の在席と取り直し', () => {
  const PC = 'bbbbbbbb-0000-0000-0000-000000000002'

  function 行(connected: boolean) {
    return { id: PC, name: 'PC', last_seen_at: 1, connected, supports_revive: true }
  }

  function 答え(connected: boolean) {
    return new Response(JSON.stringify({ ...INITIAL, agents: [行(connected)] }), {
      status: 200,
    })
  }

  it('在席の便で、その行がすぐ直り、取り直しも走る', async () => {
    useSettingsStore.setState({
      settings: { ...INITIAL, agents: [行(false)] },
      loading: false,
    })
    const fetchMock = vi.fn(async () => 答え(true))
    vi.stubGlobal('fetch', fetchMock)

    useSettingsStore.getState().applyAgentPresence(PC, true)

    // 取り直しの答えを待たずに、手元の行が先に直っている
    expect(useSettingsStore.getState().settings.agents[0]?.connected).toBe(true)
    expect(fetchMock).toHaveBeenCalledWith('/api/settings')
  })

  it('一覧に無い PC の便でも、取り直しで行が現れる', async () => {
    useSettingsStore.setState({ settings: INITIAL, loading: false })
    vi.stubGlobal('fetch', vi.fn(async () => 答え(true)))

    useSettingsStore.getState().applyAgentPresence(PC, true)
    await vi.waitFor(() => {
      expect(useSettingsStore.getState().settings.agents).toHaveLength(1)
    })
    expect(useSettingsStore.getState().settings.agents[0]?.connected).toBe(true)
  })

  it('先に始めた古い答えが後から返っても、新しい答えを上書きしない', async () => {
    const 待ち: Array<(value: Response) => void> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Promise<Response>((resolve) => 待ち.push(resolve))),
    )

    const 古い = useSettingsStore.getState().load()
    const 新しい = useSettingsStore.getState().load()

    // 新しい取り直し（PC が繋がった後）が先に返り、古いもの（切れていた頃）が後から返る
    待ち[1]?.(答え(true))
    await 新しい
    待ち[0]?.(答え(false))
    await 古い

    expect(useSettingsStore.getState().settings.agents[0]?.connected).toBe(true)
    expect(useSettingsStore.getState().loading).toBe(false)
  })

  it('新しい取り直しが失敗したときは、先に返った正しい答えを使う', async () => {
    useSettingsStore.setState({ settings: INITIAL, loading: true })
    const 待ち: Array<(value: Response) => void> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Promise<Response>((resolve) => 待ち.push(resolve))),
    )

    const 古い = useSettingsStore.getState().load()
    const 新しい = useSettingsStore.getState().load()

    待ち[1]?.(new Response('bad gateway', { status: 502 }))
    await 新しい
    待ち[0]?.(答え(true))
    await 古い

    expect(useSettingsStore.getState().settings.agents[0]?.connected).toBe(true)
    expect(useSettingsStore.getState().loading).toBe(false)
  })
})
