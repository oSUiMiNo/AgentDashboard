import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react'
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu'
import { OpenInButtons } from '@/components/OpenIn/OpenInButtons'
import {
  AboveRootCrumb,
  CopyFallback,
  CrumbCopyState,
  FolderRow,
  NameInput,
  PathMenu,
  type OpenInProp,
} from '@/components/FolderBrowser/parts'
import { useCopyAnswer } from '@/components/FolderBrowser/useCopyAnswer'
import { useFolderTree } from '@/components/FolderBrowser/useFolderTree'
import { moveInTree } from '@/lib/arrowFocus'
import { branchesSettled, listingOf, rowScrollFor, 送り直しを見張る間, type Branch } from '@/lib/folderTree'
import { dropListing } from '@/lib/folderListings'
import {
  childOf,
  createEntry,
  crumbsOf,
  deleteEntry,
  HostFsError,
  moveEntry,
  rawUrl,
  renameEntry,
  type DirEntry,
} from '@/lib/hostfs'
import { isOpenedIn } from '@/lib/openIn'
import { useKeptLayoutEffect } from '@/lib/pjtTabScope'

interface Props {
  host: string
  root: string
  loadExpanded: () => string[] | null
  onExpandedChange: (expanded: string[]) => void
  onPickFile?: (path: string) => void
  current?: string
  openIn?: OpenInProp
  /**
   * ファイル・フォルダの名前が変わった（設計§8-6）。**開いているタブのパスを
   * 付け替えるのは受け取った側の仕事**——ツリーはタブを知らない。
   */
  onRenamed?: (from: string, to: string) => void
  /**
   * フォルダかファイルを消した（追記 2026-12-01）。**開いているタブを閉じるのは
   * 受け取った側の仕事**——ツリーはタブを知らない（`onRenamed` と同じ分け方）。
   */
  onDeleted?: (path: string) => void
  /**
   * パンくずの左に「…」（PJT より上の段）を出すか。**サイドバーでは出さない**
   * （2026-12-06 の利用者の指定「ここ要らない。」）。プロジェクトを選ぶ画面は既定のまま。
   */
  aboveRoot?: boolean
  /**
   * **PJT の名前（画面の帯）を右クリックしたら、根のフォルダのメニューを出す**
   * ための目印（2026-12-06 の利用者の指定）。パンくずを消した代わりに、ここから
   * 同じメニュー（コピー・移動・改名・削除・上へ）へ行けるようにする。
   */
  menuAnchor?: RefObject<HTMLElement | null>
}

/* **パンくずと一覧の間は 4px**（利用者の指摘 2026-12-03「ここ余白広すぎ」）。
   8px あると、パンくずの行の高さ（開くボタンで 34px）と合わせて、
   一覧の1行ぶんの空きに見えていた */
const 器のクラス = 'flex h-full min-h-0 flex-col gap-1'

export function FolderTree(props: Props) {
  if (props.root === '') {
    return <div data-testid="folder-browser" data-mode="tree" data-path="" className={器のクラス} />
  }
  return <Tree {...props} />
}

function useSteadyOpenIn(openIn: OpenInProp | undefined): OpenInProp | undefined {
  const 使う = openIn?.view.same_machine === true ? openIn : undefined
  const 鍵 = 使う === undefined ? '' : JSON.stringify([使う.view, 使う.busy])
  const [控え, set控え] = useState({ 鍵, 口: 使う })
  if (控え.鍵 !== 鍵 || 控え.口?.open !== 使う?.open) {
    set控え({ 鍵, 口: 使う })
    return 使う
  }
  return 控え.口
}

function 行を引く(箱: HTMLElement, path: string): HTMLElement | undefined {
  return Array.from(箱.querySelectorAll<HTMLElement>('[data-testid="folder-entry"]')).find(
    (each) => each.dataset.path === path,
  )
}

function 送る(箱: HTMLElement, 行: HTMLElement): number {
  const 箱の矩形 = 箱.getBoundingClientRect()
  const 行の矩形 = 行.getBoundingClientRect()
  const いま = 箱.scrollTop
  const 次 = rowScrollFor(
    { 高さ: 箱.clientHeight, いまの位置: いま },
    { 上: 行の矩形.top - 箱の矩形.top + いま, 高さ: 行の矩形.height },
  )
  if (次 !== いま) {
    箱.scrollTop = 次
  }
  return 箱.scrollTop
}

const 利用者の手 = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const

function 送り直しを見張る(
  箱: HTMLElement,
  置いた: number,
  行を探す: () => HTMLElement | null | undefined,
): () => void {
  let 見張っている = true
  function 外す() {
    if (!見張っている) {
      return
    }
    見張っている = false
    clearTimeout(時計)
    見張り.disconnect()
    for (const 名 of 利用者の手) {
      箱.removeEventListener(名, 外す)
    }
    箱.removeEventListener('scroll', 動いた)
  }
  function 動いた() {
    if (Math.abs(箱.scrollTop - 置いた) > 1) {
      外す()
    }
  }
  function 大きさが変わった() {
    const 行 = 行を探す()
    if (行 === null) {
      外す()
      return
    }
    if (行 === undefined) {
      return
    }
    const 前 = 箱.scrollTop
    if (送る(箱, 行) !== 前) {
      外す()
    }
  }
  const 時計 = setTimeout(外す, 送り直しを見張る間)
  const 見張り = new ResizeObserver(大きさが変わった)
  for (const 名 of 利用者の手) {
    箱.addEventListener(名, 外す, { passive: true })
  }
  箱.addEventListener('scroll', 動いた, { passive: true })
  見張り.observe(箱)
  return 外す
}

