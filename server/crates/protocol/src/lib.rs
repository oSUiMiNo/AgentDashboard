//! サーバ・フロントエンド・パーサが共有するドメインモデル（設計§3）。
//!
//! このクレートは「型の定義」だけを持ち、振る舞いは持たない。自己修復機構（設計§9）が
//! 変更してよいのは transcript-parser だけで、このクレートは変更禁止の共有境界にあたる。
//! 未知のフォーマットは必ず [`Node::Unknown`] へ写像することで、この制約と両立させる。

pub mod a2s;
pub mod client_log;
pub mod frame;
pub mod fs;
pub mod ipc;
pub mod logs;
pub mod name;
pub mod path;
pub mod ws;

use serde::{Deserialize, Serialize};
use std::fmt;
use uuid::Uuid;

/// エポックからのミリ秒。
///
/// 日時ライブラリに依存せず、フロントエンド（TypeScript）がそのまま `number` として
/// 扱える表現を選んでいる。共有境界であるこのクレートの依存を増やさないための判断。
pub type Timestamp = i64;

/// ダッシュボード内で不変のセッションカードID。
///
/// UI とPTYプロセスはこのIDに紐づく。CLI 側のセッションID（[`ClaudeSessionId`]）は
/// resume などで変わりうるが、こちらは生涯不変。先行事例で頻発した「ID追跡切れ」を
/// 構造的に防ぐための分離（設計§3）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct CardId(pub Uuid);

impl CardId {
    pub fn new() -> Self {
        Self(Uuid::new_v4())
    }
}

impl Default for CardId {
    fn default() -> Self {
        Self::new()
    }
}

impl fmt::Display for CardId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

/// Claude Code CLI 側のセッションID。resume や fork で変わりうる「属性」。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ClaudeSessionId(pub Uuid);

impl ClaudeSessionId {
    pub fn new() -> Self {
        Self(Uuid::new_v4())
    }
}

/// メモ1件のID（メモ設計§3-2）。
///
/// **この道具のIDはすべて newtype にしてある。** 素の `Uuid` を線に出すと、
/// カードID・セッションID・メモIDが**型の上で同じもの**になり、取り違えても
/// コンパイラが何も言わない。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct MemoId(pub Uuid);

impl MemoId {
    pub fn new() -> Self {
        Self(Uuid::new_v4())
    }
}

impl Default for MemoId {
    fn default() -> Self {
        Self::new()
    }
}

impl fmt::Display for MemoId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl Default for ClaudeSessionId {
    fn default() -> Self {
        Self::new()
    }
}

impl fmt::Display for ClaudeSessionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

/// 登録済みの PC（セッションホスト）のID（セルフホスト化設計§3-1）。
///
/// ローカルモードでは**セッションホストという単位が存在しない**ので、セッションの
/// [`SessionMeta::agent_id`] は `None` になる。「1台だけの PC」を表す ID を作って
/// 埋めることはしない——ローカルには結び付ける相手（`agents` の行）が無く、
/// 存在しないものを指す ID は、後から本物の PC が繋がったときに区別できなくなる。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct AgentId(pub Uuid);

impl AgentId {
    pub fn new() -> Self {
        Self(Uuid::new_v4())
    }
}

impl Default for AgentId {
    fn default() -> Self {
        Self::new()
    }
}

impl fmt::Display for AgentId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

/// 作業ディレクトリの絶対パス。一覧画面のグループ化キーになる。
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ProjectId(pub String);

impl fmt::Display for ProjectId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

/// セッションの権限モード（`--permission-mode` の値）。
///
/// **列挙型にしない。** CLI 側はモードを増やしてきた実績があり（`auto` / `dontAsk` は
/// 比較的新しい）、知らない値で古いダッシュボードが落ちるほうが困る。知らない値は
/// **知らないまま運んで、そのまま表示する**（[`Node::Unknown`] と同じ考え方）。
/// 表示名・危険度・CLI へ渡す形は、受け手側が表で引く。
///
/// # 正規値は `default`、CLI へ渡す形は `manual`
///
/// 「毎回確認する」モードは、フックの payload と設定ファイルでは **`default`**、
/// CLI の `--permission-mode` では **`manual`** という2つの名前を持つ（`--help` の
/// choices に `default` は無い）。混ざると「manual で起動したのにフックが default と
/// 言ってきて、別のモードへ変わったように見える」ので、**運ぶ値は常に正規値へ寄せる**。
/// 変換規則をここに置いているのは、サーバもブラウザも同じ規則で判断する必要があるため。
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct PermissionMode(pub String);

impl PermissionMode {
    /// CLI が別名として受け付ける綴り。
    pub const MANUAL_ALIAS: &'static str = "manual";
    /// フックと設定ファイルが使う正規の綴り。
    pub const DEFAULT: &'static str = "default";

    /// 受け取った文字列を正規値へ寄せて包む。知らない値はそのまま通す。
    pub fn new(raw: impl Into<String>) -> Self {
        let raw = raw.into();
        if raw == Self::MANUAL_ALIAS {
            return Self(Self::DEFAULT.to_string());
        }
        Self(raw)
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for PermissionMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

/// セッションが使っている LLM モデル（`/model` の値、または CLI が名乗るフルID）。
///
/// **列挙型にしない。** 理由は [`PermissionMode`] と同じだが、こちらのほうが強く効く。
/// モデルは権限モードよりずっと頻繁に増えるので、列挙型にすると Anthropic が新しい
/// モデルを出した瞬間に古いダッシュボードが未知の値で落ちる。
///
/// # 2つの顔があることに注意
///
/// この型が運ぶ文字列には、出どころの違う2種類がある。
///
/// | 出どころ | 例 | どこで使うか |
/// |---|---|---|
/// | 切り替え先として利用者が選ぶ**別名** | `opus` / `sonnet` / `default` | `/model <値>` として送る |
/// | CLI が名乗る**フルID** | `claude-opus-5` | いま動いているモデルとして受け取る |
///
/// 別名を送ってもフルIDが返ってくるので、**送った値と返る値は一致しない**。
/// 「いま何で動いているか」の正は常に CLI 側にある（設計§1）。
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ModelId(pub String);

impl ModelId {
    /// 指定を消してアカウントの既定へ戻す特別な値。モデル名ではない。
    pub const DEFAULT: &'static str = "default";

    pub fn new(raw: impl Into<String>) -> Self {
        Self(raw.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for ModelId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

/// ダッシュボード自身の版（CICD設計§2）。
///
/// **列挙型にしない。** 理由は [`PermissionMode`] や [`ModelId`] と同じで、これから出る
/// 版を古い画面が知らないのは当たり前だから。知らない値でも**表示だけはできる**必要がある。
///
/// # 並び順は自前で3つ組にする
///
/// `semver` クレートは入れない（実行時の直接依存を増やさない）。素の文字列比較だと
/// `0.10.0 < 0.9.0` になってしまうので、`0.10.2` のような3つ組として読んで比べる。
/// **3つ組として読めない版**（試作版の接尾辞など）は大小を判定せず、**末尾へ置く**——
/// 並び順が分からないことと、選べないことは別。
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct VersionId(pub String);

impl VersionId {
    pub fn new(raw: impl Into<String>) -> Self {
        Self(raw.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// `0.10.2` のような3つ組として読む。読めなければ `None`。
    pub fn triple(&self) -> Option<(u64, u64, u64)> {
        let mut parts = self.0.split('.');
        let major = parts.next()?.parse().ok()?;
        let minor = parts.next()?.parse().ok()?;
        let patch = parts.next()?.parse().ok()?;
        // 4つ目があるものは3つ組ではない。読めたふりをしない
        parts.next().is_none().then_some((major, minor, patch))
    }
}

impl Ord for VersionId {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        use std::cmp::Ordering;
        match (self.triple(), other.triple()) {
            // 3つ組が同じでも綴りが違えば別物なので、綴りで決着させる（`Eq` と揃える）
            (Some(left), Some(right)) => left.cmp(&right).then_with(|| self.0.cmp(&other.0)),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => self.0.cmp(&other.0),
        }
    }
}

impl PartialOrd for VersionId {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for VersionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

/// 版の出どころ（CICD設計§6）。**消せるかどうかがここで決まる。**
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VersionOrigin {
    /// 入れる側（配布インストーラ）が置いたもの。**消す道の持ち物なので消さない。**
    Installed,
    /// 保管庫（`<state_dir>/versions/`）にあるもの。
    Stored,
}

/// 版の一覧の1行（CICD設計§2）。
///
/// **実パスを持つのは、同じ版名の行が複数並ぶため。** ソースからビルドした版と配った版は
/// 同じ番号を名乗る（ワークスペースの版は1箇所にしかない）ので、開発者の機械では初日から
/// 「入れる側」「保管庫」「走っている版」の3行が同名で並ぶ。名前だけでは選びようがない。
///
/// パスを `PathBuf` ではなく文字列で持つのは、これが**画面へ出すための値**だから。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VersionEntry {
    pub version: VersionId,
    pub origin: VersionOrigin,
    /// `agentdashboard` 実行ファイルの絶対パス。
    pub path: String,
    /// 3本揃っていて、3本とも同じ版を名乗るか（CICD設計§6）。
    pub usable: bool,
    /// いまこの実行ファイルで動いているか。
    pub running: bool,
    /// ポインタが指しているか（＝次に起こすときの版）。
    pub selected: bool,
    pub size_bytes: u64,
    /// 選べない理由（選べるときは `None`）。
    ///
    /// **選べない版を選択肢から消さず、理由を添える**（CICD設計§14）。消してしまうと
    /// 「置いたはずの版が出てこない」になり、原因まで辿れない。理由を作れるのは
    /// サーバ側だけ——3本の版が食い違っていることは、実行ファイルに聞かないと分からない。
    #[serde(default)]
    pub reason: Option<String>,
}

/// セッションを抱える機械の資源（起こし直し設計§18）。
///
/// **サーバではなく PC の値である。** セルフホストでは擬似ターミナルを持っているのは
/// PC なので、サーバが自分のメモリを答えると**別の機械の話**になる。
///
/// # なぜ `fits_now` まで運ぶのか
///
/// 「何枚入るか」の規則を Rust と TypeScript の2箇所に書くと、**画面が「入る」と
/// 言ったものを PC が断る**（あるいは逆）ことが起こる。戻せるかの判定
/// （起こし直し設計§3-3）は二重に持ってよいと決めたが、あちらはずれても
/// 「押せてしまってサーバが断る」に倒れるだけだった。**こちらはずれると機械が死ぬ。**
///
/// だから**数えるのは PC 側の1箇所**にして、画面は受け取った数と対象の枚数を比べるだけにする。
///
/// **`Copy` ではない。** 外側を聞けなかった理由（[`Self::host_free_error`]）を文字列で
/// 運ぶため（寝ているカードばかりなのに、メモリ不足でセッションを起こせない 設計§5）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostResources {
    /// 積んでいるメモリ（MB）
    pub total_mb: u64,
    /// いま渡せるメモリ（MB）。`MemAvailable` であって `MemFree` ではない
    pub available_mb: u64,
    /// スワップの空き（MB）。**数える対象には入れない**——ここへ落ちた時点で
    /// 機械は使い物にならないので、「入る」の根拠にしてはいけない。見せるだけ
    pub swap_free_mb: u64,
    /// 起こし直し1枚あたりの見積もり（MB。設定 `revive_estimate_mb`）
    pub estimate_mb: u64,
    /// 使い切らずに残す余白（MB。設定 `revive_headroom_mb`）
    pub headroom_mb: u64,
    /// **いま何枚起こし直せるか。** `(available − headroom) / estimate` の切り捨て。
    ///
    /// **`None` は「数えない」**（`estimate_mb = 0`＝歯止めを外している）。
    /// 以前はここへ番兵（`u32::MAX`）を載せていたが、**数として運ぶと見せるところで
    /// 1つずつ潰すことになる**——CLI が「いま 4294967295 枚まで起こし直せます」と
    /// 出していた（コードレビュー対応2）。
    ///
    /// 受け取る側は、**`None` を「歯止め無しで進む」**として扱う（分からないことを
    /// 理由に止めない）。画面から見ると「聞けなかった」と同じふるまいでよいが、
    /// **CLI は言い分ける**——人が読む答えなので、外しているのか聞けなかったのかは別の話。
    pub fits_now: Option<u32>,
    /// **WSL の外側（Windows）の空き**（MB）。**最後に聞けた値があれば、古くても入る。**
    ///
    /// **WSL でないなら `None`**（外側という概念が無い）。**WSL でも一度も聞けていない
    /// なら `None`**。古いかどうかは [`Self::host_free_state`] と [`Self::host_free_age_sec`]
    /// で読む——**表示は待てない**（聞くのに約1秒〜27秒かかる）ので古い値も見せるが、
    /// **起こし直しの判定は新しい値を待ってから数える**（設計§2-4）。
    pub host_free_mb: Option<u64>,
    /// **数えるのに実際に使った空き**（MB）。**`available_mb` をそのまま使ったなら `None`。**
    ///
    /// # なぜ欄がこれだけあるのか
    ///
    /// **枚数だけを直すと、説明のつかない画面になる。** 「空き 18,983 MB」と出ている
    /// のに「0 枚」では、**壊れているのと見分けが付かない。**
    ///
    /// 状態の欄と組にすると、次のように読み分けられる。
    ///
    /// | `host_free_state` | `host_free_mb` | `counted_mb` | 意味 |
    /// |---|---|---|---|
    /// | `None` | `None` | `None` | **WSL でない**（または期限 0 の設定）。いまと同じ見た目 |
    /// | `fresh` | `Some` | `Some` | 期限内の外側の値と `MemAvailable` の小さいほうで数えた |
    /// | `stale` | `Some` | `Some` | 期限を過ぎた値で数えた（**確かめ直している**。判定は取り直してから） |
    /// | `checking` | `None` | `Some` | 一度も聞けていないので聞いている。`MemFree` の床で数えた |
    /// | `failed` | 前回の値か `None` | `Some` | 聞けなかった（理由は `host_free_error`）。`MemFree` の床で数えた |
    ///
    /// **`checking`・`failed`・`stale` の数で「何枚戻すか」を決めてはいけない**（設計§6-3）。
    /// 参考として見せるだけで、確かめられていない。
    pub counted_mb: Option<u64>,
    /// 外側の値が何秒前のものか。値が無ければ `None`。
    ///
    /// **古い PC は送ってこない**ので `serde(default)`（版は上げない）。以下3欄も同じ
    #[serde(default)]
    pub host_free_age_sec: Option<u64>,
    /// 外側の値の様子。**WSL でない・期限 0 なら `None`**
    #[serde(default)]
    pub host_free_state: Option<HostFreeState>,
    /// 最後に外側を聞けなかった理由（`failed` のとき）
    #[serde(default)]
    pub host_free_error: Option<String>,
    /// **予約を引いた後の、判定に使う空き**（MB）。`counted_mb`（無ければ `available_mb`）
    /// より小さければ、起こしている途中のぶんが制約になっている
    #[serde(default)]
    pub effective_mb: Option<u64>,
    /// 外側の値が、**この答えを作った時点から**あと何秒「新しい」ままか
    /// （`host_free_state` が `fresh` のときだけ。実装レビュー第2回 Astra 5）。
    ///
    /// **受け取った側は、受け取ってから経った時間を自分で差し引く。** 画面は1つの周で
    /// 全 PC に聞き、全台が落ち着いたら「何枚戻すか」を決める。先に答えた PC の `fresh` は、
    /// 遅い PC を待つ間に期限を越えうるので、決める時点でまだ新しいかをこれで確かめる。
    ///
    /// 数え方は PC 側の判定と同じ規則（`usable`）の残り。秒は切り捨てる（0 は「もう新しく
    /// ない」と読む）。予約が0件になって観測が失効すると、残りがあってもその場で使えなく
    /// なる——そこまでは先回りして数えられない
    #[serde(default)]
    pub host_free_fresh_for_sec: Option<u64>,
}

/// 外側（Windows）の空きの様子（寝ているカードばかりなのに、メモリ不足でセッションを
/// 起こせない 設計§2-5・§5）。
///
/// **`HostResources::fits_now` の `None` とは別の話である。** あちらは「歯止め無しで
/// 全部通す」の意味で使われているので、確認中をそこへ流用しない。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostFreeState {
    /// 期限内に聞けた値がある
    Fresh,
    /// 期限を過ぎた値しか無い（取り直している）
    Stale,
    /// 一度も聞けていないので、いま聞いている
    Checking,
    /// 聞けなかった（次の取得まで少し空けている）
    Failed,
    /// 知らない綴り（新しい PC が足した状態）。**確かめられていない側として読む。**
    ///
    /// これが無いと、PC 側に状態を1つ足した途端に**古いサーバが `HostResources` ごと
    /// 解けなくなり**、資源の答えを丸ごと「聞けなかった」にする（実装レビュー Fable 2）。
    /// 画面はそれを歯止め無し＝全部送る側に倒すので、新しい状態のせいで歯止めが外れる。
    /// `busy` を `ErrorKind` の腕でなく欄にしたのと同じ理由である。
    ///
    /// **PC 側は作らない**（`snapshot` が返すのは上の4つだけ）。
    #[serde(other)]
    Unknown,
}

/// 添付の掃除の下見・結果（メモ設計§10-2）。
///
/// # なぜ下見と結果が同じ型なのか
///
/// 要件10 は「1GB を超えたら**利用者に同意のダイアログを出してから**消す」と定めて
/// いる。**同意を取るには先に「何がどれだけ消えるか」を言う必要がある**が、
/// **言った数と消える数が食い違うと同意は形だけになる。**
///
/// 型を分けると、片方だけ直す変更ができてしまう。**同じ型・同じ経路**にして、
/// 「下見か本番か」は呼ぶときの真偽1つで分ける。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AttachmentSweep {
    /// いま置いてある合計（バイト）。
    pub total: u64,
    /// **期間で消える／消えたぶん。** ここに同意は要らない（既存の振る舞い）
    pub expiring: u64,
    pub expiring_bytes: u64,
    /// 期間のぶんを除いても上限を超えているか。**偽なら同意を求めない。**
    pub over_budget: bool,
    /// **同意が要る件数**（下見）／**実際に消した件数**（本番）。
    pub removed: u64,
    pub freed: u64,
    /// 本番だったか。**偽なら1バイトも消えていない。**
    pub applied: bool,
}

/// 小窓に表示するセッションの状態（設計§5 の導出結果）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SessionStatus {
    /// PTY 起動済みだが SessionStart フックをまだ受けていない
    Starting,
    Working,
    WaitingPermission,
    /// メインは手を止めたが、サブエージェントがまだ走っている（設計§14）。
    ///
    /// **入力待ちと分けているのは、色が先に読まれるからである。** 指示は受け付けるので
    /// 「入力待ち」も嘘ではないが、一覧を流し見たときに「終わった」と読めてしまい、
    /// 放っておいてよいカードと次の指示を待っているカードが同じ顔になる。
    WaitingSubagents,
    WaitingInput,
    /// Working のままイベントが途絶した（ハング検知）
    Stalled,
    Ended {
        ok: bool,
    },
    /// PTY 出力はあるのにフックが1件も届いていない等、判断できない状態
    Unknown,
}

/// コンテキストウィンドウの使い具合（コンテキスト残量設計§5）。
///
/// 注入した `statusLine` が既定3秒ごとに寄越す `context_window` を、画面に出す形だけ
/// 抜き出したもの。**新しいデータ源ではない**——いままで読まずに捨てていた欄である。
///
/// # 「まだ分からない」は、この型が無いことで表す
///
/// 割合が届かない時間帯が必ずある。**起動直後**（最初の API 応答の前）と
/// **`/compact` の直後**（次の API 呼び出しまで）で、実測するとどちらも同じ形だった
/// ——割合は `null` で届き、トークン数だけが `0` になる。
///
/// **だから `Option<ContextUsage>` の `None` が「まだ分からない」で、0% とは別物**
/// である。ここを1つに潰すと、起こした直後のカードが「空っぽ」に見える。
///
/// **判定に使うのは割合が `null` であることだけ。** トークン数の `0` を見てはいけない
/// ——見ると、起動直後と「本当に 0%」が区別できなくなる。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextUsage {
    /// CLI が出した使用率（整数パーセント）。**主に出すのはこちら**。
    ///
    /// # 自分で割り直さない
    ///
    /// 分子（[`ContextUsage::total_input_tokens`]）は届くが、**割合の分母は
    /// [`ContextUsage::context_window_size`] ではない**——CLI v2.1.336 から、割合は
    /// 自動圧縮の窓（既定 400k。読み込みの多い会話では引き上げられる）に対する値で、
    /// `context_window_size` はモデルの最大である。それでも、**丸めているのは CLI 側**
    /// なので、こちらで割り直すと**丸めが二重になり `/context` の表示と1ずれる**。
    ///
    /// 利用者が確かめるのは「`/context` の数字と一致するか」なので、**ここが
    /// そのまま合否になる**。
    pub used_percentage: u8,
    /// いまコンテキストに入っている入力トークン数（`241.5k / 1m` の左側）。
    pub total_input_tokens: u64,
    /// モデルの最大コンテキストウィンドウ（`241.5k / 1m` の右側）。
    ///
    /// **割合の分母ではない**（[`ContextUsage::used_percentage`] の注）。画面では、
    /// この値をそのまま分母として出さず、割合と釣り合う窓を別に決める。
    ///
    /// **自前の表を持たないのは、この欄が届くからである。** モデルごとの上限を
    /// こちらで持つと、モデルが増えるたびに古くなる。
    pub context_window_size: u64,
}

/// 使用上限の窓ひとつ（5時間ぶん・7日ぶんなど）。
///
/// # 名前を持たせてあるのは、本数を固定しないため
///
/// 【実測 2026-09-13・claude v2.1.270】いま届くのは `five_hour` と `seven_day` の
/// **2本だけ**で、公式が挙げている `spend_limit` は来ない。**それでも本数で決め打ちしない。**
/// `spend_limit` の条件は公式では「Claude apps gateway 配下のとき」で、**版ではなく
/// 構成で決まる**とみられる——**いま2本しか来ないことと、2本前提で作ってよいことは別**である。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RateLimitWindow {
    /// CLI が名乗る窓の名前（`five_hour` ／ `seven_day` など）。**そのまま持つ。**
    pub name: String,
    /// その窓を何%使ったか。
    pub used_percentage: u8,
    /// その窓がリセットされる時刻（Unix エポック秒）。
    ///
    /// **これを関門の鍵に入れる。** 入れないと、**窓が切り替わってパーセントが偶然
    /// 同じだったときに、切替を配り落とす**。
    pub resets_at: i64,
}

