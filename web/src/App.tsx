/**
 * 画面の組み立てとルーティング（設計§10）。
 *
 * URL は3つ。
 *
 * | URL | 画面 |
 * |---|---|
 * | `/` | 一覧（司令塔ビュー）。プロジェクト単位にまとめた小窓 |
 * | `/p/:projectId` | プロジェクト内の全セッションを横並び |
 * | `/s/:cardId` | セッション専用画面 |
 *
 * WebSocket の接続はここで1度だけ張る。画面を移っても繋ぎ直さないよう、ルーティングの
 * 内側ではなく外側に置いている。
 */

import { MotionConfig } from 'motion/react'
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  BrowserRouter,
  Link,
  Route,
  useNavigate,
  useParams,
} from 'react-router'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { MemoPane } from '@/components/MemoPane/MemoPane'
import { GLOBAL_TARGET } from '@/lib/annotationTarget'
import { GearGlyph, NoteGlyph } from '@/components/ui/glyphs'
import { ToastLayer } from '@/components/ToastLayer/ToastLayer'
import { AppNoticeBell } from '@/components/AppNoticeBell/AppNoticeBell'
import { LanAddressButton } from '@/components/LanAddress/LanAddressButton'
import { loadServerNotices } from '@/lib/notices'
import { AccountPage } from '@/components/Account/AccountPage'
import { AuthGate } from '@/components/Auth/AuthGate'
import { GroupView } from '@/components/GroupView/GroupView'
import { SessionView } from '@/components/SessionView/SessionView'
import { SettingsPage } from '@/components/Settings/SettingsPage'
import { TileGrid } from '@/components/TileGrid/TileGrid'
import { ProjectAdd } from '@/components/ProjectAdd/ProjectAdd'
import { GroupCreateButton } from '@/components/PjtGroups/GroupMenus'
import { SectionSwitch } from '@/components/SectionSwitch/SectionSwitch'
import { RoamLayer } from '@/components/RoamLayer/RoamLayer'
import { report } from '@/lib/clientLogs'
import { composerBusyCount } from '@/lib/composerBusy'
import { ScreenRootProvider } from '@/lib/screenRoot'
import { useDocumentTitle } from '@/lib/documentTitle'
import { projectDisplayName } from '@/lib/path'
import { connectionDot } from '@/lib/protocol'
import type { ProjectKind, SessionMeta } from '@/lib/protocol'
import { ACCOUNT, HARNESS, HOME, LOCAL_HOST, SETTINGS, sessionPath } from '@/lib/routes'
import { canEnter, useAuthStore } from '@/stores/auth'
import { useLanAddressStore } from '@/stores/lanAddress'
import { useProjects } from '@/stores/projects'
import { clearSelection } from '@/stores/selection'
import { getSessions, useSessionCard, useSessionSnapshotArrived } from '@/stores/sessions'
import { useSettingsStore } from '@/stores/settings'
import { useWsStore } from '@/stores/ws'
import { PjtPages } from '@/components/PjtTabs/PjtPages'
import { PjtTabStrip, PjtTabsToggle } from '@/components/PjtTabs/PjtTabStrip'
import { usePjtTabsInset } from '@/components/PjtTabs/useDocked'

const CONNECTION_LABEL: Record<string, string> = {
  connecting: '接続中…',
  open: '接続済み',
  closed: '切断',
}

/**
 * 版が変わったと知らせてから、実際に読み直すまでの間（ミリ秒。設計§18）。
 *
 * **無言で画面が入れ替わると、押していない人には故障に見える**（利用者の指定
 * 2026-09-05）。**ただし承認は求めない**——待つのは一言を読ませるためだけで、
 * 押さなくても読み直る。
 *
 * **1200ms は「短い1文を読める最短」から取った。** これより短いと読む前に消え、
 * 長いと「早く読み直せ」という待たされ感になる。**`DESIGN.md` §28 の「最長450ms」は
 * 当たらない**——あれは動きの長さの上限で、こちらは文字を読ませる時間である。
 *
 * **待っている間に押せる。** バナーのボタンは残してあるので、待てない人はそちらへ行ける。
 */
export const 読み直すまでの間 = 1200

/**
 * 移った会話の席を探し続ける上限（ミリ秒。ブランチ設計§7-6）。
 *
 * **呼び戻しの待ち②（180 秒）より長く取る。** 席が立つのは呼び戻しが終わってからで、
 * そこには claude の起動が含まれる。**先に諦めると、あと少しで現れる席を取り逃がす。**
 */
const 追う上限 = 240_000

/** 席を探す間隔（ミリ秒）。手元の写しを見るだけなので軽い。 */
const 探す間隔 = 300


