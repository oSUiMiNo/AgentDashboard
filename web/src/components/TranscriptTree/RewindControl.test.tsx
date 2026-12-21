import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Node, ScreenRelay, SessionMeta, SessionStatus, TreeNode } from '@/lib/protocol'
import {
  applySessionSnapshot,
  clearSessions,
  patchSessionPrompt,
  patchSessionRelay,
} from '@/stores/sessions'
import { applyRewindOutcome, getRewindView, resetRewindViews } from '@/stores/rewind'
import { useSettingsStore } from '@/stores/settings'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'
import { TranscriptTree } from './TranscriptTree'

const CARD = '11111111-2222-3333-4444-555555555555'

function metaOf(status: SessionStatus): SessionMeta {
  return {
    card_id: CARD,
    project: { host: 'local', cwd: '/work/p', name: 'p' },
    claude_session_id: null,
    resumed_from: null,
    permission_mode: null,
    model: null,
    model_label: null,
    model_requested: null,
    status,
    subagent_active: 0,
    last_activity_at: 1_700_000_000_000,
    last_assistant_message: null,
    created_at: 1_700_000_000_000,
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
  } as unknown as SessionMeta
}

let ts = 0
function row(id: string, parent: string | null, node: Node): TreeNode {
  ts += 1000
  return { id, parent, node, ts, branch: 0 }
}

const relay: ScreenRelay = { text: '選択', requested_at: 1 }

const history = (): TreeNode[] => [
  row('u1', null, { kind: 'user_message', text: '編集を頼む発言', origin: { kind: 'human' } }),
  row('a1', 'u1', { kind: 'assistant_text', text: '直しました' }),
  row('t1', 'a1', {
    kind: 'tool_call',
    name: 'Edit',
    input: { file_path: '/work/p/src/app.ts' },
    result: null,
    status: 'ok',
    subagent: null,
  }),
  row('t1b', 'a1', {
    kind: 'tool_call',
    name: 'Write',
    input: { file_path: '/work/p/README.md' },
    result: null,
    status: 'ok',
    subagent: null,
  }),
  row('u2', 'a1', { kind: 'user_message', text: '質問するだけの発言', origin: { kind: 'human' } }),
  row('a2', 'u2', { kind: 'assistant_text', text: '答えました' }),
]

let rewind: ReturnType<
  typeof vi.fn<(cardId: string, target: unknown, action: string, op: string) => boolean>
>

async function open(status: SessionStatus = { kind: 'waiting_input' }) {
  act(() => applySessionSnapshot([metaOf(status)]))
  render(<TranscriptTree cardId={CARD} />)
  appendNodes(CARD, history())
  await waitFor(() => expect(screen.getAllByTestId('rewind-open')).toHaveLength(2))
}

async function openMenuOf(index: number) {
  fireEvent.click(screen.getAllByTestId('rewind-open')[index])
  return screen.findByTestId('rewind-menu')
}

beforeEach(() => {
  ts = 0
  clearAllTranscripts()
  rewind = vi.fn(() => true)
  useWsStore.setState({ subscribeTranscript: () => () => {}, rewind } as never)
})

afterEach(() => {
  clearAllTranscripts()
  clearSessions()
  resetRewindViews()
  vi.restoreAllMocks()
})

