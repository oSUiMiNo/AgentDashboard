//! WebSocket ゲートウェイ（設計§4）。
//!
//! ブラウザ1接続につき [`client_loop`] が1つ動く。1本の WebSocket に
//! **テキスト（JSON の操作・状態）** と **バイナリ（PTY のバイト列）** を多重化する。
//!
//! # 送信の作り
//!
//! クライアントごとに「送信用の待ち行列 + 送信タスク」を1組持つ。複数の場所（一覧の更新、
//! ターミナル出力、操作の返答）から同じ WebSocket へ書きたいので、書き込み口を1つの
//! タスクに集約している。待ち行列は**上限つき**で、受信が遅いクライアントの分だけが
//! 詰まり、他のクライアントや PTY の読み取りは止まらない。
//!
//! # 遅いクライアントの復帰
//!
//! ターミナル出力は [`tokio::sync::broadcast`] で配る。受信が遅れて待ち行列から溢れると
//! `Lagged` が返るので、そのときは**リングバッファのスナップショット**（フレーム種別
//! `0x03`）を送り直して画面を作り直す。途中を落としたまま続きを書くと端末の制御シーケンスが
//! 割れて表示が崩れるため、落としたら全体を渡し直すのが唯一の正しい復帰になる。
//!
//! # セッションの実体は知らない
//!
//! PTY も claude のプロセスも、このモジュールからは見えない。頼めるのは [`SessionHost`] に
//! 書いてあることだけで、その向こうがローカル直結か A2S 越しかをここでは区別しない
//! （セルフホスト化設計§2-3）。

use crate::{
    auth::Identity,
    config::ServerConfig,
    refusal::{self, Attempt},
    registry::{
        AccountEvent, PageError, RecordsView, SessionRecord, SessionRegistry, SubagentRoster,
        SubagentTree, TranscriptPage,
    },
    session_host::{SendOutcome, SessionHost},
    transcript::history_messages,
};
use axum::{
    Extension, Json,
    extract::{
        Path, Query, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode},
    response::Response,
};
use bytes::Bytes;
use futures_util::{SinkExt as _, StreamExt as _};
use protocol::{
    CardId, NodeId, SessionMeta, TreeNode,
    frame::{self, FrameKind},
    ws::{ClientMessage, ErrorKind, FlowState, OpId, ServerMessage},
};
use serde::Deserialize;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::{
    sync::{broadcast, mpsc},
    task::JoinHandle,
};

/// クライアント1接続あたりの送信待ち行列（メッセージ数）。
const OUTBOUND_QUEUE_MESSAGES: usize = 64;

/// 履歴の送信待ち行列（メッセージ数）。**ほかの便と別に持つ**（[`write_queues`]）。
/// 短くしておくと、購読をやめたあとに出てしまう残りが少なく済む。
const HISTORY_QUEUE_MESSAGES: usize = 4;

/// この見出しに [`RECORDS_FULL`] を載せて繋いだ接続には、履歴の記録を中身ごと送る
/// （[`RecordsView::Full`]）。**載せない接続は画面とみなす**——ブラウザの WebSocket は
/// 見出しを足せないので、中身を読む CLI の側が名乗る。
pub const RECORDS_HEADER: &str = "x-agentdashboard-records";
pub const RECORDS_FULL: &str = "full";

/// この接続で履歴を送る口。
struct HistoryLine {
    sender: mpsc::Sender<Message>,
    view: RecordsView,
}

/// 1つの接続が、答えを待っている番号付きの頼みとして覚えておく数（[`PendingOps`]）。
///
/// CLI は頼みを1つしか待たないので、溢れるのは答えが配信を通らない頼み（古い PC への頼み・
/// その場で返した断り）を積み続けた長い接続だけである。古い順に忘れる。
const PENDING_OPS_KEPT: usize = 64;

/// この接続が番号を振って頼み、答えをまだ渡していない頼み（寝ているカードばかりなのに、
/// メモリ不足でセッションを起こせない 実装レビュー第7回 Astra 4）。
///
/// 答えはふだんの知らせと同じ配信で届くが、配信は混むと古いものを捨てる（`Lagged`）。答えは
/// 1回しか出ず、後の知らせには番号が無いので、捨てられると CLI は時間切れになる。捨てられた
/// と分かったら、ここにある番号の答えを記録層の控えから引き直して送る（[`pump_events`]）。
#[derive(Clone, Default)]
struct PendingOps(Arc<Mutex<VecDeque<OpId>>>, Arc<Mutex<VecDeque<OpId>>>);

impl PendingOps {
    fn add_input(&self, op: OpId) {
        let mut ops = self.1.lock().expect("ロックが壊れていない");
        ops.push_back(op);
        while ops.len() > PENDING_OPS_KEPT {
            ops.pop_front();
        }
    }

    fn take_input(&self, op: OpId) -> bool {
        let mut ops = self.1.lock().expect("ロックが壊れていない");
        let at = ops.iter().position(|kept| *kept == op);
        at.and_then(|at| ops.remove(at)).is_some()
    }

    fn add(&self, op: OpId) {
        let mut ops = self.0.lock().expect("ロックが壊れていない");
        if ops.contains(&op) {
            return;
        }
        ops.push_back(op);
        while ops.len() > PENDING_OPS_KEPT {
            ops.pop_front();
        }
    }

    /// 届けた知らせが答えている番号を外す（もう引き直さない）。
    fn settle(&self, message: &ServerMessage) {
        let Some((_, answered)) = crate::registry::op_answer_of(message) else {
            return;
        };
        self.0
            .lock()
            .expect("ロックが壊れていない")
            .retain(|op| !answered.contains(op));
    }

    /// 待っている番号のうち、答えを引き直せたもの。**同じ答えは1回だけ**（束ねた断りは
    /// 複数の番号を運ぶ）。引き直せた番号は外す。
    fn recover(&self, answer: impl Fn(OpId) -> Option<ServerMessage>) -> Vec<ServerMessage> {
        let waiting: Vec<OpId> = self
            .0
            .lock()
            .expect("ロックが壊れていない")
            .iter()
            .copied()
            .collect();
        let mut answered = HashSet::new();
        let mut found = Vec::new();
        for op in waiting {
            if answered.contains(&op) {
                continue;
            }
            let Some(message) = answer(op) else {
                continue;
            };
            answered.insert(op);
            if let Some((_, ops)) = crate::registry::op_answer_of(&message) {
                answered.extend(ops.iter().copied());
            }
            found.push(message);
        }
        self.0
            .lock()
            .expect("ロックが壊れていない")
            .retain(|op| !answered.contains(op));
        found
    }
}

#[derive(Clone)]
pub struct AppState {
    /// PC 側への口（セルフホスト化設計§2-3）。**実体（PTY）に頼むことだけ**を持つ
    pub agent: Arc<dyn SessionHost>,
    /// カードの記録（セルフホスト化設計§3）。一覧と履歴はこちらから読む。
    ///
    /// 実体と記録が別なのがフェーズ2 の要点。**記録は DB にあるので、実体が
    /// 死んでいても一覧と履歴は出る**（再起動後の復元がまさにその状態）。
    pub registry: Arc<SessionRegistry>,
    pub config: Arc<ServerConfig>,
    /// ブラウザで起きたことの書き出し先（設計§12）。**居なくても動く**——
    /// 受け取って捨てるだけになる
    pub client_logs: Option<Arc<dyn crate::client_logs::ClientLogSink>>,
    /// いま枝分かれの段取りが走っているカード（ブランチ設計§4-1 の二度押しの門）。
    ///
    /// **接続ごとの入れ物には置けない。** 段取りは接続に紐づかず、押した端末が
    /// 閉じても走り続ける
    pub branching: crate::branch::Branching,
    /// ファイル閲覧の上限の既定を決める、起動の形とクラウドの判定（`ファイル閲覧の上限を
    /// 設定から変え、大きいものは流し読みする` 設計§5-2）。
    ///
    /// **`new` の既定はサーバ・クラウド無し＝3 MiB**（安全側）。ローカルの器
    /// （`LocalServer`）とサーバの起動の道が、それぞれ [`AppState::with_file_view`] で差し込む
    pub file_view: crate::file_view::FileViewPolicy,
    next_client_id: Arc<AtomicU64>,
}

impl AppState {
    pub fn new(
        agent: Arc<dyn SessionHost>,
        registry: Arc<SessionRegistry>,
        config: Arc<ServerConfig>,
    ) -> Self {
        Self {
            agent,
            registry,
            config,
            client_logs: None,
            branching: crate::branch::Branching::default(),
            file_view: crate::file_view::FileViewPolicy::default(),
            next_client_id: Arc::new(AtomicU64::new(1)),
        }
    }

    /// ブラウザのログの書き出し先を差し込む。
    ///
    /// **`new` の引数を増やさない。** 増やすと、この材料を持たないテスト3箇所が
    /// 巻き添えで直ることになる。「口だけ先に作り、後から相手を差し込む」
    /// （ガイドライン「口を作る順序は、循環したら2段に割る」）の形にしてある。
    #[must_use]
    pub fn with_client_logs(mut self, sink: Arc<dyn crate::client_logs::ClientLogSink>) -> Self {
        self.client_logs = Some(sink);
        self
    }

    /// ファイル閲覧の上限の既定を決める材料（起動の形とクラウドの判定）を差し込む。
    ///
    /// [`AppState::with_client_logs`] と同じく **`new` の引数を増やさない**。`new` を直に呼ぶ
    /// 試験は、差し込まなければサーバの既定（3 MiB）のまま動く
    #[must_use]
    pub fn with_file_view(mut self, policy: crate::file_view::FileViewPolicy) -> Self {
        self.file_view = policy;
        self
    }
}

pub async fn ws_handler(
    State(state): State<AppState>,
    Extension(identity): Extension<Identity>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let view = if headers
        .get(RECORDS_HEADER)
        .is_some_and(|value| value == RECORDS_FULL)
    {
        RecordsView::Full
    } else {
        RecordsView::Screen
    };
    upgrade.on_upgrade(move |socket| client_loop(state, identity, view, socket))
}

/// `GET /api/sessions` — 現在のカード一覧（設計§4 の初期スナップショット）。
///
/// ブラウザは接続時にこれで「いまの全体」を取り、以後は WebSocket の差分だけを見る。
/// 真実は常にサーバ側にあるので、リロードしても同じ画面へ戻れる。
///
/// **返すのはログイン中のアカウントのぶんだけ**（設計§8-6 の REST の行）。
pub async fn api_sessions(
    State(state): State<AppState>,
    Extension(identity): Extension<Identity>,
) -> Json<Vec<SessionMeta>> {
    Json(state.registry.list(identity.account_id))
}

// **無名セッションの上限（`PAST_UNNAMED_LIMIT = 20`）は 2026-09-10 に外した。**
//
// 元の理由は「画面から数えられる量に収める」で、機械の性能の話ではなかった（設計§13。
// 外したカード90枚に対して別のセッションが81本あり、絞らないと選べなくなる）。
//
// # なぜ外したか
//
// **利用者の指定である**（「呼び戻し一覧は上限無しにしよう」）。上限は**黙って落とす**
// ——「20件を超えたぶんは出していません」という表示が無いので、**利用者からは
// 見失ったのと区別が付かない**。実測では無名がちょうど20件で、21本目以降は既に
// 呼び出せない状態だった。
//
// # 代わりに何を置いたか
//
// 上限が守っていた「選べること」は、**並びと畳み方**で満たす——`past_sessions` が
// **名前付きを先に**並べ、画面が**枠（PJT）ごとに畳んで**出す。**件数で捨てるのを
// やめ、探し方のほうを用意した。**
//
// **同じ工事で入れること。** 上限だけ外して手当てを別にすると、片方だけ入った状態で
// 「160件が最終活動の順に並ぶだけの一覧」になり、前より使いにくくなる。

/// `GET /api/sessions/past` の絞り込み（名前付け設計§6-2）。
///
/// **両方揃ったときだけ枠として使う。** 片方だけでは枠が定まらない——同じパスの PJT が
/// 別の PC にもありうるので、パスだけで絞ると別の機械のセッションが混ざる（設計§16）。
#[derive(Debug, Default, Deserialize)]
pub struct PastQuery {
    /// どの PC か。`agent_id` の文字列表現か、ローカルを表す `"local"`
    pub host: Option<String>,
    /// どの枠か。作業ディレクトリの絶対パス
    pub project: Option<String>,
}

