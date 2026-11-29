import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { type ComponentProps } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileView } from '@/components/FileView/FileView'
import { useSettingsStore } from '@/stores/settings'
import { fileViewFixture, settingsFixture } from '@/test/fixtures'

/**
 * **種類 × 帯の機能の総当たり**（利用者の指定・2026-09-08）。
 *
 * # なぜ表で見張るのか
 *
 * 1日で**同じ形の欠陥が4件**出た——拡大縮小が効かない／既定が効いていない／検索の
 * 入口が出ない／画像だけ拡大縮小が効かない。**どれも「押せるのに何も起きない」
 * 「あるべきものが黙って無い」**で、**動かないことより悪い**——壊れているのか仕様なのか、
 * 触った人に区別が付かない。
 *
 * 根は1つで、**種類ごとに描く経路が分かれていて、帯の状態がそれぞれへ届いているかが
 * 個別に決まっている**ことである。**同じ構造のままマスを埋めると、次に種類が増えた
 * ときにまた同じことが起きる。**
 *
 * だから**表そのものを検査にした**。マスは3つに分かれる。
 *
 * | 判定 | 意味 |
 * |---|---|
 * | **効く** | よい |
 * | **意図して出していない** | よい（種類的に無意味）。**「無い」ことがここに書いてある**のが担保 |
 * | **あるのに黙って何もしない** | **不具合。** この検査が落とす |
 *
 * # 種類を足したら、ここが落ちる
 *
 * 下の `種類の一覧` は `lib/fileKind.ts` の型を**ソースから読んで**突き合わせる。
 * 新しい種類を足すと、**表に行を足すまで落ちる**——埋めるべきマスが目に見える。
 */

const ROOT = '/home/me/dev/app'

/**
 * 大きさの道に繋がっている印。**種類ごとに、どれが正かまで決まっている。**
 *
 * **「どれか1つを持っていればよい」にしない。** それだと `<img>` に `file-prose` が
 * 付いていても緑になる——**CSS 上は何も効かないのに**、検査は通ってしまう。
 */
const 器から取る印 = {
  'file-markdown': 'file-prose',
  // **エディタは `file-raw` を流用していない**（`ファイルビュアにエディタ機能を追加`
  // 設計§10-1）。生テキストの表示とエディタは別物で、同じ印だとここが区別できない
  'file-editor': 'file-editor',
  // **書けない場所のファイルは、読み取り専用の生テキストで出す**（設計§8）。
  // **表の外に置くと、この面だけ「大きさが効いているか」を誰も見ない**——
  // それはこの表が作られた原因そのものなので、印として並べる
  'file-raw': 'file-raw',
  'file-frame': 'file-frame',
  'file-image': 'file-image',
  // **大きいファイルの窓で読む面**（`ファイル閲覧の上限を設定から変え、大きいものは流し読み
  // する` 設計§10-3）。読み取り専用の生テキストと同じく `file-raw` で器の大きさを取る
  'file-window-text': 'file-raw',
} as const

/**
 * **本体に直書きしてはいけない大きさ。**
 *
 * 要素へ直接効くユーティリティに、器の側の変数は勝てない——**直書きが1つ残るだけで、
 * その種類だけ拡大縮小が黙って効かなくなる**（実際に3回踏んだ）。
 */
const 直書き = ['text-sm', 'text-xs', 'leading-relaxed', 'max-w-full', 'h-auto']

interface 行 {
  kind: string
  path: string
  /** 何で描かれるか（`data-testid`） */
  本体: keyof typeof 器から取る印
  /** 見る／編集するのトグル（もとの「生テキストで見る」） */
  モード切替: '出る' | '意図して出さない'
  /** 探す入口 */
  探す: 'その場で' | '切り替えて' | '意図して出さない'
  /** 備考（**別のイシューの担当**はここへ繋ぐ） */
  備考?: string
}

/**
 * **実装が実際に見分けている5種**（`lib/fileKind.ts` の `FileKind`）。
 *
 * 描く経路は**種類 × 生テキストか**で決まるので、`markdown` と `html` は2通りある。
 * 下の「生テキストへ切り替えたとき」がそちらを見る。
 */