/// **その PC の**使用上限（`/status` の横棒グラフ）。
///
/// # コンテキスト残量と違い、これは PC に属する
///
/// [`ContextUsage`] はそのセッションの状態だが、**こちらはその PC に入っている claude
/// ログインの上限**である。アカウント単位の1つの数字として持つと、**最後に届いた PC の
/// 値が他の PC の欄を上書きする**（ペアリングで PC が複数ぶら下がる構成で壊れる）。
///
/// # `None` の意味も、コンテキスト残量とは違う
///
/// あちらの `None` は「まだ分からない」（起動直後と `/compact` 直後に割合が `null` で届く
/// 時間帯）。**こちらは最初の payload から埋まっている**ので【実測 2026-09-13】、
/// **`None` は「その PC でセッションが1本も走っていない」**——payload が届いていれば
/// 値がある。**時間帯による場合分けは要らない。**
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RateLimits {
    /// 窓の並び。**本数を固定しない**（上記）。
    pub windows: Vec<RateLimitWindow>,
}

/// **いまどの claude ログインで動いているか**を表す指紋。
///
/// # なぜ要るのか——ログインが変わったことは、値からは分からない
///
/// 使用上限は**同じ PC から N 本のセッションが同じ値を報告する**ので、受け口では
/// 遅れて届いたぶんを捨てて合流させている（`merge_rate_limits`）。その判定は
/// **「リセット時刻は前へ戻らない」という、1つのログインの中でだけ成り立つ約束**に
/// 寄りかかっている。
///
/// **利用者が別のアカウントへログインし直すと、この約束が破れる。** 新しい側の窓は
/// 前のログインより手前で戻ることがあり、そのとき合流は**新しい値を「遅れて届いた
/// もの」と読んで捨てる**——画面には前のアカウントの数字が残り続ける（2026-09-14 申告）。
///
/// 値そのものを見ても、切り替わったのか遅れて届いたのかは**原理的に見分けられない**。
/// だから**誰の上限かを値の外に添える**。
///
/// # ダッシュボードのアカウントとは別物
///
/// [`SessionMeta`] の周りには既に「アカウント」（ダッシュボードの利用者）と
/// 「PC」（[`AgentId`]）が居る。**これはそのどちらでもない**——`~/.claude.json` が
/// 名乗る、claude 側のログインである。
///
/// # 中身を復元できる形で持たない
///
/// 突き合わせに要るのは**「前と同じか」だけ**で、誰であるかは要らない。だから
/// 元の識別子は運ばず、**一方向に潰した hex** だけを持つ。画面にもログにも出さない。
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ClaudeLoginFingerprint(pub String);

/// そのセッションが使った費用と手間（`/status` の Session 欄）。
///
/// # 費用をセント単位の整数で持つ理由
///
/// 【実測 2026-09-13】`cost.total_cost_usd` は**値によって型が変わる**——起動直後は
/// `int`（`0`）、1ターン後は `float`。**読むときは `as_f64` で受ける**（`as_u64` だけだと
/// 起動直後しか読めない）が、**持つのはセント単位の整数**にしてある。
///
/// 理由は2つ。**[`SessionMeta`] が `Eq` を導出している**ので `f64` を入れると壊れること。
/// そして**関門の鍵がどのみち丸めた形**であること——毎ターン動く小数をそのまま鍵にすると、
/// 関門が素通しになる。**画面に出すのもセント単位**（`$64.77`）なので、丸めて困らない。
///
/// # これはセッションに属する
///
/// [`RateLimits`] が PC の状態なのに対し、**費用はそのセッションのもの**である。
/// 出す場所が違う（あちらは PC の一覧、こちらはカード）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionCost {
    /// 合計費用。**セント単位**（上記）。
    ///
    /// **公式が「クライアント側で定価から計算しており、実際の請求と異なりうる」と
    /// 明記している。** 画面に出すときは、その断りを一緒に出すこと。
    pub total_cost_cents: i64,
    /// API を待っていた時間（ミリ秒）。
    pub total_api_duration_ms: u64,
    /// 始めてからの実時間（ミリ秒）。
    pub total_duration_ms: u64,
    /// 足した行数。
    pub total_lines_added: u64,
    /// 消した行数。
    pub total_lines_removed: u64,
}

