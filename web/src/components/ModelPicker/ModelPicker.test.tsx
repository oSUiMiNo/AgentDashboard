import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ModelPicker } from './ModelPicker'
import type { SessionMeta } from '@/lib/protocol'
import { applySessionSnapshot, clearSessions, getSession } from '@/stores/sessions'
import { useSettingsStore } from '@/stores/settings'
import { useWsStore } from '@/stores/ws'
import { localModelTable, settingsFixture } from '@/test/fixtures'

/**
 * セッション画面のモデル切替（テスト計画フェーズ5「表示」「切替」「購読の粒度」）。
 *
 * 要件が名指しで心配している「1つ変えたら他も変わる」を、ここで固定する。値は
 * `SessionMeta` に載っていてカード単位で購読されるので、**置き場所を間違えなければ
 * 起きない**。逆に言えば、置き場所を変えたときにここが落ちる。
 */

const CARD = '11111111-2222-3333-4444-555555555555'
const OTHER = '99999999-8888-7777-6666-555555555555'
const NOW = 1_700_000_000_000

function meta(cardId: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    card_id: cardId,
    project: '/home/example/dev/app',
    claude_session_id: null,
    resumed_from: null,
    permission_mode: 'default',
    model: 'claude-opus-5',
    model_label: 'Opus 5',
    model_requested: null,
    status: { kind: 'working' },
    subagent_active: 0,
    last_activity_at: NOW,
    last_assistant_message: null,
    created_at: NOW,
    hooks_seen: true,
    agent_id: null,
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
    ...overrides,
  }
}