const 表: 行[] = [
  {
    kind: 'markdown',
    path: `${ROOT}/計画.md`,
    本体: 'file-markdown',
    モード切替: '出る',
    探す: 'その場で',
  },
  {
    kind: 'text',
    path: `${ROOT}/メモ.txt`,
    // **ビュアーを持たないので、開いた瞬間からエディタである**（設計§5-1）
    本体: 'file-editor',
    // **切り替える先（ビュアー）が無い。** 押せて何も起きないものは出さない
    モード切替: '意図して出さない',
    探す: 'その場で',
    備考:
      '表に無い拡張子はすべてここへ落ちる（コード・構造化データ・PDF・中身が読めないもの）。' +
      '**文字コードが UTF-8 でないものは別イシュー**（`文字コードがUTF-8でないファイルをビュアが開けない`）。',
  },
  {
    kind: 'html',
    path: `${ROOT}/理解.html`,
    本体: 'file-frame',
    モード切替: '出る',
    // **箱の中に係を置いてある**ので、見ている姿のまま探せる
    探す: 'その場で',
  },
  {
    kind: 'svg',
    path: `${ROOT}/図.svg`,
    本体: 'file-frame',
    モード切替: '出る',
    // **`</svg>` の外に要素を置けない**ので係を足せない。先に断ってエディタへ
    探す: '切り替えて',
  },
  {
    kind: 'image',
    path: `${ROOT}/撮った.png`,
    本体: 'file-image',
    // **テキストではない**ので、編集も整形も無い
    モード切替: '意図して出さない',
    // **文字を持たない**ので、探す先が無い
    探す: '意図して出さない',
  },
]

type Props = ComponentProps<typeof FileView>
type 埋める = 'tabs' | 'onSelectTab' | 'onCloseTab' | 'onReorderTab' | 'onReorderTabCommit'

function Viewer(props: Omit<Props, 埋める>) {
  return (
    <FileView
      {...props}
      tabs={[props.path]}
      onSelectTab={() => {}}
      onCloseTab={() => {}}
      onReorderTab={() => {}}
      onReorderTabCommit={() => {}}
    />
  )
}

/** テキストの口と生の口の両方に答える。**種類で経路が変わるので、両方要る** */
function 出す(text = '本文\nあか', 書ける = true) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.includes('as=')) {
        return new Response(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })
      }
      return new Response(
        JSON.stringify({
          path: 'x',
          text,
          truncated: false,
          bytes: text.length,
          writable: 書ける,
        }),
        { status: 200 },
      )
    }),
  )
}

/** 画像が読み込まれたことにする。**jsdom は `load` を自分では起こさない** */
function 読み込ませる(img: HTMLElement, 幅: number) {
  Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 幅 })
  fireEvent.load(img)
}

beforeEach(() => {
  出す()
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:偽物/0'),
  })
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: vi.fn(),
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

beforeAll(() => import('./MarkdownBlockEditor'), 60_000)