/// 一覧画面の小窓1枚分の情報。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionMeta {
    pub card_id: CardId,
    pub project: ProjectId,
    pub claude_session_id: Option<ClaudeSessionId>,
    /// **`--resume` で頼んだ会話のID。** 起こすときに入れ、**二度と変えない**。
    ///
    /// # なぜ [`SessionMeta::claude_session_id`] と別に持つのか
    ///
    /// あちらは**いま動いている会話**で、フックが名乗るたびに張り替わる
    /// （`session_host_core::state` の張り替え）。**張り替え自体は正しい**——
    /// 動いている会話が変わったのだから、そう書くのが本当である。
    ///
    /// **間違っていたのは、張り替えた結果、頼んだIDがどこにも残らなくなることだった。**
    /// `--resume` した claude が別のIDを名乗ると、**元の会話のIDを持つ行が1つも
    /// 残らなくなり、呼び戻しの一覧から消える**（実測：記録の11%がこの形で壊れていた）。
    ///
    /// **とくに復旧（`revive`）で悪い。** あちらは新しいカードを採番せず**既にある
    /// カードを使い回す**ので、上書きされるのが**その会話が持つ唯一の行**になる。
    /// つまり「**復旧ボタンを押した結果、復旧しようとしていた会話が一覧から消える**」。
    ///
    /// # 誰が書くか
    ///
    /// **起こす側だけ**（`SessionStart::Resume` のときに1回）。フックでは**触らない**——
    /// 触ると、この欄を置いた意味がそのまま消える。
    ///
    /// # 履歴の乗り換え検出とは別物
    ///
    /// 同じ瞬間に `report_transcript_reset` も走るが、あちらが見ているのは
    /// **フックの `transcript_path`**（履歴ファイルの移動）で、こちらの元は
    /// **`--resume` に渡した引数**である。共起するだけで材料が違うので、
    /// 片方から他方を導けない。
    ///
    /// # [`SessionMeta::branched_from`] とも別物
    ///
    /// | | 何の性質か | 誰が知っているか |
    /// |---|---|---|
    /// | `branched_from` | **会話**の性質（あの会話から分かれた） | **サーバ**が記録からかぶせる |
    /// | `resumed_from` | **カードの起こし方**の性質（このIDで `--resume` した） | **セッションホスト**だけが知る |
    ///
    /// 枝分かれは `recall` を伴うので**両方が同時に付くことがある**が、
    /// **枝を作らない呼び戻しでも `resumed_from` は付く**。混同しないこと。
    ///
    /// # なぜ `#[serde(default)]` を書くのか
    ///
    /// **欄を持たない古い版の名乗りを `None` として受けるため。** これがあるので
    /// **版（`A2S_VERSION`）を上げなくてよい**——配ってある PC はそのまま繋がり、
    /// 新しい PC からだけこの欄が届く。
    #[serde(default)]
    pub resumed_from: Option<ClaudeSessionId>,
    /// いまの権限モード。
    ///
    /// `None` は「まだ分からない」— 起動時に指定せず、フックも端末フッタも
    /// まだ何も教えてくれていない状態。空欄にするのではなく **分からないことを
    /// 分からないと表示できる**ようにするための `Option`（`hooks_seen` と同じ理由）。
    pub permission_mode: Option<PermissionMode>,
    /// CLI が名乗った、いま動いているモデルのフルID（設計§4）。
    ///
    /// `None` は「モデルが無い」ではなく **まだ CLI が名乗っていない**。注入した
    /// `statusLine` が最初の値を送ってくるまでは必ずここから始まるので、画面は
    /// これを「不明」と出す。
    pub model: Option<ModelId>,
    /// 画面に出すモデルの名前（`Opus 5` など）。
    ///
    /// [`SessionMeta::model`] と2つ持つのは、**版番号をこちらで管理しないため**。
    /// 別名がどの版に解決されるかはプロバイダによって違う（`opus` は Anthropic API
    /// なら Opus 5、Microsoft Foundry なら Opus 4.6）ので、こちらの表には書けない。
    /// CLI が `statusLine` 経由で `display_name` をくれるので、それをそのまま出す。
    pub model_label: Option<String>,
    /// 切替を要求したが、まだ CLI が名乗り直していない値（設計§5 の楽観更新）。
    ///
    /// `statusLine` が走る契機に**モデル変更は入っていない**ので、`/model` を送った
    /// 直後は確定値が古いままになる。その間「押した手応え」を返すために要求値を先に
    /// 出すが、これは推測でしかないので確定値とは**別のフィールドに分けて持つ**。
    /// 画面はこれがあるあいだ、確定した値とは違う見た目にする。
    ///
    /// bool の印ではなく値そのものを持つのは、「Sonnet へ切替中」と具体的に出せるため。
    pub model_requested: Option<ModelId>,
    pub status: SessionStatus,
    /// ダッシュボードごと止まったカードが、止まる直前に何をしていたか。
    ///
    /// このとき [`SessionMeta::status`] は `Ended` で配る。`None` は「ふつうのカード」。
    /// 記録（DB）には持たず、サーバが配るときに被せる。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped_from: Option<SessionStatus>,
    /// 稼働中サブエージェント数。バッジ表示用で、status とは独立に増減する
    pub subagent_active: u32,
    pub last_activity_at: Timestamp,
    /// Stop フックの `last_assistant_message`。JSONL を読まずに小窓へ要約を出せる
    pub last_assistant_message: Option<String>,
    pub created_at: Timestamp,
    /// フックを1件でも受け取ったか（設計§11 の「フック未受信」警告の判定材料）。
    ///
    /// [`SessionStatus::Unknown`] には「フックが来ない」以外の理由もありうるので、
    /// *なぜ* 判断できないのかを画面に出すにはこの印が要る。フックが届かない原因は
    /// 設定の注入漏れやポートの塞がりで、利用者が直せるものが多い。
    pub hooks_seen: bool,
    /// どの PC のセッションか（セルフホスト化設計§3-1）。**ローカルモードは `None`**。
    ///
    /// 一覧に PC 名バッジを出すための材料（要件4-4「どの PC のセッションかは一覧で
    /// 判別できる」）。名前ではなく ID を運ぶのは、PC の名前が後から変わりうるため。
    pub agent_id: Option<AgentId>,
    /// この記録を持っている PC と、いま繋がっているか（セルフホスト化設計§6-3）。
    ///
    /// # なぜ [`SessionStatus`] の一種にしないのか
    ///
    /// 切断は「最後に知っていた状態」を**上書きする情報ではなく、その鮮度に関する
    /// 情報**だから。別の PC のカードは claude が動いたままかもしれないので、状態を
    /// 変えずに「古いこと」だけを示す——画面には「作業中（接続断）」と出る。
    ///
    /// ローカルモードの `false` は、**再起動前のカードが記録として戻ってきた**形
    /// （PTY は道連れで死んでいる）。こちらは配るときに状態を `Ended` にする
    /// （[`SessionMeta::stopped_from`]）。
    pub agent_connected: bool,
    /// 帰属アカウント名（表示用。セルフホスト化設計§3-1）。
    ///
    /// 権限そのものではない——**権限の源はペアリングトークン**（§8-5）で、これは
    /// 画面に出すための名前。ローカルモードはアカウントを表に出さないので `None`。
    pub account: Option<String>,
    /// `.agent-dashboard.toml` がこのセッションについて名乗ったアカウント名（設計§8-5）。
    ///
    /// # [`SessionMeta::account`] と分けて持つ理由
    ///
    /// あちらは**サーバが決めた帰属**、こちらは**セッションホストが申告した希望**。
    /// 同じ欄に入れると、上書きされたのか一致したのかを後から区別できなくなる。
    /// セルフホストでは食い違いが警告の材料になり、ローカルモードでは一覧の
    /// 絞り込み（攻撃者のいない自己整理機能）としてだけ働く。
    ///
    /// **持っていない権限は名乗れない。** ここに他人の名前を書いても帰属は動かない。
    pub toml_account: Option<String>,
    /// CLI が付けたセッションの名前（`--resume` の一覧に出るもの。設計§5-1）。
    ///
    /// `None` は「まだ付いていない」。名前は最初のターンのあとに付くので、
    /// **起こした直後は必ずここから始まる**。
    ///
    /// # なぜ `#[serde(default)]` を書くのか
    ///
    /// **動作としては要らない。** `Option` なので、欄を持たない古い版の名乗りでも
    /// serde が `None` として受ける（フェーズ1で実測。設計§5-1-1）。
    ///
    /// **それでも書くのは意図を残すため**である。属性が付いていれば「ここは欠けてよい欄だ」
    /// と1行で分かる。書かないでおくと、**型を `Option` から外した瞬間に静かに壊れる**——
    /// そのとき壊れるのは名前の表示ではなく、**カードの報告そのもの**である。
    #[serde(default)]
    pub session_title: Option<String>,
    /// **その枠の中での**カードの並び（並べ替え設計§9-2）。小さいほうが先。
    ///
    /// # セッションホストはこれを知らない
    ///
    /// 並びは**記録の側の性質**で、生まれた時刻や名前と同じ扱いになる。セッションホストは
    /// 0 を置いて名乗り、**サーバが記録の値で上書きする**。上書きしないと、報告が届く
    /// たびに並べ替えた結果が 0 へ戻る。
    ///
    /// # なぜ `#[serde(default)]` を書くのか
    ///
    /// 欄を持たない古い版の名乗りを 0 として受けるため。**版（`A2S_VERSION`）は
    /// 上げない**ので、配ってある PC はそのまま繋がり続ける。
    #[serde(default)]
    pub position: i32,
    /// **利用者が付けた名前**（名前付け設計§4）。`None` は「まだ付けていない」。
    ///
    /// CLI が付ける [`SessionMeta::session_title`] とは**別物**である。あちらは履歴に
    /// 書かれた `ai-title` を運んでいるだけで、パーサが読むたびに上書きされる。
    /// 同じ欄へ載せると、**名前を付けた直後に CLI の名前へ潰される**。
    ///
    /// # セッションホストはこれを知らない
    ///
    /// 名前は `ClaudeSessionId` に紐づく**記録の側の性質**で、[`SessionMeta::position`]
    /// と同じ扱いになる。セッションホストは `None` を置いて名乗り、**サーバが記録の値で
    /// かぶせる**。報告の値は捨てる。
    ///
    /// # なぜ `#[serde(default)]` を書くのか
    ///
    /// 欄を持たない古い版の名乗りを `None` として受けるため。**版（`A2S_VERSION`）は
    /// 上げない**ので、配ってある PC はそのまま繋がり続ける。
    #[serde(default)]
    pub nickname: Option<String>,
    /// **どの会話から分かれたか**（ブランチ設計§5-1）。`None` は「枝ではない」。
    ///
    /// # 印が付くのはカードではなく会話
    ///
    /// カードは乗り換え（`--resume` など）で中身が入れ替わるが、**「この会話はあの会話
    /// から分かれた」は会話そのものの性質**なので、[`SessionMeta::nickname`] と同じく
    /// `ClaudeSessionId` に紐づけて記録する。乗り換えても印は消えない。
    ///
    /// # セッションホストはこれを知らない
    ///
    /// 名前・並びと同じ**記録の側の性質**である。セッションホストは `None` を置いて
    /// 名乗り、**サーバが記録の値でかぶせる**。報告の値は捨てる。
    ///
    /// # なぜ `#[serde(default)]` を書くのか
    ///
    /// 欄を持たない古い版の名乗りを `None` として受けるため。**版（`A2S_VERSION`）は
    /// 上げない**ので、配ってある PC はそのまま繋がり続ける。
    #[serde(default)]
    pub branched_from: Option<ClaudeSessionId>,
    /// コンテキストウィンドウの使い具合（コンテキスト残量設計§2）。
    ///
    /// `None` は「**まだ分からない**」であって 0% ではない（[`ContextUsage`]）。
    ///
    /// # ここが値の正本である
    ///
    /// この値は専用の軽い便でも運ばれるが、**正本はこちら**に置く。軽い便は
    /// 「一部だけを更新する近道」でしかないので、**別の理由で全体の報告が飛んだときに
    /// この欄が空だと、画面のゲージがそこで「まだ分からない」へ戻ってしまう**。
    ///
    /// 状態（[`SessionMeta::status`]）とまったく同じ構造である——あちらも欄であり、
    /// かつ軽い便でも運ばれる。**片方だけに持たせると、もう片方が通ったときに食い違う。**
    ///
    /// # なぜ記録（DB）の列にしないのか
    ///
    /// **保存すると値が嘘になるから。** 落ちた瞬間の使用率が残るので、起こし直した
    /// 直後の空のセッションに前回の 87% が出る。[`SessionMeta::agent_connected`] を
    /// 列にしていないのと同じ判断で、「古い値が有用か、嘘か」で分けている。
    ///
    /// **書き込み量の話ではない**（記録は呼ばれれば行ごと書き直す）。回数を減らすのは
    /// セッションホスト側の関門の仕事で、こちらとは別の理由である。
    ///
    /// # なぜ `#[serde(default)]` を書くのか
    ///
    /// **欄を持たない古い版の名乗りを `None` として受けるため。** これがあるので
    /// **版（`A2S_VERSION`）を上げなくてよい**——配ってある PC はそのまま繋がり、
    /// 新しい PC からだけこの欄が届く。**必須の欄にすると、この耐性がそのまま消える。**
    #[serde(default)]
    pub context_usage: Option<ContextUsage>,
    /// **その PC の**使用上限（`/status` の横棒グラフ）。
    ///
    /// `None` は「**その PC でセッションが1本も走っていない**」。
    /// [`SessionMeta::context_usage`] の `None`（まだ分からない）**とは意味が違う**
    /// ——あちらは走っていても API を叩く前は空だが、こちらは走っていれば最初から
    /// 値がある【実測 2026-09-13】。**変わるのは意味であって、型ではない。**
    ///
    /// `#[serde(default)]` の理由は [`SessionMeta::context_usage`] と同じ。
    #[serde(default)]
    pub rate_limits: Option<RateLimits>,
    /// そのセッションが使った費用と手間。
    ///
    /// **[`SessionMeta::rate_limits`] とは宛先が違う**——あちらは PC の一覧、
    /// こちらはカードである。**同じ payload から届くが、属する相手が別**なので、
    /// 関門も別に置いてある。
    ///
    /// `#[serde(default)]` の理由は [`SessionMeta::context_usage`] と同じ。
    #[serde(default)]
    pub cost: Option<SessionCost>,
    /// そのセッションの**いまのエフォート**（`low`・`medium`・`high`・`xhigh`・`max`）。
    ///
    /// `None` は「**まだ分からない**」と「**そのモデルがエフォートを受け付けない**」の
    /// 両方を指す。`statusLine` はモデルが受け付けないとき欄ごと送ってこないので、
    /// 2つは線の上で区別がつかない（画面はどちらも無効の「—」で出す）。
    ///
    /// 運ぶのは文字列で、取り込む側（`session-host-core`）が5つ以外を捨てる。
    ///
    /// # ここが値の正本である
    ///
    /// 軽い便（[`crate::ws::ServerMessage::Effort`]）でも運ぶが、正本はこちらに置く
    /// ——理由は [`SessionMeta::context_usage`] と同じで、別の理由の全体報告で欄が
    /// 空だと画面の値が「まだ分からない」へ戻る。記録（DB）の列にもしない。
    ///
    /// `#[serde(default)]` の理由は [`SessionMeta::context_usage`] と同じ。
    #[serde(default)]
    pub effort: Option<String>,
    /// **いま利用者の答えを待っている確認**（選択式の質問・権限確認・プラン承認）。
    ///
    /// 構造化ビューから答えるための窓口。確認が並んで届いたときは列の先頭だけがここに載り、
    /// 後ろの件数は [`PendingPrompt::waiting`] に入る。
    /// 記録（DB）の列にはしない——フックが応答を待っている間だけ意味があり、落ちた
    /// 瞬間のものが残ると、起こし直した後に答えられない確認が出る。
    ///
    /// 軽い便（[`crate::ws::ServerMessage::Prompt`]）でも運ぶが、正本はこちらに置く
    /// ——別の理由の全体報告で欄が空だと、画面の確認がそこで消える。
    ///
    /// `#[serde(default)]` の理由は [`SessionMeta::context_usage`] と同じ。`None` のときは
    /// 線に何も乗らない。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_prompt: Option<PendingPrompt>,
    /// **フックの確認でも rewind でもない、TUI の選択のダイアログ**が出ているときのその画面
    /// （操作の強化 画面の中継）。
    ///
    /// 質問・権限確認・プラン承認はフックで答えられる（[`SessionMeta::pending_prompt`]）。
    /// それ以外のダイアログ（信頼の確認・MCP の入力要求・アンケートなど）は構造化ビューでは
    /// 読めないので、画面の文字をそのまま渡し、キーを押せるようにする安全網。
    ///
    /// [`SessionMeta::pending_prompt`] と同じ流儀：**DB へ書かない**・無いときは欄ごと省く・
    /// 軽い便（[`crate::ws::ServerMessage::ScreenRelay`]）でも運ぶが正本はこちら。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screen_relay: Option<ScreenRelay>,
}

