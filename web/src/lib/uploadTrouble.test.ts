import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { report } from '@/lib/clientLogs'
import { useSettingsStore } from '@/stores/settings'
import { imageUploadFixture, settingsFixture } from '@/test/fixtures'
import {
  大きすぎる画像の文,
  送れなかった文,
  送れなかったことを残す,
} from '@/lib/uploadTrouble'

vi.mock('@/lib/clientLogs', () => ({ report: vi.fn() }))

/**
 * 画像を送れなかったときの、画面に出す文とログ
 * （`入力欄から2MBを超える画像を送れず、英語のエラーが出る`）。
 *
 * 英語の部品の文と `Failed to fetch` は画面に出さない。次にできることまで言う。
 * 数は字で書く（定数から組み立てると、壊し方を当てたときに試験も一緒に動いて通る）。
 */

const MIB = 1024 * 1024

const 元の設定 = useSettingsStore.getState().settings

beforeEach(() => {
  vi.mocked(report).mockClear()
})

afterEach(() => {
  useSettingsStore.setState({ settings: 元の設定 })
})

/** 設定の上限を、変えてよい人・既定の 10 MiB・天井 100 MiB にする（editable は引数） */
function 設定を置く(editable: boolean) {
  useSettingsStore.setState({
    settings: settingsFixture({
      image_upload: imageUploadFixture({
        editable,
        max_bytes: 10 * MIB,
        cap_bytes: 100 * MIB,
      }),
    }),
  })
}

describe('送れなかった文', () => {
  it('413 は大きさと上限と次にできることを言う', () => {
    const text = 送れなかった文(413, 12 * MIB, '', 'attachment')
    expect(text).toContain('大きすぎて送れません')
    expect(text).toContain('12.0 MB')
    expect(text).toContain('10 MB')
    expect(text).toContain('ターミナル')
  })

  it('413 でも、ターミナルに貼る道が無い宛先ではターミナルを案内しない', () => {
    const text = 送れなかった文(413, 12 * MIB, '', 'memo')
    expect(text).toContain('大きすぎて送れません')
    expect(text).toContain('10 MB')
    expect(text).not.toContain('ターミナル')
  })

  it('413 は、変えてよい人には設定画面で上げられると案内し、そうでない人には案内しない', () => {
    設定を置く(true)
    const 案内あり = 送れなかった文(413, 12 * MIB, '', 'attachment')
    expect(案内あり).toContain('設定画面')
    expect(案内あり).toContain('100 MB まで上げられます')

    設定を置く(false)
    const 案内なし = 送れなかった文(413, 12 * MIB, '', 'attachment')
    expect(案内なし).toContain('大きすぎて送れません')
    expect(案内なし).not.toContain('設定画面')
  })

  it('413 でも、天井より大きい画像には設定画面を案内しない', () => {
    設定を置く(true)
    const text = 送れなかった文(413, 150 * MIB, '', 'attachment')
    expect(text).toContain('大きすぎて送れません')
    expect(text).not.toContain('設定画面')
  })

  it('413 の上限は、設定のいまの値を言う', () => {
    useSettingsStore.setState({
      settings: settingsFixture({
        image_upload: imageUploadFixture({
          max_bytes: 20 * MIB,
          configured: true,
          editable: false,
        }),
      }),
    })
    const text = 送れなかった文(413, 25 * MIB, '', 'attachment')
    expect(text).toContain('20 MB まで')
  })

  it('0（応答が無い）は通信が切れたと言い、英語の1行を出さない', () => {
    const text = 送れなかった文(0, 3 * MIB, '', 'attachment')
    expect(text).toContain('通信が途中で切れた')
    expect(text).not.toContain('Failed to fetch')
  })

  it('400 と英語の本文は、答えの番号だけを言い、英語を出さない', () => {
    const text = 送れなかった文(
      400,
      3 * MIB,
      'Failed to buffer the request body: length limit exceeded',
      'attachment',
    )
    expect(text).toContain('答えの番号：400')
    expect(text).not.toContain('Failed')
    expect(text).not.toContain('length limit')
  })

  it('415 と日本語の本文は、サーバの言い分をそのまま返す', () => {
    const text = 送れなかった文(
      415,
      3 * MIB,
      'image/svg+xml は添付として受け取れる種別ではありません',
      'attachment',
    )
    expect(text).toBe('image/svg+xml は添付として受け取れる種別ではありません')
  })
})

describe('大きすぎる画像の文', () => {
  it('変えてよい人には設定で上げられると案内し、そうでない人には案内しない', () => {
    設定を置く(true)
    expect(大きすぎる画像の文('a.png', 12 * MIB, 'memo')).toContain('設定画面')
    設定を置く(false)
    expect(大きすぎる画像の文('a.png', 12 * MIB, 'memo')).not.toContain(
      '設定画面',
    )
  })

  it('天井より大きい画像には、上げても送れないので設定画面を案内しない', () => {
    設定を置く(true)
    const text = 大きすぎる画像の文('huge.png', 150 * MIB, 'attachment')
    expect(text).toContain('大きすぎて付けられません')
    expect(text).not.toContain('設定画面')
  })

  it('名前・大きさ・上限・ターミナルの案内を含む', () => {
    const text = 大きすぎる画像の文('a.png', 12 * MIB, 'attachment')
    expect(text).toContain('a.png')
    expect(text).toContain('12.0 MB')
    expect(text).toContain('10 MB まで')
    expect(text).toContain('ターミナル')
  })
})

describe('送れなかったことを残す', () => {
  it('upload_failed・WARN で、英語の原文を msg に含めて残す', () => {
    送れなかったことを残す({
      where: 'attachment',
      status: 413,
      bytes: 3 * MIB,
      mediaType: 'image/png',
      raw: 'Failed to buffer the request body: length limit exceeded',
      cardId: 'card-1',
    })
    expect(report).toHaveBeenCalledTimes(1)
    const [kind, level, msg, extra] = vi.mocked(report).mock.calls[0]
    expect(kind).toBe('upload_failed')
    expect(level).toBe('WARN')
    expect(msg).toContain('Failed to buffer the request body')
    expect(msg).toContain('status=413')
    expect(msg).toContain('bytes=3145728')
    expect(extra).toEqual({ cardId: 'card-1' })
  })

  it('カードが無いときは、カードの欄を渡さない', () => {
    送れなかったことを残す({
      where: 'memo',
      status: 0,
      bytes: 1,
      mediaType: 'image/png',
      raw: 'Failed to fetch',
    })
    expect(vi.mocked(report).mock.calls[0][3]).toBeUndefined()
  })
})
