//! サーバから見た「PC 側」の境界（セルフホスト化設計§2-3）。
//!
//! ブラウザ配信の側（[`crate::ws`]）は、セッションの実体（PTY・claude のプロセス・
//! トランスクリプトのファイル）を**一切知らない**。知っているのはこのトレイト越しに
//! 頼めることだけで、実体は次の2つに差し替わる。
//!
//! | モード | 実体 |
//! |---|---|
//! | ローカル | 同じプロセスの `session_host_core` へ直結（`agentdashboard_core::local::LocalSessionHost`） |
//! | セルフホスト | A2S（WebSocket）越しのセッションホスト（フェーズ3） |
//!
//! # ここを通っても遅くならない
//!
//! PTY のバイトは [`SessionHost::subscribe_pty`] が返す [`broadcast::Receiver`] から
//! そのまま流れる。**境界を挟んでも直列化もコピーも増えない**（同じ [`Bytes`] の
//! 参照カウントが増えるだけ）。ローカルモードの体感速度は初期実装フェーズ4 の実測が
//! 前提になっているので、ここに手数を足してはいけない。
//!
//! # 戻り値が `String` のエラーなのはなぜか
//!
//! 失敗の中身は画面へ文字列として出る（`ServerMessage::Error`）。境界の向こうが
//! ネットワークになると、エラーの型をそのまま運ぶには型の共有が要る。**運ぶのは
//! 「人が読む説明」だけ**と決めておけば、フェーズ3 でここを A2S に差し替えても
//! 表示は変わらない。

use bytes::Bytes;
use protocol::{
    AgentId, CardId, ModelId, PermissionMode,
    fs::{DirListing, FileContent},
    ws::ParserState,
};
use tokio::sync::broadcast;

/// 新しいセッションを起こす頼み（設計§5-1）。
///
/// 引数を並べずに1つの型へまとめてあるのは、**宛先とアカウントが後から増えた**ため。
/// 位置引数のままだと、`Option<AgentId>` と `Option<PermissionMode>` が並んで
/// 取り違えても型で気づけない。
pub struct SpawnRequest<'a> {
    /// 頼んだ人のアカウント。**他人の PC を宛先にできない**ことをここで確かめる（§8-6）
    pub account_id: uuid::Uuid,
    /// どの PC で起こすか。`None` は「選ばれていない」
    pub target: Option<AgentId>,
    pub cwd: &'a str,
    pub permission_mode: Option<PermissionMode>,
}

/// 抜け殻のカードを起こし直す頼み（接続断のカードを復旧ボタンで戻す 設計§4-3）。
///
/// # なぜ材料を積まないのか
///
/// 作業ディレクトリ・権限モード・呼び戻し先・宛先の PC は、**実装側が
/// [`crate::registry::SessionRegistry`] から引く**。ここへ詰める形にすると、ローカル実装が
/// 使わない欄（宛先の PC）まで運ぶことになり、**どちらが正なのか分からなくなる**。
///
/// [`SpawnRequest`] と同じく `account_id` を持つのは、**他人のカードを起こし直せない**ことを
/// 実装側でも確かめるため。ブラウザ配信の入口（`crate::ws`）が既に門を通しているが、
/// 引数から落とすと「門を通らずにここへ来る道」を型が許してしまう。
/// 過去のセッションを起こす頼み（名前付け設計§7）。
///
/// **作業ディレクトリを持たない。** 記録が持っているので、実装側が引く——
/// ブラウザに持たせると、画面が抱えている古い写しで起こす経路ができる。
pub struct RecallRequest {
    pub account_id: uuid::Uuid,
    /// どの PC で起こすか。**記録から引いた値**で、ブラウザの指定ではない。
    pub target: Option<AgentId>,
    pub cwd: String,
    pub permission_mode: Option<PermissionMode>,
    pub claude_session_id: protocol::ClaudeSessionId,
}

pub struct ReviveRequest {
    pub account_id: uuid::Uuid,
    pub card_id: CardId,
    /// 頼みの番号（寝ているカードばかりなのに、メモリ不足でセッションを起こせない 実装レビュー
    /// 第6回 Astra 3）。終わった断りがこの番号を運ぶ。**答えを待つ者だけが振る**（枝分かれ）。
    /// 欠けていれば PC が受付時に振る
    pub op: Option<protocol::ws::OpId>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendOutcome {
    Sent,
    Cancelled,
    Relayed,
}

#[async_trait::async_trait]
pub trait SessionHost: Send + Sync + 'static {
    // --- 生存確認 -------------------------------------------------------------