function App() {
  return (
    /*
      **既定は `"never"` で、何もしないと OS の「動きを減らす」設定を無視する**
      （十字ボタン設計§13）。効く範囲は画面全体だが、入れないほうが既定として
      不適切なので、ここで1回だけ置く。

      有効時に切られるのは transform と layout のアニメーションだけで `opacity` は
      残る——「止めるのではなく弱める」がそのまま実装される。
    */
    <MotionConfig reducedMotion="user">
      {/*
        **画面の移動は後回しにしない。** 既定では React の transition で細切れに描かれ、
        PC が混むと、押してから最大5秒、前の画面のまま止まる
      */}
      <BrowserRouter useTransitions={false}>
        <Shell />
      </BrowserRouter>
    </MotionConfig>
  )
}

function Shell() {
  /*
    **画面の外枠。** ホイールを拾う購読はここへ張る（`lib/screenRoot.tsx`）。
    レールや PJT 画面の枠へ張ると、**その外側——アプリの帯と上下の余白——で回しても
    何も起きない**（利用者の報告で2度踏んだ）。要件は「カーソルがどこに置いてあっても」
  */
  const mainRef = useRef<HTMLElement>(null)
  const [全体メモ, set全体メモ] = useState(false)
  const status = useWsStore((state) => state.status)
  const parserState = useWsStore((state) => state.parserState)
  const parserDetail = useWsStore((state) => state.parserDetail)
  const busState = useWsStore((state) => state.busState)
  const busDetail = useWsStore((state) => state.busDetail)
  const connect = useWsStore((state) => state.connect)
  const loadSettings = useSettingsStore((state) => state.load)
  const loadLanAddress = useLanAddressStore((state) => state.load)
  const auth = useAuthStore((state) => state.auth)
  const authLoading = useAuthStore((state) => state.loading)
  const loadAuth = useAuthStore((state) => state.load)

  // **まず「何を出すべきか」を聞く。** 鍵の有無はサーバの構成で決まるので、
  // 繋いでから 401 で気づく形にすると、一瞬だけ空の一覧が描かれる
  useEffect(() => {
    void loadAuth()
  }, [loadAuth])

  const entered = canEnter(auth, authLoading)
  const tabsInset = usePjtTabsInset()
  useEffect(() => {
    if (!entered) {
      return
    }
    void connect()
    // 起動ボタンの数と切替の選択肢がこれで決まるので、接続と同時に読む
    void loadSettings()
    // **開いたときに全体を取り、以後は差分だけを見る**（トーストとベル設計§6-1）。
    // ここで取らないと、ベルは「このタブが開いてから起きたこと」しか持てない
    void loadServerNotices()
    // **押される前に取り終えておく**（`LAN内端末から開くアドレス` 設計§2）。
    // 押してから聞きに行くと通信が `await` を跨ぐので、平文 HTTP で開いている
    // 端末では**クリップボードへ入らなくなる**。WSL では数秒かかるので、なおさら
    // ここで取っておく
    void loadLanAddress()
  }, [entered, connect, loadSettings, loadLanAddress])

  return (
    <main
      ref={mainRef}
      className="flex h-dvh min-w-0 flex-col"
      // PJT タブの列が占めている幅。窓に固定する物（サイドバー・トースト）がずれる
      style={{ '--pjt-tabs-w': `${entered ? tabsInset : 0}px` } as CSSProperties}
    >
      {/*
        **狭い窓では折り返す**（2026-12-02 のスクロールバー総点検）。

        **配布中の 0.1.175 では、右の操作列（アカウント・ベル・LAN のアドレス・メモ・
        歯車）が折り返さず（`flex` の既定は `nowrap`）、幅 447px を下回る所で
        ページ全体に横スクロールバーが出ていた**（実測：360px で 87px、390px で 57px）。

        その後ヘッダの寸法が詰まり、いまの見た目は 360px でも収まる（実測：折り返しを
        外してもページのはみ出し 0）。それでも折り返す形にしておく——**中身が1つ増えた日
        （LAN の案内文・アカウントの導線）に、同じ所で戻る**ため。`DESIGN.md` §15.2 は
        「5個を超えるなら畳む」だが、いまは 5個ちょうどなので、畳まずに2段目へ送る。
      */}
      {/* **右端のボタンは端に貼り付けない**（利用者の要望「歯車は少しだけ寄せて」）。
          ビューは右の6px手前まで（本文の箱の `md:pr-1.5`）、帯の操作はさらに 8px 戻す */}
      <header className="band-float border-border relative z-20 flex min-h-[27.5px] flex-wrap items-center gap-2 border-b px-3 md:mr-1.5 md:pr-2">
        {entered && <PjtTabsToggle />}
        <Link to={HOME} className="text-sm font-semibold tracking-tight">
          <h1>AgentDashboard</h1>
        </Link>
        {/*
          **版を常に見えるところへ出す**（バージョン表示イシュー）。更新したつもりで
          古い画面を見ている、という取り違えがいちばん時間を溶かす。値は認証の応答が
          既に運んでいるので通信は増えない。古いサーバは返さないので、無ければ出さない
        */}
        {auth.version && (
          <span
            data-testid="app-version"
            title="いま動いているダッシュボードの版"
            className="text-muted-foreground text-xs"
          >
            v{auth.version}
          </span>
        )}
        {/*
          **通っていない間は接続の様子も導線も出さない。** 繋ぎに行くのは通ってから
          なので、出すと必ず「切断」と表示される——動作は正しいのに、**見た目だけが
          「壊れている」と嘘をつく**。設定への導線も、押した先で同じログイン画面へ
          戻るだけになる
        */}
        {entered && (
          <>
            <span
              data-testid="connection-status"
              data-status={status}
              title={CONNECTION_LABEL[status]}
              className="flex shrink-0 items-center"
            >
              <span
                aria-hidden
                data-band-dot=""
                className={`size-2 rounded-full ${connectionDot(status)}`}
              />
              {/* **色は読み上げられない。** 文字を消しても、意味は残す */}
              <span className="sr-only">{CONNECTION_LABEL[status]}</span>
            </span>
            <div className="ml-auto flex items-center gap-3">
              {auth.mode === 'account' && (
                <Link
                  to={ACCOUNT}
                  data-testid="account-link"
                  className="text-muted-foreground hover:text-foreground text-sm underline"
                >
                  アカウント
                </Link>
              )}
              {/*
                アプリ全体の知らせ（トーストとベル設計§10-2）。**歯車の左**に置く。

                **`LAN内端末から開くアドレスを、押すだけで手に入るようにする` が、
                同じ場所（歯車の左）へボタンを足すことを設計済みである。** 並びは
                `アカウント → ベル → （LAN のアドレス）→ 歯車`。**後から来たほうが
                相手の実コードを見て挿入点を確かめること**——行番号では指さない。

                知らせは画面全体に効くので、置き場所は帯（ヘッダ）が筋に合う
                （`DESIGN.md` §39.2「置き場所は効く相手で決まる」）。
              */}
              <AppNoticeBell />
              {/*
                LAN の別端末から開けるアドレス（`LAN内端末から開くアドレスを、押すだけで
                手に入るようにする` 設計§8-1）。**歯車の左**——上のベルが予告していた席。

                **この部品に幅も余白も与えない。** 置き場所を暫定と決めているので、
                動かす日に触るのがこの1行と部品だけで済むようにしてある（設計§1）。
              */}
              <LanAddressButton />
              {/*
                **歯車にする**（設計§9-2）。**絵文字（`⚙️`）は使わない**——
                `DESIGN.md` §14.4 が禁止例に名指しで挙げている。隣の「アカウント」は
                文字のまま：要件が名指ししているのは「設定」だけで、**言われていない
                ものを揃えるために変えない**。
              */}
              {/*
                **全体メモ**（メモ設計§6-4）。**歯車の隣**に置く。

                # セッションメモと取り違えないこと

                同じ画面に両方が映る場面がある（セッション画面の上に全体メモを開いた
                とき）。**先例は隣のベル**——あちらはカードのベルとヘッダのベルが同時に
                映るので、**置き場所・見た目・testid・読み上げの文言をすべて分けて
                ある**。全体メモとセッションメモも同じ関係にする。

                | | セッションメモ | 全体メモ |
                |---|---|---|
                | testid | `memo-toggle` | `global-memo-toggle` |
                | 読み上げ | このセッションのメモ | 全体のメモ |
                | 置き場所 | 操作列の1行目 | ヘッダの歯車の隣 |

                # 幅の出し分けは、ここでは入れていない

                設計は「狭い画面では印だけにして文字を落とす」としていたが、
                **隣の3つ（ベル・LAN のアドレス・歯車）はどれも印だけで文字を持たない**。
                こちらだけ広い窓で文字を出すと、**揃っていた並びがこの1つだけ崩れる**——
                落とす文字がそもそも無いので、出し分けを入れる先が無い。

                **代わりに、この帯は4つから5つになった**（アカウント・ベル・LAN の
                アドレス・歯車 ＋ メモ）。**§15.2 の「5個を超えるなら畳む」の境界**で、
                超えてはいない。狭い画面で潰れていないかは `DESIGN.md` §34 で数えるが、
                **あれは実サイズで見ないと答えが出ない**（§17.2）ので**フェーズ7 の
                【要人間】へ送る**（設計§15-5）。
              */}
              <Popover open={全体メモ} onOpenChange={set全体メモ}>
                <PopoverTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    data-testid="global-memo-toggle"
                    aria-label="全体のメモ"
                    title="全体のメモ"
                  >
                    <NoteGlyph />
                  </Button>
                </PopoverTrigger>
                {/*
                  **面を大きくする**（利用者の指定・2026-09-14「横幅を1.4倍、縦幅を
                  2倍に。ただしダッシュボードのウィンドウそのものが小さい場合は
                  臨機応変に収縮するように」）。

                  | どこ | 前 | 後 |
                  |---|---|---|
                  | 横 | `w-96`（24rem） | `33.6rem`（24 × 1.4） |
                  | 縦 | `PopoverContent` の既定 `24rem` | `48rem`（24 × 2） |

                  **収縮は `min()` が持つ。** 横は `90vw`、縦は Radix が測って
                  くれる `--radix-popover-content-available-height`（画面の端まで
                  の残り）と小さいほうを採る——**窓を縮めれば面も縮む。**

                  **`overflow-y-hidden` は、入力欄を常に見せるために要る。**
                  既定の `overflow-y-auto` のままだと、**外側がスクロール容器に
                  なって入力欄が下へ押し出される**（`MemoPane` の根に理由がある）。
                  スクロールは中の一覧だけが持つ。
                */}
                <PopoverContent
                  className="flex w-[min(33.6rem,90vw)] flex-col overflow-y-hidden max-h-[min(48rem,var(--radix-popover-content-available-height))]"
                  align="end"
                  onEscapeKeyDown={(event) => {
                    const 居る = document.activeElement
                    if (居る instanceof Element && 居る.closest('[data-testid="memo-pane"]') !== null) {
                      event.preventDefault()
                    }
                  }}
                >
                  <MemoPane
                    target={GLOBAL_TARGET}
                    label="全体のメモ"
                    /*
                      **全体メモの画像はサーバの記録へ置く**（メモ設計§10-1 の
                      【決着】）。PC を指名しないのは、**帰属がアカウントだから**
                      ——本文が既に記録に在るのに画像だけ PC に在ると、
                      別の端末から開いたときに画像だけ欠ける。
                    */
                    保存先={{ where: 'account' }}
                    on閉じる={() => set全体メモ(false)}
                    Escを層が先に受ける
                  />
                </PopoverContent>
              </Popover>
              <Button asChild variant="ghost" size="icon-xs">
                <Link
                  to={SETTINGS}
                  data-testid="settings-link"
                  aria-label="設定"
                  title="設定"
                >
                  <GearGlyph />
                </Link>
              </Button>
            </div>
          </>
        )}
      </header>

      {/* 帯の下は、左に PJT タブの列、右に本文（`DESIGN.md` §63）。外周の余白は本文の側が持つ */}
      <div className="pjt-row relative flex min-h-0 flex-1">
      {entered && <PjtTabStrip />}
      {/*
        **外周と段の間隔**（帯設計§17-2・`DESIGN.md` §39.4）。帯の下の本文の箱が**いちばん外**
        なので、内側はここから半分以下に細くしていく。**上だけ更に詰めてある**——利用者の言葉が
        「**セッションの真上**が広すぎる」だったため。

        **2026-12-02 に、さらに詰めた**（利用者の要望「上部に余白が多い。帯も各ビューも
        サイドバーも、もっと上に詰められるはず」）。段の間隔を 16 → 8px（`md`）、上を
        16 → 0px、下を 24 → 12px にした。**内側も同じ比で詰め直す**（`GroupView` は
        4px）——片側だけ詰めると、次に触る人が同じ場所をまた広げる。

        **左右は別扱い**（利用者の要望「右の余白はゼロにして」「ビューの見える範囲は
        ぎちぎちに右に伸ばして」「歯車は少しだけ寄せて」）。**左は 24 → 12px、右は
        2026-12-06 の要望52（「一番右端に少しだけ余白を入れて」）で 0 → 6px**。
        帯の右端のボタンだけは、端に貼り付かないよう `header` 側でさらに 8px 戻す。
        **左右の合計は `lib/panelWidth.ts` の `PAGE_PADDING_PX`（18）** が前提にしている
        （狭い窓のレールの `-mx-3` は `px-3` のまま）。
      */}
      <div className="pjt-content flex min-h-0 min-w-0 flex-1 flex-col gap-1 px-3 pt-1 pb-3 md:gap-2 md:pt-2 md:pr-1.5">
      <NoticeBands>
        {/*
          構造化ビューだけが壊れている状態を、はっきり見せる（設計§11）。
          「履歴が出ないのでツールごと使えない」と思わせないことが目的で、
          ターミナルと指示送信が無傷であることを明記する
        */}
        {parserState === 'degraded' && (
          <div
            data-testid="parser-banner"
            className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
          >
            構造化ビューは縮退中です。ターミナルと指示送信はそのまま使えます。
            {parserDetail && (
              <span className="text-muted-foreground ml-2 text-xs">
                {parserDetail}
              </span>
            )}
          </div>
        )}

        {/*
          サーバ同士の連絡が切れている状態を、はっきり見せる（セルフホスト化設計§12）。
          このサーバの中で完結する更新は届き続けるので、症状は「一部だけ古い」という
          分かりにくい形になる。何が止まっているかまで書かないと読み解けない
        */}
        {busState === 'degraded' && (
          <div
            data-testid="bus-banner"
            className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
          >
            サーバ同士の連絡が切れています。別のサーバに繋がっている PC
            の更新だけが止まります。
            {busDetail && (
              <span className="text-muted-foreground ml-2 text-xs">
                {busDetail}
              </span>
            )}
          </div>
        )}

        <ServerChangedBanner />
      </NoticeBands>

      {/*
        最前面のトースト（トーストとベル設計§8-2）。**`Shell` の直下に置く**——
        一覧の中（`HomePage`）に置くと、PJT 専用画面とセッション専用画面で出なくなる。
        場所を押しのけないので、ここに在っても本体は下がらない
      */}
      <ToastLayer />

      {/*
        通っていない間は中身を出さない。**扉は開いているが中は返さない**という
        サーバ側の作り（設計§8-2）と、画面側でも形を揃えてある
      */}
      {authLoading ? null : entered ? (
        /*
          **画面の外枠をここから下へ配る**（`lib/screenRoot.tsx`）。PJT 専用画面は
          `Shell` から3段下に居るので、prop で降ろすと途中が「ただ渡すだけ」の引数を持つ

          **ここは三項演算子の `(` の直後＝式の位置なので、波括弧で囲むコメント記法は
          使えない。** あれは JSX の子要素の位置でしか成り立たず、波括弧を見たパーサが
          オブジェクトリテラルと読んで落ちる（2026-09-14 に main を壊した）
        */
        <ScreenRootProvider value={mainRef}>
          <PjtPages>
            <Route path="/" element={<HomePage section="project" />} />
            <Route path={HARNESS} element={<HomePage section="harness" />} />
            <Route path="/p/:host/:projectId" element={<GroupPage />} />
            <Route path="/s/:cardId" element={<SessionPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/account" element={<AccountPage />} />
            <Route path="*" element={<NotFoundPage />} />
          </PjtPages>
        </ScreenRootProvider>
      ) : (
        <AuthGate />
      )}
      </div>
      </div>
    </main>
  )
}

function NoticeBands({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const bands = ref.current
    if (!bands) return
    const root = document.documentElement
    const write = () => {
      const height = bands.offsetHeight
      const gap = parseFloat(getComputedStyle(bands).rowGap) || 0
      root.style.setProperty('--notice-h', height === 0 ? '0px' : `${height + gap}px`)
    }
    write()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(write)
    observer?.observe(bands)
    return () => {
      observer?.disconnect()
      root.style.removeProperty('--notice-h')
    }
  }, [])
  return (
    <div ref={ref} data-testid="notice-bands" className="flex flex-col gap-1 empty:hidden md:gap-2">
      {children}
    </div>
  )
}