beforeEach(() => {
  clearSessions()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
  useSettingsStore.setState({
    settings: settingsFixture({ always_bypass_permissions: false, available_modes: ['default'] }),
    loading: false,
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  clearSessions()
})

/**
 * 一覧を開く。**標準の `<select>` をやめたので `selectOptions` は使えない**
 * （帯の設計§4・案B）。jsdom で開くために必要な口は `src/test/setup.ts` が生やしている。
 */
async function 開く() {
  await userEvent.click(screen.getByTestId('model-picker'))
}

describe('ModelPicker', () => {
  it('閉じているときは、いま動いているモデルを版番号なしで出す', () => {
    applySessionSnapshot([meta(CARD)])
    render(<ModelPicker cardId={CARD} />)

    const picker = screen.getByTestId('model-picker')
    expect(picker).toHaveTextContent('Opus')
    expect(picker).not.toHaveTextContent('5')
    expect(picker.dataset.model).toBe('claude-opus-5')
  })

  it('一覧は版番号を隠しても、最新の別名を選ぶと同じ値を送る', async () => {
    const setModel = vi.fn()
    useWsStore.setState({ setModel })
    useSettingsStore.setState({
      settings: settingsFixture({
        always_bypass_permissions: false,
        available_modes: ['default'],
        ...localModelTable(
          [{ alias: 'opus', id: 'claude-opus-5-6', display_name: 'Opus 5.6' }],
          [],
        ),
      }),
      loading: false,
    })
    applySessionSnapshot([
      meta(CARD, {
        model: 'claude-sonnet-5-5',
        model_label: 'Sonnet 5.5',
      }),
    ])
    render(<ModelPicker cardId={CARD} />)

    expect(screen.getByTestId('model-picker')).toHaveTextContent('Sonnet')
    await 開く()
    const names = screen
      .getAllByTestId('model-option')
      .map((option) => option.children[0]?.textContent ?? '')
    expect(names).toEqual(['既定', 'Opus', 'Fable', 'Sonnet', 'Haiku'])
    expect(names.join(' ')).not.toMatch(/\d/)

    await userEvent.click(screen.getByRole('option', { name: 'Opus' }))
    expect(setModel).toHaveBeenCalledWith(CARD, 'opus')
  })

  it('設定の行の名前は変更しない', async () => {
    useSettingsStore.setState({
      settings: settingsFixture({
        always_bypass_permissions: false,
        available_modes: ['default'],
        ...localModelTable([], [], {
          options: [{ model: 'sol', label: 'Sol 6.2' }],
        }),
      }),
      loading: false,
    })
    applySessionSnapshot([meta(CARD)])
    render(<ModelPicker cardId={CARD} />)
    await 開く()

    expect(screen.getByRole('option', { name: 'Sol 6.2' })).toBeInTheDocument()
  })

  it('CLI がフルIDしか名乗らないときは、設定の別名名で閉じた欄を出す', () => {
    useSettingsStore.setState({
      settings: settingsFixture({
        always_bypass_permissions: false,
        available_modes: ['default'],
        ...localModelTable(
          [
            {
              alias: 'deepseek',
              id: 'deepseek-v4.1-flash',
              display_name: 'deepseek-v4.1-flash',
            },
          ],
          [],
          { options: [{ model: 'deepseek', label: 'DeepSeek' }] },
        ),
      }),
      loading: false,
    })
    applySessionSnapshot([
      meta(CARD, { model: 'deepseek-v4.1-flash', model_label: null }),
    ])
    render(<ModelPicker cardId={CARD} />)

    const picker = screen.getByTestId('model-picker')
    expect(picker).toHaveTextContent('DeepSeek')
    expect(picker.dataset.model).toBe('deepseek-v4.1-flash')
  })

  it('まだ名乗っていないときは「不明」と出す', () => {
    // 「モデルが無い」ではなく「まだ CLI が名乗っていない」。
    // 空欄にすると、その区別が画面から消える
    applySessionSnapshot([
      meta(CARD, { model: null, model_label: null }),
    ])
    render(<ModelPicker cardId={CARD} />)

    expect(screen.getByTestId('model-picker')).toHaveTextContent('不明')
  })

  it('選ぶとサーバへ切替を要求する', async () => {
    const setModel = vi.fn()
    useWsStore.setState({ setModel })
    applySessionSnapshot([meta(CARD)])
    render(<ModelPicker cardId={CARD} />)

    await 開く()
    await userEvent.click(
      screen
        .getAllByTestId('model-option')
        .find((option) => option.dataset.value === 'sonnet')!,
    )
    expect(setModel).toHaveBeenCalledWith(CARD, 'sonnet')
  })

  it('切替中は確定と見分けが付く', () => {
    // 楽観更新を確定と同じ顔で出すと、CLI が拒否したときに画面が嘘をつき続ける（設計§5）
    applySessionSnapshot([meta(CARD, { model_requested: 'sonnet' })])
    render(<ModelPicker cardId={CARD} />)

    const picker = screen.getByTestId('model-picker')
    expect(picker).toHaveAttribute('data-requested', 'sonnet')
    expect(picker).toHaveTextContent('へ切替中')
  })

  it('切替中は設定の別名名で進行状態を表示する', () => {
    useSettingsStore.setState({
      settings: settingsFixture({
        always_bypass_permissions: false,
        available_modes: ['default'],
        ...localModelTable([], [], {
          options: [{ model: 'deepseek', label: 'DeepSeek' }],
        }),
      }),
      loading: false,
    })
    applySessionSnapshot([meta(CARD, { model_requested: 'deepseek' })])
    render(<ModelPicker cardId={CARD} />)

    expect(screen.getByTestId('model-picker')).toHaveTextContent(
      'DeepSeek へ切替中',
    )
  })

  it('切替中は選び直せない', () => {
    // 連打するとサーバ側でロック待ちの行列ができ、他のカードの切替まで後ろへずれる。
    // サーバも同じ理由で断るが、押せてしまう画面のままだと理由が分からない
    applySessionSnapshot([meta(CARD, { model_requested: 'sonnet' })])
    render(<ModelPicker cardId={CARD} />)

    expect(screen.getByTestId('model-picker')).toBeDisabled()
  })

  it('確定すればまた選べる', () => {
    applySessionSnapshot([meta(CARD, { model_requested: null })])
    render(<ModelPicker cardId={CARD} />)

    expect(screen.getByTestId('model-picker')).toBeEnabled()
  })

  it('一度選んだ別名は、版番号なしの系統名で出る', async () => {
    useSettingsStore.setState({
      settings: settingsFixture({ always_bypass_permissions: false, available_modes: ['default'], ...localModelTable([
          { alias: 'opus', id: 'claude-opus-5', display_name: 'Opus 5' },
        ], []) }),
      loading: false,
    })
    applySessionSnapshot([meta(CARD)])
    render(<ModelPicker cardId={CARD} />)

    expect(screen.getByTestId('model-picker')).toHaveTextContent('Opus')
    await 開く()
    expect(screen.getAllByRole('option', { name: 'Opus' })).toHaveLength(1)
    expect(screen.getByRole('option', { name: 'Sonnet' })).toBeInTheDocument()
  })

  it('一度も選んでいない別名の行も、版番号なしで出る', async () => {
    useSettingsStore.setState({
      settings: settingsFixture({ always_bypass_permissions: false, available_modes: ['default'], ...localModelTable([], [
          { id: 'claude-sonnet-5', family: 'sonnet', display_name: 'Sonnet 5' },
          { id: 'claude-haiku-4-5', family: 'haiku', display_name: 'Haiku 4.5' },
        ]) }),
      loading: false,
    })
    applySessionSnapshot([meta(CARD)])
    render(<ModelPicker cardId={CARD} />)
    await 開く()

    expect(screen.getByRole('option', { name: 'Sonnet' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Haiku' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: '既定' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Opus' })).toBeInTheDocument()
  })

  it('選択肢を開くと、説明がその場に並ぶ', async () => {
    // **以前は `title` に逃がしていた。** マウスを乗せないと読めない＝
    // **スマホでは誰にも読めなかった**（帯の設計§4）
    applySessionSnapshot([meta(CARD)])
    render(<ModelPicker cardId={CARD} />)
    await 開く()

    // **親（一覧の入れ物）ではなく選択肢そのものを見る。** 親は全部の選択肢を
    // 含むので、どこかに書いてあるだけで通ってしまう
    expect(screen.getByRole('option', { name: 'Haiku' })).toHaveTextContent(
      'すばやい答え',
    )
    expect(screen.getByRole('option', { name: 'Fable' })).toHaveTextContent(
      '長く走らせる',
    )
  })

  it('一覧を開くと表を取り直し、CLI がいま答える版を説明の先頭に出す', async () => {
    // CLI は起動中にも更新されるので、開いた時点の表を読む。古い実測（5.5）は出さない
    const 表 = (version: string) =>
      settingsFixture({
        available_modes: ['default'],
        ...localModelTable(
          [{ alias: 'opus', id: 'claude-opus-5-5', display_name: 'Opus 5.5' }],
          [
            {
              id: `claude-opus-${version.replace('.', '-')}`,
              family: 'opus',
              display_name: `Opus ${version}`,
            },
          ],
        ),
      })
    useSettingsStore.setState({ settings: 表('5.5'), loading: false })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(表('5.6')))),
    )
    applySessionSnapshot([meta(CARD)])
    render(<ModelPicker cardId={CARD} />)
    await 開く()

    const opus = screen
      .getAllByTestId('model-option')
      .find((option) => option.dataset.value === 'opus')!
    await waitFor(() => expect(opus).toHaveTextContent('Opus 5.6 · 複雑な仕事'))
    expect(opus).not.toHaveTextContent('5.5')
    expect(opus.children[0]).toHaveTextContent(/^Opus$/)
    expect(fetch).toHaveBeenCalledWith('/api/settings')
  })

  it('その PC の設定 modelPicker の行が、CLI の /model と同じ並びで出る', async () => {
    // 実物の `/model` は、組み込みの別名の後ろに利用者の設定の行を並べる。
    // 画面だけ別の並び・別の名前になると、同じものを探せない
    useSettingsStore.setState({
      settings: settingsFixture({
        always_bypass_permissions: false,
        available_modes: ['default'],
        ...localModelTable([], [], {
          options: [
            { model: 'sol', label: 'Sol', description: 'GPT-6.2-Sol · 速い' },
            { model: 'luna', label: 'Luna', description: 'GPT-6-Luna · 軽い' },
          ],
        }),
      }),
      loading: false,
    })
    applySessionSnapshot([meta(CARD)])
    render(<ModelPicker cardId={CARD} />)
    await 開く()

    const values = screen
      .getAllByTestId('model-option')
      .map((option) => option.dataset.value)
    expect(values).toEqual([
      'default',
      'opus',
      'fable',
      'sonnet',
      'haiku',
      'sol',
      'luna',
    ])
    expect(screen.getByRole('option', { name: 'Sol' })).toHaveTextContent(
      'GPT-6.2-Sol',
    )
  })

  it('設定の行を選ぶと、その値をサーバへ送る', async () => {
    const setModel = vi.fn()
    useWsStore.setState({ setModel })
    useSettingsStore.setState({
      settings: settingsFixture({
        always_bypass_permissions: false,
        available_modes: ['default'],
        ...localModelTable([], [], {
          options: [{ model: 'deepseek', label: 'DeepSeek' }],
        }),
      }),
      loading: false,
    })
    applySessionSnapshot([meta(CARD)])
    render(<ModelPicker cardId={CARD} />)
    await 開く()

    await userEvent.click(
      screen
        .getAllByTestId('model-option')
        .find((option) => option.dataset.value === 'deepseek')!,
    )
    expect(setModel).toHaveBeenCalledWith(CARD, 'deepseek')
  })

  it('表に無いモデルが来ても、いま何で動いているかは出し続ける', async () => {
    // 利用者が端末で直接フルIDを打った場合など。列挙型にしなかった理由そのもの。
    // **一覧には出ない**（切り替え先ではないため）が、閉じているときの表示は残る
    applySessionSnapshot([
      meta(CARD, { model: 'claude-opus-4-6', model_label: 'Opus 4.6' }),
    ])
    render(<ModelPicker cardId={CARD} />)

    const picker = screen.getByTestId('model-picker')
    expect(picker).toHaveTextContent('Opus')
    expect(picker.dataset.model).toBe('claude-opus-4-6')

    // 言い当てられないので、どの選択肢にも印は付かない
    await 開く()
    const 印の付いた選択肢 = screen
      .getAllByTestId('model-option')
      .filter((option) => option.dataset.state === 'checked')
    expect(印の付いた選択肢).toHaveLength(0)
  })

  it('あるカードのモデルが変わっても、他のカードのオブジェクトは変わらない', () => {
    // 要件が名指しで心配している点。値をカードの外に置いた瞬間に壊れる
    applySessionSnapshot([meta(CARD), meta(OTHER)])
    const otherBefore = getSession(OTHER)

    applySessionSnapshot([
      meta(CARD, { model: 'claude-sonnet-5', model_label: 'Sonnet 5' }),
      meta(OTHER),
    ])

    expect(getSession(CARD)?.model).toBe('claude-sonnet-5')
    expect(getSession(OTHER)?.model).toBe('claude-opus-5')
    expect(otherBefore?.model).toBe('claude-opus-5')
  })
})

