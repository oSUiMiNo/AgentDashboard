import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ImageUploadLimitCard } from '@/components/Settings/ImageUploadLimitCard'
import { useSettingsStore, type ImageUploadSettings } from '@/stores/settings'
import { imageUploadFixture, settingsFixture } from '@/test/fixtures'

/**
 * 入力欄から送る画像の上限のカード（追加要件）。
 *
 * 試験の中の数（MiB）は試験ファイルの中の定数。**製品コードは写しを持たない**
 * （全部サーバの `image_upload` から受け取る）。
 */

const MIB = 1024 * 1024

/** ストアの本物の保存。試験ごとに差し替え、終わったら戻す */
const 本物の保存 = useSettingsStore.getState().update
let update: ReturnType<typeof vi.fn>

function 置く(overrides: Partial<ImageUploadSettings> = {}, loading = false) {
  useSettingsStore.setState({
    settings: settingsFixture({ image_upload: imageUploadFixture(overrides) }),
    loading,
  })
}

function 描く() {
  return render(<ImageUploadLimitCard />)
}

function 選ぶ欄(): HTMLSelectElement {
  return screen.getByTestId('image-upload-limit-select') as HTMLSelectElement
}

beforeEach(() => {
  置く()
  // 試験ごとに新しい偽物を差し込む（`FileViewLimitCard.test.tsx` と同じ理由）
  update = vi.fn().mockResolvedValue(true)
  useSettingsStore.setState({ update: update as never })
})

afterEach(() => {
  vi.restoreAllMocks()
  useSettingsStore.setState({ update: 本物の保存 })
  置く()
})

describe('カードの中身', () => {
  it('選択肢5つが並び、既定の1つにだけ印が付き、いまの値が選ばれている', () => {
    描く()
    const options = within(選ぶ欄()).getAllByRole('option')
    expect(options).toHaveLength(5)
    expect(options.map((option) => option.textContent)).toEqual([
      '10 MB（10,485,760 バイト）・既定',
      '20 MB（20,971,520 バイト）',
      '30 MB（31,457,280 バイト）',
      '50 MB（52,428,800 バイト）',
      '100 MB（104,857,600 バイト）',
    ])
    expect(選ぶ欄().value).toBe(String(10 * MIB))
    expect(screen.getByRole('heading').textContent).toBe(
      '入力欄から送る画像の上限',
    )
  })

  it('説明は、claude が縮めて読むことと画素数の上限を言う', () => {
    描く()
    const text = screen.getByTestId('image-upload-limit').textContent
    expect(text).toContain('入力欄とメモに付ける画像1枚の上限です')
    expect(text).toContain('縮めて')
    expect(text).toContain(
      '幅×高さが 16383×16383 画素を超える画像は、ファイルの大きさに関係なく送れません',
    )
  })

  it('読み込み中は選ぶ欄を出さず、「変えられません」とも言わない', () => {
    置く({ choices: [] }, true)
    描く()
    expect(screen.getByTestId('image-upload-limit-loading')).toBeTruthy()
    expect(screen.queryByTestId('image-upload-limit-select')).toBeNull()
    expect(screen.queryByTestId('image-upload-limit-unsupported')).toBeNull()
  })

  it('選択肢が空なら、この版のサーバは変えられないと言う', () => {
    置く({ choices: [] })
    描く()
    const text = screen.getByTestId('image-upload-limit-unsupported').textContent
    expect(text).toContain('この版のサーバは、入力欄から送る画像の上限を変えられません')
    expect(text).toContain('1枚 10 MB まで')
    expect(screen.queryByTestId('image-upload-limit-select')).toBeNull()
  })
})

describe('選ぶ・戻す', () => {
  it('選ぶと、確認を挟まずにすぐ保存する', async () => {
    描く()
    await userEvent.selectOptions(選ぶ欄(), String(20 * MIB))
    expect(update).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledWith({ image_upload_max_bytes: 20971520 })
  })

  it('値を入れてあって変えてよいときだけ、既定へ戻すが出て、押すと default を送る', async () => {
    const { unmount } = 描く()
    expect(screen.queryByTestId('image-upload-limit-reset')).toBeNull()
    unmount()

    置く({ configured: true, editable: false, max_bytes: 20 * MIB })
    const 二度目 = 描く()
    expect(screen.queryByTestId('image-upload-limit-reset')).toBeNull()
    二度目.unmount()

    置く({ configured: true, max_bytes: 20 * MIB })
    描く()
    const 戻す = screen.getByTestId('image-upload-limit-reset')
    expect(戻す.textContent).toBe('既定（10 MB）に戻す')
    await userEvent.click(戻す)
    expect(update).toHaveBeenCalledWith({ image_upload_max_bytes: 'default' })
  })

  it('いまの値が選択肢に無いときは、先頭に足して黙って別の値を選んだ顔をしない', () => {
    置く({ max_bytes: 15 * MIB })
    描く()
    const options = within(選ぶ欄()).getAllByRole('option')
    expect(options).toHaveLength(6)
    expect(options[0].textContent).toBe('15 MB（15,728,640 バイト）')
    expect(選ぶ欄().value).toBe(String(15 * MIB))
  })
})

describe('変えてよくない人・サーバを介す構成', () => {
  it('editable が false なら、選ぶ欄が止まり、読むだけの一言が出る', () => {
    置く({ editable: false })
    描く()
    expect(選ぶ欄().disabled).toBe(true)
    expect(screen.getByTestId('image-upload-limit-readonly').textContent).toBe(
      'この PC のブラウザ（127.0.0.1）からだけ変えられます。',
    )
  })

  it('サーバを介す構成で editable が false なら、管理者だけと言う', () => {
    置く({ editable: false, via_server: true })
    描く()
    expect(screen.getByTestId('image-upload-limit-readonly').textContent).toBe(
      'サーバの管理者だけが変えられます。',
    )
  })

  it('サーバを介す構成では、天井より上げられない理由を一言で言う', () => {
    置く({
      via_server: true,
      cap_bytes: 10 * MIB,
      choices: [{ bytes: 10 * MIB, label: '10 MB' }],
    })
    描く()
    const text = screen.getByTestId('image-upload-limit-via-server').textContent
    expect(text).toContain('サーバを介して動いているので、10 MB より上げられません')
    expect(text).toContain('サーバと PC の間で運べる大きさの上限です')
    expect(within(選ぶ欄()).getAllByRole('option')).toHaveLength(1)
  })

  it('サーバを介さないときは、その一言を出さない', () => {
    描く()
    expect(screen.queryByTestId('image-upload-limit-via-server')).toBeNull()
  })
})