/**
 * 画面より新しいサーバが応答していることを知らせる（CICD設計§11）。
 *
 * 画面は実行ファイルへ焼き込まれるので、版を切り替えればサーバごと入れ替わる。
 * ところが開きっぱなしのタブは古い画面のまま喋り続け、**知らない知らせは黙って
 * 捨てられる**——壊れ方が「エラーが出る」ではなく「一部が黙って更新されなくなる」
 * になるので、気づける形にしておく。
 *
 * # 抱えているものが無ければ、自分で読み直す
 *
 * **かつては「勝手に読み込み直さない——書きかけの指示が消える」としていたが、その理由は
 * もう成り立たない。** 入力欄の書きかけは `lib/drafts.ts` が `localStorage` に置くので、
 * 読み直しても残る（十字ボタンの工事で入った）。フォルダの掘った位置もサイドバーの幅も
 * 同じく残る。**読み直して実際に消えるのは、添付した画像だけ**である。
 *
 * **「版を勝手に入れ替えない」と「タブを勝手に読み直さない」は別の話。** 前者は走っている
 * セッションが道連れになるので押すのは人のままだが、**読み直しはその決定の後始末**で
 * あって、新しい決定ではない（利用者の確認済み・2026-09-03）。
 *
 * したがって、抱えているものが無ければ読み直し、抱えているタブにだけバナーを出す。
 * 抱えているかは `lib/composerBusy.ts` が答える。
 *
 * **判定は「版が変わるたびに、その時点の状態で1度だけ」**（設計§17）。添付を1枚外した
 * 直後にページが飛ぶと、利用者から見れば「消したら壊れた」に見えるので、**添付の増減では
 * 走らせない**——バナーを出したなら、その版のあいだは押すまで待つ。
 *
 * **かつては「印が立った瞬間の1度だけ」だった。** 印は掛け金で降りないので、依存を
 * `[serverChanged]` だけにすると**そのタブの一生で1回しか試さない**——1回目が抱えていて
 * 塞がれたら、以後どれだけ版が変わっても二度と読み直さなかった。実機で不発だったのを
 * 追ってこれが分かり、依存へ `version` を足した。
 *
 * **見送ったときは、理由を画面に出す。** 抱えているのは**画面の外**でありうる（PJT 専用
 * 画面はセッション全数の入力欄を仮想化なしに描く）ので、書かないと「なぜ自動で読み直さ
 * ないのか」が利用者から永久に見えない。
 *
 * **輪にはならない。** 読み直すとページごと作り直され、ストアの初期値に `version` が
 * 無い（`undefined`）ので、`load()` の `known !== undefined` が偽になって印が立たない。
 * 「初回は立たない」がそのまま「読み直しは一度きり」になっているので、**読み直したことを
 * 覚える置き場所（`sessionStorage` 等）は要らない**。記憶を持つと「いつ消すか」を決める
 * ことになり、消し忘れれば**本当に新しくなったのに読み直さない**という逆の壊れ方を作る。
 *
 * **残る穴を1つ。** 印の立ち上がりと添付の追加が**同一の commit** に畳まれた場合、効果は
 * 木の順に走るのでこちらが先になり、台帳が空のまま読み直す。踏むには「画像を貼った瞬間と、
 * 入れ替え後の再接続の応答が同じバッチに乗る」ことが要る。失うのはその瞬間に貼った1枚
 * だけなので、塞ぐために効果を `<Routes>` の後ろへ移す案は採らない——**JSX の並びが仕様に
 * なり、テストで固定できない暗黙の依存を作る**ため。
 *
 * 自己修復と枠を分けてあるのは、あちらが単一スロットで、片方がもう片方を
 * 押し出してしまうため（設計§11）。
 */
