/**
 * 同じプロジェクト（PC ＋ 作業ディレクトリ）のまとまり（設計§10・§13）。
 *
 * # 余白と小窓でクリックの意味を変える
 *
 * - **グループの余白** をクリック → そのプロジェクトの全セッションを横並びで開く
 * - **小窓** をクリック → そのセッション1つだけを開く
 *
 * 同じ場所に2つの意味を持たせているので、小窓側は `stopPropagation` で親へ伝えない
 * （[`SessionTile`]）。兄弟セッションを見比べたいときと、1本に集中したいときの
 * 使い分けが、追加のボタン無しで成立する。
 *
 * **セッションが0本でも余白は押せる**（イシューグループ_2026_0805_0514 §14）。
 * 枠だけを足した直後がその状態で、開いた先には「+」だけが出る。
 *
 * # ゴミ箱が消すのは枠と、その中のカード
 *
 * 履歴は消さない（§13）。
 *
 * カードから逆算して出ている箱にはゴミ箱を出さない。消す対象を持たないので、
 * そちらはカードが全部無くなれば自然に消える。
 */

import { AnimatePresence } from 'motion/react'
import { useCallback, useEffect, useRef, useState, type FocusEvent } from 'react'

import { useReorder, type Bound, type Scroller } from '@/lib/useReorder'
import { useGrip } from '@/lib/useGrip'
import { useOffscreenMark } from '@/lib/useOffscreenMark'
import { useShownCards, type FocusedCard } from '@/components/PjtGroups/usePjtStates'
import { 重ねる } from '@/lib/handlers'
import { usePress } from '@/lib/usePress'
import { unselect, useSelection } from '@/stores/selection'
import { useSettingsStore } from '@/stores/settings'
import { saveCardOrder } from '@/stores/sessions'
import { SessionAdd } from '@/components/SessionAdd/SessionAdd'
import { projectDisplayName } from '@/lib/path'
import { useProjects } from '@/stores/projects'
import { SessionTile } from '@/components/SessionTile/SessionTile'
import { Button } from '@/components/ui/button'
import { ChevronGlyph, TrashGlyph } from '@/components/ui/glyphs'
import type { CardId, ProjectKind } from '@/lib/protocol'
import { projectPath } from '@/lib/routes'
import { PJTを消す, useProjectSessionCount, 枠のセッション } from '@/lib/projectRemove'
import { sectionText } from '@/lib/sectionText'
import { useWsStore } from '@/stores/ws'
import { RemoveConfirm } from './RemoveConfirm'
import { openPjtPage } from '@/stores/pjtTabs'

/** 畳んだ箱に出すカードの数 */
export const BOX_CARD_LIMIT = 2

/*
  箱の並び（`TileGrid`）は「318px 以上を入るだけ並べる」。開いた箱は1行ぶんを使うので、
  中のカードを同じ列に揃える——列の間 36px は、箱の間 12px と左右の余白 24px の和
*/
const OPEN_CARDS =
  'grid gap-x-9 gap-y-3 grid-cols-[repeat(auto-fill,minmax(min(294px,100%),1fr))]'

interface Props {
  /** `agent_id` かローカルを表す `'local'` */
  host: string
  project: string
  /** 追加した枠の ID。カードから逆算した箱では省略される */
  projectId?: string
  kind?: ProjectKind
  /** この箱に入るカードID。中身は小窓が自分で購読する（設計§10） */
  cards: CardId[]
  /**
   * 並べ替えの3つの合図（並べ替え設計§3・読み替え4）。
   *
   * **掴み手は出さない。枠の本体（余白・見出し）をそのまま掴む**（利用者の指定・
   * 2026-09-03）。渡ってこなければ掴めない（記録を持たない箱）。
   *
   * 作るのは並びを持っている側（`TileGrid`）。**この箱は自分が何番目かを知らない**ので、
   * ここで作ると並び全体を渡すことになる
   */
  grab?: Bound
  /** 落とし先を測るための `ref`。並びを持っている側が矩形を測る */
  rootRef?: (element: HTMLElement | null) => void
  /** いま浮かせているか。**掴んでいる本人だけ** */
  dragging?: boolean
  /**
   * いま並べ替えている最中か。**並び全員に配る**（押しのけられる側も滑らせるため）。
   *
   * `dragging` は1つだけなので、これとは別に要る。
   */
  reordering?: boolean
  /** 端で送る箱（一覧の縦の箱）。カードの並びも同じ箱を送る（並べ替え設計§15-12） */
  scroller?: Scroller
}

