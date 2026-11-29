import { afterEach, describe, expect, it } from 'vitest'
import { いまの画像の上限, 上げられる案内 } from '@/lib/imageUploadLimit'
import { useSettingsStore, type ImageUploadSettings } from '@/stores/settings'
import { imageUploadFixture, settingsFixture } from '@/test/fixtures'

/**
 * 入力欄から送る画像の、いま効いている上限（追加要件）。
 *
 * 値はサーバの設定（`image_upload`）から読む。React の外（`attachments.ts`・
 * `uploadTrouble.ts`）からも呼ぶので、フックではなく `getState()` で読む形を固定する。
 */

const MIB = 1024 * 1024
const 元の設定 = useSettingsStore.getState().settings

function 置く(overrides: Partial<ImageUploadSettings>) {
  useSettingsStore.setState({
    settings: settingsFixture({ image_upload: imageUploadFixture(overrides) }),
  })
}

afterEach(() => {
  useSettingsStore.setState({ settings: 元の設定 })
})

describe('いまの画像の上限', () => {
  it('サーバの設定の値を返す', () => {
    置く({ max_bytes: 20 * MIB, configured: true })
    expect(いまの画像の上限()).toBe(20 * MIB)
    置く({ max_bytes: 100 * MIB, configured: true })
    expect(いまの画像の上限()).toBe(100 * MIB)
  })
})

describe('上げられる案内', () => {
  it('変えてよい人で、上限が天井より小さいときだけ、設定画面と天井の大きさを案内する', () => {
    置く({ editable: true, max_bytes: 10 * MIB, cap_bytes: 100 * MIB })
    const text = 上げられる案内(15 * MIB)
    expect(text).toContain('設定画面')
    expect(text).toContain('入力欄から送る画像の上限')
    expect(text).toContain('100 MB まで上げられます')
  })

  it('天井より大きい画像には、上げても送れないので案内しない', () => {
    置く({ editable: true, max_bytes: 10 * MIB, cap_bytes: 100 * MIB })
    expect(上げられる案内(150 * MIB)).toBe('')
    expect(上げられる案内(100 * MIB)).toContain('100 MB まで上げられます')
  })

  it('変えてはいけない人には案内しない', () => {
    置く({ editable: false, max_bytes: 10 * MIB, cap_bytes: 100 * MIB })
    expect(上げられる案内(15 * MIB)).toBe('')
  })

  it('もう天井に達しているときは案内しない', () => {
    置く({ editable: true, max_bytes: 100 * MIB, cap_bytes: 100 * MIB })
    expect(上げられる案内(15 * MIB)).toBe('')
    置く({
      editable: true,
      via_server: true,
      max_bytes: 10 * MIB,
      cap_bytes: 10 * MIB,
    })
    expect(上げられる案内(15 * MIB)).toBe('')
  })
})