function ServerChangedBanner() {
  const serverChanged = useAuthStore((state) => state.serverChanged)
  const version = useAuthStore((state) => state.auth.version)
  const 抱えている数 = composerBusyCount()

  // **早期 return より前に置く**（フックの規則）。
  //
  // **依存に `version` を足してあるのは、版が変わるたびに試し直すため**（設計§17）。
  // 印は掛け金で降りないので、`[serverChanged]` だけにすると**そのタブの一生で1回しか
  // 試さない**——1回目が抱えていて塞がれたら、以後どれだけ版が変わっても二度と読み直さない。
  //
  // **台帳は依然として依存に入れない。** 入れると「添付を外したら読み直す」になり、
  // 押していない瞬間に画面が飛ぶ（§6 で退けた形）。**版が変わったときだけ試し直す。**
  useEffect(() => {
    if (!serverChanged) {
      return
    }
    const 抱えている = composerBusyCount()
    if (抱えている > 0) {
      report(
        'version_reload',
        'INFO',
        `版が変わったが、読み直しを見送った：抱えている入力欄が ${抱えている} 件`,
      )
      return
    }
    // **積んでから読み直す。** `location.reload()` は `pagehide` を発火させ、
    // `installClientLogs` がそこで `sendBeacon` へ載せ替えるので、この1行は持ち出される
    report('version_reload', 'INFO', '版が変わったので、この画面を読み直す')
    // **一言出してから読み直す**（設計§18・利用者の指定 2026-09-05）。無言で画面が
    // 入れ替わると、押していない人には故障に見える。**承認は求めない**——待つのは
    // 読ませるためだけで、押さなくても読み直る
    const 時計 = setTimeout(() => window.location.reload(), 読み直すまでの間)
    return () => clearTimeout(時計)
  }, [serverChanged, version])

  if (!serverChanged) {
    return null
  }
  return (
    <div
      data-testid="server-changed-banner"
      className="flex items-center justify-between gap-4 rounded-md border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-sm"
    >
      <span>
        ダッシュボードの版が変わりました。
        <span className="text-muted-foreground ml-2 text-xs">
          {/*
            **読み直す側では「してください」と言わない。** 頼んでいないのに
            勝手に読み直すので、指示の形にすると嘘になる（§18）
          */}
          {抱えている数 > 0
            ? `添付があるため、自動では読み直しません（${抱えている数} 件）`
            : 'この画面を読み直します'}
        </span>
      </span>
      <Button size="sm" onClick={() => window.location.reload()}>
        読み込み直す
      </Button>
    </div>
  )
}