const 送る前の手 = [...利用者の手, 'click'] as const

function 触るまで待つ(箱: HTMLElement, 触った: () => void): () => void {
  const 初め = 箱.scrollTop
  let 待っている = true
  function 外す() {
    if (!待っている) {
      return
    }
    待っている = false
    for (const 名 of 送る前の手) {
      箱.removeEventListener(名, 手)
    }
    箱.removeEventListener('scroll', 動いた)
  }
  function 手() {
    外す()
    触った()
  }
  function 動いた() {
    if (Math.abs(箱.scrollTop - 初め) > 1) {
      手()
    }
  }
  for (const 名 of 送る前の手) {
    箱.addEventListener(名, 手, { passive: true })
  }
  箱.addEventListener('scroll', 動いた, { passive: true })
  return 外す
}

function useRevealCurrent(
  器: RefObject<HTMLUListElement | null>,
  current: string | undefined,
  出揃ったか: () => boolean,
) {
  const 送った = useRef(false)
  const 取り付けた時のファイル = useRef(current)
  const 今のファイル = useRef(current)
  const 待ちを外す = useRef<(() => void) | null>(null)
  const 見張りを外す = useRef<(() => void) | null>(null)

  useLayoutEffect(() => {
    今のファイル.current = current
    const 箱 = 器.current
    if (送った.current || 箱 === null) {
      return
    }
    const 待ちを終える = () => {
      送った.current = true
      待ちを外す.current?.()
      待ちを外す.current = null
    }
    if (current === undefined || current !== 取り付けた時のファイル.current) {
      待ちを終える()
      return
    }
    待ちを外す.current ??= 触るまで待つ(箱, 待ちを終える)
    if (!出揃ったか()) {
      return
    }
    const 行 = 行を引く(箱, current)
    if (行 === undefined) {
      return
    }
    待ちを終える()
    const 置いた = 送る(箱, 行)
    見張りを外す.current = 送り直しを見張る(箱, 置いた, () =>
      今のファイル.current === current ? 行を引く(箱, current) : null,
    )
  })

  useKeptLayoutEffect(
    () => () => {
      待ちを外す.current?.()
      待ちを外す.current = null
      見張りを外す.current?.()
      見張りを外す.current = null
      送った.current = false
    },
    [],
  )
}

interface TreeRowProps {
  entry: DirEntry
  full: string
  depth: number
  開いている: boolean
  current: boolean
  copyState: 'idle' | 'done' | 'failed'
  host: string
  root: string
  開いている印: boolean
  onToggle: (path: string) => void
  onPickFile: ((path: string) => void) | undefined
  onCopy: (at: string, value: string) => void
  /** ドラッグで運んでいるものが、いまこの行のフォルダの上にあるか */
  dropTarget: boolean
}

const TreeRow = memo(function TreeRow({
  entry,
  full,
  depth,
  開いている,
  current,
  copyState,
  host,
  root,
  開いている印,
  onToggle,
  onPickFile,
  onCopy,
  dropTarget,
}: TreeRowProps) {
  const フォルダ = entry.kind === 'dir'
  return (
    <FolderRow
      as="div"
      density="tree"
      depth={depth}
      twistie={フォルダ ? (開いている ? 'expanded' : 'collapsed') : 'none'}
      expanded={フォルダ ? 開いている : undefined}
      entry={entry}
      full={full}
      host={host}
      root={root}
      onOpen={() => onToggle(full)}
      current={current}
      onPickFile={onPickFile === undefined ? undefined : () => onPickFile(full)}
      copyState={copyState}
      onCopy={(value) => onCopy(full, value)}
      opened={開いている印}
      menu="outside"
      dropTarget={dropTarget}
    />
  )
})

interface 相手 {
  path: string
  name: string
  kind: DirEntry['kind']
  場所: '行' | 'パンくず'
  /** この行の中に作れる・名前を変えられるか。**行の DOM の `data-writable` から引く** */
  writable: boolean
  /** 行の階層（入力行の字下げに使う） */
  深さ: number
  /** 行が入っている一覧のパス（改名後の引き直し先） */
  親?: string
}

