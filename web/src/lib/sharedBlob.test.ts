import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as hostfs from '@/lib/hostfs'
import { useSharedBlob } from './sharedBlob'

const found = { url: 'blob:picture', bytes: 8, mediaType: 'image/png' }

beforeEach(() => {
  vi.stubGlobal('URL', { ...URL, revokeObjectURL: vi.fn() })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const mount = (path: string | null = '/a.png') => renderHook(() => useSharedBlob('h', path))

describe('同じ画像の共有', () => {
  it('使う側が何人でも読むのは1回で、最後の1人が外れたら捨て、次は読み直す', async () => {
    const readBlob = vi.spyOn(hostfs, 'readBlob').mockResolvedValue(found)
    const first = mount()
    const second = mount()
    await waitFor(() => expect(second.result.current.url).toBe('blob:picture'))
    expect(first.result.current.url).toBe('blob:picture')
    expect(mount().result.current.url).toBe('blob:picture')
    expect(readBlob).toHaveBeenCalledTimes(1)
  })

  it('残りが居る間は捨てない', async () => {
    const readBlob = vi.spyOn(hostfs, 'readBlob').mockResolvedValue(found)
    const first = mount('/b.png')
    const second = mount('/b.png')
    await waitFor(() => expect(first.result.current.url).toBe('blob:picture'))
    first.unmount()
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
    second.unmount()
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:picture')
    mount('/b.png').unmount()
    expect(readBlob).toHaveBeenCalledTimes(2)
  })

  it('失敗も同じ使い手に伝える', async () => {
    const readBlob = vi
      .spyOn(hostfs, 'readBlob')
      .mockRejectedValue(new hostfs.HostFsError(404, 'その場所は見つかりません'))
    const first = mount('/c.png')
    const second = mount('/c.png')
    await waitFor(() => expect(second.result.current.error).toBe('この画像は保管期間を過ぎました'))
    expect(first.result.current.error).toBe('この画像は保管期間を過ぎました')
    expect(readBlob).toHaveBeenCalledTimes(1)
    first.unmount()
    second.unmount()
  })

  it('読み込みの途中で誰も居なくなったら、届いた blob: を捨てる', async () => {
    let arrive: (value: typeof found) => void = () => {}
    vi.spyOn(hostfs, 'readBlob').mockReturnValue(
      new Promise((resolve) => {
        arrive = resolve
      }),
    )
    mount('/d.png').unmount()
    arrive(found)
    await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:picture'))
  })

  it('置き場所が無ければ読まない', () => {
    const readBlob = vi.spyOn(hostfs, 'readBlob')
    expect(mount(null).result.current).toEqual({ url: null, error: null })
    expect(readBlob).not.toHaveBeenCalled()
  })
})