function HomePage({ section }: { section: ProjectKind }) {
  const status = useWsStore((state) => state.status)
  const scrollBox = useRef<HTMLDivElement>(null)
  const shownSection = useRef(section)
  useEffect(() => {
    if (shownSection.current === section) {
      return
    }
    shownSection.current = section
    clearSelection()
    if (scrollBox.current !== null) {
      scrollBox.current.scrollTop = 0
    }
  }, [section])

  return (
    /*
      **横のはみ出しを明示で殺す。** `overflow-y-auto` は片方しか書かないので、
      横は `auto` に計算される（CSS Overflow 3 §3.2）。回遊する線が1本でもはみ出すと
      横スクロールバーが生え、**バーが生えると可視領域が変わってタイルが再レイアウト
      され、次に測る矩形がずれる**——直った直後にまた狂う輪になる。
    */
    <div
      ref={scrollBox}
      // **並べ替えの端で送る箱**（並べ替え設計§15-12）。`overflow-anchor: none` は、並びが
      // 変わるとスクロール固定が位置を動かして指の位置の計算と干渉するため
      data-scroll-box="home"
      // 左右の余白は、落とし先の面が箱の外へ出る場所（外へ寄せたぶん内へ戻すので、中身は動かない）
      className="-mx-1.5 flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto px-1.5 [overflow-anchor:none]"
    >
      {/*
        **場**（カード設計§9-7-5）。一覧の中身を包む in-flow のラッパで、
        **高さが中身の全高と一致する**。

        回遊する層をこの中へ置くと、(1) 線が中身と一緒にスクロールし、(2) 層の矩形が
        場の矩形と一致するので経路のクランプが `scrollHeight` を読まずに決まり、
        (3) 座標変換が矩形の引き算だけで済む（スクロール中に取得のタイミングが
        ずれる事故が消える）。

        **スクロールする入れ物の直下ではいけない。** あそこの絶対配置は
        **パディングボックス**に対して解決される＝層の高さが可視1画面ぶんになる。
      */}
      {/* **段の間隔を外側に揃えた**（2026-12-02・要望5「各ビューももっと上に」）。
          16 → 8px。切り替えの行と小窓の並びが1つのまとまりに見える */}
      <div data-roam-field className="relative flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <SectionSwitch />
          <div className="ml-auto flex items-center gap-1">
            {section === 'project' && <GroupCreateButton />}
            <ProjectAdd key={section} kind={section} disabled={status !== 'open'} />
          </div>
        </div>
        <TileGrid key={section} section={section} />
        {/*
          画面を回遊する効果線（カード設計§9-7）。**カードの中から出すと切られる**
          ので、場の直下に1枚だけ置く——カードの切る枠には `overflow` が掛かっている。

          場所を取らず（`absolute`）、線が1本も無ければ何も描かない。
        */}
        <RoamLayer />
      </div>
    </div>
  )
}