describe('人の発言の「ここへ巻き戻す…」', () => {
  it('人の発言の吹き出しごとに1つ出て、機械の発言と返事には出ない', async () => {
    await open()
    expect(screen.getAllByTestId('rewind-open')).toHaveLength(2)
    for (const button of screen.getAllByTestId('rewind-open')) {
      expect(button).toHaveAccessibleName('ここへ巻き戻す…')
      expect(button.closest('[data-testid="user-bubble"]')).toBeNull()
    }
  })

  it('編集のある発言は5つの選択肢、無い発言は3つで、理由を1行添える', async () => {
    await open()
    const withEdits = await openMenuOf(0)
    expect(within(withEdits).getAllByRole('radio').map((face) => face.textContent)).toHaveLength(5)
    expect(within(withEdits).queryByTestId('rewind-no-code')).toBeNull()
    expect(withEdits).toHaveTextContent('Bash')
    fireEvent.keyDown(withEdits, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('rewind-menu')).toBeNull())

    const noEdits = await openMenuOf(1)
    const faces = within(noEdits).getAllByRole('radio')
    expect(faces).toHaveLength(3)
    expect(faces.map((face) => face.textContent).join('|')).not.toContain('コードだけ戻す')
    expect(within(noEdits).getByTestId('rewind-no-code')).toBeInTheDocument()
  })

  it('選んで「巻き戻す」を押すまで送らない。押すと target と action を送り、実行中になる', async () => {
    await open()
    const menu = await openMenuOf(0)
    const run = within(menu).getByTestId('rewind-run')
    expect(run).toBeDisabled()
    fireEvent.click(within(menu).getByRole('radio', { name: /会話だけ戻す/ }))
    expect(rewind).not.toHaveBeenCalled()
    expect(run).toBeEnabled()
    fireEvent.click(run)
    expect(rewind).toHaveBeenCalledWith(
      CARD,
      { nth_from_latest: 1, text_head: '編集を頼む発言', same_text_after: 0 },
      'restore_conversation',
      expect.stringMatching(/^[0-9a-f-]{36}$/),
    )
    expect(getRewindView(CARD).running).toBe(true)
    await waitFor(() => expect(screen.queryByTestId('rewind-menu')).toBeNull())
  })

  it('コードに触れる選択肢を選ぶと、戻るファイルの名前と「後の変更も消える」を、押す前に出す', async () => {
    await open()
    const menu = await openMenuOf(0)
    expect(within(menu).queryByTestId('rewind-files')).toBeNull()
    fireEvent.click(within(menu).getByRole('radio', { name: /会話だけ戻す/ }))
    expect(within(menu).queryByTestId('rewind-files')).toBeNull()
    fireEvent.click(within(menu).getByRole('radio', { name: /会話もコードも戻す/ }))
    const files = within(menu).getByTestId('rewind-files')
    const names = within(files)
      .getAllByRole('listitem')
      .map((item) => item.textContent)
    expect(names).toHaveLength(2)
    expect(names.join('|')).toContain('app.ts')
    expect(names.join('|')).toContain('README.md')
    expect(files).toHaveTextContent('この後に、あなたや他のセッションが変えた分も消えます')
    fireEvent.click(within(menu).getByRole('radio', { name: /コードだけ戻す/ }))
    expect(within(menu).getByTestId('rewind-files')).toBeInTheDocument()
    fireEvent.click(within(menu).getByRole('radio', { name: /ここから先を要約/ }))
    expect(within(menu).queryByTestId('rewind-files')).toBeNull()
  })

  it('要約を選ぶと確定ボタンの言葉が「要約する」になる', async () => {
    await open()
    const menu = await openMenuOf(1)
    fireEvent.click(within(menu).getByRole('radio', { name: /ここから先を要約/ }))
    expect(within(menu).getByTestId('rewind-run')).toHaveTextContent('要約する')
    fireEvent.click(within(menu).getByTestId('rewind-run'))
    expect(rewind).toHaveBeenCalledWith(
      CARD,
      { nth_from_latest: 0, text_head: '質問するだけの発言', same_text_after: 0 },
      'summarize_from',
      expect.stringMatching(/^[0-9a-f-]{36}$/),
    )
  })

  it('線が切れていて送れなかったときは、実行中にしない', async () => {
    rewind.mockReturnValue(false)
    await open()
    const menu = await openMenuOf(0)
    fireEvent.click(within(menu).getByRole('radio', { name: /会話だけ戻す/ }))
    fireEvent.click(within(menu).getByTestId('rewind-run'))
    expect(getRewindView(CARD).running).toBe(false)
    expect(screen.getByTestId('rewind-menu')).toBeInTheDocument()
  })
})

describe('巻き戻せないとき', () => {
  it('応答中は選べず、理由を出す', async () => {
    await open({ kind: 'working' })
    const menu = await openMenuOf(0)
    expect(within(menu).getByTestId('rewind-blocked')).toHaveTextContent('作業している間')
    for (const face of within(menu).getAllByRole('radio')) {
      expect(face).toBeDisabled()
    }
    expect(within(menu).getByTestId('rewind-run')).toBeDisabled()
  })

  it('応答の台が出ているあいだは断る', async () => {
    await open()
    act(() =>
      patchSessionPrompt(CARD, {
        request_id: 'r',
        kind: 'permission',
        tool_name: 'Bash',
        tool_input: {},
        suggestions: [],
        requested_at: 1,
      }),
    )
    const menu = await openMenuOf(0)
    expect(await within(menu).findByTestId('rewind-blocked')).toBeInTheDocument()
    expect(within(menu).getByTestId('rewind-run')).toBeDisabled()
  })

  it('画面の中継が出ているあいだは断る', async () => {
    await open()
    act(() => patchSessionRelay(CARD, relay))
    const menu = await openMenuOf(0)
    expect(await within(menu).findByTestId('rewind-blocked')).toBeInTheDocument()
    expect(within(menu).getByTestId('rewind-run')).toBeDisabled()
  })

  it('巻き戻しの実行中は、二重には頼めない', async () => {
    await open()
    const menu = await openMenuOf(0)
    fireEvent.click(within(menu).getByRole('radio', { name: /会話だけ戻す/ }))
    fireEvent.click(within(menu).getByTestId('rewind-run'))
    await waitFor(() => expect(screen.queryByTestId('rewind-menu')).toBeNull())
    const again = await openMenuOf(0)
    expect(within(again).getByTestId('rewind-blocked')).toHaveTextContent('巻き戻しを実行中')
    expect(within(again).getByTestId('rewind-run')).toBeDisabled()
  })
})

