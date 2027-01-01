/**
 * サーバ（Rust）とやり取りする JSON メッセージの型（設計§4）。
 *
 * Rust 側の `crates/protocol/src/ws.rs` と手で対応させている。ズレると実行するまで
 * 気づけないので、両側に「同じ JSON 文字列になること」を確かめるテストを置いてある
 * （web は `protocol.test.ts`、Rust は `ws.rs` の `種別名はスネークケースのtフィールドで表現される`）。
 */

import type { CSSProperties } from 'react'

/** ダッシュボード内で不変のセッションカードID（UUID の文字列表現）。 */
export type CardId = string

/** 一覧の小窓に出す状態（設計§5）。 */
export type SessionStatus =
  | { kind: 'starting' }
  | { kind: 'working' }
  | { kind: 'waiting_permission' }
  /** メインは手を止めたが、サブエージェントがまだ走っている（設計§14） */
  | { kind: 'waiting_subagents' }
  | { kind: 'waiting_input' }
  | { kind: 'stalled' }
  | { kind: 'ended'; ok: boolean }
  | { kind: 'unknown' }

/**
 * セッションの権限モード（`--permission-mode` の値）。
 *
 * Rust 側 `PermissionMode` と同じく**ただの文字列**。CLI がモードを増やしても
 * 古い画面が落ちないよう、union 型にはしない。知らない値はそのまま表示する。
 *
 * 運ばれてくるのは常に**正規値**（「毎回確認する」モードは `manual` ではなく
 * `default`）。寄せるのはサーバ側の仕事なので、ここでは変換しない。
 */
export type PermissionMode = string

/**
 * セッションが使っている LLM モデル。
 *
 * Rust 側 `ModelId` と同じく**ただの文字列**。理由は `PermissionMode` と同じだが、
 * モデルは権限モードよりずっと頻繁に増えるので、union 型にしない判断はより強く効く。
 *
 * # 2つの顔があることに注意
 *
 * | 出どころ | 例 | どこで使うか |
 * |---|---|---|
 * | 切り替え先として選ぶ**別名** | `opus` / `sonnet` / `default` | `set_model` で送る |
 * | CLI が名乗る**フルID** | `claude-opus-5` | いま動いているモデルとして受け取る |
 *
 * 別名を送ってもフルIDが返るので、**送った値と返る値は一致しない**。
 * 「いま何で動いているか」の正は常に CLI 側にある。
 */
export type ModelId = string

/** 一覧の小窓1枚分の情報。 */
export interface SessionMeta {
  card_id: CardId
  /** 作業ディレクトリの絶対パス。一覧のグループ化キーになる */
  project: string
  claude_session_id: string | null
  /**
   * **`--resume` で頼んだ会話のID。** 起こすときに入り、二度と変わらない。
   *
   * 上の `claude_session_id` は**いま動いている会話**で、CLI が名乗るたびに
   * 張り替わる。**張り替えたあと頼んだIDがどこにも残らないと、元の会話が
   * 呼び戻しの一覧から消える**——記録の1割がこの形で壊れていた。
   *
   * `null` は「引き継ぎで始めていない」。画面はいま直接使わないが、
   * **線を渡る形を Rust 側と揃えておく**（片方だけ直すと静かにずれる）。
   */
  resumed_from: string | null
  /**
   * いまの権限モード。`null` は「まだ分からない」。
   *
   * 空欄にせず「不明」と出せるようにするための `null`（`hooks_seen` と同じ理由）。
   */
  permission_mode: PermissionMode | null
  /**
   * CLI が名乗った、いま動いているモデルのフルID。`null` は「まだ名乗っていない」。
   *
   * 「モデルが無い」ではない点に注意。注入した `statusLine` が最初の値を送ってくる
   * までは必ずここから始まる。
   */
  model: ModelId | null
  /**
   * 画面に出すモデルの名前（`Opus 5` など）。
   *
   * `model` と2つ持つのは、**版番号をこちらで管理しないため**。別名がどの版に解決
   * されるかはプロバイダによって違うので、こちらの表には書けない。CLI がくれる
   * `display_name` をそのまま出す。
   */
  model_label: string | null
  /**
   * 切替を要求したが、まだ CLI が名乗り直していない値（楽観更新）。
   *
   * `statusLine` はモデル変更では走らないので、送った直後は確定値が古いままになる。
   * その間の「押した手応え」を返すための推測値なので、**確定値とは別に持ち、画面でも
   * 見分けが付くようにする**。
   */
  model_requested: ModelId | null
  status: SessionStatus
  /** ダッシュボードごと止まったカードが、直前にしていたこと。このとき `status` は `ended` で届く */
  stopped_from?: SessionStatus | null
  subagent_active: number
  last_activity_at: number
  last_assistant_message: string | null
  created_at: number
  /**
   * フックを1件でも受け取ったか（設計§11 の「フック未受信」警告）。
   *
   * `unknown` には「フックが来ない」以外の理由もありうるので、*なぜ* 判断できないのかを
   * 画面に出すにはこの印が要る。
   */
  hooks_seen: boolean
  /**
   * どの PC のセッションか。**ローカルモードは `null`**。
   *
   * 一覧に PC 名バッジを出すための材料。名前ではなく ID を運ぶのは、PC の名前が
   * 後から変わりうるため。
   */
  agent_id: string | null
  /**
   * その PC といま繋がっているか。
   *
   * `status` を上書きするのではなく、**その鮮度**を表す。切断中は最後に知っていた
   * 状態のまま「接続断」を重ねて出す（「作業中（接続断）」と見える）。
   *
   * ローカルモードでも `false` になることがある。DB が真実になったので、
   * **再起動前のカードが記録として戻ってくる**（PTY は道連れで死んでいる）。
   */
  agent_connected: boolean
  /** 帰属アカウント名（表示用）。ローカルモードは `null` */
  account: string | null
  /**
   * `.agent-dashboard.toml` がこのセッションについて名乗ったアカウント名（設計§8-5）。
   *
   * `account`（サーバが決めた帰属）とは別物で、こちらは**セッションホストの申告**。
   * セルフホストでは食い違っても帰属は動かない（持っていない権限は名乗れない）。
   * ローカルモードには認証が無いので、一覧の絞り込みとしてだけ使う。
   */
  toml_account: string | null
  /**
   * CLI が付けたセッションの名前（`--resume` の一覧に出るもの）。
   *
   * `null` は「まだ付いていない」。名前は**最初のターンのあとに付く**ので、
   * 起こした直後は必ずここから始まる。長さの上限は運ぶ側では置いていないので、
   * **切るのは画面の仕事**。
   */
  session_title: string | null
  /**
   * **その枠の中での**カードの並び（並べ替え設計§9-2）。小さいほうが先。
   *
   * 枠をまたぐと同じ番号が何度も出てくる（枠の中で閉じているため）。サーバが返す
   * 平らな一覧をそのまま枠ごとにまとめ直すと、枠の中の相対順がこの値で決まる。
   */
  position: number
  /**
   * **利用者が付けた名前**（名前付け設計§4）。`null` は「まだ付けていない」。
   *
   * CLI が付ける `session_title` とは**別物**である。あちらは履歴に書かれた
   * `ai-title` を運んでいるだけで、パーサが読むたびに上書きされる。同じ欄へ載せると
   * **名前を付けた直後に CLI の名前へ潰される**ので、記録の側でも別の表に置いてある。
   *
   * 紐づくのは**カードではなく CLI セッション**なので、`--resume` で乗り換えると
   * 乗り換え先の名前が出る。長さの上限（200文字）は**保存側が断る**ので、
   * 切るのは画面の仕事。
   */
  nickname: string | null
  /**
   * **どの会話から分かれたか**（ブランチ設計§5-1）。`null` は「枝ではない」。
   *
   * 印が付くのは**カードではなく会話**なので、`--resume` で乗り換えても消えない。
   * 画面はこれを見て札を出す——**名前で見分けさせない**（名前は利用者のもので、
   * 機械が書き換えてはいけない）。
   */
  branched_from: string | null
  /**
   * **コンテキストウィンドウの使い具合**（コンテキスト残量設計§5）。
   *
   * `null` は「**まだ分からない**」であって 0% ではない。起動直後（最初の API 応答の
   * 前）と `/compact` の直後は、実測するとどちらも同じ形で割合が届かない。
   * **ここを 0% と同じに描くと、起こした直後のカードが「空っぽ」に見える。**
   *
   * `?`（省略可）ではなく `| null` なのは、Rust 側が `Option` を `null` として
   * 出すからである。`?` にすると「欄が無い」と「値が無い」が型の上で混ざる。
   */
  context_usage: ContextUsage | null
  /**
   * **その PC の使用上限**（`/status` の横棒グラフ。status 設計§5）。
   *
   * `null` は「**その PC でセッションが1本も走っていない**」。
   * `context_usage` の `null`（まだ分からない）**とは意味が違う**——あちらは走っていても
   * API を叩く前は空だが、こちらは走っていれば最初から値がある【実測 2026-09-13】。
   *
   * **セッションの状態ではなく PC の状態である。** 同じ PC のどのカードから届いても
   * 値は同じなので、**カードごとに並べて出すと同じ数字が画面に何枚も出る**。
   */
  rate_limits: RateLimits | null
  /**
   * **そのセッションが使った費用と手間**（`/status` の Session 欄。status 設計§5）。
   *
   * `rate_limits` と**同じ payload から届くが、属する相手が違う**——あちらは PC、
   * こちらはセッションである。出す場所も違う。
   *
   * 費用は**クライアント側が定価から計算した近似**で、公式が「実際の請求と異なりうる」と
   * 明記している。**画面に出すときは断りを一緒に出すこと。**
   */
  cost: SessionCost | null
  /**
   * **そのセッションのいまのエフォート**（`low`・`medium`・`high`・`xhigh`・`max`。
   * [`EFFORT_LEVELS`]）。
   *
   * `null` は「まだ分からない」と「そのモデルがエフォートを受け付けない」の**両方**
   * ——`statusLine` は受け付けないモデルでは欄ごと送ってこないので、区別がつかない。
   * 画面はどちらも無効の「—」で出す。
   *
   * **`?` を付けている**のは、古いサーバがこの欄ごと送ってこないため（開きっぱなしの
   * タブと古いサーバの組み合わせ）。読む側は `undefined` を `null` と同じに扱う。
   */
  effort?: string | null
  /**
   * **いま答えを待っている1件**（構造化ビューの操作の強化 設計§2-2）。選択式の質問・権限確認・
   * プラン承認のどれか。`null` と欄が無いのは**同じ意味**で「待っているものは無い」。
   *
   * サーバは DB へ書かない（再起動で消えてよい）。新しく繋いだ画面には `session_upsert` のこの欄で
   * 現状が届き、出入りは軽い便 `prompt` が運ぶ。**欄ごと省かれることがある**ので `?` を付けて
   * いる（`effort` と同じ理由。読む側は `undefined` を `null` と同じに扱う）。
   */
  pending_prompt?: PendingPrompt | null
  /**
   * **質問・許可・計画の確認のどれにも当たらない、ターミナルの選択ダイアログ**
   * （操作の強化 設計§4-5）。画面の末尾の文字をそのまま運ぶ安全網で、`pending_prompt` が無く、
   * 巻き戻しの実行中でもないときだけ届く。`null` と欄が無いのは同じ意味（待っているものは無い）。
   *
   * **`pending_prompt` と同じ理由で `?` を付ける**（欄ごと省かれる・古いサーバとの組み合わせ）。
   */
  screen_relay?: ScreenRelay | null
}

/**
 * 画面の中継（操作の強化 設計§4-5）。TUI に出ている選択のダイアログを、**画面の文字のまま**見せる。
 *
 * 文字が合ったことを許可の根拠にしない——利用者が自分の目で読んでキーを押すための安全網である。
 */