function GroupPage() {
  const { host, projectId } = useParams()
  // react-router が符号を戻してくれるので、そのまま作業ディレクトリの絶対パスになる。
  // **鍵に PC が入る**（設計§16）——パスだけでは別の PC の同名 PJT を指し分けられない
  const project = projectId ?? ''
  const projects = useProjects()
  /*
    タブの名前（タブ設計「書き手はページ層に置く」）。**帯と同じ関数で決める**ので、
    同名の PJT に付く番号までタブと画面で揃う。ここは URL に作業ディレクトリが
    入っているので、**開いた最初の瞬間から名乗れる**（番号だけは枠の一覧を待つ）。
  */
  useDocumentTitle(projectDisplayName(project, projects))
  return <GroupView host={host ?? LOCAL_HOST} project={project} />
}

function SessionPage() {
  const { cardId } = useParams()
  const session = useSessionCard(cardId ?? '')
  const projects = useProjects()
  /*
    **早期 return より前で呼ぶ**（フックの規則）。カードが届くまでは PJT が分からない
    ので何も渡さず、既定のまま待つ——**空にするとブラウザが URL を代わりに出す**ので、
    カードの ID がタブに並んでいまより読みにくくなる。
  */
  useDocumentTitle(session && projectDisplayName(session.project, projects))
  // **早期 return より前**（フックの規則）。見つからない間は何もしない
  const 追跡 = useFollowConversation(session)
  const 写しが届いた = useSessionSnapshotArrived()
  const 接続 = useWsStore((state) => state.status)

  if (!session) {
    /*
      **「無い」と言うのは、一覧の最初の写しが届いたあとだけ。** URL を直接開いた・読み込み
      直したとき、手元のカードは空から始まる。写しが届く前に「見つかりません」と出すと、
      在るものを無いものに見せる（時間で決めると、遅い回線で同じことが起きる）
    */
    if (!写しが届いた) {
      return (
        <Waiting
          message={
            接続 === 'closed'
              ? 'サーバへ繋がるのを待っています'
              : 'セッションを探しています'
          }
        />
      )
    }
    return <NotFound message="このセッションは見つかりません（削除されたか、最初からありません）" />
  }
  return (
    <>
      {追跡 && <ConversationMovedBanner state={追跡} />}
      {/* 同じ PJT のタブで別のセッションへ移っても、添付や開いた面を持ち越さない */}
      <SessionView key={session.card_id} cardId={session.card_id} />
    </>
  )
}

