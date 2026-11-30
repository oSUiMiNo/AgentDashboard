import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountPage } from '@/components/Account/AccountPage'
import { useSettingsStore } from '@/stores/settings'

function 開く(entries: string[], index = entries.length - 1) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.startsWith('/api/account/')) {
        return new Response('[]', { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }),
  )
  render(
    <MemoryRouter initialEntries={entries} initialIndex={index}>
      <Routes>
        <Route path="/" element={<p>一覧に居ます</p>} />
        <Route path="/s/:cardId" element={<p>セッション専用画面に居ます</p>} />
        <Route path="/p/:host/:project" element={<p>PJT 専用画面に居ます</p>} />
        <Route path="/account" element={<AccountPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('アカウント画面の ✕', () => {
  beforeEach(() => {
    vi.spyOn(useSettingsStore.getState(), 'load').mockResolvedValue(undefined)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('「一覧へ戻る」の文字は消え、読み上げ用の名前つきの ✕ になっている', async () => {
    開く(['/account'])
    await waitFor(() => expect(screen.getByTestId('close-account')).toBeInTheDocument())
    expect(screen.queryByText('一覧へ戻る')).toBeNull()
    const 閉じる = screen.getByTestId('close-account')
    expect(閉じる).toHaveAttribute('aria-label', '閉じる')
    expect(閉じる.querySelector('svg')).not.toBeNull()
  })

  it('ログアウトと ✕ は別のボタンで、✕ はログアウトの右隣に並ぶ', async () => {
    開く(['/account'])
    const 閉じる = await screen.findByTestId('close-account')
    expect(閉じる.previousElementSibling).toBe(screen.getByTestId('logout'))
  })

  it('セッション専用画面から開いたなら、✕ で元のセッション専用画面へ戻る', async () => {
    開く(['/s/abc', '/account'])
    await userEvent.click(await screen.findByTestId('close-account'))
    expect(screen.getByText('セッション専用画面に居ます')).toBeInTheDocument()
  })

  it('PJT 専用画面から開いたなら、✕ で元の PJT 専用画面へ戻る', async () => {
    開く(['/p/local/x', '/account'])
    await userEvent.click(await screen.findByTestId('close-account'))
    expect(screen.getByText('PJT 専用画面に居ます')).toBeInTheDocument()
  })

  it('いきなり開いた（戻る先が無い）なら、✕ で一覧へ行く', async () => {
    開く(['/account'])
    await userEvent.click(await screen.findByTestId('close-account'))
    expect(screen.getByText('一覧に居ます')).toBeInTheDocument()
  })
})