export type RelayKeyName =
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'tab'
  | 'enter'
  | 'esc'
  | '1'
  | '2'
  | '3'
  | '4'
  | '5'
  | '6'
  | '7'
  | '8'
  | '9'
  | 'space'
  | 'backspace'
  | 'delete'
  | 'shift+tab'
  | 'home'
  | 'end'
  | 'pageup'
  | 'pagedown'
  | `ctrl+${string}`
  | `text:${string}`
  | `pick@${number}:${string}`
  | `decide@${number}:${string}`
  | `toggle@${number}:${string}`
  | `stop@${number}:${string}`
  | `session@${number}:${string}`

export interface RelaySpan {
  t: string
  fg?: string
  bg?: string
  b?: boolean
  d?: boolean
  i?: boolean
  u?: boolean
  v?: boolean
}

export interface ScreenRelay {
  /** ダイアログの範囲（古いセッションホストは画面の末尾24行）。折り返しはサーバが済ませた形のまま */
  text: string
  rev?: number | null
  styled?: RelaySpan[][] | null
  /** ミリ秒（他の時刻欄と同じ単位） */
  requested_at: number
  /**
   * ダイアログが画面から消えたのを最初に見た印。消えたと決めるまでの間、画面に残して配り直す。
   * この間はキーを押せない見た目にする（押したキーが次の画面〈入力欄など〉へ入らないように）
   */
  fading?: boolean
  decides?: boolean
}

/**
 * 巻き戻しの操作（操作の強化 設計§4-4）。TUI の選択肢の並びとは別に、**意味で持つ**。
 *
 * | 値 | TUI の選択肢 |
 * |---|---|
 * | `restore_both` | Restore code and conversation |
 * | `restore_conversation` | Restore conversation |
 * | `restore_code` | Restore code |
 * | `summarize_from` | Summarize from here |
 * | `summarize_up_to` | Summarize up to here |
 */
export type RewindAction =
  | 'restore_both'
  | 'restore_conversation'
  | 'restore_code'
  | 'summarize_from'
  | 'summarize_up_to'

/**
 * 巻き戻す先の発言。**TUI の発言の一覧と、画面の履歴を突き合わせるための2つの手がかり**。
 *
 * `nth_from_latest` は TUI の一覧の最新を 0 とした順番（古い PC だけがこれで動く）、`text_head` は
 * 本文の先頭 60 文字まで。サーバは `same_text_after` が付いていれば番号を見ず、本文で探す。
 */
export interface RewindTarget {
  nth_from_latest: number
  text_head: string
  /**
   * 同じ枝で、この発言より後ろにある、同じ本文の先頭（`text_head`）の人の発言の数。付けると、
   * サーバは `nth_from_latest` を見ずに、一覧を最新の側から1行ずつ読んで本文で探す
   * （`/model` のようなコマンドの行が一覧に挟まっても、別の発言を巻き戻さない）。
   */
  same_text_after?: number
}

/** 巻き戻しの結果（操作の強化 設計§4-4）。 */
export interface RewindOutcome {
  ok: boolean
  /** 利用者向けの短い説明。そのまま出す */
  message: string
  /** 入力欄へ戻る本文。無ければ `null` */
  restored_text: string | null
  /** 想定と違う画面で**確定せずに止めた**とき、止めた画面の末尾。無ければ `null` */
  stopped_screen: string | null
}

/**
 * 答えを待っているものの種類（設計§2-1）。サーバが `tool_name` から決める：
 * `AskUserQuestion` → `question`、`ExitPlanMode` → `plan`、それ以外 → `permission`。
 */
export type PromptKind = 'question' | 'permission' | 'plan'

/**
 * 答えを待っている1件（設計§2-1）。フックが受け取った入力をほぼそのまま運ぶ。
 *
 * `tool_input` と `suggestions` の中身は**道具ごとに違い、Claude Code の版でも変わる**ので、
 * 型を決め打たない。読む側（`components/PromptDock/promptModel.ts`）が1か所で、知らない形でも
 * 落ちずに読む。
 */
export interface PendingPrompt {
  /** フックの1回ごとに採番。**答えにこれを添える**（古い画面の答えで別の確認を許可しないため） */
  request_id: string
  kind: PromptKind
  tool_name: string
  tool_input: unknown
  /** フックの `permission_suggestions` の要素そのまま。無ければ空の配列 */
  suggestions: unknown[]
  /** フックが名乗った権限モードのまま。無ければ欄ごと省かれる */
  permission_mode?: string
  /** ミリ秒（他の時刻欄と同じ単位） */
  requested_at: number
  agent_type?: string
  subagent?: boolean
  waiting?: number
  notice?: { reason?: string[]; auto_deny_at?: number }
}

/** 質問1つへの答え。`values` が複数なら複数選択、自由入力は書いた文を1つだけ入れる。 */
export interface QuestionAnswer {
  question: string
  values: string[]
}

/**
 * 画面からサーバへ返す答え（設計§2-3）。`kind` で見分ける。
 *
 * | `kind` | 意味 |
 * |---|---|
 * | `question` | 質問ごとの答え |
 * | `allow` | 許可。`suggestion` があれば `suggestions[n]` つきで許可（このセッションの間など） |
 * | `deny` | 拒否。`message` は Claude へそのまま届く |
 * | `plan_approve` | プランの承認。`auto`＝自動で進める、`manual`＝1つずつ確認 |
 * | `plan_revise` | 計画の直しの依頼 |
 */
export type PromptAnswer =
  | { kind: 'question'; answers: QuestionAnswer[] }
  | { kind: 'allow'; suggestion: number | null }
  | { kind: 'deny'; message: string | null; interrupt: boolean }
  | { kind: 'plan_approve'; mode: 'auto' | 'manual' }
  | { kind: 'plan_revise'; message: string }

/**
 * エフォートとして受け付ける5つの段階（`/effort` の引数。弱い順）。
 *
 * **Rust 側の `protocol::EFFORT_LEVELS` と同じ並びに保つ**（`protocol.test.ts` が双子の
 * 並びを固定している）。`ultracode` は含めない——`statusLine` は `xhigh` として出す。
 */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type EffortLevel = (typeof EFFORT_LEVELS)[number]

/**
 * コンテキストウィンドウの使い具合（コンテキスト残量設計§5）。
 *
 * 注入した `statusLine` が既定3秒ごとに寄越す `context_window` を、画面に出す形だけ
 * 抜き出したもの。**新しいデータ源ではない**——いままで読まずに捨てていた欄である。
 */
export interface ContextUsage {
  /**
   * CLI が出した使用率（整数パーセント）。**主に出すのはこちら**。
   *
   * **自分で割り直さないこと。** 分子と分母は両方届くので割ろうと思えば割れるが、
   * 丸めているのは CLI 側で（実測では小数が1件も来ない）、こちらで割り直すと
   * **丸めが二重になり `/context` の表示と1ずれる**。利用者が確かめるのは
   * 「`/context` の数字と一致するか」なので、ここがそのまま合否になる。
   */
  used_percentage: number
  /** いまコンテキストに入っている入力トークン数（`241.5k / 1m` の左側） */
  total_input_tokens: number
  /** モデルの最大コンテキストウィンドウ（`241.5k / 1m` の右側）。**割合の分母ではない** */
  context_window_size: number
}

/**
 * 使用上限の窓1つ（`five_hour` ／ `seven_day` など。status 設計§5）。
 */
export interface RateLimitWindow {
  /**
   * CLI が名乗る窓の名前。**そのまま持つ。**
   *
   * **既知の2つに決め打ちしないこと。** 公式は `spend_limit` も挙げており、届くかどうかは
   * 版ではなく構成で決まるとみられる——**いま2本しか来ないことと、2本前提で作ってよい
   * ことは別である**【実測 2026-09-13】。
   */
  name: string
  /** その窓を何%使ったか（整数パーセント） */
  used_percentage: number
  /**
   * その窓がリセットされる時刻（**Unix エポック秒**）。
   *
   * **ミリ秒ではない。** 他の時刻欄（`last_activity_at` など）はミリ秒なので、
   * `new Date()` へ直に渡すと1970年になる。
   */
  resets_at: number
}

/**
 * **その PC の**使用上限（status 設計§5）。
 */
export interface RateLimits {
  /** 窓の並び。**本数を固定しない**（`RateLimitWindow.name` の注） */
  windows: RateLimitWindow[]
}

/**
 * そのセッションが使った費用と手間（status 設計§5）。
 */
export interface SessionCost {
  /**
   * 合計費用。**セント単位の整数**である（ドルではない）。
   *
   * Rust 側がセントで持つのは、`SessionMeta` が `Eq` を導出しており小数を入れられない
   * ことと、**毎ターン動く小数をそのまま関門の鍵にすると関門が素通しになる**ため。
   * 画面へ出すときは100で割る。
   */
  total_cost_cents: number
  /** API を待っていた時間（ミリ秒） */
  total_api_duration_ms: number
  /** 始めてからの実時間（ミリ秒） */
  total_duration_ms: number
  /** 足した行数 */
  total_lines_added: number
  /** 消した行数 */
  total_lines_removed: number
}

/**
 * 過去のセッション1本（名前付け設計§6-2）。`GET /api/sessions/past` が返す行。
 *
 * **カードではなく CLI セッションを表す**ので `card_id` を持たない——同じセッションを
 * 指すカードが複数あることがあり（乗り換えの履歴）、どれを代表にするかは意味を持たない。
 */
export interface PastSession {
  /** 呼び戻す先。**これが一覧の同一性**（同じIDの行は1つに畳んである） */
  claude_session_id: string
  /** 利用者が付けた名前。`null` は付けていない */
  nickname: string | null
  /** CLI が付けた名前。名前が無いときに薄く出す側 */
  session_title: string | null
  /** 作業ディレクトリ。**起こすときはサーバが記録から引く**ので、ブラウザは運ばない */
  project: string
  /** どの PC のものか。ローカルモードは `null` */
  agent_id: string | null
  /** 記録に残っている権限モード。**画面が既定として使うだけ**で、選び直せる */
  permission_mode: PermissionMode | null
  last_activity_at: number
  /**
   * 履歴が実在するか（設計§8-5）。
   *
   * | 値 | 意味 | 押せるか |
   * |---|---|---|
   * | `true` | 確かめて在った | 押せる |
   * | `null` | **確かめていない**（PC が繋がっていない・版が古い・時間切れ） | **押せる** |
   * | `false` | **確かめて無かった**（履歴が消えている） | **押せない** |
   *
   * **`null` を `false` と混同しないこと。** 前者は「聞けなかっただけで在るかも
   * しれない」なので選べる形で残す（外出先から復旧するのがこの機能の目的である）。
   *
   * # `false` が来るようになった（2026-09-10）
   *
   * かつてはサーバが一覧から外していた。**外していた理由は押させないためである**
   * ——消えたIDへの `--resume` は製品の中では「正常終了」に見えるので（設計§8-2）、
   * 押した結果が「静かに終わったカードが1枚増える」になる。
   *
   * **しかし外すと、利用者からは見失ったのと区別が付かない。** そこで
   * **「出すが押させない」**に変えた。**選べない項目として描くこと。**
   */
  exists: boolean | null
}

/**
 * 利用者が付けた名前の長さの上限（名前付け設計§10）。
 *
 * **Rust 側（`protocol::NICKNAME_MAX_CHARS`）と同じ値にすること。** 画面はここで
 * 打てる長さを止めるだけで、**断るのは保存側**——画面だけで止めても CLI から入る。
 *
 * 200 の根拠：カードは幅 294px・両側の余白 12px・字 12px なので、日本語で約22文字、
 * 英数字で約40文字で「…」に切れる。その9倍ほどにあたる。
 */
export const NICKNAME_MAX_CHARS = 200

/** JSONL レコードの `uuid` に対応するノードID。 */
export type NodeId = string