export function ProjectGroup({
  host,
  project,
  projectId,
  kind = 'project',
  cards,
  grab,
  rootRef,
  dragging = false,
  reordering = false,
  scroller,
}: Props) {
  const text = sectionText(kind)
  /*
    **PJT 専用画面と同じ関数で名前を出す**（細かい修正 設計§4-3）。同じ規則で同じ番号が
    付くことが「揃える」の中身である
  */
  const projects = useProjects()
  const 名前 = projectDisplayName(project, projects)
  const [error, setError] = useState<string | null>(null)
  const 中のセッション数 = useProjectSessionCount(host, project)
  /*
    **枠に効く押し分け。** 記録を持たない箱（カードから逆算したもの）は選べない
    ——まとめて削除の相手にならないので、選んでも何もできない
  */
  /*
    **枠の本体をそのまま掴む**（読み替え4）。押し分け（`usePress`）と同じ `pointerdown` を
    見るが、**取り合わない**——マウスは押した瞬間には掴まず 3px で、指は長押しが
    成立するまで掴まない。長押しの計測（8px で捨てる）より先に掴むことがない。
  */
  const quiet = useSettingsStore((state) => state.settings.motion_quiet)
  const 掴み = useGrip({
    enabled: grab !== undefined,
    when: (event) => (event.pointerType === 'mouse' ? 'move' : 'hold'),
    onGrab: (origin) => grab?.onGrab(origin),
    onMove: (point) => grab?.onMove(point),
    onDrop: () => grab?.onDrop(),
  })
  const 押し方 = usePress({
    kind: 'project',
    id: projectId ?? '',
    // 長押しで選んだら、**そのまま掴めるようにする**
    onLongPress: 掴み.arm,
    // 素の押しはアプリの中の PJT タブに開く（ブラウザの新しいタブは中クリックと Ctrl／⌘ だけ）
    onOpen: () => openPjtPage(projectPath(host, project)),
    // **コメントだけでは実装にならない。** 空文字の ID でも選べてしまっていた
    selectable: projectId !== undefined,
    /*
      **中クリック／Ctrl＋クリック／Ctrl＋Enter で、同じ行き先をブラウザの新しいタブに開く。**

      **枠はリンクにできない**——`<section>` の中にカード・＋・× という押せるものが
      入っており、押せるものを入れ子にしたリンクは支援技術から中身が消える。だから
      カードと同じく自前で受ける（`lib/openInNewTab.ts` の冒頭）。

      **記録を持たない枠でも開く。** 選べないのは「消す相手が居ない」からであって、
      行き先が無いわけではない。
    */
    newTabPath: projectPath(host, project),
  })

  /*
    箱の中のカードの並べ替え（並べ替え設計§3）。**枠の中で閉じている**ので、
    送り先はこの枠（host ＋ path）だけ。枠をまたいだ移動はやらない
  */
  const 並びを送る = useCallback(
    async (next: readonly string[]) => {
      const reason = await saveCardOrder(host, project, next)
      setError(reason)
      // **理由を返すと、掴んだ側が手元の並びを元へ滑らせて戻す**（並べ替え設計§15-4）
      return reason
    },
    [host, project],
  )
  // **名前を分ける。** この箱自身が浮いているか（`dragging` prop）と、箱の中で
  // どのカードが浮いているかは別物で、混ぜると片方が黙って消える
  const {
    order,
    dragging: 掴んでいるカード,
    bind,
    itemRef,
    reordering: 並べ替え中,
  } = useReorder<CardId>({
    ids: cards,
    scroller,
    onCommit: (next) => 並びを送る(next),
  })

  /*
    **開き閉めは覚えない。** 箱が小さいのは一覧を短くするためで、開いたままになると
    戻ってきたときに長いまま残る
  */
  const [open, setOpen] = useState(false)
  const 多い = cards.length > BOX_CARD_LIMIT
  const 開いた = open && 多い
  /*
    **焦点を持つカードは、出す2枚から外さない。** 外すと、打っている名前やメモの面ごと消える
  */
  const [focused, setFocused] = useState<FocusedCard | null>(null)
  const lastFocused = useRef<CardId | null>(null)
  const selection = useSelection()
  const selected =
    selection.kind === 'card' ? order.filter((id) => selection.ids.includes(id)) : []
  const picked = useShownCards(order, BOX_CARD_LIMIT, focused, selected)
  const shown = 開いた ? order : picked
  // 見えないカードを選んだままにすると、まとめて操作が道連れにする。依存を書かず、描くたびに守る
  useEffect(() => {
    if (selected.length > 0) unselect('card', selected.filter((id) => !shown.includes(id)))
  })
  const cardOf = (box: Element, node: EventTarget | null) =>
    node instanceof Element && box.contains(node)
      ? (node.closest('[data-card-id]')?.getAttribute('data-card-id') ?? null)
      : null
  const onCardFocus = (event: FocusEvent) => {
    // 箱の外へ出した面（メモ）の焦点もここへ届く。開いたカードの物として持ち続ける
    const card = cardOf(event.currentTarget, event.target) ?? lastFocused.current
    if (card === null) return
    lastFocused.current = card
    setFocused({ card, at: shown.indexOf(card), element: event.target })
  }
  const onCardBlur = (event: FocusEvent) => {
    // 窓を離れただけなら、焦点の要素はそのまま
    if (document.activeElement === event.target) return
    // 箱の中の移り先は `onCardFocus` が受ける。先に手放すと、間の描き直しで移り先が消える
    if (cardOf(event.currentTarget, event.relatedTarget) !== null) return
    setFocused(null)
  }
  // 畳んだ箱は一部しか出ていないので、掴んで並べ替えない
  const 掴める = 開いた || !多い

  const own = useRef<HTMLElement | null>(null)
  useOffscreenMark(own)

  const [外している, set外している] = useState(false)
  const remove = async () => {
    if (projectId === undefined || 外している) {
      return
    }
    setError(null)
    set外している(true)
    try {
      // 消えたことは `project_removed` で届く（**書けてから配られる**。設計§11）
      const 断り = await PJTを消す(
        projectId,
        枠のセッション(host, project),
        useWsStore.getState().archive,
      )
      if (断り !== null) {
        setError(断り)
      }
    } finally {
      set外している(false)
    }
  }

  return (
    <section
      ref={(element) => {
        own.current = element
        rootRef?.(element)
      }}
      data-testid="project-group"
      data-project-id={projectId}
      data-open={開いた ? 'true' : undefined}
      data-project={project}
      data-host={host}
      data-dragging={dragging ? 'true' : 'false'}
      /*
        **押し分けは1箇所で決める**（設計§4-1）。枠の余白も、カードと同じ規則で
        「選ぶ／開く」が入れ替わる
      */
      onClick={押し方.onClick}
      /*
        **中クリックは新しいタブ。** 中のカードは自分で受けて泡立ちを止めるので、
        ここへ届くのは**枠の余白を押したとき**だけ。＋ と × は `data-no-grab` を
        持っているので、判定の側が弾く
      */
      onAuxClick={押し方.onAuxClick}
      // **ブラウザの自動スクロール（丸いアイコン）を止める。** 道はここしか無い
      onMouseDown={押し方.onMouseDown}
      onDoubleClick={押し方.onDoubleClick}
      /*
        **キーボードで到達できるようにする**（並べ替え設計§15-6・WCAG 2.2 SC 2.5.7）。
        枠は `<section>` なので、そのままでは Tab が止まらない。`role` は付けない——
        `role="button"` は子を presentational にするので、中の「＋」「×」とカードの
        ボタンが支援技術から消える。`aria-label` を持つ `<section>` は region として読める。
        Space で選び、Enter で開く。
      */
      tabIndex={0}
      aria-label={text.groupLabel(project)}
      onKeyDown={押し方.onKeyDown}
      /*
        **押し分けと掴みを重ねる**（`lib/handlers.ts`）。順番は「先に押し分け、次に掴み」
        ——長押しの計測を張ってから掴みの記録を作る。
      */
      onPointerDown={重ねる(押し方.onPointerDown, 掴み.handlers.onPointerDown)}
      /*
        **運びは窓で受けるので、ここには重ねない**（`useGrip`）。ここに残るのは
        押し分けの側だけ——長押しの計測は、押した要素の上で見れば足りる。
      */
      onPointerMove={押し方.onPointerMove}
      onPointerUp={押し方.onPointerUp}
      onPointerCancel={押し方.onPointerCancel}
      onLostPointerCapture={掴み.handlers.onLostPointerCapture}
      // **運んだ直後の `click` を捨てる。** 捨てないと並べ替えるたびに選択が入れ替わる
      onClickCapture={掴み.handlers.onClickCapture}
      data-selected={押し方.selected ? 'true' : 'false'}
      /*
        並べ替えの動きは `reorder.css` が持つ（設計§7-3 の読み替え）。**掴んでいる間だけ**
        滑らせるので、印は2つ要る——**並び全員が滑る**（`data-reorder-item` ＋
        `data-reordering`）のと、**持っているものだけが浮く**（`data-dragging`）。
      */
      data-reorder-item=""
      data-reorder-kind="frame"
      data-reordering={reordering ? 'true' : 'false'}
      // **賑やかのときは属性ごと出さない**（カード設計§9-5-3）。「静止」なら滑らせない
      data-quiet={quiet === 'lively' ? undefined : quiet}
      // 端末の長押しメニューを抑える（設計§4-4）。素のスタイルで書く理由は SessionTile と同じ
      style={{ WebkitTouchCallout: 'none', WebkitUserSelect: 'none', userSelect: 'none' }}
      /*
        掴んでいる枠の浮き（縮み・傾き・薄さ）は `reorder.css` が持つ（設計§15-7）。
        **ここに `scale-`／`rotate-` を置かない**——Tailwind のそれは個別プロパティを
        出すので、`reorder.css` と二重に掛かる。枠は面が大きいので 1.02倍ではなく
        0.97倍に縮める（要件「追加要望」1）。

        # 選ばれた枠（§27.3・利用者の指摘 2026-09-03）

        枠は**状態の色を1つも持たない**ので、カードより自由に使える。§27.3 の候補から
        **3つ**当てる——**背景 Tint**・**左側の Accent**（左端 3px の帯）・**枠線の色**。
        §27.3 が避けている「単なる 1px Border だけ」には当たらない。

        **選択と Hover を同じ class 属性に両方置いてはいけない。** Tailwind では
        `hover:bg-muted/20`（詳細度 0,2,0）が `bg-select-field`（0,1,0）に**必ず勝つ**ので、
        **選ばれた枠にマウスを乗せた瞬間に選択の色が消える**。三項で排他にすれば、
        選ばれているときは選択用の Hover（一段だけ上げる）だけが残る。

        **`tile.css` 側へ書かないこと。** あちらはレイヤ外なので Hover に無条件で勝ち、
        **選ばれた枠では Hover が一切効かなくなる**。枠の色は className が全部持つ。

        **Pressed は作らない**（§35.1）。`:active` は**押した要素の先祖にも当たる**ので、
        `active:` を足すと**中のカードを押すたびに枠ごと縮む**。§8 の床「反応3つ」は
        画面単位で数えるもので、この画面では小窓が4つとも持っている。

        `transition-colors` から広げているのは、**左端の帯（`box-shadow`）が瞬間で出ると、
        色だけがなめらかに変わって帯だけ飛び出す**ため。
      */
      className={`flex min-w-0 cursor-pointer flex-col rounded-xl p-3 ${開いた ? 'col-span-full ' : ''}transition-[color,background-color,box-shadow] outline-none focus-visible:ring-3 focus-visible:ring-ring/50 ${
        押し方.selected
          ? 'bg-select-field hover:bg-select-field-hover shadow-[inset_3px_0_0_var(--select)]'
          : 'bg-frame hover:bg-frame-hover'
      }`}
    >
      <header className="mb-2 flex items-baseline gap-2 has-data-[testid=spawn-panel]:flex-wrap">
        {/*
          **PJT 専用画面と同じ関数で、フォルダ名だけを出す**（細かい修正 要件14・設計§4-3）。
          同じ規則で同じ番号が付くことが「揃える」の中身で、**別々に実装すると、同じ PJT が
          画面によって違う名前で出る**。

          **フルパスは `title` に残す。** 完全に捨てると、名前だけではどの枠か分からない
          場合が残る（`projectDisplayName` は同名が衝突したときだけ番号を付ける）。

          縮んでよいのは名前だけ。`min-w-0` が無いと `truncate` が効かず、
          隣のセッション数が縦に割れる
        */}
        <h2 className="min-w-0 truncate text-sm font-semibold" title={project}>
          {名前}
        </h2>
        {/*
          **「＋」は名前の直後**（細かい修正 要件15・設計§4-3）。PJT 専用画面と並び順を
          揃える——**何に対する操作かが位置で分かる**。見た目は既に同じ部品なので、
          揃えるのは配置だけでよい。

          起動の入口はここ（設計§13）。追加は「枠を置く」操作なので、危険度の判断が
          要るのは起こす瞬間だけになる。

          **押しても掴まない。** `click` を止めるだけでは `pointerdown` が素通りする
        */}
        <div
          // 開いた起動の欄は箱より広いので、次の行に箱の幅で置く。横へはみ出すと隣の箱の下に隠れる
          className="shrink-0 has-data-[testid=spawn-panel]:order-last has-data-[testid=spawn-panel]:w-full"
          data-no-grab=""
          onClick={(event) => event.stopPropagation()}
        >
          <SessionAdd host={host} project={project} compact />
        </div>
        <span className="text-muted-foreground ml-auto shrink-0 text-xs">
          {cards.length}セッション
        </span>
        {projectId !== undefined && (
          <RemoveConfirm
            問い={text.removeAsk(名前)}
            添え書き={text.removeDetail(中のセッション数)}
            testId="project-remove"
            onConfirm={() => {
              void remove()
            }}
          >
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-testid="project-remove"
              data-no-grab=""
              disabled={外している}
              aria-label={text.removeLabel}
              title={text.removeTitle(中のセッション数 > 0)}
              className="text-muted-foreground hover:text-foreground -my-1.5 shrink-0 self-center"
              onClick={(event) => {
                event.stopPropagation()
              }}
            >
              <TrashGlyph className="size-[18px]" />
            </Button>
          </RemoveConfirm>
        )}
      </header>

      {error !== null && (
        <p
          data-testid="project-remove-error"
          className="mb-2 text-xs text-red-400"
        >
          {error}
        </p>
      )}

      {cards.length === 0 ? (
        <p className="text-muted-foreground text-xs">
          セッションはまだありません。開いて「+」で起こせます。
        </p>
      ) : (
        <div
          data-testid="pjt-box-cards"
          /*
            畳んだ箱で出す2枚が入れ替わると、抜ける側が消える動きの間だけ DOM に残り、
            箱が3枚ぶんに伸びて下の箱が一度ずれる。3枚目からは描かない
          */
          className={
            開いた
              ? OPEN_CARDS
              : // 抜ける途中のカードが残る間は、焦点を持つカードが3枚目になることがある。隠すと焦点が落ちる
                `flex flex-col gap-3${掴める ? '' : ' [&>*:nth-child(n+3):not(:focus-within)]:hidden'}`
          }
          onFocus={onCardFocus}
          onBlur={onCardBlur}
        >
          {/* 起動と削除が分かるように出入りだけ動かす（増減はめったに起きない） */}
          <AnimatePresence initial={false}>
            {shown.map((cardId) => (
              <SessionTile
                key={cardId}
                cardId={cardId}
                grab={掴める ? bind(cardId) : undefined}
                reordering={並べ替え中}
                rootRef={itemRef(cardId)}
                dragging={掴んでいるカード === cardId}
              />
            ))}
          </AnimatePresence>
        </div>
      )}

      {多い && (
        <button
          type="button"
          data-testid="pjt-box-more"
          data-no-grab=""
          aria-expanded={開いた}
          className="text-muted-foreground hover:text-foreground hover:bg-muted/40 focus-visible:ring-ring/50 mt-2 flex h-8 items-center gap-1.5 self-start rounded-md px-2 text-xs outline-none focus-visible:ring-3 pointer-coarse:h-11"
          onClick={(event) => {
            event.stopPropagation()
            setOpen(!開いた)
          }}
          onDoubleClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <ChevronGlyph direction={開いた ? 'up' : 'down'} className="size-3.5" />
          {開いた ? 'たたむ' : `ほか ${cards.length - BOX_CARD_LIMIT}`}
        </button>
      )}
    </section>
  )
}
