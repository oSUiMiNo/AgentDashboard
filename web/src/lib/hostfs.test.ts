/**
 * パスの組み立てと、内側かどうかの判定（イシューグループ_2026_0805_0514 設計§15・§29）。
 *
 * **区切りの扱いは1箇所に閉じてある**（`childOf` / `relativeOf` / `isUnder`）ので、
 * ここが崩れると、貼られた相対パスが別の場所を指したり、起点の外へ抜ける段が
 * 押せるようになったりする。画面越しでは気づきにくいので、直接固定する。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { report } from '@/lib/clientLogs'
import { useSettingsStore } from '@/stores/settings'
import { imageUploadFixture, settingsFixture } from '@/test/fixtures'
import {
  type FileChunk,
  type FileContent,
  HostFsError,
  childOf,
  crumbsOf,
  isUnder,
  readBlob,
  readFileRange,
  readWholeFile,
  relativeOf,
  sameListing,
  uploadAttachment,
  writeFile,
} from '@/lib/hostfs'

vi.mock('@/lib/clientLogs', () => ({ report: vi.fn() }))

describe('内側かどうか', () => {
  it('自分自身と、その下は内側', () => {
    expect(isUnder('/home/me/dev/app', '/home/me/dev/app')).toBe(true)
    expect(isUnder('/home/me/dev/app', '/home/me/dev/app/src')).toBe(true)
    expect(isUnder('/home/me/dev/app', '/home/me/dev/app/src/main.rs')).toBe(true)
  })

  it('名前の頭が同じだけの兄弟は内側ではない', () => {
    // **これが素の前方一致で通ってしまう。** 押せる段が1つずれ、起点の外へ抜ける
    expect(isUnder('/home/me/dev/app', '/home/me/dev/app-old')).toBe(false)
    expect(isUnder('/home/me/dev/app', '/home/me/dev/app2')).toBe(false)
  })

  it('上の階層も外側', () => {
    expect(isUnder('/home/me/dev/app', '/home/me/dev')).toBe(false)
    expect(isUnder('/home/me/dev/app', '/')).toBe(false)
  })

  it('起点の末尾に区切りが付いていても同じ答えになる', () => {
    expect(isUnder('/home/me/dev/app/', '/home/me/dev/app/src')).toBe(true)
    expect(isUnder('/home/me/dev/app/', '/home/me/dev/app-old')).toBe(false)
    // ルート自身は落とさない（`//src` を作らない）
    expect(isUnder('/', '/home')).toBe(true)
  })
})

describe('相対パス', () => {
  it('起点そのものは `.`', () => {
    expect(relativeOf('/home/me/dev/app', '/home/me/dev/app')).toBe('.')
    expect(relativeOf('/home/me/dev/app/', '/home/me/dev/app')).toBe('.')
  })

  it('内側は起点からの道のりになる', () => {
    expect(relativeOf('/home/me/dev/app', '/home/me/dev/app/MyDocs/計画.md')).toBe(
      'MyDocs/計画.md',
    )
  })

  it('外側は絶対パスのまま返す', () => {
    // 相対にできないものを `../` で表すと、貼られた側が別の場所を指す
    expect(relativeOf('/home/me/dev/app', '/home/me/dev/app-old/計画.md')).toBe(
      '/home/me/dev/app-old/計画.md',
    )
    expect(relativeOf('/home/me/dev/app', '/etc/hosts')).toBe('/etc/hosts')
  })
})

describe('子のパスとパンくず', () => {
  it('区切りが重ならない', () => {
    expect(childOf('/home/me', 'dev')).toBe('/home/me/dev')
    expect(childOf('/', 'home')).toBe('/home')
  })

  it('パンくずはルートから順に積み上がる', () => {
    expect(crumbsOf('/home/me/dev')).toEqual([
      { label: '/', path: '/' },
      { label: 'home', path: '/home' },
      { label: 'me', path: '/home/me' },
      { label: 'dev', path: '/home/me/dev' },
    ])
  })
})

describe('断り文', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /** 本文の無い失敗を返す `fetch`。**空だからこそ既定の文が出る。** */
  function 本文なしで断る(status: number) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status })),
    )
  }

  it('画像の取得が失敗したとき、フォルダの話にしない', async () => {
    // `reason()` の既定は「フォルダを読めませんでした」。`readBlob` が既定のまま
    // 呼ぶと、**画像の行の上にフォルダの話が出る**（コードレビュー対応8）。
    //
    // **`readBlob` を差し替えずに `fetch` を差し替える。** 差し替える先を間違えると、
    // 直した当の関数を1行も通らないテストになる（実際に一度そう書いた）
    本文なしで断る(500)
    await expect(readBlob('local', '/x.png')).rejects.toThrow(
      '画像を読めませんでした',
    )
  })

  it('404 は場所の話になる（引く側と共通）', async () => {
    // ここは既定を渡していても変わらない。**404 だけは呼ぶ側によらず同じ**
    本文なしで断る(404)
    await expect(readBlob('local', '/x.png')).rejects.toThrow(
      'その場所は見つかりません',
    )
  })
})