describe('モデルの表は PC ごと（セルフホスト化設計§13-4）', () => {
  const PC = '11111111-1111-1111-1111-111111111111'

  it('そのセッションが属する PC の表を見る', async () => {
    // **1台ぶんで全部の選択肢を作ると、その PC に無いモデルが並ぶ。** CLI の版は
    // PC ごとに違うので、引くのは `agent_id` の表（ローカルは `"local"`）
    useSettingsStore.setState({
      settings: settingsFixture({
        model_tables: {
          local: {
            aliases: [
              { alias: 'opus', id: 'claude-opus-4', display_name: 'Opus 4' },
            ],
          },
          [PC]: {
            aliases: [
              { alias: 'opus', id: 'claude-opus-5', display_name: 'Opus 5' },
            ],
          },
        },
      }),
      loading: false,
    })
    applySessionSnapshot([meta(CARD, { agent_id: PC })])

    render(<ModelPicker cardId={CARD} />)
    await userEvent.click(screen.getByTestId('model-picker'))

    const labels = screen
      .getAllByRole('option')
      .map((option) => option.textContent ?? '')
      .join('\n')
    expect(labels).toContain('Opus')
    // **手元（ローカル）の表は混ざらない**
    expect(labels).not.toContain('Opus 4')
  })
})