/**
 * 断りが**何をしようとして出たか**（細かい修正 設計§7-2）。
 *
 * **エラーの原因ではなく、呼び出し側の操作で割る。** 解消の判定が「次に同じ操作が
 * 通ったか」になるためで、原因で割ると**同じ原因の別操作**まで一緒に消える。
 *
 * `not_found` だけは操作ではない——持ち主とカードの存在を確かめる関門は**どの操作より
 * 前**にあり、そこで断ったときにはまだ操作が決まっていない。
 *
 * **古いサーバは欄を持たない**ので、欠けていたら `other` として扱う。
 */
export type ErrorKind =
  | 'permission_mode'
  | 'model'
  | 'effort'
  | 'revive'
  | 'nickname'
  | 'kill'
  | 'archive'
  | 'sub_pty'
  | 'sub_transcript'
  | 'send_input'
  | 'branch'
  | 'not_found'
  | 'other'

/** ツールコールの完了状態。 */
export type ToolStatus = 'pending' | 'ok' | 'error'

export interface SubagentProgress {
  outcome: 'running' | 'completed' | 'failed' | 'cancelled' | 'stopped' | 'unknown'
  started_at: number
  last_at: number
  tool_count: number
  model?: ModelId
  effort?: string
}

/** この PC から送った画像。記録には番号しか載らないので、置き場所は送った側が付ける */
export interface QueuedImage {
  path: string
  number?: number
}

/** 親のツールコールにぶら下がるサブエージェントの参照情報。 */
export interface SubagentRef {
  agent_type: string
  /** `<セッションID>/subagents/agent-*.jsonl` へのパス */
  transcript_path: string
  spawn_depth: number
}

/**
 * その発言を**誰が入れたか**（`人が打っていないものを、人の発言として出さない` 設計§1）。
 *
 * Rust 側 `crates/protocol/src/lib.rs` の `MessageOrigin` と対応する。**型はどちらも
 * 手書き**なので、片方だけ直すと「繋がるのに見分けだけ効かない」形で静かに壊れる。
 *
 * `unmarked` は「記録が何も名乗っていない」で、**人の側**として出す（設計§1-3）。
 */
export type MessageOrigin =
  | { kind: 'unmarked' }
  | { kind: 'human' }
  | { kind: 'peer'; name: string | null }
  | { kind: 'task_notification' }
  | { kind: 'injected' }
  | { kind: 'compact_summary' }
  | { kind: 'sdk' }
  | { kind: 'subagent_prompt' }
  | { kind: 'interrupted' }
  /** 記録は名乗ったが、こちらが知らない名前。**丸めずに名前のまま出す**（設計§2-3） */
  | { kind: 'other'; name: string }

/** スラッシュコマンドとして打たれた発言（設計§3）。 */
export type SlashCommand = {
  /** 打ったままの形（`/名前` または `/名前 引数`）。**生のタグは入らない** */
  typed: string
  /**
   * 展開後の中身。
   *
   * **無いほうが多数派である**（実測でコマンド本体の34%にしか展開が無い。設計§3-4）。
   * 無いときは**トグルを出さない**——開いても何も無いトグルを作らない。
   */
  expansion?: string | null
}

/**
 * 構造化ビューの1ノード（設計§3）。
 *
 * Rust 側 `crates/protocol/src/lib.rs` の `Node` と対応する。`#[serde(tag = "kind")]`
 * なので、状態（`SessionStatus`）と同じ判別共用体の形で届く。
 */
export type Node =
  | {
      kind: 'user_message'
      text: string
      /**
       * 誰が入れたか（`人が打っていないものを、人の発言として出さない` 設計§1）。
       *
       * **欄が来ないことがありうる。** 古いサーバに新しい画面が繋がる形が実在する
       * （`version restart` で版を戻したとき）。実行時の検証は無いので、
       * **既定への倒し込みは `messageOrigin()` 1か所に閉じる**（設計§2-5）。
       */
      origin?: MessageOrigin
      /** スラッシュコマンドとして打たれたときの、打った形と展開後の中身（設計§3） */
      command?: SlashCommand | null
      /**
       * **読まれる前に取り消されたか**（設計§15）。送ったが、アシスタントが返し始める
       * 前に人が止めた発言である。**判定はパーサ側**——合図（`interruptedMessageId` の
       * 有無）はレコードにしか無く、画面の木からは辿れない。
       */
      cancelled?: boolean
      supersedes?: NodeId | null
      /** 端末の「!」の出力の原文。画面が作る印で、在るときは本文を機械の包みとして読まない */
      printed?: string
    }
  /**
   * アシスタントの本文。`error` は**記録が自分で名乗った印**（`isApiErrorMessage`）だけ
   * が立つ（設計§14）。**字面で見分けない**——`No response requested.` のような
   * エラーでない短い返事が、画面上まったく同じ姿で並ぶ。
   *
   * **欄が来ないことがありうる**（この欄を知らない版のサーバに繋いだとき）。読むのは
   * `lib/machineMessage.ts` の純関数1か所に閉じ、部品の側で `??` を書かない。
   */
  | { kind: 'assistant_text'; text: string; error?: boolean }
  | { kind: 'thinking'; text: string }
  | {
      kind: 'tool_call'
      name: string
      input: unknown
      result: unknown | null
      status: ToolStatus
      subagent: SubagentRef | null
    }
  | { kind: 'subagent'; agent_type: string; spawn_depth: number; progress?: SubagentProgress | null }
  /**
   * 送った画像（画像添付 設計§10-1）。
   *
   * **画像そのものは載らない。** 載るのは置き場所・媒体型・元の名前だけで、
   * 絵は履歴を開いたときに生ファイルの口から取り返す（§10-3）。base64 を
   * ここへ載せると、履歴を1画面ぶん配るたびに画像が丸ごと線に乗る。
   *
   * `path` が `null` になることがある。claude がクリップボードから直に受けた
   * 画像には**ディスク上の置き場所が無い**ためで、そのときは
   * **絵は出せないが「画像があった」ことは出せる**（§21 読み替え1）。
   */
  | {
      kind: 'image'
      path: string | null
      media_type: string | null
      /** 利用者が付けていた名前。ディスク上の採番した名前とは別物（§5） */
      file_name: string | null
      number?: number | null
    }
  /**
   * 待ち行列に入ったが、まだ読まれていない指示
   * （作業中に送った追加メッセージ 設計§3-1）。
   *
   * **これは「まだ読まれていない利用者の発言」として出す**（設計§7-1・2026-09-05）。
   * 器は `user_message` と同じ右寄せの吹き出しで、畳み方もしきい値も同じものを通す。
   * **待ちであることは、地の色を青から灰色側へ寄せることだけで言う**（§7-2）。
   *
   * **記録は誰が書いたかを名乗っていない**（§1-2）ので、厳密には「人が打ったもの」
   * とは限らない。それでも同じ器へ入れるのは、**読まれれば同じ文が `user` として
   * 出てくる**ためで、器を変えると読まれた瞬間に別物が現れたように見える。
   * 出どころの名乗りは姉妹イシューの持ち分で、面が重なることは設計§7-8 にある。
   *
   * **並びの上でも特別扱いする**（§7-5）。待っているあいだは**常にいちばん下**へ
   * まとめて置き、あとから来たエージェントの発言はその上へ割り込む。
   *
   * `taken` が立ったら**行にしない**（設計§4）。単一ノードを消す経路がどこにも
   * 無いので、消す代わりに畳む。**そのとき最下部固定からも同時に外れる**ので、
   * 「読まれたら自然な位置へ戻る」は書かなくても成り立つ。
   */
  | { kind: 'queued_message'; text: string; taken: boolean; ended?: 'read' | 'withdrawn'; images?: QueuedImage[] }
  /** 寛容パースの受け皿。知らない構造でも情報を落とさずに運ばれてくる */
  | { kind: 'unknown'; record_type: string; raw: unknown }

/** スレッディング層が組み立てるツリーの1ノード。 */
export interface TreeNode {
  id: NodeId
  parent: NodeId | null
  node: Node
  ts: number
  /**
   * 何本目の会話の枝に属するか（0 始まり）。
   *
   * `/rewind` は JSONL を物理的に巻き戻さず、同じファイルの末尾に2つ目の根として
   * 追記する（設計§16）。巻き戻して捨てたはずのやりとりを畳むための番号。
   */
  branch: number
}

/** ターミナルのフロー制御の指示（設計§10）。 */
export type FlowState = 'pause' | 'resume'