function 相手を引く(target: EventTarget | null, ルート: 相手): 相手 {
  const 要素 = target instanceof Element ? target : null
  const 行 = 要素?.closest<HTMLElement>('[data-row-path]') ?? null
  const 印 = 行?.querySelector<HTMLElement>('[data-testid="folder-entry"]') ?? null
  const path = 行?.dataset.rowPath
  const name = 印?.dataset.name
  const kind = 印?.dataset.kind
  if (path === undefined || name === undefined || (kind !== 'dir' && kind !== 'file' && kind !== 'symlink')) {
    const 器 = 要素?.closest<HTMLElement>('[data-testid="folder-browser"]') ?? null
    /** フォルダの行から、そのフォルダの相手を作る（見出しの名前・書けるか・階層は行の DOM から引く） */
    const フォルダの相手 = (パス: string): 相手 | undefined => {
      const 行 = 器?.querySelector<HTMLElement>(`[data-row-path="${CSS.escape(パス)}"]`) ?? null
      const 印 = 行?.querySelector<HTMLElement>('[data-testid="folder-entry"]')
      const 名 = 印?.dataset.name
      if (行 === null || 名 === undefined) {
        return undefined
      }
      return {
        path: パス,
        name: 名,
        kind: 'dir',
        // **改名は出さない**（余白からフォルダの改名まで出すと、何を触っているか分からない）
        場所: 'パンくず',
        writable: 行.dataset.writable === 'true',
        深さ: Number(行.dataset.depth ?? 0),
        親: 行.closest<HTMLElement>('ul[data-path]')?.dataset.path,
      }
    }
    /*
      **まず、押した場所がどの一覧の中かをみる。** 空のフォルダの「空のフォルダ」の
      行は行ではないので、その並びの中の余白を押したときは、その一覧のフォルダが
      相手になる。最後の行から辿る形だけだと、一覧の末尾が別の枝（根の直下の
      ファイルなど）になっているときに根へ落ちる（利用者の指摘 2026-12-02）。
    */
    const 押した先の一覧 = 要素?.closest<HTMLElement>('ul[data-path]')?.dataset.path
    if (押した先の一覧 !== undefined && 押した先の一覧 !== ルート.path) {
      const 相手 = フォルダの相手(押した先の一覧)
      if (相手 !== undefined) {
        return 相手
      }
    }
    /*
      **それ以外の余白は「見えている最後の行」から決める。** 常に根にすると、
      展開したフォルダの子の下の余白から作ったときに、そのフォルダの外（PJT 直下）
      へ作られてしまう（利用者の指摘 2026-12-01）。折りたたまれた枝の行は DOM に
      無いので、文書順の最後の行が「見えている最後の行」になる。

      **最後の行が開いているフォルダなら、そのフォルダ自身。** 空のフォルダを
      開いているときは、その下の大きな余白を押しても行はそのフォルダ1つなので、
      親（根）へ落とすと「空のフォルダの下から作ると PJT 直下にできる」に戻る
      （利用者の指摘 2026-12-02・レビュー）。
    */
    const 行ら = 器?.querySelectorAll<HTMLElement>('[data-row-path]')
    const 末 = 行ら !== undefined && 行ら.length > 0 ? 行ら[行ら.length - 1] : null
    const 末の印 = 末?.querySelector<HTMLElement>('[data-testid="folder-entry"]') ?? null
    const 末が開いたフォルダ =
      末 !== null &&
      末の印?.dataset.kind === 'dir' &&
      末の印.getAttribute('aria-expanded') === 'true'
    const 相手パス = 末が開いたフォルダ
      ? (末?.dataset.rowPath ?? undefined)
      : 末?.closest<HTMLElement>('ul[data-path]')?.dataset.path
    if (相手パス !== undefined && 相手パス !== ルート.path) {
      const 相手 = フォルダの相手(相手パス)
      if (相手 !== undefined) {
        return 相手
      }
    }
    return ルート
  }
  return {
    path,
    name,
    kind,
    場所: '行',
    writable: 行?.dataset.writable === 'true',
    深さ: Number(行?.dataset.depth ?? 0),
    親: 行?.closest<HTMLElement>('ul[data-path]')?.dataset.path,
  }
}

/** `子` が `親` 自身か、その配下か */
function 配下か(親: string, 子: string): boolean {
  return 子 === 親 || 子.startsWith(親.endsWith('/') ? 親 : `${親}/`)
}

/**
 * その場所へ移せるか
 * （`フォルダやファイルをドラッグで移動できるようにする` 設計§4）。
 *
 * **自分自身・自分の子孫・同じ親は行き先にならない。** 同じ親への移動は
 * 何も起きないので、**運んだのに何も起きない**より、最初から受け付けない。
 */
function 移せる先か(元: { path: string; kind: 'dir' | 'file'; 親: string }, 先: string): boolean {
  if (先 === 元.path || 先 === 元.親) {
    return false
  }
  if (元.kind === 'dir' && 配下か(元.path, 先)) {
    return false
  }
  return true
}

function TreeMenu({
  host,
  root,
  根の名,
  根の書けるか,
  onPickFile,
  openIn,
  copy,
  onCreate,
  onRename,
  onMove,
  onDelete,
  children,
}: {
  host: string
  root: string
  根の名: string
  /** 根の一覧が「書ける」と言っているか（パンくずの根のメニュー用） */
  根の書けるか: boolean
  onPickFile: ((path: string) => void) | undefined
  openIn: OpenInProp | undefined
  copy: (at: string, value: string, 場所?: '行' | 'パンくず') => void
  onCreate: (相手: 相手, kind: 'dir' | 'file') => void
  onRename: (相手: 相手) => void
  onMove: (相手: 相手) => void
  onDelete: (相手: 相手) => void
  children: ReactElement
}) {
  const ルート = useMemo<相手>(
    () => ({
      path: root,
      name: 根の名,
      kind: 'dir',
      場所: 'パンくず',
      writable: 根の書けるか,
      深さ: 0,
    }),
    [root, 根の名, 根の書けるか],
  )
  const [開いている, set開いている] = useState(false)
  const [今の相手, set今の相手] = useState<相手>(ルート)
  const 候補 = useRef<相手>(ルート)
  /**
   * メニューの項目から**入力欄を開く操作**を選んだか。
   * 閉じたときにフォーカスをトリガーへ戻すと、出した入力欄が blur で消える
   */
  const 入力を開く = useRef(false)
  // **根が変わったら、次に開くときの既定も作り直す。** 相手を握ったままだと、
  // 別の PJT へ移った直後に前の根のパスで作れてしまう
  if (候補.current.場所 === 'パンくず' && 候補.current.path !== root) {
    候補.current = ルート
  }
  return (
    <ContextMenu
      open={開いている}
      onOpenChange={(next) => {
        if (next) {
          set今の相手(候補.current)
        }
        set開いている(next)
      }}
    >
      <ContextMenuTrigger
        asChild
        onPointerDown={(event) => {
          候補.current = 相手を引く(event.target, ルート)
        }}
        onContextMenu={(event) => {
          候補.current = 相手を引く(event.target, ルート)
          set今の相手(候補.current)
        }}
      >
        {children}
      </ContextMenuTrigger>
      <PathMenu
        name={今の相手.name}
        path={今の相手.path}
        kind={今の相手.kind}
        tabUrl={今の相手.kind === 'file' && onPickFile !== undefined ? rawUrl(host, 今の相手.path) : undefined}
        openIn={openIn}
        /*
          **余白からは、PJT 名の段の下に答えを出す**（設計§51.4）。相手が根より
          下のフォルダでも、パンくずにはその段が無いので、根の段へ寄せる
        */
        onCopy={(value) =>
          copy(今の相手.場所 === 'パンくず' ? root : 今の相手.path, value, 今の相手.場所)
        }
        writable={今の相手.writable}
        /* **根（パンくず）の名前は変えない。** 改名できるのは根より下の行だけ（設計§8-5） */
        onCreate={
          今の相手.kind === 'dir'
            ? (kind) => {
                入力を開く.current = true
                onCreate(今の相手, kind)
              }
            : undefined
        }
        onRename={
          今の相手.場所 === '行'
            ? () => {
                入力を開く.current = true
                onRename(今の相手)
              }
            : undefined
        }
        onMove={
          今の相手.場所 === '行' &&
          (今の相手.kind === 'dir' || 今の相手.kind === 'file')
            ? () => onMove(今の相手)
            : undefined
        }
        onDelete={
          今の相手.場所 === '行' && (今の相手.kind === 'dir' || 今の相手.kind === 'file')
            ? () => onDelete(今の相手)
            : undefined
        }
        onCloseAutoFocus={(event) => {
          if (入力を開く.current) {
            入力を開く.current = false
            event.preventDefault()
          }
        }}
      />
    </ContextMenu>
  )
}