    /// そのカードが**いま生きているか**。
    ///
    /// 記録として残っているかとは別物である点に注意。DB から復元したカード
    /// （前回の起動が残したもの）は一覧にも履歴にも出るが、PTY を持たないので
    /// ここでは `false` になり、指示送信や切替は「見つかりません」で断られる。
    ///
    /// 時間のかかる操作（切替）を別タスクへ逃がす**前に**、居ないことだけは即座に
    /// 返すために要る。逃がしたあとで気づくと、押しても何も起きない時間ができる。
    fn exists(&self, card_id: CardId) -> bool;

    // --- 生存操作 -------------------------------------------------------------

    /// 新しいセッションを起こす。
    ///
    /// **できた CardId は返さない。** 採番するのはセッションホスト側（設計§5-2）で、
    /// ネットワークを跨ぐと同期には返せない。起動できたことは `SessionUpsert` が
    /// 記録層へ届いた時点で分かる——ブラウザ配信は元からその形で待っている。
    ///
    /// `target` はどの PC で起こすか（設計§5-1）。**ローカルモードは常に `None`**
    /// （PC という単位が無い）。セルフホストで `None` が来たら、繋がっているのが
    /// 1台のときだけ通す——黙って1台目へ送ると、意図しない PC で本物の claude が動く。
    ///
    /// **待つ形にしてある**のは、繋がっている PC を数えるのに連絡係と DB を引く
    /// ことがあるため（設計§9-4）。ローカルモードでは即座に返る。
    async fn spawn(&self, request: SpawnRequest<'_>) -> Result<(), String>;

    /// 抜け殻のカードを、**元の CardId のまま**元の CLI セッションで起こし直す
    /// （接続断のカードを復旧ボタンで戻す 設計§7）。
    ///
    /// [`SessionHost::spawn`] との違いは2つ。**採番しない**（カードは既にある）ことと、
    /// **宛先がカードから決まる**（どの PC のものかは記録が知っている）こと。
    ///
    /// # 戻せるかは呼ぶ前に確かめてある
    ///
    /// 「実体が無く、戻す先がある」（[`protocol::SessionMeta::revivable`]）の判定は
    /// ブラウザ配信の入口が済ませている（設計§3-5）。ここが返す `Err` は**その先の事情**
    /// ——PC が繋がっていない・版が古い・連絡係が切れている——だけになる。
    ///
    /// **待つ形にしてある**のは [`SessionHost::spawn`] と同じで、宛先を決めるのに連絡係と
    /// DB を引くため。起こし直せたかどうかは `SessionUpsert` が記録層へ届いた時点で分かる。
    async fn revive(&self, request: ReviveRequest) -> Result<(), String>;

    /// **過去の CLI セッションを指定して、新しいカードで起こす**（名前付け設計§7）。
    ///
    /// [`SessionHost::revive`] との違いは**採番する**こと（カードはまだ無い）。
    /// [`SessionHost::spawn`] との違いは**呼び戻し先を渡す**ことだけで、採番も
    /// 戻り値の形もあちらと同じ——できた CardId は返さない（ネットワークを跨ぐと
    /// 同期には返せない）。
    ///
    /// 作業ディレクトリは**記録から引く**ので、ここでは受け取らない。
    async fn recall(&self, request: RecallRequest) -> Result<(), String>;

    /// 渡したIDのうち、**履歴が実在するもの**を返す（名前付け設計§8-3）。
    ///
    /// **「確かめられなかった」と「無い」は別物。** PC が繋がっていない・版が古い・
    /// 時間切れのときは `Err` が返る——呼ぶ側はそれを「**確かめていない**」として
    /// 扱い、一覧から消してはならない（設計§8-5）。記録を消したら復元できない。
    ///
    /// **IDをまとめて渡す。** 1件ずつ聞くと、一覧を開くたびに件数ぶんの往復が出る。
    async fn sessions_exist(
        &self,
        request: HostAskRequest,
        ids: &[protocol::ClaudeSessionId],
    ) -> Result<Vec<protocol::ClaudeSessionId>, HostAskError>;

    /// カードの実体を止める。進んでいる起こし直しも取り下げる（実装レビュー第3回 Astra 2）。
    ///
    /// **宛先はカードの接続の旗ではなく、持ち主の PC の繋がりで引く**（実装レビュー第4回
    /// Astra 2）。サーバから見て実体の無いカード（`agent_connected == false`）でも、PC は
    /// その起こし直しの確かめを待っていることがある。旗で断ると、起こし直しは届くのに
    /// 止める頼みが届かず、確かめが済んだ後に起きてしまう。
    ///
    /// **待つ形にしてある**のは、宛先を決めるのに連絡係と DB を引くことがあるため
    /// （[`SessionHost::revive`] と同じ）。`account_id` は、その道を引くのに要る。
    ///
    /// `op` は頼みの番号（実装レビュー第6回 Astra 1）。付いていれば PC が何をしたかを番号付きで
    /// 答え、記録層がそれを合否にして配る（[`crate::registry::SessionRegistry::answer_kill`]）。
    /// **`Err` は届けられなかったことだけを言う**——PC が番号付きの頼みを断るとき（答えを待たせる
    /// 頼みが多すぎる。実装レビュー第11回 Astra 1）は、番号付きの断りが配信で届く。
    async fn kill(
        &self,
        account_id: uuid::Uuid,
        card_id: CardId,
        op: Option<protocol::ws::OpId>,
    ) -> Result<(), String>;
    fn archive(&self, card_id: CardId) -> Result<(), String>;

    /// **記録の側だけで外す**カードを、持ち主の PC にも知らせる（実装レビュー Astra 1）。
    ///
    /// [`SessionHost::exists`] が偽のカード（前回の起動が残したもの・接続断）は
    /// [`SessionHost::archive`] を通らず、記録だけが外れる。ところが PC の側では、その
    /// カードを**起こし直している途中**でありうる（確かめを最大 65 秒待つ）。知らせないと、
    /// 確かめが済んだ後に起きたプロセスの報告は記録層が捨て、**画面に出ないままメモリを
    /// 食い続ける**。
    ///
    /// 受けた側は、外した印を残し、起こし直しが進んでいれば取り下げ、実体があれば畳み、
    /// 何も無ければ黙る。
    ///
    /// **記録を外せた後に呼ぶ**（実装レビュー第3回 Astra 1）。外す前に呼ぶと、記録を
    /// 外せなかったとき一覧に残ったカードが、その PC では二度と起こし直せなくなる（印は
    /// 取り消せない）。外している間の起こし直しは、外す前に
    /// [`SessionHost::stop_for_removal`] で止めておく。
    ///
    /// 宛先（`owner`）は**記録を外す前に**引いて渡す。外した後は記録から引けない。
    /// `None` は記録が PC を名乗っていない（ローカルの記録）。
    ///
    /// `Err` は「知らせられなかった」（PC が繋がっていない・古い版など）。
    async fn forget(
        &self,
        account_id: uuid::Uuid,
        card_id: CardId,
        owner: Option<protocol::AgentId>,
    ) -> Result<(), String>;

    /// **記録の側だけで外し始めた**カードの起こし直しを、持ち主の PC で止める（実装レビュー
    /// 第3回 Astra 1）。**記録を外す前に呼ぶ。**
    ///
    /// 外した印は立てない——立てるのは記録を外せた後の [`SessionHost::forget`] である。
    /// 止め方は終了と同じ（起こし直しを取り下げ、実体があれば止める）なので、記録を
    /// 外せなかったときはカードが一覧に残り、後から起こし直せる。取り下げた起こし直しは
    /// 戻らない。
    ///
    /// `Err` は「知らせられなかった」。呼ぶ側は記録を外すのをやめない。
    async fn stop_for_removal(
        &self,
        account_id: uuid::Uuid,
        card_id: CardId,
        owner: Option<protocol::AgentId>,
    ) -> Result<(), String>;

    // --- ターミナル -----------------------------------------------------------

    /// いまの画面（スクロールバック）と、その続きを受け取る口を**同時に**取る。
    ///
    /// 2つに分けて取ると、間に流れたバイトを取りこぼすか二重に書くことになり、
    /// どちらも端末の表示を壊す。
    ///
    /// # 誰が・どの大きさで見るのかまで渡す
    ///
    /// リモートでは、見ている人が居るあいだだけセッションホストが画面を作る（設計§7-4）。
    /// 「誰が」が要るのは**開き直しで二重に数えないため**、「どの大きさ」が要るのは
    /// セッションホスト側の端末をその桁に揃えるため。ローカルではどちらも使わない
    /// （生バイトをそのまま配るので、見ている人数と関係が無い）。
    fn subscribe_pty(
        &self,
        card_id: CardId,
        client_id: u64,
        cols: u16,
        rows: u16,
    ) -> Option<(Bytes, broadcast::Receiver<Bytes>)>;

    /// いまの画面だけを取る（取りこぼしたクライアントを作り直すため）。
    fn pty_snapshot(&self, card_id: CardId) -> Option<Bytes>;

    fn write_input(&self, card_id: CardId, bytes: &[u8]) -> Result<(), String>;
    fn resize(&self, card_id: CardId, cols: u16, rows: u16);

    /// フロー制御。1つでも停止を要求しているクライアントがあれば読み取りを止める。
    fn set_flow(&self, card_id: CardId, client_id: u64, paused: bool);

    /// クライアントが去った。**忘れるとそのクライアントの停止要求が残り、端末が二度と動かない。**
    fn release_client(&self, card_id: CardId, client_id: u64);

    // --- 履歴 -----------------------------------------------------------------

    /// パーサの健康状態。居なければ `None`（縮退の通知そのものを出さない）。
    ///
    /// 履歴そのものはここを通らない。**記録の持ち主はサーバ**（[`crate::registry`]）で、
    /// PC 側は読んだノードを報告するだけになった（設計§3-3・§6-1）。
    fn parser_state(&self) -> Option<ParserState>;

    // --- 指示・切替 -----------------------------------------------------------

    /// Composer からの指示送信。PTY へ届くまでの作法（初期実装§18）は向こう側の責任。
    ///
    /// `attachments` は添付の置き場所（画像添付 設計§6）。**サーバは中身を持たない**——
    /// 画像は先に [`SessionHost::write_blob`] で向こうへ置いてあり、ここを通るのは
    /// その返事に入っていた絶対パスだけ。
    /// 指示を送る。
    ///
    /// `confirm` が真なら、**本文が入力欄へ届いたことを確かめてから確定する**
    /// （ブランチ設計§3-7）。人が押した送信は偽でよい——届かなければ画面を見ている
    /// 本人が気づく。**真にするのは段取りが撃つときだけ**で、あちらは誰も見ていない。
    async fn send_input(
        &self,
        card_id: CardId,
        text: String,
        attachments: Vec<String>,
        attachments_at: Vec<Option<u32>>,
        confirm: bool,
        op: Option<protocol::ws::OpId>,
    ) -> Result<SendOutcome, String>;

    fn cancel_input(&self, card_id: CardId, op: protocol::ws::OpId);

    /// 権限モードの切替（TUI へのキー送出なので時間がかかる）。
    async fn set_permission_mode(
        &self,
        card_id: CardId,
        mode: PermissionMode,
    ) -> Result<(), String>;

    /// モデルの切替（利用者のグローバル既定の保護まで含めて向こう側で行う）。
    async fn set_model(&self, card_id: CardId, model: ModelId) -> Result<(), String>;

    /// エフォートの切替（`/effort` の画面を動かす。このセッションの間だけで、設定ファイルは
    /// 書き換わらない）。`level` の検査は向こう側（セッションホスト）が持つ。
    ///
    /// リモートでは**名乗らない PC へ投げずに断る**（`supports_effort`）。
    async fn set_effort(&self, card_id: CardId, level: String) -> Result<(), String>;

    /// 答えを待っている確認（選択式の質問・権限確認・プラン承認）に答える
    /// （操作の強化 設計§2-3）。
    ///
    /// **`request_id` の照合と、答えをフックの返事へ直す作業は、向こう側（セッションホスト）が
    /// 持つ。** 合わなければ断りを返す。リモートでは**名乗らない PC へ投げずに断る**
    /// （`supports_prompt_answer`）。リモートの断り（古い画面の答えなど）は、PC が
    /// 上へ返す `Error` で届く。
    ///
    /// **`op` が付いた答えの結果は、受け口へ渡せたか・渡せなかった理由とも
    /// `ServerMessage::PromptResult`（印つき）で届く**（`Err` は「頼みを向こう側へ渡せなかった」
    /// ときだけ）。印の無い答え（古い画面）は今までどおり、渡せなかった理由を `Err`／`Error` で返す。
    async fn answer_prompt(
        &self,
        card_id: CardId,
        request_id: String,
        answer: protocol::PromptAnswer,
        op: Option<protocol::ws::OpId>,
    ) -> Result<(), String>;

    /// 画面の中継の台から押されたキーを、端末へ送る（操作の強化 画面の中継）。
    ///
    /// **押した中継（`requested_at`）がまだ出ていて、画面にそのダイアログが残っているときだけ
    /// 送る**（確かめは向こう側が持つ）。違えば `Err`（押した画面だけに返る）。リモートでは
    /// **名乗らない PC へ投げずに断る**（`supports_relay_key`）。PC が送らなかった理由は、PC が
    /// 上へ返す `Error` で届く。
    async fn relay_key(
        &self,
        card_id: CardId,
        key: String,
        requested_at: protocol::Timestamp,
    ) -> Result<(), String>;

    /// 会話・コードの巻き戻し（操作の強化 rewind）。
    ///
    /// **`Err` は「頼みを向こう側へ渡せなかった」ときだけ**（名乗らない古い PC・実体が居ない）。
    /// 渡せたあとの結果は、前提を満たさない断りも含めて `ServerMessage::RewindOutcome` で返る。
    /// 画面を1キーずつ読む長い作業なので、ここでは終わりを待たない。
    async fn rewind(
        &self,
        card_id: CardId,
        target: protocol::RewindTarget,
        action: protocol::RewindAction,
        op: Option<protocol::ws::OpId>,
    ) -> Result<(), String>;

    // --- ファイルシステム -----------------------------------------------------

    /// フォルダ1つの中身（イシューグループ_2026_0805_0514 設計§5・§8）。
    ///
    /// **ローカルモードもここを通る。** サーバ側で「同じプロセスなら自分で読む」と
    /// 近道を作らない——片側だけ速くすると「ローカルでは動くのにセルフホストで欠ける」
    /// という、経路の違いが原因でテストを増やしても見つからない壊れ方が残る（§19）。
    ///
    /// `start` を省略すると**その PC のホーム**（設計§26-2）。
    async fn list_dir(
        &self,
        request: HostAskRequest,
        start: Option<&str>,
    ) -> Result<DirListing, HostAskError>;

    /// ファイル1つの中身（設計§5・§9）。**読むだけ。**
    ///
    /// 書く口は [`SessionHost::write_file`] という**別の口**にしてある
    /// （`ファイルビュアにエディタ機能を追加` 設計§1-1）。**ここが両義になったのでは
    /// ない**——[`SessionHost::write_blob`] を別に足したときと同じ作法である。
    ///
    /// パスは必須。中身の読み取りに「始まり」は無いので、省略できる形にしない。
    ///
    /// **一括で読む線（3 MiB）で読む既定の中身つき**にしてある（`ファイル閲覧の上限を
    /// 設定から変え、大きいものは流し読みする` 設計§4-1）。呼び手と試験は「3 MiB で断る」を
    /// 見ているので、意味を保ったまま、設定の上限が要る口だけを
    /// [`SessionHost::read_file_within`] へ移せる。**実装側で上書きしない**——上書きすると
    /// 道が2本並び、片方だけ直す壊れ方が残る。
    async fn read_file(
        &self,
        request: HostAskRequest,
        path: &str,
    ) -> Result<FileContent, HostAskError> {
        self.read_file_within(request, path, protocol::fs::WHOLE_TEXT_BYTES)
            .await
    }

    /// ファイル1つの中身を、**渡された上限で**読む（`ファイル閲覧の上限を設定から変え、
    /// 大きいものは流し読みする` 設計§4-1）。
    ///
    /// - 上限は**呼ぶ側（サーバ）が設定から決めて渡す**。読む側（PC）がこれで守る——
    ///   ブラウザの言い値を通さない
    /// - 上限を超えたら**中身を読まずに**断る（`HostFailure::TooLarge`）
    /// - 一括で読む線（`protocol::fs::WHOLE_TEXT_BYTES`）を超えて上限以下なら、先頭の窓だけを
    ///   返し `truncated: true`。続きは [`SessionHost::read_file_range`] で取る
    /// - ローカルモードも同じ口を通す（片側だけ速くすると、もう片側だけが壊れる）
    async fn read_file_within(
        &self,
        request: HostAskRequest,
        path: &str,
        limit: u64,
    ) -> Result<FileContent, HostAskError>;

    /// 位置を指定して**窓1つ**を読む（同 設計§4-1）。
    ///
    /// 窓読みでも上限を越えさせない（超えたら `TooLarge`）。開始と終わりは UTF-8 の文字の
    /// 境目へ寄せてあるので、返った `end` から次を頼めば継ぎ目に欠けも重なりも出ない。
    /// 名乗り（`supports_file_range`）の無い PC には投げずに `HostAskError::Unsupported`。
    async fn read_file_range(
        &self,
        request: HostAskRequest,
        path: &str,
        range: protocol::fs::FileRange,
        limit: u64,
    ) -> Result<protocol::fs::FileChunk, HostAskError>;

    /// ファイル1つを**書き戻す**（`ファイルビュアにエディタ機能を追加` 設計§2-3）。
    ///
    /// # 上書きだけである
    ///
    /// 作らない・消さない・移さない（設計§11）。存在しないパスは断る。
    ///
    /// # 許可された根は、呼ぶ側が組み立てて渡す
    ///
    /// **PC 側が独自に決めない**（設計§3-1）。決める場所が2つあると食い違う。
    /// 渡された根に対して、PC 側は `canonicalize` した**実体**で確かめる——
    /// **規則は1つ（`protocol::path::is_writable`）で、確かめる場所が2つあるだけ**。
    ///
    /// # 印は不透明である
    ///
    /// 読んだときに受け取った `stamp` をそのまま渡す（設計§8-3）。**中身を解釈しない。**
    /// 食い違えば `HostFailure::Conflict` で断られる。
    async fn write_file(
        &self,
        request: HostAskRequest,
        path: &str,
        text: &str,
        stamp: &str,
        roots: &[String],
    ) -> Result<protocol::fs::WrittenFile, HostAskError>;

    /// フォルダかファイルを1つ**作る**
    /// （`フォルダとファイルを追加できるようにしてほしい` 設計§4-4・§7）。
    ///
    /// # 上書きと分けてある
    ///
    /// [`SessionHost::write_file`] は「既にあるものを上書きする」で、こちらは
    /// 「無いものを作る」。既に在る名前は `HostFailure::Conflict` で断る。
    ///
    /// # 許可された根は、呼ぶ側が組み立てて渡す
    ///
    /// [`SessionHost::write_file`] と同じ。PC 側は `canonicalize` した実体で確かめる。
    ///
    /// # 名乗りを見る
    ///
    /// `supports_fs_edit` の無い PC へは投げない（`HostAskError::Unsupported`）。
    async fn create_entry(
        &self,
        request: HostAskRequest,
        parent: &str,
        name: &str,
        kind: protocol::fs::EntryKind,
        roots: &[String],
    ) -> Result<protocol::fs::EntryRef, HostAskError>;

    /// フォルダかファイルの**名前を変える**
    /// （`フォルダとファイルを追加できるようにしてほしい` 設計§4-4・§7）。
    ///
    /// **中身も場所も変えない。** 宛先に実体が在れば `HostFailure::Conflict`。
    async fn rename_entry(
        &self,
        request: HostAskRequest,
        path: &str,
        name: &str,
        roots: &[String],
    ) -> Result<protocol::fs::EntryRef, HostAskError>;

    /// フォルダかファイルを**1つ消す**（追記 2026-12-01）。
    ///
    /// **中身ごとは消さない**——フォルダは空のときだけ消せ、空でなければ
    /// `HostFailure::Conflict`。リンクは辿らずにリンク本体を消す。
    async fn delete_entry(
        &self,
        request: HostAskRequest,
        path: &str,
        roots: &[String],
    ) -> Result<protocol::fs::EntryRef, HostAskError>;

    /// フォルダかファイルを**別のフォルダへ移す**
    /// （`フォルダやファイルをドラッグで移動できるようにする` 設計§2・§3）。
    ///
    /// **名前は変えず、親だけを変える。** 移す先はフォルダで、同じ名前が既にあれば
    /// `HostFailure::Conflict`。フォルダを自分自身・自分の子孫へは移せない。
    ///
    /// # 名乗りを見る
    ///
    /// `supports_fs_move` の無い PC へは投げない（`HostAskError::Unsupported`）——
    /// 名乗らない PC は接続を保ったまま無視するので、投げると永遠に答えが返らない。
    async fn move_entry(
        &self,
        request: HostAskRequest,
        path: &str,
        to: &str,
        roots: &[String],
    ) -> Result<protocol::fs::EntryRef, HostAskError>;

    /// ホームの下のフォルダを**名前で探す**（PJT 追加シートの「フォルダを探す」）。
    ///
    /// 読むだけの口。**ローカルモードもここを通る**（理由は [`SessionHost::list_dir`] と同じ）。
    ///
    /// # 名乗りを見る
    ///
    /// `supports_fs_search` の無い PC へは投げない（`HostAskError::Unsupported`）——
    /// 名乗らない PC は接続を保ったまま無視するので、投げると永遠に答えが返らない。
    async fn search_folders(
        &self,
        request: HostAskRequest,
        query: &str,
    ) -> Result<protocol::fs::FolderSearchResult, HostAskError>;

    /// ファイル1つを**バイト列で**（`ファイル閲覧で画像とHTMLも表示する` 設計§3）。
    ///
    /// **[`SessionHost::read_file`] と分けてある。** あちらは「テキストだけ」を契約に
    /// していて、返す型もそれに合わせてある。両義にすると「中身が空なのか画像なのか」が
    /// 読めなくなる。
    ///
    /// **ローカルモードもここを通る。** 理由は [`SessionHost::list_dir`] と同じ。
    async fn read_blob(
        &self,
        request: HostAskRequest,
        path: &str,
    ) -> Result<protocol::fs::FileBlob, HostAskError>;

    /// 添付を1枚**置いてもらう**（`メッセージに画像を添付できるようにする` 設計§4）。
    ///
    /// **[`SessionHost::read_blob`] の鏡だが、向きが逆である。** あちらは「読むだけ。
    /// 書く口は持たない」と書いてあったので、その1文を嘘にしないために口を分けた。
    ///
    /// **置き場所を決めるのは PC 側**で、ここは「どのカードの、どの媒体型の、どのバイト列か」
    /// しか渡さない——`state_dir` の解決は PC 側の設定に属するため。
    ///
    /// **ローカルモードもここを通る。** 理由は [`SessionHost::list_dir`] と同じ。
    async fn write_blob(
        &self,
        request: HostAskRequest,
        card_id: protocol::CardId,
        media_type: &str,
        data: Vec<u8>,
    ) -> Result<protocol::fs::WrittenBlob, HostAskError>;

    // --- ログ -----------------------------------------------------------------

    /// その PC のログ（ログ設計§13-1）。
    ///
    /// **ローカルモードもここを通る。** 理由は [`SessionHost::list_dir`] と同じで、
    /// 近道を作ると経路の違いが原因の壊れ方が残る。
    async fn read_log(
        &self,
        request: HostAskRequest,
        query: &protocol::logs::LogQuery,
    ) -> Result<protocol::logs::LogChunk, HostAskError>;

    // --- 資源 -----------------------------------------------------------------

    /// その PC の資源と、**いま何枚起こし直せるか**（起こし直し設計§18-4）。
    ///
    /// **ローカルモードもここを通る。** 理由は [`SessionHost::list_dir`] と同じ。
    ///
    /// メモリを持っているのは**セッションを抱える機械**であって、サーバではない。
    /// セルフホストでサーバが自分の `/proc/meminfo` を読むと、**別の機械の話**になる。
    async fn host_resources(
        &self,
        request: HostAskRequest,
    ) -> Result<protocol::HostResources, HostAskError>;

    /// 添付を掃く／掃いたらどうなるかを数える（メモ設計§10-2）。
    ///
    /// **ローカルモードもここを通る。** 理由は [`SessionHost::list_dir`] と同じ——
    /// 添付を持っているのは**セッションを抱える機械**であって、サーバではない。
    ///
    /// # なぜ下見と本番が同じ口なのか
    ///
    /// 要件10 は「1GB を超えたら**利用者に同意のダイアログを出してから**消す」と
    /// 定めている。**同意の画面に出した数のとおりに消えること**が同意の意味なので、
    /// 口を分けると片方だけ直せてしまう。`apply` の真偽1つで分ける。
    ///
    /// # 上限を引数で受け取る理由
    ///
    /// **アカウントの設定（`memo_max_bytes`）を使う**（§11-2 の追記）。設定は
    /// サーバの記録に在るので、**サーバが読んで渡す**——PC 側の toml を見に行くと、
    /// 同じ値の出どころが2つになり、画面から変えても効かない項目が生まれる。
    ///
    /// **起動時の掃除（`sweep_on_start`）はこの口を通らない。** あちらは toml のまま
    /// で、**既存の振る舞いを1バイトも変えていない。**
    async fn sweep_attachments(
        &self,
        request: HostAskRequest,
        limits: AttachmentSweepLimits,
    ) -> Result<protocol::AttachmentSweep, HostAskError>;
}

/// 掃除に渡す値（メモ設計§10-2）。**呼ぶ側が組み立てる。**
#[derive(Debug, Clone, Copy)]
pub struct AttachmentSweepLimits {
    pub retention_days: u64,
    pub max_bytes: u64,
    pub sweep_bytes: u64,
    /// 真なら実際に消す。**偽なら1バイトも触らない。**
    pub apply: bool,
}

/// 答えの要る問いに、応えられなかった理由（設計§10 の状態コードの表）。
///
/// フォルダ・ファイル・**ログ**（ログ設計§13）が同じ型を使う。名前に `Fs` を
/// 含めていたのをやめたのは、**ログを足した時点で名前が嘘になった**ため。
///
/// # なぜここだけ `String` ではないのか
///
/// 他のメソッドは `Result<_, String>` で、「運ぶのは人が読む説明だけ」と決めてある。
/// この2つだけ型を持つのは、**設計§10 が状態コードの写しを求めている**ため——
/// `403` と `413` と `404` は、文字列からは作れない。
///
/// **ローカルとリモートで食い違わせない**のが要点（フェーズ1 の引き継ぎ）。
/// ローカルモードは [`HostAskError::Failed`] しか作らず、残りは線の向こうへ
/// 届かなかったことを表す——どちらの構成でも同じ入口で同じ写し方をする。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostAskError {
    /// その PC が居ない。**他人のもの・知らない・繋がっていない を言い分けない**（§18）——
    /// 分けると、IDを総当たりして他人の PC の存在を調べられる
    UnknownHost,
    /// その PC が古くて、**その頼みに応じる能力**を名乗っていない（§4）。
    ///
    /// 投げても永遠に答えないので、**投げる前に断る**。時間切れと混ぜると、
    /// 利用者は回線を疑うことになる
    Unsupported,
    /// 時間内に答えが返らなかった（§7）
    Timeout,
    /// 連絡係が切れていて、別のインスタンスに繋がっている PC へ届けられない（§17）
    Unreachable(String),
    /// PC は答えたが、読めなかった（§8・§9）。**理由をそのまま写す**
    Failed {
        reason: protocol::a2s::HostFailure,
        detail: String,
    },
    /// 頼み方が読めない（ログ設計§25-8）。
    ///
    /// **PC へは投げない。** 抽出子に必須の欄を持たせると axum 自身の 400 が
    /// [`crate::hosts::refuse`] を通らずに出て、「断り方を1か所に集める」が破れる——
    /// 同じ失敗が口によって違う言葉になる。ここへ寄せて写し先を1つ増やす
    BadRequest(String),
}