/** ブラウザ → サーバ。 */
export type ClientMessage =
  | { t: 'sub_pty'; card_id: CardId; cols: number; rows: number }
  | { t: 'unsub_pty'; card_id: CardId }
  /**
   * `permission_mode` が null のときは CLI に何も渡さない（利用者の既定を尊重する）。
   *
   * `agent_id` はどの PC で起こすか。**ローカルモードと、繋がっているのが1台のときは
   * `null`**（選ぶ余地が無いので画面にも出さない）。複数台が繋がっているのに null で
   * 送ると、サーバは黙って1台目へ送らずに断る。
   */
  | {
      t: 'spawn'
      cwd: string
      permission_mode: PermissionMode | null
      agent_id?: string | null
    }
  | { t: 'set_permission_mode'; card_id: CardId; mode: PermissionMode }
  /** 運ぶのは切り替え先の**別名**（`opus` など）。CLI が名乗り返すフルIDとは別物 */
  | { t: 'set_model'; card_id: CardId; model: ModelId }
  /**
   * エフォートを切り替える（このセッションの間だけ。設定ファイルは書き換わらない）。
   * 運ぶのは [`EFFORT_LEVELS`] のどれか。**検査は受け取る側（セッションホスト）が持つ**
   */
  | { t: 'set_effort'; card_id: CardId; level: string }
  | { t: 'resize'; card_id: CardId; cols: number; rows: number }
  | { t: 'pty_flow'; card_id: CardId; state: FlowState }
  /**
   * 抜け殻のカードを、元の CLI セッションで起こし直す（復旧）。
   *
   * **運ぶのはカードIDだけ。** 作業ディレクトリ・権限モード・呼び戻し先はサーバ側の
   * 記録が持っている。ここに材料を載せると、画面が抱えている古い写しで起こし直す
   * 経路ができる。
   */
  /**
   * `op` は頼みの番号（実装レビュー第6回）。付けると、答えがこの番号を運んで返る
   * （`status.op`・`error.ops`）。**画面は付けない**——付けるのは答えを待つ CLI だけ
   */
  | { t: 'revive_session'; card_id: CardId; op?: string }
  /**
   * カードに付いている CLI セッションへ、利用者の名前を付ける（名前付け設計§5-1）。
   *
   * **運ぶのはカードIDだけ。** 宛先の CLI セッションはサーバが記録から引く——
   * ここに持たせると、画面が抱えている古い写しで別のセッションへ書ける。
   *
   * `nickname: null` は**消す**。キーごと省くと「触っていない」と区別が付かなくなるので、
   * 省かずに `null` を送る。
   */
  | { t: 'set_nickname'; card_id: CardId; nickname: string | null }
  /**
   * 過去の CLI セッションを指定して、新しいカードで起こす（名前付け設計§7-1）。
   *
   * **カードIDを持たない**（カードはまだ無い）。作業ディレクトリも運ばない——
   * サーバの記録が持っているので、ここに持たせると古い写しで起こす経路ができる。
   *
   * `agent_id` は `spawn` と同じ扱いで、**選択肢が無い場面ではキーごと省く**。
   */
  | {
      t: 'recall_session'
      claude_session_id: string
      permission_mode: PermissionMode | null
      agent_id?: string
    }
  /**
   * 会話を枝分かれさせ、元の会話を隣の席へ呼び戻す（ブランチ設計§2-1）。
   *
   * **運ぶのはカードIDだけ。** 元の会話のIDはサーバが記録から引く——利用者に
   * UUID を扱わせないことがこの機能の芯である。
   */
  | { t: 'branch_session'; card_id: CardId }
  /**
   * `op` は頼みの番号（寝ているカードばかりなのに、メモリ不足でセッションを起こせない 実装
   * レビュー第6回 Astra 1）。付けると、答えがこの番号を運んで返る（`status.op`・`error.ops`）。
   * **画面は付けない**——状態の変化を見ていれば足り、答えを待たない。付けるのは CLI だけ
   */
  | { t: 'kill'; card_id: CardId; op?: string }
  | { t: 'archive'; card_id: CardId }
  // 以下は初期実装でフェーズ3〜4に回した3つ。**いまは全部サーバ側も配線済み**
  | { t: 'sub_transcript'; card_id: CardId }
  | { t: 'unsub_transcript'; card_id: CardId }
  /**
   * 指示を1つ送る。
   *
   * `attachments` は**置き終わった添付の絶対パス**（画像添付 設計§6）。画像そのものは
   * 先に REST（`uploadAttachment`）で置いてあり、ここを通るのはその返事のパスだけ——
   * JSON へ生のバイト列を出すと base64 で 4/3 に膨らむ（§3-1）。
   *
   * 省いてよい（Rust 側が `#[serde(default)]` で受ける）。
   */
  | {
      t: 'send_input'
      card_id: CardId
      text: string
      attachments?: string[]
      attachments_at?: (number | null)[]
      /** 送信の番号。付けると、断り（`error.ops`）と成功（`input_sent`）がこの番号を運んで返る */
      op?: string
    }
  /**
   * その番号の送信をやめてほしい。返事は無い。端末へ書く前なら書かず、書いた後なら確定の
   * 押し直しをしない
   */
  | { t: 'cancel_input'; card_id: CardId; op: string }
  /**
   * メモ（メモ設計§12-1）。**宛先は引数であって、別の口ではない。**
   *
   * 全体宛てとセッション宛てで口を分けると、要件9（2つのメモを同じ部品・同じ口・
   * 同じ記録で作る／利用者の指定）が破れる。台帳に宛先ごとの口が並んでいないことが、
   * その検査そのものになっている。
   *
   * **カードIDを運ばない**ので、カード単位の門は効かない。絞り込みはサーバの記録層が
   * `account_id` で守る。
   */
  | { t: 'memo_list'; target: AnnotationTarget }
  | { t: 'memo_add'; target: AnnotationTarget; body: unknown }
  /** 宛先を運ばない——`id` が1件を指す。他人の `id` はサーバが弾く。 */
  | { t: 'memo_edit'; id: string; body: unknown }
  | { t: 'memo_check'; id: string; checked: boolean }
  /** チェックは「片付ける」であって「消す」ではないので、別の口にしてある。 */
  | { t: 'memo_remove'; id: string }
  /**
   * いま待っている質問・権限確認・プラン承認に答える（構造化ビューの操作の強化 設計§2-3）。
   *
   * **`request_id` を必ず添える。** 合わない・もう消えている答えは、サーバが捨てて `error` を返す。
   * 画面は答えを送ったあとも、`prompt` の便が `null` を運んでくるまで台を消さない。
   */
  | { t: 'answer_prompt'; card_id: CardId; request_id: string; answer: PromptAnswer; op?: string }
  /**
   * 画面の中継の台から押したキー。**押した画面が見ていた中継（`requested_at`）がまだ出ていて、
   * 画面にそのダイアログが残っているときだけ**端末へ届く。違えば送られず、`error` が返る
   */
  | { t: 'relay_key'; card_id: CardId; key: RelayKeyName; requested_at: number }
  /**
   * 会話・コードを、ある発言の時点へ巻き戻す／その点で要約する（操作の強化 設計§4-4）。
   *
   * **サーバが1キーごとに画面を確かめて実行する**ので、結果は `rewind_outcome` で返る。
   * 画面は送ったあと、その便が届くまで「巻き戻しています…」を出す。
   */
  | {
      t: 'rewind'
      card_id: CardId
      target: RewindTarget
      action: RewindAction
      /** この依頼を出した画面が振る印。結果と断りが運んで返す */
      op: string
    }

/** サーバ → ブラウザ。 */
export type ServerMessage =
  /** 接続直後の1通目。フロー制御のしきい値はサーバ設定なので受け取ってから使う */
  | { t: 'hello'; flow_high: number; flow_low: number }
  | { t: 'session_upsert'; session: SessionMeta }
  | { t: 'session_removed'; card_id: CardId }
  /**
   * `busy` はその知らせの性質（寝ているカードばかりなのに、メモリ不足でセッションを
   * 起こせない 設計§7-3）。`true`＝競合（待てば起きる）、`false`＝終わった断り、
   * 欠け＝判別できない（古い PC・起こし直し以外）。**サーバは欠けを書き出さない。**
   * 画面はいまこの欄を使わない（読むのはサーバの枝分かれ）
   */
  | {
      t: 'error'
      card_id: CardId | null
      message: string
      kind?: ErrorKind
      busy?: boolean
      /**
       * 起こし直しを取り下げた理由（実装レビュー第4回 Astra 1）。欠けは取り下げではないか
       * 判別できない。`unknown` はサーバが知らない綴りを受けて中継したもの。画面はいまこの欄を
       * 使わない（読むのは CLI の終了の待ち）
       */
      withdrawn?: 'kill' | 'removing' | 'remove' | 'unknown'
      /**
       * この断りが答えている頼みの番号（実装レビュー第6回 Astra 1・3）。複数ありうる（起こし直しは
       * 競合で断った頼みを先の起こし直しへ束ねる）。欠け＝どの頼みへの答えとも言えない。画面は
       * 送信の番号（`send_input.op`）が載っていたら、その送信の文と画像を入力欄へ戻す
       */
      ops?: string[]
    }
  // 以下は初期実装でフェーズ2〜5に回したもの。**いまは全部サーバ側も配線済み**
  | {
      t: 'status'
      card_id: CardId
      status: SessionStatus
      subagent_active: number
      last_activity_at: number
      /**
       * 頼みへの答えなら、その番号（実装レビュー第6回 Astra 1）。サーバが終了の頼みに答えるとき、
       * カードの記録のいまの状態に添えて配る。値は記録のいまの姿なので、画面はこの欄を見ずに
       * いつもどおり当ててよい
       */
      op?: string
    }
  /**
   * コンテキスト残量だけの差分更新（コンテキスト残量設計§2）。
   *
   * `status` と同じ「軽い便」で、記録を1行も書き換えずに配るための種別。
   * **`usage: null` は「まだ分からない」で 0% ではない**——`/compact` の直後に
   * ゲージが古い値のまま残らないよう、**消える向きも運ぶ**。
   *
   * 正本は `SessionMeta.context_usage`。これは一部だけ更新する近道である。
   */
  | { t: 'context_usage'; card_id: CardId; usage: ContextUsage | null }
  /**
   * エフォートだけの差分更新。`context_usage` と同じ「軽い便」で、記録を1行も書き換えずに配る。
   * **`effort: null` は「まだ分からない」か「受け付けないモデル」**——受け付けないモデルへ
   * 替わったときに古い段階が残らないよう、**消える向きも運ぶ**。
   *
   * 正本は `SessionMeta.effort`。これは一部だけ更新する近道である。
   */
  | { t: 'effort'; card_id: CardId; effort: string | null }
  /**
   * その PC の使用上限だけの差分更新（status 設計「便」）。
   *
   * `context_usage` と同じ「軽い便」だが、**`card_id` を持たない**——使用上限は
   * その PC に入っている claude ログインのもので、セッションの状態ではない。
   * 配られる先も**カードの購読者ではなくアカウント内の全ブラウザ**である。
   *
   * **`agent_id` が `null` のときは「この機械自身のもの」**（局所モードには PC の行が
   * 無い）。「値が無い」ではない。
   *
   * 正本は `SessionMeta.rate_limits`。これは一部だけ更新する近道である。
   */
  | { t: 'rate_limits'; agent_id: string | null; limits: RateLimits }
  /**
   * PC がサーバへ繋がった・切れたことの知らせ。
   *
   * `rate_limits` と同じく**カード宛ではなく、アカウント内の全ブラウザ宛**。ローカルモード
   * には PC の行が無いので一度も届かない。**受け取ったら、その行の `connected` を直したうえで
   * 設定を取り直す**（`stores/settings.ts` の `applyAgentPresence`）——`connected` だけでは
   * 足りず、繋ぎ直した PC の版や使える機能（`supports_revive`）も変わりうるため。
   */
  | { t: 'agent_presence'; agent_id: string; connected: boolean }
  /**
   * そのセッションの費用と手間だけの差分更新（status 設計「便」）。
   *
   * 上の `rate_limits` と**同じ payload から届くが、属する相手が違う**ので別の便に
   * してある。こちらはカード宛。
   *
   * 正本は `SessionMeta.cost`。
   */
  | { t: 'session_cost'; card_id: CardId; cost: SessionCost }
  | {
      t: 'transcript_append'
      card_id: CardId
      nodes: TreeNode[]
      snapshot?: boolean
      /** 1つの写しを分けて送るときの「続きがある」の印。無い便が来るまで溜める */
      more?: boolean
    }
  | { t: 'transcript_reset'; card_id: CardId; history_through_ms?: number }
  | { t: 'parser_status'; state: 'ok' | 'degraded'; detail: string | null }
  | { t: 'bus_status'; state: 'ok' | 'degraded'; detail: string | null }
  | { t: 'selfheal'; phase: SelfhealPhase; detail: string | null }
  | { t: 'project_upsert'; project: ProjectView }
  | { t: 'project_removed'; project_id: string }
  /**
   * グループの一覧を丸ごと。**あわせて変わった枠も同じ1通で運ぶ**（別々の便だと、
   * 所属が食い違う途中の姿を描く）。`projects` は上書き・追加で、載っていない枠は消えない。
   */
  | { t: 'project_groups'; groups: ProjectGroupView[]; projects?: ProjectView[] }
  | { t: 'notice_created'; notice: NoticeView; unread_count: number }
  | { t: 'notice_read'; read_at: number; unread_count: number }
  /**
   * 宛先ぶんのメモを、画面に出る順で丸ごと（メモ設計§7-1）。
   *
   * **1件ずつではない。** 1件の編集でその1件が段をまたいで動くので、差分にすると
   * 受け手が並べ直すことになり、並びを決める場所が2つに割れる。
   */
  | { t: 'memos'; target: AnnotationTarget; memos: MemoView[] }
  /**
   * 答えを待つものが出た・消えた（構造化ビューの操作の強化 設計§2-2）。`prompt: null` が「消えた」。
   *
   * `effort` と同じ「軽い便」で、記録を1行も書き換えずに配る。正本は `SessionMeta.pending_prompt`。
   * 消える向きも運ぶ——答えた・ターミナルで答えた・待ちが上限に達した、のどれでも `null` が来る。
   */
  | { t: 'prompt'; card_id: CardId; prompt: PendingPrompt | null }
  /**
   * 画面の中継が出た・消えた（設計§4-5）。`relay: null` が「消えた」。`prompt` と同じ軽い便で、
   * 正本は `SessionMeta.screen_relay`。
   */
  | { t: 'screen_relay'; card_id: CardId; relay: ScreenRelay | null }
  /** 番号つきの送信を端末へ書き終え、確定の見届けも済んだ。頼んだ接続にだけ届く */
  | { t: 'input_sent'; card_id: CardId; op: string }
  /** 巻き戻しの結果（設計§4-4）。成功も失敗も、実行を頼んだ画面のカードへ届く */
  | { t: 'rewind_outcome'; card_id: CardId; outcome: RewindOutcome; op?: string }
  /**
   * 確認への答え（`answer_prompt`）が、フックの返事を待つ受け口へ渡せたか。答えに付けた印（`op`）を
   * そのまま運び、答えた画面だけが自分の印の分を受け取る。`ok: false` の `message` は利用者へ
   * そのまま見せられる理由。確認が消えた知らせ（`prompt: null`）は、ターミナルでの答え・中断でも
   * 届くので、答えが受け取られた証拠にならない
   */
  | { t: 'prompt_result'; card_id: CardId; op?: string; ok: boolean; message?: string }