describe('編集の結果がまだのとき・失敗だけのとき', () => {
  const editOnly = (status: 'ok' | 'error' | 'pending'): TreeNode[] => [
    row('u1', null, { kind: 'user_message', text: '編集を頼む発言', origin: { kind: 'human' } }),
    row('a1', 'u1', { kind: 'assistant_text', text: '直します' }),
    row('t1', 'a1', {
      kind: 'tool_call',
      name: 'Edit',
      input: { file_path: '/work/p/src/app.ts' },
      result: null,
      status,
      subagent: null,
    }),
  ]

  async function openOnly(status: 'ok' | 'error' | 'pending') {
    act(() => applySessionSnapshot([metaOf({ kind: 'waiting_input' })]))
    render(<TranscriptTree cardId={CARD} />)
    appendNodes(CARD, editOnly(status))
    await waitFor(() => expect(screen.getAllByTestId('rewind-open')).toHaveLength(1))
    return openMenuOf(0)
  }

  it('失敗した編集だけの発言には、コードを戻す選択肢を出さない', async () => {
    const menu = await openOnly('error')
    expect(within(menu).queryByRole('radio', { name: /コードだけ戻す/ })).toBeNull()
    expect(within(menu).queryByRole('radio', { name: /会話もコードも戻す/ })).toBeNull()
    expect(within(menu).getByTestId('rewind-no-code')).toBeInTheDocument()
  })

  it('結果がまだ出ていない編集は、選択肢を出し、一覧に「まだ結果の出ていない編集があります」と添える', async () => {
    const menu = await openOnly('pending')
    fireEvent.click(within(menu).getByRole('radio', { name: /会話もコードも戻す/ }))
    expect(within(menu).getByTestId('rewind-files-pending')).toHaveTextContent(
      'まだ結果の出ていない編集があります',
    )
  })

  it('結果の出ている編集には、その一言を出さない', async () => {
    const menu = await openOnly('ok')
    fireEvent.click(within(menu).getByRole('radio', { name: /会話もコードも戻す/ }))
    expect(within(menu).queryByTestId('rewind-files-pending')).toBeNull()
  })
})

describe('メニューの形と動き', () => {
  afterEach(() => {
    useSettingsStore.setState((state) => ({ settings: { ...state.settings, motion_quiet: 'lively' } }))
  })

  it('説明とファイルの一覧は同じスクロールの領域に入り、確定のボタンはその外の下端にある', async () => {
    await open()
    const menu = await openMenuOf(0)
    fireEvent.click(within(menu).getByRole('radio', { name: /会話もコードも戻す/ }))
    const scroll = within(menu).getByTestId('rewind-scroll')
    expect(within(scroll).getByRole('radiogroup')).toBeInTheDocument()
    expect(within(scroll).getByTestId('rewind-files')).toBeInTheDocument()
    expect(within(scroll).queryByTestId('rewind-run')).toBeNull()
    const run = within(menu).getByTestId('rewind-run')
    expect(menu.lastElementChild?.contains(run)).toBe(true)
  })

  it('アプリの「動きを減らす」設定を、セッション画面の外へ描かれるメニューにも渡す', async () => {
    useSettingsStore.setState((state) => ({ settings: { ...state.settings, motion_quiet: 'still' } }))
    await open()
    const menu = await openMenuOf(0)
    expect(menu.closest('.rewind-popover')).toHaveAttribute('data-quiet', 'still')
  })

  it('通常の設定では印を付けない', async () => {
    await open()
    const menu = await openMenuOf(0)
    expect(menu.closest('.rewind-popover')).not.toHaveAttribute('data-quiet')
  })
})

describe('同じ本文を続けて巻き戻す', () => {
  it('会話だけ戻した後は、次の発言が届く前でも、その発言と後ろの発言の巻き戻しボタンを出さない', async () => {
    await open()
    const menu = await openMenuOf(1)
    fireEvent.click(within(menu).getByRole('radio', { name: /会話だけ戻す/ }))
    fireEvent.click(within(menu).getByTestId('rewind-run'))
    await waitFor(() => expect(screen.queryByTestId('rewind-menu')).toBeNull())
    const op = rewind.mock.calls[0][3]
    act(() => {
      applyRewindOutcome(
        CARD,
        { ok: true, message: '巻き戻しました', restored_text: null, stopped_screen: null },
        op,
      )
    })
    await waitFor(() => expect(screen.getAllByTestId('rewind-open')).toHaveLength(1))
  })
})
