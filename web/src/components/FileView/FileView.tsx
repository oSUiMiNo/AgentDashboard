/**
 * ファイル1つを見せる（イシューグループ_2026_0805_0514 設計§15、
 * `ファイル閲覧で画像とHTMLも表示する` 設計§7）。
 *
 * # 何のための画面か
 *
 * 目的は2つで、どちらも「エージェントへ指示を出す前の一手」にあたる。
 *
 * - **相対パスを渡す** … 実 PC の VSCode を見に行かずに、貼れる形の値を取る
 * - **進捗を確かめる** … `計画.md` のチェックボックスが入っているかを見る
 *
 * だから整形は Markdown に寄せてあり、**チェックボックスが読めること**がこの画面の
 * 価値のほとんどを占める。
 *
 * # 種別で1回だけ分岐する
 *
 * 拡張子の判定は `lib/fileKind.ts` の1箇所（設計§2）。ここに `isImage` を足すと、
 * 判定が2箇所になって片方だけ直したときに食い違う。
 *
 * | 種別 | 読み方 | 見せ方 |
 * |---|---|---|
 * | `markdown` / `text` | テキストの口（JSON） | いままでどおり |
 * | `image` | **生の口を自分で取りに行く**（`readBlob`） | `<img>` |
 * | `html` / `svg` | **先にテキストの口** → そのあと箱 | **隔離した `<iframe>`** |
 *
 * # 生の HTML は、整形の中では通さない
 *
 * `react-markdown` は既定で生の HTML を素通ししないので、**`rehype-raw` を入れないこと
 * 自体が安全条件**になっている（設計§15・フェーズ0 の実測）。**これは変えていない**——
 * HTML を描くのは隔離した箱の中だけで、整形の中ではない（設計§13）。
 *
 * # 整形が嘘をついたときの逃げ道を残す
 *
 * 整形すると、元の字面との対応が見えなくなる。**生テキストへ切り替えられる**ように
 * してあるのはそのためで、確かめる先が無い整形は信じられない。箱の中で描く HTML と
 * SVG にも同じ理由が当てはまるので、そちらにも出す（設計§7-4）。
 */

import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { MarkdownEditorHandle } from './MarkdownBlockEditor'
import type { FileSearchAdapter } from '@/lib/fileSearch'
import ReactMarkdown, { type Components } from 'react-markdown'
import { FileEditor, type 打つ層の印 as 打つ層の印型 } from './FileEditor'
import { FileFind } from '@/components/FileView/FileFind'
import { FileLimitHint } from '@/components/FileView/FileLimitHint'
import { FileTabs } from '@/components/FileView/FileTabs'
import { FileWindowView } from '@/components/FileView/FileWindowView'
import { Button } from '@/components/ui/button'
import {
  ChevronGlyph,
  CloseGlyph,
  CodeGlyph,
  ExternalLinkGlyph,
  EyeGlyph,
  MinusGlyph,
  PencilGlyph,
  PlusGlyph,
  SaveGlyph,
  SearchGlyph,
} from '@/components/ui/glyphs'
import { fileIcon, fileKind, needsSandbox } from '@/lib/fileKind'
import { markdownAssetPath } from '@/lib/markdownAsset'
import { formatBytes, formatMegabytes } from '@/lib/format'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { tabLabels } from '@/lib/fileTabs'
import { FileTypeIcon } from '@/components/ui/fileTypeIcon'
import { usePoll } from '@/lib/poll'
import { usePreviewStill } from '@/lib/usePreviewStill'
import { useFileZoom, ZOOM_STEPS } from '@/lib/fileZoom'
import { isFindOpen } from '@/lib/keys'
import { REHYPE_PLUGINS, REMARK_PLUGINS } from '@/lib/markdown'
import {
  HostFsError,
  isUnder,
  previewUrl,
  rawUrl,
  readBlob,
  readFile,
  relativeOf,
  writeFile,
  type FileContent,
} from '@/lib/hostfs'
import { dropEdit, hasEdit, putEdit, readEditDetails, WRITE_DEBOUNCE_MS, type FileEditDetails } from '@/lib/fileEdits'
import { useAuthStore } from '@/stores/auth'
import { useSettingsStore } from '@/stores/settings'
import { 既定のモード, type FileMode } from '@/lib/fileMode'
import { useKeptEffect, useKeptLayoutEffect } from '@/lib/pjtTabScope'

/**
 * **これより大きい Markdown は、整形を既定にしない**（`表示できるテキストの上限を3MBへ上げる`
 * フェーズ3）。
 *
 * # 掛かるのは Markdown だけ
 *
 * **HTML と SVG には掛けない。** あちらを描くのは `iframe`——ブラウザ自身のパーサが
 * 別の文書として描くので、この節が言う重さは当てはまらない。**同じ `readFile` を通る
 * からといって同じ扱いにすると、大きい HTML が `iframe` へ行かなくなる**（実際に
 * そうしてしまった）。
 *
 * # なぜ要るのか
 *
 * 整形（`ReactMarkdown`）は**同期で走り、大きさに対して超線形に伸びる**。実測（jsdom）：
 *
 * | 大きさ | 整形 | 生テキスト |
 * |---:|---:|---:|
 * | 128 KiB | 985 ms | — |
 * | 256 KiB | 1.9 秒 | — |
 * | 512 KiB | 5.5 秒 | — |
 * | 1 MiB | 18.6 秒 | 15 ms |
 * | 3 MiB | **180 秒で終わらず** | 36 ms |
 *
 * 中身を返す上限が 3 MiB へ上がったので、**そのまま整形へ流すと画面が止まる**。
 * 生テキストは大きさによらず一定なので、大きいものはそちらで始める。
 *
 * # なぜ 256 KiB なのか
 *
 * **そこまでは実際に使われていて、問題が出ていない**から。ここは中身を返す上限が
 * 元々置かれていた値で、`guideline.md`（204 KiB）が毎日その内側で整形されている。
 * 「耐えられるはず」ではなく「耐えているのを見た」大きさを線にした。
 *
 * # 整形を禁じてはいない
 *
 * 押せば整形する。**時間がかかることを先に言う**（下の `file-heavy`）だけで、
 * 決めるのは利用者である——300 KiB の文書を整形したい人には2秒の話でしかない。
 *
 * **多バイトの文書を整形で開けるようにすることは、これでは解決していない。**
 * 直すなら分割か仮想化が要るが、それは上限の話とは別の設計になる（別イシュー）。
 */
const MarkdownBlockEditor = lazy(() => import('./MarkdownBlockEditor'))

const FORMAT_DEFAULT_LIMIT = 256 * 1024
const 外を見る間隔 = 4000
const 外を見る上限 = 2 * 1024 * 1024

/**
 * いま何をしている面か（`ファイルビュアにエディタ機能を追加` 設計§5-1）。
 *
 * **2値である。**「ビュアーを持たない」は種別から導くので、状態には写さない——
 * 導けるものを状態に持つと、片方だけ更新される余地が生まれる。
 */
interface Props {
  /** `agent_id` かローカルを表す `'local'` */
  host: string
  /** 相対パスの基準（その枠のパス）。**画面にも出す** */
  root: string
  /** 読むファイルの絶対パス。**開いているタブのうち、いま見ている1枚** */
  path: string
  /** 開いているタブの絶対パス（左から右の順） */
  tabs: string[]
  /** タブを押した。**並びは動かさず、選び直すだけ** */
  onSelectTab: (path: string) => void
  onOpenFile?: (path: string) => void
  /** タブの ✕。**1枚だけ閉じる**（下の `onClose` は列ごと） */
  onCloseTab: (path: string) => void
  onCloseTabs?: (paths: string[]) => void
  /** タブを並べ替えた（掴んで運ぶ／Ctrl+Shift+← →）。**動かすものはパスで渡す** */
  onReorderTab: (path: string, to: number) => void
  /** 並べ替えが確定した。**覚えるのはここだけ** */
  onReorderTabCommit: () => void
  /**
   * **列ごと**閉じる。省略すると閉じる操作を出さない。
   *
   * **タブの ✕ とは別物なので、ラベルを書き分ける**（要件の完了条件5）。残してある
   * のは、タブが10枚あるときに1枚ずつ閉じるのが苦行だからである。
   */
  onClose?: () => void
  /**
   * 読めなかったことを親へ知らせる（`イシューグループ_2026-0813-1804` 設計§6-5）。
   *
   * **省略すると断り文を出すだけで、列は開いたまま。** 渡すのは**復元した1件**のときだけで、
   * 利用者が自分で押した1件には渡さない——押した人には理由を見せるのが正しく、
   * **渡さないことがそのまま仕様の実体**になる。
   *
   * `status` は畳むか忘れるかの判断に要る。**畳むのは全部の失敗で、忘れるのは「無い」
   * （404）のときだけ**——寝ている PC で忘れると、起きたときに戻れなくなる。
   */
  onUnreadable?: (status: number | null) => void
}

/** 取ってきた画像。`url` は `blob:` なので、**使い終わったら捨てる**。 */
interface Picture {
  url: string
  bytes: number
  mediaType: string
  hash: string | null
}