/**
 * アプリ全体の知らせ1件（トーストとベル設計§4-1・§6-1）。
 *
 * # カード単位の断りとは別物
 *
 * `stores/sessions.ts` の断り（`Notice`）は**カード1枚に効く**もので、メモリだけに
 * 積んでリロードで消える。こちらは**アプリ全体に効く**もので、記録に残って端末を
 * またぐ。名前が似ているので、置き場所も型も分けてある。
 */
export interface NoticeView {
  id: string
  /** 名指し先。**いまは常に付かない**（将来カードを名指しする知らせの受け皿）。 */
  card_id?: CardId
  /** `'error'` か `'selfheal'`。 */
  source: string
  /** `source` に応じた種別の snake_case。 */
  kind: string
  /** 画面へそのまま出す1行。 */
  message: string
  created_at: number
  /** **付いていなければ未読。** */
  read_at?: number
}

/**
 * メモの宛先（メモ設計§3-1・分かれ道1）。
 *
 * **Rust の `AnnotationTarget` の手書きの写しである。** タグ付き列挙なので `t` の綴りと
 * 欄の名前を1文字も違えられない。**この欄の形には機械の見張りが無い**——
 * `cli_surface` が見るのは口の種別（`t: '<snake_case>'`）の在否だけで、中身は見ない。
 * ズレを捕まえるのは `protocol.test.ts` の往復だけなので、**ここを直したら必ずあちらも直す**。
 *
 * # なぜセッションIDなのか、カードIDではないのか
 *
 * **乗り換えてもメモは付いてきてはいけない。** カードは `--resume` で別のセッションへ
 * 移れるので、カードに紐づけると別のセッションに前のメモが残る。
 */
export type AnnotationTarget =
  | { t: 'global' }
  | { t: 'session'; claude_session_id: string }

/**
 * メモ1件（メモ設計§3-2・§7-1）。
 *
 * **並びはサーバが決めている。** 受け取った順がそのまま画面の順で、
 * **ブラウザで並べ直さない**——端末ごとに時計が違うと並びが端末ごとに変わる。
 */
export interface MemoView {
  id: string
  /** 本文。ブロックエディタの中身をそのまま持つ。 */
  body: unknown
  /** メモの時刻。**内容が変わった編集で動く**。 */
  noted_at: number
  /** **付いていなければ未チェック。** 入っていればチェックした時刻。 */
  checked_at?: number
}

/**
 * 追加した PJT 枠1枚（イシューグループ_2026_0805_0514 設計§11）。
 *
 * **セッションが何本居るかは持たない。** カードから毎回数える——ここへ持たせると、
 * カードの増減と枠の配信が食い違ったときに画面が嘘をつく。
 *
 * `host` は `agent_id` の文字列か、ローカルを表す `'local'`。REST のパス
 * （`/api/hosts/{host}/dir`）と同じ綴りで、**サーバの記録の中の番兵とは別物**。
 */
export interface ProjectView {
  id: string
  host: string
  path: string
  created_at: number
  /**
   * そのアカウントの中での並び（並べ替え設計§9-2）。**小さいほうが先。**
   *
   * **並びの正はこの欄**であって `created_at` ではない。時刻は値としては守り続けるが、
   * もう並びを決めない。
   */
  position: number
  kind: ProjectKind
  /** 入っているグループ。欄が無ければグループなし */
  group_id?: string
}

/** PJT のグループ1つ。中身は持たない（どの枠が入るかは [`ProjectView.group_id`]）。 */
export interface ProjectGroupView {
  id: string
  name: string
  /** グループの並び。小さいほうが先 */
  position: number
}

export type ProjectKind = 'project' | 'harness'

/**
 * 自己修復の進み具合（設計§9）。
 *
 * Rust 側の `SelfhealPhase` と同じ綴りでなければならない。文字列のままにすると
 * 綴り違いが型検査を通り、「進行が画面に出ない」という追いにくい形でしか表に出ない。
 */
export type SelfhealPhase =
  | 'detected'
  | 'canary'
  | 'testing'
  | 'repairing'
  | 'verifying'
  | 'passed'
  | 'swapped'
  | 'rolled_back'
  | 'failed'
  | 'cooldown'

/** 自己修復の段階を日本語のラベルにする。 */
export function selfhealLabel(phase: SelfhealPhase): string {
  switch (phase) {
    case 'detected':
      return '履歴の異常を検知しました'
    case 'canary':
      return '新しい版のサンプルを採っています'
    case 'testing':
      return 'サンプルでパーサを検証しています'
    case 'repairing':
      return '修復セッションが作業しています'
    case 'verifying':
      return '修復の結果を検証しています'
    case 'passed':
      return '対応済みでした（修復は不要）'
    case 'swapped':
      return 'パーサを差し替えました'
    case 'rolled_back':
      return '悪化したため前のパーサへ戻しました'
    case 'failed':
      return '自動修復に失敗しました'
    case 'cooldown':
      return '同じ版への再挑戦を控えています'
  }
}

/** 権限モードの危険度。表示の強さを決めるのに使う。 */
export type PermissionDanger = 'low' | 'medium' | 'high'

/**
 * セッション画面から Shift+Tab で**そのモードへ行けるか**。
 *
 * CLI の巡回は `default → acceptEdits → plan` が基本で、`bypassPermissions` は
 * 起動時に有効化した場合だけ、`auto` はアカウントの条件を満たす場合だけ加わる。
 * `dontAsk` は**巡回に一切入らない**（起動時にしか選べない）。押す前に分かることは
 * 押す前に出す、という判断のための印。
 */
export type PermissionReach =
  /** いつでも巡回に入っている */
  | 'cycle'
  /** アカウントの条件次第で巡回に入る */
  | 'conditional'
  /** 起動時に選んだセッションでだけ巡回に入る */
  | 'launch-required'
  /** 巡回に入らない。起動時にしか選べない */
  | 'launch-only'

export interface PermissionModeInfo {
  value: PermissionMode
  label: string
  description: string
  danger: PermissionDanger
  reach: PermissionReach
  /** 名前だけだと逆の意味に読めるので、選ぶ所でも `description` を添える */
  explain?: true
}

/**
 * Claude Code の権限モード表（`claude --help` の choices と公式ドキュメント）。
 *
 * **サービスごとの表**という形にしてある。codex 等を後から対象に足すときは、
 * 同じ形の表をもう1つ持てばよい（今回は Claude Code の分だけを埋める）。
 *
 * 値は**正規値**で持つ。「毎回確認する」モードは CLI では `manual` と綴るが、
 * フックと設定では `default` になる（サーバ側が寄せてから届く）。
 */
export const PERMISSION_MODES: PermissionModeInfo[] = [
  {
    value: 'default',
    label: '手動確認',
    description: 'ツールごとに確認を出します（既定）',
    danger: 'low',
    reach: 'cycle',
  },
  {
    value: 'acceptEdits',
    label: '編集自動承認',
    description: 'ファイル編集だけ確認を飛ばします',
    danger: 'medium',
    reach: 'cycle',
  },
  {
    value: 'plan',
    label: 'プラン',
    description: '計画を立てるだけで変更しません',
    danger: 'low',
    reach: 'cycle',
  },
  {
    value: 'auto',
    label: '自動',
    description: '分類器の判断で自動実行します',
    danger: 'medium',
    reach: 'conditional',
  },
  {
    value: 'dontAsk',
    label: '確認無し',
    description: '許可が要る操作は、聞かずに断ります',
    danger: 'high',
    reach: 'launch-only',
    explain: true,
  },
  {
    value: 'bypassPermissions',
    label: '自動承認',
    description: '権限確認そのものを行いません',
    danger: 'high',
    reach: 'launch-required',
  },
]

/**
 * モードの情報を引く。**表に無い値でも落ちない。**
 *
 * CLI がモードを増やしたときに画面が壊れないことを優先する。知らない値は
 * 受け取った文字列をそのまま表示名にし、危険度は判断できないので中間に置く。
 */
export function permissionModeInfo(mode: PermissionMode): PermissionModeInfo {
  const known = PERMISSION_MODES.find((entry) => entry.value === mode)
  if (known) {
    return known
  }
  return {
    value: mode,
    label: mode,
    description: 'このダッシュボードが知らないモードです',
    danger: 'medium',
    reach: 'conditional',
  }
}

/** モードの表示名。まだ分からない場合は「不明」。 */
export function permissionModeLabel(mode: PermissionMode | null): string {
  return mode === null ? '不明' : permissionModeInfo(mode).label
}

/**
 * **危険度の軸に乗らないモード**の色（細かい修正 設計§3-1）。
 *
 * `permissionModeTone` は長らく危険度（low / medium / high）だけで分岐していたので、
 * **プランは手動確認とまったく同じ無彩色**を返していた。これは「プランの色を決め忘れた」
 * のではなく、**決め方の構造が足りていなかった**——プランは危険度が低いのではなく、
 * **計画を立てるだけで何も実行しない**ので「どれくらい危ないか」で位置が決まらない。
 *
 * # なぜ `blue-400` なのか（実測 2026-09-04）
 *
 * OKLCH で測った色相の隔たりは次のとおり。**設計§3-3 は紫と約45°を見込んでいたが、
 * 実測では届かなかった**ので、帯（`blue-400`〜`500`）のうち**離れているほう**を採る。
 *
 * | 相手 | `blue-400` | `blue-500` |
 * |---|---|---|
 * | 一覧の選択中の紫（`--select`） | **38.4°** | 33.2° |
 * | Primary Accent のシアン | 51.2° | 56.4° |
 *
 * **色相だけで見分けているのではない。** 紫は L 0.541 / C 0.247、`blue-400` は
 * L 0.714 / C 0.143 で、**明るさも鮮やかさも違う**——色相差が見込みに届かなくても、
 * 3つの軸が同時にずれていれば分かれる。
 *
 * **青灰（起動中・スリープの neutral 群）とは色相が 2°しか離れていない。** これは設計が
 * 挙げていなかった隣人だが、**彩度が 8倍違う**（0.023 対 0.143）ので色相ではなく
 * 鮮やかさで分かれる。**この2つを「色相が近いから」と動かさないこと**——動かすと、
 * 今度は紫かシアンへ寄る。
 *
 * **Claude Code のティール `#48968C` は採らない**（設計§3-3）。Primary Accent と
 * **色相が 19.0° しか離れておらず**、作業中のカードは枠線がシアンで光るので、
 * その内側に置くと**状態の色の一部に見える**。
 */
const MODE_TONES = new Map<string, string>([
  ['plan', 'border-blue-400/50 bg-blue-400/10 text-blue-300'],
])

/**
 * モードのバッジの見た目。
 *
 * **危険なモードほど目立たせ、既定のモードは静かに出す。** 一覧の目的は
 * 「見るべきものが埋もれないこと」なので、自動承認のセッションが
 * 並んでいるのに気づかない、という状態を作らない。逆に全部を目立たせると
 * 何も目立たなくなる。
 *
 * **決め方は2段**（細かい修正 設計§3-1）。**専用の色を持つモードが先**で、無ければ
 * 危険度で決める——危険度の軸に乗らないものを、無理に low へ押し込めない。
 */