const 元の設定 = useSettingsStore.getState().settings

describe('応答が1つも返らなかったとき', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.mocked(report).mockClear()
    useSettingsStore.setState({ settings: 元の設定 })
  })

  async function 投げられたもの(run: () => Promise<unknown>): Promise<HostFsError> {
    const error = await run().catch((err: unknown) => err)
    expect(error).toBeInstanceOf(HostFsError)
    return error as HostFsError
  }

  /**
   * **`fetch` は、届かなかったことを `TypeError` でしか言わない。**
   *
   * その `message` は `Failed to fetch` という英語の1行で、状態コードも理由も無い。
   * 素通しすると**日本語の画面に読めない字が出るだけ**で、押した人には何もできない
   * ——利用者のスマホの画面へ実際にそのまま出た（2026-09-03）。
   */
  it('英語の1行をそのまま画面へ出さない', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    const error = await 投げられたもの(() =>
      uploadAttachment('local', 'card', new Blob([new Uint8Array(4)])),
    )
    expect(error.status).toBe(0)
    expect(error.message).toContain('通信が途中で切れた')
    expect(error.message).toContain('ターミナル')
    expect(error.message).not.toContain('Failed to fetch')
  })

  it('セッションメモの画像は、送れなくてもターミナルを案内しない', async () => {
    // メモの画像には貼り先のターミナルが無い。入力欄の添付と同じ道（`uploadAttachment`）を
    // 通るので、呼ぶ側が送り先 `'memo'` を渡して、断り文の案内を変える
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    const error = await 投げられたもの(() =>
      uploadAttachment('local', 'card', new Blob([new Uint8Array(4)]), 'memo'),
    )
    expect(error.status).toBe(0)
    expect(error.message).not.toContain('ターミナル')
    expect(vi.mocked(report).mock.calls[0][2]).toContain('where=memo')
  })

  it('元の英語は画面へ出さず、ブラウザのログへ残す', async () => {
    // 2026-11-29 に覆した：英語を画面の文に残していたが、利用者の指示（「英語のエラーが出る」
    // 「素人でも理解できる説明を出して」）で画面からは外し、ログ（`upload_failed`）へ移した。
    // 原因を追う人の手掛かりは、ログの `raw=` に残る
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    await 投げられたもの(() =>
      uploadAttachment('local', 'card', new Blob([new Uint8Array(4)])),
    )
    expect(report).toHaveBeenCalledTimes(1)
    const [kind, level, msg] = vi.mocked(report).mock.calls[0]
    expect(kind).toBe('upload_failed')
    expect(level).toBe('WARN')
    expect(msg).toContain('Failed to fetch')
  })

  it('413 は大きさと次にできることの文になる', async () => {
    // サーバの断りは本文の上限の英語（`Failed to buffer the request body: length limit exceeded`）
    // のこともあるので、画面の側で日本語の文にする。英語は画面に出さずログへ残す
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('Failed to buffer the request body: length limit exceeded', {
            status: 413,
          }),
      ),
    )
    const error = await 投げられたもの(() =>
      uploadAttachment('local', 'card', new Blob([new Uint8Array(4)])),
    )
    expect(error.status).toBe(413)
    expect(error.message).toContain('大きすぎて送れません')
    expect(error.message).toContain('10 MB')
    expect(error.message).not.toContain('Failed')
    expect(vi.mocked(report).mock.calls[0][2]).toContain('length limit exceeded')
  })

  it('413 のとき、設定を読み直して、ほかで変えられた上限で文を作る', async () => {
    const MIB = 1024 * 1024
    const ほかで変えた設定 = settingsFixture({
      image_upload: imageUploadFixture({ max_bytes: 20 * MIB, configured: true }),
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/settings'
          ? new Response(JSON.stringify(ほかで変えた設定), { status: 200 })
          : new Response('Failed to buffer the request body: length limit exceeded', {
              status: 413,
            }),
      ),
    )
    const error = await 投げられたもの(() =>
      uploadAttachment('local', 'card', new Blob([new Uint8Array(4)])),
    )
    expect(error.status).toBe(413)
    expect(error.message).toContain('20 MB')
  })

  it('日本語の断りは、サーバの言い分をそのまま出す', async () => {
    // **投げられた失敗だけを包む。** ここで一緒に包むと、サーバが言い分けている
    // 理由（権限・種別違い）が全部同じ文になる
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('image/svg+xml は添付として受け取れる種別ではありません', {
            status: 415,
          }),
      ),
    )
    const error = await 投げられたもの(() =>
      uploadAttachment('local', 'card', new Blob([new Uint8Array(4)])),
    )
    expect(error.status).toBe(415)
    expect(error.message).toBe(
      'image/svg+xml は添付として受け取れる種別ではありません',
    )
  })

  it('保存の応答が無いときは、英語を出さず、保存できたか分からないことを言う', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    const error = await 投げられたもの(() =>
      writeFile('local', '/tmp/a.md', '本文', 'stamp'),
    )
    expect(error.status).toBe(0)
    expect(error.message).toContain('保存できたかどうか分かりません')
    expect(error.message).not.toContain('Failed to fetch')
    expect(vi.mocked(report).mock.calls[0][2]).toContain('Failed to fetch')
    // ログの大きさは文字数ではなく UTF-8 のバイト数（`本文` は2字・6バイト）
    expect(vi.mocked(report).mock.calls[0][2]).toContain('bytes=6')
  })

  /** 断りは返ったが、本文を読む途中で切れた（`response.text()` が失敗する）応答 */
  function 本文を読めない断り(): Response {
    return {
      ok: false,
      status: 503,
      text: () => Promise.reject(new TypeError('network error')),
    } as unknown as Response
  }

  it('断りの本文を読めなかったときも、英語を出さず、番号を言う（画像）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => 本文を読めない断り()))
    const error = await 投げられたもの(() =>
      uploadAttachment('local', 'card', new Blob([new Uint8Array(4)])),
    )
    expect(error.status).toBe(503)
    expect(error.message).toContain('答えの番号：503')
    expect(error.message).not.toContain('network error')
  })

  it('断りの本文を読めなかったときも、英語を出さず、番号を言う（保存）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => 本文を読めない断り()))
    const error = await 投げられたもの(() =>
      writeFile('local', '/tmp/a.md', '本文', 'stamp'),
    )
    expect(error.status).toBe(503)
    expect(error.message).toContain('答えの番号：503')
    expect(error.message).not.toContain('network error')
  })
})