/// `GET /api/sessions/past[?host=…&project=…]`（名前付け設計§6-2）。
///
/// # 枠を渡すと、その枠のぶんだけ返す
///
/// **枠の「＋」は「この PJT で起こす」操作**なので、別の PJT のセッションを混ぜると
/// 押した先に別の枠のカードができる。**絞るのはここ**で、画面には絞らせない——
/// 「どの枠か」の規則が2箇所に在ると、片方だけ直したときに食い違う。
///
/// 省略すると全部返す（CLI から枠を指定せずに眺める道を塞がない）。
///
/// # 落とさない・切らない
///
/// **枠で絞る → 実在を確かめる。それだけである**（2026-09-10 から）。
///
/// かつては最後に「件数を切る」段があり、その順序が守られているかがここの要点だった。
/// **上限も、実在しないものを落とす段も、両方やめた**——どちらも黙って落とすので、
/// 利用者からは見失ったのと区別が付かなかった。**いまは全部返し、印を付けて渡す。**
///
/// **`exists` を埋めるのは実在を確かめたところだけ。** 答えが返らないこと（PC が居ない・
/// 版が古い・時間切れ）と「無い」ことは**別物**である（設計§8-5）。ここで勝手に「無い」と
/// 決めると、記録を消せないぶん取り返しがつかない。
pub async fn api_sessions_past(
    State(state): State<AppState>,
    Extension(identity): Extension<Identity>,
    Query(query): Query<PastQuery>,
) -> Result<Json<Vec<protocol::PastSession>>, StatusCode> {
    let frame = match (query.host.as_deref(), query.project.as_deref()) {
        (Some(host), Some(project)) => {
            // 知らない PC は**空の一覧**で返す。断ると、繋いでいない枠を開いただけで
            // 画面にエラーが出る（設計§10 の「知らない PC を言い分けない」と同じ扱い）
            let Ok(agent_id) = crate::hosts::parse_host(host) else {
                return Ok(Json(Vec::new()));
            };
            Some((agent_id, project))
        }
        _ => None,
    };

    let mut past = state
        .registry
        .past_sessions(identity.account_id, frame)
        .await
        .map_err(|err| {
            tracing::warn!("過去のセッションを引けません: {err}");
            StatusCode::INTERNAL_SERVER_ERROR
        })?;

    // 実在を確かめる。**確かめられなかったものは `None` のまま残す**。
    // PC ごとに分けて聞く（宛先の違うものを1回で聞けない）
    let mut 宛先: std::collections::BTreeMap<
        Option<protocol::AgentId>,
        Vec<protocol::ClaudeSessionId>,
    > = std::collections::BTreeMap::new();
    for row in &past {
        宛先
            .entry(row.agent_id)
            .or_default()
            .push(row.claude_session_id);
    }
    let mut 実在 = std::collections::HashSet::new();
    let mut 確かめた = std::collections::HashSet::new();
    for (target, ids) in 宛先 {
        let request = crate::session_host::HostAskRequest {
            account_id: identity.account_id,
            target,
        };
        match state.agent.sessions_exist(request, &ids).await {
            Ok(found) => {
                実在.extend(found);
                確かめた.extend(ids);
            }
            // **消さない。** 聞けなかっただけで、無いとは限らない（設計§8-5）
            Err(err) => tracing::info!("実在を確かめられませんでした（{target:?}）: {err:?}"),
        }
    }
    for row in &mut past {
        if 確かめた.contains(&row.claude_session_id) {
            row.exists = Some(実在.contains(&row.claude_session_id));
        }
    }
    // **確かめて無かったものも落とさない**（2026-09-10 に変えた）。
    //
    // かつてはここで `exists == Some(false)` を捨てていた。**捨てていた理由は
    // 横着ではなく、押させないためである**——消えたIDへの `--resume` は製品の中では
    // 「正常終了」に見えるので（設計§8-2。CLI の終了コードは 1 だが `SessionEnd` の
    // 名乗りが先に効く）、押した結果が「静かに終わったカードが1枚増える」になる。
    //
    // **しかし捨てると、利用者からは見失ったのと区別が付かない。** 探し続けることになる。
    //
    // **そこで「出すが押させない」に変えた。** 画面は `exists === false` の行を
    // **選べない項目**として出す（`SessionAdd.tsx`）。押せないので §8-2 の事故は
    // 起きず、**「戻せない」と分かる**ようになる。
    //
    // 見せ方は `DESIGN.md` §42.3 に従う——これは出来事ではなく**続いている状態**
    // なので、トーストではなく**行に添える札**で出す（`（未確認）` と同じ形）。
    Ok(Json(past))
}

/// `PUT /api/sessions/order` の中身（並べ替え設計§9-1）。
#[derive(Debug, serde::Serialize, Deserialize)]
pub struct ReorderRequest {
    /// どの枠か。`agent_id` の文字列表現か、ローカルを表す `"local"`
    pub host: String,
    /// どの枠か。作業ディレクトリの絶対パス
    pub path: String,
    /// 並べたい順のカード ID。**丸ごと送る**（差分ではない）
    pub card_ids: Vec<uuid::Uuid>,
}

/// `PUT /api/sessions/order` — 1つの枠の中で、カードの並びを丸ごと差し替える。
///
/// **枠をまたいだ移動は受けない。** カードの作業ディレクトリは起動時に決まるので、
/// 別の枠へは移せない（要件の「やらないこと」）。だから宛先の枠を要求の側で名指しし、
/// **その枠の中に居ないカードは「知らない ID」として断る**。
pub async fn api_sessions_reorder(
    State(state): State<AppState>,
    Extension(identity): Extension<Identity>,
    Json(request): Json<ReorderRequest>,
) -> Result<StatusCode, (StatusCode, String)> {
    let agent_id = crate::hosts::parse_host(&request.host)?;
    let card_ids: Vec<CardId> = request.card_ids.into_iter().map(CardId).collect();

    match state
        .registry
        .reorder_cards(identity.account_id, agent_id, &request.path, &card_ids)
        .await
        .map_err(|err| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                format!("記録に繋がりません: {err}"),
            )
        })? {
        Ok(()) => Ok(StatusCode::NO_CONTENT),
        // **言い分けない**（設計§18）。知らないカードも他人のカードも同じ断り方
        Err(crate::db::projects::ReorderRefusal::Unknown(_)) => Err(crate::hosts::refuse(
            crate::session_host::HostAskError::UnknownHost,
        )),
        Err(crate::db::projects::ReorderRefusal::Duplicate(id)) => Err((
            StatusCode::BAD_REQUEST,
            format!("同じカードが2回入っています: {id}"),
        )),
    }
}

/// `GET /api/sessions/{card_id}/transcript` の絞り込み。
#[derive(Debug, Default, Deserialize)]
pub struct TranscriptQuery {
    /// このノードより前を遡る。省略なら手元の最新から
    pub before: Option<String>,
    pub limit: Option<usize>,
}

/// `GET /api/sessions/{card_id}/transcript` — 履歴の遡り（設計§4・§3-3）。
///
/// 読み先は DB。**パーサが縮退していても遡れる**のがフェーズ2 での変化で、
/// 503 になるのは DB に聞けなかったときだけになった（初期実装では、窓から落ちた範囲を
/// パーサに JSONL を読み直してもらっていたので、パーサが止まると遡れなかった）。
pub async fn api_transcript(
    State(state): State<AppState>,
    Extension(identity): Extension<Identity>,
    Path(card_id): Path<String>,
    Query(query): Query<TranscriptQuery>,
) -> Result<Json<TranscriptPage>, StatusCode> {
    let card_id = card_id
        .parse::<uuid::Uuid>()
        .map(CardId)
        .map_err(|_| StatusCode::BAD_REQUEST)?;

    // 上限を切らないと、1回の要求で全履歴を求められてしまう
    let limit = query
        .limit
        .unwrap_or(state.config.transcript_page_limit)
        .clamp(1, state.config.transcript_page_limit);

    state
        .registry
        .transcript_page(
            identity.account_id,
            card_id,
            query.before.map(NodeId),
            limit,
        )
        .await
        .map(Json)
        .map_err(page_status)
}

pub async fn api_subagents(
    State(state): State<AppState>,
    Extension(identity): Extension<Identity>,
    Path(card_id): Path<String>,
) -> Result<Json<SubagentRoster>, StatusCode> {
    let card_id = card_id
        .parse::<uuid::Uuid>()
        .map(CardId)
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    state
        .registry
        .subagents(identity.account_id, card_id)
        .await
        .map(Json)
        .map_err(page_status)
}

pub async fn api_subagent(
    State(state): State<AppState>,
    Extension(identity): Extension<Identity>,
    Path((card_id, node_id)): Path<(String, String)>,
) -> Result<Json<SubagentTree>, StatusCode> {
    let card_id = card_id
        .parse::<uuid::Uuid>()
        .map(CardId)
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    state
        .registry
        .subagent_tree(identity.account_id, card_id, NodeId(node_id))
        .await
        .map(Json)
        .map_err(page_status)
}

fn page_status(err: PageError) -> StatusCode {
    match err {
        PageError::NotFound => StatusCode::NOT_FOUND,
        PageError::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
    }
}

async fn client_loop(state: AppState, identity: Identity, view: RecordsView, socket: WebSocket) {
    let client_id = state.next_client_id.fetch_add(1, Ordering::Relaxed);
    // **ブラウザの出入りは1接続につき1回ずつ残す。**
    //
    // ローカルモードでは、ここが無いと `server_core::` の行が**1件も出ない**
    // （PC の接続もトークンの発行も起きないため）。同じ機械のログを開いても、
    // サーバ側の経路については何も分からない状態になっていた（ログ設計§23-6）。
    //
    // 接続ごとに1回なので、バイト・フレーム・ノード単位を禁じた§9-2 には当たらない。
    // §9-1 の「両端と異常時だけで足りる」のちょうど両端にあたる。
    tracing::info!(
        client_id,
        account_id = %identity.account_id,
        "ブラウザが繋がりました"
    );
    let (sink, mut stream) = socket.split();
    let (outbound, outbound_rx) = mpsc::channel::<Message>(OUTBOUND_QUEUE_MESSAGES);
    let (history_tx, history_rx) = mpsc::channel::<Message>(HISTORY_QUEUE_MESSAGES);
    let history = HistoryLine {
        sender: history_tx,
        view,
    };

    // WebSocket への書き込み口はこのタスクだけ。複数箇所から同時に書かないための集約
    let writer = tokio::spawn(write_queues(sink, outbound_rx, history_rx));

    // 一覧の購読を先に始めてから現在の一覧を送る。逆順にすると、その隙間に起動した
    // セッションを取りこぼす。順序を守れば重複するだけで、upsert は重複しても害がない
    let events = state.registry.subscribe_events();
    // 他インスタンスの知らせも、この時点から受け取れるようにする（設計§9-2）。
    // **中で DB を読み直す**ので、購読を開ける前に流れたぶんもここで揃う
    state.registry.attach_browser(identity.account_id).await;

    send_json(
        &outbound,
        ServerMessage::Hello {
            flow_high: state.config.flow_high,
            flow_low: state.config.flow_low,
        },
    )
    .await;
    // 縮退している最中に開いたブラウザにも伝える。**変化のときだけ配ると、
    // 切れている間に開いた画面には何も出ない**
    if state.registry.bus_state() == Some(crate::bus::BusState::Degraded) {
        send_json(
            &outbound,
            crate::cluster::banner(crate::bus::BusState::Degraded),
        )
        .await;
    }
    for meta in state.registry.list(identity.account_id) {
        send_json(
            &outbound,
            ServerMessage::SessionUpsert {
                session: Box::new(meta),
            },
        )
        .await;
    }

    // 番号付きの頼みの答えを取りこぼしたら、記録層の控えから引き直す（実装レビュー第7回 Astra 4）
    let pending = PendingOps::default();
    let event_task = {
        let registry = Arc::clone(&state.registry);
        let account_id = identity.account_id;
        tokio::spawn(pump_events(
            account_id,
            events,
            outbound.clone(),
            pending.clone(),
            move |op| registry.op_answer(account_id, op),
            {
                let registry = Arc::clone(&state.registry);
                move || registry.list(account_id)
            },
        ))
    };

    // 札で入った接続は、その札の失効で畳む（コードレビュー対応3）。作法は PC 側の
    // `SessionHostConn::disconnect` と同じ「待ち行列へ Close を積むだけ」——TCP を
    // 殴らず、行儀のよい相手が Close へ応えて受信ループが終わるのに任せる
    let revocation_watch = identity.token_id.map(|token_id| {
        let mut revocations = state.registry.subscribe_revocations();
        let outbound = outbound.clone();
        tokio::spawn(async move {
            loop {
                match revocations.recv().await {
                    Ok(revoked) if revoked == token_id => {
                        let _ = outbound.try_send(Message::Close(None));
                        return;
                    }
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                }
            }
        })
    });

    // 購読中のターミナル。切断時にまとめて畳む
    let mut terminals: HashMap<CardId, JoinHandle<()>> = HashMap::new();
    // 購読中の履歴。ターミナルと対称に、クライアントごとに持つ。
    // 一覧の配信（events）に混ぜると、履歴を見ていないクライアントにまで流れてしまう
    let mut transcripts: HashMap<CardId, JoinHandle<()>> = HashMap::new();
    let mut sends: HashMap<CardId, JoinHandle<()>> = HashMap::new();

    while let Some(Ok(message)) = stream.next().await {
        match message {
            Message::Text(text) => {
                let Ok(request) = serde_json::from_str::<ClientMessage>(&text) else {
                    // 知らないメッセージを黙って捨てると、繋がっているのに動かない状態の
                    // 原因が追えなくなる
                    send_json(
                        &outbound,
                        ServerMessage::Error {
                            card_id: None,
                            message: format!("解釈できないメッセージです: {text}"),
                            kind: ErrorKind::Other,
                            busy: None,
                            withdrawn: None,
                            ops: Vec::new(),
                        },
                    )
                    .await;
                    continue;
                };
                handle_request(
                    &state,
                    &identity,
                    client_id,
                    request,
                    &outbound,
                    &history,
                    &pending,
                    &mut terminals,
                    &mut transcripts,
                    &mut sends,
                )
                .await;
            }
            Message::Binary(bytes) => handle_pty_input(&state, &identity, &bytes, &outbound).await,
            Message::Close(_) => break,
            // Ping / Pong は axum が自動で処理する
            _ => {}
        }
    }

    // 後始末。特にフロー制御の解除を忘れると、停止を要求したまま切れたクライアントの
    // せいで端末が二度と動かなくなる
    for (card_id, task) in terminals {
        task.abort();
        state.agent.release_client(card_id, client_id);
    }
    for (_, task) in transcripts {
        task.abort();
    }
    event_task.abort();
    if let Some(task) = revocation_watch {
        task.abort();
    }
    // 最後の1人なら跨ぎの購読も閉じる。**忘れると、誰も見ていないアカウントの
    // 知らせを受け取り続ける**
    state.registry.detach_browser(identity.account_id);
    drop(outbound);
    drop(history);
    let _ = writer.await;
    tracing::info!(
        client_id,
        account_id = %identity.account_id,
        "ブラウザが離れました"
    );
}