/// 画面の中継で運ぶ、TUI の選択のダイアログの画面（[`SessionMeta::screen_relay`]）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScreenRelay {
    /// ダイアログの範囲（最大60行。区切りの行が無い画面は末尾24行。各行の末尾の空白は削ってある）
    pub text: String,
    /// この画面が出ていると見なした時刻（他の `Timestamp` と同じミリ秒）
    pub requested_at: Timestamp,
    /// **ダイアログが画面から消えたのを最初に見た**ことを知らせる印。消えたと決めるまでの
    /// ちらつき抑えの間、画面に残して配り直す（キーを押せない見た目にさせるため）。見えて
    /// いるのに押せるように見えていた間の、押したキーが次の画面（入力欄など）へ入るのを防ぐ
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fading: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rev: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub styled: Option<Vec<Vec<RelaySpan>>>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub decides: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelaySpan {
    pub t: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fg: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bg: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub b: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub d: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub i: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub u: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub v: bool,
}

/// rewind で選ぶ操作（TUI の選択肢の1つに当たる）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RewindAction {
    /// `Restore code and conversation`
    RestoreBoth,
    /// `Restore conversation`
    RestoreConversation,
    /// `Restore code`（ファイルの編集が無い発言には無い選択肢）
    RestoreCode,
    /// `Summarize from here`
    SummarizeFrom,
    /// `Summarize up to here`
    SummarizeUpTo,
}

impl RewindAction {
    /// 記録に書く綴り。**JSON の綴りと同じ。**
    pub fn as_str(self) -> &'static str {
        match self {
            Self::RestoreBoth => "restore_both",
            Self::RestoreConversation => "restore_conversation",
            Self::RestoreCode => "restore_code",
            Self::SummarizeFrom => "summarize_from",
            Self::SummarizeUpTo => "summarize_up_to",
        }
    }

    /// TUI の選択肢に出る文言。**画面の行をこの文言で探す**（番号の位置には頼らない）。
    pub fn tui_label(self) -> &'static str {
        match self {
            Self::RestoreBoth => "Restore code and conversation",
            Self::RestoreConversation => "Restore conversation",
            Self::RestoreCode => "Restore code",
            Self::SummarizeFrom => "Summarize from here",
            Self::SummarizeUpTo => "Summarize up to here",
        }
    }

    /// コードの巻き戻しに関わる（ファイルの編集が無い発言には選択肢が無い）。
    pub fn touches_code(self) -> bool {
        matches!(self, Self::RestoreBoth | Self::RestoreCode)
    }
}

/// 巻き戻す発言の指定。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RewindTarget {
    /// TUI のメニュー（発言の一覧）の**最新を 0** とした順番。
    ///
    /// **決め手にしない。** 本物の `/rewind` の一覧には、`/model haiku` のようなコマンドも
    /// 1行として並び、画面が数えた順番とずれる。[`RewindTarget::same_text_after`] が付いて
    /// いれば、サーバは番号を見ずに本文で歩く。付いていない古い画面だけが、この番号で動く
    pub nth_from_latest: u32,
    /// 突き合わせ用の、発言の本文の先頭（60文字まで）。**画面の一覧の該当行がこれで
    /// 始まらなければ、確定せずに止める**（別の発言を巻き戻さないため）
    pub text_head: String,
    /// 同じ枝で、この発言より**後ろにある**、同じ本文の先頭（[`RewindTarget::text_head`]）の
    /// 人の発言の数。サーバは一覧を最新の側から1行ずつ読み、本文が合う行をこの数 + 1 個目で
    /// 止まる。**コマンドの行は本文が合わないので数えない。** 欠けていれば古い画面（番号で動く）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub same_text_after: Option<u32>,
}

/// rewind の結果（利用者へそのまま見せられる形）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RewindOutcome {
    pub ok: bool,
    /// 利用者向けの短い説明（日本語）
    pub message: String,
    /// 入力欄へ戻った本文
    #[serde(default)]
    pub restored_text: Option<String>,
    /// 止めたときの画面の末尾の文字
    #[serde(default)]
    pub stopped_screen: Option<String>,
}

/// 答えを待っている確認の種類（[`PendingPrompt::kind`]）。**ツール名から決める。**
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptKind {
    /// `AskUserQuestion`（選択式の質問）
    Question,
    /// 権限確認（`AskUserQuestion`・`ExitPlanMode` 以外のツール）
    Permission,
    /// `ExitPlanMode`（プラン承認）
    Plan,
}

impl PromptKind {
    pub fn from_tool(tool_name: &str) -> Self {
        match tool_name {
            "AskUserQuestion" => Self::Question,
            "ExitPlanMode" => Self::Plan,
            _ => Self::Permission,
        }
    }

    /// 記録に書く綴り。**JSON の綴りと同じ。**
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Question => "question",
            Self::Permission => "permission",
            Self::Plan => "plan",
        }
    }
}

/// いま答えを待っている確認1件（構造化ビューの操作の強化 設計§2-1）。
///
/// フックの `PermissionRequest` の入力を、そのまま画面へ運ぶ形にしたもの。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingPrompt {
    /// フックの1回ごとに新しく採番する。**答えはこれで照合する**（古い画面からの答えで
    /// 別の確認を許可してしまわないため）。
    pub request_id: String,
    pub kind: PromptKind,
    pub tool_name: String,
    /// フックの `tool_input` をそのまま。
    pub tool_input: serde_json::Value,
    /// フックの `permission_suggestions` の要素をそのまま。無ければ空。
    #[serde(default)]
    pub suggestions: Vec<serde_json::Value>,
    /// フックの `permission_mode` の値のまま。無ければ欄ごと省く。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    pub requested_at: Timestamp,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub subagent: bool,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub waiting: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<PromptNotice>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromptNotice {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reason: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_deny_at: Option<Timestamp>,
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

/// 質問1つぶんの答え。`values` が複数なら、フックへは `", "` で繋いで返す。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuestionAnswer {
    pub question: String,
    pub values: Vec<String>,
}

/// プラン承認の後の権限モード。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanApproveMode {
    /// 自動で進める（`auto`）
    Auto,
    /// 1つずつ確認する（`default`）
    Manual,
}

/// 確認への答え（構造化ビューの操作の強化 設計§2-3）。`kind` で見分ける。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PromptAnswer {
    /// 選択式の質問への答え
    Question { answers: Vec<QuestionAnswer> },
    /// 許可。`suggestion` があれば `suggestions[n]` を `updatedPermissions` として添える
    Allow {
        #[serde(default)]
        suggestion: Option<u32>,
    },
    /// 拒否。`message` は Claude へそのまま届く。`interrupt` なら会話ごと中断する
    Deny {
        #[serde(default)]
        message: Option<String>,
        #[serde(default)]
        interrupt: bool,
    },
    /// プランの承認
    PlanApprove { mode: PlanApproveMode },
    /// プランの修正依頼
    PlanRevise { message: String },
}

impl PromptAnswer {
    /// 記録に書く綴り。**JSON の綴りと同じ。**
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Question { .. } => "question",
            Self::Allow { .. } => "allow",
            Self::Deny { .. } => "deny",
            Self::PlanApprove { .. } => "plan_approve",
            Self::PlanRevise { .. } => "plan_revise",
        }
    }
}

/// エフォートとして受け付ける5つの段階（`/effort` の引数）。
///
/// **`ultracode` は含めない。** `statusLine` は `xhigh` として出すので、読む側にも
/// 切り替える側にも現れない。
pub const EFFORT_LEVELS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// 利用者が付けたものの**宛先**（名前付け設計§3-2）。
///
/// 名前もメモも「人がカードへ付けたもの」で、**宛先が1つの値として表せていれば
/// 画面も口も記録も1組で済む**。入れ物の形は違う（名前は欄1つ、メモは表1つ）ので
/// **入れ物は共有しない**——共有するのはこの型と、記録側を正とする作法だけである。
///
/// | 枝 | 何を指すか |
/// |---|---|
/// | [`AnnotationTarget::Global`] | どのセッションにも紐づかない、アカウントに1つのもの |
/// | [`AnnotationTarget::Session`] | 1つの CLI セッション |
///
/// # なぜ `CardId` ではなく `ClaudeSessionId` なのか
///
/// **乗り換えても付いてこなければならない**（名前付け要件4）。カードは `--resume` で
/// 別のセッションへ移れるので、カードに紐づけると**別のセッションに前の名前が残る**。
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum AnnotationTarget {
    /// アカウントに1つ。特定のセッションに紐づかない。
    Global,
    /// 1つの CLI セッション。
    Session {
        /// 宛先の CLI セッション。
        claude_session_id: ClaudeSessionId,
    },
}

/// 過去のセッション1本（名前付け設計§6-2）。
///
/// `GET /api/sessions/past` が返す行。**カードではなく CLI セッション**を表しているので
/// `CardId` を持たない——同じセッションを指すカードが複数あることがあり（乗り換えの
/// 履歴）、どれを代表にするかは意味を持たないため。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PastSession {
    /// 呼び戻す先。**これが一覧の同一性**（同じIDの行は1つに畳んである）。
    pub claude_session_id: ClaudeSessionId,
    /// 利用者が付けた名前。`None` は付けていない
    pub nickname: Option<String>,
    /// CLI が付けた名前。名前が無いときに薄く出す側
    pub session_title: Option<String>,
    /// 作業ディレクトリ。**起こすときはサーバがここから引く**（ブラウザは運ばない）
    pub project: ProjectId,
    /// どの PC のものか。ローカルモードは `None`
    pub agent_id: Option<AgentId>,
    /// 記録に残っている権限モード。**画面が既定として使うだけ**で、起こすときは選び直せる
    pub permission_mode: Option<PermissionMode>,
    /// 最後に動いた時刻。並びを決める
    pub last_activity_at: Timestamp,
    /// **履歴が実在するか**（設計§8-5）。
    ///
    /// | 値 | 意味 |
    /// |---|---|
    /// | `Some(true)` | 確かめて在った |
    /// | `Some(false)` | 確かめて無かった。**一覧から外す** |
    /// | `None` | **確かめていない**（PC が繋がっていない・版が古い・時間切れ） |
    ///
    /// **`None` を「無い」と混同しないこと。** 記録を消したら復元できないので、
    /// 確かめられていないものは残したまま「確かめていない」と出す。
    pub exists: Option<bool>,
}

/// 利用者が付けた名前の長さの上限（名前付け設計§10）。
///
/// カードは幅 294px・両側の余白 12px ずつ・字の大きさ 12px なので、**日本語で約22文字、
/// 英数字で約40文字**で「…」に切れる。ここはその9倍ほどで、**長い名前を書きたい人を
/// 止めず、記録に無制限のものを入れない**線として置いてある。
///
/// **画面ではなく保存側で断る。** 画面だけで止めると CLI から入る。
pub const NICKNAME_MAX_CHARS: usize = 200;

/// 受け取った名前を整える。断るべきものは `Err` で理由を返す（名前付け設計§10）。
///
/// | 決め | 何をするか |
/// |---|---|
/// | 前後の空白 | 落とす |
/// | 空になったもの | `Ok(None)` ——「消す」と同義 |
/// | 改行を含む | **断る。** カードは1行で「…」に切る作りなので、切った先が読めなくなる |
/// | [`NICKNAME_MAX_CHARS`] を超える | **断る** |
///
/// 数えるのは**文字**であってバイトではない。日本語で 200 文字書ける。
pub fn normalize_nickname(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.contains(['\n', '\r']) {
        return Err("名前に改行は使えません".to_string());
    }
    let chars = trimmed.chars().count();
    if chars > NICKNAME_MAX_CHARS {
        return Err(format!(
            "名前が長すぎます（{chars} 文字。{NICKNAME_MAX_CHARS} 文字まで）"
        ));
    }
    Ok(Some(trimmed.to_string()))
}