impl HostAskError {
    /// 画面へ出す説明。**どの構成でも同じ文になる。**
    pub fn message(&self) -> String {
        match self {
            // 「知らない」と「他人のもの」に同じ言葉を返す（§18）
            Self::UnknownHost => "指定された PC が繋がっていません".to_string(),
            Self::Unsupported => {
                // **どの頼みかを書かない。** フォルダとログが同じ型を使うので、
                // 片方の名前を書くともう片方で嘘になる（ログ設計§25）
                "この PC は版が古いので、この頼みに応じられません（セッションホストを更新してください）"
                    .to_string()
            }
            Self::Timeout => "PC が応じません".to_string(),
            Self::Unreachable(detail) => detail.clone(),
            Self::Failed { detail, .. } => detail.clone(),
            Self::BadRequest(detail) => detail.clone(),
        }
    }
}

/// 答えの要る頼み、その**聞く相手**（イシューグループ_2026_0805_0514 設計§5）。
///
/// 引数を並べずに1つの型へまとめてあるのは [`SpawnRequest`] と同じ理由——
/// **宛先とアカウントを取り違えても型で気づけない**ため。どちらも UUID なので、
/// 順番を入れ替えてもコンパイルは通ってしまう。
///
/// # 何を聞くかはここに入れない
///
/// 一覧は省略できる始まり（`Option`）、中身は必須のパスで、**口ごとに形が違う**。
/// 1つの `Option<&str>` にまとめると「中身の読み取りに `None` を渡してはいけない」を
/// 型が表せず、実装のたびに同じ防御を書くことになる（実際、2つの実装が別々に
/// 同じ断り方を書いていた。3つ目が増えても型は何も言わない）。
pub struct HostAskRequest {
    /// 頼んだ人のアカウント。**他人の PC を宛先にできない**ことをここで確かめる（§18）
    pub account_id: uuid::Uuid,
    /// どの PC に聞くか。`None` は「選ばれていない」——ローカルモードは常に `None`
    pub target: Option<AgentId>,
}