describe('種類 × 帯の機能（総当たり）', () => {
  it('表が、実装の見分ける種類を1つ残らず覆っている', () => {
    /*
      **種類を足したら、ここが落ちる。** 型をソースから読んで突き合わせるので、
      新しい種類を足しても**表に行を足すまで緑にならない**——埋めるべきマスが目に見える。
    */
    const src = readFileSync(
      resolve(process.cwd(), 'src/lib/fileKind.ts'),
      'utf8',
    )
    const 宣言 = /export type FileKind =([^\n]+)/.exec(src)
    expect(宣言, 'FileKind の宣言が見つからない').not.toBeNull()
    const 種類の一覧 = [...宣言![1]!.matchAll(/'([a-z]+)'/g)].map((m) => m[1])

    expect([...種類の一覧].sort()).toEqual([...表.map((r) => r.kind)].sort())
  })

  it.each(表)('$kind：どの種類でも、帯そのものは同じだけ出る', async (行) => {
    // **タブ・外へ出す・閉じるは種類で変わらない。** 変わるものだけが下の検査になる
    render(<Viewer host="local" root={ROOT} path={行.path} onClose={() => {}} />)

    expect(await screen.findByTestId('file-tabs')).toBeInTheDocument()
    expect(screen.getByTestId('file-tab')).toBeInTheDocument()
    expect(screen.getByTestId('file-open-tab')).toBeInTheDocument()
    expect(screen.getByTestId('file-close')).toBeInTheDocument()
    // 文字の大きさの操作は、どの種類でも出る（効くかどうかは下で見る）
    expect(screen.getByTestId('file-zoom')).toBeInTheDocument()
    expect(screen.getByTestId('file-zoom-in')).toBeInTheDocument()
    expect(screen.getByTestId('file-zoom-out')).toBeInTheDocument()
  })

  it.each(表)('$kind：大きさが本体へ届いている', async (行) => {
    /*
      **これが「押せるのに何も起きない」を落とす検査である。**

      帯の操作が出ていることと、それが本体へ届いていることは**別の話**——
      画像は操作だけ出ていて、本体が器の道に繋がっていなかった。
    */
    render(<Viewer host="local" root={ROOT} path={行.path} />)

    const 器 = await screen.findByTestId('file-view')
    expect(器.className).toContain('file-zoom')
    expect(器.getAttribute('style')).toContain('--file-zoom')

    const 本体 = await screen.findByTestId(行.本体)
    expect(
      本体.className.split(/\s+/),
      `${行.kind} の本体が、その種類の印を持っていない`,
    ).toContain(器から取る印[行.本体])
    for (const 綴り of 直書き) {
      expect(
        本体.className.split(/\s+/),
        `${行.kind} の本体に大きさが直書きされている`,
      ).not.toContain(綴り)
    }
  })

  it.each(表)('$kind：見る／編集するの切替は、表のとおりに出る／出ない', async (行) => {
    render(<Viewer host="local" root={ROOT} path={行.path} />)
    await screen.findByTestId(行.本体)

    if (行.モード切替 === '出る') {
      expect(screen.getByTestId('file-toggle-mode')).toBeInTheDocument()
    } else {
      // **意図して出していない。** 切り替える先が無い種類
      expect(screen.queryByTestId('file-toggle-mode')).toBeNull()
    }
  })

  it.each(表)('$kind：探す入口は、表のとおりに振る舞う', async (行) => {
    render(<Viewer host="local" root={ROOT} path={行.path} />)
    await screen.findByTestId(行.本体)

    if (行.探す === '意図して出さない') {
      expect(screen.queryByTestId('file-find-open')).toBeNull()
      return
    }

    await userEvent.click(screen.getByTestId('file-find-open'))
    if (行.探す === 'その場で') {
      // **見ている姿を壊さない**
      expect(screen.getByTestId('file-find')).toBeInTheDocument()
      expect(screen.getByTestId(行.本体)).toBeInTheDocument()
    } else {
      // **黙って切り替えない。** 先に断って選ばせる
      expect(screen.getByTestId('file-find-confirm')).toBeInTheDocument()
      expect(screen.queryByTestId('file-find')).toBeNull()
    }
  })
})

describe('エディタへ切り替えたとき', () => {
  it.each(表.filter((r) => r.モード切替 === '出る'))(
    '$kind：切り替えた先でも、大きさは本体へ届く',
    async (行) => {
      // **描く経路は「種類 × モード」で決まる。** 切り替えた先も同じ道に居ること
      render(<Viewer host="local" root={ROOT} path={行.path} />)
      await screen.findByTestId(行.本体)

      await userEvent.click(screen.getByTestId('file-toggle-mode'))

      const 本体 = await screen.findByTestId('file-editor')
      expect(本体.className.split(/\s+/)).toContain('file-editor')
      for (const 綴り of 直書き) {
        expect(本体.className.split(/\s+/)).not.toContain(綴り)
      }
    },
  )
})

