import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from './Composer'
import { resetAtListingCacheForTests } from './useAtCompletion'
import { resetProjectIndexesForTests } from '@/lib/atCandidates'
import { dropDraft } from '@/lib/drafts'
import * as hostfs from '@/lib/hostfs'
import type { DirEntry } from '@/lib/hostfs'
import type { CardId, NodeId, SessionMeta, TreeNode } from '@/lib/protocol'
import * as slashCandidates from '@/lib/slashCandidates'
import { forgetHarvests } from '@/lib/slashHarvest'
import * as terminalBridge from '@/lib/terminalBridge'
import { applySessionSnapshot, clearSessions } from '@/stores/sessions'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'

const CARD = '99999999-2222-3333-4444-555555555555' as CardId
const HOST = 'local'
const PROJECT = '/work/proj'
const 待ち = { kind: 'waiting_input' } as const

const dir = (name: string): DirEntry => ({ name, kind: 'dir', is_project: false })
const file = (name: string): DirEntry => ({ name, kind: 'file', is_project: false })

const TREE: Record<string, DirEntry[]> = {
  [PROJECT]: [dir('web'), dir('node_modules'), file('README.md'), file('Cargo.toml')],
  [`${PROJECT}/web`]: [dir('src'), file('package.json')],
  [`${PROJECT}/web/src`]: [file('main.ts'), file('Composer.tsx')],
  [`${PROJECT}/node_modules`]: [file('x.js')],
}

function meta(): SessionMeta {
  return {
    card_id: CARD,
    project: PROJECT,
    claude_session_id: null,
    resumed_from: null,
    permission_mode: null,
    model: null,
    model_label: null,
    model_requested: null,
    status: 待ち,
    subagent_active: 0,
    last_activity_at: 1,
    last_assistant_message: null,
    created_at: 1,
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
  } as SessionMeta
}

let sendInput: ReturnType<typeof vi.fn>
let listDir: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
  sendInput = vi.fn(() => true)
  useWsStore.setState({ sendInput } as never)
  vi.spyOn(slashCandidates, 'harvestCandidates').mockResolvedValue({
    candidates: [
      { name: 'rewind', description: '', source: 'builtin' },
      { name: 'clear', description: '', source: 'builtin' },
    ],
    hidden: 0,
    unreadable: 0,
    truncated: false,
  })
  listDir = vi.spyOn(hostfs, 'listDir').mockImplementation(async (_host, path) => ({
    path: path ?? '/',
    entries: TREE[path ?? ''] ?? [],
    truncated: false,
  }))
  vi.spyOn(hostfs, 'readWholeFile').mockRejectedValue(new Error('no .gitignore'))
  resetAtListingCacheForTests()
  resetProjectIndexesForTests()
  dropDraft(CARD, null)
  applySessionSnapshot([meta()])
})

