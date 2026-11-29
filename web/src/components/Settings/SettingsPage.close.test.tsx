import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsPage } from '@/components/Settings/SettingsPage'
import { settingsFixture } from '@/test/fixtures'
import { useSettingsStore } from '@/stores/settings'

vi.mock('@/lib/stats', async (実物) => ({
  ...(await 実物<typeof import('@/lib/stats')>()),
  loadStats: vi.fn(() => Promise.resolve(null)),
}))

function 開く(entries: string[], index = entries.length - 1) {
  render(
    <MemoryRouter initialEntries={entries} initialIndex={index}>
      <Routes>
        <Route path="/" element={<p>一覧に居ます</p>} />
        <Route path="/s/:cardId" element={<p>セッション専用画面に居ます</p>} />
        <Route path="/p/:host/:project" element={<p>PJT 専用画面に居ます</p>} />
        <Route path="/settings" element={<SettingsPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('設定画面の ✕', () => {
  beforeEach(() => {
    useSettingsStore.setState({
      settings: settingsFixture(),
      loading: false,
      lastError: null,
    })
    vi.spyOn(useSettingsStore.getState(), 'load').mockResolvedValue(undefined)
  })

  it('「一覧へ戻る」の文字は消え、読み上げ用の名前つきの ✕ になっている', () => {
    開く(['/settings'])
    expect(screen.queryByText('一覧へ戻る')).toBeNull()
    const 閉じる = screen.getByTestId('close-settings')
    expect(閉じる).toHaveAttribute('aria-label', '閉じる')
    expect(閉じる.querySelector('svg')).not.toBeNull()
  })

  it('セッション専用画面から開いたなら、✕ で元のセッション専用画面へ戻る', async () => {
    開く(['/s/abc', '/settings'])
    await userEvent.click(screen.getByTestId('close-settings'))
    expect(screen.getByText('セッション専用画面に居ます')).toBeInTheDocument()
  })

  it('PJT 専用画面から開いたなら、✕ で元の PJT 専用画面へ戻る', async () => {
    開く(['/p/local/x', '/settings'])
    await userEvent.click(screen.getByTestId('close-settings'))
    expect(screen.getByText('PJT 専用画面に居ます')).toBeInTheDocument()
  })

  it('いきなり開いた（戻る先が無い）なら、✕ で一覧へ行く', async () => {
    開く(['/settings'])
    await userEvent.click(screen.getByTestId('close-settings'))
    expect(screen.getByText('一覧に居ます')).toBeInTheDocument()
  })
})