describe('種類をまたいで切り替えたとき', () => {
  it('探す窓は畳まれ、倍率は残る', async () => {
    /*
      **タブが増えたことで新しく生まれた面**（利用者の指摘）。

      - **探す窓は畳む。** 前のファイルで打った語が残ると、当たりの数だけが別の文書の
        ものに見える
      - **倍率は残す。**「その人の目と画面」の都合であって、どのファイルを見ているかで
        変わらない（`lib/fileZoom.ts` の族の決め）。**タブごとではなくビュア全体で1つ**
    */
    const { rerender } = render(
      <Viewer host="local" root={ROOT} path={`${ROOT}/計画.md`} />,
    )
    await userEvent.click(await screen.findByTestId('file-find-open'))
    await userEvent.click(screen.getByTestId('file-zoom-in'))
    expect(screen.getByTestId('file-find')).toBeInTheDocument()
    expect(screen.getByTestId('file-zoom-reset')).toHaveTextContent('110%')

    rerender(<Viewer host="local" root={ROOT} path={`${ROOT}/撮った.png`} />)

    await waitFor(() => {
      expect(screen.queryByTestId('file-find')).toBeNull()
    })
    // 倍率は種類をまたいでも残る
    expect(screen.getByTestId('file-zoom-reset')).toHaveTextContent('110%')
  })

  it('画像の原寸の切り替えは、次のファイルへ持ち越さない', async () => {
    // **持ち越すと「開いた瞬間に巨大な画像が出る」**ことになる
    const { rerender } = render(
      <Viewer host="local" root={ROOT} path={`${ROOT}/一枚目.png`} />,
    )
    // **原寸が分かるまで押せない**ので、読み込みを起こす（jsdom は自分では起こさない）
    読み込ませる(await screen.findByTestId('file-image'), 1200)
    await userEvent.click(screen.getByTestId('file-image-fit'))
    expect(screen.getByTestId('file-image')).toHaveAttribute('data-fit', 'natural')

    rerender(<Viewer host="local" root={ROOT} path={`${ROOT}/二枚目.png`} />)

    await waitFor(() => {
      expect(screen.getByTestId('file-image')).toHaveAttribute('data-fit', 'contain')
    })
    // **測り直すまでは当てない。** 前の絵の原寸を次の絵へ持ち越さない
    expect(screen.getByTestId('file-image')).not.toHaveAttribute('data-measured')
  })

  it('原寸が分かるまで、切り替えは押せない', async () => {
    /*
      **押せると `calc(100% * 倍率)` に落ちて、器の幅いっぱいまで引き伸ばされる**
      ——「原寸＝1:1」と言っているのに 1:1 でない絵が出る。読めなかった絵も同じ。
    */
    render(<Viewer host="local" root={ROOT} path={`${ROOT}/撮った.png`} />)

    expect(await screen.findByTestId('file-image-fit')).toBeDisabled()

    読み込ませる(screen.getByTestId('file-image'), 1200)
    expect(screen.getByTestId('file-image-fit')).not.toBeDisabled()
    expect(screen.getByTestId('file-image')).toHaveAttribute('data-measured', 'true')
  })
})

/**
 * 探すが、モードをまたいで生き残る（`ファイルビュアにエディタ機能を追加` 設計§5-4）。
 *
 * # なぜ独立した節にしてあるのか
 *
 * **いちど「エディタでは探すを出さない」と決めかけて、撤回した。** `text` は
 * **表に無い拡張子すべての落ちどころ**（コード・JSON・YAML・ログ）で、**今日その場で
 * 探せている**——旧案のままなら、**最も探したい相手から探す機能が消えていた**。
 *
 * 上の総当たり表は「**入口が出るか**」までしか見ない。ここで見るのは「**本当に当たるか**」。
 */
describe('探すが、モードをまたいで生き残る', () => {
  it('text は、エディタのまま当たる', async () => {
    // **`text` はビュアーを持たないので、開いた瞬間からエディタ**（設計§5-1）
    render(<Viewer host="local" root={ROOT} path={`${ROOT}/メモ.txt`} />)
    await screen.findByTestId('file-editor')

    await userEvent.click(screen.getByTestId('file-find-open'))
    await userEvent.type(screen.getByTestId('file-find-input'), 'あか')

    await waitFor(() => {
      expect(screen.getByTestId('file-find-count')).toHaveTextContent('1 / 1')
    })
  })

  /**
   * **`探せる` に `mode` を混ぜた瞬間、撤回した判断へ戻る。**
   *
   * 探せるかどうかは**種類と中身だけ**で決まる。**どの道で探すか**だけがモードで
   * 変わる——混ぜると `text` が常にエディタなので、そこから探す機能が消える。
   */
  it('「探せるか」の判定に、モードが混ざっていない', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/components/FileView/FileView.tsx'),
      'utf8',
    )
    const 宣言 = /const 探せる =([^\n]+)/.exec(src)
    expect(宣言, '探せる の宣言が見つからない').not.toBeNull()
    expect(宣言![1]!).not.toContain('mode')
  })
})

