import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AuthView } from '@/stores/auth'

/** 覚えは module が持つので、1本ごとに読み直す。 */
async function 読み込む() {
  vi.resetModules()
  const { useAuthStore } = await import('@/stores/auth')
  const { accountKey, onAccountKnown } = await import('./browserAccount')
  const 知らせ = vi.fn()
  onAccountKnown(知らせ)
  const 入る = (account: string | null, mode: AuthView['mode'] = 'account') =>
    useAuthStore.setState({ auth: { ...useAuthStore.getState().auth, mode, account } })
  return { 入る, 知らせ, 鍵: () => accountKey('k') }
}

const reload = vi.fn()

beforeEach(() => {
  reload.mockClear()
  vi.stubGlobal('location', { ...window.location, reload })
})

afterEach(() => vi.unstubAllGlobals())

describe('このブラウザの覚えを分けるアカウント', () => {
  it('アカウントの無い構成では、鍵は変わらず何も知らせない', async () => {
    const { 入る, 知らせ, 鍵 } = await 読み込む()
    入る(null, 'open')
    入る(null, 'lan_password')
    expect([鍵(), 知らせ.mock.calls.length, reload.mock.calls.length]).toEqual(['k', 0, 0])
  })

  it('最初に分かった時は、知らせるだけで読み直さない', async () => {
    const { 入る, 知らせ, 鍵 } = await 読み込む()
    入る('x')
    expect([鍵(), 知らせ.mock.calls.length, reload.mock.calls.length]).toEqual(['k.x', 1, 0])
  })

  it('ログアウトと、同じ人の入り直しでは何もしない', async () => {
    const { 入る, 知らせ, 鍵 } = await 読み込む()
    入る('x')
    入る(null)
    expect(鍵()).toBe('k.x')
    入る('x')
    expect([知らせ.mock.calls.length, reload.mock.calls.length]).toEqual([1, 0])
  })

  it('別の人に替わったら、知らせてから画面を読み直す', async () => {
    const { 入る, 知らせ, 鍵 } = await 読み込む()
    入る('x')
    入る(null)
    入る('y')
    expect([鍵(), 知らせ.mock.calls.length, reload.mock.calls.length]).toEqual(['k.y', 2, 1])
    expect(知らせ.mock.invocationCallOrder[1]).toBeLessThan(reload.mock.invocationCallOrder[0])
  })
})