/**
 * 作る・名前を変えるの入力欄の状態（設計§8-5）。**1つだけ持つ**——2行を同時に
 * 編集させる意味が無く、断り文をどの行へ出すかも1つに定まる。
 */
type 編集 =
  | { 親: string; kind: 'dir' | 'file'; 深さ: number; busy?: boolean; 断り?: string }
  | {
      名前変更: { path: string; 親: string; 元の名前: string; 深さ: number; kind: 'dir' | 'file' }
      busy?: boolean
      断り?: string
    }

function Tree({
  host,
  root,
  loadExpanded,
  onExpandedChange,
  onPickFile,
  current,
  openIn,
  onRenamed,
  onDeleted,
  aboveRoot = true,
  menuAnchor,
}: Props) {
  const { expanded, branches, toggle, refresh, forgetUnder } = useFolderTree({ host, root, loadExpanded, onExpandedChange })
  const 展開 = useMemo(() => new Set(expanded), [expanded])
  const { copied, copy, dismiss } = useCopyAnswer()
  const 開く口 = useSteadyOpenIn(openIn)
  const 段 = crumbsOf(root)
  const 根 = 段.at(-1) ?? { label: root, path: root }
  const 外側 = aboveRoot && 段.length >= 2 ? 段[段.length - 2] : undefined
  const 器 = useRef<HTMLUListElement>(null)
  const 根の的 = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const 外 = menuAnchor?.current
    if (!外) {
      return
    }
    const 押した = (event: MouseEvent) => {
      const 的 = 根の的.current
      if (!的) {
        return
      }
      event.preventDefault()
      的.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: event.clientX,
          clientY: event.clientY,
        }),
      )
    }
    外.addEventListener('contextmenu', 押した)
    return () => 外.removeEventListener('contextmenu', 押した)
  }, [menuAnchor])
  useRevealCurrent(器, current, () => branchesSettled(root, expanded, branches))
  const [編集, set編集] = useState<編集 | null>(null)
  // 根のメニューから作成を選んだときも、フォーカスを戻さない（行のメニューと同じ理由）
  const 根で作成 = useRef(false)

  /**
   * 断り文。**`HostFsError` はサーバの文をそのまま出す**（設計§5-4。画面で言い換えると、
   * 直せる理由〈名前の規則・根の外・既にある〉が消える）。
   */
  const 断りの文 = (err: unknown, 既定: string) =>
    err instanceof HostFsError ? err.message : 既定

  /**
   * 入力欄は**次のフレームで出す**。
   *
   * メニューを閉じる処理は、押された項目（フォーカスを持っている要素）を取り除き、
   * フォーカスをトリガーへ戻そうとする。**先に入力欄を出すと、その処理にフォーカスを
   * 奪われて blur し、「外れたら取り消す」で自分から消える**（実際に踏んだ）。
   * 1フレーム待てば、フォーカスが落ち着いてから `autoFocus` が通る。
   */
  const 入力を開く = (次: 編集) => {
    requestAnimationFrame(() => set編集(次))
  }

  /** 押したフォルダの子の先頭に入力行を出す。折りたたんでいれば、まず開く */
  const 作成を始める = (相手: 相手, kind: 'dir' | 'file') => {
    if (相手.場所 === '行' && !展開.has(相手.path)) {
      toggle(相手.path)
    }
    // 余白から作るときも、相手が根より下なら、その1段下の字下げで出す
    const 深さ = 相手.場所 === '行' || 相手.path !== root ? 相手.深さ + 1 : 0
    入力を開く({ 親: 相手.path, kind, 深さ })
  }

  const 改名を始める = (相手: 相手) => {
    if (相手.場所 !== '行' || (相手.kind !== 'dir' && 相手.kind !== 'file')) {
      return
    }
    入力を開く({
      名前変更: {
        path: 相手.path,
        親: 相手.親 ?? root,
        元の名前: 相手.name,
        深さ: 相手.深さ,
        kind: 相手.kind,
      },
    })
  }

  const [削除の断り, set削除の断り] = useState<string | null>(null)

  /** 消す（追記 2026-12-01）。**親を引き直し、開いているタブは受け取った側に閉じさせる** */
  const 削除する = async (相手: 相手) => {
    if (相手.場所 !== '行' || (相手.kind !== 'dir' && 相手.kind !== 'file')) {
      return
    }
    set削除の断り(null)
    try {
      await deleteEntry(host, 相手.path)
      const 親 = 相手.親 ?? root
      void refresh(親)
      dropListing(host, 相手.path)
      if (相手.kind === 'dir') {
        forgetUnder(相手.path)
      }
      onDeleted?.(相手.path)
    } catch (err) {
      set削除の断り(断りの文(err, '消せませんでした'))
    }
  }

  /**
   * ドラッグで運んでいるもの（`フォルダやファイルをドラッグで移動できるようにする`
   * 設計§4）。
   *
   * **ref に持つ。** `dragstart` で立て、`dragover` で読む——state だと、立てた直後の
   * 1回目の `dragover` が古い値を見ることがある。画面の印（`運んでいる`）だけ state。
   */
  const 運び中 = useRef<{ path: string; name: string; kind: 'dir' | 'file'; 親: string } | null>(null)
  const [落とし先, set落とし先] = useState<string | null>(null)
  const [移動の断り, set移動の断り] = useState<string | null>(null)
  /**
   * メニューの「移動」から選んだ相手。**指で触る画面にはドラッグが無い**ので、
   * 押して移す道をこちらに用意する。次に押したフォルダへ移る（Esc でやめる）。
   */
  const [移動の相手, set移動の相手] = useState<相手 | null>(null)

  /** 閉じているフォルダの上にしばらく乗せたら開く時計（エクスプローラと同じ作法） */
  const 開く時計 = useRef<{ path: string; id: ReturnType<typeof setTimeout> } | null>(null)
  const 開く時計を止める = useCallback(() => {
    if (開く時計.current !== null) {
      clearTimeout(開く時計.current.id)
      開く時計.current = null
    }
  }, [])

  useEffect(() => () => 開く時計を止める(), [開く時計を止める])

  useEffect(() => {
    if (移動の相手 === null) {
      return
    }
    const 取り消す = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        set移動の相手(null)
      }
    }
    window.addEventListener('keydown', 取り消す)
    return () => window.removeEventListener('keydown', 取り消す)
  }, [移動の相手])

  /** 移したあと、古いパスに残った枝・控え・展開の記録を片付ける */
  const 移した跡を片付ける = useCallback(
    (元: string, 先: string, kind: 'dir' | 'file') => {
      dropListing(host, 元)
      dropListing(host, 先)
      if (kind === 'dir') {
        forgetUnder(元)
      }
    },
    [host, forgetUnder],
  )

  const 移す = useCallback(
    async (
      元: { path: string; name: string; kind: 'dir' | 'file'; 親: string },
      先: string,
    ) => {
      if (!移せる先か(元, 先)) {
        return
      }
      set移動の断り(null)
      set移動の相手(null)
      try {
        const 後 = await moveEntry(host, 元.path, 先)
        移した跡を片付ける(元.path, 先, 元.kind)
        await refresh(元.親)
        if (先 !== 元.親) {
          await refresh(先)
        }
        // **開いているタブのパスを付け替えるのは受け取った側の仕事**（改名と同じ）
        onRenamed?.(元.path, 後.path)
      } catch (err) {
        set移動の断り(err instanceof HostFsError ? err.message : '移せませんでした')
      }
    },
    [host, refresh, 移した跡を片付ける, onRenamed],
  )

  /** 行を押したとき。**移動先を選んでいる間だけ、フォルダを移す先として受け取る** */
  const 行を押した = useCallback(
    (path: string) => {
      const 元 = 移動の相手
      if (元 === null) {
        toggle(path)
        return
      }
      if (元.kind !== 'dir' && 元.kind !== 'file') {
        return
      }
      void 移す({ path: 元.path, name: 元.name, kind: 元.kind, 親: 元.親 ?? root }, path)
    },
    [移動の相手, root, toggle, 移す],
  )

  /** 運んでいるものを片付ける（落とした・取り消された・終わった） */
  const 運びを片付ける = useCallback(() => {
    運び中.current = null
    set落とし先(null)
    開く時計を止める()
  }, [開く時計を止める])

  const 運び始める = (
    entry: DirEntry,
    full: string,
    親: string,
    event: DragEvent<HTMLElement>,
  ) => {
    /*
      **入れ子の行へ伝えない。** ファイルの行はフォルダの行の中にあるので、
      そのまま bubbling させると**外側のフォルダの `dragstart` が運ぶものを上書きする**
      ——運んだのはファイルなのに、フォルダを運んだことになる（実測で踏んだ）
    */
    event.stopPropagation()
    if (移動の相手 !== null || entry.kind === 'symlink' || entry.writable !== true) {
      event.preventDefault()
      return
    }
    運び中.current = { path: full, name: entry.name, kind: entry.kind, 親 }
    set移動の断り(null)
    event.dataTransfer.effectAllowed = 'move'
    // **文字も入れておく。** 同じアプリの外へ落としたときに何も起きないより、
    // パスが写るほうが困らない
    event.dataTransfer.setData('text/plain', full)
  }

  /** フォルダの上に乗った。**書ける先だけを受け付け、閉じていればしばらくして開く** */
  const 上に乗った = (先: string, 書ける先: boolean, event: DragEvent<HTMLElement>) => {
    const 元 = 運び中.current
    if (元 === null) {
      return
    }
    /*
      **受け付けない場所でも、外の一覧へは渡さない。** 渡すと、運んでいるフォルダの
      中の余白に乗せただけで、外側の一覧（根など）が「ここへ落とせます」と名乗り、
      **落とすつもりのない所へ動く**（入れ子の `ul` を全部たどると起きる）
    */
    event.stopPropagation()
    if (!書ける先 || !移せる先か(元, 先)) {
      if (落とし先 !== null) {
        set落とし先(null)
      }
      開く時計を止める()
      return
    }
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    if (落とし先 !== 先) {
      set落とし先(先)
    }
    if (!展開.has(先)) {
      if (開く時計.current?.path !== 先) {
        開く時計を止める()
        開く時計.current = {
          path: 先,
          id: setTimeout(() => {
            開く時計.current = null
            toggle(先)
          }, 700),
        }
      }
    } else {
      開く時計を止める()
    }
  }

  const 落とした = (先: string, 書ける先: boolean, event: DragEvent<HTMLElement>) => {
    const 元 = 運び中.current
    if (元 === null) {
      return
    }
    event.preventDefault()
    // **受け付けない場所でも外へ渡さない**（`上に乗った` と同じ理由）
    event.stopPropagation()
    運びを片付ける()
    if (!書ける先 || !移せる先か(元, 先)) {
      return
    }
    void 移す(元, 先)
  }

  const 作成を確定する = async (名前: string) => {
    if (編集 === null || !('親' in 編集)) {
      return
    }
    const 今 = 編集
    set編集({ ...今, busy: true, 断り: undefined })
    try {
      await createEntry(host, 今.親, 名前, 今.kind)
      /*
        **控えを先に捨ててから引き直す。** 逆にすると、引き直しが書いた新しい控えを
        捨てることになり、次に開き直したとき古い一覧が出る
      */
      dropListing(host, 今.親)
      await refresh(今.親)
      set編集(null)
    } catch (err) {
      set編集({ ...今, busy: false, 断り: 断りの文(err, '作成できませんでした') })
    }
  }

  const 改名を確定する = async (名前: string) => {
    if (編集 === null || !('名前変更' in 編集)) {
      return
    }
    const 今 = 編集
    set編集({ ...今, busy: true, 断り: undefined })
    try {
      const 後 = await renameEntry(host, 今.名前変更.path, 名前)
      if (今.名前変更.kind === 'dir') {
        // **古い名前の枝・控え・展開の記録をまとめて捨てる**（設計§8-3）
        forgetUnder(今.名前変更.path)
      } else {
        dropListing(host, 今.名前変更.親)
      }
      await refresh(今.名前変更.親)
      onRenamed?.(今.名前変更.path, 後.path)
      set編集(null)
    } catch (err) {
      set編集({ ...今, busy: false, 断り: 断りの文(err, '名前を変えられませんでした') })
    }
  }

  const 札 = (at: string) => (
    <CrumbCopyState show={copied?.場所 === 'パンくず' && copied.path === at && copied.state === 'done'} />
  )

  const 知らせ = (path: string, depth: number, 枝: Branch | undefined): ReactNode => {
    const 字下げ = { paddingLeft: `${depth * 12 + 8}px` }
    const 一覧 = listingOf(枝)
    if (枝?.state === 'failed') {
      return (
        <li data-testid="folder-error" data-path={path} className="py-1.5 pr-2 text-xs text-red-400" style={字下げ}>
          {枝.reason}
        </li>
      )
    }
    if (一覧 === null) {
      return (
        <li
          data-testid="folder-branch-loading"
          data-path={path}
          className="text-muted-foreground py-1.5 pr-2 text-xs"
          style={字下げ}
        >
          読み込み中…
        </li>
      )
    }
    if (一覧.entries.length === 0) {
      return (
        <li
          data-testid="folder-branch-empty"
          data-path={path}
          className="text-muted-foreground py-1.5 pr-2 text-xs"
          style={字下げ}
        >
          {path === root ? 'このフォルダは空です' : '空のフォルダ'}
        </li>
      )
    }
    if (一覧.truncated) {
      return (
        <li data-testid="folder-truncated" data-path={path} className="py-1.5 pr-2 text-xs text-amber-300" style={字下げ}>
          多すぎるので途中までしか出していません
        </li>
      )
    }
    return null
  }

  const 中身 = (path: string, depth: number): ReactNode => {
    const 枝 = branches.get(path)
    const 一覧 = listingOf(枝)
    const 作成中 = 編集 !== null && '親' in 編集 && 編集.親 === path ? 編集 : null
    return (
      <>
        {知らせ(path, depth, 枝)}
        {/*
          **作った後の入力行は子の先頭。** 一覧の先頭に置くことで、確定した名前が
          すぐ下に現れる（並びの規則を仮に決めない）
        */}
        {作成中 !== null && (
          <li data-testid="folder-create-row">
            <NameInput
              initial=""
              depth={depth}
              busy={作成中.busy}
              error={作成中.断り}
              onCommit={(名前) => void 作成を確定する(名前)}
              onCancel={() => set編集(null)}
            />
          </li>
        )}
        {一覧?.entries.map((entry) => {
          const full = childOf(path, entry.name)
          const 開いている = entry.kind === 'dir' && 展開.has(full)
          const 改名中 =
            編集 !== null && '名前変更' in 編集 && 編集.名前変更.path === full ? 編集 : null
          const 運べる = entry.kind !== 'symlink' && entry.writable === true
          return (
            <li
              key={entry.name}
              // **運ぶのは、名前を変えられる行だけ**（根の外・古い PC は運べない）
              draggable={運べる}
              onDragStart={(event) => 運び始める(entry, full, path, event)}
              onDragEnd={運びを片付ける}
              onDragOver={
                entry.kind === 'dir'
                  ? (event) => 上に乗った(full, entry.writable === true, event)
                  : undefined
              }
              onDrop={
                entry.kind === 'dir'
                  ? (event) => 落とした(full, entry.writable === true, event)
                  : undefined
              }
            >
              {改名中 !== null ? (
                /*
                  **行そのものを入力に差し替える。** 名前行だけを入力にすると、入力が
                  行の押しボタン（フォルダ）やリンク（ファイル）の**中に入れ子**になり、
                  押す・辿るの意味とキー操作が食い違う（入れ子の操作要素は HTML としても
                  成立しない）
                */
                <NameInput
                  initial={改名中.名前変更.元の名前}
                  depth={depth}
                  busy={改名中.busy}
                  error={改名中.断り}
                  onCommit={(名前) => void 改名を確定する(名前)}
                  onCancel={() => set編集(null)}
                />
              ) : (
                <TreeRow
                  entry={entry}
                  full={full}
                  depth={depth}
                  開いている={開いている}
                  current={current === full}
                  copyState={copied?.場所 === '行' && copied.path === full ? copied.state : 'idle'}
                  host={host}
                  root={root}
                  開いている印={開く口 !== undefined && isOpenedIn(開く口.view, full)}
                  onToggle={行を押した}
                  // **移動先を選んでいる間、ファイルの行は押せなくする。** 押すと
                  // ビューアが開き、移動の知らせだけが残る（指の狙いが外れたとき）
                  onPickFile={移動の相手 === null ? onPickFile : undefined}
                  onCopy={copy}
                  dropTarget={entry.kind === 'dir' && 落とし先 === full}
                />
              )}
              {開いている && (
                <ul
                  data-testid="folder-children"
                  data-path={full}
                  className="folder-tree-branch"
                  style={{ '--folder-tree-guide': `${depth * 12 + 16}px` } as CSSProperties}
                >
                  {中身(full, depth + 1)}
                </ul>
              )}
            </li>
          )
        })}
      </>
    )
  }

  const パンくず = (
    <nav
      data-testid="folder-crumbs"
      aria-label="PJT のフォルダ"
      className={`${aboveRoot ? '' : 'hidden '}flex flex-wrap items-center gap-x-1 gap-y-0.5 text-xs${開く口 === undefined ? '' : ' min-w-0 flex-1'}`}
    >
      {外側 !== undefined && (
        <AboveRootCrumb
          crumb={外側}
          openIn={開く口}
          onCopy={(value) => copy(外側.path, value, 'パンくず')}
          answer={札(外側.path)}
        />
      )}
      <span className="relative flex items-center gap-1">
        {外側 !== undefined && <span className="text-muted-foreground">/</span>}
        <ContextMenu>
          <ContextMenuTrigger asChild>
            {/*
              **自分の右クリックは、外側のツリーのメニューへ渡さない。** 器ぜんぶを
              的の側にしたので、止めないと2つのメニューが同時に開く
            */}
            <span
              ref={根の的}
              data-testid="folder-crumb"
              data-tip={root}
              data-drop-target={落とし先 === root ? 'true' : undefined}
              className="rounded px-1 py-0.5"
              // **押し下げも外へ渡さない。** 指の長押しは `pointerdown` から数えるので、
              // contextmenu だけ止めても**外側のツリーのメニューが同時に開く**
              onPointerDown={(event) => event.stopPropagation()}
              onContextMenu={(event) => event.stopPropagation()}
              // **根の段も落とし先にする。** 一覧の外の余白の代わりに、ここへ落としても
              // PJT の直下へ移せる（狭い画面で余白が少ないときの道）
              onDragOver={(event) => 上に乗った(root, 根の書けるか, event)}
              onDrop={(event) => 落とした(root, 根の書けるか, event)}
              onClick={() => {
                // **移動先を選んでいる間だけ**、押したら根へ移す（ふだんは何もしない）
                const 元 = 移動の相手
                if (元 === null || (元.kind !== 'dir' && 元.kind !== 'file')) {
                  return
                }
                void 移す({ path: 元.path, name: 元.name, kind: 元.kind, 親: 元.親 ?? root }, root)
              }}
            >
              {根.label}
            </span>
          </ContextMenuTrigger>
          <PathMenu
            name={根.label}
            path={root}
            kind="dir"
            openIn={開く口}
            onCopy={(value) => copy(root, value, 'パンくず')}
            /*
              **根でも作れる。** 空のフォルダの直下に作る導線は、行が1つも無いので
              パンくずの根のメニューにしか無い。**名前の変更は出さない**——根は
              その枠の起点で、改名の対象ではない（設計§8-5）
            */
            writable={listingOf(branches.get(root))?.writable === true}
            onCreate={(kind) => {
              根で作成.current = true
              作成を始める(
                {
                  path: root,
                  name: 根.label,
                  kind: 'dir',
                  場所: 'パンくず',
                  writable: true,
                  深さ: 0,
                },
                kind,
              )
            }}
            onCloseAutoFocus={(event) => {
              if (根で作成.current) {
                根で作成.current = false
                event.preventDefault()
              }
            }}
          />
        </ContextMenu>
        {/* **パンくずを出さない画面では、答えは行の側に出す**（二重に出さない） */}
        {aboveRoot && 札(root)}
      </span>
    </nav>
  )

  const 根の書けるか = listingOf(branches.get(root))?.writable === true

  return (
    /*
      **右クリックの的は、ツリーの器ぜんぶ。** 一覧（`ul`）だけを的にすると、
      パンくずとの間の余白や、一覧の外側の余白でブラウザの素のメニューが出る
      （利用者の指摘 2026-12-03）。行・空白を問わず、押した所から相手を引き直す。
      パンくずの各段は、それぞれ自前のメニューが `contextmenu` を止める
    */
    <TreeMenu
      host={host}
      root={root}
      根の名={根.label}
      根の書けるか={根の書けるか}
      onPickFile={onPickFile}
      openIn={開く口}
      copy={copy}
      onCreate={作成を始める}
      onRename={改名を始める}
      onMove={(相手) => {
        set移動の断り(null)
        set移動の相手(相手)
      }}
      onDelete={(相手) => void 削除する(相手)}
    >
      <div
        data-testid="folder-browser"
        data-mode="tree"
        data-path={root}
        className={器のクラス}
        // **ツリーの外へ出たら、開く時計を止める。** 止めないと、フォルダに乗せてから
        // 余白へ移っただけで勝手に開き、行がずれて別の所へ落ちる
        onDragLeave={(event) => {
          const 次 = event.relatedTarget
          if (次 instanceof Node && event.currentTarget.contains(次)) {
            return
          }
          開く時計を止める()
          set落とし先(null)
        }}
      >
        {/* **答えは分岐の外に置く**（レビュー第2回）。開くボタンが無い画面
            （別の PC のセッション）でも「コピーしました」を出す */}
        {!aboveRoot && 開く口 === undefined && <span className="relative">{札(root)}</span>}
        {開く口 === undefined ? (
          パンくず
        ) : (
          <div data-testid="folder-crumbs-row" className="flex items-center gap-1">
            {パンくず}
            {/* **パンくずを出さない画面では、写した答えをこの行に出す**（レビュー第1回）。
                隠した nav の中に出すと「コピーしました」が見えない */}
            {!aboveRoot && <span className="relative">{札(root)}</span>}
            <OpenInButtons root={root} view={開く口.view} open={開く口.open} busy={開く口.busy} />
          </div>
        )}
        {copied?.state === 'failed' && <CopyFallback value={copied.value} onDismiss={dismiss} />}
        {/*
          **指で触る画面のための道**（`フォルダやファイルをドラッグで移動できるようにする`
          設計§5）。ドラッグが無いので、メニューの「移動」から先を押して選ぶ
        */}
        {移動の相手 !== null && (
          <div
            data-testid="folder-move-hint"
            role="status"
            className="bg-secondary flex items-center gap-2 rounded px-2 py-1 text-xs"
          >
            <span className="min-w-0 truncate">
              {移動の相手.name} の移動先のフォルダを押してください（Esc でやめる）
            </span>
            <button
              type="button"
              data-testid="folder-move-cancel"
              className="shrink-0 underline"
              onClick={() => set移動の相手(null)}
            >
              やめる
            </button>
          </div>
        )}
        {削除の断り !== null && (
          <div
            data-testid="folder-delete-error"
            role="alert"
            className="text-destructive flex items-start gap-2 text-xs"
          >
            <span className="min-w-0 [overflow-wrap:anywhere]">{削除の断り}</span>
            <button
              type="button"
              data-testid="folder-delete-error-dismiss"
              className="shrink-0 underline"
              onClick={() => set削除の断り(null)}
            >
              閉じる
            </button>
          </div>
        )}
        {移動の断り !== null && (
          <div
            data-testid="folder-move-error"
            role="alert"
            className="text-destructive flex items-start gap-2 text-xs"
          >
            <span className="min-w-0 [overflow-wrap:anywhere]">{移動の断り}</span>
            <button
              type="button"
              data-testid="folder-move-error-dismiss"
              className="shrink-0 underline"
              onClick={() => set移動の断り(null)}
            >
              閉じる
            </button>
          </div>
        )}
        <ul
          ref={器}
          data-testid="folder-children"
          data-path={root}
          data-edge-fade-y=""
          className="flex min-h-0 flex-1 flex-col overflow-y-auto text-sm"
          onKeyDown={(event) => moveInTree(event.currentTarget, event.nativeEvent)}
          // **一覧の余白は、その一覧のフォルダへ落とす。** 行の上は行が止めるので、
          // ここへ来るのは行と行の間・下の空き・空のフォルダの知らせの行
          onDragOver={(event) => 上に乗った(root, 根の書けるか, event)}
          onDrop={(event) => 落とした(root, 根の書けるか, event)}
        >
          {中身(root, 0)}
          <li
            data-testid="folder-blank"
            aria-hidden={移動の相手 === null || undefined}
            // **移動先を選んでいる間は、根へ移す的になる**（レビュー第2回）。サイドバーでは
            // パンくずの根の段を消したので、指で触る画面が根へ移す道をここへ残す
            onClick={() => {
              const 元 = 移動の相手
              if (元 === null || (元.kind !== 'dir' && 元.kind !== 'file')) {
                return
              }
              void 移す({ path: 元.path, name: 元.name, kind: 元.kind, 親: 元.親 ?? root }, root)
            }}
            // **移動先を選んでいる間は、指で押せる高さを残す**（レビュー第3回）
            className={`${移動の相手 !== null ? 'min-h-8' : 'min-h-2'} flex-1`}
          />
        </ul>
      </div>
    </TreeMenu>
  )
}