export function permissionModeTone(mode: PermissionMode | null): string {
  if (mode === null) {
    return 'border-border text-muted-foreground'
  }
  // **素のオブジェクトで引かない。** `PermissionMode` は `string` なので CLI が
  // 増やしたモードがそのまま来る——`'constructor'` や `'toString'` が来ると、
  // プロトタイプの関数が返って `className` に載る（`Map` なら構造的に起きない）
  const 専用 = MODE_TONES.get(mode)
  if (専用 !== undefined) {
    return 専用
  }
  switch (permissionModeInfo(mode).danger) {
    case 'high':
      return 'border-red-500/60 bg-red-500/15 text-red-300'
    case 'medium':
      return 'border-amber-500/50 bg-amber-500/10 text-amber-300'
    case 'low':
      return 'border-border text-muted-foreground'
  }
}

export const NEUTRAL_FACE = 'border-foreground/5 bg-muted text-muted-foreground'

const MODE_FACES = new Map<string, string>([
  ['plan', 'border-blue-400/15 bg-blue-400/20 text-blue-300'],
])

export function permissionModeFace(mode: PermissionMode | null): string {
  if (mode === null) {
    return NEUTRAL_FACE
  }
  const 専用 = MODE_FACES.get(mode)
  if (専用 !== undefined) {
    return 専用
  }
  switch (permissionModeInfo(mode).danger) {
    case 'high':
      return 'border-red-500/15 bg-red-500/25 text-red-300'
    case 'medium':
      return 'border-amber-500/15 bg-amber-500/20 text-amber-300'
    case 'low':
      return NEUTRAL_FACE
  }
}

/**
 * 繋がっているかを**点で伝える**（細かい修正 要件19・設計§3-6）。
 *
 * # なぜ文字をやめたのか
 *
 * 「接続済み」「接続断」「接続中」は**どれも同じ長さの文字列**で、流し見では見分けが
 * 付かない。しかも**正常なときにいちばん多く出る**ので、画面の面積をいちばん要らない
 * 情報が取っていた。
 *
 * # 新しい色は増やしていない
 *
 * 状態の役割色（`STATUS_TONES`）から、進行中のシアン・保留の琥珀・エラーのコーラルを
 * そのまま借りる。**接続済みは静止**——ここが動くと、正常なのに何か起きているように見える。
 *
 * # 色は読み上げられない
 *
 * **呼ぶ側は必ず `sr-only` の文字と `data-tip` を添えること。** 点だけにすると、
 * 読み上げ環境からは何も無いのと同じになる。
 */
export function connectionDot(state: 'connecting' | 'open' | 'closed'): string {
  switch (state) {
    case 'connecting':
      // 繋ぎに行っている最中だけ、ゆっくり明滅する
      return 'bg-amber-400 motion-safe:animate-pulse'
    case 'open':
      return 'bg-cyan-400'
    case 'closed':
      return 'bg-rose-400'
  }
}

/** セッションの名前の出し方（名前付け設計§9-1）。 */
export interface Nickname {
  /** 出す文字。どちらの名前も無ければ `null` */
  text: string | null
  /** どちらの名前か。**薄さは CSS なのでテストから見えない**ので、印を別に持つ */
  kind: 'user' | 'cli' | 'none'
  /** 濃さ。利用者が付けたものは通常、CLI が付けたものは薄く */
  tone: string
}

/**
 * セッションの名前を、**利用者のもの優先**で1つに決める（名前付け設計§9-1）。
 *
 * # 2箇所に同じ規則を書かない
 *
 * 名前は**カードの小窓**と**セッションの帯**の両方に出る。優先順位と薄さを別々に
 * 書くと、片方だけ直したときに同じセッションが2つの見た目を持つ。
 *
 * CLI 由来を薄くするのは、行を増やさずに「まだ自分では付けていない」を伝えるため
 * （利用者の判断・2026-09-03）。
 */
export function nicknameOf(session: SessionMeta): Nickname {
  if (session.nickname !== null) {
    return {
      text: session.nickname,
      kind: 'user',
      tone: 'text-muted-foreground',
    }
  }
  return {
    text: session.session_title,
    kind: session.session_title !== null ? 'cli' : 'none',
    tone: 'text-muted-foreground/60',
  }
}

/**
 * 打ち込まれた名前を、送る形へ整える（名前付け設計§10）。
 *
 * **前後の空白は落とし、空は「消す」と同義**にする。保存側も断るが画面でも弾く
 * ——画面だけで止めても CLI から入るし、保存側だけだと押した手応えが
 * 「断られました」になる。
 */
export function 送る名前(draft: string): string | null {
  const trimmed = draft.trim()
  return trimmed === '' ? null : trimmed
}

/**
 * 状態を日本語のラベルにする。
 *
 * # `ended` は「スリープ」（設計§14-4）
 *
 * **止まっているが、`復旧` で起こせる**——それがこの状態の意味そのものである。
 * 「スリープ」ボタンは `Kill` を送るだけで**カードを一覧に残す**ので、
 * **止めたことと、もう一度動かせることが、1つの言葉で言える**。
 *
 * **以前は「消息不明」だった。** あちらは「ボタンで終わらせたカードはそのまま
 * 一覧から消えるので、`ended` として残るのは頼んでいない終わり方をしたものだけ」
 * という一点に乗っていたが、**スリープは意図してカードを残す**ので理屈ごと
 * 成り立たなくなった（利用者の訂正・2026-09-01）。
 *
 * `ok` の別は捨てていない——[`statusDetail`] が `data-tip` に出す。記号も分かれる
 * （[`statusGlyph`] が `✓` と `✕`）ので、**色を伏せても2つは見分けられる**。
 *
 * **`unknown`（不明）とは別物。** あちらは「状態を判断できない。セッションは
 * 生きているかもしれない」で、こちらは「止まっている」。1つのカードが同時に
 * 両方になることは無い。
 *
 * # CLI とも同じ語を使う
 *
 * `server/crates/core/src/client/output.rs` の `status_label` が対。**画面の話を
 * 受けてエージェントが CLI で確かめる**のがこの道具の使い方なので、ここがずれると
 * 「眠っているカードはどれか」を CLI から引けなくなる。
 */
export function statusLabel(status: SessionStatus): string {
  switch (status.kind) {
    case 'starting':
      // 起動はしたが SessionStart フックがまだ届いていない、ごく短い期間
      return '起動中'
    case 'working':
      return '作業中'
    case 'waiting_permission':
      return '権限確認待ち'
    case 'waiting_input':
      return '入力待ち'
    case 'waiting_subagents':
      // CLI（`server/crates/core/src/client/output.rs` の `status_label`）と同じ語
      return 'サブ待ち'
    case 'stalled':
      return '停滞'
    case 'ended':
      // 「終了 / 異常終了」から1本へ畳んだ（設計§6 → §14-4 で呼び名が変わった）。
      // 別は `statusDetail` が持つ
      return 'スリープ'
    case 'unknown':
      return '不明'
  }
}

/**
 * ラベルだけでは落ちるぶんを、`data-tip` へ回す（設計§6）。
 *
 * [`statusLabel`] が `ended` を「消息不明」1本へ畳んだので、**正常に終わったのか
 * 落ちたのかがラベルから読めなくなった**。捨てたのではなく、置き場所を移しただけ
 * であることを、この関数が受け持つ。
 *
 * 出すものが無い状態では `undefined` を返す（`data-tip` を空文字で付けると、
 * 何も書いていない吹き出しが出る環境がある）。
 */
export function statusDetail(
  meta: Pick<SessionMeta, 'status' | 'stopped_from'>,
): string | undefined {
  if (meta.stopped_from) {
    return `${statusLabel(meta.stopped_from)}のまま止まりました`
  }
  if (meta.status.kind !== 'ended') {
    return undefined
  }
  return meta.status.ok ? '終了コード 0 で終わりました' : '異常終了しました'
}

/**
 * 答えを待っているものの、状態の欄に出す言葉（構造化ビューの操作の強化 設計§3-5）。
 *
 * 「権限確認待ち」の1語だと、質問にもプラン承認にも当たってしまい、**何に答えればよいかが
 * 一覧から読めない**。種類ごとに1語ずつ持つ。
 */
export function promptStatusLabel(kind: PromptKind): string {
  switch (kind) {
    case 'question':
      return '質問待ち'
    case 'permission':
      return '許可待ち'
    case 'plan':
      return '計画の確認待ち'
  }
}

type WithPrompt = Pick<SessionMeta, 'status' | 'pending_prompt' | 'screen_relay'>

/**
 * 画面の中継が出ているあいだの、状態の欄の言葉（設計§4-5）。
 *
 * 質問・許可・計画のどれでもない選択を、ターミナルが待っている。**何に答えるかは画面の文字を
 * 読まないと分からない**ので、種類は名指ししない。
 */
export const SCREEN_RELAY_STATUS_LABEL = '選択待ち'

/**
 * カードに出す状態の言葉。**答えを待つものがあるあいだは、その種類の言葉に差し替える。**
 * 終わったカードは対象外（終わったあとに待ちが残っていても、読ませるのは「終わった」）。
 */
export function statusLabelOf(meta: WithPrompt): string {
  if (meta.pending_prompt && meta.status.kind !== 'ended') {
    return promptStatusLabel(meta.pending_prompt.kind)
  }
  if (meta.screen_relay && meta.status.kind !== 'ended') {
    return SCREEN_RELAY_STATUS_LABEL
  }
  return statusLabel(meta.status)
}

/**
 * 色・記号・動きを決めるための状態。**答えを待つものがあれば、既存の「回答待ち」
 * （`waiting_permission`）と同じ系統へ寄せる。**
 *
 * サーバが先に状態を `waiting_permission` へ寄せていても、後から寄せても、同じ見た目になる
 * ——便の着く順が前後しても、色が「作業中」のまま質問の言葉だけが出る時間を作らない。
 */
export function effectiveStatus(meta: WithPrompt): SessionStatus {
  if ((meta.pending_prompt || meta.screen_relay) && meta.status.kind !== 'ended') {
    return { kind: 'waiting_permission' }
  }
  return meta.status
}

/**
 * 状態を5つの群のどれかへ写す（カード設計§8-1）。
 *
 * **8つの姿に7色を割り当てていたのをやめ、5色へ畳んだ。** 1つの画面で色符号化に
 * 使えるのは6色までで、規範はさらに「赤・黄・琥珀を警報以外へ広く使うと、警報の
 * 注意喚起力が落ちる」と明記している（調査§4-4）。畳んだぶんは**記号**で分ける
 * （[`statusGlyph`]）ので、「あなたの番かどうか」を色が答え、「どちらの番か」を
 * 記号が答える形になる。
 *
 * **群の名前は色ではなく役割で持つ。** `DESIGN.md` §11.2 が「アクセントカラーは
 * 役割で固定する」と定めており、色名で持つと**次に色を差し替えたときに名前が嘘になる**。
 *
 * | 群 | 役割（`DESIGN.md` §11.2） | 状態 |
 * |---|---|---|
 * | `primary` | 進行中 | 作業中 |
 * | `secondary` | 注意・保留 | 停滞・入力待ち・権限確認待ち |
 * | `neutral` | — | **起動中・終了** |
 * | `negative` | エラー | 異常終了・不明 |
 *
 * **`secondary` が3状態を抱えるのが、役割表へ寄せた代償である。** 色で読めるのは
 * 「進行中／注意／エラー」の3段までになり、**その中のどれかは記号が答える**
 * （利用者の判断・2026-08-26）。
 *
 * **終了は `positive` へ写さない**（利用者の判断・2026-08-26）。役割表の Positive は
 * 「完了・同期済み」——**操作が成功した合図**であって、**もう動いていない**こととは違う。
 * 3つの理由で `neutral` に置く。
 *
 * 1. **比率が壊れる。** `DESIGN.md` §11.3 は Neutral 75〜85% を目安にしているが、
 *    実機は **16枚中7枚（43%）が終了**だった。あそこへアクセントを当てると、
 *    いちばん数の多い状態が画面を染める
 * 2. **合図の強さが対処の必要性と逆になる。** 終了は**対処がまったく要らない**唯一の
 *    状態群である（調査§4-3）。4つしかないアクセントを、いちばん何もしなくてよいものへ
 *    渡すことになる
 * 3. **区別は失われない。** 異常終了とは記号（`✓` / `✕`）と色（`negative`）で分かれ、
 *    起動中とは記号（`◌` / `✓`）で分かれる
 *
 * **したがって Positive/Lime は、いまどの状態にも使っていない。** 役割表から外したの
 * ではなく、**このカードには当てはまる状態が無い**という形である——「完了・同期済み」を
 * 出す場面が来たら、そのときに使う。
 *
 * **8→5 の写像はここ1箇所しかない。** 群から先の見た目（輪の色・濃さ・●の色・
 * 文字色）は [`STATUS_TONES`] が1つの表で持つ。
 */