impl SessionMeta {
    /// このカードを起こし直せるか（接続断のカードを復旧ボタンで戻す 設計§3-1・§3-4）。
    ///
    /// 規則は1つ——**いま操作できる実体が無く、かつ戻す先がある。**
    ///
    /// | 何 | なぜ |
    /// |---|---|
    /// | `!agent_connected` | PC が居ない、または**PC は居るがそのカードを持っていない**。繋ぎ直しのとき、サーバはその PC の全カードを一旦倒し、報告し直されたものだけ戻す。だから起き直して失われたカードは、PC が繋がっていても倒れたまま残る |
    /// | `status` が `Ended` | 擬似ターミナルが実際に消えた。PC は繋がっていることもある |
    /// | `claude_session_id` がある | `--resume` に渡す先。無ければ戻しようが無い |
    ///
    /// **構成で分岐しない。** ローカルの再起動・セッションホストの再起動・サーバだけの
    /// 再起動の3通りが、この1つの規則で表せる（サーバだけ落とした場合は PC が繋ぎ直して
    /// 自分で印を戻すので、そもそも対象にならない）。
    ///
    /// # ここに置いた理由
    ///
    /// **Rust 側で判定が要る場所が2つある**——サーバの断り（`server_core::ws`）と、
    /// CLI の `session revive --all` の絞り込み。2箇所に書くと、片方だけ直したときに
    /// 「CLI では飛ばされるのにサーバは通す」が起きる。
    ///
    /// ブラウザ側（TypeScript）は同じ規則を書き直す。**突き合わせる台帳は作らない**
    /// （設計§3-3）——ずれても「押せてしまってサーバが断る」に倒れるだけで、
    /// 危険側には倒れないため。
    pub fn revivable(&self) -> bool {
        !self.alive() && self.claude_session_id.is_some()
    }

    /// いま動いている実体があるか。**「生きたカード」はどこで数えるときもこれを使う。**
    pub fn alive(&self) -> bool {
        self.agent_connected && !matches!(self.status, SessionStatus::Ended { .. })
    }
}

/// JSONL レコードの `uuid` に対応するノードID。
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct NodeId(pub String);

impl fmt::Display for NodeId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

/// ツールコールの完了状態。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    /// tool_use は観測したが対応する toolUseResult がまだ来ていない
    Pending,
    Ok,
    Error,
}

/// 親のツールコールにぶら下がるサブエージェントの参照情報。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubagentRef {
    pub agent_type: String,
    /// `<セッションID>/subagents/agent-*.jsonl` へのパス
    pub transcript_path: String,
    pub spawn_depth: u32,
}

/// その発言を**誰が入れたか**（`人が打っていないものを、人の発言として出さない` 設計§1）。
///
/// **記録が名乗っている。** 推測しているのではなく、`origin.kind` ／ `promptSource` ／
/// `isMeta` ／ `isSidechain` のどれかが積極的に申告した内容を写している。
///
/// # 既定が [`MessageOrigin::Unmarked`] であること
///
/// この値は**2つの状況を同時に表す**。
///
/// 1. 今日のパーサが見て、**印が1つも無かった**（設計§1-1 の #12）
/// 2. **この欄を知らない版が書いた古い行**（[`Node::UserMessage::origin`] の
///    `#[serde(default)]` が効いた場合）
///
/// 2つを同じ値にできるのは、**どちらも「従来どおり人として出す」に倒したから**である
/// （設計§2-2）。分けようとすると「パーサが決して出さない変種」が要り、**型で守れない
/// 約束**が1つ増える。
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MessageOrigin {
    /// 記録が何も名乗っていない。**従来どおり人の発言として出す**（安全側）
    #[default]
    Unmarked,
    /// 人が打った（`origin.kind == "human"`、または `promptSource` が `typed` / `queued`）
    Human,
    /// 他セッションからの連絡。`name` は送り主のセッション名
    Peer {
        #[serde(default)]
        name: Option<String>,
    },
    /// サブエージェントの完了通知
    TaskNotification,
    /// フックなどが差し込んだ文
    Injected,
    /// 圧縮された要約（`isCompactSummary`）
    CompactSummary,
    /// SDK が起動時に渡した指示
    Sdk,
    /// サブエージェントへ渡した指示（`isSidechain`）
    SubagentPrompt,
    /// 人が止めた印（`[Request interrupted by user]` などの定型文）
    Interrupted,
    /// **記録は名乗ったが、こちらが知らない名前**（実測で `coordinator` と
    /// `unclassified` がある。設計§2-3）。
    ///
    /// 丸めずに名前のまま運ぶ。[`Node::Unknown`] が未知の**種別**に対してやっていることを、
    /// **欄の粒度**で同じようにやる——丸めると、記録が名乗ったことを捨てることになる。
    Other { name: String },
}

impl MessageOrigin {
    /// 人の発言として出すか（設計§1-1）。
    ///
    /// **`Unmarked` は人の側である。** 印が無いものを機械と読むことは、要件が明示的に
    /// 禁じている（「`origin` を推測で補わない。欄が無ければ人として出す」）。
    pub fn is_human(&self) -> bool {
        matches!(self, Self::Human | Self::Unmarked)
    }
}