/** 見ていた会話が別の席へ移ったときの、いまの状況。 */
type 追跡の状況 =
  | { kind: 'searching' }
  | { kind: 'found'; card: string }
  | { kind: 'lost' }

/**
 * 見ていた会話が別の席へ移ったら、そちらへ付いて行く（ブランチ設計§7-6）。
 *
 * # なぜ要るのか
 *
 * **セッション専用画面は席（カード）を見ているが、枝分かれは席の中身を入れ替える。**
 * `/branch` は押した席をそのまま枝にするので、**元の会話は新しい席へ移る**——
 * カードを見ているだけの画面は置いていかれ、**見ていた会話が枝にすり替わる**。
 * 2026-09-07 に利用者が踏んだ形で、**押した本人と見ていた人が別の端末**だった。
 *
 * # 枝分かれに限る
 *
 * 席の中身が入れ替わる道は他にもある（端末で `/resume` を打つなど）が、**そちらは
 * 元の会話を持つ席がどこにも無い**ので、移る先が存在しない。**行き先があるときだけ
 * 追う**——無い場合まで拾おうとすると、追えない場面で黙って迷子になる。
 *
 * 手がかりは `branched_from`（枝の側に付く印）で、**「いま見ている席が、私が見ていた
 * 会話から分かれた」ことがこの1つで言える。**
 *
 * # 既に枝だった席を開いたときは動かない
 *
 * 覚えるのは**この画面で見ていた会話**だけ。枝になった瞬間を目撃していなければ
 * 追わない——利用者が自分で開いた枝を、勝手に別の席へ飛ばさないためである。
 */