export type StatusGroup =
  | 'primary'
  | 'secondary'
  | 'neutral'
  | 'positive'
  | 'negative'

export function statusGroup(status: SessionStatus): StatusGroup {
  switch (status.kind) {
    case 'working':
      // 進行中。放っておいてよい
      return 'primary'
    case 'stalled':
      // **停滞は作業中の一種**（作業中のままイベントが途絶えた状態）なので、進行中と
      // 同じ群に置く。0.1.41 まで保留（琥珀）に置いていたが、**入力待ちと同じ色に
      // 見えて区別が付かなかった**（実物を見た利用者の指摘・2026-08-26）。
      //
      // **弱さは色相ではなく、太さと濃さで作る**——輪の見える太さを半分にし
      // （`tile.css` の `[data-motion='spin-slow']`）、濃さを 55% へ落とす
      // （下の `QUIETER_DIM`）。色を1つ増やさずに済む
      return 'primary'
    case 'waiting_subagents':
      // **進行中。** メインは手を止めたが、サブエージェントがまだ走っている（設計§14）。
      // 指示は受け付けるので「保留」でもあるが、**一覧で先に読まれるのは色**なので、
      // 「終わっていない」と読める側へ置く。あなたの番かどうかは動き（明滅）が言う
      return 'primary'
    case 'waiting_permission':
    case 'waiting_input':
      // 保留——**あなたが答えないと進まない。** どちらの番かは記号で分ける
      return 'secondary'
    case 'starting':
      return 'neutral'
    case 'ended':
      // **終わったものは静かにする。** 対処が要らない唯一の状態群で、しかも実機では
      // いちばん数が多い（16枚中7枚）。起動中と同じ灰にし、記号（`◌` / `✓`）で分ける
      return status.ok ? 'neutral' : 'negative'
    case 'unknown':
      return 'negative'
  }
}

/**
 * 群ごとの見た目。**色の対応表はこの1つだけ。**
 *
 * 輪の色（`accent`）と●の色（`dot`）と文字色（`text`）を別々の表に書くと、
 * 片方だけ直したときに**同じ状態が場所によって違う色になる**。
 *
 * **実値は `DESIGN.md` §11.2 の役割表から取っている。** あそこは「候補を並べる
 * だけでは決まらない。画面ごとに違う色が選ばれて統一が壊れる」として役割ごとに
 * 1色を固定しており、**変えるときは表ごと差し替える**と決めてある。だからここも
 * 表ごと差し替えた——1色だけ入れ替えると、役割表との対応がその1行で切れる。
 *
 * **濃さは2つある。役割が違うので分けてある**（カード設計§9-2-2。フェーズ8 で割った）。
 *
 * | 欄 | 何 |
 * |---|---|
 * | `floor` | **その色が 3:1 を保てる最小の濃さ。** 呼吸の暗い側だけが読む |
 * | `dim` | **静止しているときに実際に塗る濃さ。** 輪・バー・効果線がそろって読む |
 *
 * 割る前は1つの値が両方を兼ねており、**下げると呼吸しない状態まで暗くなる**ので
 * 呼吸の幅を広げられなかった。分けたことで、入力待ちの呼吸は 75%→100% の 25点から
 * **55%→100% の 45点**へ広がる——**規則を緩めたのではなく、規則へ戻しただけ**である。
 *
 * `floor` は、状態を示す部品に要る非テキストのコントラスト 3:1（調査§6-5）を、
 * **合成の相手を PJT 枠の地（`--frame` = `#18181b`）、判定の相手をカードの地
 * （`--card` = `#202024`）**として満たす最小値を 0.05 刻みで切り上げたもの。
 * **色を差し替えたら引き直すこと**——旧5色の値をそのまま持ち越すと、割る色が出る。
 *
 * **`negative` がいちばん高いのは偶然ではない**——赤系は輝度の 71.52% を担う緑成分を
 * ほとんど持たないので、濃くしても明るくならない。
 *
 * 文字は輪より1段明るい（§8-3）。細い文字に濃い色を当てると、いちばん読ませたい
 * ラベルがいちばん読みにくくなる。
 *
 * # 沈めた札の文字は、ここには持たせない（フェーズ22）
 *
 * フェーズ21 では、接続断のときの札の文字色を群ごとに黒／白へ分ける欄
 * （`sunkText`）をここへ置いていた。**沈め方を直したら要らなくなった**——
 * 札が輪と同じ `--tile-ink` まで沈むようになり、**どの状態でも地が暗くなった**ので、
 * 白1色で床（4.5:1）を 6.52〜12.30 で越える。
 *
 * **どの状態でも同じ色になったものは、状態の表が持つものではない。** いまは
 * `tile.css` の接続断の規則が直接書いている（設計§27-3）。
 */
const STATUS_TONES: Record<
  StatusGroup,
  {
    accent: string
    floor: string
    dim: string
    dot: string
    text: string
  }
> = {
  // 進行中（`DESIGN.md` §11.2 Primary Accent）
  primary: {
    accent: '#3dd9e6',
    floor: '50%',
    dim: '70%',
    dot: 'bg-cyan-400',
    text: 'text-cyan-300',
  },
  // 注意・保留（同 Secondary Accent）
  secondary: {
    accent: '#f5a623',
    floor: '55%',
    dim: '75%',
    dot: 'bg-amber-400',
    text: 'text-amber-300',
  },
  // 役割を持たない静止。**地の色ではなく、文字の副色から取る**（同 §11.1 Text Secondary）
  //
  // **`dim` を 55% から上げた**（フェーズ8）。55% は自分の `floor`（60%）を割っており、
  // **起動中の輪だけが 2.77:1 で出ていた**。
  neutral: {
    accent: '#9aa4b2',
    floor: '60%',
    dim: '60%',
    dot: 'bg-slate-400',
    text: 'text-slate-300',
  },
  // 完了（同 Positive）
  // 完了・同期済み（同 Positive）。
  //
  // **いまどの状態にも当たっていない。** 終了は `neutral` へ置いた（[`statusGroup`]）
  // ——役割表の Positive は「操作が成功した合図」で、「もう動いていない」こととは違う。
  //
  // **消さずに残す。** 役割表（`DESIGN.md` §11.2）は4色で1組なので、1行だけ抜くと
  // 対応がそこで切れる。「完了・同期済み」を出す場面が来たら、この行を使う。
  positive: {
    accent: '#8fd14f',
    floor: '50%',
    dim: '50%',
    dot: 'bg-lime-400',
    text: 'text-lime-300',
  },
  // エラー（同 Negative）
  negative: {
    accent: '#ff5a5f',
    floor: '70%',
    dim: '90%',
    dot: 'bg-rose-400',
    text: 'text-rose-300',
  },
}

/**
 * 状態インジケータの色（セッション画面の●）。
 *
 * 一覧の主役は「AIが止まらずちゃんと働いているか」を一瞥で確かめることなので、
 * **人の対処が要る状態（権限確認待ち・停滞・異常終了）を目立たせる**配色にしている。
 * 順調に動いているものが騒がしいと、本当に見るべきものが埋もれる。
 *
 * **一覧のカードは●をやめた**（カード設計§8）が、セッション画面の●は残してある。
 * ここが同じ表から引いているので、**畳んだ5色が両方の画面へ同時に効く**（§8-5）。
 */
export function statusTone(status: SessionStatus): string {
  return STATUS_TONES[statusGroup(status)].dot
}

/**
 * 状態ラベルの文字色（カード設計§8-3）。
 *
 * ラベルそのものを状態の色で出す。輪が消える環境（`forced-colors`）でも、
 * 動きを止めたあとでも、**色と文字だけは残る**。
 */
export function statusTextTone(status: SessionStatus): string {
  return STATUS_TONES[statusGroup(status)].text
}

/**
 * 輪の色と、いちばん薄いときの濃さ（カード設計§8・§9-2-1）。
 *
 * CSS 側は変数を読むだけにしてある——**対応表を2箇所に分けないため**。
 *
 * `React.CSSProperties` はカスタムプロパティを受け付けないので、キャストが要る
 * （付けないと `tsc -b` が落ちる）。
 */
/**
 * 群の濃さより静かにする状態（カード設計§8-3-1）。
 *
 * **色は群で決まるが、強さは状態で決まってよい。** 終了は起動中と同じ灰だが、
 * **一覧でいちばん数が多くなるうえ、対処が要らない唯一の群**である。同じ濃さで
 * 出すと画面の大半が同じ明るさの枠で埋まる（実物を見た利用者の指摘・2026-08-26）。
 *
 * **対応表は割っていない**——色は上の表がただ1つ持ったままで、ここは濃さだけを下げる。
 *
 * **3:1 は割る。意図して割る**（カード設計§9-2-3。フェーズ8 で言い直した）。0.35 は
 * 灰の床（0.60）を大きく下回り、いまの地（`#18181b` に重ね `#202024` と比べる）で 1.80:1 である。**それでよい理由は §8-4**——
 * この設計は**ハイコントラストでは輪が丸ごと消える前提**で組んであり、8状態の判別は
 * **記号と文言が担っている**。輪は補強であって、状態の識別を担っていない。
 */
const QUIETER_DIM: Partial<Record<SessionStatus['kind'], string>> = {
  ended: '35%',
  // 停滞は作業中と同じシアンなので、**濃さで弱さを作る**（作業中は 70%）。
  // `primary` の床は 50% なので 3:1 は割らない
  stalled: '55%',
}

/**
 * 静かにしてよい状態か（カード設計§8-3-1）。
 *
 * **異常終了は「終了」だが、静かにしてはいけない。** `QUIETER_DIM` は種別だけで
 * 引いていたので、**赤い異常終了まで 35% で塗られていた**（1.54:1。接続断と重なると
 * 1.17:1）——**対処が要る状態がいちばん沈む**という、調査§4-3 が名指しした逆転が
 * そのまま起きていた（フェーズ8 で、床の検査を足したときに見つかった）。
 *
 * 静かにする理由は「一覧でいちばん数が多く、**対処が要らない**」ことなので、
 * **異常終了には当たらない。**
 *
 * **停滞もここを通る**（2026-08-26）。あちらは静かにしたいのではなく、
 * **作業中と同じ色のまま「弱い側」だと読ませたい**ためで、理由は違うが
 * 「群の既定より濃さを下げる」という形は同じなので同じ表に置く。
 */
function quieterDim(status: SessionStatus): string | undefined {
  if (status.kind === 'ended' && !status.ok) return undefined
  return QUIETER_DIM[status.kind]
}

export function statusAccent(status: SessionStatus): CSSProperties {
  const tone = STATUS_TONES[statusGroup(status)]
  return {
    '--tile-accent': tone.accent,
    '--tile-floor': tone.floor,
    '--tile-dim': quieterDim(status) ?? tone.dim,
  } as CSSProperties
}

