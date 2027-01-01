//! セッションホスト ⇄ ダッシュボードサーバのメッセージ（セルフホスト化設計§4）。
//!
//! ブラウザ向けの [`crate::ws`] とは**別のプロトコル**にしてある。同じ列挙を使い回すと
//! 方向の意味論が濁り（`Spawn` は誰から誰へ？）、セッションホスト固有の知らせ（Hello・ack・
//! 画面の購読制御）がブラウザ向けの型に混ざる。**ブラウザ向けの型は不変**というのが
//! セルフホスト化の前提なので、線を分ける。
//!
//! # 運ぶのは構造化されたものだけ
//!
//! JSONL の生の行も、フックの生ペイロードも、ここには載らない（§5-3）。載るのは
//! パーサが解釈し終えた [`TreeNode`] と、状態機械が導出し終えた [`SessionStatus`] だけ。
//! 検収条件「生 JSONL が流れない」は、この型に載せる口が無いことで機構的に満たす。
//!
//! # 版はハンドシェイクで交渉する
//!
//! セッションホストは利用者の PC にあり、サーバより更新が遅れがちになる。噛み合わない版で
//! 動き出してから気づくより、**接続の最初に断る**ほうがよい。WebSocket のサブプロトコル
//! （[`A2S_PROTOCOL`]）で交渉するので、upgrade の段階で拒否できる。

use crate::{
    AgentId, CardId, ClaudeLoginFingerprint, ContextUsage, ModelId, PendingPrompt, PermissionMode,
    PromptAnswer, RateLimits, RewindAction, RewindOutcome, RewindTarget, ScreenRelay, SessionCost,
    SessionMeta, SessionStatus, Timestamp, TreeNode, ws::ErrorKind,
};
use serde::{Deserialize, Serialize};

/// WebSocket のサブプロトコル名。**版番号を名前に含める**（§4-1）。
///
/// サーバが知らない版はハンドシェイクで拒否できる。ヘッダに載る文字列なので、
/// 増やすときは新しい定数を足して両方を受け付ける期間を作る。
pub const A2S_PROTOCOL: &str = "adash-a2s-v1";

/// [`A2S_PROTOCOL`] に対応するプロトコル版。Hello で突き合わせる。
pub const A2S_VERSION: u32 = 1;

/// 履歴のバッチにつける通し番号（§6-1）。
///
/// セッションホストのプロセス内で単調に増える。**サーバは順序を仮定しない**——ack は
/// 「この番号は書けた」だけを意味し、抜けや追い越しの管理はセッションホスト側の責任。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct BatchId(pub u64);

impl std::fmt::Display for BatchId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

/// 問いと答えを対応づける番号（イシューグループ_2026_0805_0514 設計§4）。
///
/// この線に**初めて「答えが要る問い」を通す**ために足した。それまで往復は
/// [`BatchId`] の ack しか無く、指示に返事は無かった。
///
/// 対応づけが要るのは、**答えを待っているのがサーバ側の別々の要求**だからである。
/// 番号が無いと、2人が同時にフォルダを聞いたときにどちらの答えか分からない。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct RequestId(pub uuid::Uuid);

impl RequestId {
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self(uuid::Uuid::new_v4())
    }
}

impl std::fmt::Display for RequestId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

/// 終了の頼みに PC が何をしたか（[`AgentMessage::KillAnswer`]。実装レビュー第6回 Astra 1・2）。
///
/// **合否は言わない。** 「何も無かった」が成功か失敗かは、カードがいま終わっているかで決まり、
/// それを知っているのはサーバの記録である。
///
/// **知らない綴りは [`KillOutcome::Unknown`] で受ける**（[`crate::ws::Withdrawal`] と同じ理由）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KillOutcome {
    /// 進んでいた起こし直しを取り下げた。実体は作られない（作りかけは止めてから答える）
    Withdrew,
    /// 生きていた実体を止め、終わったのを見届けた
    Stopped,
    /// 実体は既に終わっていた
    AlreadyEnded,
    /// この PC には、そのカードの起こし直しも実体も無かった
    Nothing,
    /// 知らない綴り。**成功とは読まない**
    #[serde(other)]
    Unknown,
}

/// 問いへの答え（設計§4）。
///
/// **1種類にまとめてある。** 一覧と中身で別々の答えを作ると、対応づけの仕組みを
/// 2つ持つことになる。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum HostReply {
    Dir(crate::fs::DirListing),
    File(crate::fs::FileContent),
    /// 窓1つ（`ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§2-4）。
    ///
    /// **`Log`・`Blob` と同じ理由でここへ足した。** 別の答えの型を作ると、待ち口・答えの
    /// 解決・連絡係の封筒の5箇所が二重になる。
    FileRange(crate::fs::FileChunk),
    /// 引いてきたログ（ログ設計§13-1）。
    ///
    /// **別の答えの型を作らずここへ足した。** 分けると待ち口（`pending`）・答えの
    /// 解決・連絡係の封筒の**5箇所が二重になる**。1つにまとめてある理由は上の
    /// とおりで、ログもその理由に当てはまる。
    Log(crate::logs::LogChunk),
    /// バイト列で読んだファイル（`ファイル閲覧で画像とHTMLも表示する` 設計§3-3）。
    ///
    /// **`Log` と `Resources` と同じ理由でここへ足した。** 別の答えの型を作ると、
    /// 待ち口・答えの解決・連絡係の封筒の5箇所が二重になる。
    ///
    /// 中身は base64 の文字列として線に載る（[`crate::fs::FileBlob`]）。
    Blob(crate::fs::FileBlob),
    /// 置いた添付の場所（`メッセージに画像を添付できるようにする` 設計§4）。
    ///
    /// **[`Self::Blob`] と別の腕にしてある。** あちらは「読んだ中身」で、こちらは
    /// 「書いた場所」——同じ型に載せると、`data` が空なのは中身が空だからなのか
    /// 書いた側だからなのかが読めなくなる（[`crate::fs::FileContent`] と
    /// [`crate::fs::FileBlob`] を分けたのと同じ理由）。
    Written(crate::fs::WrittenBlob),
    /// 書き戻したファイル（`ファイルビュアにエディタ機能を追加` 設計§2）。
    ///
    /// **[`Self::Written`] と別の腕にしてある。** あちらは添付を置いた答えで
    /// `media_type` を持つが、テキストの上書きに媒体型の意味は無い。同じ型に載せると
    /// 「媒体型が空なのは、テキストだからなのか決まらなかったからなのか」が読めなくなる。
    ///
    /// **PC → サーバ方向なので [`A2S_VERSION`] は上げない。** 古い PC はこれを送らない
    /// だけで、解けなくなるわけではない。
    Wrote(crate::fs::WrittenFile),
    /// フォルダかファイルを**作った**（`フォルダとファイルを追加できるようにしてほしい`
    /// 設計§4-4）。
    ///
    /// **[`Self::Wrote`] と別の腕にしてある。** あちらは「上書きしたファイル」で
    /// 印を持つが、作った直後の1件に印の意味は無い。返すのは**作った後のパスと種別**
    /// だけで、画面はそれを受けて親の枝を引き直す。
    ///
    /// **PC → サーバ方向なので [`A2S_VERSION`] は上げない。**
    Created(crate::fs::EntryRef),
    /// フォルダかファイルの**名前を変えた**
    /// （`フォルダとファイルを追加できるようにしてほしい` 設計§4-4）。
    ///
    /// 返すのは**変えた後のパスと種別**。画面はそれを受けて、開いているタブのパスを
    /// 付け替える。
    ///
    /// **PC → サーバ方向なので [`A2S_VERSION`] は上げない。**
    Renamed(crate::fs::EntryRef),
    /// フォルダかファイルを**消した**（`フォルダとファイルを追加できるようにしてほしい`
    /// 追記 2026-12-01）。
    ///
    /// 返すのは**消したもののパスと種別**。画面はそれを受けて親の枝を引き直す。
    /// **中身ごと消す再帰削除はしない**（空でないフォルダは PC 側が `Conflict` で断る）。
    ///
    /// **PC → サーバ方向なので [`A2S_VERSION`] は上げない。**
    Deleted(crate::fs::EntryRef),
    /// フォルダかファイルを**別のフォルダへ移した**（`フォルダやファイルをドラッグで
    /// 移動できるようにする` 設計§2）。
    ///
    /// 返すのは**移した後のパスと種別**。画面はそれを受けて、開いているタブのパスを
    /// 付け替える（[`Self::Renamed`] と同じ扱い）。
    ///
    /// **PC → サーバ方向なので [`A2S_VERSION`] は上げない。**
    Moved(crate::fs::EntryRef),
    /// フォルダを**名前で探した**答え（PJT 追加シートの「フォルダを探す」）。
    ///
    /// **PC → サーバ方向なので [`A2S_VERSION`] は上げない。**
    FolderSearch(crate::fs::FolderSearchResult),
    /// **履歴が実在する CLI セッション**（名前付け設計§8-3）。
    ///
    /// `Log` や `Resources` と同じ理由でここへ足した。別の答えの型を作ると、待ち口・
    /// 答えの解決・連絡係の封筒の5箇所が二重になる。
    ///
    /// **返るのは「実在したものだけ」**で、渡した全部ではない。差が「消えたもの」に
    /// あたるが、**答えが返らなかったとき（PC が居ない・版が古い・時間切れ）とは
    /// 区別する**——あちらは「確かめていない」であって「無い」ではない（§8-5）。
    ///
    /// **欄に名前を付けてある。** 内部タグ付き（`#[serde(tag = "t")]`）の列挙では、
    /// 列を直に包む腕を serde が**シリアライズできない**（`cannot serialize tagged
    /// newtype variant ... containing a sequence`）。他の腕が構造体を包んでいるのは
    /// 地図になるからで、**列だけは名前を付けて包む必要がある**。
    Sessions {
        ids: Vec<crate::ClaudeSessionId>,
    },
    /// この PC の資源（起こし直し設計§18）。
    ///
    /// **`Log` と同じ理由でここへ足した。** 別の答えの型を作ると、待ち口・答えの解決・
    /// 連絡係の封筒の5箇所が二重になる。
    Resources(crate::HostResources),
    /// 添付の掃除の下見／結果（メモ設計§10-2）。
    ///
    /// **`Log` や `Resources` と同じ理由でここへ足した。** 別の答えの型を作ると、
    /// 待ち口・答えの解決・連絡係の封筒の5箇所が二重になる。
    Swept(crate::AttachmentSweep),
    /// 応えられなかった。**理由を分ける**のは、どれも利用者が直せるものだから（設計§8）
    Failed {
        reason: HostFailure,
        /// 人が読む説明。画面へそのまま出る
        detail: String,
    },
}

/// 応えられない理由（設計§8・§9）。
///
/// まとめて「駄目でした」にすると、**権限が無いのか消えているのか**が利用者から
/// 区別できず、直しようが無くなる。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostFailure {
    /// そこに無い
    NotFound,
    /// 権限が無い
    Denied,
    /// フォルダを頼まれたがファイルだった
    NotDirectory,
    /// 上限を超えている（大きさは `detail` に添える）
    TooLarge,
    /// テキストとして読めない（バイナリ・UTF-8 でない）
    Unsupported,
    /// **この機械ではできない**（OS が違う・口が無い）。**異常ではない**
    ///
    /// `Unsupported` と分けてあるのは、**状態コードが別だから**である
    /// （コードレビュー対応8）。あちらは「渡されたものがテキストではない」で 415 が
    /// 正しいが、こちらは相手の機械にその口が無いので、415 だと**メディア型の話に
    /// 見えて理由が伝わらない**（Linux 以外へメモリの空きを聞いた場合が実例）。
    ///
    /// **足しても `A2S_VERSION` は上げない。** これは PC → サーバ方向の理由で、
    /// 古い PC は送らない。新しい PC が古いサーバへ送る組み合わせは、能力の名乗りが
    /// 閉じている（知らないサーバはそもそも聞かない）。
    Unavailable,
    /// **読んだあとに、他所で書き換えられていた**
    /// （`ファイルビュアにエディタ機能を追加` 設計§8-3）。
    ///
    /// `Denied` と分けてあるのは、**利用者が次に採る手が違うから**である。あちらは
    /// 権限の話で画面にできることが無いが、こちらは**読み直すか上書きするかを選ばせる**
    /// （設計§8-3）。まとめると、その選択肢を出す手掛かりが画面に残らない。
    ///
    /// 状態コードは 409。**`HostAskError::Unsupported` と同じ行き先**だが、あちらは
    /// 「いまのこの相手ではできない」で、こちらは「中身が食い違った」である。
    ///
    /// **足しても `A2S_VERSION` は上げない。** `Unavailable` と同じ理由で、これは
    /// PC → サーバ方向であり、古い PC は送らない。新しい PC が古いサーバへ送る
    /// 組み合わせは、能力の名乗り（`supports_file_write`）が閉じている。
    Conflict,
    /// **名前として使えない**（`フォルダとファイルを追加できるようにしてほしい` 設計§3）。
    ///
    /// 何が駄目かは `detail` に添える（空・`/` を含む・255 バイト超・Windows の予約名
    /// など）。状態コードは 400——**利用者が直せる**入力の話であって、権限でも
    /// 中身の食い違いでもない。
    ///
    /// **足しても `A2S_VERSION` は上げない。** これは PC → サーバ方向の理由で、
    /// 古い PC は送らない。サーバ自身も名前を先に検めるので、古い PC へこの理由が
    /// 届くことは無い。
    InvalidName,
}