/**
 * **書けない場所のファイル**（設計§8。`writable_roots` の外にあるもの）。
 *
 * 打てる姿で出さない——**打てるのに保存できないのは「押せて何も起きない」と同じ形**に
 * なる。代わりに**読み取り専用の生テキスト**（`file-raw`）を出す。
 *
 * **この面は長く表の外に居た。** 器から大きさを取っているか・直書きが無いかを
 * 誰も見ていない状態で、**この表が作られた原因（文字サイズが黙って効かない）が
 * そのまま再発しうる場所**だった。
 */
const 書けない表: { kind: string; path: string; 切り替える: boolean }[] = [
  // **ビュアーを持たない**ので、開いた瞬間から読み取り専用の生テキスト
  { kind: 'text', path: `${ROOT}/メモ.txt`, 切り替える: false },
  // **ビュアーを持つ種類**は、切り替えた先が読み取り専用になる
  { kind: 'markdown', path: `${ROOT}/計画.md`, 切り替える: true },
  { kind: 'html', path: `${ROOT}/理解.html`, 切り替える: true },
  { kind: 'svg', path: `${ROOT}/図.svg`, 切り替える: true },
]

describe('書けない場所のファイル', () => {
  beforeEach(() => {
    出す('本文\nあか', false)
  })

  it.each(書けない表)('$kind：打てる姿を出さず、読み取り専用で出る', async (行) => {
    render(<Viewer host="local" root={ROOT} path={行.path} />)

    if (行.切り替える) {
      // **切替の言葉が「編集する」ではない。** 行き先が打てないので、言葉も嘘をつかない。
      // **印だけになったので、言葉は `aria-label` で見る**（§39.6）
      const 切替 = await screen.findByTestId('file-toggle-mode')
      expect(切替).toHaveAttribute('aria-label', '生テキスト')
      await userEvent.click(切替)
    }

    await screen.findByTestId('file-raw')
    // **打てる姿は1つも出ない**
    expect(screen.queryByTestId('file-editor')).toBeNull()
    expect(screen.queryByTestId('file-save')).toBeNull()
  })

  it.each(書けない表)('$kind：大きさが読み取り専用の面へ届いている', async (行) => {
    render(<Viewer host="local" root={ROOT} path={行.path} />)
    if (行.切り替える) {
      await userEvent.click(await screen.findByTestId('file-toggle-mode'))
    }

    const 器 = await screen.findByTestId('file-view')
    expect(器.className).toContain('file-zoom')

    const 本体 = await screen.findByTestId('file-raw')
    expect(
      本体.className.split(/\s+/),
      `${行.kind} の読み取り専用の面が、器から取る印を持っていない`,
    ).toContain(器から取る印['file-raw'])
    for (const 綴り of 直書き) {
      expect(
        本体.className.split(/\s+/),
        `${行.kind} の読み取り専用の面に大きさが直書きされている`,
      ).not.toContain(綴り)
    }
  })
})

/**
 * **大きいとき（一括で読む線を超えて、先頭の窓だけが届いたもの）の総当たり**
 * （`ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§10-2・`DESIGN.md` §48.23）。
 *
 * 上の表の外で、**窓で読む面**に出る。HTML ／ SVG だけは、プレビューの天井（設定の
 * `preview_max_bytes`。見本では 32 MB）以下なら箱で描く——天井の内と外で行が分かれる。
 */
