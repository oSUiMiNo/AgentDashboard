/** PJT タブの中身の寿命と、アプリの中で開く口。列そのものは `PjtTabs.test.tsx`。 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, useLocation, useNavigate, useParams } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Composer } from '@/components/Composer/Composer'
import { composerBusyCount, composerBusyIn } from '@/lib/composerBusy'
import type { CardId } from '@/lib/protocol'
import { refuseOutgoing, resetOutbox } from '@/stores/outbox'
import { openPjtPage, readPjtTabs, seenPaths, tabKey, usePjtTabs } from '@/stores/pjtTabs'
import { applyProjectSnapshot, clearProjects } from '@/stores/projects'
import { resetSeenSessions } from '@/stores/seenSessions'
import { applySessionSnapshot, clearCardNotices, clearSessions, setCardError } from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'
import { sessionMeta } from '@/test/sessionMeta'

import { MOUNTED_MAX } from './mountedTabs'
import { PjtPages } from './PjtPages'

let go: ReturnType<typeof useNavigate>
let at = ''

function Spy() {
  go = useNavigate()
  at = useLocation().pathname
  return null
}

const 入力欄 = (card: string) => (
  <Composer
    key={card}
    cardId={card as CardId}
    status={{ kind: 'waiting_input' }}
    host="local"
  />
)

function Page() {
  const { projectId = '' } = useParams()
  return <div data-testid={`page-${projectId}`}>{入力欄(`card-${projectId}`)}</div>
}

/** セッションの画面。PJT の画面（`Page`）と同じカードを映せる */
function SessionPage() {
  const { cardId = '' } = useParams()
  return <div data-testid={`session-${cardId}`}>{入力欄(cardId)}</div>
}

const 置く = () =>
  render(
    <MemoryRouter>
      <Spy />
      <PjtPages>
        <Route path="/" element={<p>一覧</p>} />
        <Route path="/p/:host/:projectId" element={<Page />} />
        <Route path="/s/:cardId" element={<SessionPage />} />
      </PjtPages>
    </MemoryRouter>,
  )

const 開く = (path: string) => act(async () => void go(path))
const 中で添付する = (testId: string) =>
  act(async () => {
    fireEvent.change(within(screen.getByTestId(testId)).getByTestId('composer-file'), {
      target: { files: [new File([new Uint8Array(8)], 'a.png', { type: 'image/png' })] },
    })
  })
const 添付する = (name: string) => 中で添付する(`page-${name}`)
const 添付の数 = (testId: string) =>
  within(screen.getByTestId(testId)).queryAllByRole('img').length

let sendInput: ReturnType<typeof vi.fn>

beforeEach(() => {
  clearSessions()
  clearProjects()
  localStorage.clear()
  resetSeenSessions()
  seenPaths.clear()
  usePjtTabs.setState({ ...readPjtTabs(), drawer: false })
  sendInput = vi.fn(() => true)
  useWsStore.setState({ sendInput } as never)
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: vi.fn(() => 'blob:preview'),
    revokeObjectURL: vi.fn(),
  })
})

afterEach(() => {
  resetOutbox()
  cleanup()
  vi.unstubAllGlobals()
})

describe('PJT タブの中身', () => {
  it('裏のタブの添付も、版の切り替えの読み直しで数える', async () => {
    置く()
    await 開く('/p/local/alpha')
    await 添付する('alpha')
    await 開く('/p/local/beta')
    expect(screen.getByTestId('page-alpha')).not.toBeVisible()
    expect(composerBusyCount()).toBe(1)
    expect(composerBusyIn(tabKey('local', 'alpha'))).toBe(1)
    expect(composerBusyIn(tabKey('local', 'beta'))).toBe(0)
  })

  it(`残すのは ${MOUNTED_MAX} 個まで。添付があるタブは超えても捨てない`, async () => {
    置く()
    await 開く('/p/local/held')
    await 添付する('held')
    await 開く('/p/local/plain')
    for (let n = 0; n < MOUNTED_MAX; n += 1) {
      await 開く(`/p/local/n${n}`)
    }
    expect(screen.queryByTestId('page-plain')).toBeNull()
    expect(screen.getByTestId('page-held')).not.toBeVisible()
    expect(composerBusyIn(tabKey('local', 'held'))).toBe(1)
  })

  it('タブへ戻ると、前に居た入力欄へ焦点が戻る。ほかの欄に居る焦点は奪わない', async () => {
    置く()
    const 欄 = () => within(screen.getByTestId('page-alpha')).getByTestId('composer-input')
    await 開く('/p/local/alpha')
    act(() => 欄().focus())
    await 開く('/p/local/beta')
    act(() => (document.activeElement as HTMLElement).blur())
    await 開く('/p/local/alpha')
    expect(document.activeElement).toBe(欄())

    await 開く('/p/local/beta')
    const 別の欄 = document.body.appendChild(document.createElement('input'))
    act(() => 別の欄.focus())
    await 開く('/p/local/alpha')
    expect(document.activeElement).toBe(別の欄)
    別の欄.remove()
  })

  it('送った直後に別のタブへ移っていても、断られたら文と添付が戻る', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ path: '/tmp/a.png' }))))
    置く()
    await 開く('/p/local/alpha')
    const 中 = () => within(screen.getByTestId('page-alpha'))
    const 欄 = () => 中().getByTestId<HTMLTextAreaElement>('composer-input')
    await act(async () => void fireEvent.change(欄(), { target: { value: '消えないこと' } }))
    await 添付する('alpha')
    await act(async () => void fireEvent.submit(中().getByTestId('composer')))
    await waitFor(() => expect(欄().value).toBe(''))
    expect(composerBusyCount()).toBe(0)

    await 開く('/p/local/beta')
    await act(async () => {
      setCardError('card-alpha' as CardId, '断り', 'send_input')
      refuseOutgoing([sendInput.mock.calls.at(-1)![4] as string])
    })
    // 断りは5秒で行から下りる。下りた後に戻っても、もう入力欄に在る
    await act(async () => clearCardNotices('card-alpha' as CardId, 'send_input'))
    // 裏に居る間に、版の切り替えの読み直しからも守られる
    await waitFor(() => expect(composerBusyCount()).toBe(1))
    await 開く('/p/local/alpha')
    expect(欄().value).toBe('消えないこと')
    expect(添付の数('page-alpha')).toBe(1)
  })

  it('`openPjtPage` はアプリの中で移る', async () => {
    置く()
    await act(async () => openPjtPage('/p/local/alpha'))
    expect(at).toBe('/p/local/alpha')
    expect(usePjtTabs.getState().tabs.map((tab) => tab.project)).toEqual(['alpha'])
  })

  it('初めての時は、生きたセッションがある PJT を一覧の並びで並べる', async () => {
    置く()
    await 開く('/p/local/direct')
    act(() => {
      applySessionSnapshot([
        sessionMeta('a', { project: '/dev/later', position: 0 }),
        sessionMeta('b', { project: '/dev/ended', status: { kind: 'ended', ok: true } }),
        sessionMeta('c', { project: '/dev/framed', status: { kind: 'waiting_input' } }),
      ])
    })
    // 枠の一覧が届くまで待つ（並びは枠が決める）
    expect(usePjtTabs.getState().tabs.map((tab) => tab.project)).toEqual(['direct'])
    act(() => {
      applyProjectSnapshot([
        { id: '1', host: 'local', path: '/dev/framed', position: 0, created_at: 0 },
      ] as never)
    })
    expect(usePjtTabs.getState().tabs.map((tab) => tab.project)).toEqual([
      '/dev/framed',
      '/dev/later',
      'direct',
    ])
  })
})