/// 画面と履歴の更新間隔（§13-3）。DB settings の値をセッションホストへ運ぶ。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Intervals {
    /// 履歴のバッチを送る周期（秒）
    pub sync_secs: u64,
    /// 画面の差分を送る周期（ミリ秒。フェーズ4）
    pub screen_ms: u64,
    /// 画面のスクロールバック行数（フェーズ4）
    pub scrollback_lines: usize,
}

/// セッションホスト → サーバ。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum AgentMessage {
    /// 接続の1通目（§4-2）。復帰時もここから始める。
    ///
    /// # PC の能力もここで名乗る
    ///
    /// `available_modes` と `always_bypass_permissions` は、`GET /api/settings` が
    /// 返す内容のうち **PC 側にしか無いもの**（起動している CLI が受け付ける権限モードと、
    /// セッションホストの toml のトグル）。サーバモードにはローカルの CLI が居ないので、
    /// ここで受け取らないと起動ボタンと権限モードの選択肢が空になる。
    /// モデルの表は量が違う（数KB）ので [`AgentMessage::ModelTable`] に分けてある。
    Hello {
        protocol_version: u32,
        agent_version: String,
        agent_name: String,
        available_modes: Vec<PermissionMode>,
        always_bypass_permissions: bool,
        /// この PC のフォルダを覗けるか（イシューグループ_2026_0805_0514 設計§4）。
        ///
        /// # なぜ `#[serde(default)]` が要るのか
        ///
        /// **これを外すと、古いセッションホストが繋がらなくなる。** 名乗りに欄が
        /// 足りず、必須欄の欠落で Hello そのものが解けなくなるためである。
        ///
        /// # なぜ名乗らせるのか
        ///
        /// 接続を守るためではない（§23-1 で前提が覆った）。古いホストは知らない種別を
        /// 受け取っても**接続を保ち、警告を出して無視する**——`link.rs` が意図的に
        /// そう作ってある。ただし**永遠に答えない**。
        ///
        /// 名乗りが無いと、画面には時間切れの「PC が応じません」しか出せず、
        /// **本当の理由（版が古い）を伝えられない**。判定を通すのはそのため。
        #[serde(default)]
        supports_host_fs: bool,
        /// この PC のログを引けるか（ログ設計§13-1）。
        ///
        /// `supports_host_fs` とまったく同じ形で足してある。**能力ごとに1欄**にするのは、
        /// 版を1つ上げるだけで済ませようとすると `A2S_VERSION` を上げることになり、
        /// **既に配ったセッションホストが全部繋がらなくなる**ため（§13-2）。
        ///
        /// `#[serde(default)]` が要る理由も同じ——名乗りに欄が足りないと Hello そのものが
        /// 解けなくなる。名乗らない＝引けない、として扱う。
        #[serde(default)]
        supports_log_read: bool,
        /// この PC の資源（空きメモリ）を答えられるか（起こし直し設計§18-4）。
        ///
        /// 上と同じ形。名乗らない古いホストには**聞かずに済ませる**——聞くと永遠に
        /// 答えが返らず、画面は時間切れを待つことになる。答えが無ければ
        /// **歯止め無しで進む**（分からないことを理由に止めない）。
        #[serde(default)]
        supports_resources: bool,
        /// 抜け殻のカードを起こし直せるか（接続断のカードを復旧ボタンで戻す 設計§5-2）。
        ///
        /// 上の2つとまったく同じ形。**能力ごとに1欄**にするのは、版を1つ上げて済ませようと
        /// すると [`A2S_VERSION`] を上げることになり、**既に配ったセッションホストが
        /// 全部繋がらなくなる**ため。
        ///
        /// 名乗らせる理由も同じで、[`ServerToAgent::ReviveSession`] は**答えを返さない
        /// 種別**（`request_id` を持たない）である。古いホストへ投げると無視されるだけで
        /// 永遠に何も起きないので、名乗りが無いと画面には理由を出せない。
        #[serde(default)]
        supports_revive: bool,
        /// ファイルを**バイト列で**読めるか（`ファイル閲覧で画像とHTMLも表示する` 設計§3-4）。
        ///
        /// 上の4つとまったく同じ形。**`supports_host_fs` に相乗りさせない**——古い PC でも
        /// フォルダとテキストは読めるので、まとめると「フォルダも読めません」と嘘をつく。
        ///
        /// `#[serde(default)]` が要る理由も同じで、欄が足りないと Hello そのものが解けなくなる。
        #[serde(default)]
        supports_blob_read: bool,
        /// 添付を**バイト列で書ける**か（`メッセージに画像を添付できるようにする` 設計§4-1）。
        ///
        /// 上の5つとまったく同じ形。**`supports_blob_read` に相乗りさせない**——読む道は
        /// 既に配ったホストが持っているが、書く道は持っていない。まとめると
        /// 「画像も見られません」と嘘をつく。
        ///
        /// [`ServerToAgent::WriteBlob`] は答えを返す種別だが、**名乗らない PC は接続を
        /// 保ったまま無視する**ので、投げると永遠に答えが返らない。だから投げる前に見る。
        #[serde(default)]
        supports_blob_write: bool,
        /// 過去の CLI セッションを**指定して起こせる**か、そして**実在を確かめられる**か
        /// （名前付け設計§7-2）。
        ///
        /// 上の6つとまったく同じ形。**2つの口をまとめて1つの名乗りにしてある**——
        /// どちらも同じ工事で入るので、片方だけ持つ版は存在しない。
        ///
        /// [`ServerToAgent::RecallSession`] は**答えを返さない種別**なので、名乗りが
        /// 無いと投げても永遠に何も起きず、画面に理由を出せない。
        #[serde(default)]
        supports_recall: bool,
        /// 添付を**掃ける**か、掃いたらどうなるかを**数えられる**か（メモ設計§10-2）。
        ///
        /// 上の7つとまったく同じ形。**`supports_blob_write` に相乗りさせない**——
        /// 書く道は既に配ったホストが持っているが、掃く道は持っていない。
        /// まとめると「画像も置けません」と嘘をつく。
        ///
        /// [`ServerToAgent::SweepAttachments`] は答えを返す種別だが、**名乗らない PC は
        /// 接続を保ったまま無視する**ので、投げると永遠に答えが返らない。
        #[serde(default)]
        supports_attachment_sweep: bool,
        /// **任意のテキストファイルを書き戻せる**か
        /// （`ファイルビュアにエディタ機能を追加` 設計§2-5）。
        ///
        /// 上の8つとまったく同じ形。**`supports_blob_write` に相乗りさせない**——
        /// 添付を置く道は既に配ったホストが持っているが、**任意のファイルを書き戻す道は
        /// 持っていない**。まとめると「画像も置けません」と嘘をつく。置き場所を PC が
        /// 決める添付と、呼ぶ側がパスを指定する上書きは、別物である。
        ///
        /// [`ServerToAgent::WriteFile`] は答えを返す種別だが、**名乗らない PC は接続を
        /// 保ったまま無視する**ので、投げると永遠に答えが返らない。
        ///
        /// **名乗らない PC には、そもそも編集を出さない**（設計§2-5）。押して断られる
        /// のではなく出さない——押せて何も起きないものは、壊れているのと見分けが付かない。
        #[serde(default)]
        supports_file_write: bool,
        /// **ファイルを位置を指定して窓で読める**か（`ファイル閲覧の上限を設定から変え、
        /// 大きいものは流し読みする` 設計§2-4）。
        ///
        /// 上の9つとまったく同じ形。**`supports_host_fs` に相乗りさせない**——古い PC でも
        /// 3 MiB までのテキストは読めるので、まとめると「テキストも読めません」と嘘をつく。
        ///
        /// [`ServerToAgent::ReadFileRange`] は答えを返す種別だが、**名乗らない PC は接続を
        /// 保ったまま無視する**ので、投げると永遠に答えが返らない。名乗らない PC には、
        /// サーバが一括で読む線より大きい上限を渡さない（設計§4-3）。
        #[serde(default)]
        supports_file_range: bool,
        /// **フォルダとファイルを作れる・名前を変えられる**か
        /// （`フォルダとファイルを追加できるようにしてほしい` 設計§4-4・§6）。
        ///
        /// 上の10個とまったく同じ形。**`supports_file_write` に相乗りさせない**——
        /// 上書きの道は既に配ったホストが持っているが、**作る・名前を変える道は
        /// 持っていない**。まとめると「保存もできません」と嘘をつく。
        ///
        /// [`ServerToAgent::CreateEntry`]・[`ServerToAgent::RenameEntry`] は答えを返す
        /// 種別だが、**名乗らない PC は接続を保ったまま無視する**ので、投げると永遠に
        /// 答えが返らない。名乗らない PC には、そもそも作成・改名のメニューを出さない
        /// （サーバが一覧の `writable` を偽にして返す）。
        ///
        /// **足しても [`A2S_VERSION`] は上げない。** [`HostFailure::Unavailable`] と
        /// 同じ理由で、これは PC → サーバ方向の名乗りであり、古い PC は送らないだけ。
        /// 新しいサーバが古い PC へ投げる組み合わせは、この名乗りが閉じているので起きない。
        #[serde(default)]
        supports_fs_edit: bool,
        /// **フォルダやファイルを別のフォルダへ移せる**か
        /// （`フォルダやファイルをドラッグで移動できるようにする` 設計§3）。
        ///
        /// 上の11個とまったく同じ形。**`supports_fs_edit` に相乗りさせない**——
        /// 作る・名前を変える・消す道は既に配ったホストが持っているが、**親を変えて
        /// 移す道は持っていない**。まとめると、古い PC でもドラッグを受け付けて
        /// 押した後に断る形になる。
        ///
        /// [`ServerToAgent::MoveEntry`] は答えを返す種別だが、**名乗らない PC は接続を
        /// 保ったまま無視する**ので、投げると永遠に答えが返らない。一覧の `writable`
        /// だけでは「移せるか」まで分からないので、画面は**ドラッグを受け付けてしまい、
        /// 落とした後にサーバの断り文が出る**（版を揃えれば消える）。
        ///
        /// **足しても [`A2S_VERSION`] は上げない。** 古い PC は送らないだけである。
        #[serde(default)]
        supports_fs_move: bool,
        /// **フォルダを名前で探せる**か。上の12個とまったく同じ形で、
        /// [`ServerToAgent::SearchFolders`] を名乗らない PC へは投げない
        /// （名乗らない PC は接続を保ったまま無視するので、答えが永遠に返らない）。
        ///
        /// **足しても [`A2S_VERSION`] は上げない。** 古い PC は送らないだけである。
        #[serde(default)]
        supports_fs_search: bool,
        /// **エフォートを切り替えられる**か（[`ServerToAgent::SetEffort`]）。上の13個と
        /// まったく同じ形で、名乗らない PC へは投げない。
        ///
        /// 名乗らない PC は知らない種別を接続を保ったまま無視するので、投げると**押しても
        /// 何も起きないまま**になる。答えを返さない種別なので、名乗りで先に断るしか
        /// 利用者へ理由を伝える道が無い。
        ///
        /// **足しても [`A2S_VERSION`] は上げない。** 古い PC は送らないだけである。
        #[serde(default)]
        supports_effort: bool,
        /// **答えを待っている確認に答えられる**か（[`ServerToAgent::AnswerPrompt`]）。
        /// 上の14個とまったく同じ形で、名乗らない PC へは投げない。
        ///
        /// 名乗らない PC は知らない種別を接続を保ったまま無視するので、投げると**答えた
        /// つもりで何も起きない**。答えを返さない種別なので、名乗りで先に断るしかない。
        ///
        /// **足しても [`A2S_VERSION`] は上げない。** 古い PC は送らないだけである。
        #[serde(default)]
        supports_prompt_answer: bool,
        /// **rewind**（[`ServerToAgent::Rewind`]）を実行できるか。上の15個とまったく同じ形で、
        /// 名乗らない PC へは投げない（古い PC は知らない種別を無視するので、押しても何も
        /// 返らないまま待たされる）。
        ///
        /// **足しても [`A2S_VERSION`] は上げない。** 古い PC は送らないだけである。
        #[serde(default)]
        supports_rewind: bool,
        /// 巻き戻し先を**本文で歩いて確かめ**（[`crate::RewindTarget::same_text_after`]）、
        /// 結果に**依頼の印**（`op`）を返せるか。上の16個とまったく同じ形で、名乗らない
        /// PC へは巻き戻しを投げない。
        ///
        /// 古い PC は `supports_rewind` を名乗るが、本文で歩く欄も印も知らないので、
        /// **番号だけで巻き戻して、別の発言を選び得る**。名乗りで先に断る。
        ///
        /// **足しても [`A2S_VERSION`] は上げない。** 古い PC は送らないだけである。
        #[serde(default)]
        supports_rewind_by_text: bool,
        /// **中継の台から押すキーを、押した中継とまだ同じダイアログかを確かめてから端末へ
        /// 送れる**か（[`ServerToAgent::RelayKey`]）。上の17個とまったく同じ形で、名乗らない
        /// PC へは投げない。
        ///
        /// 古い PC は知らない種別を接続を保ったまま無視するので、投げるとキーを押しても
        /// 何も起きない。名乗りで先に断る。
        ///
        /// **足しても [`A2S_VERSION`] は上げない。** 古い PC は送らないだけである。
        #[serde(default)]
        supports_relay_key: bool,
    },
    /// カード1枚の最新（意味は [`crate::ws::ServerMessage::SessionUpsert`] と同じ）。
    ///
    /// 復帰したときは、全セッションぶんをここで送り直して再同期する（§6-4）。
    SessionUpsert {
        session: Box<SessionMeta>,
    },
    SessionRemoved {
        card_id: CardId,
    },
    Status {
        card_id: CardId,
        status: SessionStatus,
        subagent_active: u32,
        last_activity_at: Timestamp,
    },
    /// コンテキスト残量だけの差分更新（コンテキスト残量設計§2）。
    ///
    /// [`AgentMessage::Status`] と同じ「軽い便」で、**記録を1行も書き換えずに配る**のが
    /// この種別を作った理由である。値は3秒ごとに動きうるので、全体の報告
    /// （[`AgentMessage::SessionUpsert`]）で運ぶと**セッション数ぶんの書き込みが積み上がる**。
    ///
    /// # `Option` で運ぶ
    ///
    /// **値が消える向きも運ぶ必要がある。** `/compact` の直後は「まだ分からない」へ
    /// 戻る（[`ContextUsage`]）ので、`Some` しか運べないと**畳んだあともゲージが
    /// 古い値のまま残る**。
    ///
    /// # 正本はこれではない
    ///
    /// 正本は [`SessionMeta::context_usage`] で、これは**一部だけ更新する近道**である。
    /// 便だけに持たせると、無関係な [`AgentMessage::SessionUpsert`] が飛んだ瞬間に
    /// 上書きされて値が消える。
    ContextUsage {
        card_id: CardId,
        usage: Option<ContextUsage>,
    },
    /// エフォートだけの差分更新（意味は [`crate::ws::ServerMessage::Effort`] と同じ）。
    ///
    /// [`AgentMessage::ContextUsage`] と同じ「軽い便」で、**記録を1行も書き換えずに配る**。
    /// `None` は「まだ分からない」か「そのモデルが受け付けない」で、**消える向きも運ぶ**。
    ///
    /// 正本は [`SessionMeta::effort`]。これは一部だけ更新する近道である。
    ///
    /// **足しても [`A2S_VERSION`] は上げない。** 古いサーバは知らない種別を受けても
    /// 接続を保つ。
    Effort {
        card_id: CardId,
        effort: Option<String>,
    },
    /// 答えを待っている確認だけの差分更新（意味は [`crate::ws::ServerMessage::Prompt`] と
    /// 同じ）。
    ///
    /// [`AgentMessage::Effort`] と同じ「軽い便」で、**記録を1行も書き換えずに配る**。
    /// `None` は「確認が消えた」で、**消える向きも運ぶ**。正本は
    /// [`SessionMeta::pending_prompt`]。
    ///
    /// **足しても [`A2S_VERSION`] は上げない。** 古いサーバは知らない種別を受けても
    /// 接続を保つ。
    Prompt {
        card_id: CardId,
        prompt: Option<PendingPrompt>,
    },
    /// 画面の中継だけの差分更新（意味は [`crate::ws::ServerMessage::ScreenRelay`] と同じ）。
    ///
    /// [`AgentMessage::Prompt`] と同じ「軽い便」。`None` は「ダイアログが消えた」で、
    /// **消える向きも運ぶ**。正本は [`SessionMeta::screen_relay`]。
    ///
    /// **足しても [`A2S_VERSION`] は上げない。** 古いサーバは知らない種別を受けても
    /// 接続を保つ。
    ScreenRelay {
        card_id: CardId,
        relay: Option<ScreenRelay>,
    },
    /// rewind の結果（意味は [`crate::ws::ServerMessage::RewindOutcome`] と同じ）。揮発。
    RewindOutcome {
        card_id: CardId,
        outcome: RewindOutcome,
        /// 答えている依頼の印。欠けていれば古い PC
        #[serde(default, skip_serializing_if = "Option::is_none")]
        op: Option<crate::ws::OpId>,
    },
    /// 確認への答えが受け口へ渡せたか（意味は [`crate::ws::ServerMessage::PromptResult`] と
    /// 同じ）。揮発。**足しても [`A2S_VERSION`] は上げない。** 古いサーバは知らない種別を
    /// 受けても接続を保つ。
    PromptResult {
        card_id: CardId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        op: Option<crate::ws::OpId>,
        ok: bool,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        message: String,
    },
    /// その PC の使用上限だけの差分更新（status 設計「便」）。
    ///
    /// [`AgentMessage::ContextUsage`] と同じ「軽い便」で、**記録を1行も書き換えずに配る**。
    /// 同じ `statusLine` の payload から届くので周期も同じ（既定3秒）。
    ///
    /// # カード宛ではない
    ///
    /// **[`AgentMessage::ContextUsage`] と違い、`card_id` を載せない。** これは
    /// [`RateLimits`] がその PC に入っている claude ログインの上限であって、
    /// セッションの状態ではないからである。どのセッションから届いても値は同じなので、
    /// カードを名乗らせると**「最後に報告したカード」という無意味な区別**が線に乗る。
    ///
    /// # `agent_id` も載せない
    ///
    /// **どの PC のものかは、サーバが接続から決める。** PC に名乗らせると、
    /// 他人の PC を騙る道ができる（`ReportOrigin` の doc が「帰属を決めるのはサーバの
    /// 仕事」と明記している）。ブラウザ向けの [`crate::ws::ServerMessage::RateLimits`]
    /// は `agent_id` を持つが、**詰めるのは受け口（`gateway.rs` → `registry`）である。**
    ///
    /// # `Option` で包まない
    ///
    /// [`AgentMessage::ContextUsage`] は消える向きも運ぶが（`/compact` の直後に
    /// 「まだ分からない」へ戻る）、**こちらは消える向きが無い**——payload が届いている
    /// なら値がある【実測 2026-09-13】。包むと「値が無い報告」という扱う必要のない
    /// 枝が受け口に増える。
    ///
    /// # ログインの指紋だけは PC が名乗る
    ///
    /// `agent_id` を名乗らせない理由（帰属はサーバが決める）は、こちらには当たらない。
    /// **サーバは「その PC の claude がどのログインで動いているか」を知る道を持たない**
    /// ——`~/.claude.json` は利用者の PC にしか無い。名乗れるのは PC だけである。
    ///
    /// 騙りの心配も無い。この値で決まるのは**自分の欄を合流させるか入れ替えるか**
    /// だけで、他人の欄には触れない（鍵は接続から決めた `agent_id` のまま）。
    RateLimits {
        limits: RateLimits,
        /// どの claude ログインの上限か（[`crate::ClaudeLoginFingerprint`]）。
        ///
        /// **版は上げない。** 欄を持たない古い PC からは `None` で届き、
        /// そのときは今までどおり合流する。
        #[serde(default, skip_serializing_if = "Option::is_none")]
        login: Option<ClaudeLoginFingerprint>,
    },
    /// そのセッションの費用と手間だけの差分更新（status 設計「便」）。
    ///
    /// 上の [`AgentMessage::RateLimits`] と**同じ payload から届くが、属する相手が違う**。
    /// 費用はセッションごとの値なので、**こちらは `card_id` を載せる**。
    ///
    /// 1つの便にまとめないのは、宛先が違うからである——まとめると、カードに属さない
    /// 上限がカードを名乗ることになる。
    SessionCost {
        card_id: CardId,
        cost: SessionCost,
    },
    /// 履歴のバッチ（§6-1）。**ack が返るまで再送責任はセッションホスト側**。
    ///
    /// どのファイルのどこまで読んだか（オフセット）は載せない。サーバに使い道が無く、
    /// 利用者の PC のパスをネットワークへ出す理由も無い。位置の管理はセッションホストが持つ。
    TranscriptBatch {
        batch_id: BatchId,
        card_id: CardId,
        nodes: Vec<TreeNode>,
    },
    /// 巻き戻り（`/rewind`）。**バッチ列の順序の中で送る**（§6-2）。
    ///
    /// これにも番号を付けるのは、ack を待つ列が1本だからである。番号が無いと
    /// 「巻き戻しは書けたのか」を確かめる手段が無く、後続のバッチだけが先に確定しうる。
    TranscriptReset {
        batch_id: BatchId,
        card_id: CardId,
    },
    ParserStatus {
        state: crate::ws::ParserState,
        detail: Option<String>,
    },
    Selfheal {
        phase: crate::ws::SelfhealPhase,
        detail: Option<String>,
    },
    /// 操作の失敗（モデル切替の連打拒否など。§5-6）。サーバは `ServerMessage::Error` へ移す。
    Error {
        card_id: Option<CardId>,
        message: String,
        /// 何をしようとして断られたか（細かい修正 設計§7-2）。
        ///
        /// **ここを運ばないと、セルフホストでだけ寿命が引けなくなる。** PC 側で起きた
        /// 断りはサーバを素通りして画面へ出るので、途中で捨てると全部が既定（5秒）に
        /// なり、**復旧の失敗まで読む前に消える**。
        ///
        /// `#[serde(default)]` なので、欄を持たない古い PC から来ても
        /// [`ErrorKind::Other`] として受かる。**版は上げない。**
        #[serde(default)]
        kind: ErrorKind,
        /// 競合か・終わった断りか（`ServerMessage::Error` の同名の欄を参照）。
        ///
        /// **ここを運ばないと、セルフホストでだけ枝分かれが断りを拾えない**——PC 側で
        /// 起きた断りはこの型でサーバへ渡る
        #[serde(default, skip_serializing_if = "Option::is_none")]
        busy: Option<bool>,
        /// 取り下げた理由（`ServerMessage::Error` の同名の欄を参照）。
        ///
        /// **ここを運ばないと、セルフホストでだけ CLI の終了が取り下げで満ちない**
        #[serde(default, skip_serializing_if = "Option::is_none")]
        withdrawn: Option<crate::ws::Withdrawal>,
        /// 答えている頼みの番号（`ServerMessage::Error` の同名の欄を参照）。
        ///
        /// **ここを運ばないと、セルフホストでだけ枝分かれが自分の起こし直しの断りを拾えない**
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        ops: Vec<crate::ws::OpId>,
    },
    /// 終了の頼みへの答え（実装レビュー第6回 Astra 1・2）。番号付きの
    /// [`ServerToAgent::Kill`] 1回につき、**必ず1回だけ**返す。
    ///
    /// # 種別を足した理由
    ///
    /// 終わったことを運ぶ既存の便が無い。`Error` に載せると古いサーバが断りとして画面へ
    /// 出し、`SessionUpsert` に載せると実体の無いカード（起こし直しを取り下げただけ・PC に
    /// 何も無い）で運ぶ姿が無い。**合否はサーバが記録と合わせて決める**——PC は「何をしたか」
    /// だけを言う（[`KillOutcome`]）。
    ///
    /// **古いサーバは知らない種別を接続を保ったまま読み飛ばす**（`gateway::handle_message`）。
    /// そのとき CLI には答えが届かず、時間切れで終わる（止まったとは言わない側）。
    KillAnswer {
        card_id: CardId,
        op: crate::ws::OpId,
        outcome: KillOutcome,
    },
    /// 起こし直しの頼み（番号付き）への**成功の**答え（実装レビュー第6回）。PC が実体を作り
    /// 終えたときに1回だけ返す。
    ///
    /// 失敗の答えは既にある `Error{ops}`（札に束ねた番号）が運ぶので、ここは成功だけを運ぶ。
    /// [`AgentMessage::KillAnswer`] と同じく、古いサーバは知らない種別を接続を保ったまま
    /// 読み飛ばす（そのとき CLI は時間切れで終わる）。
    ReviveAnswer {
        card_id: CardId,
        op: crate::ws::OpId,
    },
    InputSent {
        card_id: CardId,
        op: crate::ws::OpId,
    },
    /// モデルの表（§13-4）。接続直後と、変化した時だけ送る。定期送信はしない。
    ///
    /// 中身をこのクレートの型にしないのは、**サーバが解釈しないため**。受け取った形の
    /// まま `agents.model_table` へ保存し、`GET /api/settings` で配り直すだけなので、
    /// 表の形が変わってもサーバとスキーマは無傷でいられる（`sessions.status` と同じ判断）。
    ModelTable {
        cli_version: String,
        catalog: serde_json::Value,
        aliases: serde_json::Value,
        /// 利用者の設定 `modelPicker`（CLI の `/model` の行の材料）。
        ///
        /// **古いセッションホストは送らない**ので既定は `null`。古いサーバは
        /// 知らないキーを読み飛ばす（`deny_unknown_fields` を付けていない）。
        #[serde(default)]
        picker: serde_json::Value,
    },
    /// 問いへの答え（設計§4）。**この線で唯一、指示に返事を返すもの。**
    ///
    /// 答えられなかった場合も必ず返す（`HostReply::Failed`）。黙ると、サーバ側は
    /// 時間切れを待つしかなくなり、**フォルダが無いことと区別が付かない**。
    HostReply {
        request_id: RequestId,
        reply: HostReply,
    },
}

