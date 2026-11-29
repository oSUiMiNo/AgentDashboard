/**
 * プロジェクト内の全セッションを横並びにする画面（要件「グループの余白クリック」／設計§10）。
 *
 * 同じフォルダで並列に走らせた兄弟セッションを**見比べる**ための画面。1本ずつ開いて
 * 行き来すると、どちらが先に進んでいるのかが分からなくなる。
 *
 * # 表示数に上限を設けない
 *
 * 設計§13 が「最大表示数・レイアウトはフェーズ4で決める」としていた点。**上限は設けず、
 * 全件を横スクロールで並べる**ことにした。個人ツールで、同じフォルダの並列は多くて
 * 数本という前提のため。上限を設けると「見比べたい相手が切り捨てられる」という、
 * この画面の存在意義そのものを損なう失敗が起きうる。
 *
 * # 兄弟は既定で構造化ビュー
 *
 * [`SessionView`] の `compact` も単独画面と同じく構造化ビュー（会話の履歴）から始まる。
 * ターミナルは区画のスイッチ1つで見られる（その判断はコンポーネント側にある。
 * 2026-11-30 に、横並びだけターミナルで始まる分け方をやめた）。
 *
 * 購読するのは**この箱に入るカードIDの並び**だけ。中身は [`SessionView`] が自分で
 * 購読するので、1本の状態が変わっても隣が作り直されない。
 *
 * # 左にファイル（イシューグループ_2026-0826-1146 設計§2・§3）
 *
 * 左上の切り替えボタンで [`useFilesParts`] の区画を開閉する。**セッション専用画面にも同じものが
 * 出る**——`<aside>` を2箇所に写していた形は終わりにしたので、片方だけ直る状態が
 * 構造的に作れない。開閉の記憶は [`@/lib/filesPanel`] が持つ。
 *
 * **場所を取り合う列は2つだけ**（設計§2）——中身の列とレール。フォルダはその上に
 * 一時的に乗るだけで、取り合いに参加しない。
 *
 * この画面だからこそ、**左でパスをコピーして右のセッションの入力欄へ貼る**が1画面で
 * 完結する。配置を選んだ理由そのものなので、右側の横並びには手を入れていない。
 */

import { useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { Button } from '@/components/ui/button'
import { CloseGlyph } from '@/components/ui/glyphs'
import { FilesToggle } from '@/components/ProjectFiles/FilesToggle'
import { useFilesParts } from '@/components/ProjectFiles/useFilesParts'
import { SessionAdd } from '@/components/SessionAdd/SessionAdd'
import { ReorderHandle } from '@/components/ReorderHandle/ReorderHandle'
import { SessionView } from '@/components/SessionView/SessionView'
import { useFilesPanel } from '@/lib/filesPanel'
import { useSnapToFile } from '@/lib/snapToFile'
import { projectDisplayName } from '@/lib/path'
import { backTargetFor } from '@/lib/routes'
import { useGoHome, useHomeFor } from '@/lib/useHome'
import { saveCardOrder, useProjectCards } from '@/stores/sessions'
import { useReorder, type Scroller } from '@/lib/useReorder'
import { useRailPan } from '@/lib/useRailPan'
import { useRailPanes } from '@/lib/useRailPanes'
import { RAIL_LABEL } from '@/lib/railPanes'
import { useScreenRoot } from '@/lib/screenRoot'
import { toggleSelect } from '@/stores/selection'
import { useProjects } from '@/stores/projects'

interface Props {
  /** `agent_id` かローカルを表す `'local'`（設計§16） */
  host: string
  project: string
}

/**
 * 左パネルを開いているか、の置き場所。
 *
 * **ブラウザ側に持つ**（設計§14）。サーバへ置くと他の端末の開閉まで揃ってしまい、
 * 手元では畳んでおきたいのにスマホで開いた状態が飛んでくる、ということが起きる。
 *
 * 枠ごとではなく**1つ**にしてあるのは、これが「ファイルを見ながら作業する人かどうか」
 * という利用者の癖に属するため。枠ごとに覚えると、新しい枠を開くたびに押し直しになる。
 */
export function GroupView({ host, project }: Props) {
  const cards = useProjectCards(host, project)
  const [orderError, setOrderError] = useState<string | null>(null)
  /*
    区画の並べ替え（並べ替え設計§3・読み替え1）。**ホームのカードと同じ並び**を
    動かしている——正が1本なので、こちらで動かせばあちらにも出る
  */
  // **端で送るのはレール**（横）。並べ替え設計§15-12
  const railRef = useRef<HTMLDivElement>(null)
  const scroller = useMemo<Scroller>(() => ({ get: () => railRef.current, axis: 'x' }), [])
  const { order, dragging, bind, itemRef, reordering } = useReorder<string>({
    ids: cards,
    scroller,
    onCommit: async (next) => {
      const reason = await saveCardOrder(host, project, next)
      setOrderError(reason)
      // **理由を返すと、掴んだ側が手元の並びを元へ滑らせて戻す**（並べ替え設計§15-4）
      return reason
    },
  })
  /*
    **端末の上のホイールも、このレールへ渡す**（`lib/useRailPan.ts`）。端末を包む箱は
    自前で `overflowX: auto` を持つので、手渡しが無いと**端末の中身だけが横へ動く**。
    渡す先は `scroller` と同じ `railRef`——**並べ替えが見ている箱と別のものを動かすと、
    運んでいる最中の補正がずれる**（並べ替え設計§15-11）

    **購読はレールではなく、この画面の外枠（`rootRef`）へ張る。** レールに張っていた
    間は、**その外側にあるもの——タイトルの帯と、レールより下の余白——の上でホイールを
    回しても何も起きなかった**（利用者の報告）。要件は「**カーソルがどこに置いてあっても**」
    なので、帯も余白も範囲の中である。**張る先と送る先が違うので、引数も2つに分かれる。**
  */
  const rootRef = useRef<HTMLElement>(null)
  /*
    **張る先は画面の外枠（`<main>`）であって、この画面の枠ではない。**

    一度この `rootRef`（`data-testid="group-view"`）へ張って配ったが、**利用者の言う
    「アプリタイトル帯」と「横スクロールバーより下」は、どちらもこの枠の外**だった——
    帯は `App.tsx` が描くアプリ共通のもので**兄弟**、下の余白は `<main>` の**親の
    パディング**である。**キャプチャ段で張っても、子孫で起きたものしか通らない。**

    **枠が無いとき（Provider の外＝単体テスト）は自分の枠へ落とす。** ここで例外を
    投げると、枠を持たないテストが落ちて「この hook を呼ばない」で回避され、
    **本番だけが効かない状態へ戻る。**
  */
  const 画面の外枠 = useScreenRoot()
  useRailPan(画面の外枠 ?? rootRef, railRef)
  useRailPanes(railRef)
  const [filesOpen, toggleFiles] = useFilesPanel()
  const projects = useProjects()
  const goHome = useGoHome(useHomeFor(host, project))
  const navigate = useNavigate()
  const location = useLocation()
  /*
    **セッション専用画面と同じ関数で出す**（設計§16-2）。同じ規則で同じ番号が付く
    ことが「揃える」の中身で、**別々に実装すると、同じ PJT が画面によって違う名前で出る**。
  */
  const 名前 = projectDisplayName(project, projects)
  /*
    **置き場所はこちらが決める**（`useFilesParts`）。サイドバーはレールの外、
    中身の列はレールの中のいちばん左。**横ホイールの受け渡しは要らなくなった**
    ——列がレールの中に居れば、ブラウザのスクロール連鎖がそのまま届く
  */
  const { sidebar, column, 選んだ回数 } = useFilesParts({
    host,
    project,
    open: filesOpen,
    onToggle: toggleFiles,
  })
  /*
    **開いたファイルが変わったら、レールをファイル側へ寄せる**（同 設計§5）。
    セッション専用画面と同じ不具合がここにもある——セッションを何本か横へ流した
    あとで別のファイルを開くと、レールが動かないので「開いたのに変わらない」。

    **並べ替え中は寄せない。** このレールは**並べ替えの自動送りと同じもの**なので、
    掴んでいる指の下で動かすと掴んだものがずれる
  */
  useSnapToFile(railRef, 選んだ回数, reordering)

  return (
    <section
      ref={rootRef}
      data-testid="group-view"
      data-project={project}
      data-host={host}
      className="flex min-h-0 flex-1 flex-col gap-1 md:gap-2"
    >
      {/*
        **セッション専用画面の1行目と同じ骨格にする**（設計§16-1）。

        | 位置 | 置くもの |
        |---|---|
        | 左端 | サイドバーの開閉 |
        | その右 | **PJT の名前**（どちらも `projectDisplayName`） |
        | 続けて | **その画面に効く操作**（ここでは `+`） |
        | `ml-auto` の右端 | **✕**（画面を閉じる） |

        **右端が「画面に効く」場所**なのは §15-2 で決めた分け方。`+` は**その PJT に
        効く**ので、名前の隣に置く——何に対する操作かが位置で分かる。
      */}
      <header className="flex items-center gap-2">
        <FilesToggle open={filesOpen} onToggle={toggleFiles} />

        {/* **画面の主題**なので見出しのまま。フルパスは `title` に残す（設計§16-2）。
            **大きさは §13.2 の Section Title**——セッション専用画面と揃える（§39.2）。
            構造化ビューの「履歴」の帯を外したぶん、§8 の床の見出しはここが引き受ける */}
        <h2 className="min-w-0 truncate text-base font-semibold tracking-wide" title={project}>
          {名前}
        </h2>

        {/* 0本の枠でも起こせる必要がある（設計§14）。押す前に権限モードを選ぶ形は
            一覧の枠と同じ部品なので、危険度の見え方も揃う */}
        <div className="shrink-0">
          <SessionAdd host={host} project={project} compact />
        </div>

        <span className="text-muted-foreground shrink-0 text-xs">
          {cards.length}セッション
        </span>

        {/*
          **「一覧へ戻る」をやめて ✕ にする**（設計§16-3）。振る舞いはセッション
          専用画面と同じ——開いた画面なので「戻る」でよく、**いきなり `/p/...` を
          開いたときだけ一覧へ落とす**。

          **目印は `close-session` と別にする。** 同じにすると、テストが
          どちらの画面の ✕ を掴んでいるのか読めなくなる。
        */}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          data-testid="close-group"
          aria-label="閉じる"
          title="閉じる"
          className="ml-auto shrink-0"
          onClick={() => {
            // **三項演算子で1つにまとめない**（`navigate` の2つのオーバーロードに
            // `string | number` は当たらず、`tsc -b` で落ちる。§7 で踏んでいる）
            if (backTargetFor(location.key) === 'back') {
              navigate(-1)
              return
            }
            goHome()
          }}
        >
          <CloseGlyph />
        </Button>
      </header>

      {/*
        取り合いの器。**`relative` を足す**——サイドバーは広い画面で
        `absolute` になり、この箱の左端と高さを基準にする（設計§2）。`fixed` のままだと
        画面の上端から被さり、アプリのヘッダ（設定・アカウント）まで覆う
      */}
      <div className="relative flex min-h-0 flex-1 gap-4">
        {/* **レールの外。** 一緒に流れると、横へ動かしたとき左のものが消える */}
        {sidebar}

        {/*
          **レールは、セッションが0本でも描く**（2026-08-27）。以前は0本のとき
          レールごと描いていなかったが、**中身の列をこの中へ入れた**ので、そのままだと
          **セッションが0本の PJT でファイルを開いても何も出なくなる**。条件を足すより、
          「ありません」の1行をここへ入れて**分岐を消す**ほうが穴が無い。

          **`min-w-0` を足す。** `overflow-x-auto` を持つ箱では flex の
          `min-width: auto` が仕様上すでに 0 に解決されているので、**見た目は
          1ピクセルも変わらない**。足すのは、あとで `overflow` を変えた誰かが
          ページを横へ広げるのを防ぐ字としての保険（設計§7）
        */}
        <div
          ref={railRef}
          data-testid="group-rail"
          role="group"
          aria-label={RAIL_LABEL}
          // `overflow-anchor: none`：並びが変わるとスクロール固定が位置を動かし、
          // 指の位置の計算と干渉する（並べ替え設計§15-2）
          /*
            **`-mx-3` は、アプリの地の余白の外へ出るため**（`スマホでファイルビュアを
            開くと画面が崩れる` 設計§13）。読む面を画面いっぱいにするのに要る。

            **札は 672px のまま、位置だけが 12px 寄る。** ここは**スナップの無い自由な
            スクロール**なので、札がどこで止まるかはもともと指の位置で決まる——
            12px の寄りは見た目に出ない（実測で確認）。相殺の余白を札へ足すと、
            **札の中の端末の桁が変わる**ので足さない。
          */
          className="file-scroll -mx-3 flex min-h-0 min-w-0 flex-1 gap-4 overflow-x-auto pb-2 md:mx-0 [overflow-anchor:none]"
        >
          {/*
            **いちばん左。セッションの札と同じ扱い**（設計§8 の 2026-08-27 の変更）。
            横へ流すと札と一緒に流れる——**流しても見えたままだった利点は、意図して
            捨てた**（利用者の判断）。不具合ではない
          */}
          {column}

          {orderError !== null && (
            <p
              data-testid="card-order-error"
              className="text-destructive shrink-0 self-center text-xs"
            >
              {orderError}
            </p>
          )}

          {cards.length === 0 ? (
            <p className="text-muted-foreground shrink-0 text-sm">
              このプロジェクトのセッションはありません
            </p>
          ) : (
            order.map((cardId) => (
              <SessionView
                key={cardId}
                cardId={cardId}
                compact
                /*
                  **横並びのときだけ掴み手を出す。** 単独のセッション専用画面には
                  並べる相手が1本も無い（設計§3-1）。置き場所は分岐させず、
                  有無だけが変わる
                */
                handle={
                  <ReorderHandle
                    kind="card"
                    label="このセッションを掴んで並べ替える"
                    {...bind(cardId)}
                    // 掴まずに離したら選ぶ（設計§4-4 の保険）
                    onTap={() => toggleSelect('card', cardId)}
                  />
                }
                rootRef={itemRef(cardId)}
                dragging={dragging === cardId}
                reordering={reordering}
              />
            ))
          )}
        </div>
      </div>
    </section>
  )
}
