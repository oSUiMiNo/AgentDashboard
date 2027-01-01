import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { usePreviewStill } from '@/lib/usePreviewStill'
import { useSettingsStore } from '@/stores/settings'

const 元 = useSettingsStore.getState().settings
afterEach(() => useSettingsStore.setState({ settings: 元 }))

describe('プレビューの箱へ「静止」を知らせる', () => {
  it('設定を変えた時と、箱の読み込みが済んだ時に送る', () => {
    const 送る = vi.fn()
    const ref = { current: { contentWindow: { postMessage: 送る } } as unknown as HTMLIFrameElement }
    const { result } = renderHook(() => usePreviewStill(ref))
    expect(送る).toHaveBeenLastCalledWith({ __scrollStill: false }, '*')
    act(() => useSettingsStore.setState({ settings: { ...元, motion_quiet: 'still' } }))
    expect(送る).toHaveBeenLastCalledWith({ __scrollStill: true }, '*')
    const 回数 = 送る.mock.calls.length
    result.current()
    expect(送る).toHaveBeenCalledTimes(回数 + 1)
    expect(送る).toHaveBeenLastCalledWith({ __scrollStill: true }, '*')
  })
})