/// サーバ → セッションホスト。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ServerToAgent {
    /// 接続の1通目の応答。確定した設定値を初期値として含める（§4-2・§6-4）。
    Hello {
        protocol_version: u32,
        server_version: String,
        /// このセッションホストに割り当てられた ID。カードの帰属はサーバが決める（§5-1）
        agent_id: AgentId,
        intervals: Intervals,
    },
    /// 履歴が **DB へ入った**ことの応答（§6-1）。
    ///
    /// セッションホストはこれを見てから JSONL のオフセットを進める。返さないことが
    /// そのまま「まだ書けていない」を意味するので、DB 断のときは黙って返さない（§12）。
    BatchAck {
        batch_id: BatchId,
    },
    /// 新しいセッションを起こす。**CardId はセッションホストが採番する**（§5-2）ので、
    /// ここでは指定しない。結果は `SessionUpsert` で返る。
    Spawn {
        cwd: String,
        permission_mode: Option<PermissionMode>,
    },
    /// 抜け殻になったカードを、元の CLI セッションで起こし直す
    /// （接続断のカードを復旧ボタンで戻す 設計§5-1）。
    ///
    /// # `Spawn` に欄を足さなかった理由
    ///
    /// **古いセッションホストは知らない欄を読み飛ばす。** 欄を足す形にすると、
    /// あちらでは**ふつうの起動として成立してしまう**——復旧のつもりが、抜け殻の隣に
    /// 新しいカードが1枚増える。種別を分ければ、古いホストは**接続を保ったまま
    /// 警告を出して無視する**だけで済む（`link.rs` が意図してそう作ってある）。
    ///
    /// # CardId をサーバから渡す唯一の種別
    ///
    /// [`ServerToAgent::Spawn`] は PC が採番する（§5-2）。こちらは**既にあるカードへ
    /// 戻す**のが目的なので、採番させると意味を成さない。
    ///
    /// 作業ディレクトリ・権限モード・呼び戻し先は、どれもサーバ側の記録が持っている
    /// （`sessions` 表）。ブラウザからは運ばない——古い写しで起こし直す経路ができる。
    ReviveSession {
        card_id: CardId,
        cwd: String,
        permission_mode: Option<PermissionMode>,
        claude_session_id: crate::ClaudeSessionId,
        /// 頼みの番号（実装レビュー第6回 Astra 3）。終わった断りがこの番号を運んで返り、
        /// 待っている枝分かれは自分の番号の断りだけを拾う。
        ///
        /// 欠けたら PC が受付時に振る（画面からの起こし直しは答えを待たないので付けない）。
        /// 古い PC はこの欄を読み飛ばし、断りに番号が付かない——枝分かれは拾えず、上限まで
        /// 待って終わる
        #[serde(default, skip_serializing_if = "Option::is_none")]
        op: Option<crate::ws::OpId>,
    },
    /// **過去の CLI セッションを指定して、新しいカードで起こす**（名前付け設計§7-1）。
    ///
    /// # `Spawn` に欄を足さなかった理由
    ///
    /// [`ServerToAgent::ReviveSession`] とまったく同じ。古いセッションホストは知らない
    /// 欄を読み飛ばすので、`Spawn` に呼び戻し先を足すと**あちらではふつうの起動として
    /// 成立してしまう**——呼び戻したつもりが、まっさらな新しいセッションが立つ。
    /// しかも利用者から見れば「起こせた」ので、**間違いに気づくのは履歴を開いたとき**になる。
    ///
    /// # `ReviveSession` との違いは CardId を運ばないこと
    ///
    /// あちらは**既にあるカード**を起こし直すのでサーバが CardId を渡す。こちらは
    /// **新しいカードを作る**ので、採番はセッションホスト側（`Spawn` と同じ）。
    RecallSession {
        cwd: String,
        permission_mode: Option<PermissionMode>,
        claude_session_id: crate::ClaudeSessionId,
    },
    /// 渡したIDのうち、**履歴が実在するもの**を尋ねる（名前付け設計§8-3）。
    ///
    /// **答えを待つ種別**（`request_id` を持つ）。[`AgentMessage::HostReply`] の
    /// [`HostReply::Sessions`] で返る。
    ///
    /// **IDをまとめて渡す。** 1件ずつ聞くと、一覧を開くたびに件数ぶんの往復が出る。
    SessionsExist {
        request_id: RequestId,
        ids: Vec<crate::ClaudeSessionId>,
    },
    Kill {
        card_id: CardId,
        /// 頼みの番号（実装レビュー第6回 Astra 1）。付いていれば、PC は
        /// [`AgentMessage::KillAnswer`] を必ず1回返す。古い PC は読み飛ばして答えない
        #[serde(default, skip_serializing_if = "Option::is_none")]
        op: Option<crate::ws::OpId>,
    },
    Archive {
        card_id: CardId,
    },
    /// **記録の側だけで外した**カードを、この PC からも片付けよ（実装レビュー Astra 1）。
    ///
    /// サーバから見て実体が無いカード（接続断）を外すとき、`Archive` は送れない——
    /// 宛先の PC を「そのカードを持っている」とは言えないからである。ところが PC の側では、
    /// そのカードを**起こし直している途中**でありうる（確かめを最大 65 秒待つ）。知らせないと、
    /// 確かめが済んだ後に誰にも見えないプロセスが起きる。
    ///
    /// 受けた PC は、起こし直しが進んでいれば取り下げ、実体があれば畳む。**何も無ければ
    /// 黙る**（`Archive` と違って断りを返さない。無いのは普通のことである）。
    ///
    /// **古い PC は知らない種別を無視する**（接続は保つ）ので、名乗りの版を上げずに足せる。
    /// 古い PC では起こし直しは止まらない。
    Forget {
        card_id: CardId,
    },
    /// **記録の側だけで外し始めた**カードの起こし直しを止めよ（実装レビュー第3回 Astra 1）。
    /// 記録を外す**前に**送る。
    ///
    /// [`ServerToAgent::Forget`] と違い、**外した印は立てない**。印を立てるのは、記録を外せた
    /// 後に続く `Forget` の仕事である——外す前に印を立てると、記録を外せなかったとき
    /// 一覧に残ったカードが、その PC では二度と起こし直せなくなる。止め方は `Kill` と同じで、
    /// 起こし直しが進んでいれば取り下げ、実体があれば止める（畳まない）。**何も無ければ黙る。**
    ///
    /// 古い PC はこの種別を無視する。そのときは、外せた後の `Forget` が届くまで起こし直しは
    /// 止まらない（外せなかったときは止まらない）。
    StopForRemoval {
        card_id: CardId,
    },
    /// Composer からの指示。PTY へ届くまでの作法（初期実装§18）はセッションホスト側の責任（§5-5）
    SendInput {
        card_id: CardId,
        text: String,
        /// 添付の置き場所（画像添付 設計§6）。**セッションホストのディスク上の絶対パス。**
        ///
        /// 画像は先に [`ServerToAgent::WriteBlob`] で向こうへ置いてあるので、ここを
        /// 通るのはその返事に入っていたパスだけ。サーバは中身を持たない。
        ///
        /// `#[serde(default)]` を付けるのは **`A2S_VERSION` を上げないため**。上げると
        /// 既に配ったセッションホストが全部繋がらなくなる（`supports_blob_read` の doc と
        /// 同じ判断）。古いセッションホストはこの欄を無視するので、添付の付いた指示は
        /// パスが本文に混ざったまま届く。
        ///
        /// # 古い PC でも、画面には添付の口が出る
        ///
        /// 設計§4-1 は「名乗らない PC のカードには口を出さない」と書いているが、
        /// **そうは作っていない**——ブラウザは `supports_blob_write` を読んでいない。
        /// 置く側（`POST /api/hosts/{host}/attachments`）が `Need::BlobWrite` で名乗りを
        /// 見て **409 で断る**ので、押した人には「いまのこの相手ではできない」が届く。
        ///
        /// **`supports_blob_read`（ファイル閲覧）も同じ形**で、あちらも口を隠していない。
        /// 隠す側へ寄せるなら `SessionMeta` に能力の欄を足す配線が要る（利用者の判断待ち）。
        #[serde(default)]
        attachments: Vec<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments_at: Vec<Option<u32>>,
        /// **届いたことを確かめてから確定するか**（ブランチ設計§3-7）。
        ///
        /// 人が押した送信は偽でよい——**届かなければ画面を見ている本人が気づく**。
        /// 真にするのは**段取りが撃つとき**だけで、あちらは誰も見ていないので、
        /// 消えたことに気づけないまま待ち続ける。
        ///
        /// `#[serde(default)]` は `attachments` と同じ理由——**`A2S_VERSION` を上げない**
        /// ため。古いセッションホストはこの欄を無視して従来どおり撃ちっぱなしにするので、
        /// **確かめが効かないだけで壊れはしない**。
        #[serde(default)]
        confirm: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        op: Option<crate::ws::OpId>,
    },
    CancelInput {
        card_id: CardId,
        op: crate::ws::OpId,
    },
    SetPermissionMode {
        card_id: CardId,
        mode: PermissionMode,
    },
    SetModel {
        card_id: CardId,
        model: ModelId,
    },
    /// エフォートを切り替える（意味は [`crate::ws::ClientMessage::SetEffort`] と同じ）。
    ///
    /// `level` は [`crate::EFFORT_LEVELS`] のどれかでなければ受け取る側が断る。
    ///
    /// 投げる前に**名乗り**（`supports_effort`）を見ること。名乗らない PC は接続を
    /// 保ったまま無視するので、押しても何も起きない。
    SetEffort {
        card_id: CardId,
        level: String,
    },
    /// 答えを待っている確認に答える（意味は [`crate::ws::ClientMessage::AnswerPrompt`] と
    /// 同じ）。
    ///
    /// **合わない `request_id` は PC が捨てて、[`AgentMessage::Error`] を返す。** 照合を
    /// 持つのは確認を握っている PC で、サーバは中継するだけ。
    ///
    /// 投げる前に**名乗り**（`supports_prompt_answer`）を見ること。
    AnswerPrompt {
        card_id: CardId,
        request_id: String,
        answer: PromptAnswer,
        /// 答えを出した画面の印（[`crate::ws::ClientMessage::AnswerPrompt::op`]）。PC は
        /// 結果（[`AgentMessage::PromptResult`]）へそのまま添えて返す。欠けていれば古いサーバ
        #[serde(default, skip_serializing_if = "Option::is_none")]
        op: Option<crate::ws::OpId>,
    },
    /// 中継の台から押したキーを、端末へ送る（意味は [`crate::ws::ClientMessage::RelayKey`] と
    /// 同じ）。**押した中継（`requested_at`）がまだ出ていて、画面にそのダイアログが残っている
    /// ときだけ端末へ送る**。違えば送らず、理由を [`AgentMessage::Error`] で返す。
    ///
    /// 投げる前に**名乗り**（`supports_relay_key`）を見ること。
    RelayKey {
        card_id: CardId,
        key: String,
        requested_at: Timestamp,
    },
    /// 会話・コードを巻き戻す（意味は [`crate::ws::ClientMessage::Rewind`] と同じ）。
    ///
    /// **結果は [`AgentMessage::RewindOutcome`] で返る**（前提を満たさないときも `ok: false`）。
    /// 投げる前に**名乗り**（`supports_rewind`）を見ること。
    Rewind {
        card_id: CardId,
        target: RewindTarget,
        action: RewindAction,
        /// 依頼した画面の印（[`crate::ws::ClientMessage::Rewind::op`]）。PC は結果へそのまま添えて返す。
        /// 欠けていれば古いサーバ
        #[serde(default, skip_serializing_if = "Option::is_none")]
        op: Option<crate::ws::OpId>,
    },
    Resize {
        card_id: CardId,
        cols: u16,
        rows: u16,
    },
    /// 画面の配信を始める（§7-4）。**中身の実装はフェーズ4**。
    SubScreen {
        card_id: CardId,
        cols: u16,
        rows: u16,
    },
    /// 画面の配信を止める。視聴者が居なくなったときだけ飛ぶ（§7-4）
    UnsubScreen {
        card_id: CardId,
    },
    /// 設定変更の即時反映（§13-3）。次の接続を待たせない
    SetIntervals {
        intervals: Intervals,
    },
    /// フォルダの中身を教えてほしい（イシューグループ_2026_0805_0514 設計§4・§8）。
    ///
    /// **答えは [`AgentMessage::HostReply`] で返る。** カードに紐づかない問いなので、
    /// `card_id` は持たない——PJT を追加する場面では、まだカードが1枚も無い。
    ListDir {
        request_id: RequestId,
        /// 絶対パス。**`None` は「始まりの場所」＝その PC のホーム**（設計§26-2）。
        ///
        /// ホームを知っているのは PC 側だけなので、サーバが `~` を解決して送ることは
        /// できない。設計§13 は名乗りに添えて受け取る形にしていたが、それだと
        /// **ローカルモードで受け取れない**（あちらは PC の一覧そのものを持たない）。
        /// 省略できる形にすると、どちらの構成でも同じ1本の口で始まりへ辿り着ける。
        path: Option<String>,
    },
    /// ファイルの中身を教えてほしい（設計§4・§9）。
    ///
    /// **読むだけ。** 書く口は [`Self::WriteFile`] という**別の口**にしてある
    /// （`ファイルビュアにエディタ機能を追加` 設計§1-1）。**ここが両義になったのでは
    /// ない**——[`Self::ReadBlob`] と [`Self::WriteBlob`] を分けたのと同じ作法である。
    ReadFile {
        request_id: RequestId,
        path: String,
        /// 設定の上限（バイト）。**サーバが DB から読んで要求ごとに運ぶ**——読む側（PC）が
        /// これで守る（ブラウザの言い値は使わない。`ファイル閲覧の上限を設定から変え、
        /// 大きいものは流し読みする` 設計§2-4・§4）。
        ///
        /// **欄の無い古いサーバから受けたら `None`**＝PC は `fs::WHOLE_TEXT_BYTES` で守る
        /// （いまと同じ振る舞い）。古い PC はこの欄を知らずに無視し、自分の 3 MiB で守る
        /// ——どちらに倒れても安全側である。
        #[serde(default)]
        max_bytes: Option<u64>,
    },
    /// ファイルの**位置を指定して窓1つ**を読んでほしい（`ファイル閲覧の上限を設定から変え、
    /// 大きいものは流し読みする` 設計§2-4・§3-2）。答えは [`HostReply::FileRange`]。
    ///
    /// **[`Self::ReadFile`] と別の種別にしてある。** あちらは「全文（一括で読む線を超えたら
    /// 先頭の窓）」を返す口で、こちらは続きを位置で頼む口——欄の意味が違う。
    ///
    /// 投げる前に**名乗り**（`supports_file_range`）を見ること。名乗らない PC は接続を
    /// 保ったまま無視するので、投げると永遠に答えが返らない。
    ReadFileRange {
        request_id: RequestId,
        path: String,
        /// 読み始める位置（バイト）。文字の途中なら PC が次の字の頭へ寄せる
        offset: u64,
        /// 読む長さ（バイト）。PC が `fs::RANGE_MAX_BYTES` で切り詰める
        length: u64,
        /// 最初の改行の直後へ寄せるか（位置へ飛ぶとき、行頭から見せるため）
        align_line: bool,
        /// 設定の上限。意味は [`Self::ReadFile`] の同じ欄と同じ（`None` なら `WHOLE_TEXT_BYTES`）
        #[serde(default)]
        max_bytes: Option<u64>,
    },
    /// ファイルを**書き戻してほしい**（`ファイルビュアにエディタ機能を追加` 設計§2）。
    ///
    /// **[`Self::ReadFile`] と別の種別にしてある**（設計§1-1）。読む口に書く動作を足すと、
    /// あちらの doc が書いている「読むだけ」が嘘になる。[`Self::WriteBlob`] を足したときと
    /// 同じ作法である。
    ///
    /// # 許可された根を、要求と一緒に運ぶ
    ///
    /// **PC 側が独自に根を決めない**（設計§3-1）。決める場所が2つあると食い違う。
    /// サーバが設定と開いている PJT から組み立てたものを、そのまま渡す。PC 側は
    /// `canonicalize` した**実体**でもう一度確かめる——**規則は1つ
    /// （[`crate::path::is_writable`]）で、確かめる場所が2つあるだけ**である。
    ///
    /// 投げる前に**名乗り**（`supports_file_write`）を見ること。名乗らない PC は接続を
    /// 保ったまま無視するので、投げると永遠に答えが返らない。
    WriteFile {
        request_id: RequestId,
        path: String,
        /// 書き戻す中身。**文字コードは推定も変換もしない**（設計§9）——読めたものを
        /// そのまま書き戻す
        text: String,
        /// 読んだ時点の印（[`crate::fs::FileContent`] の `stamp`）。
        ///
        /// **空を受け取ったら断る**（設計§8-3）。省けば上書きできる道を残すと、
        /// 競合の検知は「印を付けた人だけが守られる」ものになる
        stamp: String,
        /// 書いてよい場所の一覧。**サーバが組み立てたものをそのまま使う**
        roots: Vec<String>,
    },
    /// フォルダかファイルを**1つ作ってほしい**
    /// （`フォルダとファイルを追加できるようにしてほしい` 設計§4-4）。
    ///
    /// **[`Self::WriteFile`] と別の種別にしてある。** あちらは「既にあるものを
    /// 上書きする」で、こちらは「無いものを作る」——向きも、断る理由も違う。
    ///
    /// # 許可された根を、要求と一緒に運ぶ
    ///
    /// [`Self::WriteFile`] と同じく、**PC 側が独自に根を決めない**。サーバが組み立てた
    /// ものをそのまま渡し、PC 側は `canonicalize` した**実体**でもう一度確かめる。
    ///
    /// 投げる前に**名乗り**（`supports_fs_edit`）を見ること。名乗らない PC は接続を
    /// 保ったまま無視するので、投げると永遠に答えが返らない。
    CreateEntry {
        request_id: RequestId,
        /// 作る場所（親フォルダ）のパス
        parent: String,
        /// 作る名前（1階層だけ。規則は [`crate::name::check_name`]）
        name: String,
        /// 作る種別。**[`crate::fs::EntryKind::Symlink`] は作れない**（PC 側が断る）
        kind: crate::fs::EntryKind,
        /// 作ってよい場所の一覧。**サーバが組み立てたものをそのまま使う**
        roots: Vec<String>,
    },
    /// フォルダかファイルの**名前を変えてほしい**
    /// （`フォルダとファイルを追加できるようにしてほしい` 設計§4-4）。
    ///
    /// **中身も場所も変えない**（親はそのまま）。上書きしない——宛先に実体が在れば
    /// `Conflict` で断る（大小文字だけの変更は、同じ実体を指すので通す）。
    ///
    /// 投げる前に**名乗り**（`supports_fs_edit`）を見ること。名乗らない PC は接続を
    /// 保ったまま無視するので、投げると永遠に答えが返らない。
    RenameEntry {
        request_id: RequestId,
        /// 名前を変える対象のパス
        path: String,
        /// 新しい名前（1階層だけ。規則は [`crate::name::check_name`]）
        name: String,
        /// 変えてよい場所の一覧。**サーバが組み立てたものをそのまま使う**
        roots: Vec<String>,
    },
    /// フォルダかファイルを**消してほしい**（追記 2026-12-01）。
    ///
    /// **中身ごとは消さない。** フォルダは空のときだけ消せる（空でなければ `Conflict`）。
    /// リンクは**辿らずにリンク本体を消す**。
    ///
    /// 投げる前に**名乗り**（`supports_fs_edit`）を見ること。名乗らない PC は接続を
    /// 保ったまま無視するので、投げると永遠に答えが返らない。
    DeleteEntry {
        request_id: RequestId,
        /// 消す対象のパス
        path: String,
        /// 消してよい場所の一覧。**サーバが組み立てたものをそのまま使う**
        roots: Vec<String>,
    },
    /// フォルダかファイルを**別のフォルダへ移してほしい**（`フォルダやファイルを
    /// ドラッグで移動できるようにする` 設計§2）。
    ///
    /// **[`Self::RenameEntry`] と別の種別にしてある。** あちらは**親を変えない**——
    /// 名前の規則（[`crate::name::check_name`]）を通し、同じ親の中で `rename` する。
    /// こちらは**名前を変えず、親だけを変える**。まとめると、移動のたびに名前の規則を
    /// 通すことになり、移動先だけを確かめればよい場面で余計な断りが出る。
    ///
    /// **動かす先は「フォルダ」だけ**。宛先がファイルなら PC 側が `NotDirectory` で断る。
    /// **自分自身や自分の子孫へは移せない**（PC 側が `Conflict`）。
    ///
    /// 投げる前に**名乗り**（`supports_fs_move`）を見ること。名乗らない PC は接続を
    /// 保ったまま無視するので、投げると永遠に答えが返らない。
    MoveEntry {
        request_id: RequestId,
        /// 移す対象のパス
        path: String,
        /// 移す先のフォルダ
        to: String,
        /// 移してよい場所の一覧。**サーバが組み立てたものをそのまま使う**
        roots: Vec<String>,
    },
    /// ホームの下のフォルダを**名前で探してほしい**（PJT 追加シートの「フォルダを探す」）。
    ///
    /// 探し始める場所は PC が決める（ホーム）。`query` は大文字小文字を区別せず、
    /// フォルダ名に**字の順番どおりに現れる**ものが当たる。答えは [`HostReply::FolderSearch`]。
    ///
    /// 投げる前に**名乗り**（`supports_fs_search`）を見ること。名乗らない PC は接続を
    /// 保ったまま無視するので、投げると永遠に答えが返らない。
    SearchFolders {
        request_id: RequestId,
        query: String,
    },
    /// ファイルを**バイト列で**教えてほしい（`ファイル閲覧で画像とHTMLも表示する` 設計§3-3）。
    ///
    /// **[`Self::ReadFile`] と別の種別にしてある。** あちらは「テキストだけ」を契約に
    /// していて、答えの型（[`crate::fs::FileContent`]）もそれに合わせてある。
    ///
    /// 投げる前に**名乗り**（`supports_blob_read`）を見ること。名乗らない PC は
    /// 接続を保ったまま無視するので、投げると永遠に答えが返らない。
    ReadBlob {
        request_id: RequestId,
        path: String,
    },
    /// 添付を**置いてほしい**（`メッセージに画像を添付できるようにする` 設計§4）。
    ///
    /// **置き場所を決めるのは PC 側**である。サーバは「このカードの、この媒体型の
    /// バイト列」だけを渡し、`<state_dir>` の下のどこへ置くかには口を出さない——
    /// `state_dir` の解決は PC 側の設定に属するので、サーバが組み立てると
    /// **繋いだ PC ごとに違う場所を指す**ことになる。
    ///
    /// 投げる前に**名乗り**（`supports_blob_write`）を見ること。名乗らない PC は
    /// 接続を保ったまま無視するので、投げると永遠に答えが返らない。
    WriteBlob {
        request_id: RequestId,
        card_id: CardId,
        /// `image/png` など。**PC 側がここから拡張子を決める**
        media_type: String,
        /// 中身。**線に載るときだけ base64 の文字列になる**（[`crate::fs::WrittenBlob`] と同じ）
        #[serde(with = "crate::fs::base64_bytes")]
        data: Vec<u8>,
    },
    /// この PC のログを引かせてほしい（ログ設計§13-1）。
    ///
    /// **答えは [`AgentMessage::HostReply`] で返る**——フォルダ・ファイルと同じ1本の
    /// 問答の道に相乗りする。カードに紐づかないので `card_id` は持たない。
    ///
    /// 絞り込みを [`crate::logs::LogQuery`] として**まるごと相手へ渡す**のは、線の予算
    /// （512 KiB）に対してファイルの上限が 512 MiB あるためで、こちらで絞る形にすると
    /// そもそも運びきれない（ログ設計§25-2）。
    ReadLog {
        request_id: RequestId,
        query: crate::logs::LogQuery,
    },
    /// この PC の資源を聞く（起こし直し設計§18-4）。
    ///
    /// **押した瞬間にだけ聞く。** 常時報告にしないのは、メモリは秒単位で動くので
    /// 定期的に運んでも**古い値を配るだけ**になり、経路と嵩だけが増えるため。
    /// 「入るか」を判断したいのは押した瞬間の1回きりである。
    HostResources {
        request_id: RequestId,
    },
    /// 添付を掃く／掃いたらどうなるかを聞く（メモ設計§10-2）。
    ///
    /// # なぜ下見と本番が同じ種別なのか
    ///
    /// 要件10 は同意を取ってから消すことを求めており、**同意の画面に出した数の
    /// とおりに消えること**が同意の意味そのものである。種別を分けると片方だけ
    /// 直せてしまうので、**`apply` の真偽1つ**で分ける。
    ///
    /// # なぜ上限を引数で渡すのか
    ///
    /// **PC 側の toml ではなく、アカウントの設定（`memo_max_bytes`）を使う**
    /// （メモ設計§11-2 の追記）。設定はサーバの記録に在るので、**サーバが読んで
    /// 渡す**——PC 側に問い合わせる道を作ると、同じ値の出どころが2つになる。
    ///
    /// **起動時の掃除（`sweep_on_start`）は toml のままで、こちらは通らない。**
    SweepAttachments {
        request_id: RequestId,
        retention_days: u64,
        max_bytes: u64,
        sweep_bytes: u64,
        /// 真なら実際に消す。**偽なら1バイトも触らずに数だけ返す。**
        apply: bool,
    },
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;
    use crate::{Node, NodeId, ProjectId, RateLimitWindow, ws::ParserState, ws::SelfhealPhase};

    fn roundtrip<T>(value: &T) -> T
    where
        T: Serialize + for<'de> Deserialize<'de>,
    {
        let text = serde_json::to_string(value).expect("シリアライズできること");
        serde_json::from_str(&text).expect("デシリアライズできること")
    }

    fn sample_meta() -> SessionMeta {
        SessionMeta {
            card_id: CardId::new(),
            project: ProjectId("/home/example/dev/app".to_string()),
            claude_session_id: None,
            resumed_from: None,
            permission_mode: Some(PermissionMode::new("acceptEdits")),
            model: Some(ModelId::new("claude-opus-5")),
            model_label: Some("Opus 5".to_string()),
            model_requested: None,
            status: SessionStatus::Working,
            stopped_from: None,
            subagent_active: 0,
            last_activity_at: 1_700_000_000_000,
            last_assistant_message: None,
            created_at: 1_699_999_000_000,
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

    fn sample_listing() -> crate::fs::DirListing {
        crate::fs::DirListing {
            path: "/home/example/dev/app".to_string(),
            entries: vec![
                crate::fs::DirEntry {
                    name: ".claude".to_string(),
                    kind: crate::fs::EntryKind::Dir,
                    is_project: false,
                    writable: false,
                },
                crate::fs::DirEntry {
                    name: "計画.md".to_string(),
                    kind: crate::fs::EntryKind::File,
                    is_project: false,
                    writable: false,
                },
            ],
            truncated: false,
            writable: false,
        }
    }

    fn sample_query() -> crate::logs::LogQuery {
        crate::logs::LogQuery {
            // **絶対時刻で送る。** 相対の綴りを相手に解かせると時計のずれが見えなくなる
            since: "2026-08-08T00:00:00.000Z".to_string(),
            level: "INFO".to_string(),
            card: None,
            proc: Some("session-host".to_string()),
            grep: Some("パーサ".to_string()),
            grep_on_raw: false,
            sanitize: false,
        }
    }

    fn sample_chunk() -> crate::logs::LogChunk {
        crate::logs::LogChunk {
            // PC は空で返す。埋めるのはサーバ
            host: String::new(),
            host_now: "2026-08-08T01:23:45.678Z".to_string(),
            lines: vec![
                r#"{"ts":"2026-08-08T01:00:00.000Z","level":"WARN","target":"session_host_core::parser","proc":"session-host","pid":29381,"run_id":"9f2c","msg":"パーサへ履歴の監視を頼みました"}"#
                    .to_string(),
            ],
            truncated: false,
            broken: 0,
            leaks: 0,
        }
    }

    #[test]
    fn agent_messageは全種が往復する() {
        let card_id = CardId::new();
        let all = vec![
            AgentMessage::Hello {
                protocol_version: A2S_VERSION,
                agent_version: "0.1.0".to_string(),
                agent_name: "仕事用ノート".to_string(),
                available_modes: vec![
                    PermissionMode::new("default"),
                    PermissionMode::new("acceptEdits"),
                ],
                always_bypass_permissions: false,
                supports_host_fs: true,
                supports_log_read: true,
                supports_resources: true,
                supports_revive: true,
                supports_blob_read: true,
                supports_blob_write: true,
                supports_attachment_sweep: true,
                supports_recall: true,
                supports_file_write: true,
                supports_file_range: true,
                supports_fs_edit: true,
                supports_fs_move: true,
                supports_fs_search: true,
                supports_effort: true,
                supports_prompt_answer: true,
                supports_rewind: true,
                supports_rewind_by_text: true,
                supports_relay_key: true,
            },
            AgentMessage::SessionUpsert {
                session: Box::new(sample_meta()),
            },
            AgentMessage::SessionRemoved { card_id },
            AgentMessage::Status {
                card_id,
                status: SessionStatus::Ended { ok: true },
                subagent_active: 0,
                last_activity_at: 1_700_000_000_000,
            },
            AgentMessage::ContextUsage {
                card_id,
                usage: Some(ContextUsage {
                    used_percentage: 24,
                    total_input_tokens: 241_479,
                    context_window_size: 1_000_000,
                }),
            },
            // **値が消える向きも運ぶ**（`/compact` の直後）。`Some` だけを固定すると、
            // 畳んだあとゲージが古い値のまま残る形を誰も見ていないことになる
            AgentMessage::ContextUsage {
                card_id,
                usage: None,
            },
            // エフォートも**消える向き**（受け付けないモデルへ替わった）を運ぶ
            AgentMessage::Effort {
                card_id,
                effort: Some("xhigh".to_string()),
            },
            AgentMessage::Effort {
                card_id,
                effort: None,
            },
            AgentMessage::Prompt {
                card_id,
                prompt: Some(PendingPrompt {
                    request_id: "9f2c".to_string(),
                    kind: crate::PromptKind::Question,
                    tool_name: "AskUserQuestion".to_string(),
                    tool_input: serde_json::json!({"questions": []}),
                    suggestions: Vec::new(),
                    permission_mode: None,
                    requested_at: 1_766_200_000_000,
                    agent_type: None,
                    subagent: false,
                    waiting: 0,
                    notice: None,
                }),
            },
            AgentMessage::Prompt {
                card_id,
                prompt: None,
            },
            AgentMessage::ScreenRelay {
                card_id,
                relay: Some(ScreenRelay {
                    text: "Trust this folder?".to_string(),
                    requested_at: 1_766_200_000_000,
                    fading: true,
                    rev: None,
                    styled: None,
                    decides: false,
                }),
            },
            AgentMessage::ScreenRelay {
                card_id,
                relay: None,
            },
            AgentMessage::RewindOutcome {
                card_id,
                outcome: RewindOutcome {
                    ok: true,
                    message: "巻き戻しました".to_string(),
                    restored_text: Some("本文".to_string()),
                    stopped_screen: None,
                },
                op: Some(crate::ws::OpId::new()),
            },
            AgentMessage::PromptResult {
                card_id,
                op: Some(crate::ws::OpId::new()),
                ok: false,
                message: "確認はもうありません".to_string(),
            },
            // **窓を2本入れる。** 1本だけ置くと、並びが本当に並びとして往復するのか
            // （本数を固定していないか）を誰も見ていないことになる
            AgentMessage::RateLimits {
                limits: RateLimits {
                    windows: vec![
                        RateLimitWindow {
                            name: "five_hour".to_string(),
                            used_percentage: 41,
                            resets_at: 1_757_000_000,
                        },
                        RateLimitWindow {
                            name: "seven_day".to_string(),
                            used_percentage: 63,
                            resets_at: 1_757_400_000,
                        },
                    ],
                },
                // **指紋も往復させる。** ここが落ちると、セルフホストでだけ
                // 別アカウントへの切り替えが受け口へ伝わらない
                login: Some(ClaudeLoginFingerprint("0123456789abcdef".to_string())),
            },
            AgentMessage::SessionCost {
                card_id,
                cost: SessionCost {
                    total_cost_cents: 6477,
                    total_api_duration_ms: 812_345,
                    total_duration_ms: 3_600_000,
                    total_lines_added: 1240,
                    total_lines_removed: 318,
                },
            },
            AgentMessage::TranscriptBatch {
                batch_id: BatchId(7),
                card_id,
                nodes: vec![TreeNode {
                    id: NodeId("node-1".to_string()),
                    parent: None,
                    node: Node::AssistantText {
                        text: "了解しました".to_string(),
                        error: false,
                    },
                    ts: 1_700_000_000_000,
                    branch: 0,
                }],
            },
            AgentMessage::TranscriptReset {
                batch_id: BatchId(8),
                card_id,
            },
            AgentMessage::ParserStatus {
                state: ParserState::Degraded,
                detail: Some("パーサが応答しません".to_string()),
            },
            AgentMessage::Selfheal {
                phase: SelfhealPhase::Swapped,
                detail: None,
            },
            AgentMessage::Error {
                card_id: Some(card_id),
                message: "切替中です".to_string(),
                kind: ErrorKind::Model,
                busy: None,
                withdrawn: None,
                ops: Vec::new(),
            },
            // 起こし直しの競合と終わった断り（寝ているカードばかりなのに、メモリ不足で
            // セッションを起こせない 設計§7-3）。**3値とも運べないと、セルフホストでだけ
            // 枝分かれが断りを拾えない**
            AgentMessage::Error {
                card_id: Some(card_id),
                message: "このカードは復旧中です".to_string(),
                kind: ErrorKind::Revive,
                busy: Some(true),
                withdrawn: None,
                ops: Vec::new(),
            },
            AgentMessage::Error {
                card_id: Some(card_id),
                message: "メモリが足りないので起こし直せません".to_string(),
                kind: ErrorKind::Revive,
                busy: Some(false),
                withdrawn: None,
                ops: Vec::new(),
            },
            // 終了の頼みで取り下げた断り（実装レビュー第4回 Astra 1）。**運べないと、セルフホスト
            // でだけ CLI の終了が取り下げで満ちない**
            AgentMessage::Error {
                card_id: Some(card_id),
                message: "終了を頼まれたので、起こし直しをやめました".to_string(),
                kind: ErrorKind::Revive,
                busy: Some(false),
                withdrawn: Some(crate::ws::Withdrawal::Kill),
                ops: Vec::new(),
            },
            AgentMessage::ModelTable {
                cli_version: "2.1.220".to_string(),
                catalog: serde_json::json!([{ "id": "claude-opus-5", "label": "Opus 5" }]),
                aliases: serde_json::json!([{ "alias": "opus", "resolved": "claude-opus-5" }]),
                picker: serde_json::json!({ "options": [{ "model": "sol" }] }),
            },
            AgentMessage::HostReply {
                request_id: RequestId::new(),
                reply: HostReply::Dir(sample_listing()),
            },
        ];
        for message in &all {
            assert_eq!(&roundtrip(message), message);
        }
    }

    #[test]
    fn server_to_agentは全種が往復する() {
        let card_id = CardId::new();
        let intervals = Intervals {
            sync_secs: 20,
            screen_ms: 20_000,
            scrollback_lines: 1000,
        };
        let all = vec![
            ServerToAgent::Hello {
                protocol_version: A2S_VERSION,
                server_version: "0.1.0".to_string(),
                agent_id: AgentId::new(),
                intervals,
            },
            ServerToAgent::BatchAck {
                batch_id: BatchId(7),
            },
            ServerToAgent::Spawn {
                cwd: "/home/example/dev/app".to_string(),
                permission_mode: None,
            },
            // 復旧（設計§5-1）。**モードを持った形で置く**——記録どおりのモードで
            // 起こすのがこの機能の約束なので、省いた形だけを固定すると、
            // 組で運べることを誰も見ていない状態になる
            ServerToAgent::ReviveSession {
                card_id,
                cwd: "/home/example/dev/app".to_string(),
                permission_mode: Some(PermissionMode::new("bypassPermissions")),
                claude_session_id: crate::ClaudeSessionId::new(),
                op: None,
            },
            ServerToAgent::Kill { card_id, op: None },
            ServerToAgent::Archive { card_id },
            ServerToAgent::Forget { card_id },
            ServerToAgent::StopForRemoval { card_id },
            ServerToAgent::SendInput {
                card_id,
                text: "/rewind".to_string(),
                attachments: Vec::new(),
                attachments_at: Vec::new(),
                // 段取りが撃つ側。**届いたことを確かめる**（ブランチ設計§3-7）
                confirm: true,
                op: None,
            },
            ServerToAgent::SendInput {
                card_id,
                text: "これを見て".to_string(),
                attachments: vec!["/state/attachments/x/20260902-010203-a1b2c3d4.png".to_string()],
                attachments_at: vec![Some(2), None],
                // 人が押した送信。確かめない
                confirm: false,
                op: Some(crate::ws::OpId::new()),
            },
            ServerToAgent::CancelInput {
                card_id,
                op: crate::ws::OpId::new(),
            },
            ServerToAgent::SetPermissionMode {
                card_id,
                mode: PermissionMode::new("acceptEdits"),
            },
            ServerToAgent::SetModel {
                card_id,
                model: ModelId::new("opus"),
            },
            ServerToAgent::SetEffort {
                card_id,
                level: "high".to_string(),
            },
            ServerToAgent::AnswerPrompt {
                card_id,
                request_id: "9f2c".to_string(),
                answer: PromptAnswer::Allow { suggestion: None },
                op: Some(crate::ws::OpId::new()),
            },
            ServerToAgent::RelayKey {
                card_id,
                key: "enter".to_string(),
                requested_at: 1_766_200_000_000,
            },
            ServerToAgent::Rewind {
                card_id,
                target: RewindTarget {
                    nth_from_latest: 1,
                    text_head: "先頭".to_string(),
                    same_text_after: Some(0),
                },
                action: RewindAction::RestoreConversation,
                op: Some(crate::ws::OpId::new()),
            },
            ServerToAgent::Resize {
                card_id,
                cols: 120,
                rows: 40,
            },
            ServerToAgent::SubScreen {
                card_id,
                cols: 120,
                rows: 40,
            },
            ServerToAgent::UnsubScreen { card_id },
            ServerToAgent::SetIntervals { intervals },
            ServerToAgent::ListDir {
                request_id: RequestId::new(),
                path: Some("/home/example/dev/app".to_string()),
            },
            // 省略＝ホームから始める（§26-2）。**省いた形も往復すること**を固定する
            ServerToAgent::ListDir {
                request_id: RequestId::new(),
                path: None,
            },
            ServerToAgent::SearchFolders {
                request_id: RequestId::new(),
                query: "mix".to_string(),
            },
            // 上限つき（`ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§2-4）。
            // **欄のある形と無い形（`None`）の両方が往復すること**を固定する
            ServerToAgent::ReadFile {
                request_id: RequestId::new(),
                path: "/home/example/dev/app/計画.md".to_string(),
                max_bytes: Some(crate::fs::WHOLE_TEXT_BYTES),
            },
            ServerToAgent::ReadFile {
                request_id: RequestId::new(),
                path: "/home/example/dev/app/計画.md".to_string(),
                max_bytes: None,
            },
            // 窓読み（同 設計§2-4）。**足したら必ずここへ足す**
            ServerToAgent::ReadFileRange {
                request_id: RequestId::new(),
                path: "/home/example/dev/app/大きい.log".to_string(),
                offset: 262_144,
                length: 1_048_576,
                align_line: true,
                max_bytes: Some(5 * 1024 * 1024 * 1024),
            },
            ServerToAgent::ReadBlob {
                request_id: RequestId::new(),
                path: "/home/example/dev/app/撮った.png".to_string(),
            },
            ServerToAgent::ReadLog {
                request_id: RequestId::new(),
                query: sample_query(),
            },
            // 作る・名前を変える・消す（`フォルダとファイルを追加できるようにしてほしい`
            // 設計§4-4・追記 2026-12-01）。**足したら必ずここへ足す**——
            // この検査の名前は「全種が往復する」なので、抜けると意図と食い違う
            ServerToAgent::CreateEntry {
                request_id: RequestId::new(),
                parent: "/home/example/dev/app".to_string(),
                name: "新しい".to_string(),
                kind: crate::fs::EntryKind::Dir,
                roots: vec!["/home/example/dev/app".to_string()],
            },
            ServerToAgent::RenameEntry {
                request_id: RequestId::new(),
                path: "/home/example/dev/app/元.md".to_string(),
                name: "後.md".to_string(),
                roots: vec!["/home/example/dev/app".to_string()],
            },
            ServerToAgent::DeleteEntry {
                request_id: RequestId::new(),
                path: "/home/example/dev/app/消す.md".to_string(),
                roots: vec!["/home/example/dev/app".to_string()],
            },
            // 資源を聞く（起こし直し設計§18-4）。**足したら必ずここへ足す**——
            // この検査の名前は「全種が往復する」なので、抜けると意図と食い違う
            ServerToAgent::HostResources {
                request_id: RequestId::new(),
            },
        ];
        for message in &all {
            assert_eq!(&roundtrip(message), message);
        }
    }

    #[test]
    fn 種別名はスネークケースのtフィールドで表現される() {
        // ブラウザ向け（`ws.rs`）と同じ作りにしてある。**同じ名前の別物**が両方に
        // 存在するので、線の上の形をここで固定しておかないと取り違えに気づけない
        let card_id = CardId::new();
        let text = serde_json::to_string(&AgentMessage::TranscriptReset {
            batch_id: BatchId(3),
            card_id,
        })
        .unwrap();
        assert_eq!(
            text,
            format!(r#"{{"t":"transcript_reset","batch_id":3,"card_id":"{card_id}"}}"#)
        );

        let text = serde_json::to_string(&ServerToAgent::BatchAck {
            batch_id: BatchId(3),
        })
        .unwrap();
        assert_eq!(text, r#"{"t":"batch_ack","batch_id":3}"#);
    }

    #[test]
    fn 知らない種別は受け取りを拒否する() {
        // 版交渉を通ったのに解釈できないものが来たなら、それは実装の食い違い。
        // 黙って無視すると「繋がっているのに何も起きない」になる
        assert!(serde_json::from_str::<AgentMessage>(r#"{"t":"未来の種別"}"#).is_err());
        assert!(serde_json::from_str::<ServerToAgent>(r#"{"t":"未来の種別"}"#).is_err());
    }

    #[test]
    fn モデルの表は解釈せずそのまま運ぶ() {
        // サーバが表の形を知らないままで済むことが、この設計の狙い（§13-4）。
        // 知らないキーが増えても落ちないことを固定する
        let message = AgentMessage::ModelTable {
            cli_version: "9.9.9".to_string(),
            catalog: serde_json::json!([{ "まだ無いキー": { "深い": [1, null] } }]),
            aliases: serde_json::json!({}),
            picker: serde_json::json!({ "options": [] }),
        };
        assert_eq!(roundtrip(&message), message);

        // 古いセッションホストは `picker` を送らない。既定（null）へ落ちて読めること
        let old = r#"{"t":"model_table","cli_version":"1.0.0","catalog":[],"aliases":[]}"#;
        match serde_json::from_str::<AgentMessage>(old) {
            Ok(AgentMessage::ModelTable { picker, .. }) => {
                assert_eq!(picker, serde_json::Value::Null);
            }
            other => panic!("古い形を読めません: {other:?}"),
        }
    }

    #[test]
    fn 答えの13種と理由の7値がすべて往復する() {
        // 断る側を1つでも落とすと、その理由だけが画面へ出せなくなる。
        // 「まとめて駄目でした」に潰れるのを防ぐため、**7値を数え上げて**固定する
        let reasons = [
            HostFailure::NotFound,
            HostFailure::Denied,
            HostFailure::NotDirectory,
            HostFailure::TooLarge,
            HostFailure::Unsupported,
            HostFailure::Unavailable,
            HostFailure::Conflict,
        ];
        let mut all = vec![
            HostReply::Dir(sample_listing()),
            HostReply::File(crate::fs::FileContent {
                path: "/home/example/dev/app/計画.md".to_string(),
                text: "# 計画\n- [x] 済み\n".to_string(),
                truncated: false,
                bytes: 24,
                stamp: "24-1700000000000000000".to_string(),
                // PC は決めない（サーバが上書きする）。設計§8
                writable: false,
            }),
            // 窓1つ（`ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§2-4）。
            // 多バイト字・引用符・バックスラッシュを混ぜる。**足したら必ずここへ足す**
            HostReply::FileRange(crate::fs::FileChunk {
                path: "/home/example/dev/app/大きい.log".to_string(),
                start: 262_144,
                end: 524_288,
                bytes: 6_442_450_944,
                text: "あ\"\\\n行\t".to_string(),
                stamp: "6442450944-1700000000000000000".to_string(),
                at_line_start: true,
            }),
            // 書き戻した答え（`ファイルビュアにエディタ機能を追加` 設計§2）。
            // **足したら必ずここへ足す**
            HostReply::Wrote(crate::fs::WrittenFile {
                path: "/home/example/dev/app/計画.md".to_string(),
                bytes: 31,
                stamp: "31-1700000000999999999".to_string(),
            }),
            HostReply::Log(sample_chunk()),
            // バイト列（`ファイル閲覧で画像とHTMLも表示する` 設計§3-3）。**足したら必ずここへ足す**
            HostReply::Blob(crate::fs::FileBlob {
                path: "/home/example/dev/app/撮った.png".to_string(),
                media_type: "image/png".to_string(),
                bytes: 3,
                data: vec![0x00, 0x7f, 0xff],
            }),
            // 資源（起こし直し設計§18-4）。**足したら必ずここへ足す**——
            // 台帳が数えていない種別は、綴りが変わっても誰も気づかない
            HostReply::Resources(crate::HostResources {
                total_mb: 15_700,
                available_mb: 8_192,
                swap_free_mb: 4_096,
                estimate_mb: 780,
                headroom_mb: 2_048,
                fits_now: Some(7),
                // WSL の外側で抑えた姿。**両方 `None` にすると「WSL でない機械」に
                // なり、この2欄が線を通ることを確かめたことにならない**
                host_free_mb: Some(6_000),
                counted_mb: Some(6_000),
                // 新しい4欄（寝ているカードばかりなのに、メモリ不足でセッションを起こせない
                // 設計§5）。**`None` にすると線を通ることを確かめたことにならない**
                host_free_age_sec: Some(240),
                host_free_state: Some(crate::HostFreeState::Failed),
                host_free_error: Some("起動できません: 見つかりません".to_string()),
                effective_mb: Some(5_000),
                // あと何秒新しいか（実装レビュー第2回 Astra 5）。**`None` にすると線を通る
                // ことを確かめたことにならない**
                host_free_fresh_for_sec: Some(56),
            }),
            // 実在する CLI セッション（名前付け設計§8-3）。**足したら必ずここへ足す**
            HostReply::Sessions {
                ids: vec![crate::ClaudeSessionId::new()],
            },
            // 作った・名前を変えた・消した（`フォルダとファイルを追加できるようにしてほしい`
            // 設計§4-4・追記 2026-12-01）。**足したら必ずここへ足す**
            HostReply::Created(crate::fs::EntryRef {
                path: "/home/example/dev/app/新しい.md".to_string(),
                kind: crate::fs::EntryKind::File,
            }),
            HostReply::Renamed(crate::fs::EntryRef {
                path: "/home/example/dev/app/後の名.md".to_string(),
                kind: crate::fs::EntryKind::File,
            }),
            HostReply::Deleted(crate::fs::EntryRef {
                path: "/home/example/dev/app/消した.md".to_string(),
                kind: crate::fs::EntryKind::File,
            }),
            HostReply::Moved(crate::fs::EntryRef {
                path: "/home/example/dev/app/移した.md".to_string(),
                kind: crate::fs::EntryKind::File,
            }),
            HostReply::FolderSearch(crate::fs::FolderSearchResult {
                hits: vec![crate::fs::FolderHit {
                    path: "/home/example/dev/app".to_string(),
                    is_project: true,
                }],
                truncated: false,
            }),
        ];
        for reason in reasons {
            all.push(HostReply::Failed {
                reason,
                detail: "実際の理由がここに入る".to_string(),
            });
        }
        // 窓1つ（`FileRange`）を足して8つ（`ファイル閲覧の上限を設定から変え、大きいものは
        // 流し読みする` 設計§2-4）。移した（`Moved`）を足して12種、フォルダ探し（`FolderSearch`）を足して13種
        assert_eq!(all.len(), 13 + reasons.len());
        for reply in &all {
            assert_eq!(&roundtrip(reply), reply);
        }
    }

    /// **PC の答えに知らない状態の綴りが混ざっても、資源の答えとして解ける**（実装レビュー
    /// Fable 2）。線の上で実際に運ばれる形（`AgentMessage::HostReply`）で見る——
    /// 解けないと、古いサーバは答えを丸ごと「聞けなかった」にする。
    #[test]
    fn 新しいpcが足した外側の様子も資源の答えとして読める() {
        // 線の形は実物から作る（手で JSON を組むと、包みの綴りを取り違えても気づけない）
        let mut line = serde_json::to_value(AgentMessage::HostReply {
            request_id: RequestId::new(),
            reply: HostReply::Resources(crate::HostResources {
                total_mb: 16_000,
                available_mb: 12_000,
                swap_free_mb: 0,
                estimate_mb: 780,
                headroom_mb: 2_048,
                fits_now: Some(3),
                host_free_mb: Some(6_000),
                counted_mb: Some(6_000),
                host_free_age_sec: Some(4),
                host_free_state: Some(crate::HostFreeState::Fresh),
                host_free_error: None,
                effective_mb: Some(6_000),
                host_free_fresh_for_sec: Some(56),
            }),
        })
        .expect("書けること");
        let 状態 = line
            .pointer_mut("/reply/host_free_state")
            .expect("状態の欄が線に載っていること");
        assert_eq!(*状態, serde_json::json!("fresh"));
        *状態 = serde_json::json!("throttled");
        let message: AgentMessage =
            serde_json::from_value(line.clone()).expect("★知らない状態の綴りで、答えごと解けない");
        let AgentMessage::HostReply {
            reply: HostReply::Resources(resources),
            ..
        } = message
        else {
            panic!("資源の答えとして読めていない: {line}");
        };
        assert_eq!(
            resources.host_free_state,
            Some(crate::HostFreeState::Unknown)
        );
    }

    #[test]
    fn request_idは薄い包みとして往復する() {
        // `BatchId` と同じ形にしてある。包みが厚いと、線の上の見た目が変わる
        let id = RequestId::new();
        assert_eq!(roundtrip(&id), id);
        assert_eq!(serde_json::to_string(&id).unwrap(), format!("\"{}\"", id.0));
    }

    #[test]
    fn 断りの性質を持たない古い_pc_の知らせは判別できないと読む() {
        // 設計§7-3。**欠けを `false` と読むと、古い PC の競合を「終わった断り」と誤読し、
        // 待てば起きる枝分かれを失敗させる**。`None` は書き出さない（古いサーバへ余計な
        // 欄を送らない）
        let 古い =
            r#"{"t":"error","card_id":null,"message":"このカードは復旧中です","kind":"revive"}"#;
        let AgentMessage::Error { busy, .. } = serde_json::from_str(古い).unwrap() else {
            panic!("error として読めていない");
        };
        assert_eq!(busy, None);
        let json = serde_json::to_string(&AgentMessage::Error {
            card_id: None,
            message: "x".to_string(),
            kind: ErrorKind::Revive,
            busy: None,
            withdrawn: None,
            ops: Vec::new(),
        })
        .unwrap();
        assert!(!json.contains("busy"), "{json}");
    }

    #[test]
    fn 取り下げの理由を持たない古い_pc_の知らせは取り下げではないと読む() {
        // 実装レビュー第4回 Astra 1。PC → サーバの間は別の型が運ぶ。欠けは `None`（終了の待ちを
        // 満たさない）、`None` は書き出さない、知らない綴りでも `Error` ごと落とさない
        let 古い = r#"{"t":"error","card_id":null,"message":"x","kind":"revive","busy":false}"#;
        let AgentMessage::Error { withdrawn, .. } = serde_json::from_str(古い).unwrap() else {
            panic!("error として読めていない");
        };
        assert_eq!(withdrawn, None);
        let 知らない綴り = r#"{"t":"error","card_id":null,"message":"x","kind":"revive","busy":false,"withdrawn":"paused"}"#;
        let AgentMessage::Error { withdrawn, .. } =
            serde_json::from_str(知らない綴り).expect("知らない綴りでも error として読めること")
        else {
            panic!("error として読めていない");
        };
        assert_eq!(withdrawn, Some(crate::ws::Withdrawal::Unknown));
        let json = serde_json::to_string(&AgentMessage::Error {
            card_id: None,
            message: "x".to_string(),
            kind: ErrorKind::Revive,
            busy: Some(false),
            withdrawn: None,
            ops: Vec::new(),
        })
        .unwrap();
        assert!(!json.contains("withdrawn"), "{json}");
    }

    #[test]
    fn 頼みの番号と終了の答えは欠けても読め_知らない答えは成功と読まない() {
        // 実装レビュー第6回 Astra 1・3。PC ⇄ サーバの間も別の型が運ぶ。頼み（`Kill.op`・
        // `ReviveSession.op`）と断り（`Error.ops`）は欠けても読め、無ければ書き出さない。
        // 答え（`KillAnswer`）の知らない綴りは `Unknown` に落ちて種別ごと読めなくならない
        let op = crate::ws::OpId::new();
        let 古い終了 = r#"{"t":"kill","card_id":"00000000-0000-0000-0000-000000000001"}"#;
        let ServerToAgent::Kill { op: 欠け, .. } = serde_json::from_str(古い終了).unwrap()
        else {
            panic!("kill として読めていない");
        };
        assert_eq!(欠け, None);
        let 番号付き = ServerToAgent::Kill {
            card_id: CardId::new(),
            op: Some(op),
        };
        assert_eq!(roundtrip(&番号付き), 番号付き);
        let json = serde_json::to_string(&ServerToAgent::Kill {
            card_id: CardId::new(),
            op: None,
        })
        .unwrap();
        assert!(!json.contains(r#""op""#), "{json}");

        let 答え = AgentMessage::ReviveAnswer {
            card_id: CardId::new(),
            op,
        };
        assert_eq!(roundtrip(&答え), 答え);
        let 起こし直し = ServerToAgent::ReviveSession {
            card_id: CardId::new(),
            cwd: "/tmp".to_string(),
            permission_mode: None,
            claude_session_id: crate::ClaudeSessionId(uuid::Uuid::new_v4()),
            op: Some(op),
        };
        assert_eq!(roundtrip(&起こし直し), 起こし直し);

        let 古い断り = r#"{"t":"error","card_id":null,"message":"x","kind":"revive","busy":false}"#;
        let AgentMessage::Error { ops, .. } = serde_json::from_str(古い断り).unwrap() else {
            panic!("error として読めていない");
        };
        assert!(ops.is_empty());
        let 断り = AgentMessage::Error {
            card_id: None,
            message: "x".to_string(),
            kind: ErrorKind::Revive,
            busy: Some(false),
            withdrawn: None,
            ops: vec![op],
        };
        assert_eq!(roundtrip(&断り), 断り);

        for outcome in [
            KillOutcome::Withdrew,
            KillOutcome::Stopped,
            KillOutcome::AlreadyEnded,
            KillOutcome::Nothing,
        ] {
            let 答え = AgentMessage::KillAnswer {
                card_id: CardId::new(),
                op,
                outcome,
            };
            assert_eq!(roundtrip(&答え), 答え);
        }
        let 知らない答え = format!(
            r#"{{"t":"kill_answer","card_id":"00000000-0000-0000-0000-000000000001","op":"{op}","outcome":"paused"}}"#
        );
        let AgentMessage::KillAnswer { outcome, .. } =
            serde_json::from_str(&知らない答え).expect("知らない答えでも種別ごと読めること")
        else {
            panic!("kill_answer として読めていない");
        };
        assert_eq!(outcome, KillOutcome::Unknown);
    }

    #[test]
    fn 能力の欄を持たない古いhelloも解ける() {
        // **この工事でいちばん壊してはいけないところ。** `#[serde(default)]` を外すと、
        // 古いセッションホストの名乗りが必須欄の欠落で解けなくなり、繋がらなくなる。
        // 実物の 0.1.5 が送ってくる5欄そのままを食わせる
        let old = r#"{
            "t": "hello",
            "protocol_version": 1,
            "agent_version": "0.1.5",
            "agent_name": "OMEN",
            "available_modes": ["default"],
            "always_bypass_permissions": false
        }"#;
        let parsed: AgentMessage = serde_json::from_str(old).expect("古い名乗りが解けること");
        let AgentMessage::Hello {
            supports_host_fs,
            supports_log_read,
            supports_resources,
            supports_revive,
            supports_recall,
            supports_file_range,
            supports_fs_edit,
            supports_fs_move,
            supports_fs_search,
            supports_effort,
            supports_prompt_answer,
            supports_rewind,
            supports_rewind_by_text,
            supports_relay_key,
            agent_version,
            ..
        } = parsed
        else {
            panic!("Hello として解けること");
        };
        // 名乗らない＝覗けない。**黙って「できる」にしない**
        assert!(!supports_host_fs);
        // ログの能力も同じ扱い。**欄を足したこの工事でいちばん壊してはいけないところ**
        assert!(!supports_log_read);
        // 復旧の能力も同じ。名乗らない古いホストへ投げると、無視されて永遠に何も
        // 起きない——画面には理由が出せなくなる（設計§5-2）
        assert!(!supports_revive);
        // 資源の能力も同じ。名乗らないホストへ聞くと永遠に答えが返らない（設計§18-4）
        assert!(!supports_resources);
        // 呼び戻しの能力も同じ（名前付け設計§7-3）。名乗らないホストへ投げると、
        // 過去のセッションを起こしたつもりで**何も起きない**
        assert!(!supports_recall);
        // 窓読みの能力も同じ。名乗らないホストへ投げると永遠に答えが返らない
        // （`ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§2-4）
        assert!(!supports_file_range);
        // 作る・名前を変える能力も同じ。名乗らないホストへ投げると永遠に答えが返らない
        // （`フォルダとファイルを追加できるようにしてほしい` 設計§4-4）
        assert!(!supports_fs_edit);
        // 移す能力も同じ。名乗らないホストへ投げると永遠に答えが返らない
        // （`フォルダやファイルをドラッグで移動できるようにする` 設計§3）
        assert!(!supports_fs_move);
        // 探す能力も同じ。名乗らないホストへ投げると永遠に答えが返らない
        assert!(!supports_fs_search);
        // エフォートの切替も同じ。名乗らないホストへ投げると、押しても何も起きない
        assert!(!supports_effort);
        // 確認への答えも同じ。名乗らないホストへ投げると、答えたつもりで何も起きない
        assert!(!supports_prompt_answer);
        // rewind も同じ。名乗らないホストへ投げると、結果が返らないまま待たされる
        assert!(!supports_rewind);
        // 本文で歩く巻き戻しも同じ。名乗らないホストは番号だけで動き、別の発言を選び得る
        assert!(!supports_rewind_by_text);
        // 中継のキーも同じ。名乗らないホストへ投げると、押しても何も起きない
        assert!(!supports_relay_key);
        assert_eq!(agent_version, "0.1.5");
    }

    #[test]
    fn 上限の欄を持たない古い読む命令も解ける() {
        // 欄の無い古いサーバから届く `read_file` が、`max_bytes: None`（＝PC は
        // `WHOLE_TEXT_BYTES` で守る）として解けること（`ファイル閲覧の上限を設定から変え、
        // 大きいものは流し読みする` 設計§2-4）。**`#[serde(default)]` を外すと、古いサーバ
        // からの読む命令が全部解けなくなる**
        let new = ServerToAgent::ReadFile {
            request_id: RequestId::new(),
            path: "/a/b.md".to_string(),
            max_bytes: Some(1),
        };
        let mut value = serde_json::to_value(&new).expect("直列化できること");
        let removed = value
            .as_object_mut()
            .expect("オブジェクトであること")
            .remove("max_bytes");
        assert!(removed.is_some(), "直列化した形に max_bytes の鍵があること");
        let parsed: ServerToAgent =
            serde_json::from_value(value).expect("欄の無い古い読む命令が解けること");
        let ServerToAgent::ReadFile {
            path, max_bytes, ..
        } = parsed
        else {
            panic!("ReadFile として解けること");
        };
        assert_eq!(path, "/a/b.md");
        assert_eq!(max_bytes, None);
    }

    #[test]
    fn 能力を足しても版は上がらない() {
        // **ここが上がると、既に配ったセッションホストが全部繋がらなくなる**（§13-2）。
        // 版の突き合わせは完全一致なので、サーバだけ新しくすると誰も入れない。
        //
        // 能力は Hello の `#[serde(default)]` な欄で足す、というのがこの PJT の作法で、
        // それが守られているかどうかは**この数字が動いていないこと**でしか見られない
        //
        // **種別（バリアント）を足す場合も同じで、版は上げない。** 古い受け手は
        // 知らない札を受けても接続を保つ（`gateway.rs` と `link.rs` の Err 分岐）ので、
        // 上げる必要が無い——上げると、その耐性が働く前に門で弾かれる
        assert_eq!(A2S_VERSION, 1);
        assert_eq!(A2S_PROTOCOL, "adash-a2s-v1");
    }
}