/// スラッシュコマンドとして打たれた発言（設計§3）。
///
/// **記録は2レコードに分かれている。** 本体が `<command-name>` などのタグを持ち、
/// 展開後の中身は**別のレコード**（`isMeta` ＋ `parentUuid` が本体を指す）で来る。
/// ここはその2つを1つにまとめたもので、**画面は組み立てるだけで済む**。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SlashCommand {
    /// 打ったままの形（`/名前` または `/名前 引数`）。**生のタグは入らない**
    pub typed: String,
    /// 展開後の中身（コマンド／スキルの本文）。
    ///
    /// **無いほうが多数派である。** 実測でコマンド本体1782件のうち展開があるのは
    /// 604件（34%）だけで、`/clear` `/model` のような組み込みには展開が無い（設計§3-4）。
    #[serde(default)]
    pub expansion: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueEnd {
    /// claude が読んだ
    Read,
    /// 読まれる前に、入力欄へ引き戻された
    Withdrawn,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueuedImage {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubagentProgress {
    pub outcome: SubagentOutcome,
    pub started_at: Timestamp,
    pub last_at: Timestamp,
    pub tool_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<ModelId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubagentOutcome {
    Running,
    Completed,
    Failed,
    Cancelled,
    Stopped,
    #[serde(other)]
    Unknown,
}

/// 正規化イベントモデル。transcript-parser の出力単位（設計§3）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Node {
    UserMessage {
        text: String,
        /// 誰が入れたか（`人が打っていないものを、人の発言として出さない` 設計§2-1）。
        ///
        /// `#[serde(default)]` は [`Node::Image`] と同じ理由——`transcript_nodes.payload`
        /// はこの型を丸ごと JSON で持つので、欄を必須にすると**この欄を知らない版が
        /// 書いた行が解けなくなる**。既定は [`MessageOrigin::Unmarked`]（＝人の側）。
        #[serde(default)]
        origin: MessageOrigin,
        /// スラッシュコマンドとして打たれたときの、打った形と展開後の中身。
        ///
        /// **`text` とは別に持つ。** `text` には打った形が入るので画面はそのまま出せるが、
        /// 「これはコマンドである」ことと展開の有無は、字面からではなくここで分かる。
        #[serde(default)]
        command: Option<SlashCommand>,
        /// **読まれる前に取り消されたか**（設計§15）。
        ///
        /// 送ったが、アシスタントが返し始める前に人が止めた発言である。合図は
        /// **後続の中断マーカーが `interruptedMessageId` を持たないこと**——
        /// あれはアシスタントのメッセージ ID なので、**持っていれば返し始めていた**。
        ///
        /// 実測で分離している（この PJT 全体）——**持たない4件は人の発言から中央値
        /// 2.2秒**（最大9.8）で止まり、**持つ6件は中央値15.9秒**（最小10.4）だった。
        /// **時間では判定しない**。記録が名乗っているものを使う（§1 と同じ）。
        ///
        /// 欄に `#[serde(default)]` を付ける理由は [`Node::AssistantText::error`] と同じ。
        #[serde(default)]
        cancelled: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        supersedes: Option<NodeId>,
    },
    AssistantText {
        text: String,
        /// **この本文が API のエラーとして書かれたものか**
        /// （`人が打っていないものを、人の発言として出さない` 設計§14）。
        ///
        /// **記録が自分で名乗った印（`isApiErrorMessage`）だけを立てる。** 字面で
        /// 見分けようとすると、`No response requested.` のような**エラーでない
        /// 短い返事**を巻き込む——実測でこの2つは見た目が同じで、欄だけが違う。
        /// 名乗りを使う考え方は §1 と同じである。
        ///
        /// 欄に `#[serde(default)]` を付けるのは、**古い記録を読み直すため**。
        /// `transcript_nodes.payload` はこの型を丸ごと JSON で持つので、欄を必須に
        /// すると**この欄を知らない版が書いた行が解けなくなる**。既定は「エラーでない」。
        #[serde(default)]
        error: bool,
    },
    /// アシスタントの思考（`thinking` ブロック）。
    ///
    /// 実データでは assistant の content ブロックの相当数を占めるため、受け皿が無いと
    /// 思考が丸ごと [`Node::Unknown`] に落ちる。表示は既定で折り畳む想定。
    Thinking { text: String },
    ToolCall {
        name: String,
        input: serde_json::Value,
        result: Option<serde_json::Value>,
        status: ToolStatus,
        /// サブエージェントを起動するツールの場合、子ツリーのマウント先情報が入る
        subagent: Option<SubagentRef>,
    },
    Subagent {
        agent_type: String,
        spawn_depth: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        progress: Option<SubagentProgress>,
    },
    /// 送った画像（`メッセージに画像を添付できるようにする` 設計§10-1）。
    ///
    /// **画像そのものは載せない。** 載せるのは置き場所・媒体型・元の名前だけで、
    /// 絵は履歴を開いたときに生ファイルの口から取り返す（§10-3）。base64 を
    /// ここへ載せると、履歴を1画面ぶん配るたびに画像が丸ごと線に乗る——
    /// 実測で20枚のターン1本が 854,952 バイトになっている（§19 前提2）。
    ///
    /// **`path` は `None` になりうる。** claude がクリップボードから直に受けた画像には
    /// ディスク上の置き場所が無く、置き場所を運ぶ相棒レコードも出ない（§21 読み替え1）。
    /// そのときは**絵は出せないが「画像があった」ことは出せる**。
    ///
    /// 欄に `#[serde(default)]` を付けるのは、**古い記録を読み直すため**。
    /// `transcript_nodes.payload` はこの型を丸ごと JSON で持っているので、
    /// 欄を必須にすると、この種別を知らない版が書いた行が解けなくなる。
    Image {
        #[serde(default)]
        path: Option<String>,
        #[serde(default)]
        media_type: Option<String>,
        /// 利用者が付けていた名前。**ディスク上の採番した名前とは別物**（§5）
        #[serde(default)]
        file_name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        number: Option<u32>,
    },
    /// 待ち行列に入ったが、まだ読まれていない指示
    /// （`queue-operation` の `enqueue`。作業中に送った追加メッセージ 設計§3-1）。
    ///
    /// **これは発言ではない。** 誰が書いたかを記録が名乗っていない
    /// （`queue-operation` に `origin` は実測 0/72,058 件）。名乗るのは読まれたあとの
    /// `user` レコードのほうで、あちらは `origin.kind` と `promptSource` を持つ。
    /// だから**人の発言と同じ器へ入れない**。
    ///
    /// **[`Node::UserMessage`] のほうには、あとから名乗り（[`MessageOrigin`]）が付いた**
    /// （`人が打っていないものを、人の発言として出さない`）。**それでもこの種別を
    /// そちらへ寄せない**のは理由が別だからである——あちらは「記録が名乗ったことを写す」
    /// 欄で、こちらは**名乗る材料が記録に無い**。`Unmarked` で入れると
    /// 「印が無い＝人」という安全側の既定に乗ってしまい、**まだ人と分かっていないものが
    /// 人として出る**。
    QueuedMessage {
        text: String,
        /// 待ち行列から出たか。**出たら行にしない**（同じ本文が本物と二重に並ばないため）。
        ///
        /// 単一ノードを消す経路は [`crate::ipc::ParserEvent`] にも
        /// [`crate::ws::ServerMessage`] にも DB にもブラウザのストアにも無い。
        /// **消す代わりに、ここを立てて畳む**（設計§4）。
        ///
        /// `#[serde(default)]` は [`Node::Image`] と同じ理由——`transcript_nodes.payload`
        /// はこの型を丸ごと JSON で持つので、欄を必須にすると欄を知らない版が書いた行が
        /// 解けなくなる。
        #[serde(default)]
        taken: bool,
        /// この PC から送った画像の置き場所。記録には番号しか載らないので、送った側が付ける。
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        images: Vec<QueuedImage>,
        /// 待ちから出た理由。記録から決まらないとき（古い記録・あふれた行）は付けない。
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ended: Option<QueueEnd>,
    },
    /// 寛容パースの受け皿。未知の type / 構造はすべてここへ写像する。
    ///
    /// このバリアントがあるおかげで、パーサは共有境界（このクレート）を変更せずに
    /// 新フォーマットへ対応できる。自己修復の変更範囲を transcript-parser だけに
    /// 限定するための要（設計§14 の引き継ぎ事項1）。
    Unknown {
        record_type: String,
        raw: serde_json::Value,
    },
}

/// スレッディング層が組み立てるツリーの1ノード。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TreeNode {
    pub id: NodeId,
    pub parent: Option<NodeId>,
    pub node: Node,
    pub ts: Timestamp,
    /// 何本目の会話の枝に属するか（0 始まり）。
    ///
    /// `/rewind` は JSONL を物理的に巻き戻さず、**同じファイルの末尾に2つ目の根として
    /// 追記する**（設計§16 の実測）。そのため巻き戻して捨てたはずのやりとりも履歴に
    /// 残り続ける。番号を振っておくと、画面が「最新の枝以外は畳む」判断をできる。
    ///
    /// 増えるのは本体ファイルに `parentUuid` を持たないユーザ発言が現れたとき。
    /// サブエージェントのファイルは、起動元のツールコールの枝を引き継ぐ。
    #[serde(default)]
    pub branch: u32,
}

#[cfg(test)]
mod tests {
    // テスト名は日本語で書いている。英大文字（JSON 等）が混ざると snake_case 判定に
    // 引っかかるだけで実害はないため、このモジュールに限って許可する。
    #![allow(non_snake_case)]

    use super::*;
    use serde_json::json;

    /// 古い PC は新しい4欄を送ってこない（寝ているカードばかりなのに、メモリ不足で
    /// セッションを起こせない 設計§5）。**版を上げずに読めること。**
    #[test]
    fn 資源の新しい欄が欠けた古いPCの答えも読める() {
        let old = json!({
            "total_mb": 16000, "available_mb": 12000, "swap_free_mb": 0,
            "estimate_mb": 780, "headroom_mb": 2048, "fits_now": 12,
            "host_free_mb": null, "counted_mb": null
        });
        let resources: HostResources = serde_json::from_value(old).expect("読めること");
        assert_eq!(resources.host_free_state, None);
        assert_eq!(resources.host_free_age_sec, None);
        assert_eq!(resources.host_free_error, None);
        assert_eq!(resources.effective_mb, None);
        // あと何秒新しいか（実装レビュー第2回 Astra 5）も、送ってこない PC では欠ける
        assert_eq!(resources.host_free_fresh_for_sec, None);
    }

    /// 外側の様子の綴りは4つ（画面と CLI が読む）。
    #[test]
    fn 外側の様子は小文字の綴りで運ぶ() {
        for (state, text) in [
            (HostFreeState::Fresh, "fresh"),
            (HostFreeState::Stale, "stale"),
            (HostFreeState::Checking, "checking"),
            (HostFreeState::Failed, "failed"),
        ] {
            assert_eq!(
                serde_json::to_value(state).expect("書けること"),
                json!(text)
            );
        }
    }

    /// **知らない綴りは `Unknown` で解ける**（実装レビュー Fable 2）。新しい PC が状態を
    /// 足しても、古いサーバは資源の答えを丸ごと捨てない。
    ///
    /// 列挙だけでなく `HostResources` 丸ごとで見る——壊れていたのは「状態の欄1つが
    /// 読めないせいで、答え全体が解けない」ことだった。
    #[test]
    fn 外側の様子の知らない綴りはUnknownで解け資源の答えは捨てない() {
        let newer = json!({
            "total_mb": 16000, "available_mb": 12000, "swap_free_mb": 0,
            "estimate_mb": 780, "headroom_mb": 2048, "fits_now": 3,
            "host_free_mb": 6000, "counted_mb": 6000,
            "host_free_age_sec": 4, "host_free_state": "throttled",
            "host_free_error": null, "effective_mb": 6000
        });
        let resources: HostResources =
            serde_json::from_value(newer).expect("★知らない状態の綴りで、資源の答えごと解けない");
        assert_eq!(resources.host_free_state, Some(HostFreeState::Unknown));
        assert_eq!(resources.fits_now, Some(3), "ほかの欄は読めたまま");
        assert_eq!(
            serde_json::from_value::<HostFreeState>(json!("throttled")).expect("読めること"),
            HostFreeState::Unknown
        );
        // 知っている綴りは今までどおり
        assert_eq!(
            serde_json::from_value::<HostFreeState>(json!("fresh")).expect("読めること"),
            HostFreeState::Fresh
        );
    }

    fn roundtrip<T>(value: &T) -> T
    where
        T: Serialize + for<'de> Deserialize<'de>,
    {
        let text = serde_json::to_string(value).expect("シリアライズできること");
        serde_json::from_str(&text).expect("デシリアライズできること")
    }

    #[test]
    fn id型はJSONでは裸の値として表現される() {
        let card = CardId::new();
        let text = serde_json::to_string(&card).unwrap();
        assert_eq!(text, format!("\"{}\"", card.0));

        let project = ProjectId("/home/example/dev/app".to_string());
        assert_eq!(
            serde_json::to_string(&project).unwrap(),
            "\"/home/example/dev/app\""
        );
    }

    /// 起こし直しの判定を当てるための1枚。**既定は「動いている、戻す先つき」**——
    /// つまり戻せない側から始める。ここを戻せる側にすると、条件を1つ落とした実装でも
    /// 全部通ってしまう。
    fn 生きたカード() -> SessionMeta {
        SessionMeta {
            card_id: CardId::new(),
            project: ProjectId("/home/example/dev/app".to_string()),
            claude_session_id: Some(ClaudeSessionId::new()),
            resumed_from: None,
            permission_mode: None,
            model: None,
            model_label: None,
            model_requested: None,
            status: SessionStatus::Working,
            stopped_from: None,
            subagent_active: 0,
            last_activity_at: 0,
            last_assistant_message: None,
            created_at: 0,
            hooks_seen: true,
            agent_id: None,
            agent_connected: true,
            account: None,
            toml_account: None,
            session_title: None,
            position: 0,
            nickname: None,
            branched_from: None,
            context_usage: None,
            effort: None,
            pending_prompt: None,
            screen_relay: None,
            rate_limits: None,
            cost: None,
        }
    }

    #[test]
    fn 実体があるカードは起こし直せない() {
        // 走っている claude を畳んでから起こし直すことになる。押した人には
        // 「戻した」としか見えないので、規則の側で塞ぐ（設計§3-5）
        assert!(!生きたカード().revivable());
    }

    #[test]
    fn 接続断のカードは起こし直せる() {
        let mut meta = 生きたカード();
        meta.agent_connected = false;
        assert!(meta.revivable(), "抜け殻がこの機能の本命");
    }

    #[test]
    fn 終了したカードはPCが繋がっていても起こし直せる() {
        // 擬似ターミナルが実際に消えた側。PC は繋がったままのことがある
        let mut meta = 生きたカード();
        meta.status = SessionStatus::Ended { ok: true };
        assert!(meta.revivable());
        meta.status = SessionStatus::Ended { ok: false };
        assert!(meta.revivable(), "異常終了も戻せる側");
    }

    #[test]
    fn 生きたカードは繋がっていて終わっていないものだけ() {
        assert!(生きたカード().alive());
        let mut 切れた = 生きたカード();
        切れた.agent_connected = false;
        assert!(!切れた.alive());
        for ok in [true, false] {
            let mut 終わった = 生きたカード();
            終わった.status = SessionStatus::Ended { ok };
            assert!(!終わった.alive());
        }
    }

    #[test]
    fn 止まる前の状態は無ければ線に載せず欠けていても読める() {
        let mut meta = 生きたカード();
        let text = serde_json::to_string(&meta).unwrap();
        assert!(!text.contains("stopped_from"), "{text}");
        assert_eq!(serde_json::from_str::<SessionMeta>(&text).unwrap(), meta);
        meta.stopped_from = Some(SessionStatus::Working);
        let text = serde_json::to_string(&meta).unwrap();
        assert!(
            text.contains(r#""stopped_from":{"kind":"working"}"#),
            "{text}"
        );
        assert_eq!(serde_json::from_str::<SessionMeta>(&text).unwrap(), meta);
    }

    #[test]
    fn 呼び戻す先を持たないカードは起こし直せない() {
        // `--resume` に渡す値が無い。実体が無くても戻しようが無い
        let mut meta = 生きたカード();
        meta.agent_connected = false;
        meta.claude_session_id = None;
        assert!(!meta.revivable());
    }

    #[test]
    fn session_statusは全バリアントが往復する() {
        let all = [
            SessionStatus::Starting,
            SessionStatus::Working,
            SessionStatus::WaitingPermission,
            SessionStatus::WaitingSubagents,
            SessionStatus::WaitingInput,
            SessionStatus::Stalled,
            SessionStatus::Ended { ok: true },
            SessionStatus::Ended { ok: false },
            SessionStatus::Unknown,
        ];
        for status in all {
            assert_eq!(roundtrip(&status), status);
        }
    }

    #[test]
    fn session_metaが往復する() {
        let meta = SessionMeta {
            card_id: CardId::new(),
            project: ProjectId("/home/example/dev/app".to_string()),
            claude_session_id: Some(ClaudeSessionId::new()),
            resumed_from: None,
            permission_mode: Some(PermissionMode::new("acceptEdits")),
            model: Some(ModelId::new("claude-opus-5")),
            model_label: Some("Opus 5".to_string()),
            model_requested: Some(ModelId::new("sonnet")),
            status: SessionStatus::WaitingPermission,
            stopped_from: None,
            subagent_active: 2,
            last_activity_at: 1_700_000_000_000,
            last_assistant_message: Some("実装が完了しました".to_string()),
            created_at: 1_699_999_000_000,
            hooks_seen: true,
            agent_id: Some(AgentId::new()),
            agent_connected: false,
            account: Some("mao".to_string()),
            toml_account: None,
            session_title: None,
            position: 0,
            nickname: None,
            branched_from: None,
            context_usage: None,
            effort: None,
            pending_prompt: None,
            screen_relay: None,
            rate_limits: None,
            cost: None,
        };
        assert_eq!(roundtrip(&meta), meta);
    }

    #[test]
    fn session_metaのPCまわりは省略できない() {
        // TypeScript 側と手で二重に定義しているので（PJTガイドライン）、片方だけ
        // 直しても Rust は通ってしまう。**JSON の形そのもの**を突き合わせて、
        // 増えた4つが確かに線を渡っていることを見る
        let meta = SessionMeta {
            card_id: CardId(uuid::uuid!("00000000-0000-0000-0000-000000000001")),
            project: ProjectId("/p".to_string()),
            claude_session_id: None,
            resumed_from: None,
            permission_mode: None,
            model: None,
            model_label: None,
            model_requested: None,
            status: SessionStatus::Working,
            stopped_from: None,
            subagent_active: 0,
            last_activity_at: 1,
            last_assistant_message: None,
            created_at: 1,
            hooks_seen: false,
            agent_id: None,
            agent_connected: true,
            account: None,
            toml_account: None,
            session_title: None,
            position: 0,
            nickname: None,
            branched_from: None,
            context_usage: None,
            effort: None,
            pending_prompt: None,
            screen_relay: None,
            rate_limits: None,
            cost: None,
        };
        assert_eq!(
            serde_json::to_string(&meta).unwrap(),
            r#"{"card_id":"00000000-0000-0000-0000-000000000001","project":"/p","claude_session_id":null,"resumed_from":null,"permission_mode":null,"model":null,"model_label":null,"model_requested":null,"status":{"kind":"working"},"subagent_active":0,"last_activity_at":1,"last_assistant_message":null,"created_at":1,"hooks_seen":false,"agent_id":null,"agent_connected":true,"account":null,"toml_account":null,"session_title":null,"position":0,"nickname":null,"branched_from":null,"context_usage":null,"rate_limits":null,"cost":null,"effort":null}"#
        );
    }

    #[test]
    fn 残量の欄が無い報告も受かる() {
        /*
            **版を上げずに欄を足すための約束**（コンテキスト残量設計§2）。この欄を
            知らない古いセッションホストは送ってこないので、`#[serde(default)]` が
            効いていないと**その PC からの報告が1件も受からなくなる**——繋がっている
            のにカードが1枚も出ない、という形で表に出る。

            **この耐性があるから A2S の版を上げずに済んでいる。** 必須欄にした瞬間、
            古い PC と新しいサーバの組み合わせが壊れる。
        */
        let 欄を持たない報告 = r#"{"card_id":"00000000-0000-0000-0000-000000000001","project":"/p","claude_session_id":null,"resumed_from":null,"permission_mode":null,"model":null,"model_label":null,"model_requested":null,"status":{"kind":"working"},"subagent_active":0,"last_activity_at":1,"last_assistant_message":null,"created_at":1,"hooks_seen":false,"agent_id":null,"agent_connected":true,"account":null,"toml_account":null,"session_title":null,"position":0,"nickname":null,"branched_from":null}"#;
        let meta: SessionMeta = serde_json::from_str(欄を持たない報告).expect("欄が無くても受かる");
        // **欄が無いことと、値が無いことは同じ扱いでよい。** どちらも「まだ分からない」
        // であって 0% ではない
        assert_eq!(meta.context_usage, None);
        // エフォートの欄も同じ。**必須にすると、欄を持たない古い PC の報告が全部落ちる**
        assert_eq!(meta.effort, None);
    }

    #[test]
    fn エフォートは段階の文字列で往復し_5段階が決まっている() {
        let mut meta = 生きたカード();
        meta.effort = Some("xhigh".to_string());
        assert_eq!(roundtrip(&meta).effort.as_deref(), Some("xhigh"));
        meta.effort = None;
        assert_eq!(roundtrip(&meta).effort, None);
        assert_eq!(EFFORT_LEVELS, ["low", "medium", "high", "xhigh", "max"]);
    }

    #[test]
    fn 残量は割合と実数の両方を運ぶ() {
        // 対になる TypeScript 側：`web/src/lib/protocol.test.ts` の
        // `SessionMeta はコンテキスト残量を運ぶ`。
        //
        // **実数（分子・分母）も運ぶ**のは、画面が `241.5k / 1m` を従として出すため。
        // 割合だけにすると、自前で割り直すことになり `/context` と1ずれる
        let mut meta = 生きたカード();
        meta.context_usage = Some(ContextUsage {
            used_percentage: 24,
            total_input_tokens: 241_479,
            context_window_size: 1_000_000,
        });
        let back = roundtrip(&meta);
        let usage = back.context_usage.expect("残量が往復する");
        assert_eq!(usage.used_percentage, 24);
        assert_eq!(usage.total_input_tokens, 241_479);
        assert_eq!(usage.context_window_size, 1_000_000);

        // 「まだ分からない」も往復する（`/compact` の直後・起こした直後）
        meta.context_usage = None;
        assert_eq!(roundtrip(&meta).context_usage, None);
    }

    #[test]
    fn session_metaは利用者が付けた名前を運ぶ() {
        // 対になる TypeScript 側：`web/src/lib/protocol.test.ts` の
        // `SessionMeta は利用者が付けた名前を運ぶ`。
        let mut meta = 生きたカード();
        meta.nickname = Some("あとで直すやつ".to_string());
        assert_eq!(roundtrip(&meta).nickname.as_deref(), Some("あとで直すやつ"));

        // 付けていないカードはここを通る
        meta.nickname = None;
        assert_eq!(roundtrip(&meta).nickname, None);
    }

    #[test]
    fn 利用者の名前とcliの名前は別々に残る() {
        // **これが別表にした理由そのもの**（名前付け設計§4-1）。同じ欄へ載せると、
        // パーサが `ai-title` を運んだ瞬間に利用者の名前が消える。
        let mut meta = 生きたカード();
        meta.nickname = Some("あとで直すやつ".to_string());
        meta.session_title = Some("TODOを完了に変更し作業内容をまとめる".to_string());
        let back = roundtrip(&meta);
        assert_eq!(back.nickname.as_deref(), Some("あとで直すやつ"));
        assert_eq!(
            back.session_title.as_deref(),
            Some("TODOを完了に変更し作業内容をまとめる"),
            "片方がもう片方を潰さない"
        );
    }

    #[test]
    fn 名前の決まりは保存側で断る() {
        // 画面だけで止めると CLI から入る（名前付け設計§10）
        assert_eq!(
            normalize_nickname("  あとで直すやつ  ").unwrap().as_deref(),
            Some("あとで直すやつ"),
            "前後の空白は落とす"
        );
        assert_eq!(
            normalize_nickname("   ").unwrap(),
            None,
            "空白だけは「付いている」扱いにしない"
        );
        assert_eq!(normalize_nickname("").unwrap(), None, "空は消すと同義");
        assert!(
            normalize_nickname("上の行\n下の行").is_err(),
            "改行は断る。カードは1行で切るので、切った先が読めなくなる"
        );
        assert!(
            normalize_nickname(&"あ".repeat(NICKNAME_MAX_CHARS)).is_ok(),
            "上限ちょうどは通る"
        );
        assert!(
            normalize_nickname(&"あ".repeat(NICKNAME_MAX_CHARS + 1)).is_err(),
            "上限を1文字でも超えたら断る"
        );
        // 数えるのは文字であってバイトではない。日本語で 200 文字書ける
        assert!(
            "あ".repeat(NICKNAME_MAX_CHARS).len() > NICKNAME_MAX_CHARS,
            "この主張が意味を持つのは、日本語がバイトでは溢れるから"
        );
    }

    #[test]
    fn session_metaはセッション名を運ぶ() {
        // 対になる TypeScript 側：`web/src/lib/protocol.test.ts` の
        // `SessionMeta はセッション名を運ぶ`。**型はどちらも手書き**なので、片方だけ
        // 直すと「繋がるのに名前だけ出ない」形で静かに壊れる。
        let mut meta = 生きたカード();
        meta.session_title = Some("TODOを完了に変更し作業内容をまとめる".to_string());
        let back = roundtrip(&meta);
        assert_eq!(
            back.session_title.as_deref(),
            Some("TODOを完了に変更し作業内容をまとめる")
        );

        // 起こした直後は必ずここを通る。名前は最初のターンのあとに CLI が付ける
        meta.session_title = None;
        assert_eq!(roundtrip(&meta).session_title, None);
    }

    #[test]
    fn 名前の欄を持たない古い名乗りも実物の型で解ける() {
        // **実物の [`SessionMeta`] に対する主張**。下の実験用の型は「属性を外したら
        // どうなるか」を残すためのもので、こちらは**いま配ってある PC が名乗る形が
        // 本当に解けること**を見る（設計§5-1・フェーズ1の引き継ぎ）。
        //
        // ここが落ちるなら、繋いである古い PC の**カードの報告そのものが届かない**。
        let 名前の欄が無い古い名乗り = r#"{"card_id":"00000000-0000-0000-0000-000000000001","project":"/p","claude_session_id":null,"permission_mode":null,"model":null,"model_label":null,"model_requested":null,"status":{"kind":"working"},"subagent_active":0,"last_activity_at":1,"last_assistant_message":null,"created_at":1,"hooks_seen":false,"agent_id":null,"agent_connected":true,"account":null,"toml_account":null}"#;
        let meta: SessionMeta =
            serde_json::from_str(名前の欄が無い古い名乗り).expect("古い名乗りが解けること");
        assert_eq!(meta.card_id.0.as_u128(), 1);
        assert_eq!(meta.session_title, None, "名前は空として受ける");
        assert_eq!(meta.status, SessionStatus::Working, "他の欄は今までどおり");
    }

    /// 「新しい欄を足すとき、古い名乗りが解けなくなるのはどういう形か」を実行できる形で
    /// 残すための3つ。**製品コードではない。**
    ///
    /// # なぜ実物の [`SessionMeta`] では書けないのか
    ///
    /// 欄を足して既定を付けた瞬間、「**付けなかったらどうなるか**」は表現できなくなる。
    /// 属性が要る理由を残せるのはこの形だけなので、捨てずに置く
    /// （`一覧のカードのレイアウトを変える` 設計§5-1）。
    ///
    /// カードの報告は PC からサーバへ `SessionMeta` を**丸ごと**運ぶので、古い版の PC が
    /// 名乗る JSON には新しい欄が無い。ここを外すと**そのカードの報告そのものが届かない**。
    // この1つだけ欄を読まない。**解けないことを確かめる相手**なので、解けた値が手に入る
    // 機会が原理的に無い。読める形にすると「解けてしまった」ことを見逃す。
    #[allow(dead_code)]
    #[derive(Debug, Deserialize)]
    struct 既定の無い必須欄 {
        card_id: CardId,
        /// **わざと `#[serde(default)]` を付けていない。** `Option` でもない。
        session_title: String,
    }

    #[derive(Debug, Deserialize)]
    struct 既定を書いていないOptionの欄 {
        card_id: CardId,
        /// こちらも `#[serde(default)]` を書いていない。**`Option` であることだけが違う。**
        session_title: Option<String>,
    }

    #[derive(Debug, Deserialize)]
    struct 既定を付けた欄 {
        card_id: CardId,
        #[serde(default)]
        session_title: String,
    }

    /// 古い版のセッションホストが名乗る形（新しい欄を持たない）。
    const 欄の無い古い名乗り: &str = r#"{"card_id":"00000000-0000-0000-0000-000000000001"}"#;

    #[test]
    fn 既定の無い欄は古い名乗りを丸ごと落とす() {
        let err = serde_json::from_str::<既定の無い必須欄>(欄の無い古い名乗り)
            .expect_err("必須欄が欠けているので解けないこと");
        // **名前が出ないどころか、カードの報告そのものが届かなくなる**——欄1つのために
        // JSON が丸ごと解けなくなる、という壊れ方をする
        assert!(
            err.to_string().contains("session_title"),
            "欠けた欄の名前が理由に出ること: {err}"
        );
    }

    #[test]
    fn Optionの欄は既定を書かなくても古い名乗りで空になる() {
        // **設計§5-1 の前提を1つ訂正するテスト。** serde は欠けた欄を
        // `missing_field` で埋めようとし、その口が `Option` を `None` として受ける。
        // つまり `Option<T>` にしておけば `#[serde(default)]` は**動作としては要らない**。
        //
        // それでも書くのは**意図を残すため**である。この属性が付いていれば、次に読む人が
        // 「ここは欠けてよい欄だ」と1行で分かる。動作に効かないから書かない、にすると、
        // 型を `Option` から外した瞬間に静かに壊れる。
        let parsed: 既定を書いていないOptionの欄 =
            serde_json::from_str(欄の無い古い名乗り).expect("古い名乗りが解けること");
        assert_eq!(parsed.card_id.0.as_u128(), 1);
        assert_eq!(parsed.session_title, None);
    }

    #[test]
    fn 既定を付ければ古い名乗りが解けて欄は空になる() {
        let parsed: 既定を付けた欄 =
            serde_json::from_str(欄の無い古い名乗り).expect("古い名乗りが解けること");
        assert_eq!(parsed.card_id.0.as_u128(), 1);
        assert_eq!(parsed.session_title, "");
    }

    /// 名乗りの欄を足す前の版が書いた `user_message` の行。
    ///
    /// **`transcript_nodes.payload` はこの型を丸ごと JSON で持つ**ので、実際に DB へ
    /// 入っているのはこの形である（`人が打っていないものを、人の発言として出さない` 設計§2-1）。
    const 名乗りの欄が無い古い行: &str = r#"{"kind":"user_message","text":"前の版で書いた発言"}"#;

    #[test]
    fn 名乗りの欄を持たない古い行が解ける() {
        // ここが落ちると、**版を戻した瞬間に履歴が丸ごと読めなくなる**。
        // `version restart` で前の版へ戻せる作りなので、これは実際に起きる
        let node: Node = serde_json::from_str(名乗りの欄が無い古い行).expect("古い行が解けること");
        let Node::UserMessage { text, .. } = &node else {
            panic!("user_message として解けること");
        };
        assert_eq!(text, "前の版で書いた発言");
    }

    /// エラーの印を足す前の版が書いた `assistant_text` の行（設計§14-1）。
    const エラーの欄が無い古い行: &str = r#"{"kind":"assistant_text","text":"Request timed out"}"#;

    #[test]
    fn エラーの欄を持たない古い行は解けてエラーでない側へ倒れる() {
        // **本文がエラーらしく見えても、印が無ければエラーにしない。** ここを
        // 「字が `Request timed out` ならエラー」に変えると、**利用者が同じ字を
        // 引用しただけのもの**まで赤くなる（設計§1-4 と同じ形の危険）
        let node: Node = serde_json::from_str(エラーの欄が無い古い行).expect("古い行が解けること");
        assert_eq!(
            node,
            Node::AssistantText {
                text: "Request timed out".to_string(),
                error: false,
            }
        );
    }

    #[test]
    fn 名乗りの欄が無ければ名乗り無しとして受ける() {
        let node: Node = serde_json::from_str(名乗りの欄が無い古い行).expect("古い行が解けること");
        let Node::UserMessage {
            origin, command, ..
        } = &node
        else {
            panic!("user_message として解けること");
        };
        assert_eq!(
            *origin,
            MessageOrigin::Unmarked,
            "既定は名乗り無し。**機械にしてはいけない**——古い行が全部琥珀になる"
        );
        assert_eq!(*command, None, "コマンドの欄も既定は空");
    }

    #[test]
    fn 名乗り無しは人の側に倒れる() {
        // 設計§1-3。**印が無いものを機械と読むことは要件が明示的に禁じている**
        assert!(
            MessageOrigin::Unmarked.is_human(),
            "印が1つも無い記録は人として出す（安全側）"
        );
        assert!(MessageOrigin::Human.is_human());
        assert!(
            !MessageOrigin::Peer { name: None }.is_human(),
            "名乗ったものは名乗ったとおりに扱う"
        );
        assert!(!MessageOrigin::Sdk.is_human());
        assert!(
            !MessageOrigin::Other {
                name: "coordinator".to_string()
            }
            .is_human(),
            "知らない名前でも、名乗っている以上は人ではない"
        );
    }

    #[test]
    fn 知らない名乗りは名前を持ったまま往復する() {
        // 設計§2-3。丸めると**記録が名乗ったことを捨てる**ことになる
        let node = Node::UserMessage {
            text: "通知".to_string(),
            origin: MessageOrigin::Other {
                name: "coordinator".to_string(),
            },
            command: None,
            cancelled: false,
            supersedes: None,
        };
        let text = serde_json::to_string(&node).expect("書けること");
        let back: Node = serde_json::from_str(&text).expect("読めること");
        assert_eq!(back, node, "知らない名前がそのまま戻ること");
    }

    #[test]
    fn 巻き戻しの印は無いとき書き出さず_欄を知らない行も読める() {
        let plain = Node::UserMessage {
            text: "やって".to_string(),
            origin: MessageOrigin::Human,
            command: None,
            cancelled: false,
            supersedes: None,
        };
        let text = serde_json::to_string(&plain).expect("書けること");
        assert!(
            !text.contains("supersedes"),
            "巻き戻していない発言の JSON は従来のまま: {text}"
        );

        let old_row = r#"{"kind":"user_message","text":"やって","origin":{"kind":"human"}}"#;
        let back: Node = serde_json::from_str(old_row).expect("欄を知らない版の行も読めること");
        assert_eq!(back, plain);

        let marked = Node::UserMessage {
            text: "言い直し".to_string(),
            origin: MessageOrigin::Human,
            command: None,
            cancelled: false,
            supersedes: Some(NodeId("11111111-0000-4000-8000-000000000001.0".to_string())),
        };
        let text = serde_json::to_string(&marked).expect("書けること");
        let back: Node = serde_json::from_str(&text).expect("読めること");
        assert_eq!(back, marked, "印が往復すること");
    }

    #[test]
    fn session_metaは知らない欄を黙って読み飛ばす() {
        // 逆向き——**新しい PC ＋ 古いサーバ**。`deny_unknown_fields` を持たないので通る。
        // **A2S の版交渉に手を入れずに済む根拠がこれである**（設計§5-1）。
        //
        // 混ぜる欄の名前を、フェーズ2 で足す `session_title` に**しない**。あれは足した
        // 瞬間に「知らない欄」ではなくなり、このテストは何も確かめなくなる。
        let text = r#"{"card_id":"00000000-0000-0000-0000-000000000001","project":"/p","claude_session_id":null,"permission_mode":null,"model":null,"model_label":null,"model_requested":null,"status":{"kind":"working"},"subagent_active":0,"last_activity_at":1,"last_assistant_message":null,"created_at":1,"hooks_seen":false,"agent_id":null,"agent_connected":true,"account":null,"toml_account":null,"まだ存在しない欄":1}"#;
        let meta: SessionMeta =
            serde_json::from_str(text).expect("知らない欄が混ざっても解けること");
        assert_eq!(meta.card_id.0.as_u128(), 1);
        assert_eq!(meta.status, SessionStatus::Working);
    }

    #[test]
    fn パーサとの契約の版はノードの形を変えたときだけ上がる() {
        // **ここを上げると、自己修復が差し替えた古いパーサを抱えている機械で、
        // 構造化ビューが丸ごと縮退する**（設計§3-2）。だから安売りしない。
        //
        // **報告を1つ足すだけでは上げない。** 受け口（`session-host-core/src/parser.rs`）は
        // 知らない [`crate::ipc::ParserEvent`] を警告1行で捨てるので、古い PC 側は落ちない
        // ——名前が出ないだけで、履歴も状態も無傷である（`ai-title` の工事はこれで据え置いた）。
        //
        // **[`Node`] の形を変えたときは上げる。** 知らない `kind` は解けないので、古い core は
        // **その `Nodes` に載っていたノードを丸ごと捨て、読み位置も進めない**——名前が出ない
        // のではなく、**その範囲の履歴が静かに死ぬ**（作業中に送った追加メッセージ 設計§3-3
        // で 1 → 2）。
        //
        // **この数字を動かすときは、どちら側の理由なのかを必ず書くこと。**
        assert_eq!(crate::ipc::PROTOCOL_VERSION, 2);
    }

    #[test]
    fn 申告したアカウントと帰属したアカウントは別々に運ばれる() {
        // 同じ欄に入れると、**上書きされたのか一致したのか**を後から区別できない。
        // 「持っていない権限は名乗れない」（§8-5）を確かめる側が、申告の原文を
        // 見られなくなる
        let meta = SessionMeta {
            toml_account: Some("よその人".to_string()),
            account: Some("わたし".to_string()),
            ..SessionMeta {
                card_id: CardId::new(),
                project: ProjectId("/p".to_string()),
                claude_session_id: None,
                resumed_from: None,
                permission_mode: None,
                model: None,
                model_label: None,
                model_requested: None,
                status: SessionStatus::Unknown,
                stopped_from: None,
                subagent_active: 0,
                last_activity_at: 0,
                last_assistant_message: None,
                created_at: 0,
                hooks_seen: false,
                agent_id: None,
                agent_connected: false,
                account: None,
                toml_account: None,
                session_title: None,
                position: 0,
                nickname: None,
                branched_from: None,
                context_usage: None,
                effort: None,
                pending_prompt: None,
                screen_relay: None,
                rate_limits: None,
                cost: None,
            }
        };
        let back = roundtrip(&meta);
        assert_eq!(back.account.as_deref(), Some("わたし"));
        assert_eq!(back.toml_account.as_deref(), Some("よその人"));
    }

    #[test]
    fn manualは正規値のdefaultへ寄せられる() {
        // CLI では manual、フックと設定では default。混ざると「起動したモードと
        // フックが言うモードが違う」ように見えるので、運ぶ値は片方へ寄せる
        assert_eq!(PermissionMode::new("manual").as_str(), "default");
        assert_eq!(PermissionMode::new("default").as_str(), "default");
    }

    #[test]
    fn モデルは裸の文字列として運ばれ知らない値も通る() {
        // モデルは権限モードよりずっと頻繁に増える。知らない値で落ちてはいけない
        // （列挙型にしない理由そのもの）
        let known = ModelId::new("claude-opus-5");
        assert_eq!(roundtrip(&known), known);
        assert_eq!(
            serde_json::to_string(&known).unwrap(),
            r#""claude-opus-5""#,
            "裸の文字列として運ばれること"
        );

        let unknown = ModelId::new("まだ知らないモデル");
        assert_eq!(unknown.as_str(), "まだ知らないモデル");
        assert_eq!(roundtrip(&unknown), unknown);
    }

    #[test]
    fn 確定したモデルと切替を要求した値は別のフィールドで運ばれる() {
        // 楽観更新した値が確定値と同じ顔をすると、CLI に拒否されたときに
        // 画面が嘘をつき続ける（設計§5）
        let meta = SessionMeta {
            card_id: CardId::new(),
            project: ProjectId("/home/example/dev/app".to_string()),
            claude_session_id: None,
            resumed_from: None,
            permission_mode: None,
            model: Some(ModelId::new("claude-haiku-4-5")),
            model_label: Some("Haiku 4.5".to_string()),
            model_requested: Some(ModelId::new("opus")),
            status: SessionStatus::Working,
            stopped_from: None,
            subagent_active: 0,
            last_activity_at: 1,
            last_assistant_message: None,
            created_at: 1,
            hooks_seen: false,
            agent_id: None,
            agent_connected: true,
            account: None,
            toml_account: None,
            session_title: None,
            position: 0,
            nickname: None,
            branched_from: None,
            context_usage: None,
            effort: None,
            pending_prompt: None,
            screen_relay: None,
            rate_limits: None,
            cost: None,
        };
        let back = roundtrip(&meta);
        assert_eq!(back.model, meta.model);
        assert_eq!(back.model_requested, meta.model_requested);
        assert_ne!(
            back.model, back.model_requested,
            "確定値と要求値が同じ入れ物に潰れていないこと"
        );
    }

    #[test]
    fn まだ名乗っていないモデルはnullとして運ばれる() {
        // 「モデルが無い」ではなく「まだ CLI が名乗っていない」を表す null。
        // フロントの `ModelId | null` と1対1で対応させるため、キーごと消してはいけない
        let meta = SessionMeta {
            card_id: CardId::new(),
            project: ProjectId("/tmp".to_string()),
            claude_session_id: None,
            resumed_from: None,
            permission_mode: None,
            model: None,
            model_label: None,
            model_requested: None,
            status: SessionStatus::Starting,
            stopped_from: None,
            subagent_active: 0,
            last_activity_at: 1,
            last_assistant_message: None,
            created_at: 1,
            hooks_seen: false,
            agent_id: None,
            agent_connected: true,
            account: None,
            toml_account: None,
            session_title: None,
            position: 0,
            nickname: None,
            branched_from: None,
            context_usage: None,
            effort: None,
            pending_prompt: None,
            screen_relay: None,
            rate_limits: None,
            cost: None,
        };
        let text = serde_json::to_string(&meta).unwrap();
        assert!(text.contains(r#""model":null"#), "実際: {text}");
        assert!(text.contains(r#""model_label":null"#), "実際: {text}");
        assert!(text.contains(r#""model_requested":null"#), "実際: {text}");
    }

    #[test]
    fn 知らないモードはそのまま運ばれる() {
        // CLI がモードを増やしても古いダッシュボードが落ちないこと（列挙型にしない理由）
        let unknown = PermissionMode::new("まだ知らないモード");
        assert_eq!(unknown.as_str(), "まだ知らないモード");
        assert_eq!(roundtrip(&unknown), unknown);
        assert_eq!(
            serde_json::to_string(&unknown).unwrap(),
            r#""まだ知らないモード""#,
            "裸の文字列として運ばれること"
        );
    }

    #[test]
    fn 版は3つ組の大小で並ぶ() {
        // **文字列比較だと 0.10.0 < 0.9.0 になる。** ここが逆だと、一覧で新しい版が
        // 古い版の上に来なくなる
        let mut versions = [
            VersionId::new("0.9.0"),
            VersionId::new("0.10.0"),
            VersionId::new("0.1.2"),
            VersionId::new("1.0.0"),
        ];
        versions.sort();
        let sorted: Vec<&str> = versions.iter().map(VersionId::as_str).collect();
        assert_eq!(sorted, ["0.1.2", "0.9.0", "0.10.0", "1.0.0"]);
    }

    #[test]
    fn 三つ組として読めない版は末尾へ置かれる() {
        // 並び順が分からないことと、選べないことは別（設計§2）。落ちずに末尾へ寄せる
        let mut versions = [
            VersionId::new("0.2.0-rc1"),
            VersionId::new("1.0.0"),
            VersionId::new("nightly"),
            VersionId::new("0.9.0"),
        ];
        versions.sort();
        let sorted: Vec<&str> = versions.iter().map(VersionId::as_str).collect();
        assert_eq!(
            sorted,
            ["0.9.0", "1.0.0", "0.2.0-rc1", "nightly"],
            "読める版が先、読めない版は綴り順で末尾"
        );

        assert_eq!(VersionId::new("0.1.1").triple(), Some((0, 1, 1)));
        assert_eq!(VersionId::new("0.1").triple(), None, "3つに満たない");
        assert_eq!(VersionId::new("0.1.1.1").triple(), None, "4つ目がある");
        assert_eq!(VersionId::new("0.1.x").triple(), None, "数字でない");
    }

    #[test]
    fn 版の一覧の1行が往復する() {
        // REST の応答なので**4箇所同期は要らない**（設計§15 で ServerMessage に載せないと
        // 決めた）。Rust 側で往復することだけを見る
        let entry = VersionEntry {
            version: VersionId::new("0.1.1"),
            origin: VersionOrigin::Stored,
            path: "/home/example/.local/state/agentdashboard/versions/0.1.1/agentdashboard"
                .to_string(),
            usable: true,
            running: false,
            selected: true,
            size_bytes: 29_884_416,
            reason: None,
        };
        assert_eq!(roundtrip(&entry), entry);

        let text = serde_json::to_string(&entry).unwrap();
        assert!(
            text.contains(r#""version":"0.1.1""#),
            "版は裸の文字列: {text}"
        );
        assert!(
            text.contains(r#""origin":"stored""#),
            "出どころは小文字: {text}"
        );
    }

    #[test]
    fn 選べない理由も往復する() {
        // 理由は「選択肢から消さずに添える」ためのもの（設計§14）。落ちると
        // 画面には選べない版が理由なしで並ぶ
        let entry = VersionEntry {
            version: VersionId::new("0.1.0"),
            origin: VersionOrigin::Installed,
            path: "/home/example/.local/bin/agentdashboard".to_string(),
            usable: false,
            running: false,
            selected: false,
            size_bytes: 0,
            reason: Some("3本の版が食い違っています".to_string()),
        };
        assert_eq!(roundtrip(&entry), entry);
    }

    #[test]
    fn nodeは全バリアントが往復する() {
        let nodes = vec![
            Node::UserMessage {
                text: "テストを流して".to_string(),
                origin: MessageOrigin::Human,
                command: None,
                cancelled: false,
                supersedes: None,
            },
            // 名乗りとコマンドを持つ形も往復させる。**画面はこちらを読む**
            Node::UserMessage {
                text: "/pjt_read".to_string(),
                origin: MessageOrigin::Peer {
                    name: Some("sample-peer-session".to_string()),
                },
                command: Some(SlashCommand {
                    typed: "/pjt_read".to_string(),
                    expansion: Some("このPJTの仕様を把握せよ".to_string()),
                }),
                cancelled: false,
                supersedes: None,
            },
            Node::AssistantText {
                text: "了解しました".to_string(),
                error: false,
            },
            Node::Thinking {
                text: "まず失敗しているテストを確認する".to_string(),
            },
            Node::ToolCall {
                name: "Edit".to_string(),
                input: json!({ "old_string": "a", "new_string": "b" }),
                result: Some(json!({ "ok": true })),
                status: ToolStatus::Ok,
                subagent: None,
            },
            // サブエージェント起動ツールの実名は v2.1.220 の実データでは `Agent`
            Node::ToolCall {
                name: "Agent".to_string(),
                input: json!({ "prompt": "調査して" }),
                result: None,
                status: ToolStatus::Pending,
                subagent: Some(SubagentRef {
                    agent_type: "Explore".to_string(),
                    transcript_path: "subagents/agent-001.jsonl".to_string(),
                    spawn_depth: 1,
                }),
            },
            Node::Subagent {
                agent_type: "Explore".to_string(),
                spawn_depth: 1,
                progress: None,
            },
            Node::Subagent {
                agent_type: "Explore".to_string(),
                spawn_depth: 2,
                progress: Some(SubagentProgress {
                    outcome: SubagentOutcome::Stopped,
                    started_at: 1,
                    last_at: 2,
                    tool_count: 3,
                    model: None,
                    effort: None,
                }),
            },
            Node::QueuedMessage {
                text: "あとで直して".to_string(),
                taken: false,
                images: vec![QueuedImage {
                    path: "/a.png".to_string(),
                    number: Some(3),
                }],
                ended: None,
            },
            Node::QueuedMessage {
                text: "あとで直して".to_string(),
                taken: true,
                images: Vec::new(),
                ended: Some(QueueEnd::Withdrawn),
            },
            // **`queue-operation` はもう未知ではない**（設計§2-1 で行を作る側へ移した）。
            // 例に使い続けると、次に読む人が分類を取り違える
            Node::Unknown {
                record_type: "atis-latch".to_string(),
                raw: json!({ "type": "atis-latch", "未知フィールド": 1 }),
            },
        ];
        for node in &nodes {
            assert_eq!(&roundtrip(node), node);
        }
    }

    #[test]
    fn 待ちの行はtakenが欠けていれば畳まれていない扱いになる() {
        // [`Node::Image`] と同じ理由——`transcript_nodes.payload` はこの型を丸ごと JSON で
        // 持つので、**欄を知らない版が書いた行**を読み直せる必要がある（設計§3-1）
        let node: Node = serde_json::from_str(r#"{"kind":"queued_message","text":"あとで"}"#)
            .expect("taken が無くても解けること");
        assert_eq!(
            node,
            Node::QueuedMessage {
                text: "あとで".to_string(),
                taken: false,
                images: Vec::new(),
                ended: None,
            }
        );
    }

    #[test]
    fn サブエージェントの行は状態の欄が無くても解け_知らない状態はunknownになる() {
        let old: Node =
            serde_json::from_str(r#"{"kind":"subagent","agent_type":"Explore","spawn_depth":1}"#)
                .expect("状態を知らない版が書いた行も解けること");
        assert_eq!(
            old,
            Node::Subagent {
                agent_type: "Explore".to_string(),
                spawn_depth: 1,
                progress: None,
            }
        );
        assert_eq!(
            serde_json::to_value(&old).expect("書ける"),
            json!({"kind":"subagent","agent_type":"Explore","spawn_depth":1})
        );

        let progress: SubagentProgress = serde_json::from_value(json!({
            "outcome": "paused", "started_at": 1, "last_at": 2, "tool_count": 0
        }))
        .expect("知らない状態でも解けること");
        assert_eq!(progress.outcome, SubagentOutcome::Unknown);
        assert_eq!(
            serde_json::to_value(SubagentOutcome::Cancelled).expect("書ける"),
            json!("cancelled")
        );
    }

    #[test]
    fn 未知レコードは生データを保持したまま往復する() {
        // 寛容パースの肝：知らない構造でも情報を落とさずに運べること
        let raw = json!({
            "type": "brand-new-type",
            "nested": { "deep": [1, 2, { "x": null }] },
        });
        let node = Node::Unknown {
            record_type: "brand-new-type".to_string(),
            raw: raw.clone(),
        };
        match roundtrip(&node) {
            Node::Unknown { raw: restored, .. } => assert_eq!(restored, raw),
            other => panic!("Unknown 以外になった: {other:?}"),
        }
    }

    #[test]
    fn tree_nodeが往復する() {
        let node = TreeNode {
            id: NodeId("11111111-2222-3333-4444-555555555555".to_string()),
            parent: Some(NodeId("00000000-0000-0000-0000-000000000000".to_string())),
            node: Node::AssistantText {
                text: "done".to_string(),
                error: false,
            },
            ts: 1_700_000_000_123,
            branch: 1,
        };
        assert_eq!(roundtrip(&node), node);
    }
}