describe('大きいとき（先頭の窓だけが届いたもの）', () => {
  const MIB = 1024 * 1024
  const 元の設定 = useSettingsStore.getState().settings

  interface 大きい行 extends 行 {
    /** ファイル全体の大きさ（天井の内か外かを決める） */
    bytes: number
  }

  const 大きい表: 大きい行[] = [
    { kind: 'markdown', path: `${ROOT}/計画.md`, bytes: 4 * MIB, 本体: 'file-window-text', モード切替: '意図して出さない', 探す: 'その場で',
      備考: '整形は全文が要るので、窓で読む面しか無い（切り替える先が無い）' },
    { kind: 'text', path: `${ROOT}/メモ.txt`, bytes: 4 * MIB, 本体: 'file-window-text', モード切替: '意図して出さない', 探す: 'その場で' },
    { kind: 'html', path: `${ROOT}/理解.html`, bytes: 5 * MIB, 本体: 'file-frame', モード切替: '出る', 探す: 'その場で',
      備考: '天井以下。サーバが窓を繰り返し読んで流して返す' },
    { kind: 'html', path: `${ROOT}/理解.html`, bytes: 40 * MIB, 本体: 'file-window-text', モード切替: '意図して出さない', 探す: 'その場で',
      備考: '天井超え。箱へは送れないので窓で読む面だけ' },
    { kind: 'svg', path: `${ROOT}/図.svg`, bytes: 5 * MIB, 本体: 'file-frame', モード切替: '出る', 探す: '切り替えて' },
    { kind: 'svg', path: `${ROOT}/図.svg`, bytes: 40 * MIB, 本体: 'file-window-text', モード切替: '意図して出さない', 探す: 'その場で' },
    // **画像は対象外**——窓にできない（全体が無いと描けない）ので、別の上限（10 MB）で断る
  ]

  function 大きく出す(bytes: number) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        // 窓読みは「テキストではない」で止めて、並びを先頭の窓1つに保つ
        if (url.includes('as=range')) {
          return new Response('テキストではありません', { status: 415 })
        }
        return new Response(
          JSON.stringify({ path: 'x', text: '本文\nあか', truncated: true, bytes, writable: false, stamp: 's' }),
          { status: 200 },
        )
      }),
    )
  }

  const 元の読み込み中 = useSettingsStore.getState().loading

  beforeEach(() => {
    // 読み込み中ではない状態にする（大きい HTML ／ SVG は設定が届くまで描き分けを決めない）
    useSettingsStore.setState({
      settings: { ...settingsFixture(), file_view: fileViewFixture() },
      loading: false,
    })
  })

  afterEach(() => {
    useSettingsStore.setState({ settings: 元の設定, loading: 元の読み込み中 })
  })

  it('表が、画像を除く種類を1つ残らず覆っている', () => {
    const 種類 = new Set(大きい表.map((r) => r.kind))
    expect([...種類].sort()).toEqual(表.map((r) => r.kind).filter((k) => k !== 'image').sort())
  })

  it.each(大きい表)('$kind（$bytes バイト）：大きさが本体へ届いている', async (行) => {
    大きく出す(行.bytes)
    render(<Viewer host="local" root={ROOT} path={行.path} />)

    const 本体 = await screen.findByTestId(行.本体)
    expect(本体.className.split(/\s+/), `${行.kind} の本体が、その種類の印を持っていない`).toContain(器から取る印[行.本体])
    for (const 綴り of 直書き) {
      expect(本体.className.split(/\s+/), `${行.kind} の本体に大きさが直書きされている`).not.toContain(綴り)
    }
  })

  it.each(大きい表)('$kind（$bytes バイト）：切替は表のとおりに出る／出ない、保存は出ない', async (行) => {
    大きく出す(行.bytes)
    render(<Viewer host="local" root={ROOT} path={行.path} />)
    await screen.findByTestId(行.本体)

    if (行.モード切替 === '出る') {
      expect(screen.getByTestId('file-toggle-mode')).toBeInTheDocument()
    } else {
      expect(screen.queryByTestId('file-toggle-mode')).toBeNull()
    }
    expect(screen.queryByTestId('file-save')).toBeNull()
  })

  it.each(大きい表)('$kind（$bytes バイト）：探す入口は表のとおりに振る舞う', async (行) => {
    大きく出す(行.bytes)
    render(<Viewer host="local" root={ROOT} path={行.path} />)
    await screen.findByTestId(行.本体)

    await userEvent.click(screen.getByTestId('file-find-open'))
    if (行.探す === 'その場で') {
      expect(screen.getByTestId('file-find')).toBeInTheDocument()
      expect(screen.getByTestId(行.本体)).toBeInTheDocument()
    } else {
      expect(screen.getByTestId('file-find-confirm')).toHaveTextContent('生テキストは読み込んだ範囲だけを探します')
      expect(screen.queryByTestId('file-find')).toBeNull()
    }
  })
})