function useFollowConversation(session: SessionMeta | undefined): 追跡の状況 | null {
  const navigate = useNavigate()
  const 見ていた会話 = useRef<string | null>(null)
  const [状況, set状況] = useState<追跡の状況 | null>(null)

  const 会話 = session?.claude_session_id ?? null
  const 枝の元 = session?.branched_from ?? null
  const いまの席 = session?.card_id ?? null
  /*
    **描画の時点で見る**（`useRef` は効果より後に更新されるので、ここではまだ
    「入れ替わる前の会話」が入っている）。この1行が「私が見ていた会話が、この席で
    枝に置き換わった」の判定そのものである。
  */
  const すり替わった =
    枝の元 !== null && 見ていた会話.current !== null && 枝の元 === 見ていた会話.current

  useEffect(() => {
    if (会話 === null || すり替わった) {
      // すり替わった直後は覚え直さない。**覚え直すと、追う相手を見失う**
      return
    }
    見ていた会話.current = 会話
    set状況(null)
  }, [会話, すり替わった])

  useEffect(() => {
    if (!すり替わった || いまの席 === null) {
      return
    }
    const 追う先 = 見ていた会話.current
    /*
      **見つかるまで探し続ける。** 元の会話が席を持つのは呼び戻しが終わってからで、
      そこまでに claude の起動を含む時間がかかる（設計§3-5 の待ち②は 180 秒）。

      **配信の購読では拾いきれない。** 席の `claude_session_id` が決まるのは
      「カードが増えた」のではなく「そのカードの属性が変わった」ときなので、
      構造の通知（`useProjectGroups` など）には乗らない（`stores/sessions.ts` の
      `structureChanged` は新設・枠の移動・並びの変化でしか立たない）。**その1点の
      ために店の通知を増やすより、探す側が数えるほうが波及が小さい。**
    */
    const 探す = () =>
      getSessions().find(
        (meta) =>
          meta.card_id !== いまの席 && meta.claude_session_id === 追う先,
      )
    const 当たり = 探す()
    if (当たり) {
      set状況({ kind: 'found', card: 当たり.card_id })
      return
    }
    set状況({ kind: 'searching' })
    const 期限 = Date.now() + 追う上限
    const 時計 = setInterval(() => {
      const 見つけた = 探す()
      if (見つけた) {
        clearInterval(時計)
        set状況({ kind: 'found', card: 見つけた.card_id })
        return
      }
      if (Date.now() > 期限) {
        // **諦めても飛ばさない。** 行き先が無いまま動かすと、どこへ行ったか分からなくなる
        clearInterval(時計)
        set状況({ kind: 'lost' })
      }
    }, 探す間隔)
    return () => clearInterval(時計)
  }, [すり替わった, いまの席])

  useEffect(() => {
    if (状況?.kind !== 'found') {
      return
    }
    /*
      **一言出してから移る**（`ServerChangedBanner` と同じ作法・設計§18）。無言で
      画面が入れ替わると、押していない人には故障に見える。**承認は求めない**——
      待つのは読ませるためだけである。
    */
    const 時計 = setTimeout(
      () => navigate(sessionPath(状況.card)),
      読み直すまでの間,
    )
    return () => clearTimeout(時計)
  }, [状況, navigate])

  return 状況
}

/** 見ていた会話が移ったことを知らせる帯。 */
function ConversationMovedBanner({ state }: { state: 追跡の状況 }) {
  const navigate = useNavigate()
  return (
    <div
      data-testid="conversation-moved-banner"
      data-state={state.kind}
      className="flex items-center justify-between gap-4 rounded-md border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-sm"
    >
      <span>
        この席は枝分かれしました。
        <span className="text-muted-foreground ml-2 text-xs">
          {/*
            **「してください」と言わない。** 頼んでいないのに勝手に移るので、
            指示の形にすると嘘になる（`ServerChangedBanner` と同じ理由）
          */}
          {state.kind === 'found'
            ? '見ていた会話の席へ移ります'
            : state.kind === 'searching'
              ? '見ていた会話が別の席で立つのを待っています'
              : '見ていた会話の席が見つかりません（この席は枝のほうです）'}
        </span>
      </span>
      {state.kind === 'found' && (
        <Button size="sm" onClick={() => navigate(sessionPath(state.card))}>
          いま移る
        </Button>
      )}
    </div>
  )
}

function NotFoundPage() {
  return <NotFound message="そのURLの画面はありません" />
}

function Waiting({ message }: { message: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3">
      <p
        data-testid="session-waiting"
        role="status"
        aria-live="polite"
        className="text-muted-foreground text-sm"
      >
        {message}…
      </p>
    </div>
  )
}

function NotFound({ message }: { message: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3">
      <p data-testid="not-found" className="text-muted-foreground text-sm">
        {message}
      </p>
      <Link to={HOME} className="text-primary text-sm underline">
        一覧へ戻る
      </Link>
    </div>
  )
}

export default App