/// 書き込み口の本体。**履歴とそれ以外を別の待ち行列にし、交互に汲む**——大きい履歴を
/// 送っている間も、状態や知らせは履歴を1通待つだけで出る。どちらも飢えない。
///
/// 履歴の作り直し・写し・続きの追記は、すべて履歴の側を通る。順番の約束はその中で守られる。
async fn write_queues<S>(
    mut sink: S,
    mut outbound: mpsc::Receiver<Message>,
    mut history: mpsc::Receiver<Message>,
) where
    S: futures_util::Sink<Message> + Unpin,
{
    let mut history_turn = false;
    loop {
        let (message, was_history) = if history_turn {
            tokio::select! {
                biased;
                Some(message) = history.recv() => (message, true),
                Some(message) = outbound.recv() => (message, false),
                else => break,
            }
        } else {
            tokio::select! {
                biased;
                Some(message) = outbound.recv() => (message, false),
                Some(message) = history.recv() => (message, true),
                else => break,
            }
        };
        history_turn = !was_history;
        if sink.send(message).await.is_err() {
            break;
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_request(
    state: &AppState,
    identity: &Identity,
    client_id: u64,
    request: ClientMessage,
    outbound: &mpsc::Sender<Message>,
    history: &HistoryLine,
    pending: &PendingOps,
    terminals: &mut HashMap<CardId, JoinHandle<()>>,
    transcripts: &mut HashMap<CardId, JoinHandle<()>>,
    sends: &mut HashMap<CardId, JoinHandle<()>>,
) {
    // **どのカードへの操作かが分かるものは、まずここで持ち主を確かめる**（設計§8-6）。
    // 個々の分岐で書くと、口を1つ足したときに付け忘れる——そして付け忘れは、
    // 他人のカードを操作できるという形でしか表に出ない
    if let Some(card_id) = target_card(&request)
        && state.registry.owned(identity.account_id, card_id).is_none()
    {
        // 巻き戻しは結果の便で断る（画面の「巻き戻しています」を解くため）
        if let ClientMessage::Rewind { op, .. } = &request {
            send_rewind_refusal(outbound, card_id, NOT_FOUND.to_string(), *op).await;
            return;
        }
        if let ClientMessage::AnswerPrompt { op, .. } = &request {
            send_prompt_refusal(outbound, card_id, NOT_FOUND.to_string(), *op).await;
            return;
        }
        // **他人のカードと知らないカードを呼び分けない**（IDの総当たりで存在を
        // 調べられないように）
        //
        // **頼みの番号があれば添える**（寝ているカードばかりなのに、メモリ不足でセッションを
        // 起こせない 実装レビュー第6回 Astra 1）。番号で待つ CLI は、番号の無い断りを自分への
        // 答えと読まないので、添えないと「見つからない」をその場で返せず時間切れまで待つ
        send_json(
            outbound,
            ServerMessage::Error {
                card_id: Some(card_id),
                message: NOT_FOUND.to_string(),
                kind: ErrorKind::NotFound,
                busy: None,
                withdrawn: None,
                ops: refusal_op(&request).into_iter().collect(),
            },
        )
        .await;
        return;
    }
    // **番号付きの頼みは、持ち主の門を通したここで控える**（実装レビュー第7回 Astra 3・4）。
    // 送り出す前に控えるので、答えがその場で返る道でも控えから漏れない。控えた持ち主が、他の
    // インスタンスから回ってきた答えを配ってよいかの確かめになり、この接続が配信を取りこぼした
    // ときに引き直す番号にもなる
    if let (Some(card_id), Some(op)) = (target_card(&request), request_op(&request)) {
        state.registry.accept_op(identity.account_id, card_id, op);
        pending.add(op);
    }

    match request {
        ClientMessage::Spawn {
            cwd,
            permission_mode,
            agent_id,
        } => match state
            .agent
            .spawn(crate::session_host::SpawnRequest {
                account_id: identity.account_id,
                target: agent_id,
                cwd: &cwd,
                permission_mode,
            })
            .await
        {
            // 起動できた場合の通知は一覧の購読経由で届くので、ここでは何もしない
            Ok(_) => {}
            Err(message) => {
                send_json(
                    outbound,
                    ServerMessage::Error {
                        card_id: None,
                        message,
                        kind: ErrorKind::Other,
                        busy: None,
                        withdrawn: None,
                        ops: Vec::new(),
                    },
                )
                .await;
            }
        },

        // 走っているセッションのモードを切り替える（設計§6）。
        // 実体は TUI へのキー送出なので時間がかかる。**待たずに別のタスクへ逃がす**。
        // ここで待つと、切替のあいだ同じブラウザからの他の操作が全部止まる
        ClientMessage::SetPermissionMode { card_id, mode } => {
            if !state.agent.exists(card_id) {
                send_error(
                    outbound,
                    Some(card_id),
                    bodiless_reason(state, identity, card_id, Attempt::Mode),
                    ErrorKind::PermissionMode,
                )
                .await;
                return;
            }
            let agent = Arc::clone(&state.agent);
            let outbound = outbound.clone();
            tokio::spawn(async move {
                // 着いたことも、途中まで動いたことも SessionMeta 経由で全クライアントへ届く
                if let Err(message) = agent.set_permission_mode(card_id, mode).await {
                    send_error(&outbound, Some(card_id), message, ErrorKind::PermissionMode).await;
                }
            });
        }

        // 走っているセッションのモデルを切り替える（設計§5）。
        // 権限モードと同じく時間がかかるので別タスクへ逃がすが、**逃がした先で
        // プロセス全体のロックを取る**のが違い。切替は利用者のグローバル既定
        // `~/.claude/settings.json` を汚すので、並走すると元の値が失われる（設計§6）。
        ClientMessage::SetModel { card_id, model } => {
            if !state.agent.exists(card_id) {
                send_error(
                    outbound,
                    Some(card_id),
                    bodiless_reason(state, identity, card_id, Attempt::Model),
                    ErrorKind::Model,
                )
                .await;
                return;
            }
            let agent = Arc::clone(&state.agent);
            let outbound = outbound.clone();
            tokio::spawn(async move {
                if let Err(message) = agent.set_model(card_id, model).await {
                    send_error(&outbound, Some(card_id), message, ErrorKind::Model).await;
                }
            });
        }

        // 走っているセッションのエフォートを切り替える。`/effort` の画面を開いて1段ずつ動かす
        // ので1秒ほどかかる。モデルと同じく**別のタスクへ逃がす**。
        // **グローバル既定のロックは要らない**——「このセッションの間だけ」のキーで確定する。
        // 段階の検査は向こう側（セッションホスト）が持つ
        ClientMessage::SetEffort { card_id, level } => {
            if !state.agent.exists(card_id) {
                send_error(
                    outbound,
                    Some(card_id),
                    bodiless_reason(state, identity, card_id, Attempt::Effort),
                    ErrorKind::Effort,
                )
                .await;
                return;
            }
            let agent = Arc::clone(&state.agent);
            let outbound = outbound.clone();
            tokio::spawn(async move {
                if let Err(message) = agent.set_effort(card_id, level).await {
                    send_error(&outbound, Some(card_id), message, ErrorKind::Effort).await;
                }
            });
        }

        // 答えを待っている確認（質問・権限・プラン承認）に答える（操作の強化 設計§2-3）。
        //
        // **照合は向こう側（確認を握っているセッションホスト）が持つ。** ここは持ち主の門を
        // 通ったあとに、カードの実体が居るかだけを見て渡す。**要求 ID が合わない答えは
        // 向こう側が断る**——古い画面の答えで別の確認を許可しないため。他のカードへは
        // 通らない（門が `target_card` で持ち主を確かめ済み）
        ClientMessage::AnswerPrompt {
            card_id,
            request_id,
            answer,
            op,
        } => {
            if !state.agent.exists(card_id) {
                let message = bodiless_reason(state, identity, card_id, Attempt::Answer);
                send_prompt_refusal(outbound, card_id, message, op).await;
                return;
            }
            if let Err(message) = state
                .agent
                .answer_prompt(card_id, request_id, answer, op)
                .await
            {
                send_prompt_refusal(outbound, card_id, message, op).await;
            }
        }

        // 画面の中継の台から押したキー。**押した中継がまだ出ていて、画面にそのダイアログが
        // 残っているかの確かめは向こう側が持つ**。送らなかった理由は、押した接続にだけ返す
        ClientMessage::RelayKey {
            card_id,
            key,
            requested_at,
        } => {
            if !state.agent.exists(card_id) {
                send_error(
                    outbound,
                    Some(card_id),
                    bodiless_reason(state, identity, card_id, Attempt::Send),
                    ErrorKind::Other,
                )
                .await;
                return;
            }
            if let Err(message) = state.agent.relay_key(card_id, key, requested_at).await {
                send_error(outbound, Some(card_id), message, ErrorKind::Other).await;
            }
        }

        // 会話・コードの巻き戻し（操作の強化 rewind）。結果は `RewindOutcome` で返る。
        //
        // **渡せなかったときだけ `Error`**。前提を満たさない断り（応答中・ダイアログ中・
        // 発言が見つからない）は、向こう側が `ok: false` の結果で返す
        ClientMessage::Rewind {
            card_id,
            target,
            action,
            op,
        } => {
            if !state.agent.exists(card_id) {
                send_rewind_refusal(
                    outbound,
                    card_id,
                    bodiless_reason(state, identity, card_id, Attempt::Rewind),
                    op,
                )
                .await;
                return;
            }
            if let Err(message) = state.agent.rewind(card_id, target, action, op).await {
                send_rewind_refusal(outbound, card_id, message, op).await;
            }
        }

        // 抜け殻のカードを、元の CLI セッションで起こし直す
        // （接続断のカードを復旧ボタンで戻す 設計§3-5・§4-2）。
        //
        // **戻せるかの判定はここに集める。** 画面は「実体があるカードにはボタンを出さない」
        // で済ませているが、それは画面の話でしかなく CLI には効かない。走っているカードへ
        // 撃つと、向こう側は**走っている claude を畳んでから**起こし直す——要件が守りたい
        // ものと正反対で、しかも押した人には「戻した」としか見えない
        // **断りには、どの道でも頼みの番号を添える**（実装レビュー第6回）。番号で待つ CLI は、
        // 番号の無い断りを自分への答えと読まないので、添え忘れた道ではその場で落ちずに上限まで待つ
        ClientMessage::ReviveSession { card_id, op } => {
            let ops: Vec<protocol::ws::OpId> = op.into_iter().collect();
            // 門（この関数の冒頭）を通っているので、持ち主は確かめ済み
            let meta = state
                .registry
                .owned(identity.account_id, card_id)
                .map(|record| record.meta());
            match meta {
                // 門を通った直後に外された、という細い隙間。**黙って何もしない道を作らない**
                None => {
                    send_error_for(
                        outbound,
                        card_id,
                        NOT_FOUND.to_string(),
                        ErrorKind::NotFound,
                        ops,
                    )
                    .await
                }
                Some(meta) if !meta.revivable() => {
                    // **理由を言い分ける**（設計§3-2）。どちらも「押しても戻らない」だが、
                    // 利用者から見ればまったく別の事情である
                    let message = if meta.claude_session_id.is_none() {
                        NO_RESUME_TARGET
                    } else {
                        ALREADY_LIVE
                    };
                    send_error_for(
                        outbound,
                        card_id,
                        message.to_string(),
                        ErrorKind::Revive,
                        ops,
                    )
                    .await;
                }
                Some(_) => {
                    if let Err(message) = state
                        .agent
                        .revive(crate::session_host::ReviveRequest {
                            account_id: identity.account_id,
                            card_id,
                            op,
                        })
                        .await
                    {
                        // **カードを名指しする**（設計§7-5）。`Spawn` が名指ししないのは
                        // 採番前に失敗しうるからで、復旧はIDが最初から確定している。
                        // ローカルの競合（同期で返る）と、セルフホストの届かない道がここを通る
                        send_error_for(outbound, card_id, message, ErrorKind::Revive, ops).await;
                    }
                }
            }
        }

        // 過去の CLI セッションを指定して、新しいカードで起こす（名前付け設計§7）。
        //
        // **記録を引くときに `account_id` を条件に入れる。** この口はカードIDを
        // 運ばないので `target_card` の門が効かない——入れないと、他人のセッションを
        // 起こせてしまう
        ClientMessage::RecallSession {
            claude_session_id,
            permission_mode,
            agent_id,
        } => {
            match state
                .registry
                .past_session_of(identity.account_id, claude_session_id)
                .await
            {
                Ok(Some(past)) => {
                    // 宛先はブラウザの指定より**記録の値**を優先する。記録が PC を
                    // 知っているのに別の PC を指定されたら、そこには履歴が無い
                    let target = past.agent_id.or(agent_id);
                    // **確かめて「無かった」ときだけ断る**（設計§8-2）。
                    //
                    // 一覧が `exists == false` の行を落とすのをやめたので、**押せる道が
                    // 増えた**。画面は選べない項目として描くが、**CLI（`session recall`）は
                    // 画面を通らない**——ここで断らないと、このリポジトリが持っている
                    // 「画面から押せるものは CLI からも押せる」の裏返し、
                    // **「画面が断るものは CLI も断る」が成り立たなくなる。**
                    //
                    // 消えたIDへの `--resume` は製品の中では「正常終了」に見えるので、
                    // 通すと**静かに終わったカードが1枚増えるだけ**になる。
                    //
                    // **聞けなかったときは通す。** 「確かめていない」と「無い」は別物で
                    // （§8-5）、PC が寝ている間だけ呼び戻せなくなるほうが害が大きい。
                    let 実在 = state
                        .agent
                        .sessions_exist(
                            crate::session_host::HostAskRequest {
                                account_id: identity.account_id,
                                target,
                            },
                            std::slice::from_ref(&claude_session_id),
                        )
                        .await;
                    let 確かめて無かった =
                        matches!(&実在, Ok(found) if !found.contains(&claude_session_id));
                    if 確かめて無かった {
                        send_error(
                            outbound,
                            None,
                            "履歴が消えているため呼び戻せません".to_string(),
                            ErrorKind::Other,
                        )
                        .await;
                    } else {
                        if let Err(err) = &実在 {
                            // 聞けなかったこと自体は残す。**通した判断の根拠**になる
                            tracing::info!("呼び戻し前に実在を確かめられませんでした: {err:?}");
                        }
                        if let Err(message) = state
                            .agent
                            .recall(crate::session_host::RecallRequest {
                                account_id: identity.account_id,
                                target,
                                cwd: past.project.0.clone(),
                                // 記録のモードは**既定**でしかない。選び直せる（設計§9-4）
                                permission_mode: permission_mode.or(past.permission_mode),
                                claude_session_id,
                            })
                            .await
                        {
                            // **カードを名指ししない**（`Spawn` と同じ）。採番は PC 側なので、
                            // 失敗した時点ではまだIDが無い
                            send_error(outbound, None, message, ErrorKind::Other).await;
                        }
                    }
                }
                // **他人のセッションでも知らないセッションでも同じ言葉**（設計§11-4）
                Ok(None) => {
                    send_error(outbound, None, NOT_FOUND.to_string(), ErrorKind::NotFound).await
                }
                Err(err) => {
                    tracing::warn!("過去のセッションを引けません: {err}");
                    send_error(
                        outbound,
                        None,
                        "記録を読めませんでした".to_string(),
                        ErrorKind::Other,
                    )
                    .await;
                }
            }
        }

        // カードに付いている CLI セッションへ、利用者の名前を付ける（名前付け設計§5）。
        //
        // **宛先はサーバが記録から引く。** ブラウザに `ClaudeSessionId` を持たせると、
        // 画面が抱えている古い写しで別のセッションへ書ける（設計§5-1）。
        //
        // 名前の決まり（改行を許さない・上限・空は消すと同義）は**保存側で断る**。
        // 画面だけで止めると CLI から入る（設計§10）。
        ClientMessage::SetNickname { card_id, nickname } => {
            if let Err(message) = state
                .registry
                .set_nickname(identity.account_id, card_id, nickname.as_deref())
                .await
            {
                // 配り直しは記録層が行う（同じセッションを指すカード全部）。ここは
                // 断りだけを返す
                send_error(outbound, Some(card_id), message, ErrorKind::Nickname).await;
            }
        }

        // メモ（メモ設計§12-1）。**宛先は引数であって、別の口ではない。**
        //
        // 5つとも `registry` の同じ入口を通る——`registry` が「書いてから配る」を
        // 引き受けているので、ここは**アカウントを渡して断りを返すだけ**である。
        // 記録へ直に触る道をここへ作らないこと（書かずに配れてしまう）。
        ClientMessage::MemoList { target } => {
            if let Err(message) = state.registry.memo_list(identity.account_id, target).await {
                send_error(outbound, None, message, ErrorKind::Other).await;
            }
        }
        ClientMessage::MemoAdd { target, body } => {
            if let Err(message) = state
                .registry
                .memo_add(identity.account_id, target, body)
                .await
            {
                send_error(outbound, None, message, ErrorKind::Other).await;
            }
        }
        ClientMessage::MemoEdit { id, body } => {
            if let Err(message) = state
                .registry
                .memo_edit(identity.account_id, id, body)
                .await
            {
                send_error(outbound, None, message, ErrorKind::Other).await;
            }
        }
        ClientMessage::MemoCheck { id, checked } => {
            if let Err(message) = state
                .registry
                .memo_check(identity.account_id, id, checked)
                .await
            {
                send_error(outbound, None, message, ErrorKind::Other).await;
            }
        }
        ClientMessage::MemoRemove { id } => {
            if let Err(message) = state.registry.memo_remove(identity.account_id, id).await {
                send_error(outbound, None, message, ErrorKind::Other).await;
            }
        }

        ClientMessage::BranchSession { card_id } => {
            // **待たない。** 段取りには2回の待ちがあり、この受け口で待つと同じ接続の
            // 他の操作が止まる。結果も断りも配信で届く（ブランチ設計§3-1）
            crate::branch::start(crate::branch::Branch {
                registry: Arc::clone(&state.registry),
                agent: Arc::clone(&state.agent),
                branching: state.branching.clone(),
                account_id: identity.account_id,
                card_id,
            });
        }

        // **届けられなかったことは、番号を添えて頼んだ接続へ返す**（寝ているカードばかりなのに、
        // メモリ不足でセッションを起こせない 実装レビュー第6回 Astra 1）。番号付きの頼みに PC が
        // 何をしたかは、PC の答えを記録層が合否にして配る（`registry::answer_kill`）——ここで
        // 返すのは「PC へ届かなかった」だけで、成功に化ける道は無い
        ClientMessage::Kill { card_id, op } => {
            if let Err(message) = state.agent.kill(identity.account_id, card_id, op).await {
                send_error_for(
                    outbound,
                    card_id,
                    message,
                    ErrorKind::Kill,
                    op.into_iter().collect(),
                )
                .await;
            }
        }

        ClientMessage::Archive { card_id } => {
            if let Some(task) = terminals.remove(&card_id) {
                task.abort();
                // 見ていたことも取り下げる。**忘れると、外したカードを見ている人が
                // 1人居ることになり**、リモートでは画面が作られ続ける
                state.agent.release_client(card_id, client_id);
            }
            if let Some(task) = transcripts.remove(&card_id) {
                task.abort();
            }
            // **実体が居ないカードも外せないといけない。** 前回の起動が残したカードや、
            // PC ごと落ちたあとのカードには頼む相手が居ない。セッションホストへ頼む形だけに
            // すると、そういうカードは一覧から二度と消せなくなる
            if state.agent.exists(card_id) {
                if let Err(message) = state.agent.archive(card_id) {
                    send_error(outbound, Some(card_id), message, ErrorKind::Archive).await;
                }
                return;
            }
            // **記録だけを外すときも、持ち主の PC には知らせる**（実装レビュー Astra 1）。
            // 実体が無く見えても、PC がそのカードを起こし直している途中でありうる——知らせないと、
            // 確かめが済んだ後に起きたプロセスが画面に出ないまま残る。
            //
            // **知らせは2段に分ける**（実装レビュー第3回 Astra 1）。外す前に起こし直しを止め
            // （印は立てない）、記録を外せてから外した印を立てさせる。1段で印まで立てていた頃は、
            // 記録を外せなかったときカードが一覧に残るのに、その PC では以後の起こし直しが
            // 「一覧から外された」で断られ続けた。印は取り消せないので、外せた後にしか立てない。
            //
            // 宛先は**記録を外す前に**引いておく（外すと記録から引けない）。届かなくても記録は外す
            // ——届かなかった知らせは、PC がそのカードを名乗ったときに照合して送り直す（実装
            // レビュー第7回 Astra 1。`gateway.rs` の `SessionUpsert`）
            let owner = state
                .registry
                .owned(identity.account_id, card_id)
                .and_then(|record| record.meta().agent_id);
            if let Err(reason) = state
                .agent
                .stop_for_removal(identity.account_id, card_id, owner)
                .await
            {
                tracing::info!(
                    %card_id,
                    "外し始めたことを PC へ知らせられませんでした（起こし直しの途中なら、外せた後の知らせか、PC がこのカードを名乗ったときの照合まで止まりません）: {reason}"
                );
            }
            if let Err(err) = state
                .registry
                .archive_owned(identity.account_id, card_id)
                .await
            {
                tracing::error!(%card_id, "記録を外せません: {err}");
                send_error(
                    outbound,
                    Some(card_id),
                    "記録を外せませんでした".to_string(),
                    ErrorKind::Archive,
                )
                .await;
                return;
            }
            if let Err(reason) = state
                .agent
                .forget(identity.account_id, card_id, owner)
                .await
            {
                tracing::info!(
                    %card_id,
                    "外したことを PC へ知らせられませんでした（起こし直しの途中なら、PC がこのカードを名乗ったときの照合で片付けます）: {reason}"
                );
            }
        }

        ClientMessage::SubPty {
            card_id,
            cols,
            rows,
        } => {
            if !state.agent.exists(card_id) {
                send_error(
                    outbound,
                    Some(card_id),
                    bodiless_reason(state, identity, card_id, Attempt::Terminal),
                    ErrorKind::SubPty,
                )
                .await;
                return;
            }
            // 二重購読を防ぐ。同じカードを開き直したときは古い方を畳む
            if let Some(previous) = terminals.remove(&card_id) {
                previous.abort();
            }
            // 端末の大きさは最後に届いた指示が勝つ（設計§10 の last-writer-wins）
            state.agent.resize(card_id, cols, rows);

            let Some((snapshot, receiver)) =
                state.agent.subscribe_pty(card_id, client_id, cols, rows)
            else {
                // **生きているのに端末が開けない**＝別の PC のカード。セルフホストの画面は
                // セッションホスト内の端末エミュレータが作るので、生バイトの購読口が無い
                // （セルフホスト化設計§7）。ローカルでは、直前の生存確認との隙間に
                // セッションが終わった場合だけここへ来る
                send_error(
                    outbound,
                    Some(card_id),
                    "この PC の端末はまだ開けません".into(),
                    ErrorKind::SubPty,
                )
                .await;
                return;
            };
            let task = tokio::spawn(pump_terminal(
                Arc::clone(&state.agent),
                card_id,
                snapshot,
                receiver,
                outbound.clone(),
            ));
            terminals.insert(card_id, task);
        }

        ClientMessage::UnsubPty { card_id } => {
            if let Some(task) = terminals.remove(&card_id) {
                task.abort();
            }
            state.agent.release_client(card_id, client_id);
        }

        ClientMessage::Resize {
            card_id,
            cols,
            rows,
        } => state.agent.resize(card_id, cols, rows),

        ClientMessage::PtyFlow {
            card_id,
            state: flow,
        } => state
            .agent
            .set_flow(card_id, client_id, matches!(flow, FlowState::Pause)),

        ClientMessage::SubTranscript { card_id } => {
            // **生きているかではなく、記録があるかで判断する。** 前回の起動が残した
            // カードは PTY を持たないが、履歴は DB に残っていて読める（設計§3-2）
            // 二重購読を防ぐ。**古い送り手が止まりきってから**新しい方を起こす——止まる前に
            // 作り直しを送ると、古い写しの残りがその後ろへ混ざる
            stop_transcript(transcripts, card_id).await;
            let Some(record) = state.registry.owned(identity.account_id, card_id) else {
                send_error(
                    outbound,
                    Some(card_id),
                    NOT_FOUND.to_string(),
                    ErrorKind::NotFound,
                )
                .await;
                return;
            };
            // 購読より先に控える。間に作り直しが挟まっても、余分に1回作り直すだけで済む
            let resets = record.resets();
            let history_through_ms = record.history_through_ms();
            let (snapshot, receiver) = record.subscribe_transcript(history.view);
            // パーサが縮退しているならその旨も伝える（開いた直後に分かるように）
            if let Some(parser_state) = state.agent.parser_state() {
                send_json(
                    outbound,
                    ServerMessage::ParserStatus {
                        state: parser_state,
                        detail: None,
                    },
                )
                .await;
            }

            // **中身を送るのは別のタスク。** 長い履歴を送り終えるまでここで待つと、同じ
            // 接続の次の指示（打鍵・購読の取り下げ）が読まれない
            let task = tokio::spawn(feed_transcript(
                record,
                history.view,
                resets,
                history_through_ms,
                snapshot,
                receiver,
                outbound.clone(),
                history.sender.clone(),
            ));
            transcripts.insert(card_id, task);
        }

        ClientMessage::UnsubTranscript { card_id } => {
            stop_transcript(transcripts, card_id).await;
        }

        // Composer からの指示送信（設計§6）。実体は PTY への書き込みなので、
        // スラッシュコマンドも自然文も同じ経路を通る
        ClientMessage::SendInput {
            card_id,
            text,
            attachments,
            attachments_at,
            op,
        } => {
            if !state.agent.exists(card_id) {
                send_error_for(
                    outbound,
                    card_id,
                    bodiless_reason(state, identity, card_id, Attempt::Send),
                    ErrorKind::SendInput,
                    op.into_iter().collect(),
                )
                .await;
                return;
            }
            if let Some(op) = op {
                pending.add_input(op);
            }
            let pending = pending.clone();
            let agent = Arc::clone(&state.agent);
            let outbound = outbound.downgrade();
            sends.retain(|_, send| !send.is_finished());
            let previous = sends.remove(&card_id);
            let send = tokio::spawn(async move {
                if let Some(previous) = previous
                    && let Err(err) = previous.await
                {
                    tracing::error!(%card_id, "前の指示の送信が壊れました: {err}");
                }
                let outcome = agent
                    .send_input(card_id, text, attachments, attachments_at, false, op)
                    .await;
                let Some(outbound) = outbound.upgrade() else {
                    return;
                };
                match outcome {
                    Ok(SendOutcome::Sent) => {
                        if let Some(op) = op
                            && pending.take_input(op)
                        {
                            send_json(&outbound, ServerMessage::InputSent { card_id, op }).await;
                        }
                    }
                    Ok(SendOutcome::Cancelled | SendOutcome::Relayed) => {}
                    Err(message) => {
                        send_error_for(
                            &outbound,
                            card_id,
                            message,
                            ErrorKind::SendInput,
                            op.into_iter().collect(),
                        )
                        .await;
                    }
                }
            });
            sends.insert(card_id, send);
        }

        ClientMessage::CancelInput { card_id, op } => {
            state.agent.cancel_input(card_id, op);
        }
    }
}

fn refusal_op(request: &ClientMessage) -> Option<protocol::ws::OpId> {
    match request {
        ClientMessage::SendInput { op, .. } => *op,
        _ => request_op(request),
    }
}

/// そのメッセージが名指ししているカード（無ければ `None`）。
///
/// 答えを番号で待つ頼みなら、その番号（実装レビュー第6回 Astra 1）。**断りを返す口は、
/// ここから引いて番号を添える**——添え忘れた断りは、番号で待つ CLI に届かない。番号を運ぶ
/// 頼みを足したら、ここにも足すこと。
fn request_op(request: &ClientMessage) -> Option<protocol::ws::OpId> {
    match request {
        ClientMessage::Kill { op, .. }
        | ClientMessage::ReviveSession { op, .. }
        | ClientMessage::AnswerPrompt { op, .. }
        | ClientMessage::Rewind { op, .. } => *op,
        _ => None,
    }
}

/// **持ち主の確認を1箇所で済ませるための一覧**（設計§8-6）。ここに載せ忘れた種別は
/// 検査を通らずに素通りするので、`ClientMessage` を増やしたら必ず足すこと——
/// 網羅の match にしてあるのは、足し忘れをコンパイラに数えさせるため。
fn target_card(request: &ClientMessage) -> Option<CardId> {
    match request {
        ClientMessage::SubTranscript { card_id }
        | ClientMessage::UnsubTranscript { card_id }
        | ClientMessage::SubPty { card_id, .. }
        | ClientMessage::UnsubPty { card_id }
        | ClientMessage::SetPermissionMode { card_id, .. }
        | ClientMessage::SetModel { card_id, .. }
        | ClientMessage::SetEffort { card_id, .. }
        | ClientMessage::AnswerPrompt { card_id, .. }
        | ClientMessage::RelayKey { card_id, .. }
        | ClientMessage::Rewind { card_id, .. }
        | ClientMessage::SendInput { card_id, .. }
        | ClientMessage::CancelInput { card_id, .. }
        | ClientMessage::Resize { card_id, .. }
        | ClientMessage::PtyFlow { card_id, .. }
        | ClientMessage::ReviveSession { card_id, .. }
        | ClientMessage::SetNickname { card_id, .. }
        | ClientMessage::BranchSession { card_id }
        | ClientMessage::Kill { card_id, .. }
        | ClientMessage::Archive { card_id } => Some(*card_id),
        // まだカードが無い（作る側）。
        //
        // **`RecallSession` はここに入るが、門が効かないぶん記録を引くところで
        // `account_id` を条件に入れる**（名前付け設計§11-4）。カードIDを運ばないので
        // `target_card` では守れない——今回いちばん抜けやすいところである
        ClientMessage::Spawn { .. } | ClientMessage::RecallSession { .. } => None,
        // **メモはカードに紐づかない**（宛先はアカウントか CLI セッション）。
        //
        // したがって `RecallSession` と同じく**この門は効かない**。絞り込みは記録層が
        // `account_id` を必ず条件に入れることで守る（`db::memos` の全関数）——
        // ここで守られていると思い込むと、記録層の絞りを外したときに誰も気づかない
        ClientMessage::MemoList { .. }
        | ClientMessage::MemoAdd { .. }
        | ClientMessage::MemoEdit { .. }
        | ClientMessage::MemoCheck { .. }
        | ClientMessage::MemoRemove { .. } => None,
    }
}

/// 実体の居ないカードへの操作を断る言い分。**持ち主の門（`handle_request` の頭）を通した
/// あとにだけ呼ぶ**——他人のカードの事情を言い分けると、IDの総当たりで存在を調べられる。
fn bodiless_reason(
    state: &AppState,
    identity: &Identity,
    card_id: CardId,
    attempt: Attempt,
) -> String {
    let meta = state
        .registry
        .owned(identity.account_id, card_id)
        .map(|record| record.meta());
    refusal::bodiless(meta.as_ref(), attempt)
}

// 見つからないときの言い分は**記録層が持つ**（`registry::NOT_FOUND`）。断る場所と
// 断り文言が別の層にあると、片方だけ直したときに言葉がずれる
use crate::registry::NOT_FOUND;

/// 起こし直しを断る2つの言い分（接続断のカードを復旧ボタンで戻す 設計§3-2）。
///
/// **`NOT_FOUND` と違って言い分けてよい。** あちらを1つにまとめているのは、IDの総当たりで
/// 他人のカードの存在を調べられないようにするためで、こちらは**自分のカードだと確かめた
/// あと**の話——事情を伏せる理由が無い。
const ALREADY_LIVE: &str = "このセッションは動いています（復旧は要りません）";
const NO_RESUME_TARGET: &str = "呼び戻す先が記録されていません";

/// ブラウザからのキー入力を PTY へ書き込む。
async fn handle_pty_input(
    state: &AppState,
    identity: &Identity,
    bytes: &[u8],
    outbound: &mpsc::Sender<Message>,
) {
    let frame = match frame::decode(bytes) {
        Ok(frame) => frame,
        Err(err) => {
            send_error(
                outbound,
                None,
                format!("壊れたフレームを受け取りました: {err}"),
                ErrorKind::Other,
            )
            .await;
            return;
        }
    };
    if frame.kind != FrameKind::PtyInput {
        send_error(
            outbound,
            Some(frame.card_id),
            format!(
                "クライアントから送ってよい種別ではありません: {:?}",
                frame.kind
            ),
            ErrorKind::SendInput,
        )
        .await;
        return;
    }
    // **他人のカードへの入力は黙って捨てる**（設計§8-6 の WS 操作の行）。
    // キー入力は1打鍵ごとに来るので、断る返事を出すと画面がエラーで埋まる
    if state
        .registry
        .owned(identity.account_id, frame.card_id)
        .is_none()
    {
        return;
    }
    // 居ないカードへの入力も黙って捨てる（閉じた直後に届いたぶんで画面を汚さない）
    if !state.agent.exists(frame.card_id) {
        return;
    }
    if let Err(message) = state.agent.write_input(frame.card_id, frame.payload) {
        send_error(outbound, Some(frame.card_id), message, ErrorKind::SendInput).await;
    }
}

/// 一覧の更新を、**自分のアカウントのぶんだけ**クライアントへ流す（設計§8-6）。
///
/// 配信の口は1本のままで、受け取る側が捨てる。アカウントごとにチャネルを分けるのは
/// インスタンスを跨ぐとき（§9-2）の話で、1インスタンスのうちはここで足りる。
///
/// **取りこぼしたら、番号付きの答えは控えから引き直す**（寝ているカードばかりなのに、メモリ不足で
/// セッションを起こせない 実装レビュー第7回 Astra 4）。`answer` は記録層の控え
/// （`SessionRegistry::op_answer`）を引く口で、待っている番号は `pending` が持つ。
///
/// **そのうえで、配信の列を読み切った所で、カードのいまの姿を全部送り直す。** `cards` は
/// 一覧を引く口（`SessionRegistry::list`）で、接続した直後に送るものと同じ。この接続へ在ると
/// 伝えたのに今は無いカードには、外した知らせも送る（取りこぼした中に在ったかもしれない）。
async fn pump_events(
    account_id: uuid::Uuid,
    mut events: broadcast::Receiver<AccountEvent>,
    outbound: mpsc::Sender<Message>,
    pending: PendingOps,
    answer: impl Fn(OpId) -> Option<ServerMessage>,
    cards: impl Fn() -> Vec<SessionMeta>,
) {
    let mut behind = false;
    let mut shown: HashSet<CardId> = cards().iter().map(|meta| meta.card_id).collect();
    loop {
        let received = if behind {
            match events.try_recv() {
                Ok(event) => Ok(event),
                Err(broadcast::error::TryRecvError::Empty) => {
                    behind = false;
                    let current = cards();
                    let alive: HashSet<CardId> = current.iter().map(|meta| meta.card_id).collect();
                    for &card_id in shown.difference(&alive) {
                        if !send_json(&outbound, ServerMessage::SessionRemoved { card_id }).await {
                            return;
                        }
                    }
                    shown = alive;
                    for meta in current {
                        let upsert = ServerMessage::SessionUpsert {
                            session: Box::new(meta),
                        };
                        if !send_json(&outbound, upsert).await {
                            return;
                        }
                    }
                    continue;
                }
                Err(broadcast::error::TryRecvError::Lagged(count)) => {
                    Err(broadcast::error::RecvError::Lagged(count))
                }
                Err(broadcast::error::TryRecvError::Closed) => {
                    Err(broadcast::error::RecvError::Closed)
                }
            }
        } else {
            events.recv().await
        };
        match received {
            Ok(event) => {
                if event.account_id != account_id {
                    continue;
                }
                if let ServerMessage::InputSent { op, .. } = &event.message
                    && !pending.take_input(*op)
                {
                    continue;
                }
                pending.settle(&event.message);
                match &event.message {
                    ServerMessage::SessionUpsert { session } => {
                        shown.insert(session.card_id);
                    }
                    ServerMessage::SessionRemoved { card_id } => {
                        shown.remove(card_id);
                    }
                    _ => {}
                }
                if !send_json(&outbound, event.message).await {
                    break;
                }
            }
            // **捨てられたものは、次の知らせでは追いつかないことがある。** 答えは1回しか出ず、
            // 後の知らせには番号が無いので、控えから引き直して送る（控えは配る前に書かれるので、
            // 捨てられた答えは必ず控えにある）。確認の出現と消滅・画面の中継・エフォートなども
            // 次がすぐ来るとは限らないので、印を立てて、列を読み切った所で姿を送り直す。
            // ここで毎回送ると、遅い受け手がさらに遅れて取りこぼしが続く
            Err(broadcast::error::RecvError::Lagged(_)) => {
                behind = true;
                for message in pending.recover(&answer) {
                    if !send_json(&outbound, message).await {
                        return;
                    }
                }
            }
            Err(broadcast::error::RecvError::Closed) => break,
        }
    }
}

/// 1つのターミナルの出力をクライアントへ流す。
async fn pump_terminal(
    agent: Arc<dyn SessionHost>,
    card_id: CardId,
    snapshot: Bytes,
    mut output: broadcast::Receiver<Bytes>,
    outbound: mpsc::Sender<Message>,
) {
    // 開いた直後は、それまでの画面（スクロールバック）を1発で描く
    if outbound.send(Message::Binary(snapshot)).await.is_err() {
        return;
    }

    loop {
        match output.recv().await {
            Ok(framed) => {
                if outbound.send(Message::Binary(framed)).await.is_err() {
                    break;
                }
            }
            // 受信が追いつかず取りこぼした。続きを書くと表示が割れるので画面ごと作り直す
            Err(broadcast::error::RecvError::Lagged(_)) => {
                let Some(snapshot) = agent.pty_snapshot(card_id) else {
                    break;
                };
                if outbound.send(Message::Binary(snapshot)).await.is_err() {
                    break;
                }
            }
            Err(broadcast::error::RecvError::Closed) => break,
        }
    }
}

/// 履歴の購読を畳み、**送り手が止まりきるまで待つ**。戻ったあとは、そのカードの古い
/// 便が新しく積まれることは無い。
async fn stop_transcript(transcripts: &mut HashMap<CardId, JoinHandle<()>>, card_id: CardId) {
    let Some(task) = transcripts.remove(&card_id) else {
        return;
    };
    task.abort();
    if let Err(err) = task.await
        && !err.is_cancelled()
    {
        tracing::error!("履歴の送り手が異常終了しました: {err}");
    }
}

/// いま積まれている便が、すべて書き込み口へ渡るまで待つ。
///
/// 履歴は別の待ち行列なので、放っておくと先に積んだ一覧を追い越す。画面は一覧に載った
/// 会話の番号が変わると「これから作り直しが来る」と読んで続きを捨てるので、**作り直しが
/// 先に着くと、その会話は二度と更新されない**。空きを全部もらえた時が、前の便が捌けた時。
async fn until_queued_is_written(outbound: mpsc::Sender<Message>) {
    // 相手が畳まれていれば失敗する。その時は履歴の側も送れずに終わる
    let _ = outbound.reserve_many(outbound.max_capacity()).await;
}

/// 購読を始めた1カードの履歴を、順に送る。**先に積まれた便 → 作り直し → 写し → 続き。**
///
/// まず作り直しを指示してから中身を送る。こうすると再購読が冪等になり、開き直しても
/// 順序や展開状態が混ざらない。続きの追記は写しを送り終えてから汲むので、追い越さない。
/// `outbound` は待つためだけに受け取る（[`until_queued_is_written`]）。
#[allow(clippy::too_many_arguments)]
async fn feed_transcript(
    record: Arc<SessionRecord>,
    view: RecordsView,
    resets: u64,
    history_through_ms: Option<i64>,
    snapshot: Vec<TreeNode>,
    nodes: broadcast::Receiver<Arc<String>>,
    outbound: mpsc::Sender<Message>,
    history: mpsc::Sender<Message>,
) {
    until_queued_is_written(outbound).await;
    let reset = ServerMessage::TranscriptReset {
        card_id: record.card_id,
        history_through_ms,
    };
    if send_json(&history, reset).await && send_history(&history, record.card_id, snapshot).await {
        pump_transcript(record, view, resets, nodes, history).await;
    }
}

/// 写しを分けて送る（[`history_messages`]）。1通ずつ手放すので、送っている途中で購読を
/// やめれば残りは出ない。送れなければ `false`（相手が畳まれている）。
async fn send_history(
    history: &mpsc::Sender<Message>,
    card_id: CardId,
    snapshot: Vec<TreeNode>,
) -> bool {
    for message in history_messages(card_id, snapshot) {
        if history.send(Message::text(message)).await.is_err() {
            return false;
        }
        // 待ち行列に空きがある間は止まらずに作り続けてしまう。1通ごとに譲り、
        // 取り下げをすぐ効かせる
        tokio::task::yield_now().await;
    }
    true
}

/// 写しの後の追記をクライアントへ流し続ける。
///
/// [`pump_terminal`] と対称。違いは復帰の仕方で、履歴は**同じIDのノードは上書き**という
/// 約束（設計§4）があるため、取りこぼしたらウィンドウ全体を送り直せば収束する。
/// 端末のように「途中を落とすと表示が割れる」性質が無いので、ふつうは作り直しの指示は要らない。
///
/// **落とした中に作り直しがあった時だけは、作り直しから送り直す。** 送り直した写しには、
/// 消えた行が載っていないだけで「消えた」とは書いていないので、画面に残ってしまう。
/// `resets` は、いま相手に渡っている写しを取った時の、作り直しの回数。
async fn pump_transcript(
    record: Arc<SessionRecord>,
    view: RecordsView,
    mut resets: u64,
    mut nodes: broadcast::Receiver<Arc<String>>,
    history: mpsc::Sender<Message>,
) {
    loop {
        match nodes.recv().await {
            Ok(text) => {
                if history
                    .send(Message::text(text.as_str().to_string()))
                    .await
                    .is_err()
                {
                    break;
                }
            }
            Err(broadcast::error::RecvError::Lagged(_)) => {
                let now = record.resets();
                let snapshot = if now == resets {
                    record.snapshot_for(view)
                } else {
                    resets = now;
                    let history_through_ms = record.history_through_ms();
                    // 残りの便は作り直しの前の物を含みうるので、受け口ごと取り直す
                    let (snapshot, receiver) = record.subscribe_transcript(view);
                    nodes = receiver;
                    let reset = ServerMessage::TranscriptReset {
                        card_id: record.card_id,
                        history_through_ms,
                    };
                    if !send_json(&history, reset).await {
                        break;
                    }
                    snapshot
                };
                if !send_history(&history, record.card_id, snapshot).await {
                    break;
                }
            }
            Err(broadcast::error::RecvError::Closed) => break,
        }
    }
}

/// JSON を1通送る。送れなければ `false`（相手が畳まれている）。
async fn send_json(outbound: &mpsc::Sender<Message>, message: ServerMessage) -> bool {
    match serde_json::to_string(&message) {
        Ok(text) => outbound.send(Message::text(text)).await.is_ok(),
        // 自分の型を自分でシリアライズできない場合は実装の誤りなので、握り潰さず記録する
        Err(err) => {
            tracing::error!("メッセージをシリアライズできません: {err}");
            true
        }
    }
}

/// 断りを1件返す。
///
/// **`kind` は「何をしようとして断られたか」**（細かい修正 設計§7-2）。エラーの原因では
/// なく操作で割るのは、解消の判定が「次に同じ操作が通ったか」になるためである。
/// **寿命はブラウザ側がこの値から引く**ので、増やしたら向こうの表にも足すこと。
/// カード宛ての断りに、答える頼みの番号を添えて返す（実装レビュー第6回）。
async fn send_error_for(
    outbound: &mpsc::Sender<Message>,
    card_id: CardId,
    message: String,
    kind: ErrorKind,
    ops: Vec<protocol::ws::OpId>,
) {
    send_json(
        outbound,
        ServerMessage::Error {
            card_id: Some(card_id),
            message,
            kind,
            busy: None,
            withdrawn: None,
            ops,
        },
    )
    .await;
}

/// 巻き戻しを始める前の断りを、結果（`RewindOutcome`）として**頼んだ接続にだけ**返す。
///
/// 通常の `Error` で返すと、頼んだ画面の「巻き戻しています」が解けない（`Error` は
/// カードの断りとして出るだけで、巻き戻しの結果ではない）。始めたあとの断りと同じ形に揃える
async fn send_rewind_refusal(
    outbound: &mpsc::Sender<Message>,
    card_id: CardId,
    message: String,
    op: Option<protocol::ws::OpId>,
) {
    send_json(
        outbound,
        ServerMessage::RewindOutcome {
            card_id,
            outcome: protocol::RewindOutcome {
                ok: false,
                message,
                restored_text: None,
                stopped_screen: None,
            },
            op,
        },
    )
    .await;
}

/// 確認への答えを受け口へ渡せなかった断りを返す。**印が付いた答えは、結果
/// （`PromptResult`）として頼んだ接続にだけ返す**——通常の `Error` で返すと、頼んだ画面の
/// 「送っています」を、どの答えへの断りかを決めて解けない。印の無い答え（古い画面）は
/// 今までどおり `Error`
async fn send_prompt_refusal(
    outbound: &mpsc::Sender<Message>,
    card_id: CardId,
    message: String,
    op: Option<protocol::ws::OpId>,
) {
    if op.is_none() {
        send_error(outbound, Some(card_id), message, ErrorKind::Other).await;
        return;
    }
    send_json(
        outbound,
        ServerMessage::PromptResult {
            card_id,
            op,
            ok: false,
            message,
        },
    )
    .await;
}

async fn send_error(
    outbound: &mpsc::Sender<Message>,
    card_id: Option<CardId>,
    message: String,
    kind: ErrorKind,
) {
    send_json(
        outbound,
        ServerMessage::Error {
            card_id,
            message,
            kind,
            // 同期で返す断りは性質を名乗らない（枝分かれが読むのは配信のほうだけ）
            busy: None,
            withdrawn: None,
            ops: Vec::new(),
        },
    )
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use protocol::SessionStatus;
    use std::time::Duration;

    fn 答え(card_id: CardId, op: OpId) -> ServerMessage {
        ServerMessage::Status {
            card_id,
            status: SessionStatus::Ended { ok: true },
            subagent_active: 0,
            last_activity_at: 1,
            op: Some(op),
        }
    }

    fn ふだんの知らせ(card_id: CardId) -> ServerMessage {
        ServerMessage::Status {
            card_id,
            status: SessionStatus::Working,
            subagent_active: 0,
            last_activity_at: 2,
            op: None,
        }
    }

    /// 最後に流す目印。**時間で「もう来ない」と決めない**ための番兵で、これが届いた時点で、
    /// 取りこぼしからの引き直しも含めて前のものは全部送られている（引き直しは、残っていた
    /// 知らせを送るより先に行う）。
    const 番兵の時刻: i64 = 999;

    fn 番兵(card_id: CardId) -> ServerMessage {
        ServerMessage::Status {
            card_id,
            status: SessionStatus::Working,
            subagent_active: 0,
            last_activity_at: 番兵の時刻,
            op: None,
        }
    }

    /// 番兵が届くまで読み、番号ごとの答えの回数を数える。
    async fn 番兵まで読む(
        outbound: &mut mpsc::Receiver<Message>,
        ops: &[OpId],
    ) -> Vec<usize> {
        let mut 回数 = vec![0; ops.len()];
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let message = tokio::time::timeout_at(deadline, outbound.recv())
                .await
                .expect("番兵が届かない（送り口が止まっている）")
                .expect("送り口が閉じていない");
            let Message::Text(text) = message else {
                continue;
            };
            let message: ServerMessage =
                serde_json::from_str(text.as_str()).expect("送ったものは読めること");
            match message {
                ServerMessage::Status {
                    op: None,
                    last_activity_at: 番兵の時刻,
                    ..
                } => return 回数,
                ServerMessage::Status { op: Some(got), .. } => {
                    for (at, op) in ops.iter().enumerate() {
                        if got == *op {
                            回数[at] += 1;
                        }
                    }
                }
                _ => {}
            }
        }
    }

    fn 流す(
        events: &broadcast::Sender<AccountEvent>,
        account_id: uuid::Uuid,
        message: ServerMessage,
    ) {
        events
            .send(AccountEvent {
                account_id,
                message,
            })
            .expect("受け手が居ること");
    }

    #[tokio::test]
    async fn 配信を取りこぼしても番号付きの答えは控えから引き直して届ける() {
        // 実装レビュー第7回 Astra 4。番号付きの答えも、ふだんの知らせと同じ配信（溢れたら古い
        // ものを捨てる）へ1回だけ流れる。混んで捨てられると、後の知らせには番号が無いので、
        // **止まっていても CLI は時間切れになった**。
        //
        // **配信をわざと溢れさせる。** 送り口が動き出す前に、深さを超える知らせを答えの後ろへ
        // 積む（試験は current_thread なので、`await` するまで送り口は割り込めない）。答えは
        // 送り口が受け取る前に捨てられ、受け取りは `Lagged` から始まる
        let account_id = uuid::Uuid::new_v4();
        let card_id = CardId::new();
        let op = OpId::new();
        let (events, receiver) = broadcast::channel::<AccountEvent>(4);
        流す(&events, account_id, 答え(card_id, op));
        for _ in 0..16 {
            流す(&events, account_id, ふだんの知らせ(card_id));
        }
        流す(&events, account_id, 番兵(card_id));
        let (outbound, mut sent) = mpsc::channel(64);
        let pending = PendingOps::default();
        pending.add(op);
        let 控え = 答え(card_id, op);
        let task = tokio::spawn(pump_events(
            account_id,
            receiver,
            outbound,
            pending.clone(),
            move |asked| (asked == op).then(|| 控え.clone()),
            Vec::new,
        ));

        assert_eq!(
            番兵まで読む(&mut sent, &[op]).await,
            vec![1],
            "★配信を取りこぼした番号付きの答えを、控えから引き直して送っていない"
        );
        assert!(
            pending.0.lock().expect("ロックが壊れていない").is_empty(),
            "引き直した番号を待ち続けている"
        );
        task.abort();
    }

    #[tokio::test]
    async fn 届けた答えは取りこぼした後に送り直さず他人の答えも引かない() {
        // 引き直すのは、この接続が待っていて、まだ渡していない答えだけ
        let account_id = uuid::Uuid::new_v4();
        let card_id = CardId::new();
        let (届けた, 待っていない) = (OpId::new(), OpId::new());
        let (events, receiver) = broadcast::channel::<AccountEvent>(4);
        let (outbound, mut sent) = mpsc::channel(64);
        let pending = PendingOps::default();
        pending.add(届けた);
        let 控え = 答え(card_id, 届けた);
        let 他の控え = 答え(card_id, 待っていない);
        let task = tokio::spawn(pump_events(
            account_id,
            receiver,
            outbound,
            pending.clone(),
            move |asked| {
                if asked == 届けた {
                    Some(控え.clone())
                } else if asked == 待っていない {
                    Some(他の控え.clone())
                } else {
                    None
                }
            },
            Vec::new,
        ));
        流す(&events, account_id, 答え(card_id, 届けた));
        流す(&events, account_id, 番兵(card_id));
        assert_eq!(
            番兵まで読む(&mut sent, &[届けた]).await,
            vec![1],
            "ふつうに届けていない"
        );

        // 送り口が待っている間に、深さを超える知らせを積む（`await` を挟まない）。次の受け取りは
        // `Lagged` から始まる
        for _ in 0..16 {
            流す(&events, account_id, ふだんの知らせ(card_id));
        }
        流す(&events, account_id, 番兵(card_id));
        assert_eq!(
            番兵まで読む(&mut sent, &[届けた, 待っていない]).await,
            vec![0, 0],
            "届けた答えを取りこぼした後にまた送っている／この接続が待っていない頼みの答えを送っている"
        );
        task.abort();
    }

    fn 試験用の記録(card_id: CardId) -> Arc<SessionRecord> {
        Arc::new(SessionRecord::new(
            試験用の姿(card_id),
            uuid::Uuid::new_v4(),
            64,
            0,
            true,
        ))
    }

    fn 試験用の姿(card_id: CardId) -> SessionMeta {
        SessionMeta {
            card_id,
            project: protocol::ProjectId("/tmp/project".to_string()),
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
        }
    }

    async fn 立てた記録層() -> (Arc<SessionRegistry>, std::path::PathBuf) {
        let path = std::env::temp_dir().join(format!(
            "agentdashboard-ws-lagged-{}.db",
            uuid::Uuid::new_v4().simple()
        ));
        let db = crate::db::connect(&format!("sqlite://{}", path.display()))
            .await
            .expect("SQLite へ繋げること");
        let registry =
            SessionRegistry::load(db, 100, None, crate::registry::NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        (registry, path)
    }

    async fn 次に届くもの(
        outbound: &mut mpsc::Receiver<Message>,
        何を: &str,
    ) -> ServerMessage {
        let message = tokio::time::timeout(Duration::from_secs(10), outbound.recv())
            .await
            .unwrap_or_else(|_| panic!("★{何を}"))
            .expect("送り口が閉じていない");
        let Message::Text(text) = message else {
            panic!("文字の便だけが届くこと: {message:?}");
        };
        serde_json::from_str(text.as_str()).expect("送ったものは読めること")
    }

    fn 番兵である(message: &ServerMessage) -> bool {
        matches!(
            message,
            ServerMessage::Status {
                op: None,
                last_activity_at: 番兵の時刻,
                ..
            }
        )
    }

    async fn 条件に合うまで(
        outbound: &mut mpsc::Receiver<Message>,
        何を: &str,
        条件: impl Fn(&ServerMessage) -> bool,
    ) -> Vec<ServerMessage> {
        let mut 届いた = Vec::new();
        loop {
            let message = 次に届くもの(outbound, 何を).await;
            let 合った = 条件(&message);
            届いた.push(message);
            if 合った {
                return 届いた;
            }
        }
    }

    fn 一覧の数(届いた: &[ServerMessage]) -> usize {
        届いた
            .iter()
            .filter(|message| matches!(message, ServerMessage::SessionUpsert { .. }))
            .count()
    }

    #[tokio::test]
    async fn 取りこぼした確認の答えと巻き戻しの結果は控えから引き直して届ける() {
        let (registry, path) = 立てた記録層().await;
        let origin = crate::registry::ReportOrigin::local();
        let account_id = origin.account_id;
        let card_id = CardId::new();
        let (渡せた, 断り, 巻き戻し) = (OpId::new(), OpId::new(), OpId::new());
        let 結果たち = [
            ServerMessage::PromptResult {
                card_id,
                op: Some(渡せた),
                ok: true,
                message: String::new(),
            },
            ServerMessage::PromptResult {
                card_id,
                op: Some(断り),
                ok: false,
                message: "確認はもうありません".to_string(),
            },
            ServerMessage::RewindOutcome {
                card_id,
                outcome: protocol::RewindOutcome {
                    ok: true,
                    message: "巻き戻しました".to_string(),
                    restored_text: None,
                    stopped_screen: None,
                },
                op: Some(巻き戻し),
            },
        ];
        let pending = PendingOps::default();
        for op in [渡せた, 断り, 巻き戻し] {
            registry.accept_op(account_id, card_id, op);
            pending.add(op);
        }
        let (events, receiver) = broadcast::channel::<AccountEvent>(4);
        for 結果 in &結果たち {
            assert!(registry.apply(&origin, 結果.clone()).await);
            流す(&events, account_id, 結果.clone());
        }
        for _ in 0..16 {
            流す(&events, account_id, ふだんの知らせ(card_id));
        }
        流す(&events, account_id, 番兵(card_id));
        let (outbound, mut sent) = mpsc::channel(64);
        let 控え = Arc::clone(&registry);
        let task = tokio::spawn(pump_events(
            account_id,
            receiver,
            outbound,
            pending.clone(),
            move |op| 控え.op_answer(account_id, op),
            Vec::new,
        ));

        let 届いた = 条件に合うまで(&mut sent, "番兵が届かない", 番兵である).await;
        for 結果 in &結果たち {
            assert_eq!(
                届いた.iter().filter(|message| *message == 結果).count(),
                1,
                "★取りこぼした結果を控えから引き直して送っていない: {結果:?}"
            );
        }
        assert!(
            pending.0.lock().expect("ロックが壊れていない").is_empty(),
            "引き直した番号を待ち続けている"
        );
        task.abort();
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn 届けた確認の答えと巻き戻しの結果は待ちから外れる() {
        let account_id = uuid::Uuid::new_v4();
        let card_id = CardId::new();
        let (確認, 巻き戻し) = (OpId::new(), OpId::new());
        let pending = PendingOps::default();
        pending.add(確認);
        pending.add(巻き戻し);
        let (events, receiver) = broadcast::channel::<AccountEvent>(8);
        流す(
            &events,
            account_id,
            ServerMessage::PromptResult {
                card_id,
                op: Some(確認),
                ok: true,
                message: String::new(),
            },
        );
        流す(
            &events,
            account_id,
            ServerMessage::RewindOutcome {
                card_id,
                outcome: protocol::RewindOutcome {
                    ok: false,
                    message: "止めました".to_string(),
                    restored_text: None,
                    stopped_screen: None,
                },
                op: Some(巻き戻し),
            },
        );
        流す(&events, account_id, 番兵(card_id));
        let (outbound, mut sent) = mpsc::channel(64);
        let task = tokio::spawn(pump_events(
            account_id,
            receiver,
            outbound,
            pending.clone(),
            |_| None,
            Vec::new,
        ));

        条件に合うまで(&mut sent, "番兵が届かない", 番兵である).await;
        assert!(
            pending.0.lock().expect("ロックが壊れていない").is_empty(),
            "★届けた結果の番号を待ち続けている（取りこぼすたびに同じ結果を送り直す）"
        );
        task.abort();
    }

    #[test]
    fn 確認の答えと巻き戻しの頼みは番号を持つ() {
        let card_id = CardId::new();
        let op = OpId::new();
        let 確認: ClientMessage = serde_json::from_value(serde_json::json!({
            "t": "answer_prompt",
            "card_id": card_id,
            "request_id": "r1",
            "answer": { "kind": "deny" },
            "op": op,
        }))
        .expect("読めること");
        let 巻き戻し: ClientMessage = serde_json::from_value(serde_json::json!({
            "t": "rewind",
            "card_id": card_id,
            "target": { "nth_from_latest": 1, "text_head": "先頭" },
            "action": "summarize_from",
            "op": op,
        }))
        .expect("読めること");
        assert_eq!(request_op(&確認), Some(op));
        assert_eq!(
            request_op(&巻き戻し),
            Some(op),
            "★巻き戻しの頼みを番号として控えていない（取りこぼした結果を引き直せない）"
        );
    }

    #[tokio::test]
    async fn 取りこぼした確認の消滅は一覧の送り直しで追いつく() {
        let (registry, path) = 立てた記録層().await;
        let origin = crate::registry::ReportOrigin::local();
        let account_id = origin.account_id;
        let card_id = CardId::new();
        let 確認 = protocol::PendingPrompt {
            request_id: "r1".to_string(),
            kind: protocol::PromptKind::Permission,
            tool_name: "Bash".to_string(),
            tool_input: serde_json::json!({}),
            suggestions: Vec::new(),
            permission_mode: None,
            requested_at: 1,
            agent_type: None,
            subagent: false,
            waiting: 0,
            notice: None,
        };
        let 消滅 = ServerMessage::Prompt {
            card_id,
            prompt: None,
        };
        for message in [
            ServerMessage::SessionUpsert {
                session: Box::new(試験用の姿(card_id)),
            },
            ServerMessage::Prompt {
                card_id,
                prompt: Some(確認),
            },
            消滅.clone(),
        ] {
            assert!(registry.apply(&origin, message).await);
        }
        let (events, receiver) = broadcast::channel::<AccountEvent>(4);
        流す(&events, account_id, 消滅.clone());
        for _ in 0..16 {
            流す(&events, account_id, ふだんの知らせ(card_id));
        }
        流す(&events, account_id, 番兵(card_id));
        let (outbound, mut sent) = mpsc::channel(64);
        let 一覧 = Arc::clone(&registry);
        let task = tokio::spawn(pump_events(
            account_id,
            receiver,
            outbound,
            PendingOps::default(),
            |_| None,
            move || 一覧.list(account_id),
        ));

        let 届いた = 条件に合うまで(
            &mut sent,
            "取りこぼした後に一覧を送り直していない",
            |message| matches!(message, ServerMessage::SessionUpsert { .. }),
        )
        .await;
        assert!(!届いた.contains(&消滅), "確認の消滅が配信に残っている");
        let Some(ServerMessage::SessionUpsert { session }) = 届いた.last() else {
            unreachable!();
        };
        assert_eq!(session.card_id, card_id);
        assert_eq!(session.pending_prompt, None);
        task.abort();
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn 取りこぼしが続いても読み切るまで一覧は1回だけでその時の姿を送る() {
        let account_id = uuid::Uuid::new_v4();
        let card_id = CardId::new();
        let 姿 = Arc::new(Mutex::new(試験用の姿(card_id)));
        let 引いた回数 = Arc::new(AtomicU64::new(0));
        let (events, receiver) = broadcast::channel::<AccountEvent>(4);
        for _ in 0..16 {
            流す(&events, account_id, ふだんの知らせ(card_id));
        }
        let (outbound, mut sent) = mpsc::channel(1);
        let task = tokio::spawn(pump_events(
            account_id,
            receiver,
            outbound,
            PendingOps::default(),
            |_| None,
            {
                let 姿 = Arc::clone(&姿);
                let 引いた回数 = Arc::clone(&引いた回数);
                move || {
                    引いた回数.fetch_add(1, Ordering::Relaxed);
                    vec![姿.lock().expect("ロックが壊れていない").clone()]
                }
            },
        ));

        let mut 届いた = Vec::new();
        for _ in 0..3 {
            届いた.push(次に届くもの(&mut sent, "知らせが届かない").await);
            for _ in 0..16 {
                流す(&events, account_id, ふだんの知らせ(card_id));
            }
        }
        姿.lock().expect("ロックが壊れていない").effort = Some("high".to_string());
        流す(&events, account_id, 番兵(card_id));
        届いた.extend(
            条件に合うまで(
                &mut sent,
                "取りこぼした後に一覧を送り直していない",
                |message| matches!(message, ServerMessage::SessionUpsert { .. }),
            )
            .await,
        );
        assert!(
            届いた.iter().any(番兵である),
            "★配信の列を読み切る前に一覧を送っている"
        );
        let Some(ServerMessage::SessionUpsert { session }) = 届いた.last() else {
            unreachable!();
        };
        assert_eq!(
            session.effort.as_deref(),
            Some("high"),
            "★先に読んだ古い姿を後から送っている"
        );

        流す(&events, account_id, 番兵(card_id));
        届いた.extend(条件に合うまで(&mut sent, "番兵が届かない", 番兵である).await);
        assert_eq!(一覧の数(&届いた), 1, "★一覧を2回以上送っている");
        assert_eq!(
            引いた回数.load(Ordering::Relaxed),
            2,
            "★取りこぼしのたびに一覧を引いている（始まりの1回と送り直しの1回だけ）"
        );
        task.abort();
    }

    #[tokio::test]
    async fn 取りこぼした中で外されたカードは_外した知らせを送り直す() {
        let account_id = uuid::Uuid::new_v4();
        let (残る, 最初から, 後から) = (CardId::new(), CardId::new(), CardId::new());
        let 姿 = Arc::new(Mutex::new(vec![試験用の姿(残る), 試験用の姿(最初から)]));
        let (events, receiver) = broadcast::channel::<AccountEvent>(4);
        let (outbound, mut sent) = mpsc::channel(64);
        let task = tokio::spawn(pump_events(
            account_id,
            receiver,
            outbound,
            PendingOps::default(),
            |_| None,
            {
                let 姿 = Arc::clone(&姿);
                move || 姿.lock().expect("ロックが壊れていない").clone()
            },
        ));
        流す(
            &events,
            account_id,
            ServerMessage::SessionUpsert {
                session: Box::new(試験用の姿(後から)),
            },
        );
        流す(&events, account_id, 番兵(残る));
        条件に合うまで(&mut sent, "番兵が届かない", 番兵である).await;

        姿.lock().expect("ロックが壊れていない").truncate(1);
        for card_id in [最初から, 後から] {
            流す(
                &events,
                account_id,
                ServerMessage::SessionRemoved { card_id },
            );
        }
        for _ in 0..16 {
            流す(&events, account_id, ふだんの知らせ(残る));
        }
        流す(&events, account_id, 番兵(残る));
        let 届いた = 条件に合うまで(
            &mut sent,
            "取りこぼした後に一覧を送り直していない",
            |message| matches!(message, ServerMessage::SessionUpsert { .. }),
        )
        .await;
        for card_id in [最初から, 後から] {
            assert!(
                届いた.contains(&ServerMessage::SessionRemoved { card_id }),
                "★取りこぼした中で外したカードが画面に残る"
            );
        }
        task.abort();
    }

    #[tokio::test]
    async fn 取りこぼしが無ければ一覧は送らない() {
        let account_id = uuid::Uuid::new_v4();
        let card_id = CardId::new();
        let (events, receiver) = broadcast::channel::<AccountEvent>(8);
        let (outbound, mut sent) = mpsc::channel(64);
        let 姿 = 試験用の姿(card_id);
        let task = tokio::spawn(pump_events(
            account_id,
            receiver,
            outbound,
            PendingOps::default(),
            |_| None,
            move || vec![姿.clone()],
        ));
        let mut 届いた = Vec::new();
        for _ in 0..3 {
            流す(&events, account_id, ふだんの知らせ(card_id));
            流す(&events, account_id, 番兵(card_id));
            届いた.extend(条件に合うまで(&mut sent, "番兵が届かない", 番兵である).await);
        }
        assert_eq!(届いた.len(), 6, "★流した知らせの他に何かを送っている");
        assert_eq!(
            一覧の数(&届いた),
            0,
            "★取りこぼしが無いのに一覧を送っている"
        );
        task.abort();
    }

    fn 試験用のノード(id: &str) -> protocol::TreeNode {
        protocol::TreeNode {
            id: protocol::NodeId(id.to_string()),
            parent: None,
            node: protocol::Node::AssistantText {
                text: id.to_string(),
                error: false,
            },
            ts: 1,
            branch: 0,
        }
    }

    fn 記録へ積む(record: &SessionRecord, nodes: Vec<protocol::TreeNode>) {
        record.append_window(&nodes);
        record.fanout(&ServerMessage::TranscriptAppend {
            card_id: record.card_id,
            nodes,
            snapshot: None,
            more: None,
        });
    }

    #[tokio::test]
    async fn 取りこぼした後の写し直しには写しの印が付く() {
        let card_id = CardId::new();
        let record = 試験用の記録(card_id);
        記録へ積む(&record, vec![控えの記録("n0")]);
        let (_snapshot, receiver) = record.subscribe_transcript(RecordsView::Screen);
        let (outbound, mut sent) = mpsc::channel(64);
        let task = tokio::spawn(pump_transcript(
            Arc::clone(&record),
            RecordsView::Screen,
            record.resets(),
            receiver,
            outbound,
        ));

        let 深さ = crate::registry::TRANSCRIPT_QUEUE_MESSAGES;
        for i in 0..(深さ + 8) {
            記録へ積む(&record, vec![試験用のノード(&format!("n{i}"))]);
        }

        let message = tokio::time::timeout(Duration::from_secs(10), sent.recv())
            .await
            .expect("取りこぼしの写し直しが届かない")
            .expect("送り口が閉じていない");
        let Message::Text(text) = message else {
            panic!("文字の便ではない");
        };
        let message: ServerMessage = serde_json::from_str(text.as_str()).expect("読めること");
        match message {
            ServerMessage::TranscriptAppend {
                snapshot, nodes, ..
            } => {
                assert_eq!(snapshot, Some(true), "取りこぼしの写しに印が付いていない");
                assert!(!nodes.is_empty(), "写しが空");
                if let Some(node) = nodes.iter().find(|node| node.id.0 == "n0") {
                    assert!(中身(node).is_null(), "送り直しで中身が落ちていない");
                }
            }
            other => panic!("写し直しではない便が先に届いた: {other:?}"),
        }
        task.abort();
    }

    #[tokio::test]
    async fn 取りこぼした中に作り直しがあれば作り直しから送り直す() {
        let card_id = CardId::new();
        let record = 試験用の記録(card_id);
        記録へ積む(&record, vec![試験用のノード("消える行")]);
        let resets = record.resets();
        let (_snapshot, receiver) = record.subscribe_transcript(RecordsView::Screen);
        // 送り手がまだ読んでいない間に、作り直しと、待ち行列を超える追記が続く
        record.clear_window();
        record.fanout(&ServerMessage::TranscriptReset {
            card_id,
            history_through_ms: Some(1),
        });
        for i in 0..(crate::registry::TRANSCRIPT_QUEUE_MESSAGES + 8) {
            記録へ積む(&record, vec![試験用のノード(&format!("n{i}"))]);
        }
        let (outbound, mut sent) = mpsc::channel(64);
        let task = tokio::spawn(pump_transcript(
            Arc::clone(&record),
            RecordsView::Screen,
            resets,
            receiver,
            outbound,
        ));

        assert!(
            matches!(
                次の便(&mut sent).await,
                ServerMessage::TranscriptReset { .. }
            ),
            "消えた行が画面に残る"
        );
        let ServerMessage::TranscriptAppend {
            nodes, snapshot, ..
        } = 次の便(&mut sent).await
        else {
            panic!("写しが届かない");
        };
        assert_eq!(snapshot, Some(true));
        assert!(nodes.iter().all(|node| node.id.0 != "消える行"));

        // 送り直した後は、古い便を挟まずに続きへ戻る
        記録へ積む(&record, vec![試験用のノード("続き")]);
        let ServerMessage::TranscriptAppend {
            nodes, snapshot, ..
        } = 次の便(&mut sent).await
        else {
            panic!("続きが届かない");
        };
        assert_eq!(snapshot, None);
        assert_eq!(nodes[0].id.0, "続き");
        task.abort();
    }

    fn 大きいノード(id: &str) -> protocol::TreeNode {
        let mut node = 試験用のノード(id);
        node.node = protocol::Node::AssistantText {
            text: "x".repeat(200 * 1024),
            error: false,
        };
        node
    }

    fn 控えの記録(id: &str) -> protocol::TreeNode {
        let mut node = 試験用のノード(id);
        node.node = protocol::Node::Unknown {
            record_type: "api-request-blob".to_string(),
            raw: serde_json::json!({ "body": "中身" }),
        };
        node
    }

    fn 読む(message: Message) -> ServerMessage {
        let Message::Text(text) = message else {
            panic!("文字の便ではない");
        };
        serde_json::from_str(text.as_str()).expect("読めること")
    }

    async fn 次の便(sent: &mut mpsc::Receiver<Message>) -> ServerMessage {
        let message = tokio::time::timeout(Duration::from_secs(10), sent.recv())
            .await
            .expect("便が届かない")
            .expect("送り口が閉じていない");
        読む(message)
    }

    fn 中身(node: &protocol::TreeNode) -> &serde_json::Value {
        match &node.node {
            protocol::Node::Unknown { raw, .. } => raw,
            other => panic!("記録ではない: {other:?}"),
        }
    }

    /// 窓いっぱいの大きい履歴を持つ記録と、購読を始めた送り手。待ち行列は1通ぶんで、
    /// 読み出さない限り送り手は先へ進めない。
    fn 大きい履歴を送り始める() -> (Arc<SessionRecord>, mpsc::Receiver<Message>, JoinHandle<()>) {
        履歴を送り始める(mpsc::channel(1).0)
    }

    fn 履歴を送り始める(
        outbound: mpsc::Sender<Message>,
    ) -> (Arc<SessionRecord>, mpsc::Receiver<Message>, JoinHandle<()>) {
        let record = 試験用の記録(CardId::new());
        記録へ積む(
            &record,
            (0..12).map(|i| 大きいノード(&format!("big{i}"))).collect(),
        );
        let (snapshot, receiver) = record.subscribe_transcript(RecordsView::Screen);
        let (history, sent) = mpsc::channel(1);
        let task = tokio::spawn(feed_transcript(
            Arc::clone(&record),
            RecordsView::Screen,
            record.resets(),
            Some(1),
            snapshot,
            receiver,
            outbound,
            history,
        ));
        (record, sent, task)
    }

    #[tokio::test]
    async fn 履歴は先に積まれた一覧の便が捌けるまで始まらない() {
        let (outbound, mut waiting) = mpsc::channel(8);
        for text in ["一覧1", "一覧2"] {
            outbound.send(Message::text(text)).await.expect("積める");
        }
        let (_record, mut sent, task) = 履歴を送り始める(outbound.clone());
        for _ in 0..2 {
            assert!(
                tokio::time::timeout(Duration::from_millis(200), sent.recv())
                    .await
                    .is_err(),
                "一覧が残っているのに履歴が始まった"
            );
            waiting.recv().await.expect("一覧が届く");
        }
        assert!(matches!(
            次の便(&mut sent).await,
            ServerMessage::TranscriptReset { .. }
        ));
        // 待つために取った空きは返す
        outbound.try_send(Message::text("次")).expect("積める");
        task.abort();
    }

    #[tokio::test]
    async fn 写しは作り直しの後に分けて届き続きの追記は追い越さない() {
        let (record, mut sent, task) = 大きい履歴を送り始める();
        assert!(matches!(
            次の便(&mut sent).await,
            ServerMessage::TranscriptReset { .. }
        ));
        // 写しを送り終える前に続きが届く
        記録へ積む(&record, vec![試験用のノード("live")]);

        let mut ids = Vec::new();
        let mut parts = 0;
        loop {
            let ServerMessage::TranscriptAppend {
                nodes,
                snapshot,
                more,
                ..
            } = 次の便(&mut sent).await
            else {
                panic!("追記ではない");
            };
            assert_eq!(snapshot, Some(true), "写しより先に続きが着いた");
            parts += 1;
            ids.extend(nodes.into_iter().map(|node| node.id.0));
            if more.is_none() {
                break;
            }
        }
        assert!(parts > 1, "分かれていない");
        let 並び: Vec<String> = (0..12).map(|i| format!("big{i}")).collect();
        assert_eq!(ids, 並び);
        let ServerMessage::TranscriptAppend {
            nodes, snapshot, ..
        } = 次の便(&mut sent).await
        else {
            panic!("続きが届かない");
        };
        assert_eq!(snapshot, None);
        assert_eq!(nodes[0].id.0, "live");
        task.abort();
    }

    #[tokio::test]
    async fn 購読をやめると写しの残りは送られない() {
        let (record, mut sent, task) = 大きい履歴を送り始める();
        次の便(&mut sent).await;
        次の便(&mut sent).await;

        let mut transcripts = HashMap::from([(record.card_id, task)]);
        stop_transcript(&mut transcripts, record.card_id).await;

        // 止まる前に待ち行列へ入っていたぶん（1通）の後は、送り口が閉じる
        let mut 残り = 0;
        while let Ok(Some(_)) = tokio::time::timeout(Duration::from_secs(10), sent.recv()).await {
            残り += 1;
        }
        assert!(sent.is_closed(), "送り手が止まっていない");
        assert!(残り <= 1, "やめた後に {残り} 通届いた");
    }

    #[tokio::test]
    async fn 履歴が並んでいてもほかの便は1通待つだけで出る() {
        let (outbound, outbound_rx) = mpsc::channel(8);
        let (history, history_rx) = mpsc::channel(8);
        for text in ["履歴1", "履歴2", "履歴3"] {
            history.send(Message::text(text)).await.expect("積める");
        }
        for text in ["知らせ1", "知らせ2"] {
            outbound.send(Message::text(text)).await.expect("積める");
        }
        drop((outbound, history));

        let written = Arc::new(Mutex::new(Vec::new()));
        let sink = Box::pin(futures_util::sink::unfold(
            Arc::clone(&written),
            |written, message: Message| async move {
                if let Message::Text(text) = &message {
                    written
                        .lock()
                        .expect("ロックが壊れていない")
                        .push(text.to_string());
                }
                Ok::<_, std::convert::Infallible>(written)
            },
        ));
        write_queues(sink, outbound_rx, history_rx).await;

        assert_eq!(
            *written.lock().expect("ロックが壊れていない"),
            ["知らせ1", "履歴1", "知らせ2", "履歴2", "履歴3"]
        );
    }

    #[tokio::test]
    async fn 画面には捨てる記録の中身を送らず中身を読む相手にはそのまま送る() {
        let record = 試験用の記録(CardId::new());
        記録へ積む(&record, vec![控えの記録("r0")]);
        for (view, 空か) in [(RecordsView::Screen, true), (RecordsView::Full, false)] {
            let (snapshot, mut receiver) = record.subscribe_transcript(view);
            assert_eq!(中身(&snapshot[0]).is_null(), 空か, "写し {view:?}");

            記録へ積む(&record, vec![控えの記録("r1")]);
            let ServerMessage::TranscriptAppend { nodes, .. } =
                serde_json::from_str(&receiver.recv().await.expect("配られる")).expect("読める")
            else {
                panic!("追記ではない");
            };
            assert_eq!(中身(&nodes[0]).is_null(), 空か, "配信 {view:?}");
        }
    }
}