async function 画像のハッシュ(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

interface FileEditSession {
  key: string
  host: string
  path: string
  account: string | null
  generation: number
  active: boolean
  revision: number
  content: FileContent | null
  text: string | null
  stamp: string | undefined
  conflict: boolean
  request: number | null
  pending: FileEditDetails | null | undefined
  timer: ReturnType<typeof setTimeout> | null
}

function canWriteFile(content: FileContent | null): content is FileContent & { stamp: string } {
  return content !== null && content.writable === true && content.truncated !== true &&
    typeof content.stamp === 'string' && content.stamp !== ''
}

export function FileView({
  host,
  root,
  path,
  tabs,
  onSelectTab,
  onCloseTab,
  onReorderTab,
  onReorderTabCommit,
  onClose,
  onUnreadable,
  onOpenFile,
  onCloseTabs,
}: Props) {
  const kind = fileKind(path)
  const リンクを開く = useCallback(
    (href: string): boolean => {
      const 先 = markdownAssetPath(path, href)
      if (先 === null || onOpenFile === undefined || !isUnder(root, 先)) return false
      onOpenFile(先)
      return true
    },
    [path, root, onOpenFile],
  )
  const 記事の部品 = useMemo<Components>(
    () => ({
      a: ({ node: _node, href, children, ...rest }) => (
        <a
          {...rest}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(event) => {
            if (href === undefined) return
            if (リンクを開く(href) || !/^(https?:|mailto:)/i.test(href)) event.preventDefault()
          }}
        >
          {children}
        </a>
      ),
    }),
    [リンクを開く],
  )
  /**
   * 拡張子ごとに、開いたときどちらで始めるか（要件③）。**載っていない拡張子は
   * 種別から導く**ので、空でも既定の見せ方はそのまま出る。
   *
   * **開いた瞬間の決めにしか使わない。** あとからトグルで変えたものを、設定が
   * 上書きしに来ることはない——**見ている最中に面が入れ替わるほうが害が大きい。**
   */
  const 拡張子ごとの見せ方 = useSettingsStore((state) => state.settings.file_modes)
  /**
   * その控え。**効果の依存に入れない**——設定を変えた瞬間に、開いている面が
   * 読み直されて**見ている最中に入れ替わる**。**開いた瞬間の決めにしか使わない。**
   */
  const 見せ方の控え = useRef(拡張子ごとの見せ方)
  見せ方の控え.current = 拡張子ごとの見せ方
  /**
   * 最新の知らせ先。**効果の依存に入れない**——渡し方が変わるたびに読み直しが走り、
   * 同じファイルをもう一度取りに行くことになる。
   */
  const 知らせ先 = useRef(onUnreadable)
  知らせ先.current = onUnreadable
  const [content, setContent] = useState<FileContent | null>(null)
  const [picture, setPicture] = useState<Picture | null>(null)
  const 画像URLの所有者 = useRef<Set<string> | null>(null)
  /** 拡張子は画像なのに、中身が画像として読めなかった（設計§7-2） */
  const [broken, setBroken] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /**
   * テキストが**設定の上限**で断られたか（413）。断り文の下に設定への導線を出す。
   *
   * **画像の 413 では立てない**——画像は別の上限（10 MB）で断られ、この設定では変わらない。
   * 501（古い PC）でも立てない。どちらも、導線を押した先で何も解決しない。
   */
  const [上限で断られた, set上限で断られた] = useState(false)
  /** 窓で読む面の窓の並びが変わった回数。探す窓に「探し直せ」と伝える */
  const [窓の世代, set窓の世代] = useState(0)
  /** ファイル閲覧の上限の一式（窓の長さ・プレビューの天井。全部サーバから受け取る） */
  const 上限 = useSettingsStore((state) => state.settings.file_view)
  // 設定がまだ届いていないか。成功しても失敗しても `false` になる（失敗なら既定の値で決める）
  const 設定を待つ = useSettingsStore((state) => state.loading)
  const [テキストでない, setテキストでない] = useState(false)
  const [loading, setLoading] = useState(true)
  /**
   * いま**ビュアーで見ている**のか、**エディタで編集している**のか（設計§5-1）。
   *
   * **名前を `raw` のままにしなかった。** 意味が反転している——もとの `raw=true`
   * （生テキスト）が、置き換え後は**エディタ**である。名前を残すと読めなくなる。
   */
  const [打つ層の印, set打つ層の印] = useState<打つ層の印型 | null>(null)
  const [mode, setMode] = useState<FileMode>(() => 既定のモード(kind, path, 拡張子ごとの見せ方))
  /**
   * 編集中の中身。**`null` は「まだ触っていない」**で、ディスクの中身をそのまま出す。
   *
   * **空文字列と区別する**——全部消したのも編集である。
   */
  const [書きかけ, set書きかけ] = useState<string | null>(null)
  /** 保存の最中か。**二重に走らせない** */
  const [保存中, set保存中] = useState(false)
  /** 保存が断られた理由。**出しても書きかけは捨てない**（設計§8-4） */
  /**
   * 保存が断られた理由。**競合かどうかを一緒に持つ**（設計§8-3）。
   *
   * 文だけだと、**競合のときにだけ出す2つの道**（読み直す／上書きする）を出し分けられない。
   * 競合以外で出すと、**押せて何も起きない**形になる。
   */
  const [保存の断り, set保存の断り] = useState<{ 文: string; 競合: boolean; 外?: boolean } | null>(null)
  /**
   * 次の保存が持っていく印（設計§8-3）。読んだ時点のものから始め、**保存のたびに更新する。**
   *
   * **中身を解釈しない。** 下書きの元の印と一致するかだけを比べ、保存時の判定は PC 側に任せる。
   * **古い PC は付けてこないので、無いことがありうる**——そのときは保存できない
   * （省けば上書きできる道を残さないため）。
   */
  const [印, set印] = useState<string | undefined>(undefined)
  /** 書きかけを `localStorage` から戻したか。**黙って戻さない**（設計§7-4） */
  const [戻した, set戻した] = useState(false)
  const [下書きの断り, set下書きの断り] = useState<string | null>(null)
  const 文書 = useRef<FileEditSession | null>(null)
  const 次の世代 = useRef(0)
  const [読込世代, set読込世代] = useState(0)
  const markdownEditorRef = useRef<MarkdownEditorHandle | null>(null)
  const markdownSearchRef = useRef<HTMLElement | null>(null)
  const markdownSearchApiRef = useRef<FileSearchAdapter | null>(null)
  const markdownImages = useRef(new Map<string, Promise<string>>())
  useKeptEffect(() => {
    const images = markdownImages.current
    return () => {
      for (const image of images.values()) void image.then((url) => { if (url.startsWith('blob:')) URL.revokeObjectURL(url) })
      images.clear()
    }
  }, [host, path])
  const markdownImage = useCallback((src: string): Promise<string> | string => {
    const file = markdownAssetPath(path, src)
    if (file === null) return src
    let image = markdownImages.current.get(file)
    if (!image) {
      image = readBlob(host, file).then((found) => found.url, () => src)
      markdownImages.current.set(file, image)
    }
    return image
  }, [host, path])
  const [blockOpened, setBlockOpened] = useState(false)
  const [sourceOpened, setSourceOpened] = useState(false)
  const sourceDisplayValue = useRef('')
  const [markdownComposing, setMarkdownComposing] = useState(false)
  const [markdownRevision, setMarkdownRevision] = useState(0)
  const pendingMarkdownMode = useRef(false)
  const pendingMarkdownSave = useRef<{ overwrite: boolean } | null>(null)
  const 次の依頼 = useRef(0)
  const 保存の門 = useRef(new Map<string, { id: number; done: Promise<void> }>())
  /**
   * 書きかけの置き場を口座ごとに分けるための名前（`lib/drafts.ts` と同じ作法）。
   *
   * **`lib/` から `stores/` は読めない**（依存の向きが逆流する）ので、**呼ぶ側で受けて渡す。**
   */
  const account = useAuthStore((state) => state.auth.account)
  /** 探す窓が開いているか（`ファイルビュアの中を Ctrl+F で探せるようにする` 設計） */
  const [find, setFind] = useState(false)
  /**
   * 探すために、プレビューから生テキストへこちらが切り替えたか。
   *
   * **黙って見せ方を変えない。** 押した人から見ると画面が別物になるので、
   * **なぜ変わったのかを1行で言う**。押されるまでは出さない。
   */
  const [切替えた, set切替えた] = useState(false)
  /**
   * 「切り替えてよいか」を尋ねている最中か。
   *
   * **押した瞬間に勝手に切り替えない**（利用者の指定）。押した結果、読んでいたものが
   * 消えるのがいちばん効くので、**先に断って選ばせる**。
   */
  const [切り替えるか, set切り替えるか] = useState(false)
  /**
   * 画像を**原寸を基準に**出すか（既定は「器に収める」）。
   *
   * **倍率だけでは 1:1 に届かない。** 上限は 200% なので、器の 2倍までしか伸びない
   * ——大きな画像を細い列で見ているときは、200% でもまだ原寸の半分以下である。
   * **基を原寸へ切り替えると、100% がちょうど 1:1 になる。**
   *
   * **ファイルを切り替えたら戻す。** 前の画像で切り替えた基準が、次の画像へ持ち越すと
   * 「開いた瞬間に巨大な画像が出る」ことになる。
   */
  const [原寸, set原寸] = useState(false)
  /** 読み込んだ画像の原寸の幅（px）。**無いうちは器に収まる**（CSS のフォールバック） */
  const [画像の幅, set画像の幅] = useState<number | null>(null)
  const [画像の高さ, set画像の高さ] = useState<number | null>(null)
  /**
   * 探す合図の回数。**窓が既に開いているときに、もう一度押された**ことを
   * 窓へ伝えるために要る（入力を選び直して打ち直せる状態にする）。
   */
  const [探す合図, set探す合図] = useState(0)
  /** 遡る箱。**探す相手であり、送る相手でもある** */
  const bodyRef = useRef<HTMLDivElement>(null)
  /** プレビューの箱。**中を探すときは、ここへ便りを送る** */
  const frameRef = useRef<HTMLIFrameElement>(null)
  const 静止を知らせる = usePreviewStill(frameRef)
  /** 打つ層（`<textarea>`）。**探す窓が当たりを選択で示すのに要る** */
  const editorRef = useRef<HTMLTextAreaElement>(null)
  const [zoom, 大きさ] = useFileZoom()
  // `CopyPath`（`FolderBrowser`）と同じ3つの状態。**片方だけ黙る作りにしない**

  const 現在の文書か = useCallback((対象: FileEditSession) =>
    対象.active && 文書.current === 対象, [])

  const 書きかけを確定する = useCallback((対象: FileEditSession) => {
    if (対象.timer !== null) {
      clearTimeout(対象.timer)
      対象.timer = null
    }
    if (対象.pending === undefined) return
    const 残り = 対象.pending
    const 成功 = 残り === null
      ? dropEdit(対象.host, 対象.path, 対象.account)
      : putEdit(対象.host, 対象.path, 残り.text, 対象.account, 残り.baseStamp)
    if (成功) 対象.pending = undefined
    if (現在の文書か(対象)) {
      set下書きの断り(成功 ? null : 残り === null
        ? '下書きをこのブラウザから削除できません。次に開くと以前の下書きが残っていることがあります。'
        : '下書きをこのブラウザに保存できません。入力は残っていますが、この画面を閉じると失われるおそれがあります。')
    }
  }, [現在の文書か])

  // **裏のタブに回しても読み直さない**——読み直すと、見せ方・探す窓・送った位置・
  // 打つ層の元に戻す履歴が消える
  useKeptLayoutEffect(() => {
    const 対象: FileEditSession = {
      key: JSON.stringify([account, host, path]), host, path, account,
      generation: ++次の世代.current, active: true, revision: 0,
      content: null, text: null, stamp: undefined, conflict: false,
      request: ++次の依頼.current, pending: undefined, timer: null,
    }
    文書.current = 対象
    set読込世代(対象.generation)
    setBlockOpened(false)
    setSourceOpened(false)
    sourceDisplayValue.current = ''
    setMarkdownComposing(false)
    setMarkdownRevision(0)
    pendingMarkdownMode.current = false
    pendingMarkdownSave.current = null
    const 読込依頼 = 対象.request
    const 読込中か = () => 現在の文書か(対象) && 対象.request === 読込依頼
    const made = new Set<string>()
    画像URLの所有者.current = made
    setLoading(true)
    setError(null)
    set上限で断られた(false)
    set窓の世代(0)
    setテキストでない(false)
    setMode(既定のモード(kind, path, 見せ方の控え.current))
    set書きかけ(null)
    set保存中(false)
    set保存の断り(null)
    set印(undefined)
    set戻した(false)
    set下書きの断り(null)
    // **ファイルを切り替えたら探す窓を畳む。** 前のファイルで打った語がそのまま
    // 残ると、当たりの数だけが別の文書のものに見える
    setFind(false)
    set切替えた(false)
    set切り替えるか(false)
    set原寸(false)
    set画像の幅(null)
    set画像の高さ(null)
    setBroken(false)
    setContent(null)
    setPicture(null)

    void (async () => {
      try {
        if (kind === 'image') {
          // **画像はテキストの口を1回も叩かない。** 二度運ぶ意味が無いうえ、
          // あちらは UTF-8 として読めないものを断るので、必ず失敗する
          const found = await readBlob(host, path)
          let hash: string | null = null
          if (found.bytes <= 外を見る上限) {
            try {
              hash = await 画像のハッシュ(found.blob!)
            } catch {}
          }
          if (読込中か()) {
            made.add(found.url)
            setPicture({ url: found.url, bytes: found.bytes, mediaType: found.mediaType, hash })
          } else {
            URL.revokeObjectURL(found.url)
          }
        } else {
          // **HTML と SVG も、まずここを通る**（設計§7-3）。断りの理由と
          // 「生テキストで見る」の中身が、この1回で揃う
          const result = await readFile(host, path)
          if (読込中か()) {
            対象.content = result
            対象.stamp = result.stamp
            setContent(result)
            const 残り = readEditDetails(host, path, account)
            if (result.truncated === true) {
              // **大きくて先頭の窓しか届いていないものには、下書きを重ねない**（設計§10-2）。
              // 全文が無いので、重ねても比べても嘘になる。**下書きは消さない**——
              // 復元の2つの分岐をどちらも飛ばせば `対象.pending` は触られず、保存した
              // 下書きはこのブラウザに残る
              if (残り !== null) set下書きの断り('大きくなったので編集できません（下書きは残してあります）')
            } else if (残り !== null && 残り.text !== result.text) {
              対象.text = 残り.text
              対象.stamp = 残り.baseStamp ?? undefined
              対象.conflict = 残り.baseStamp === null || 残り.baseStamp !== result.stamp
              set書きかけ(残り.text)
              set戻した(true)
              if (対象.conflict) {
                set保存の断り({
                  文: 残り.baseStamp === null
                    ? '下書きの元の版が分かりません。読み直すか、確認して自分の編集で上書きしてください。'
                    : '下書きを書き始めたあとにファイルが変わっています。読み直すか、自分の編集で上書きしてください。',
                  競合: true,
                })
              }
            } else if (残り !== null) {
              対象.pending = null
              書きかけを確定する(対象)
            }
            set印(対象.stamp)
            // **大きい Markdown だけを生テキストで始める**（`FORMAT_DEFAULT_LIMIT`）。
            //
            // **種別を見ずに掛けてはいけない。** ここは HTML と SVG も通るが、
            // あちらを描くのは `ReactMarkdown` ではなく `iframe`——**ブラウザ自身の
            // パーサが別の文書として**描くので、主線を塞がない。重いのは整形の道
            // だけであって、大きさそのものではない。
            //
            // 実際に取り違えて、**2 MB の HTML が `iframe` ではなく `<pre>` へ
            // 落ちた**（利用者の報告・2026-08-27）。しかも断り書きは Markdown に
            // 絞ってあるので、**理由も出ないまま整形が消えた**ように見えていた。
            // **ここで反転させない**（設計§5-3）。もとは「重いので生テキストで始める」
            // だったが、生テキストの居場所は**エディタ**になった。そのまま移すと
            // **「重いので編集で開く」**という別の意味になる——**重いものを黙って
            // 編集させるほうが危ない**ので、**ビュアー既定のまま**にする。
            //
            // **代わりに、重いことは下の `file-heavy` で言う**（整形に時間がかかること
            // と、編集へ切り替えれば整形せずに出ること）。**情報は落とさない。**
          }
        }
      } catch (err) {
        if (読込中か()) {
          if (err instanceof HostFsError && err.status === 415) setテキストでない(true)
          else setError(err instanceof Error ? err.message : '読めませんでした')
          if (err instanceof HostFsError && err.status === 413 && kind !== 'image') {
            set上限で断られた(true)
            // **「いま {上限}」を古い値で出さない。** 別のタブで上限を変えた直後に当たる
            void useSettingsStore.getState().load()
          }
          // **`if (読込中か())` の中で呼ぶ。** 外で呼ぶと、既に外れた古い `FileView` が
          // 親へ「読めなかった」を報告し、いま開いている列を巻き添えに畳む
          知らせ先.current?.(err instanceof HostFsError ? err.status : null)
        }
      } finally {
        if (読込中か()) {
          対象.request = null
          setLoading(false)
        }
      }
    })()

    const 離れる = () => 書きかけを確定する(対象)
    globalThis.addEventListener('pagehide', 離れる)
    return () => {
      対象.active = false
      globalThis.removeEventListener('pagehide', 離れる)
      書きかけを確定する(対象)
      // **作った URL は必ず捨てる。** 忘れると、開くたびにブラウザの中で溜まる
      for (const url of made) URL.revokeObjectURL(url)
      made.clear()
      if (画像URLの所有者.current === made) 画像URLの所有者.current = null
    }
  }, [host, path, kind, account, 現在の文書か, 書きかけを確定する])

  const relative = relativeOf(root, path)

  const markdown = kind === 'markdown'
  const boxed = needsSandbox(kind)
  /**
   * **大きくて先頭の窓だけが届いたか**（一括で読む線を超え、設定の上限以下）。届いたら
   * 生テキストを窓で少しずつ読む面へ出す（設計§10-2・`DESIGN.md` §48.23）。
   */
  const 窓で読む = content?.truncated === true
  /**
   * 箱（`iframe`）で描けるか。**大きくてもプレビューの天井以下なら描ける**——サーバが窓を
   * 繰り返し読んで流して返す。天井を超えたら箱へは送れない（ブラウザのタブが落ちる）。
   */
  const 箱で描ける = boxed && (!窓で読む || (content?.bytes ?? 0) <= 上限.preview_max_bytes)
  /**
   * **大きい HTML ／ SVG は、設定（プレビューの天井）が届くまで描き分けを決めない**。暫定の
   * 天井で決めると、一瞬だけ窓で読む面が出てから箱に替わる（コードレビュー対応 2026-11-23
   * 対応6）。Markdown とテキストは天井を見ないので待たない
   */
  const 天井を待つ = 窓で読む && boxed && 設定を待つ
  // 整形の逃げ道を出す相手（設計§7-4）。**画像には出さない**——テキストではないので、
  // 出しても読めない。代わりに大きさと種別を出す。
  //
  // **窓で読むときは、箱で描ける HTML ／ SVG だけ。** Markdown とテキスト、天井を超えた
  // HTML ／ SVG は、どちらへ切り替えても窓で読む面になる——押して何も変わらないものを置かない
  const モードを切り替えられる = 窓で読む ? 箱で描ける && !天井を待つ : markdown || boxed
  /**
   * このファイルを**書き戻せるか**（設計§8）。**決めるのはサーバ**で、画面は受け取るだけ
   * ——効いている根は「設定の `writable_roots` ＋ その口座で引けるプロジェクト全部」で、
   * **後者は記録を引かないと分からない**。**画面が自分で判定しない**（場所が2つあると食い違う）。
   *
   * 書けないファイルでも**ソースは読める**。トグルは残し、行き先を**読み取り専用の
   * 生テキスト**にする——消すと、このイシュー以前にできていた「整形を外して中を見る」を
   * 取り上げることになる。
   */
  const 書ける = content?.writable === true
  /** トグルの言葉。**書けないファイルで「編集する」と言わない**（嘘になる） */
  const 切替の言葉 = 窓で読む ? (mode === 'viewer' ? '生テキストで見る' : '描いた形で見る')
    : markdown && 書ける ? (mode === 'editor' ? 'ブロック編集に切り替える' : 'Markdownソースに切り替える')
    : mode === 'editor' ? '見る' : 書ける ? '編集する' : '生テキスト'
  useEffect(() => {
    if (!markdown || loading) return
    if (mode === 'viewer') setBlockOpened(true)
    else setSourceOpened(true)
  }, [markdown, mode, loading])
  /**
   * トグルの印。**`切替の言葉` と同じ3つに分かれる**（`DESIGN.md` §39.6）。
   *
   * **3状態とも印を持たせる。** 文字を落としておきながら絵を片方にしか置かないと、
   * **押すまで行き先が読めない**——§39.6 がターミナルトグルで一度踏んで訂正した穴で、
   * ここも直前まで**狭い窓では3状態とも同じ `< >`** を出していた。
   *
   * **書けないファイルはペンにしない。** `切替の言葉` が「編集する」と言わないのと
   * 同じ理由で、保存できないのにペンを出すと嘘になる。
   */
  const 切替の印 = 窓で読む ? (mode === 'viewer' ? <CodeGlyph /> : <EyeGlyph />)
    : markdown && mode === 'viewer' ? <CodeGlyph />
    : mode === 'editor' ? <EyeGlyph /> : 書ける ? <PencilGlyph /> : <CodeGlyph />
  /** いま箱（`iframe`）で描いているか。**箱の中へは外から触れない** */
  const 箱で描いている = boxed && mode === 'viewer' && 箱で描ける
  /**
   * いま中を探せるか。**探せるのはテキストとして出している2つだけで、これは選択では
   * なく制約である**（`ファイルビュアの中を Ctrl+F で探せるようにする` 要件）。
   *
   * - 画像は**文字を持たない**
   * - HTML ／ SVG の箱は `allow-same-origin` を書いていないので**別の出自を名乗る**
   *   ——外から中身に触れないのは**隔離が効いている証拠**であって、直すべき不具合ではない
   */
  /** いま出す本文。**触っていなければディスクの中身そのもの** */
  const 本文 = 書きかけ ?? content?.text ?? ''
  if (mode === 'editor') sourceDisplayValue.current = 本文
  /** ディスクの中身と違うか。**空にしたのも違いである** */
  const 変えた = 書きかけ !== null && content !== null && 書きかけ !== content.text
  const 未保存か = (タブ: string) => (タブ === path ? 変えた : hasEdit(host, タブ, account))
  const タブの名前 = useMemo(() => tabLabels(tabs), [tabs])
  const [タブがあふれた, setタブがあふれた] = useState(false)
  /**
   * 保存を押せるか。**ボタンと鍵盤が同じ述語を読む**（設計§6-7）——別々に書くと
   * 「ボタンは押せないのに鍵盤では保存できる」が起こる。
   *
   * - **切れている中身は保存させない**（設計§9）。一部しか読んでいないものを書くと
   *   **ファイルを切り詰めて上書きする**
   * - **印が無ければ保存させない**（設計§8-3）。省けば上書きできる道を残さない
   */
  const 保存できる =
    変えた && !保存中 && canWriteFile(content) && 印 !== undefined && 印 !== '' &&
    保存の断り?.競合 !== true
  const 探せる = !loading && content !== null && !箱で描いている
  /**
   * 探す入口を出すか。**プレビューでも出す**（利用者の指摘・2026-09-08）。
   *
   * # 箱の中は探せない。だから、探せる見せ方へ連れていく
   *
   * `iframe` は別の出自を名乗るので、**外から中身に触れない**——これは隔離が効いて
   * いる証拠であって、直せる不具合ではない。**入口を出さない**という前の答えは、
   * 「押せるのに何も起きないボタンを出さない」という理由では正しかったが、
   * **利用者から見ると「探せない道具」に見えていた**。
   *
   * **押したら生テキストへ切り替えて、そこで探す。** 同じ中身の別の見せ方であり、
   * 元から用意してある逃げ道でもある。**何も起きないボタンにはならず、黙って
   * 画面を変えることもしない**（切り替えたことは1行で言う）。
   *
   * **画像にだけは出さない。** あちらは文字を持たないので、連れていく先が無い。
   */
  /**
   * **箱の中をそのまま探せるか。**
   *
   * # 見ている姿を壊さずに探す（利用者の指定・2026-09-08）
   *
   * 前は「押したら生テキストへ切り替えて、そこで探す」にしていた。**筋は通っていたが、
   * 求められていたのは回避ではなく本体だった**——プレビューで読んでいるのは**整形された
   * 姿**なので、生テキストへ変わった瞬間に**探す目的そのものが半分消える**。
   *
   * # 隔離は1段も緩めていない
   *
   * 親から中へ手を伸ばす道（`allow-same-origin` を足す）は**採らなかった**。あれは
   * `allow-scripts` と並ぶと、**箱がダッシュボードと同じ出自を名乗れて script が自分で
   * `sandbox` を外せる**——利用者の手元の任意の HTML に、ダッシュボードの鍵を渡すのと
   * 同じになる。
   *
   * **代わりに、中へ探す係を置いて指示だけを渡す**（サーバの `FINDER_JS`。宛先は
   * [`previewUrl`]）。`postMessage` は隔離された箱にも元から許されているので、
   * **できることは1つも増えていない。**
   *
   * # SVG には足していない
   *
   * `</svg>` の外に要素を置けないので、同じ手が使えない。あちらは下の断りを通して
   * 生テキストへ切り替える道が残る。
   */
  const 箱の中で探せる = 箱で描いている && kind === 'html'
  /**
   * 打つ層で当たりを示す形か。**エディタを出しているときだけ。**
   *
   * **描き分けと同じ条件から導く**——別々に書くと、片方だけ直したときに「探せると
   * 言っているのに打つ層が無い」が起こる。下の描き分けは
   * 「箱 → 整形 Markdown → それ以外はエディタ」の順なので、**その「それ以外」がここ**。
   *
   * **`探せる` に `mode` を混ぜていない**ことに注意（設計§5-4）。探せるかどうかは
   * 今までどおりで、**どの道で探すか**だけがモードで変わる。
   */
  const 打つ層で探せる =
    探せる && picture === null && !(markdown && mode === 'viewer') && !窓で読む
  const 探す入口 = !loading && content !== null

  /**
   * 探し始める。**プレビューなら、生テキストへ連れていってから開く。**
   *
   * 既に開いているときも合図だけ増やす——**もう一度押したら打ち直せる**のが
   * 探す窓の作法である。
   */
  const 探し始める = useCallback(() => {
    /*
      **見ている姿を壊さない。** HTML のプレビューは、箱の中の係へ頼めばそのまま探せる。

      SVG だけは係を置けないので、**切り替えるしかない**——ただし**黙って切り替えない**。
      押した結果、見ていたものが消えるのがいちばん効くので、**先に断って選ばせる**。
    */
    if (箱で描いている && !箱の中で探せる) {
      set切り替えるか(true)
      return
    }
    setFind(true)
    set探す合図((n) => n + 1)
  }, [箱で描いている, 箱の中で探せる])

  /** 断りを受けて、エディタへ切り替えてから探す（SVG だけが通る道） */
  const 切り替えて探す = useCallback(() => {
    set切り替えるか(false)
    setMode('editor')
    set切替えた(true)
    setFind(true)
    set探す合図((n) => n + 1)
  }, [])

  const 書き出しを取り消す = useCallback((対象: FileEditSession) => {
    if (対象.timer !== null) {
      clearTimeout(対象.timer)
      対象.timer = null
    }
    対象.pending = undefined
  }, [])

  const 書きかけを打つ = useCallback((次: string) => {
    const 対象 = 文書.current
    if (対象 === null || 対象.generation !== 読込世代 || !現在の文書か(対象) || !canWriteFile(対象.content)) return
    if (次 === (対象.text ?? 対象.content.text)) return
    対象.revision += 1
    対象.text = 次
    set書きかけ(次)
    対象.pending = 次 === 対象.content.text && !対象.conflict && 対象.request === null
      ? null : { text: 次, baseStamp: 対象.stamp ?? null }
    if (対象.timer !== null) clearTimeout(対象.timer)
    対象.timer = setTimeout(() => 書きかけを確定する(対象), WRITE_DEBOUNCE_MS)
  }, [読込世代, 現在の文書か, 書きかけを確定する])

  const 保存を始める = useCallback((対象: FileEditSession) => {
    if (!現在の文書か(対象) || 対象.request !== null) return null
    const id = ++次の依頼.current
    const 世代 = 対象.generation
    const 前 = 保存の門.current.get(対象.key)?.done
    let 終える!: () => void
    const done = new Promise<void>((resolve) => { 終える = resolve })
    保存の門.current.set(対象.key, { id, done })
    対象.request = id
    set保存中(true)
    const 有効 = () => 現在の文書か(対象) && 対象.generation === 世代 && 対象.request === id
    return {
      前,
      有効,
      終える: () => {
        if (現在の文書か(対象) && 対象.request === id) {
          対象.request = null
          set保存中(false)
        }
        if (保存の門.current.get(対象.key)?.id === id) 保存の門.current.delete(対象.key)
        終える()
      },
    }
  }, [現在の文書か])

  const 保存する = useCallback(async (印を取り直すか = false) => {
    const 対象 = 文書.current
    if (対象 === null || 対象.generation !== 読込世代 || !canWriteFile(対象.content) || 対象.text === null) return
    if (!印を取り直すか && (対象.conflict || !対象.stamp || 対象.text === 対象.content.text)) return
    const 送る = 対象.text
    const 元の印 = 対象.stamp
    const 元の中身 = 対象.content
    const revision = 対象.revision
    const 依頼 = 保存を始める(対象)
    if (依頼 === null) return
    set保存の断り(null)
    try {
      if (依頼.前 !== undefined) await 依頼.前
      if (!依頼.有効()) return
      let 使う印 = 元の印
      if (印を取り直すか) {
        const 最新 = await readFile(対象.host, 対象.path)
        if (!依頼.有効()) return
        if (!canWriteFile(最新)) throw new Error('書き込み可能なファイル全体と版を確認できないため、上書きできません。')
        使う印 = 最新.stamp
      }
      if (!使う印) return
      const 答え = await writeFile(対象.host, 対象.path, 送る, 使う印)
      if (!依頼.有効()) return
      対象.content = { ...元の中身, text: 送る, bytes: 答え.bytes, stamp: 答え.stamp }
      対象.stamp = 答え.stamp
      対象.conflict = false
      setContent(対象.content)
      set印(答え.stamp)
      set戻した(false)
      書き出しを取り消す(対象)
      if (対象.revision === revision || 対象.text === 送る) {
        対象.text = null
        set書きかけ(null)
        対象.pending = null
      } else {
        対象.pending = { text: 対象.text ?? 元の中身.text, baseStamp: 答え.stamp }
      }
      書きかけを確定する(対象)
    } catch (err) {
      if (!依頼.有効()) return
      対象.conflict = 対象.conflict || (err instanceof HostFsError && err.status === 409)
      set保存の断り({
        文: err instanceof Error ? err.message : '保存できませんでした',
        競合: 対象.conflict,
      })
    } finally {
      依頼.終える()
    }
  }, [読込世代, 保存を始める, 書き出しを取り消す, 書きかけを確定する])

  const 読み直す = useCallback(async () => {
    const 対象 = 文書.current
    if (対象 === null || 対象.generation !== 読込世代) return
    const revision = 対象.revision
    const 依頼 = 保存を始める(対象)
    if (依頼 === null) return
    try {
      if (依頼.前 !== undefined) await 依頼.前
      if (!依頼.有効()) return
      const 最新 = await readFile(対象.host, 対象.path)
      if (!依頼.有効()) return
      if (対象.revision !== revision) {
        set保存の断り({ 文: '読み直している間に入力があったため、編集を残しました。', 競合: 対象.conflict })
        return
      }
      対象.content = 最新
      対象.stamp = 最新.stamp
      対象.text = null
      対象.conflict = false
      対象.generation = ++次の世代.current
      set読込世代(対象.generation)
      setContent(最新)
      set印(最新.stamp)
      set書きかけ(null)
      set戻した(false)
      set保存の断り(null)
      書き出しを取り消す(対象)
      対象.pending = null
      書きかけを確定する(対象)
    } catch (err) {
      if (!依頼.有効()) return
      set保存の断り({
        文: err instanceof Error ? err.message : '読み直せませんでした',
        競合: 対象.conflict,
      })
    } finally {
      依頼.終える()
    }
  }, [読込世代, 保存を始める, 書き出しを取り消す, 書きかけを確定する])

  const [外で読み直した, set外で読み直した] = useState(false)
  useEffect(() => {
    if (!外で読み直した) return
    const 待ち = setTimeout(() => set外で読み直した(false), 8000)
    return () => clearTimeout(待ち)
  }, [外で読み直した])

  const 画像の変更を見る = useCallback(async (対象: FileEditSession) => {
    const いまの画像 = picture
    if (いまの画像 === null || いまの画像.hash === null || いまの画像.bytes > 外を見る上限) return
    const この画像のままか = () =>
      kind === 'image' && 現在の文書か(対象) && 対象.generation === 読込世代 &&
      対象.request === null && picture === いまの画像
    let 最新: Awaited<ReturnType<typeof readBlob>> | null = null
    let 保持する = false
    try {
      最新 = await readBlob(対象.host, 対象.path)
      if (!この画像のままか()) return
      const hash = await 画像のハッシュ(最新.blob!)
      if (!この画像のままか()) return
      if (
        最新.bytes === いまの画像.bytes &&
        最新.mediaType === いまの画像.mediaType &&
        hash === いまの画像.hash
      ) return
      const made = 画像URLの所有者.current
      if (!made?.has(いまの画像.url)) return
      URL.revokeObjectURL(いまの画像.url)
      made.delete(いまの画像.url)
      made.add(最新.url)
      保持する = true
      setPicture({ url: 最新.url, bytes: 最新.bytes, mediaType: 最新.mediaType, hash })
      setBroken(false)
      set原寸(false)
      set画像の幅(null)
      set画像の高さ(null)
      set外で読み直した(true)
    } catch {
      return
    } finally {
      if (最新 !== null && !保持する) URL.revokeObjectURL(最新.url)
    }
  }, [kind, picture, 読込世代, 現在の文書か])

  const 外の変更を見る = useCallback(async () => {
    const 対象 = 文書.current
    if (対象 === null || 対象.generation !== 読込世代 || 対象.request !== null || 対象.conflict) return
    if (kind === 'image') {
      await 画像の変更を見る(対象)
      return
    }
    const いまの中身 = 対象.content
    if (いまの中身 === null || いまの中身.truncated === true || いまの中身.bytes > 外を見る上限) return
    let 最新: FileContent
    try {
      最新 = await readFile(対象.host, 対象.path)
    } catch {
      return
    }
    if (文書.current !== 対象 || 対象.generation !== 読込世代 || 対象.request !== null || 対象.content !== いまの中身) return
    if (!最新.stamp || 最新.stamp === 対象.stamp) return
    if (最新.text === いまの中身.text) {
      対象.content = 最新
      対象.stamp = 最新.stamp
      setContent(最新)
      set印(最新.stamp)
      return
    }
    if (対象.text !== null && 対象.text !== いまの中身.text) {
      対象.conflict = true
      set保存の断り({ 文: '開いている間に、外でこのファイルが書き換わりました。書きかけは残してあります。どちらを採るか選んでください。', 競合: true, 外: true })
      return
    }
    対象.content = 最新
    対象.stamp = 最新.stamp
    setContent(最新)
    set印(最新.stamp)
    if (対象.text !== null) {
      対象.text = null
      set書きかけ(null)
      書き出しを取り消す(対象)
      対象.pending = null
      書きかけを確定する(対象)
    }
    set外で読み直した(true)
  }, [kind, 読込世代, 画像の変更を見る, 書き出しを取り消す, 書きかけを確定する])
  usePoll(外の変更を見る, 外を見る間隔)

  const 編集を捨てる = useCallback(() => {
    const 対象 = 文書.current
    if (対象 === null || 対象.generation !== 読込世代 || !現在の文書か(対象) || 対象.request !== null) return
    対象.revision += 1
    対象.text = null
    対象.stamp = 対象.content?.stamp
    対象.conflict = false
    set書きかけ(null)
    set印(対象.stamp)
    set戻した(false)
    set保存の断り(null)
    書き出しを取り消す(対象)
    対象.pending = null
    書きかけを確定する(対象)
  }, [読込世代, 現在の文書か, 書き出しを取り消す, 書きかけを確定する])

  const requestSave = (overwrite = false) => {
    if (markdown && mode === 'viewer') {
      if (markdownEditorRef.current?.isComposing()) {
        pendingMarkdownSave.current = { overwrite }
        return
      }
      if (markdownEditorRef.current && !markdownEditorRef.current.flush(true)) return
    }
    void 保存する(overwrite)
  }

  const toggleMode = () => {
    if (markdown && mode === 'viewer') {
      if (markdownEditorRef.current?.isComposing()) {
        pendingMarkdownMode.current = true
        return
      }
      if (markdownEditorRef.current && !markdownEditorRef.current.flush(true)) return
    }
    setMode((now) => now === 'viewer' ? 'editor' : 'viewer')
    set切替えた(false)
    set切り替えるか(false)
  }

  /*
    **Ctrl+F ／ Ctrl+G を奪うのは、探す入口があるときだけ。**

    ブラウザの探索は画面全体が対象なので、「開いているファイルの中だけ」という目的を
    ブラウザ側の機能では満たせない。一方**常に奪うのは行き過ぎ**で、ファイルビュアを
    開いていない画面でまで奪うと、ブラウザ本来の探索を取り上げることになる。

    **プレビューでも奪うようになった。** 奪ったうえで生テキストへ連れていくので、
    **押した結果が必ず在る**——奪っておいて何もしないのが、いちばん悪い形である。

    **焦点の位置で結果を変えない**（`lib/keys.ts` の作法）。この画面には入力口が2つ
    常設されているが、Ctrl+F はどちらでも文字を打つ操作ではないので、奪っても
    打鍵の邪魔にならない。**窓の中の Ctrl+G は窓自身が先に食う**（あちらでは「次へ」）
    ので、ここへは来ない。
  */
  useLayoutEffect(() => {
    if (!探す入口) {
      return
    }
    const 押した = (event: KeyboardEvent) => {
      if (
        !isFindOpen({
          key: event.key,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          metaKey: event.metaKey,
          shiftKey: event.shiftKey,
          isComposing: event.isComposing,
        })
      ) {
        return
      }
      event.preventDefault()
      探し始める()
    }
    globalThis.addEventListener('keydown', 押した)
    return () => globalThis.removeEventListener('keydown', 押した)
  }, [探す入口, 探し始める])

  return (
    <section
      data-testid="file-view"
      data-path={path}
      data-kind={kind}
      /*
        **器が大きさを持ち、本文がそれを読む**（`index.css` の `.file-zoom`）。

        **`.prose-dashboard` へ直接書かない。** あちらは構造化ビューと共用しているので、
        値そのものを動かすと**関係の無い画面（履歴）まで一緒に動く**。ここで渡すのは
        「どこから取るか」だけで、器の外ではフォールバックが効く。
      */
      style={{ '--file-zoom': zoom / 100 } as CSSProperties}
      // **入れ物の高さいっぱいに広がる。** これが無いと中身が伸び放題になり、
      // 下の `overflow-auto` が効かずに親ごとはみ出す（兄弟の `FolderBrowser` と同じ理由）。
      // `overflow-auto` が言うのは「はみ出したら遡らせる」だけで、**どこまでがはみ出しかは
      // 別に決まっている必要がある**。高さが `auto` のままだと箱も中身と一緒に伸びるので、
      // はみ出しが永久に発生しない——遡れないのに、画面には「短い文書」に見える
      /*
        **`pt-2` と `gap-2`（どちらも 8px）は、タブ帯が当てにしている。** 帯は掴んだ
        1枚のために上下へ 6px はみ出す箱を持ち、`-my-1.5` で外形だけ戻している
        （`FileTabs.tsx`・`DESIGN.md` §48.18）。**ここを詰めると、はみ出した箱が
        下の本文へ被さる**——帯は `onPointerMove` を持つので、当たり判定も一緒に降りる。
      */
      className="file-zoom relative flex h-full min-h-0 flex-col gap-2 pt-2 [&>p]:px-2"
    >
      {/*
        **1行に保つ**（`flex-nowrap`）。3つの工事（タブ・探す・文字の大きさ）が同じ帯へ
        入り、どれも「狭い窓で2行にならない」を完了条件に挙げている。折り返しを許すと、
        部品が増えるたびにヘッダが伸びて中身が下へ押し出される。

        **折り返しを禁じたぶん、いちばん広い部品が入らなくなる。** `生テキストで見る`
        （約120px）だけは狭い窓で印にする——**`DESIGN.md` §39.6 のターミナルトグルが
        同じことをしている**。

        並びは**左から、効く相手が近いものから遠いものへ**。
        「どのファイルか（タブ）」→「中身をどう読むか（探す・大きさ・整形／生）」→
        「外へ出す」→「閉じる」。
      */}
      {/*
        **`items-center` を外さないこと。** 伸ばす（既定の `items-stretch`）に変えると、
        タブ帯の負の余白が「外形を戻す」意味を失い、帯だけが段から溢れる（§48.18）。
      */}
      <header className="band-face flex items-center gap-1.5 has-[[data-dragging=true]]:relative has-[[data-dragging=true]]:z-10 has-[[data-landing=true]]:relative has-[[data-landing=true]]:z-10">
        {/*
          **タブ帯が、もとの相対パスの chip を置き換える**（`FileTabs`）。
          役目が同じ（いま何を見ているか）で、`data-tip` も引き継いでいるので、
          置き換えても失われる情報が無い。
        */}
        <FileTabs
          tabs={tabs}
          current={path}
          onSelect={onSelectTab}
          onClose={onCloseTab}
          onReorder={onReorderTab}
          onReorderCommit={onReorderTabCommit}
          unsaved={未保存か}
          onOverflowChange={setタブがあふれた}
        />
        {タブがあふれた && tabs.length > 1 && (
          <Popover>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="file-tab-list-open"
                aria-label={`開いているファイルの一覧（${tabs.length}件）`}
                data-tip={`開いているファイルの一覧（${tabs.length}件）`}
                className="h-7 shrink-0 gap-0.5 px-1.5 text-xs tabular-nums"
              >
                {tabs.length}
                <ChevronGlyph direction="down" className="size-3" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-[min(20rem,90vw)] p-1" data-testid="file-tab-list">
              <ul className="flex flex-col">
                {tabs.map((タブ, i) => (
                  <li key={タブ} className="flex items-center">
                    <button
                      type="button"
                      data-testid="file-tab-list-item"
                      data-current={タブ === path || undefined}
                      data-tip={タブ}
                      onClick={() => onSelectTab(タブ)}
                      className={`hover:bg-secondary flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded px-2 py-1.5 text-left text-xs ${タブ === path ? 'file-tab-selected text-foreground' : 'text-muted-foreground'}`}
                    >
                      <FileTypeIcon type={fileIcon(タブ)} className="size-4 shrink-0" />
                      <span className="truncate">{タブの名前[i]}</span>
                      {未保存か(タブ) && <span aria-hidden className="file-tab-dot" />}
                      {未保存か(タブ) && <span className="sr-only">（未保存）</span>}
                    </button>
                    <button
                      type="button"
                      aria-label={`${タブの名前[i]} を閉じる`}
                      data-tip="閉じる"
                      onClick={() => onCloseTab(タブ)}
                      className="hover:bg-secondary text-muted-foreground grid size-7 shrink-0 cursor-pointer place-items-center rounded"
                    >
                      <CloseGlyph className="size-3" />
                    </button>
                  </li>
                ))}
              </ul>
              {onCloseTabs !== undefined && (
                <div className="border-border mt-1 flex gap-1 border-t pt-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="file-tab-close-others"
                    onClick={() => onCloseTabs(tabs.filter((タブ) => タブ !== path))}
                  >
                    ほかを閉じる
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="file-tab-close-saved"
                    disabled={tabs.every((タブ) => タブ === path || 未保存か(タブ))}
                    onClick={() => onCloseTabs(tabs.filter((タブ) => タブ !== path && !未保存か(タブ)))}
                  >
                    保存済みを閉じる
                  </Button>
                </div>
              )}
            </PopoverContent>
          </Popover>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-1">
          {探す入口 && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="file-find-open"
              aria-label="このファイルの中を探す"
              data-tip="このファイルの中を探す"
              data-tip-keys="Ctrl+F"
              aria-pressed={find}
              onClick={探し始める}
            >
              <SearchGlyph />
            </Button>
          )}

          {/*
            **文字の大きさ**（`ファイルビュアの文字を小さめに始め…` 設計）。

            **3つで1つのまとまりに見せる。** 間を詰め、囲みを共有する——別々の
            ボタンに見えると、真ん中の数字が押せることが読めない。

            **端では押せなくする。** 押せるのに何も起きないものは、壊れているのと
            見分けが付かない。

            **「拡大／縮小」と呼ばない**（`DESIGN.md` §39.5）。その語は画面の行き来に
            取ってある。ここは「文字を大きく／小さく」。
          */}
          <div
            data-testid="file-zoom"
            hidden={テキストでない}
            className="flex shrink-0 items-center"
          >
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="file-zoom-out"
              aria-label="文字を小さく"
              data-tip="文字を小さく"
              disabled={zoom <= ZOOM_STEPS[0]}
              onClick={大きさ.小さく}
            >
              <MinusGlyph />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="file-zoom-reset"
              aria-label={`文字の大きさ ${zoom}%。押すと既定へ戻す`}
              data-tip="既定の大きさへ戻す"
              className="min-w-9 px-1 text-[11px] tabular-nums"
              onClick={大きさ.戻す}
            >
              {zoom}%
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="file-zoom-in"
              aria-label="文字を大きく"
              data-tip="文字を大きく"
              disabled={zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]}
              onClick={大きさ.大きく}
            >
              <PlusGlyph />
            </Button>
          </div>

          {/* **「生テキストで見る」を、見る／編集するのトグルへ置き換えた**（設計§5）。
              綴りも `file-toggle-raw` から変えてある——**`raw` は意味が反転している**
              ので、印に残すと次に読む人が取り違える。

              **ビュアーを持たない種別には出さない**（`text` ／ `image`）。要件は
              「押しても反応しない」と書いていたが、**この PJT は「出さない」を採る**
              （押せて何も起きないものは壊れて見える）。**無いことは `DESIGN.md` の
              総当たり表へ「意図して出さない」と記録してある。** */}
          {モードを切り替えられる && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="file-toggle-mode"
              aria-pressed={markdown ? mode === 'viewer' : mode === 'editor'}
              aria-label={切替の言葉}
              data-tip={切替の言葉}
              className="ml-1.5"
              onClick={toggleMode}
            >
              {/* **印だけにする**（§39.6）。言葉は `aria-label` と `data-tip` に残る */}
              {切替の印}
            </Button>
          )}
          {/* **保存はエディタのときだけ出す。** ビュアーに出しても書く対象が無い。

              **押せる条件は `保存できる` 1つ**（設計§6-7）——ボタンと、のちに足す
              鍵盤の道が**同じ述語を読む**。別々に書くと食い違う。 */}
          {(mode === 'editor' || markdown) && 書ける && !窓で読む && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="file-save"
              data-unsaved={保存できる || undefined}
              aria-label={保存中 ? '保存中' : '保存する'}
              aria-busy={保存中 || undefined}
              data-tip={保存中 ? '保存中' : '保存する'}
              data-tip-keys={保存中 ? undefined : 'Ctrl+S'}
              disabled={!保存できる || markdownComposing}
              className={`${モードを切り替えられる ? '' : 'ml-1.5 '}file-save`}
              onClick={() => requestSave()}
            >
              <SaveGlyph className={保存中 ? 'animate-pulse' : undefined} />
            </Button>
          )}
          {/* **押す道はリンクにする**（設計§6-2）。`window.open` を呼ぶボタンにすると、
              中クリック・修飾キー・キーボード操作・ブラウザ自身の「新しいタブで開く」を
              こちらで作り直すことになる。

              **宛先は `rawUrl` そのまま**（設計§6-3）——画面で文字列を継ぎ足さない。

              **種別で出し分けない**（設計§6-6）。表に無いものも `text/plain` で字が出る
              ようになったので、押して意味の無い相手でも字か理由のどちらかは必ず出る。

              **ここでいう「タブ」はブラウザのタブである**——左のタブ帯（アプリの中の
              タブ）とは別物なので、同じ帯に2つの意味の「タブ」が並ぶ

              **プレビューの天井を超えた大きいファイルには出さない。** サーバは丸ごと送れない
              大きさを断るので、押せて断られるだけの物になる */}
          {!(窓で読む && (天井を待つ || (content?.bytes ?? 0) > 上限.preview_max_bytes)) && (
            <Button asChild variant="ghost" size="icon-sm" className="ml-1.5">
              <a
                data-testid="file-open-tab"
                href={rawUrl(host, path)}
                target="_blank"
                rel="noopener"
                aria-label="ブラウザで開く"
                data-tip="ブラウザで開く"
              >
                <ExternalLinkGlyph />
              </a>
            </Button>
          )}
          {onClose !== undefined && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="file-close"
              className="ml-1.5"
              /* **タブの ✕ は1枚だけ、こちらは列ごと。** 2つの「閉じる」が同じ帯に
                 並ぶので、ラベルで書き分ける（要件の完了条件5） */
              aria-label="ファイルの列を閉じる"
              data-tip="ファイルの列を閉じる"
              onClick={onClose}
            >
              <CloseGlyph />
            </Button>
          )}
        </div>
      </header>

      {error !== null && (
        <p data-testid="file-error" className="text-xs text-red-400">
          {error}
        </p>
      )}

      {/* **断り文は PC が作った事実として残し、導線は画面が足す**（設計§10-2）。
          どこを押せば読めるようになるかまで言う */}
      {上限で断られた && <FileLimitHint />}

      {外で読み直した && (
        <p
          role="status"
          data-testid="file-external-reload"
          className="bg-popover text-muted-foreground border-border pointer-events-none absolute bottom-3 left-1/2 z-20 -translate-x-1/2 rounded-md border px-2.5 py-1 text-xs shadow-md"
        >
          外で書き換わったので、読み直しました
        </p>
      )}

      {テキストでない && (
        <div data-testid="file-unsupported" className="text-muted-foreground flex flex-col items-center gap-2 py-10 text-center text-xs">
          <p>テキストではないので、ここでは中身を表示できません。</p>
          <a className="text-primary underline underline-offset-2" href={rawUrl(host, path)} target="_blank" rel="noopener">
            ブラウザで開く
          </a>
        </div>
      )}

      {/* **黙って見せ方を変えない。** 箱の中は外から触れないので、探すには生テキストへ
          移るしかない——**移ったこと自体は正しいが、理由を言わないと画面が壊れたように
          見える**。「整形して見る」で戻れることまで書く */}
      {/* **黙って切り替えない**（利用者の指定・2026-09-08）。SVG は箱の中に係を置けない
          ので、探すには生テキストへ移るしかない——**移るかどうかは押した人が決める** */}
      {切り替えるか && 箱で描いている && (
        <p
          data-testid="file-find-confirm"
          className="flex flex-wrap items-center gap-2 px-2 text-xs text-amber-300"
        >
          <span>
            この見せ方のままでは中を探せません。生テキストに切り替えて探しますか（表示が
            変わります
            {窓で読む
              ? '。生テキストは読み込んだ範囲だけを探します'
              : content !== null && content.bytes > FORMAT_DEFAULT_LIMIT
                ? `。大きいので時間がかかります：${formatMegabytes(content.bytes)}`
                : ''}
            ）。
          </span>
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="file-find-confirm-go"
            onClick={切り替えて探す}
          >
            切り替えて探す
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="file-find-confirm-cancel"
            onClick={() => set切り替えるか(false)}
          >
            やめる
          </Button>
        </p>
      )}

      {切替えた && mode === 'editor' && (
        <p data-testid="file-find-switched" className="text-xs text-amber-300">
          中を探すために、編集の面に切り替えました（プレビューのままでは中に触れません）。
          「見る」で戻せます。
        </p>
      )}

      {/* **黙って戻さない**（設計§7-4）。前に開いたときの書きかけが残っていたら
          そう言い、**捨てる道を必ず添える**——添えないと、ディスクの中身へ戻る手が
          無くなる */}
      {戻した && (
        <p data-testid="file-unsaved" className="text-xs text-amber-300">
          未保存の変更があります（前に開いたときの続きです）。
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="file-discard"
            disabled={保存中}
            onClick={編集を捨てる}
          >
            編集を捨てる
          </Button>
        </p>
      )}

      {/* **断られても書きかけは消さない**（設計§8-4）。理由をそのまま出す——
          「許可されていない場所」「他所で書き換えられていた」は、**利用者が直せる
          ものと直せないものが違う**ので、こちらでまとめない */}
      {保存の断り !== null && (
        <p
          data-testid="file-save-error"
          /* **改行を保つ**（設計§8-2）。サーバは「どこなら書けるか」「どう足すか」を
             改行で3段に分けて返すのに、**HTML の既定では改行が空白に潰れる**——
             決めた効き目が、表示で失われていた。**長いパスで横へはみ出させない**
             ので `break-words` も要る */
          className={`text-xs break-words whitespace-pre-line ${保存の断り.外 ? 'text-amber-300' : 'text-red-300'}`}
        >
          {保存の断り.外 ? '' : '保存できませんでした：'}{保存の断り.文}
        </p>
      )}

      {下書きの断り !== null && (
        <p data-testid="file-draft-error" className="text-xs break-words whitespace-pre-line text-red-300">
          {下書きの断り}
        </p>
      )}

      {/* **競合のときだけ、2つの道を出す**（設計§8-3）。
          **「他所で変わっています」と出して終わりにしない**——選べないと、利用者は
          編集を手で写すしかなくなる。
          **競合以外では出さない。** 権限や許可の外で「上書きする」を出しても通らず、
          **押せて何も起きない**形になる */}
      {保存の断り?.競合 === true && (
        <p
          data-testid="file-conflict-choice"
          className="flex flex-wrap items-center gap-2 text-xs text-red-300"
        >
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="file-reload"
            disabled={保存中}
            onClick={() => {
              void 読み直す()
            }}
          >
            読み直す
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="file-overwrite"
            disabled={保存中}
            onClick={() => requestSave(true)}
          >
            自分の編集で上書きする
          </Button>
        </p>
      )}

      {/* **断られたのとは別の言い方にする**（設計§7-2）。直す場所が違う——
          あちらは上限や版、こちらはファイルそのもの */}
      {broken && (
        <p data-testid="file-broken" className="text-xs text-amber-300">
          画像として読めません（拡張子と中身が食い違っているようです）。
        </p>
      )}

      {/* **箱で描いているときは出さない。** 描いた形は全部届いているので、「途中まで」と
          言うと嘘になる（生テキストへ切り替えたときに出る）。**設定を待っている間も出さない**
          ——箱で描くかがまだ決まっていないので、窓で読むと言い切れない */}
      {content?.truncated === true && !箱で描いている && !天井を待つ && (
        <p data-testid="file-truncated" className="text-xs text-amber-300">
          このファイルは大きいので（{formatBytes(content.bytes)}）、生テキストで少しずつ読んでいます。整形と編集はできません。
        </p>
      )}

      {/* **なぜ整形されていないのかを言う**（`FORMAT_DEFAULT_LIMIT`）。
          黙って生テキストで出すと、整形が壊れたように見える。
          禁じてはいないので、押せば整形する——待つと決めるのは利用者 */}
      {markdown && mode === 'viewer' && content !== null && content.bytes > FORMAT_DEFAULT_LIMIT && !窓で読む && (
        <p data-testid="file-heavy" className="text-xs text-amber-300">
          大きいので整形に時間がかかります（{formatMegabytes(content.bytes)}）。「編集する」に
          切り替えると、整形せずに出します。
        </p>
      )}

      {loading && (
        <p className="text-muted-foreground text-xs">読み込み中…</p>
      )}

      {!loading && picture !== null && (
        <div data-testid="file-body" data-edge-fade-y="" className="file-scroll min-h-0 flex-1 overflow-auto [header+&]:-mt-2">
          {/*
            **既定は入れ物の幅まで縮める**（設計§8）。原寸で出すと横スクロールが二重に
            なる——ただし**倍率と原寸の切り替えでそこを越えられる**（`index.css` の
            `.file-image`）。はみ出した先へは、この箱をそのまま遡って行く。

            **大きさの直書き（`h-auto max-w-full`）は外した。** 要素へ直接効く
            ユーティリティに、器の側の変数は勝てない——**画像だけ拡大縮小が効かなかった
            のは、ここが器の道に繋がっていなかったからである**（利用者の指摘・2026-09-08）。
          */}
          <img
            data-testid="file-image"
            className="file-image"
            data-fit={原寸 ? 'natural' : 'contain'}
            /* **原寸が分かってから当てる**（`index.css`）。分かる前に当てると、
               小さい絵が一瞬だけ列幅いっぱいに広がってから縮む */
            data-measured={画像の幅 === null ? undefined : 'true'}
            style={
              画像の幅 === null
                ? undefined
                : ({ '--file-image-natural': `${画像の幅}px` } as CSSProperties)
            }
            src={picture.url}
            alt={relative}
            onLoad={(event) => {
              set画像の幅(event.currentTarget.naturalWidth)
              set画像の高さ(event.currentTarget.naturalHeight)
            }}
            onError={() => setBroken(true)}
          />
          {/* 画像には生テキストが無いので、代わりに素性を出す（設計§7-4）。
              **原寸への切り替えもここが持つ**——帯に押しボタンを増やさない（§48.2） */}
          <p
            data-testid="file-meta"
            className="file-meta text-muted-foreground mt-1 px-2 flex flex-wrap items-center gap-2 text-[11px]"
          >
            <span>
              {[
                picture.mediaType.replace(/^image\//, '').replace('svg+xml', 'svg').toUpperCase(),
                画像の幅 !== null && 画像の高さ !== null ? `${画像の幅} × ${画像の高さ} px` : null,
                formatBytes(picture.bytes),
              ].filter(Boolean).join(' ・ ')}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="file-image-fit"
              /*
                **原寸がまだ分からないうちは押せない。** 押せると
                `calc(100% * 倍率)` に落ちて**器の幅いっぱいまで引き伸ばされる**
                ——「原寸＝1:1」と言っているのに 1:1 でない絵が出る。
                読めなかった絵（`broken`）も、幅が永久に分からないのでここで止まる。
              */
              disabled={画像の幅 === null}
              /*
                **`aria-pressed` は付けない。** 字が状態で変わる（「原寸で見る」↔
                「収めて見る」）ので、**字は「これから起きること」を言っている**。
                そこへ押下状態を重ねると、読み上げでは**逆の意味**になる
                （原寸のときに「収めて見る、がオン」と読まれる）。
              */
              onClick={() => set原寸((now) => !now)}
            >
              {原寸 ? '収めて見る' : '原寸で見る'}
            </Button>
          </p>
        </div>
      )}

      {!loading && content !== null && 天井を待つ && (
        <p data-testid="file-settings-wait" className="text-muted-foreground text-xs">
          読み込み中…
        </p>
      )}

      {!loading && content !== null && !天井を待つ && (
        /* 遡る箱。**印を持っているのは、遡れることが実測でしか言えないため**——
           `file-markdown` と `file-raw` は中身の出し方を指しているので、どちらへ
           切り替えても同じこの箱を掴めるようにしておく（設計§6）。

           **`relative` は探す窓の基準**（`FileFind` を右上へ浮かせる）。位置は
           指定していないので、**見た目は `static` と1ピクセルも変わらない**。
           段を足さずに窓を出すために、ここが基準になっている必要がある */
        <div className="relative flex min-h-0 flex-1 flex-col [header+&]:-mt-2">
          {/*
            **探す窓は、遡る箱の「外側」へ置く。**

            `position: absolute` の子は、**スクロールする箱の中に置くと中身と一緒に
            流れる**——少し送っただけで窓が画面の外へ消える。基準は箱そのものではなく、
            **箱を包む流れない段**でなければならない。

            この段は `flex-1` を受け取って高さを解決するだけで、**見た目は1ピクセルも
            足していない**（§39.4 の言う「段」＝余白を持つ帯ではない）。
          */}
          {find && (探せる || 箱の中で探せる) && (
            <FileFind
              /* **整形と生テキストでは木の形が違う**ので、切り替えたら探し直す。
                 **窓で読む面は窓が入れ替わるたびに中身が変わる**ので、その回数も混ぜる */
              contentKey={`${path}:${mode}:${markdownRevision}:${窓で読む ? 窓の世代 : 0}`}
              合図={探す合図}
              bodyRef={bodyRef}
              本文={本文}
              searchRef={markdown && 書ける && mode === 'viewer' ? markdownSearchRef : undefined}
              searchApiRef={markdown && 書ける && mode === 'viewer' ? markdownSearchApiRef : undefined}
              /* **箱を見ているときは、中の係へ頼む**（親からは中に触れない） */
              {...(箱の中で探せる ? { frameRef } : {})}
              /* **エディタのときは、値の中を探して選択で示す**（設計§5-4）。
                 DOM を遡ると行番号と色の層に当たるので、そちらへは行かせない */
              {...(打つ層で探せる ? { editorRef, on打つ層の印: set打つ層の印 } : {})}
              onClose={() => {
                setFind(false)
                const current = 文書.current
                const generation = current?.generation
                requestAnimationFrame(() => {
                  if (文書.current !== current || current?.generation !== generation) return
                  if (markdown && mode === 'viewer') markdownEditorRef.current?.focus()
                  else editorRef.current?.focus()
                })
              }}
            />
          )}
          <div
            ref={bodyRef}
            data-testid="file-body"
            data-edge-fade-y=""
            /* **窓で読むときはブラウザの錨を切る**（`overflow-anchor: none`）。窓で読む面が
               残る窓を基準に自分で位置を保つので、Chromium の錨と二重に動かさない */
            className={`file-scroll min-h-0 flex-1 overflow-auto${窓で読む ? ' [overflow-anchor:none]' : ''}`}
          >
          {箱で描いている ? (
            /* **隔離した箱**（設計§6-1）。鍵は二重で、ここに書く `sandbox` 属性と、
               応答に付く CSP の `sandbox` 指令。後者は**URL を直接開かれたときにも
               効く**唯一の鍵になる。

               **`allow-scripts` を1段だけ許してある**（`ファイルの中身に掛けた隔離を、
               script の1段だけ解く` 設計§4）。理解ドキュメントの作法が文書内で完結する
               インライン script を許しているのに、こちらが黙って落としていたためである。

               **`allow-same-origin` は書かない。** 両方付くと箱がダッシュボードと同じ
               出自を名乗れて、script が自分で `sandbox` を外せる——鍵を渡したうえで
               「外してよい」と言うのと同じになる（設計§4-2）。**サーバの CSP と同じ1段
               でなければ効かない**ので、片方だけ直さないこと。

               `srcdoc` に手元の本文を渡さないのは、**そちらには CSP が付かない**
               ため（設計§14 の1）。

               **二度運んでいる**——上の `useEffect` が `readFile` で1回、この
               `iframe` が `?as=raw` でもう1回。これを「HTML と SVG はテキストの
               上限（256 KiB）の内側と決まっている」ことで許していたが、
               **その上限は 3 MiB へ上がった**（`表示できるテキストの上限を3MBへ上げる`）。
               桁が変わったので、許していた理由はもう効いていない。

               直すなら「先にテキストを取りに行かず、押されたときに初めて取る」だが、
               それは**断りの理由と生テキストの中身が1回で揃う**という上の作法を
               手放すことになる。**上限の話とは別の判断**なので、ここでは事実だけ
               残す。

               **一括で読む線（3 MB）を超えた HTML ／ SVG は、サーバが窓を繰り返し読んで
               流して返す**（`ファイル閲覧の上限を設定から変え、大きいものは流し読みする`）。
               上の `readFile` が運ぶのは先頭の窓だけで、箱へ運ぶ量はプレビューの天井まで */
            /* **箱ごと拡大縮小する**（`index.css` の `.file-frame`）。中へ触れないので、
               `iframe` そのものを `transform` で拡大し、寸法を逆数で伸ばして打ち消す。
               外側の `file-frame-box` は**はみ出しを隠すため**に要る */
            <div className="file-frame-box">
              <iframe
                ref={frameRef}
                onLoad={静止を知らせる}
                data-testid="file-frame"
                title={relative}
                sandbox="allow-scripts"
                /* **`as=preview`。** 中を探すための係が末尾に足された姿で返る
                   （「ブラウザで開く」の `as=raw` には1バイトも足さない） */
                src={previewUrl(host, path, content.stamp)}
                /*
                  **HTML の箱の地は塗らない**（`bg-white` を外した・2026-12-03）。箱の地は
                  スクロールバーの溝にも回り込むので、溝を透明にしていると**白い帯**が
                  右端に残る（実測）。白い地は文書側が持つ——プレビューへ差し込む係が、
                  html と body のどちらにも地が無いときだけ白くする（`server-core` の
                  `preview_scroll.js`）。

                  **SVG だけは箱に白を敷く。** SVG には `</svg>` の外へ要素を置けないので
                  同じ差し込みができず、地を決めていない SVG が暗い画面に沈む。
                  SVG は図が主で、長く送る文書ではないので、溝の白は受け入れる。
                */
                className={`file-frame border-0${kind === 'svg' ? ' bg-white' : ''}`}
              />
            </div>
          ) : 窓で読む ? (
            /* **大きいファイルは、窓で少しずつ読む面へ出す**（設計§10-3・`DESIGN.md` §48.23）。
               整形も編集もしない（全文が無い）。

               **`key` に印を混ぜる。** 読み直して中身が変わったら、窓の並びを一から作り直す
               ——古い窓と新しい窓を継ぐと、継ぎ目で別の版が混ざる */
            <FileWindowView
              key={`${path}:${content.stamp ?? ''}`}
              host={host}
              path={path}
              initial={content}
              windowBytes={上限.window_bytes}
              scrollRef={bodyRef}
              onGeneration={set窓の世代}
              limitHint={<FileLimitHint />}
            />
          ) : markdown && 書ける ? (
            <>
              {(mode === 'viewer' || blockOpened) && <div hidden={mode !== 'viewer'} data-testid="file-markdown" className="file-prose flex min-h-full flex-col">
                <Suspense fallback={<p role="status" className="text-xs text-muted-foreground">編集面を準備しています…</p>}>
                  <MarkdownBlockEditor
                    value={本文}
                    onChange={書きかけを打つ}
                    onSave={() => { void 保存する() }}
                    readOnly={!canWriteFile(content)}
                    active={mode === 'viewer'}
                    label={`${relative} をブロック編集`}
                    documentKey={JSON.stringify([account, host, path, 読込世代])}
                    handleRef={markdownEditorRef}
                    searchRef={markdownSearchRef}
                    searchApiRef={markdownSearchApiRef}
                    onDocumentChange={() => setMarkdownRevision((revision) => revision + 1)}
                    resolveImage={markdownImage}
                    onOpenLink={リンクを開く}
                    onSourceRequested={() => setMode('editor')}
                    onCompositionChange={(busy) => {
                      setMarkdownComposing(busy)
                      if (busy) return
                      const save = pendingMarkdownSave.current
                      if (save) {
                        pendingMarkdownSave.current = null
                        requestSave(save.overwrite)
                      }
                      if (pendingMarkdownMode.current) {
                        pendingMarkdownMode.current = false
                        toggleMode()
                      }
                    }}
                  />
                </Suspense>
              </div>}
              {(mode === 'editor' || sourceOpened) && <div hidden={mode !== 'editor'} className="h-full">
                <FileEditor
                  value={sourceDisplayValue.current}
                  readOnly={!canWriteFile(content)}
                  onChange={書きかけを打つ}
                  onSave={() => { void 保存する() }}
                  保存できる={保存できる}
                  path={path}
                  ラベル={`${relative} を編集`}
                  打つ層Ref={editorRef}
                />
              </div>}
            </>
          ) : markdown && mode === 'viewer' ? (
            <div
              data-testid="file-markdown"
              /* **大きさを直書きしない**（もとは `text-sm leading-relaxed`）。
                 要素へ直接効くユーティリティに、器の側の変数は勝てない——
                 直書きを外すところまでが1組である（`index.css` の `.prose-body` が
                 同じ理由で同じ形になっている） */
              className="prose-dashboard file-prose"
            >
              {/* 生の HTML は通さない。`rehype-raw` を入れていないことが、
                  そのまま「通さない」の実体になっている（設計§15）。

                  `skipHtml` は、その HTML を**字面としても出さない**（設計§27）。
                  外すと `<br/>` のような綴りが本文に混ざる——このリポジトリの
                  ドキュメントは段落の間隔に使っているので、節のたびに出る。
                  外して困らないのは、消えた中身を「生テキストで見る」で確かめられるため。

                  **改行の扱いだけは履歴と揃える**（`構造化ビューでメッセージの改行が
                  反映されない` 設計§5）。同じ配列を使うので、同じ字を貼れば同じ見え方に
                  なる。`skipHtml` は rehype が走った**あと**に効くので、`<br/>` は先に
                  `br` 要素へ変わって残り、残りの生 HTML はいままでどおり落ちる */}
              <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS} components={記事の部品} skipHtml>
                {content.text}
              </ReactMarkdown>
            </div>
          ) : !書ける ? (
            /* **読み取り専用の生テキスト**（設計§8）。**保存を許可した場所の外**なので、
               打てる姿で出さない——**打てるのに保存できないのは「押せて何も起きない」と
               同じ形**になる（`DESIGN.md` の原則）。

               **フェーズ3が `.file-zoom .file-raw` を消さずに残したのは、この用途のため。**
               新しく作らずに、そのまま戻している。 */
            <pre
              data-testid="file-raw"
              className="text-muted-foreground file-raw overflow-x-auto px-2 whitespace-pre-wrap"
            >
              {content.text}
            </pre>
          ) : (
            /* **エディタ**（設計§6）。この段は**素の `textarea`**で、色付けと行番号は
               次のフェーズで重ねる。**それでも「編集して保存できる」状態として単独で
               成立している。**

               **`file-raw` を流用していない。** 生テキストの表示とエディタは別物で、
               同じ印だと総当たり表が区別できない。

               **大きさは器から取る**（`index.css` の `.file-zoom .file-editor`）。
               直書きすると器の変数が勝てず、**この種類だけ拡大縮小が黙って効かなくなる**。
               次のフェーズで重ねる `<pre>` は、**ここと同じ変数を同じ経路で読む**こと
               ——片方だけ繋ぐと、ずれがカーソル位置に出る。

               **`wrap="off"`。** 折り返さずに横へ送る——**横スクロールを持つ層が
               ここへ移る**（もとは `<pre>` が持っていた）。 */
            <FileEditor
              value={本文}
              readOnly={!canWriteFile(content)}
              onChange={書きかけを打つ}
              onSave={() => {
                void 保存する()
              }}
              保存できる={保存できる}
              path={path}
              ラベル={`${relative} を編集`}
              打つ層Ref={editorRef}
              印={打つ層の印}
            />
            )}
          </div>
        </div>
      )}
    </section>
  )
}