describe('sameListing', () => {
  function 並び(names: string[], path = '/home/me') {
    return {
      path,
      entries: names.map((name) => ({
        name,
        kind: 'file' as const,
        is_project: false,
      })),
      truncated: false,
    }
  }

  it('中身が同じなら同じと言う', () => {
    expect(sameListing(並び(['a.md', 'b.md']), 並び(['a.md', 'b.md']))).toBe(true)
  })

  it('まだ何も無いときは、必ず違う（初回は必ず入れる）', () => {
    expect(sameListing(null, 並び(['a.md']))).toBe(false)
  })

  it('増えた・減ったを見分ける', () => {
    expect(sameListing(並び(['a.md']), 並び(['a.md', 'b.md']))).toBe(false)
    expect(sameListing(並び(['a.md', 'b.md']), 並び(['a.md']))).toBe(false)
  })

  it('**並び順が変わったら違う**（押そうとした的が逃げるため）', () => {
    expect(sameListing(並び(['a.md', 'b.md']), 並び(['b.md', 'a.md']))).toBe(false)
  })

  it('名前が同じでも、種別が変わったら違う', () => {
    const 前 = 並び(['x'])
    const 後 = { ...並び(['x']), entries: [{ name: 'x', kind: 'dir' as const, is_project: false }] }
    expect(sameListing(前, 後)).toBe(false)
  })

  it('場所そのものが変わったら違う', () => {
    expect(sameListing(並び(['a.md'], '/home/me'), 並び(['a.md'], '/home/you'))).toBe(false)
  })

  it('打ち切りの有無が変わったら違う（隠さない）', () => {
    expect(sameListing(並び(['a.md']), { ...並び(['a.md']), truncated: true })).toBe(false)
  })
})