afterEach(() => {
  forgetHarvests()
  cleanup()
  clearSessions()
  clearAllTranscripts()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const 置く = () => render(<Composer cardId={CARD} status={待ち} host={HOST} />)
const 入力欄 = () => screen.getByTestId('composer-input') as HTMLTextAreaElement

function 打つ(value: string, caret = value.length) {
  const 欄 = 入力欄()
  fireEvent.change(欄, { target: { value } })
  act(() => {
    欄.setSelectionRange(caret, caret)
    fireEvent.select(欄)
  })
}

const 参照の行 = () => screen.getByTestId('at-menu').querySelectorAll('[role="option"]')

async function 参照の一覧が出るまで() {
  await waitFor(() => expect(screen.getByTestId('at-menu')).toBeTruthy())
}

function 発言を足す(texts: string[], extra: Partial<TreeNode['node']> = {}, offset = 0) {
  const nodes: TreeNode[] = texts.map((text, i) => ({
    id: `u${offset + i}` as NodeId,
    parent: null,
    node: { kind: 'user_message', text, ...extra } as TreeNode['node'],
    ts: offset + i + 1,
    branch: 0,
  }))
  act(() => {
    appendNodes(CARD, nodes)
  })
}

describe('@ のファイル補完', () => {
  it('@ を打つと、作業フォルダの直下が出る（フォルダが先）', async () => {
    置く()
    打つ('@')
    await 参照の一覧が出るまで()
    const values = [...参照の行()].map((row) => row.getAttribute('data-value'))
    expect(values.slice(0, 3)).toEqual(['web/', 'Cargo.toml', 'README.md'])
  })

  it('重いフォルダは出ても後ろ', async () => {
    置く()
    打つ('@')
    await 参照の一覧が出るまで()
    const values = [...参照の行()].map((row) => row.getAttribute('data-value'))
    expect(values.at(-1)).toBe('node_modules/')
  })

  it('語で絞る', async () => {
    置く()
    打つ('@read')
    await 参照の一覧が出るまで()
    expect([...参照の行()].map((row) => row.getAttribute('data-value'))).toEqual(['README.md'])
  })

  it('深いフォルダのファイルも、名前だけで探せる', async () => {
    置く()
    打つ('@composer')
    await waitFor(() =>
      expect([...(screen.queryByTestId('at-menu')?.querySelectorAll('[role="option"]') ?? [])].map((r) => r.getAttribute('data-value'))).toEqual([
        'web/src/Composer.tsx',
      ]),
    )
  })

  it('Tab で先頭を入れる。ファイルなら空白まで入る', async () => {
    置く()
    打つ('@read')
    await 参照の一覧が出るまで()
    fireEvent.keyDown(入力欄(), { key: 'Tab' })
    expect(入力欄()).toHaveValue('@README.md ')
    expect(screen.queryByTestId('at-menu')).toBeNull()
  })

  it('フォルダを選ぶと末尾 / で止まり、続けて中の候補が出る', async () => {
    置く()
    打つ('@we')
    await 参照の一覧が出るまで()
    fireEvent.keyDown(入力欄(), { key: 'Tab' })
    expect(入力欄()).toHaveValue('@web/')
    await waitFor(() =>
      expect([...参照の行()].map((row) => row.getAttribute('data-value'))).toEqual([
        'web/src/',
        'web/package.json',
      ]),
    )
  })

  it('/ を打って降りられる。降りた先で絞れる', async () => {
    置く()
    打つ('@web/src/ma')
    await waitFor(() =>
      expect([...(screen.queryByTestId('at-menu')?.querySelectorAll('[role="option"]') ?? [])].map((r) => r.getAttribute('data-value'))).toEqual([
        'web/src/main.ts',
      ]),
    )
    expect(listDir).toHaveBeenCalledWith(HOST, `${PROJECT}/web/src`, expect.anything())
  })

  it('↓ で選んでから Enter で入る。選ぶ前の Enter は奪わず改行のまま', async () => {
    置く()
    打つ('@')
    await 参照の一覧が出るまで()
    expect(fireEvent.keyDown(入力欄(), { key: 'Enter' }), '選ぶ前の Enter は既定のまま').toBe(true)
    fireEvent.keyDown(入力欄(), { key: 'ArrowDown' })
    expect(参照の行()[0]).toHaveAttribute('data-selected', 'true')
    fireEvent.keyDown(入力欄(), { key: 'ArrowDown' })
    expect(参照の行()[1]).toHaveAttribute('data-selected', 'true')
    fireEvent.keyDown(入力欄(), { key: 'Enter' })
    expect(入力欄()).toHaveValue('@Cargo.toml ')
  })

  it('押して選べる', async () => {
    置く()
    打つ('@')
    await 参照の一覧が出るまで()
    fireEvent.mouseDown(参照の行()[1]!)
    expect(入力欄()).toHaveValue('@Cargo.toml ')
  })

  it('Esc で閉じる。打ち直すとまた開く', async () => {
    置く()
    打つ('@re')
    await 参照の一覧が出るまで()
    fireEvent.keyDown(入力欄(), { key: 'Escape' })
    expect(screen.queryByTestId('at-menu')).toBeNull()
    打つ('@rea')
    await 参照の一覧が出るまで()
  })

  it('Esc で閉じたあと、同じ文字へ打ち戻すと開き直る', async () => {
    置く()
    打つ('@re')
    await 参照の一覧が出るまで()
    fireEvent.keyDown(入力欄(), { key: 'Escape' })
    expect(screen.queryByTestId('at-menu')).toBeNull()
    打つ('@rea')
    await 参照の一覧が出るまで()
    打つ('@re')
    await 参照の一覧が出るまで()
  })

  it('選んだあとに候補が並び直っても、選んだファイルのまま入る', async () => {
    const 錠 = (() => {
      let 開ける: () => void = () => {}
      const 待ち = new Promise<void>((resolve) => {
        開ける = resolve
      })
      return { 待ち, 開ける }
    })()
    const 並び: Record<string, DirEntry[]> = {
      [PROJECT]: [dir('docs'), file('old-report.txt')],
      [`${PROJECT}/docs`]: [file('report.txt')],
    }
    listDir.mockImplementation(async (_host: string, path?: string) => {
      if (path === `${PROJECT}/docs`) {
        await 錠.待ち
      }
      return { path: path ?? '/', entries: 並び[path ?? ''] ?? [], truncated: false }
    })
    置く()
    打つ('@rep')
    await waitFor(() =>
      expect([...参照の行()].map((row) => row.getAttribute('data-value'))).toEqual(['old-report.txt']),
    )
    fireEvent.keyDown(入力欄(), { key: 'ArrowDown' })
    expect(参照の行()[0]).toHaveAttribute('data-selected', 'true')
    await act(async () => {
      錠.開ける()
    })
    await waitFor(() => expect(参照の行()).toHaveLength(2))
    const 選ばれた = [...参照の行()].filter((row) => row.getAttribute('data-selected') === 'true')
    expect(選ばれた.map((row) => row.getAttribute('data-value'))).toEqual(['old-report.txt'])
    fireEvent.keyDown(入力欄(), { key: 'Enter' })
    expect(入力欄()).toHaveValue('@old-report.txt ')
  })

  it('後から前方一致の候補が10件届いて選びが表示の8件の外へ出ても、選びは見える範囲に残り、Enter で入るのは見えている物（レビュー2回目 C3）', async () => {
    const 錠 = (() => {
      let 開ける: () => void = () => {}
      const 待ち = new Promise<void>((resolve) => {
        開ける = resolve
      })
      return { 待ち, 開ける }
    })()
    const 並び: Record<string, DirEntry[]> = {
      [PROJECT]: [dir('docs'), file('zz-rep.txt')],
      [`${PROJECT}/docs`]: Array.from({ length: 10 }, (_, i) => file(`rep-${i}.txt`)),
    }
    listDir.mockImplementation(async (_host: string, path?: string) => {
      if (path === `${PROJECT}/docs`) {
        await 錠.待ち
      }
      return { path: path ?? '/', entries: 並び[path ?? ''] ?? [], truncated: false }
    })
    置く()
    打つ('@rep')
    await waitFor(() =>
      expect([...参照の行()].map((row) => row.getAttribute('data-value'))).toEqual(['zz-rep.txt']),
    )
    fireEvent.keyDown(入力欄(), { key: 'ArrowDown' })
    await act(async () => {
      錠.開ける()
    })
    await waitFor(() => expect(screen.getByTestId('at-menu-more')).toBeTruthy())
    const 選ばれた = [...参照の行()].filter((row) => row.getAttribute('data-selected') === 'true')
    expect(選ばれた.map((row) => row.getAttribute('data-value'))).toEqual(['zz-rep.txt'])
    fireEvent.keyDown(入力欄(), { key: 'Enter' })
    expect(入力欄()).toHaveValue('@zz-rep.txt ')
  })

  it('↓ は表示の8件で止まらず、候補の最後まで進め、選びは常に見える（レビュー2回目 C3）', async () => {
    const 並び: Record<string, DirEntry[]> = {
      [PROJECT]: Array.from({ length: 11 }, (_, i) => file(`n-${String(i).padStart(2, '0')}.txt`)),
    }
    listDir.mockImplementation(async (_host: string, path?: string) => ({
      path: path ?? '/',
      entries: 並び[path ?? ''] ?? [],
      truncated: false,
    }))
    置く()
    打つ('@n-')
    await waitFor(() => expect(screen.getByTestId('at-menu-more')).toBeTruthy())
    for (let i = 0; i < 11; i += 1) {
      fireEvent.keyDown(入力欄(), { key: 'ArrowDown' })
    }
    const 選ばれた = [...参照の行()].filter((row) => row.getAttribute('data-selected') === 'true')
    expect(選ばれた.map((row) => row.getAttribute('data-value'))).toEqual(['n-10.txt'])
    fireEvent.keyDown(入力欄(), { key: 'Enter' })
    expect(入力欄()).toHaveValue('@n-10.txt ')
  })

  it('変換中のキーは奪わない', async () => {
    置く()
    打つ('@re')
    await 参照の一覧が出るまで()
    const 奪われなかった = fireEvent.keyDown(入力欄(), { key: 'Tab', isComposing: true })
    expect(奪われなかった).toBe(true)
    expect(入力欄()).toHaveValue('@re')
  })

  it('当たるものが無ければ、何も出さない', async () => {
    置く()
    打つ('@zzzzzz')
    await waitFor(() => expect(listDir).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(screen.queryByTestId('at-menu')).toBeNull()
  })

  it('一覧を引けなくても入力は止まらず、何も出さない', async () => {
    listDir.mockRejectedValue(new Error('offline'))
    置く()
    打つ('@x')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(screen.queryByTestId('at-menu')).toBeNull()
    expect(入力欄()).toHaveValue('@x')
  })

  it('語の途中の @（メールなど）では出ない', async () => {
    置く()
    打つ('foo@bar')
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(screen.queryByTestId('at-menu')).toBeNull()
  })

  it('/ の一覧とは同時に出ない', async () => {
    置く()
    打つ('/re')
    await waitFor(() => expect(screen.getByTestId('slash-menu')).toBeTruthy())
    expect(screen.queryByTestId('at-menu')).toBeNull()
  })

  it('文の途中でも、前の文を消さずに入る', async () => {
    置く()
    打つ('これを見て @read')
    await 参照の一覧が出るまで()
    fireEvent.keyDown(入力欄(), { key: 'Tab' })
    expect(入力欄()).toHaveValue('これを見て @README.md ')
  })

  it('送信は Ctrl+Enter のまま。入れたパスごと送られる', async () => {
    置く()
    打つ('@read')
    await 参照の一覧が出るまで()
    fireEvent.keyDown(入力欄(), { key: 'Tab' })
    fireEvent.keyDown(入力欄(), { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(sendInput).toHaveBeenCalledWith(CARD, '@README.md ', [], undefined, expect.any(String)))
  })
})

describe('入力履歴（↑↓）', () => {
  it('空の入力欄の ↑ で、いちばん新しい発言が出る', () => {
    発言を足す(['一つ目', '二つ目'])
    置く()
    expect(fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })).toBe(false)
    expect(入力欄()).toHaveValue('二つ目')
  })

  it('続けて ↑ で古いほうへ。↓ で新しいほうへ戻り、最後は下書き（空）へ戻る', () => {
    発言を足す(['一つ目', '二つ目', '三つ目'])
    置く()
    fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })
    fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })
    expect(入力欄()).toHaveValue('二つ目')
    fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })
    expect(入力欄()).toHaveValue('一つ目')
    fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })
    expect(入力欄(), '端で止まる').toHaveValue('一つ目')
    fireEvent.keyDown(入力欄(), { key: 'ArrowDown' })
    expect(入力欄()).toHaveValue('二つ目')
    fireEvent.keyDown(入力欄(), { key: 'ArrowDown' })
    fireEvent.keyDown(入力欄(), { key: 'ArrowDown' })
    expect(入力欄()).toHaveValue('')
  })

  it('文を書いている最中の ↑ は奪わない', () => {
    発言を足す(['過去'])
    置く()
    打つ('書きかけ')
    expect(fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })).toBe(true)
    expect(入力欄()).toHaveValue('書きかけ')
  })

  it('履歴を呼んだあとに直したら、巡りは終わる（↑ は通る）', () => {
    発言を足す(['過去'])
    置く()
    fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })
    打つ('過去を直した')
    expect(fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })).toBe(true)
    expect(入力欄()).toHaveValue('過去を直した')
  })

  it('履歴が無ければ何も起きない', () => {
    置く()
    expect(fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })).toBe(true)
  })

  it('機械が入れた発言は履歴に入らない', () => {
    発言を足す(['人の発言'])
    発言を足す(['<task-notification>x</task-notification>'], { origin: { kind: 'task_notification' } }, 10)
    置く()
    fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })
    expect(入力欄()).toHaveValue('人の発言')
  })

  it('スラッシュコマンドは打った形で入る', () => {
    発言を足す(['展開後の長い中身'], { command: { typed: '/rewind', expansion: null } })
    置く()
    fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })
    expect(入力欄()).toHaveValue('/rewind')
  })

  it('履歴が / で始まっても、一覧に ↑↓ を取られず巡れる', async () => {
    発言を足す(['一つ目', '/rewind'])
    置く()
    fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })
    expect(入力欄()).toHaveValue('/rewind')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(screen.queryByTestId('slash-menu')).toBeNull()
    fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })
    expect(入力欄()).toHaveValue('一つ目')
  })

  it('複数行の履歴は、1行目でない ↑ を通す', () => {
    発言を足す(['前', '一行目\n二行目'])
    置く()
    fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })
    expect(入力欄()).toHaveValue('一行目\n二行目')
    act(() => 入力欄().setSelectionRange(6, 6))
    expect(fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })).toBe(true)
    expect(入力欄()).toHaveValue('一行目\n二行目')
  })

  it('変換中・修飾キー付きの ↑ は取らない', () => {
    発言を足す(['過去'])
    置く()
    expect(fireEvent.keyDown(入力欄(), { key: 'ArrowUp', isComposing: true })).toBe(true)
    expect(fireEvent.keyDown(入力欄(), { key: 'ArrowUp', shiftKey: true })).toBe(true)
    expect(fireEvent.keyDown(入力欄(), { key: 'ArrowUp', ctrlKey: true })).toBe(true)
    expect(入力欄()).toHaveValue('')
  })

  it('添付があるときは巡りを始めない', async () => {
    発言を足す(['過去'])
    置く()
    vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:p'), revokeObjectURL: vi.fn() })
    await act(async () => {
      fireEvent.change(screen.getByTestId('composer-file'), {
        target: { files: [new File([new Uint8Array(8)], 'a.png', { type: 'image/png' })] },
      })
    })
    expect(fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })).toBe(true)
    expect(入力欄()).toHaveValue('')
  })

  it('送った直後の ↑ は、履歴ではなく今までどおり取り消して入力欄へ戻す', async () => {
    発言を足す(['昔の発言'])
    const sendKey = vi.spyOn(terminalBridge, 'sendTerminalKey').mockReturnValue(true as never)
    置く()
    打つ('今送る文')
    fireEvent.keyDown(入力欄(), { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(sendInput).toHaveBeenCalled())
    expect(入力欄()).toHaveValue('')
    fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })
    expect(sendKey).toHaveBeenCalledWith(CARD, 'up')
    expect(入力欄(), '履歴の昔の発言ではなく、送った文が戻る').toHaveValue('今送る文')
  })

  it('控えが読まれたあとは、↑ が履歴になる', async () => {
    const sendKey = vi.spyOn(terminalBridge, 'sendTerminalKey').mockReturnValue(true as never)
    置く()
    打つ('送った文')
    fireEvent.keyDown(入力欄(), { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(sendInput).toHaveBeenCalled())
    発言を足す(['送った文'])
    fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })
    expect(sendKey).not.toHaveBeenCalled()
    expect(入力欄()).toHaveValue('送った文')
  })

  it('履歴の巡りの途中で送ったら、巡りは終わる', async () => {
    発言を足す(['過去'])
    置く()
    fireEvent.keyDown(入力欄(), { key: 'ArrowUp' })
    fireEvent.keyDown(入力欄(), { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(sendInput).toHaveBeenCalledWith(CARD, '過去', [], undefined, expect.any(String)))
    expect(入力欄()).toHaveValue('')
  })
})