/**
 * 輪の色だけを取り出す（カード設計§9-7）。
 *
 * 上の `statusAccent` は CSS 変数を載せた `CSSProperties` を返すので、**型の上では
 * `--tile-accent` を読めない**。値として色が要る側は、こちらから取る。
 * **対応表は割らない**——どちらも同じ表を引く。
 *
 * # いまは製品コードから呼ばれていない（2026-08-28）
 *
 * **唯一の呼び元は回遊する線だった。** 効果線の色が状態から切り離され
 * （`stores/roam.ts` の [`ROAM_ACCENT`]）、この関数を通らなくなった。
 *
 * **残してあるのは2つの理由による。**
 *
 * 1. **切り離しは「一旦」である**（利用者の言葉・要件14-7）。戻すときは
 *    `SessionTile.tsx` が渡す1行をここへ戻すだけで済む
 * 2. **テストが「効果線の色が、状態の色ではないこと」の基準として使う**——
 *    比べる相手が無いと、切り離したことを機械で見張れない
 */
export function statusAccentColor(status: SessionStatus): string {
  return STATUS_TONES[statusGroup(status)].accent
}

/**
 * いま塗る濃さだけを取り出す（カード設計§9-7）。
 *
 * `tile.css` の `--tile-ink` が読んでいるのと**同じ値**である。回遊する線は色と同じく
 * 濃さも値として持ち回る（層は DOM を1度も読まない）ので、こちらから取る。
 *
 * # いまは製品コードから呼ばれていない（2026-08-28）
 *
 * **唯一の呼び元は回遊する線だった。** 効果線は**常に不透明**になり
 * （`stores/roam.ts` の [`ROAM_INK`]）、**接続が切れていても沈めない**ことになったので、
 * この関数を通らなくなった（要件14-4・14-7）。
 *
 * **フェーズ8 の規則そのものは生きている**——「同じ状態はどこでも同じ色で出る」は
 * 輪・バー・タグに掛かったままで、**外れたのは効果線だけ**である。
 *
 * **残してある理由は [`statusAccentColor`] と同じ**（戻すときの1行と、テストの基準）。
 */
export function statusInk(status: SessionStatus, connected = true): string {
  const dim = quieterDim(status) ?? STATUS_TONES[statusGroup(status)].dim
  if (connected) return dim
  return scaleInk(dim, DISCONNECTED_INK_SCALE)
}

/**
 * 繋がっていないカードが沈む割合（カード設計§9-2-3）。
 *
 * **この数字の出どころはここ1つだけにする。** 0.1.41 では `tile.css` の
 * `[data-connected='false']` にしか書かれておらず、**輪とバーは沈むのに、放った線だけが
 * 沈まなかった**——線へ濃さを渡す経路（[`statusInk`] → `emitRoam` → `RoamLayer`）は
 * あの CSS を通らないためである（実測：枠 45% に対し線 75%。比はちょうど 0.6）。
 *
 * **CSS からこの定数は読めない**ので、`tile.css` 側には同じ数字を書いたままにし、
 * **食い違ったら落ちる検査**を `tile.test.ts` に置いてある。
 */
export const DISCONNECTED_INK_SCALE = 0.6

/**
 * 百分率の濃さへ倍率を掛ける。
 *
 * **丸めずに整数へ落とす**——`--tile-ink` は CSS の `calc()` が同じ計算をしており、
 * 端数を持たせると片方だけ違う値になる。いま通る値（35 / 55 / 60 / 70 / 75 / 90）は
 * すべて 0.6 倍しても整数になる。
 */
function scaleInk(dim: string, scale: number): string {
  const value = Number.parseFloat(dim)
  if (!Number.isFinite(value)) return dim
  return `${Math.round(value * scale)}%`
}

/**
 * カードの動きの種類（カード設計§8-2）。
 *
 * **合図の強さを対処の必要性に比例させたい**が、いまは作業中がいちばん強く回る。
 * 代償（承認待ちのポップアウトが弱まる）を承知のうえで「艦隊が動いている画」を
 * 採った利用者の判断で、**逃げ道は設定画面の「控えめ」**（§9-5-2・§18-2）。
 */
export type StatusMotion =
  | 'spin-fast'
  | 'spin-slow'
  | 'breathe'
  | 'shake'
  | 'still'

export function statusMotion(status: SessionStatus): StatusMotion {
  switch (status.kind) {
    case 'working':
      return 'spin-fast'
    case 'stalled':
      // 同じ形の3倍遅い回転。「動いてはいるが、進んでいない」を速さで読ませる
      return 'spin-slow'
    case 'waiting_input':
      return 'breathe'
    case 'waiting_subagents':
      // 入力待ちと同じ明滅。**動きが「あなたも入力できる」を言い、色が「終わって
      // いない」を言う**——2つを別々の軸で伝えるので、同じ動きでも混ざらない（設計§14）
      return 'breathe'
    case 'waiting_permission':
      // **人が答えないと先に進まない唯一の状態。** ここだけ位置を動かしてよい
      return 'shake'
    case 'starting':
    case 'ended':
    case 'unknown':
      // 終わったカードが並ぶ画面がいちばんうるさくなる。回す意味も無い
      return 'still'
  }
}

/**
 * 状態の記号（カード設計§8-2）。
 *
 * **●の復活ではない。** ●は色だけを運ぶ点で、色が消えれば何も残らなかった。
 * 記号は形そのものが意味を持つので、**輪が消える環境でも、動きを止めても残る**
 * （§8-4）。ラベルの直前に、同じ色・同じ大きさで置く。
 *
 * **5つ（`⟳ ▶ ◌ ✓ ✕`）は同梱フォントの外へ落ちる**ことが実測で分かっている
 * （§8-2-1）。落ちること自体は避けられないので、落ちる先を `.tile-glyph` の
 * フォント指定で名指ししてある。
 *
 * **入力待ちだけを `▷` から `▶`（塗り）へ寄せた**（`DESIGN.md` §14.1「Filled /
 * Solid / Duotone 主体を基本とする。Thin Outline だけの体系を主役にしない」）。
 * **残りは据え置く。** あの5つは落ちた先の字形で出ており、字を差し替えると
 * **実機で崩れるかどうかを実物で見るまで分からない**——`▶` は落ちた先でも塗りの
 * 三角として出ることを確かめてから入れている。**据え置きは §35.1 の「違反を残すと
 * 決めたときは理由を書く」に当たる。**
 */
export function statusGlyph(status: SessionStatus): string {
  switch (status.kind) {
    case 'working':
      return '⟳'
    case 'stalled':
      return '‖'
    case 'waiting_input':
      return '▶'
    case 'waiting_subagents':
      // **メインが一服している**（利用者の指定・設計§14）。同梱フォントの外へ落ちるので
      // `.tile-glyph` の `font-family` に落ち先を名指ししてある
      return '☕'
    case 'waiting_permission':
      return '!'
    case 'starting':
      return '◌'
    case 'ended':
      return status.ok ? '✓' : '✕'
    case 'unknown':
      return '?'
  }
}

/** 人の対処を待っている状態か（一覧で目立たせるかの判定）。 */
export function needsAttention(status: SessionStatus): boolean {
  return (
    status.kind === 'waiting_permission' ||
    status.kind === 'stalled' ||
    status.kind === 'unknown' ||
    (status.kind === 'ended' && !status.ok)
  )
}

/**
 * 頼んだ仕事が、いま動いているか（回る輪を出してよいか）。線の切れたカードの状態は最後に聞いた値
 * なので、動いているとは言わない。
 *
 * 停滞も入れる。長いコマンドは2分で停滞に変わるが、端末に走っている印が無ければサーバが
 * 入力待ちへ戻すので、停滞のまま残っているのは本当に走っている物だけ。
 */
export function isMovingSession(
  meta: Pick<SessionMeta, 'status' | 'agent_connected'> | undefined,
): boolean {
  return meta !== undefined && meta.agent_connected && isMoving(meta.status.kind)
}

function isMoving(kind: SessionStatus['kind']): boolean {
  switch (kind) {
    case 'working':
    case 'waiting_subagents':
    case 'stalled':
      return true
    case 'starting':
    case 'waiting_permission':
    case 'waiting_input':
    case 'ended':
    case 'unknown':
      return false
  }
}

/** 終了しているか（archive してよいか）の判定。 */
export function isEnded(status: SessionStatus): boolean {
  return status.kind === 'ended'
}

/**
 * フックが1件も届いていないことによる「不明」か（設計§11）。
 *
 * PTY からは出力があるのにフックが0件、という状況をサーバが `unknown` に落としてくる。
 * ただの「不明」と出すと利用者は打つ手が分からないので、**原因を名指しできるときは
 * 名指しする**。フックが届かないのは設定の注入漏れやポートの塞がりが典型で、
 * どちらも利用者が直せる。
 */
export function isHookSilent(session: SessionMeta): boolean {
  return session.status.kind === 'unknown' && !session.hooks_seen
}

/**
 * そのカードを起こし直せるか（復旧設計§3-1・§3-2）。
 *
 * `live` だけが「**ボタンを出さない**」で、残りは**出したうえで押せなくする**。
 * 出さないと「なぜこのカードにだけ無いのか」を利用者が推測することになる。
 */
export type ReviveState =
  /** 実体がある。復旧は要らない */
  | { kind: 'live' }
  | { kind: 'ready' }
  /** 呼び戻す先（CLI のセッションID）が記録に無い */
  | { kind: 'no-target' }
  /** そのカードの PC が、どのインスタンスにも繋がっていない */
  | { kind: 'pc-offline' }
  /** PC は居るが、起こし直しを名乗っていない（版が古い） */
  | { kind: 'pc-old' }

/**
 * そのカードの PC のうち、判定に要る2つだけ。
 *
 * [`AgentInfo`](../stores/settings.ts) をそのまま渡せる形にしてある。**型の名前で
 * 受けない**のは、`lib/` から `stores/` を import すると輪になるため
 * （`stores/settings.ts` はこのファイルを読んでいる）。
 */
export interface ReviveAgent {
  connected: boolean
  supports_revive?: boolean
}

/**
 * 戻せるかを1つの規則で決める（設計§3-1）。
 *
 * サーバ側の同じ規則は `SessionMeta::revivable`（§3-4）にあるが、**突き合わせる台帳は
 * 作らない**（§3-3）。ずれても「押せてしまってサーバが断る」に倒れるだけで、危険側には
 * ならない——サーバのほうが材料が多いので、こちらが甘いことはあっても逆は無い。
 *
 * 見る順は **実体 → 戻す先 → 在否 → 能力**。在否より先に能力を見ると、**知らない PC が
 * 「版が古い」と断られ**、存在しないことと古いことを言い分けてしまう（§6-2）。
 */
export function reviveState(
  session: SessionMeta,
  agent: ReviveAgent | null,
): ReviveState {
  // 実体が無いのは2通り（設計§3-1）。接続断は「PC が居ない」と「PC は居るがこの
  // カードを失った」の両方を含む——後者がセルフホストでの復旧対象そのもの
  if (session.agent_connected && !isEnded(session.status)) {
    return { kind: 'live' }
  }
  if (session.claude_session_id === null) {
    return { kind: 'no-target' }
  }
  // ローカルモードは PC という単位が無い（`agents` は常に空）。ここで在否を見ると
  // **全カードが「PC が繋がっていません」になる**
  if (session.agent_id === null) {
    return { kind: 'ready' }
  }
  if (agent === null || !agent.connected) {
    return { kind: 'pc-offline' }
  }
  if (agent.supports_revive !== true) {
    return { kind: 'pc-old' }
  }
  return { kind: 'ready' }
}

/** 押せない理由の言葉（押せるとき・出さないときは `null`）。 */
export function reviveReason(state: ReviveState): string | null {
  switch (state.kind) {
    case 'no-target':
      return '呼び戻す先が記録されていません'
    case 'pc-offline':
      return 'この PC が繋がっていません'
    case 'pc-old':
      return 'この PC の版が古くて対応していません'
    case 'live':
    case 'ready':
      return null
  }
}