describe('初めての並び', () => {
  it('線の切れたセッションしか無い PJT は入れない', async () => {
    置く()
    await 開く('/p/local/direct')
    act(() => {
      applySessionSnapshot([
        sessionMeta('a', { project: '/dev/live' }),
        sessionMeta('b', { project: '/dev/cut', agent_connected: false }),
      ])
    })
    act(() => {
      applyProjectSnapshot([] as never)
    })
    expect(usePjtTabs.getState().tabs.map((tab) => tab.project)).toEqual(['/dev/live', 'direct'])
  })
})

describe('同じタブの中の別の画面（添付を抱えている間だけ裏に残す）', () => {
  // カード `card-dev` は PJT の画面にも、そのセッションの画面にも出る
  const PJT = '/p/local/dev'
  const KEY = tabKey('local', 'dev')
  const 枚 = (testId: string) => screen.queryByTestId(testId)

  beforeEach(() => {
    applySessionSnapshot(
      ['card-dev', 'other'].map((card) =>
        sessionMeta(card, { project: 'dev', status: { kind: 'waiting_input' } }),
      ),
    )
  })

  it('セッション A に添付 → B → A で、添付が残る', async () => {
    置く()
    await 開く('/s/card-dev')
    await 中で添付する('session-card-dev')
    const 前 = 枚('session-card-dev')
    await 開く('/s/other')
    expect(前).not.toBeVisible()
    await 中で添付する('session-other')
    expect(composerBusyIn(KEY)).toBe(2)
    await 開く('/s/card-dev')
    expect(枚('session-card-dev')).toBe(前)
    expect(前).toBeVisible()
    expect(composerBusyIn(KEY)).toBe(2)
    expect(usePjtTabs.getState().tabs).toHaveLength(1)
  })

  it('PJT の画面に添付 → セッション → PJT の画面で、添付が残る', async () => {
    置く()
    await 開く(PJT)
    await 添付する('dev')
    await 開く('/s/card-dev')
    await 開く(PJT)
    expect(composerBusyIn(KEY)).toBe(1)
    expect(枚('page-dev')).toBeVisible()
    expect(添付の数('page-dev')).toBe(1)
  })

  it('添付が無ければ、前の画面は残らない', async () => {
    置く()
    await 開く(PJT)
    await 開く('/s/card-dev')
    expect(枚('page-dev')).toBeNull()
    await 開く('/s/other')
    expect(枚('session-card-dev')).toBeNull()
  })

  it('タブを閉じると、そのタブの全部の画面を捨てる', async () => {
    置く()
    await 開く(PJT)
    await 添付する('dev')
    await 開く('/s/card-dev')
    await act(async () => {
      void go('/')
      usePjtTabs.getState().close(KEY)
    })
    expect(枚('page-dev')).toBeNull()
    expect(枚('session-card-dev')).toBeNull()
    expect(composerBusyCount()).toBe(0)
  })

  it('裏に残した画面へ戻ると、別の画面で書き換えた下書きが出る', async () => {
    const 欄 = (testId: string) =>
      within(screen.getByTestId(testId)).getByTestId<HTMLTextAreaElement>('composer-input')
    const 打つ = (testId: string, value: string) =>
      act(async () => void fireEvent.change(欄(testId), { target: { value } }))
    置く()
    await 開く(PJT)
    await 打つ('page-dev', '古い文')
    await 添付する('dev')
    await 開く('/s/card-dev')
    await 打つ('session-card-dev', '新しい文')
    await 開く(PJT)
    expect(欄('page-dev').value).toBe('新しい文')
  })
})