describe('窓で読む口（readFileRange）', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const 窓: FileChunk = {
    path: '/w/big.log',
    start: 262144,
    end: 524288,
    bytes: 4 * 1024 * 1024,
    text: 'あいう\n',
    stamp: 's1',
    at_line_start: true,
  }

  /** 叩かれた URL を控えて、窓を返す `fetch`。 */
  function 窓を返す(): string[] {
    const urls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(url)
        return new Response(JSON.stringify(窓), { status: 200 })
      }),
    )
    return urls
  }

  it('位置と長さと行頭の寄せを、問い合わせの引数で頼む', async () => {
    const urls = 窓を返す()
    const got = await readFileRange('local', '/w/big log.txt', {
      offset: 262144,
      length: 1000,
      alignLine: true,
    })
    expect(urls).toEqual([
      '/api/hosts/local/file?path=%2Fw%2Fbig%20log.txt&as=range&offset=262144&length=1000&align=line',
    ])
    // 答えは手を加えずにそのまま返す（継ぎ目の位置は PC が決めたものを使う）
    expect(got).toEqual(窓)
  })

  it('長さと寄せを省けば、どちらも付けない（長さはサーバの窓の大きさになる）', async () => {
    const urls = 窓を返す()
    await readFileRange('local', '/w/big.log', { offset: 0 })
    expect(urls).toEqual(['/api/hosts/local/file?path=%2Fw%2Fbig.log&as=range&offset=0'])
  })

  it('断られたら、状態コードとサーバの言い分をそのまま持ち上げる', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('/w/big.log の 262144 バイト目からはテキストではありません', {
            status: 415,
          }),
      ),
    )
    const err = await readFileRange('local', '/w/big.log', { offset: 262144 }).catch(
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(HostFsError)
    expect((err as HostFsError).status).toBe(415)
    expect((err as HostFsError).message).toContain('262144 バイト目から')
  })
})

describe('全文が要る口（readWholeFile）', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function 中身を返す(content: FileContent) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(content), { status: 200 })),
    )
  }

  it('全文が届いたら、そのまま返す', async () => {
    const content: FileContent = {
      path: '/w/a.json',
      text: '{"a":1}',
      truncated: false,
      bytes: 7,
    }
    中身を返す(content)
    await expect(readWholeFile('local', '/w/a.json')).resolves.toEqual(content)
  })

  it('先頭の窓しか届かなければ、読めなかったものとして 413 で投げる', async () => {
    // **全文として解釈する呼び手のための口。** 先頭の窓を全文と取り違えると、
    // 途中で切れた JSON を「読めた」と扱ってしまう
    中身を返す({
      path: '/w/big.json',
      text: '{"a":',
      truncated: true,
      bytes: 4 * 1024 * 1024,
    })
    const err = await readWholeFile('local', '/w/big.json').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HostFsError)
    expect((err as HostFsError).status).toBe(413)
    expect((err as HostFsError).message).toBe('大きすぎて全体を読めません（4.0 MB）')
  })
})
