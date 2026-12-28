//! アカウント分離の総当たり（セルフホスト化設計§8-6、テスト計画フェーズ5 の1項目目）。
//!
//! # 何を確かめるのか
//!
//! 設計§8-6 は enforcement を効かせる場所を表で列挙している。**1経路でも漏れると
//! テナント分離が絵に描いた餅になる**ので、ここでは表の全行を**越境する側から**叩き、
//! 全部が失敗することを見る。
//!
//! | 表の行 | ここでの叩き方 |
//! |---|---|
//! | REST 全エンドポイント | 他人のカードの一覧・履歴を要求する／**他人の枠を一覧・削除し、他人の PC へ枠を作る** |
//! | WS 購読 | `SubTranscript` / `SubPty` を他人のカードへ出す |
//! | WS 操作 | `Kill` / `Archive` / `SetModel` / `SetEffort` / **`AnswerPrompt`** / **`Rewind`** / `SetPermissionMode` / `SendInput` / `CancelInput` / `Resize` / `PtyFlow` / **`SetNickname`** / **`BranchSession`** / 生の入力 / `Spawn`（他人の PC 宛て）を出す |
//! | **カードIDを運ばない口** | **他人の CLI セッションを名指しして `RecallSession` を出す**（名前付け設計§11-4）。`target_card` の門が効かないので、記録を引くところで絞れていないと素通りする |
//! | **カードIDを運ばない口（3件目）** | **使用上限**（status設計「保管」）。PC に属する値なので `card_id` を運ばず、`target_card` も `owned()` も効かない。**鍵の `account_id` で絞れていないと、他人の PC の使用率が読める** |
//! | **カードIDを運ばない口（4件目）** | **PC の在否の便**（`AgentPresence`）。`card_id` を運ばず、購読で絞る道も無い。**配るときにアカウントで絞れていないと、他人の PC が繋がった・切れたが分かる** |
//! | **過去のセッションの一覧** | `GET /api/sessions/past` に他人のぶんが混ざらない |
//! | A2S | 自分の接続から**他人の card_id** を報告する |
//! | 別の PC のログを引く口 | 他人の PC を宛先に `GET /api/hosts/{id}/logs` する（ログ設計§13-1） |
//! | ファイルの窓読み | 他人の PC を宛先に `GET /api/hosts/{id}/file?as=range` する（ファイル閲覧の上限 設計§12-2） |
//! | **ファイルの作成・改名・削除・移動** | 他人の PC を宛先に `POST /api/hosts/{id}/entry`・`…/entry/rename`・`…/entry/move`・`DELETE …/entry` する（`フォルダとファイルを追加できるようにしてほしい` 設計§5-2・追記 2026-12-01、移動は 2026-12-03）。親は**自分の根の内側**を指定して、根の判定で先に落ちないようにする |
//! | ブラウザのログの受け口 | 他人の card_id を名乗って `POST /api/client-logs` する（ログ設計§12-5） |
//! | CLI の札（CLI設計§5-2・§5-3） | `cli` の札で REST と `/ws` を通し、見えるのは自分のカードだけ／他人のカードは名指しでも知らないカードと同じ言葉／`agent` の札・失効した札・用途違いの札は通らない／**札が通らないとき Cookie へ落ちない** |
//!
//! Valkey の行（チャネル名の acct スコープ）はフェーズ6 側で消化する。
//!
//! # 「断られた」だけでは足りない
//!
//! 断られても**中身が変わっていたら**意味が無いので、越境を試した後に必ず
//! 「相手のカードが無傷か」を確かめる。逆に、正当な側（自分のカード）では同じ操作が
//! 通ることも見る——全部断っているだけの実装でも通ってしまうため。

#![allow(non_snake_case)]

mod common;

use futures_util::{SinkExt as _, StreamExt as _};
use protocol::{
    AnnotationTarget, CardId, SessionMeta, SessionStatus,
    a2s::AgentMessage,
    ws::{ClientMessage, ServerMessage},
};
use sea_orm::DatabaseConnection;
use server_core::{
    client_logs::ClientLogSink,
    db::pairing,
    gateway::SessionHostHub,
    registry::{NoticeLimits, ReportOrigin, SessionRegistry},
};
use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio_tungstenite::tungstenite;
use uuid::Uuid;

const WINDOW: usize = 200;
const TIMEOUT: Duration = Duration::from_secs(10);
const PASSWORD: &str = "つよいあいことば";

/// 1アカウントぶんの持ち物。
struct Tenant {
    name: &'static str,
    account_id: Uuid,
    card_id: CardId,
}

/// アカウント分離を試すための一式（サーバ1つ・アカウント2つ）。
struct Arena {
    addr: SocketAddr,
    db: DatabaseConnection,
    registry: Arc<SessionRegistry>,
    /// 繋がっている PC の集まり。失効を接続中へ効かせる確認に要る
    hub: Arc<SessionHostHub>,
    /// ブラウザのログの行き先。**ファイルではなく手元へ溜める**——
    /// 見たいのは「何が書かれたか」であって、書き出しの経路ではない
    logs: Arc<記録>,
    task: tokio::task::JoinHandle<()>,
}

/// 受け取った行を溜めるだけの行き先。
#[derive(Default)]
struct 記録 {
    lines: Mutex<Vec<protocol::client_log::ClientLogEntry>>,
}

impl ClientLogSink for 記録 {
    fn write(
        &self,
        _anon: bool,
        entries: &[protocol::client_log::ClientLogEntry],
        _drops: protocol::client_log::ClientLogDrops,
    ) {
        self.lines
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .extend_from_slice(entries);
    }
}

impl Drop for Arena {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Arena {
    async fn start(db: DatabaseConnection) -> Self {
        let config = Arc::new(server_core::config::ServerConfig::default());
        let registry = SessionRegistry::load(db.clone(), WINDOW, None, NoticeLimits::default())
            .await
            .expect("記録層を立てられること");
        let auth = server_core::auth::AuthContext::server(db.clone(), &config);
        let hub = SessionHostHub::new(db.clone(), Arc::clone(&registry));
        let agent: Arc<dyn server_core::session_host::SessionHost> = Arc::new(
            server_core::gateway::RemoteSessionHost::new(Arc::clone(&hub)),
        );
        let logs = Arc::new(記録::default());
        let ws_state =
            server_core::ws::AppState::new(agent, Arc::clone(&registry), Arc::clone(&config))
                .with_client_logs(Arc::clone(&logs) as Arc<dyn ClientLogSink>);

        let router = server_core::auth::with_sessions(
            server_core::routes(ws_state, Arc::clone(&auth))
                .merge(server_core::gateway::agent_routes(Arc::clone(&hub))),
            &auth,
        );

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("空きポートで待ち受けられること");
        let addr = listener.local_addr().expect("待ち受け先を取れること");
        let task = tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });

        Self {
            addr,
            db,
            registry,
            hub,
            logs,
            task,
        }
    }

    /// アカウントを1つ用意し、その PC を繋いでカードを1枚作る。
    async fn tenant(&self, name: &'static str) -> (Tenant, common::SessionHostSocket) {
        let account_id = pairing::ensure_account(&self.db, name)
            .await
            .expect("アカウントを用意できること");
        // 画面から入れるようにパスワードも付ける（`/setup` は1人目しか通らない）
        set_password(&self.db, account_id).await;
        let token = pairing::issue_token(&self.db, account_id, "テスト", pairing::TokenKind::Agent)
            .await
            .expect("トークンを発行できること");

        let mut socket = common::connect_agent_as(self.addr, &token, name).await;
        // 名乗りの応答（`Hello`）を先に受け取っておく。**残しておくと、後で
        // 「最初に届く指示」を見るときにこれが出てきて、検査が空振りする**
        socket
            .wait_for("名乗りの応答", |message| {
                matches!(message, protocol::a2s::ServerToAgent::Hello { .. })
            })
            .await;

        let card_id = CardId::new();
        socket
            .send(&AgentMessage::SessionUpsert {
                session: Box::new(common::meta(card_id)),
            })
            .await;
        self.wait_for_listed(account_id, 1).await;

        (
            Tenant {
                name,
                account_id,
                card_id,
            },
            socket,
        )
    }

    /// そのアカウントの一覧が指定の枚数になるまで待つ。
    async fn wait_for_listed(&self, account_id: Uuid, count: usize) -> Vec<SessionMeta> {
        let deadline = tokio::time::Instant::now() + TIMEOUT;
        loop {
            let listed = self.registry.list(account_id);
            if listed.len() == count {
                return listed;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "{TIMEOUT:?} 以内に一覧が {count} 枚になりませんでした（実際 {} 枚）",
                listed.len()
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// ログイン済みのブラウザを1つ作る。
    async fn browser(&self, tenant: &Tenant) -> Browser {
        let addr = self.addr;
        let body = serde_json::json!({ "name": tenant.name, "password": PASSWORD }).to_string();
        let response = tokio::task::spawn_blocking(move || {
            testkit::request(addr, "POST", "/api/login", Some(&body), None)
        })
        .await
        .expect("HTTPスレッドが落ちないこと")
        .expect("応答を読めること");
        assert_eq!(response.status, 200, "ログインできない: {}", response.body);
        let cookie = response.cookie.expect("入館証が出ること");

        // `/ws` も REST と同じ Cookie で認証する（設計§8-2）
        let request = tungstenite::http::Request::builder()
            .uri(format!("ws://{addr}/ws"))
            .header("Host", addr.to_string())
            .header("Connection", "Upgrade")
            .header("Upgrade", "websocket")
            .header("Sec-WebSocket-Version", "13")
            .header(
                "Sec-WebSocket-Key",
                tungstenite::handshake::client::generate_key(),
            )
            .header("Cookie", cookie.clone())
            .body(())
            .expect("要求を組み立てられること");
        let (socket, _) = tokio_tungstenite::connect_async(request)
            .await
            .expect("ブラウザとして繋げること");

        Browser {
            addr,
            cookie,
            socket,
        }
    }
}

/// パスワードを持たせる（`pair-token` が作った行はログインできない。§20 読み替え3）。
async fn set_password(db: &DatabaseConnection, account_id: Uuid) {
    use sea_orm::{ColumnTrait as _, EntityTrait as _, QueryFilter as _};
    let hash = tokio::task::spawn_blocking(password_hash)
        .await
        .expect("スレッドが落ちないこと");
    server_core::db::entity::accounts::Entity::update_many()
        .col_expr(
            server_core::db::entity::accounts::Column::PasswordHash,
            sea_orm::sea_query::Expr::value(hash),
        )
        .filter(server_core::db::entity::accounts::Column::Id.eq(account_id))
        .exec(db)
        .await
        .expect("パスワードを付けられること");
}

/// `/api/setup` を通さずにハッシュを作る。**同じ道具（argon2id）を通す**ことが要点で、
/// 別の作り方をすると照合が通らない。
fn password_hash() -> String {
    // `server_core::auth` は生成関数を公開していない（外から作らせるものではない）。
    // ここでは `/setup` の代わりに DB を直接埋めるので、同じ crate を使って作る
    password_auth::generate_hash(PASSWORD)
}

/// ブラウザの役。REST と WS の両方を1つの入館証で使う。
struct Browser {
    addr: SocketAddr,
    cookie: String,
    socket: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
}

impl Browser {
    async fn get(&self, path: &str) -> (u16, String) {
        let (addr, path, cookie) = (self.addr, path.to_string(), self.cookie.clone());
        let response = tokio::task::spawn_blocking(move || {
            testkit::request(addr, "GET", &path, None, Some(&cookie))
        })
        .await
        .expect("HTTPスレッドが落ちないこと")
        .expect("応答を読めること");
        (response.status, response.body)
    }

    /// `GET` 以外も叩く（枠の追加・削除）。入館証の載せ方は同じ。
    async fn request(&self, method: &str, path: &str, body: Option<&str>) -> (u16, String) {
        let (addr, method, path) = (self.addr, method.to_string(), path.to_string());
        let (body, cookie) = (body.map(str::to_string), self.cookie.clone());
        let response = tokio::task::spawn_blocking(move || {
            testkit::request(addr, &method, &path, body.as_deref(), Some(&cookie))
        })
        .await
        .expect("HTTPスレッドが落ちないこと")
        .expect("応答を読めること");
        (response.status, response.body)
    }

    async fn send(&mut self, message: &ClientMessage) {
        let text = serde_json::to_string(message).expect("組み立てられること");
        self.socket
            .send(tungstenite::Message::text(text))
            .await
            .expect("送れること");
    }

    async fn send_bytes(&mut self, bytes: Vec<u8>) {
        self.socket
            .send(tungstenite::Message::Binary(bytes.into()))
            .await
            .expect("送れること");
    }

    /// 条件に合う知らせが来るまで受け取り続ける。
    async fn wait_for(
        &mut self,
        what: &str,
        matches: impl Fn(&ServerMessage) -> bool,
    ) -> ServerMessage {
        let deadline = tokio::time::Instant::now() + TIMEOUT;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let next = tokio::time::timeout(remaining, self.socket.next())
                .await
                .unwrap_or_else(|_| panic!("{TIMEOUT:?} 以内に {what} が届きませんでした"));
            match next {
                Some(Ok(tungstenite::Message::Text(text))) => {
                    if let Ok(message) = serde_json::from_str::<ServerMessage>(&text)
                        && matches(&message)
                    {
                        return message;
                    }
                }
                Some(Ok(_)) => continue,
                other => panic!("{what} を待っている間に切れました: {other:?}"),
            }
        }
    }

    /// 断られたことを確かめる。
    async fn expect_refused(&mut self, message: ClientMessage, what: &str) {
        self.send(&message).await;
        let refused = self
            .wait_for(what, |message| {
                matches!(
                    message,
                    ServerMessage::Error { .. } | ServerMessage::RewindOutcome { .. }
                )
            })
            .await;
        let message = match refused {
            ServerMessage::Error { message, .. } => message,
            ServerMessage::RewindOutcome { outcome, op, .. } => {
                assert!(!outcome.ok, "巻き戻しの断りが成功になっている: {what}");
                assert!(op.is_some(), "断りは頼んだ画面の印を持って返る: {what}");
                outcome.message
            }
            _ => unreachable!(),
        };
        // **他人のカードと知らないカードを呼び分けない**（IDの総当たりで存在を
        // 調べられないように）
        assert_eq!(
            message, "セッションが見つかりません",
            "断り方が他人のカードだと分かる形になっている: {what}"
        );
    }
}

#[tokio::test]
async fn 他人のカードは一覧にも履歴にも出ない() {
    for backend in common::backends("tenancy-read").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;
        let browser = arena.browser(&mine).await;

        // REST の一覧：自分のカードだけ
        let (status, body) = browser.get("/api/sessions").await;
        assert_eq!(status, 200);
        let listed: Vec<SessionMeta> = serde_json::from_str(&body).expect("読めること");
        assert_eq!(listed.len(), 1, "[{}] 実際: {body}", backend.name);
        assert_eq!(listed[0].card_id, mine.card_id);

        // REST の履歴：自分のは読めて、他人のは「無い」
        let (status, _) = browser
            .get(&format!("/api/sessions/{}/transcript", mine.card_id))
            .await;
        assert_eq!(status, 200, "[{}] 自分の履歴が読めない", backend.name);

        let (status, _) = browser
            .get(&format!("/api/sessions/{}/transcript", theirs.card_id))
            .await;
        assert_eq!(status, 404, "[{}] 他人の履歴が読めてしまった", backend.name);

        for card_id in [mine.card_id, theirs.card_id] {
            seed_subagent(&backend.db, card_id).await;
        }
        for tail in ["subagents", "subagents/agent:a1"] {
            let (status, body) = browser
                .get(&format!("/api/sessions/{}/{tail}", mine.card_id))
                .await;
            assert_eq!(status, 200, "[{}] {tail} が読めない", backend.name);
            assert!(body.contains("agent:a1"), "[{}] 実際: {body}", backend.name);

            let (status, body) = browser
                .get(&format!("/api/sessions/{}/{tail}", theirs.card_id))
                .await;
            assert_eq!(status, 404, "[{}] 他人の {tail} が読めた", backend.name);
            assert!(
                !body.contains("agent:a1"),
                "[{}] 実際: {body}",
                backend.name
            );

            let (status, _) = browser
                .get(&format!("/api/sessions/{}/{tail}", CardId::new()))
                .await;
            assert_eq!(status, 404, "[{}] 無いカードの {tail}", backend.name);
        }
        let (status, _) = browser
            .get(&format!(
                "/api/sessions/{}/subagents/agent:none",
                mine.card_id
            ))
            .await;
        assert_eq!(status, 404, "[{}] 無い相手", backend.name);

        backend.finish().await;
    }
}

async fn seed_subagent(db: &DatabaseConnection, card_id: CardId) {
    let row = protocol::TreeNode {
        id: protocol::NodeId("agent:a1".to_string()),
        parent: None,
        node: protocol::Node::Subagent {
            agent_type: "Explore".to_string(),
            spawn_depth: 1,
            progress: None,
        },
        ts: 0,
        branch: 0,
    };
    let mut next = server_core::db::transcript::next_seq(db, card_id)
        .await
        .expect("番号を引けること");
    server_core::db::transcript::append(db, card_id, &[row], &mut next)
        .await
        .expect("入れられること");
}

#[tokio::test]
async fn 他人のカードへの購読と操作は全部断られる() {
    for backend in common::backends("tenancy-ws").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, mut their_agent) = arena.tenant("よそのひと").await;
        let mut browser = arena.browser(&mine).await;

        let card_id = theirs.card_id;
        // **§8-6 の表を総当たりする。** 1つでも漏れると分離が成立しない
        let crossings = [
            ("履歴の購読", ClientMessage::SubTranscript { card_id }),
            (
                "端末の購読",
                ClientMessage::SubPty {
                    card_id,
                    cols: 80,
                    rows: 24,
                },
            ),
            (
                "権限モードの切替",
                ClientMessage::SetPermissionMode {
                    card_id,
                    mode: protocol::PermissionMode::new("bypassPermissions"),
                },
            ),
            (
                "モデルの切替",
                ClientMessage::SetModel {
                    card_id,
                    model: protocol::ModelId::new("opus"),
                },
            ),
            (
                "エフォートの切替",
                ClientMessage::SetEffort {
                    card_id,
                    level: "max".to_string(),
                },
            ),
            // 確認への答えは**他人の PC の確認を許可・拒否できる**口。越えられると、他人の
            // claude に権限を与えられる（操作の強化 設計§2-3）
            (
                "確認への答え",
                ClientMessage::AnswerPrompt {
                    card_id,
                    request_id: "x".to_string(),
                    answer: protocol::PromptAnswer::Allow { suggestion: None },
                    op: None,
                },
            ),
            // 巻き戻しは**他人のセッションの会話・コードを巻き戻せる**口（操作の強化 設計§4-4）
            (
                "巻き戻し",
                ClientMessage::Rewind {
                    card_id,
                    target: protocol::RewindTarget {
                        nth_from_latest: 0,
                        text_head: "こっそり".to_string(),
                        same_text_after: None,
                    },
                    action: protocol::RewindAction::RestoreBoth,
                    op: Some(protocol::ws::OpId::new()),
                },
            ),
            (
                "指示の送信",
                ClientMessage::SendInput {
                    card_id,
                    text: "こっそり".to_string(),
                    attachments: Vec::new(),
                    attachments_at: Vec::new(),
                    op: Some(protocol::ws::OpId::new()),
                },
            ),
            (
                "指示の取り消し",
                ClientMessage::CancelInput {
                    card_id,
                    op: protocol::ws::OpId::new(),
                },
            ),
            ("終了", ClientMessage::Kill { card_id, op: None }),
            ("一覧から外す", ClientMessage::Archive { card_id }),
            (
                "大きさの変更",
                ClientMessage::Resize {
                    card_id,
                    cols: 1,
                    rows: 1,
                },
            ),
            (
                "フロー制御",
                ClientMessage::PtyFlow {
                    card_id,
                    state: protocol::ws::FlowState::Pause,
                },
            ),
            ("購読の取り下げ", ClientMessage::UnsubTranscript { card_id }),
            ("端末の取り下げ", ClientMessage::UnsubPty { card_id }),
            // 起こし直しは**他人の PC で本物の claude を起動させる**操作なので、
            // 越えられると被害がいちばん大きい
            (
                "起こし直し",
                ClientMessage::ReviveSession { card_id, op: None },
            ),
            // 名前を付ける口（名前付け設計§11-4）。**書き込みなので越えられると
            // 他人のカードの見た目を変えられる**
            (
                "名前を付ける",
                ClientMessage::SetNickname {
                    card_id,
                    nickname: Some("勝手に付けた名前".to_string()),
                },
            ),
            // 枝分かれ（ブランチ設計§3-2）。**他人のカードで本物の claude を
            // 2本立てる**操作なので、起こし直しと同じ重さがある
            ("枝分かれ", ClientMessage::BranchSession { card_id }),
        ];
        for (what, message) in crossings {
            browser.expect_refused(message, what).await;
        }

        // 生のキー入力は**黙って捨てる**（打鍵ごとに来るので断り続けると画面が埋まる）。
        // 捨てていることは「相手の PC へ何も届かない」で確かめる
        browser
            .send_bytes(protocol::frame::encode(
                protocol::frame::FrameKind::PtyInput,
                card_id,
                b"rm -rf /\r",
            ))
            .await;

        // 断られたあとも相手のカードは無傷
        let listed = arena.wait_for_listed(theirs.account_id, 1).await;
        assert_eq!(listed[0].card_id, card_id, "[{}]", backend.name);
        assert_eq!(
            listed[0].status,
            SessionStatus::Working,
            "[{}]",
            backend.name
        );

        // **相手の PC には指示が1つも届いていない。** 「何も来ないこと」は待ち時間の
        // 長さでしか言えないので、相手が自分で1つ報告し、その**応答（ack）が
        // 次に届く**ことで確かめる——間に横取りした指示があれば、そちらが先に来る
        their_agent
            .send(&AgentMessage::TranscriptReset {
                batch_id: protocol::a2s::BatchId(1),
                card_id,
            })
            .await;
        let next = their_agent.wait_for("最初に届く指示", |_| true).await;
        assert!(
            matches!(
                next,
                protocol::a2s::ServerToAgent::BatchAck { batch_id } if batch_id == protocol::a2s::BatchId(1)
            ),
            "[{}] 横取りした指示が相手の PC へ届いている: {next:?}",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 番号付きの頼みは持ち主の門を通したものだけを控え答えを引き直せる() {
    // 寝ているカードばかりなのに、メモリ不足でセッションを起こせない 実装レビュー第7回 Astra 3・4。
    // 番号付きの頼みは、受け付けた時点で記録層へ控え、その答えを配信の取りこぼし・カードの
    // 有無と切り離して引き直せるようにした。**控えるのは持ち主の門を通した頼みだけ**——他人の
    // カードへの頼みの答えを、頼んだ他人が引けてはいけない
    use protocol::{
        a2s::{KillOutcome, ServerToAgent},
        ws::OpId,
    };
    for backend in common::backends("tenancy-op-ledger").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, mut mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;
        let mut my_browser = arena.browser(&mine).await;
        let mut their_browser = arena.browser(&theirs).await;
        let (自分の頼み, 他人の頼み) = (OpId::new(), OpId::new());

        their_browser
            .expect_refused(
                ClientMessage::Kill {
                    card_id: mine.card_id,
                    op: Some(他人の頼み),
                },
                "他人のカードへの番号付きの終了",
            )
            .await;
        my_browser
            .send(&ClientMessage::Kill {
                card_id: mine.card_id,
                op: Some(自分の頼み),
            })
            .await;
        mine_agent
            .wait_for("自分の終了の頼み", |message| {
                matches!(message, ServerToAgent::Kill { op: Some(op), .. } if *op == 自分の頼み)
            })
            .await;
        // PC が両方の番号へ答えた形を作る（他人の番号は PC へ届いていないが、届いたとしても）
        for op in [自分の頼み, 他人の頼み] {
            mine_agent
                .send(&AgentMessage::KillAnswer {
                    card_id: mine.card_id,
                    op,
                    outcome: KillOutcome::Stopped,
                })
                .await;
        }
        // 答えは記録層がカードの持ち主へ配る。2つ目まで届いたら、控えの書き込みも済んでいる
        my_browser
            .wait_for("他人の番号への答え", |message| {
                matches!(message, ServerMessage::Status { op: Some(op), .. } if *op == 他人の頼み)
            })
            .await;

        assert!(
            arena
                .registry
                .op_answer(mine.account_id, 自分の頼み)
                .is_some(),
            "[{}] ★持ち主の門を通した頼みを控えていない（取りこぼした答えを引き直せない）",
            backend.name
        );
        assert!(
            arena
                .registry
                .op_answer(theirs.account_id, 他人の頼み)
                .is_none(),
            "[{}] ★持ち主の門で断った頼みの答えを、頼んだ他人に引かせている",
            backend.name
        );
        assert!(
            arena
                .registry
                .op_answer(mine.account_id, 他人の頼み)
                .is_none(),
            "[{}] 受け付けていない番号の答えまで控えている",
            backend.name
        );

        backend.finish().await;
    }
}

/// その PC から新しいカードを1枚名乗らせ、一覧に載るまで待つ。**同じ接続の前の報告が
/// 処理し終わったことの印**になる（報告は1本の接続の上で順に処理される）。
async fn 後の報告で追いつく(
    arena: &Arena,
    tenant: &Tenant,
    agent: &mut common::SessionHostSocket,
    count: usize,
) {
    agent
        .send(&AgentMessage::SessionUpsert {
            session: Box::new(common::meta(CardId::new())),
        })
        .await;
    arena.wait_for_listed(tenant.account_id, count).await;
}

/// そのアカウントの一覧にカードが載るまで待つ。載れば `true`。
async fn 載るまで待つ(arena: &Arena, account_id: Uuid, card_id: CardId) -> bool {
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    while tokio::time::Instant::now() < deadline {
        if arena
            .registry
            .list(account_id)
            .iter()
            .any(|meta| meta.card_id == card_id)
        {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    false
}

#[tokio::test]
async fn 他人のカードを外したと報告しても記録にも外した印にも触らない() {
    // 寝ているカードばかりなのに、メモリ不足でセッションを起こせない 実装レビュー第9回 Astra 1。
    // PC の「外した」の報告（`SessionRemoved`）は持ち主を条件に DB を書くが、**手元に記録の無い**
    // 他人のカードを名指しされると、1行も書けないのに外した印を立て、外した知らせまで配っていた。
    // 印はカード ID だけで持っていたので、**正当な持ち主の報告まで記録を作り直せなくなった**
    // （他のアカウントから一覧を消せる）。
    //
    // 2つの形を分けて見る。どちらか片方の直しだけを戻しても、それぞれの★で落ちる
    for backend in common::backends("tenancy-removed-mark").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, mut mine_agent) = arena.tenant("わたし").await;
        let (theirs, mut their_agent) = arena.tenant("よそのひと").await;
        let mut events = arena.registry.subscribe_events();

        // --- (a) 他人のカードが DB にだけある（このサーバの手元には無い） -----------------
        // 別のサーバが記録した形。この記録層は立ち上げた後に書かれた行を手元に持たない
        let 他人のカード = CardId::new();
        let よそのサーバ =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        よそのサーバ
            .apply(
                &server_core::registry::ReportOrigin {
                    account_id: theirs.account_id,
                    agent_id: None,
                    account: None,
                },
                更新の知らせ(他人のカード),
            )
            .await;
        assert!(
            arena.registry.get(他人のカード).is_none(),
            "[{}] 他人のカードがこのサーバの手元にある（形を作れていない）",
            backend.name
        );
        mine_agent
            .send(&AgentMessage::SessionRemoved {
                card_id: 他人のカード,
            })
            .await;
        後の報告で追いつく(&arena, &mine, &mut mine_agent, 2).await;
        let mut 配った = Vec::new();
        while let Ok(event) = events.try_recv() {
            if matches!(event.message, ServerMessage::SessionRemoved { card_id } if card_id == 他人のカード)
            {
                配った.push(event.account_id);
            }
        }
        assert!(
            配った.is_empty(),
            "[{}] ★他人のカードを外したと報告したら、外した知らせを配っている（{配った:?}）",
            backend.name
        );
        their_agent
            .send(&AgentMessage::SessionUpsert {
                session: Box::new(common::meta(他人のカード)),
            })
            .await;
        assert!(
            載るまで待つ(&arena, theirs.account_id, 他人のカード).await,
            "[{}] 他人が外したと報告したカードを、持ち主が名乗っても一覧に戻らない",
            backend.name
        );

        // --- (b) どこにも行の無いカード ID ------------------------------------------------
        // 外したと先に報告された ID を、後から持ち主の PC が名乗る。印をアカウントごとに持たないと、
        // 先に報告した側の印が持ち主を締め出す
        let 先に名指しされたカード = CardId::new();
        mine_agent
            .send(&AgentMessage::SessionRemoved {
                card_id: 先に名指しされたカード,
            })
            .await;
        後の報告で追いつく(&arena, &mine, &mut mine_agent, 3).await;
        their_agent
            .send(&AgentMessage::SessionUpsert {
                session: Box::new(common::meta(先に名指しされたカード)),
            })
            .await;
        assert!(
            載るまで待つ(&arena, theirs.account_id, 先に名指しされたカード).await,
            "[{}] ★他のアカウントが外したと報告した ID を、持ち主が名乗っても一覧に出せない（外した印がアカウントをまたいでいる）",
            backend.name
        );

        backend.finish().await;
    }
}

/// 記録層へ直に流す、カードの姿の知らせ。
fn 更新の知らせ(card_id: CardId) -> ServerMessage {
    ServerMessage::SessionUpsert {
        session: Box::new(common::meta(card_id)),
    }
}

#[tokio::test]
async fn 他人の戻せるカードも同じ言葉で断られる() {
    // **門の順序を固定する。** 持ち主の確認より先に「戻せるか」を見ると、他人のカードへ
    // 「このセッションは動いています」「呼び戻す先が記録されていません」を返すことになり、
    // **IDの総当たりで他人のカードの様子が読める**（設計§3-5・セルフホスト化設計§18）。
    //
    // 上の総当たりが使うのは**動いているカード**なので、順序を入れ替えても
    // あちらは「動いています」ではなく素通りしてしまい、この壊れ方を捕まえられない。
    for backend in common::backends("tenancy-revive").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, mut their_agent) = arena.tenant("よそのひと").await;
        let mut browser = arena.browser(&mine).await;

        // 相手のカードを**起こし直せる状態**にする（終了済み＋呼び戻し先あり）
        let mut ended = common::meta(theirs.card_id);
        ended.status = SessionStatus::Ended { ok: true };
        ended.claude_session_id = Some(protocol::ClaudeSessionId::new());
        their_agent
            .send(&AgentMessage::SessionUpsert {
                session: Box::new(ended),
            })
            .await;
        let deadline = tokio::time::Instant::now() + TIMEOUT;
        loop {
            if arena
                .registry
                .list(theirs.account_id)
                .first()
                .is_some_and(SessionMeta::revivable)
            {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "[{}] 相手のカードが戻せる状態になりませんでした",
                backend.name
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        browser
            .expect_refused(
                ClientMessage::ReviveSession {
                    card_id: theirs.card_id,
                    op: None,
                },
                "他人の戻せるカードの起こし直し",
            )
            .await;

        backend.finish().await;
    }
}

#[tokio::test]
async fn 正当な相手には同じ操作が通る() {
    // **全部断っているだけの実装でも上のテストは通る。** こちらが対になっている
    for backend in common::backends("tenancy-allow").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let mut browser = arena.browser(&mine).await;

        browser
            .send(&ClientMessage::SubTranscript {
                card_id: mine.card_id,
            })
            .await;
        // 購読は「作り直しの指示」から始まる（設計§4）
        let reset = browser
            .wait_for("履歴の購読が始まる", |message| {
                matches!(
                    message,
                    ServerMessage::TranscriptReset { card_id, .. } if *card_id == mine.card_id
                )
            })
            .await;
        let ServerMessage::TranscriptReset {
            history_through_ms, ..
        } = reset
        else {
            unreachable!()
        };
        assert!(
            history_through_ms.is_some(),
            "購読の作り直しに履歴の境界が乗っていない"
        );
        // 履歴が空なので、写しの追記は0通でなければならない
        let deadline = tokio::time::Instant::now() + Duration::from_millis(300);
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            match tokio::time::timeout(remaining, browser.socket.next()).await {
                Err(_) => break,
                Ok(Some(Ok(tungstenite::Message::Text(text)))) => {
                    if let Ok(ServerMessage::TranscriptAppend { card_id, .. }) =
                        serde_json::from_str::<ServerMessage>(&text)
                        && card_id == mine.card_id
                    {
                        panic!("履歴が空なのに写しの追記が届いた");
                    }
                }
                Ok(Some(Ok(_))) => continue,
                Ok(other) => panic!("追記を待っている間に切れました: {other:?}"),
            }
        }

        // 履歴を1件置いて購読し直すと、その1件が写しの印つきで1通だけ届く
        browser
            .send(&ClientMessage::UnsubTranscript {
                card_id: mine.card_id,
            })
            .await;
        arena
            .registry
            .apply(
                &ReportOrigin {
                    account_id: mine.account_id,
                    agent_id: None,
                    account: None,
                },
                ServerMessage::TranscriptAppend {
                    card_id: mine.card_id,
                    nodes: vec![protocol::TreeNode {
                        id: protocol::NodeId("n1".to_string()),
                        parent: None,
                        node: protocol::Node::AssistantText {
                            text: "はい".to_string(),
                            error: false,
                        },
                        ts: 7,
                        branch: 0,
                    }],
                    snapshot: None,
                    more: None,
                },
            )
            .await;
        browser
            .send(&ClientMessage::SubTranscript {
                card_id: mine.card_id,
            })
            .await;
        let reset = browser
            .wait_for("履歴の購読が始まる", |message| {
                matches!(
                    message,
                    ServerMessage::TranscriptReset { card_id, .. } if *card_id == mine.card_id
                )
            })
            .await;
        let ServerMessage::TranscriptReset {
            history_through_ms, ..
        } = reset
        else {
            unreachable!()
        };
        assert_eq!(
            history_through_ms,
            Some(1),
            "別の PC のセッションは、その PC が記録した最終活動の時刻を使う"
        );
        let append = browser
            .wait_for("購読時の写し", |message| {
                matches!(
                    message,
                    ServerMessage::TranscriptAppend { card_id, snapshot: Some(true), .. }
                        if *card_id == mine.card_id
                )
            })
            .await;
        let ServerMessage::TranscriptAppend { nodes, .. } = append else {
            unreachable!()
        };
        assert_eq!(nodes.len(), 1, "写しの通数が違う");

        backend.finish().await;
    }
}

#[tokio::test]
async fn 他人のカードIDを報告しても登録されない() {
    // 設計§8-6 の A2S の行。**帰属は接続が決める**ので、自分の接続から他人の
    // card_id を名乗っても、その行の持ち主は動かない
    for backend in common::backends("tenancy-a2s").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, mut mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;

        // 他人のカードを乗っ取ろうとする
        let mut stolen = common::meta(theirs.card_id);
        stolen.project = protocol::ProjectId("/乗っ取り".to_string());
        mine_agent
            .send(&AgentMessage::SessionUpsert {
                session: Box::new(stolen),
            })
            .await;
        mine_agent
            .send(&AgentMessage::Status {
                card_id: theirs.card_id,
                status: SessionStatus::Ended { ok: false },
                subagent_active: 0,
                last_activity_at: 99,
            })
            .await;
        mine_agent
            .send(&AgentMessage::SessionRemoved {
                card_id: theirs.card_id,
            })
            .await;

        // 自分の側で1つ報告して、上の3つが処理し終わったことを確かめる
        // （**先に届いたものが先に処理される**ので、これが見えれば前は済んでいる）
        mine_agent
            .send(&AgentMessage::Status {
                card_id: mine.card_id,
                status: SessionStatus::WaitingInput,
                subagent_active: 0,
                last_activity_at: 5,
            })
            .await;
        let deadline = tokio::time::Instant::now() + TIMEOUT;
        loop {
            let listed = arena.registry.list(mine.account_id);
            if listed.first().map(|meta| meta.status) == Some(SessionStatus::WaitingInput) {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "[{}] 自分の報告が届かない",
                backend.name
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        // 他人のカードは1枚のまま・中身も無傷
        let listed = arena.registry.list(theirs.account_id);
        assert_eq!(listed.len(), 1, "[{}] 外されている", backend.name);
        assert_eq!(listed[0].card_id, theirs.card_id);
        assert_eq!(
            listed[0].status,
            SessionStatus::Working,
            "[{}] 状態を書き換えられた",
            backend.name
        );
        assert_eq!(
            listed[0].project.0, "/tmp/project",
            "[{}] 中身を書き換えられた",
            backend.name
        );
        // 自分の一覧に他人のカードが混ざってもいない
        assert_eq!(
            arena.registry.list(mine.account_id).len(),
            1,
            "[{}]",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 他人の_PC_を宛先にした起動は断られる() {
    // 設計§21 読み替え3 の宛先指定に、§8-6 の絞り込みを効かせた形
    for backend in common::backends("tenancy-spawn").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;

        let their_agent_id = arena
            .registry
            .list(theirs.account_id)
            .first()
            .and_then(|meta| meta.agent_id)
            .expect("相手の PC が分かること");

        let mut browser = arena.browser(&mine).await;
        browser
            .send(&ClientMessage::Spawn {
                cwd: "/tmp".to_string(),
                permission_mode: None,
                agent_id: Some(their_agent_id),
            })
            .await;
        let refused = browser
            .wait_for("断られる", |message| {
                matches!(message, ServerMessage::Error { .. })
            })
            .await;
        let ServerMessage::Error { message, .. } = refused else {
            unreachable!()
        };
        // **他人の PC は「繋がっていない」と同じ扱い**（存在を言い当てさせない）
        assert_eq!(
            message, "指定された PC が繋がっていません",
            "[{}] 他人の PC の存在が分かる断り方になっている",
            backend.name
        );
        let _ = mine;

        backend.finish().await;
    }
}

#[tokio::test]
async fn tomlに他人の名前を書いても帰属は動かない() {
    // 検収「権限」——**持っていない権限は名乗れない**（設計§8-5）。申告そのものは
    // 記録に残す（利用者が「書いたのに効かない」を確かめられるように）が、
    // 帰属は接続のもののまま
    for backend in common::backends("tenancy-toml").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;
        let (mine, mut mine_agent) = arena.tenant("わたし").await;

        let card_id = CardId::new();
        let mut claim = common::meta(card_id);
        claim.toml_account = Some("よそのひと".to_string());
        mine_agent
            .send(&AgentMessage::SessionUpsert {
                session: Box::new(claim),
            })
            .await;

        let listed = arena.wait_for_listed(mine.account_id, 2).await;
        let card = listed
            .iter()
            .find(|meta| meta.card_id == card_id)
            .expect("自分の一覧に出ること");
        // 申告はそのまま残る（画面に出して、書いた本人が気づけるように）
        assert_eq!(card.toml_account.as_deref(), Some("よそのひと"));
        // **帰属は動かない。** 見ているのは申告ではなく接続
        assert_eq!(
            card.account.as_deref(),
            Some("わたし"),
            "[{}]",
            backend.name
        );
        // 名指しされた側の一覧にも現れない
        assert_eq!(
            arena.registry.list(theirs.account_id).len(),
            1,
            "[{}] 名乗っただけで相手の一覧へ入り込んだ",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 失効させると繋がっている_PC_も切れる() {
    // 設計§8-4。**立てるだけでは足りない**——外したはずの PC が次に切れるまで
    // 繋がり続けるなら、失効はほとんど意味を持たない
    for backend in common::backends("tenancy-revoke").await {
        let arena = Arena::start(backend.db.clone()).await;
        let account_id = pairing::ensure_account(&backend.db, "わたし")
            .await
            .expect("アカウントを用意できること");
        let token = pairing::issue_token(
            &backend.db,
            account_id,
            "捨てる予定",
            pairing::TokenKind::Agent,
        )
        .await
        .expect("発行できること");
        let token_id = pairing::resolve_token(&backend.db, &token, pairing::TokenKind::Agent)
            .await
            .expect("引けること")
            .expect("有効であること")
            .token_id;

        let mut socket = common::connect_agent_as(arena.addr, &token, "外す予定のPC").await;
        socket
            .wait_for("名乗りの応答", |message| {
                matches!(message, protocol::a2s::ServerToAgent::Hello { .. })
            })
            .await;

        pairing::revoke_token(&backend.db, token_id)
            .await
            .expect("失効させられること");
        let cut = arena.hub.disconnect_token(token_id);
        assert_eq!(
            cut, 1,
            "[{}] 繋がっている接続を見つけられていない",
            backend.name
        );

        // 相手からは**畳まれた**ように見える
        socket.expect_closed().await;

        // 失効後は繋ぎ直せない（upgrade の段階で断られる）
        let denied =
            common::connect_agent(arena.addr, Some(&token), Some(protocol::a2s::A2S_PROTOCOL))
                .await;
        assert!(
            denied.is_err(),
            "[{}] 失効したトークンで繋がった",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 同じアカウントへ3台以上を同時に繋げる() {
    // 検収「複数 PC を同一アカウントに登録」＋非機能「3台以上」（設計§8-4）。
    // トークンは1台1本にしておくと、1台ぶんを外すときに他を巻き添えにしない
    for backend in common::backends("tenancy-many").await {
        let arena = Arena::start(backend.db.clone()).await;
        let account_id = pairing::ensure_account(&backend.db, "わたし")
            .await
            .expect("アカウントを用意できること");

        let mut sockets = Vec::new();
        for name in ["仕事用ノート", "自宅デスクトップ", "手元のミニPC"] {
            let token =
                pairing::issue_token(&backend.db, account_id, name, pairing::TokenKind::Agent)
                    .await
                    .expect("発行できること");
            let mut socket = common::connect_agent_as(arena.addr, &token, name).await;
            socket
                .wait_for("名乗りの応答", |message| {
                    matches!(message, protocol::a2s::ServerToAgent::Hello { .. })
                })
                .await;
            socket
                .send(&AgentMessage::SessionUpsert {
                    session: Box::new(common::meta(CardId::new())),
                })
                .await;
            sockets.push(socket);
        }

        // 3台ぶんのカードが同じアカウントの一覧に並ぶ
        let listed = arena.wait_for_listed(account_id, 3).await;
        let mut agent_ids: Vec<_> = listed.iter().filter_map(|meta| meta.agent_id).collect();
        agent_ids.sort();
        agent_ids.dedup();
        assert_eq!(
            agent_ids.len(),
            3,
            "[{}] 別々の PC として登録されていない",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 他人の枠は見えないし消せない() {
    // 口が3つ増えたので、表の行も同じ数だけ増やす（イシューグループ_2026_0805_0514 設計§18）。
    // **他人の PC と知らない PC を言い分けない**——言い分けると、IDを総当たりして
    // 他人の持ち物の存在だけを調べられる
    use sea_orm::{ColumnTrait as _, EntityTrait as _, QueryFilter as _};

    for backend in common::backends("tenancy-projects").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;
        let browser = arena.browser(&mine).await;

        let ours = server_core::db::projects::add(
            &backend.db,
            mine.account_id,
            None,
            "/home/example/mine",
            1,
        )
        .await
        .expect("自分の枠を作れること");
        let theirs_project = server_core::db::projects::add(
            &backend.db,
            theirs.account_id,
            None,
            "/home/example/theirs",
            2,
        )
        .await
        .expect("よその枠を作れること");

        // ① 一覧に他人の枠は出ない
        let (status, body) = browser.get("/api/projects").await;
        assert_eq!(status, 200);
        let listed: Vec<serde_json::Value> = serde_json::from_str(&body).expect("読めること");
        assert_eq!(listed.len(), 1, "[{}] 実際: {body}", backend.name);
        assert_eq!(listed[0]["path"], "/home/example/mine");

        // ② 他人の枠は消せない。**知らない枠と同じ 404**
        let (status, _) = browser
            .request(
                "DELETE",
                &format!("/api/projects/{}", theirs_project.id),
                None,
            )
            .await;
        assert_eq!(status, 404, "[{}] 他人の枠を消せてしまった", backend.name);
        let (unknown, _) = browser
            .request("DELETE", &format!("/api/projects/{}", Uuid::new_v4()), None)
            .await;
        assert_eq!(
            unknown, status,
            "[{}] 他人の枠と知らない枠を言い分けている",
            backend.name
        );

        // ③ 断られただけでなく、相手の枠が無傷であること
        let still =
            server_core::db::projects::get(&backend.db, theirs.account_id, theirs_project.id)
                .await
                .expect("読めること");
        assert!(still.is_some(), "[{}] 他人の枠が消えている", backend.name);

        // ④ 他人の PC を宛先にした追加も、知らない PC と同じ言葉で断る
        let their_agent = server_core::db::entity::agents::Entity::find()
            .filter(server_core::db::entity::agents::Column::AccountId.eq(theirs.account_id))
            .one(&backend.db)
            .await
            .expect("読めること")
            .expect("よその PC が登録されていること");
        let (status, _) = browser
            .request(
                "POST",
                "/api/projects",
                Some(&serde_json::json!({ "host": their_agent.id, "path": "/x" }).to_string()),
            )
            .await;
        assert_eq!(
            status, 404,
            "[{}] 他人の PC へ枠を作れてしまった",
            backend.name
        );

        // ⑤ 正当な側では同じ操作が通ること（全部断っているだけの実装でも通らないように）
        let (status, _) = browser
            .request("DELETE", &format!("/api/projects/{}", ours.id), None)
            .await;
        assert_eq!(status, 204, "[{}] 自分の枠が消せない", backend.name);

        backend.finish().await;
    }
}

/// ブラウザのログに他人の PC を引かせない（ログ設計§12-5・§8-6）。
///
/// この口は**鍵の外側**なので、他の行と違って「断られること」では確かめられない
/// ——誰でも書けるのが仕様である。見るのは**書けた行の中身**で、他人の `card_id` を
/// 名乗っても `agent_id` が引けないこと。引けてしまうと、IDを総当たりして
/// **他人のセッションがどの PC に居るかを外から測れる**。
#[tokio::test]
async fn 他人の_card_id_を名乗っても_PC_は引けない() {
    for backend in common::backends("tenancy-client-logs").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;
        let browser = arena.browser(&mine).await;

        // ① 他人のカードを名乗る
        let (status, _) = browser
            .request(
                "POST",
                "/api/client-logs",
                Some(&client_log_body(theirs.card_id)),
            )
            .await;
        assert_eq!(status, 204, "[{}] 受けること（鍵の外側）", backend.name);

        // ② 自分のカードを名乗る。**正当な側では引けること**まで見ないと、
        // 「いつも引けない実装」でも①が通ってしまう
        let (status, _) = browser
            .request(
                "POST",
                "/api/client-logs",
                Some(&client_log_body(mine.card_id)),
            )
            .await;
        assert_eq!(status, 204, "[{}] 受けること", backend.name);

        let lines = arena
            .logs
            .lines
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        assert_eq!(lines.len(), 2, "[{}] 2件とも書かれること", backend.name);
        assert_eq!(
            lines[0].agent_id, None,
            "[{}] 他人の card_id から PC を引けてしまった",
            backend.name
        );
        assert!(
            lines[1].agent_id.is_some(),
            "[{}] 自分の card_id からも引けていない（①が空振りしている）",
            backend.name
        );

        backend.finish().await;
    }
}

/// ブラウザが名乗った `agent_id` は信じない（ログ設計§12-5）。
///
/// **封筒の中身ではなく、こちらが引いた値を正とする。** 信じると、他人の PC を
/// 名乗った行がそのまま残り、後から読む人が誤った PC を追いかけることになる。
#[tokio::test]
async fn ブラウザが名乗った_agent_id_は捨てる() {
    for backend in common::backends("tenancy-client-logs-agent").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let browser = arena.browser(&mine).await;

        let 嘘 = format!(
            r#"{{"entries":[{{"ts":"2026-08-08T00:00:00.000Z","level":"ERROR","kind":"unhandled","msg":"名乗り","agent_id":"{}"}}]}}"#,
            Uuid::from_u128(0xdead)
        );
        let (status, _) = browser.request("POST", "/api/client-logs", Some(&嘘)).await;
        assert_eq!(status, 204);

        let lines = arena
            .logs
            .lines
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        assert_eq!(
            lines[0].agent_id, None,
            "[{}] ブラウザの名乗りがそのまま残っている",
            backend.name
        );

        backend.finish().await;
    }
}

fn client_log_body(card_id: CardId) -> String {
    format!(
        r#"{{"entries":[{{"ts":"2026-08-08T00:00:00.000Z","level":"ERROR","kind":"unhandled","msg":"落ちました","card_id":"{card_id}"}}]}}"#
    )
}

#[tokio::test]
async fn 他人の_PC_のログは引けない() {
    // 振る舞いは `ask` の宛先解決（`conn.account_id == request.account_id`）が既に
    // 守っている。**それでもここへ足すのは、守られている証拠が無いから**——
    // 1経路でも漏れると分離が絵に描いた餅になる、というのがこの表の存在理由
    for backend in common::backends("tenancy-logs").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, mut mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;

        let their_agent_id = arena
            .registry
            .list(theirs.account_id)
            .first()
            .and_then(|meta| meta.agent_id)
            .expect("相手の PC が分かること");

        let browser = arena.browser(&mine).await;
        let (status, body) = browser
            .get(&format!(
                "/api/hosts/{}/logs?since=2026-08-08T00:00:00.000Z",
                their_agent_id.0
            ))
            .await;

        // **他人の PC と知らない PC を言い分けない。** 言い分けると、IDを総当たりして
        // 他人の持ち物の存在だけを調べられる
        assert_eq!(status, 404, "[{}] {body}", backend.name);
        assert!(
            body.contains("繋がっていません"),
            "[{}] 存在が分かる断り方になっている: {body}",
            backend.name
        );

        // **でたらめな綴りも同じ言葉。** ここが違うと、断り方の差だけで実在を探れる
        let (unknown_status, unknown_body) = browser
            .get(&format!(
                "/api/hosts/{}/logs?since=2026-08-08T00:00:00.000Z",
                uuid::Uuid::new_v4()
            ))
            .await;
        assert_eq!(unknown_status, status, "[{}]", backend.name);
        assert_eq!(unknown_body, body, "[{}]", backend.name);

        // **肯定側の裏取り。** 全部断っているだけの実装でも上は通ってしまうので、
        // 自分の PC へは同じ口が通ることまで見る。
        //
        // なお `local` は**サーバモードでは引けない**（`RemoteSessionHost` は自分の
        // ログを読む口を持たない）。ここで `local` を当てにすると、正しい 404 を
        // 「塞がれている」と読み違える（実際に一度そう書いた）
        let my_agent_id = arena
            .registry
            .list(mine.account_id)
            .first()
            .and_then(|meta| meta.agent_id)
            .expect("自分の PC が分かること");
        let (addr, cookie) = (browser.addr, browser.cookie.clone());
        let path = format!(
            "/api/hosts/{}/logs?since=2026-08-08T00:00:00.000Z",
            my_agent_id.0
        );
        // 問いは答えを待つので、別のタスクへ逃がして**その間に PC 役が答える**
        let asking = tokio::task::spawn_blocking(move || {
            testkit::request(addr, "GET", &path, None, Some(&cookie))
        });

        let message = mine_agent
            .wait_for("自分の PC へ届くログの問い", |message| {
                matches!(message, protocol::a2s::ServerToAgent::ReadLog { .. })
            })
            .await;
        let protocol::a2s::ServerToAgent::ReadLog { request_id, .. } = message else {
            panic!("[{}] ログの問いであること", backend.name);
        };
        mine_agent
            .send(&protocol::a2s::AgentMessage::HostReply {
                request_id,
                reply: protocol::a2s::HostReply::Log(protocol::logs::LogChunk {
                    host: String::new(),
                    host_now: "2026-08-08T01:00:00.000Z".to_string(),
                    lines: Vec::new(),
                    truncated: false,
                    broken: 0,
                    leaks: 0,
                }),
            })
            .await;
        let own = asking
            .await
            .expect("HTTPスレッドが落ちないこと")
            .expect("応答を読めること");
        assert_eq!(own.status, 200, "[{}] {}", backend.name, own.body);
        // **どの PC のものかはサーバが埋める**（PC は空で返す）
        assert!(
            own.body.contains(&my_agent_id.0.to_string()),
            "[{}] {}",
            backend.name,
            own.body
        );

        backend.finish().await;
    }
}

/// 他人の PC の資源（空きメモリ）は引けないこと（コードレビュー対応7）。
///
/// **いまは `route()` を `/dir`・`/file`・`/logs` と共有しているので実際には塞がっている。**
/// それでもここへ足すのは、`.claude/CLAUDE.md` が「enforcement を足したらここへ足す」と
/// 定めているため——**将来 `api_resources` が近道を持ったときに、総当たりが空振りする。**
#[tokio::test]
async fn 他人の_PC_の資源は引けない() {
    for backend in common::backends("tenancy-resources").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, mut mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;

        let their_agent_id = arena
            .registry
            .list(theirs.account_id)
            .first()
            .and_then(|meta| meta.agent_id)
            .expect("相手の PC が分かること");

        let browser = arena.browser(&mine).await;
        let (status, body) = browser
            .get(&format!("/api/hosts/{}/resources", their_agent_id.0))
            .await;

        // **他人の PC と知らない PC を言い分けない。** 言い分けると、IDを総当たりして
        // 他人の持ち物の存在だけを調べられる
        assert_eq!(status, 404, "[{}] {body}", backend.name);
        assert!(
            body.contains("繋がっていません"),
            "[{}] 存在が分かる断り方になっている: {body}",
            backend.name
        );

        // **でたらめな綴りも同じ言葉。** ここが違うと、断り方の差だけで実在を探れる
        let (unknown_status, unknown_body) = browser
            .get(&format!("/api/hosts/{}/resources", uuid::Uuid::new_v4()))
            .await;
        assert_eq!(unknown_status, status, "[{}]", backend.name);
        assert_eq!(unknown_body, body, "[{}]", backend.name);

        // **肯定側の裏取り。** 全部断っているだけの実装でも上は通ってしまう
        let my_agent_id = arena
            .registry
            .list(mine.account_id)
            .first()
            .and_then(|meta| meta.agent_id)
            .expect("自分の PC が分かること");
        let (addr, cookie) = (browser.addr, browser.cookie.clone());
        let path = format!("/api/hosts/{}/resources", my_agent_id.0);
        // 問いは答えを待つので、別のタスクへ逃がして**その間に PC 役が答える**
        let asking = tokio::task::spawn_blocking(move || {
            testkit::request(addr, "GET", &path, None, Some(&cookie))
        });

        let message = mine_agent
            .wait_for("自分の PC へ届く資源の問い", |message| {
                matches!(message, protocol::a2s::ServerToAgent::HostResources { .. })
            })
            .await;
        let protocol::a2s::ServerToAgent::HostResources { request_id } = message else {
            panic!("[{}] 資源の問いであること", backend.name);
        };
        mine_agent
            .send(&protocol::a2s::AgentMessage::HostReply {
                request_id,
                reply: protocol::a2s::HostReply::Resources(protocol::HostResources {
                    total_mb: 15_700,
                    available_mb: 8_192,
                    swap_free_mb: 4_096,
                    estimate_mb: 780,
                    headroom_mb: 2_048,
                    fits_now: Some(7),
                    host_free_mb: None,
                    counted_mb: None,
                    host_free_age_sec: None,
                    host_free_state: None,
                    host_free_error: None,
                    effective_mb: Some(8_192),
                    host_free_fresh_for_sec: None,
                }),
            })
            .await;
        let own = asking
            .await
            .expect("HTTPスレッドが落ちないこと")
            .expect("応答を読めること");
        assert_eq!(own.status, 200, "[{}] {}", backend.name, own.body);
        assert!(
            own.body.contains("8192"),
            "[{}] 自分の PC の答えが返ること: {}",
            backend.name,
            own.body
        );

        backend.finish().await;
    }
}

/// 生で返す口も、他人の PC には届かない
/// （`ファイル閲覧で画像とHTMLも表示する` 設計§12-1。テスト計画フェーズ3「アカウント分離」）。
///
/// **同じルートのクエリ違いでも、総当たりへ足す。** 判定は `guard` と `parse_host` の
/// 1箇所を通るので通って当然に見えるが、`.claude/CLAUDE.md` が「enforcement を足したら
/// ここへ足す」と定めている——**将来この分岐が近道を持ったときに、総当たりが空振りする。**
#[tokio::test]
async fn 他人の_PC_のファイルは生でも引けない() {
    for backend in common::backends("tenancy-raw").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, mut mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;

        let their_agent_id = arena
            .registry
            .list(theirs.account_id)
            .first()
            .and_then(|meta| meta.agent_id)
            .expect("相手の PC が分かること");

        let browser = arena.browser(&mine).await;
        let (status, body) = browser
            .get(&format!(
                "/api/hosts/{}/file?path=%2Ftmp%2F%E6%92%AE%E3%81%A3%E3%81%9F.png&as=raw",
                their_agent_id.0
            ))
            .await;

        // **他人の PC と知らない PC を言い分けない**（他の口と同じ言葉）
        assert_eq!(status, 404, "[{}] {body}", backend.name);
        assert!(
            body.contains("繋がっていません"),
            "[{}] 存在が分かる断り方になっている: {body}",
            backend.name
        );

        // **でたらめな綴りも同じ言葉。** 断り方の差だけで実在を探れないこと
        let (unknown_status, unknown_body) = browser
            .get(&format!(
                "/api/hosts/{}/file?path=%2Ftmp%2Fa.png&as=raw",
                uuid::Uuid::new_v4()
            ))
            .await;
        assert_eq!(unknown_status, status, "[{}]", backend.name);
        assert_eq!(unknown_body, body, "[{}]", backend.name);

        // **肯定側の裏取り。** 全部断っているだけの実装でも上は通ってしまう
        let my_agent_id = arena
            .registry
            .list(mine.account_id)
            .first()
            .and_then(|meta| meta.agent_id)
            .expect("自分の PC が分かること");
        let (addr, cookie) = (browser.addr, browser.cookie.clone());
        let path = format!(
            "/api/hosts/{}/file?path=%2Ftmp%2F%E6%92%AE%E3%81%A3%E3%81%9F.png&as=raw",
            my_agent_id.0
        );
        let asking = tokio::task::spawn_blocking(move || {
            testkit::request(addr, "GET", &path, None, Some(&cookie))
        });

        let message = mine_agent
            .wait_for("自分の PC へ届くバイト列の問い", |message| {
                matches!(message, protocol::a2s::ServerToAgent::ReadBlob { .. })
            })
            .await;
        let protocol::a2s::ServerToAgent::ReadBlob { request_id, .. } = message else {
            panic!("[{}] バイト列の問いであること", backend.name);
        };
        mine_agent
            .send(&protocol::a2s::AgentMessage::HostReply {
                request_id,
                reply: protocol::a2s::HostReply::Blob(protocol::fs::FileBlob {
                    path: "/tmp/撮った.png".to_string(),
                    media_type: "image/png".to_string(),
                    bytes: 3,
                    data: vec![0x00, 0x7f, 0xff],
                }),
            })
            .await;
        let own = asking
            .await
            .expect("HTTPスレッドが落ちないこと")
            .expect("応答を読めること");
        assert_eq!(own.status, 200, "[{}] {}", backend.name, own.body);

        backend.finish().await;
    }
}

/// `?` に載せる形へ（日本語の名前・パスを渡すため）。
fn escape(text: &str) -> String {
    let mut out = String::new();
    for byte in text.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char)
            }
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// **他人の PC には作れず、名前も変えられない**（`フォルダとファイルを追加できるように
/// してほしい` 設計§5-2・§8-6）。
///
/// 親は**自分の根の内側**（`/tmp/project`）を指定する。根の外にすると 403 が先に出て、
/// 他人の PC の在否を見る門（[`parse_host`] と `guard`）を通らない。
///
/// 肯定側では、**サーバが組み立てた根を PC へ運んでいる**ことまで見る——全部断っている
/// だけの実装でも上の3つは通ってしまうため。
#[tokio::test]
async fn 他人の_PC_には作れず名前も変えられず_自分の_PC_なら通る() {
    for backend in common::backends("tenancy-entry").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, mut mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;

        let their_agent_id = arena
            .registry
            .list(theirs.account_id)
            .first()
            .and_then(|meta| meta.agent_id)
            .expect("相手の PC が分かること");

        let browser = arena.browser(&mine).await;

        // **親を自分の根の内側にする。** 根の外だと 403 が先に出て、他人の PC の在否を
        // 見る門を通らない（403 と 404 の区別で存在を探れてしまう）
        server_core::db::settings::set_writable_roots(
            &backend.db,
            mine.account_id,
            &["/tmp/project".to_string()],
        )
        .await
        .expect("自分の書ける場所を入れられること");

        // ① 他人の PC へ作れない。**知らない PC と同じ言葉**
        let 作成 = |agent: uuid::Uuid| {
            format!(
                "/api/hosts/{agent}/entry?path={}&name={}&kind=dir",
                escape("/tmp/project"),
                escape("あたらしい")
            )
        };
        let (status, body) = browser.request("POST", &作成(their_agent_id.0), None).await;
        assert_eq!(status, 404, "[{}] {body}", backend.name);
        assert!(
            body.contains("繋がっていません"),
            "[{}] 存在が分かる断り方になっている: {body}",
            backend.name
        );
        let (unknown_status, unknown_body) = browser
            .request("POST", &作成(uuid::Uuid::new_v4()), None)
            .await;
        assert_eq!(unknown_status, status, "[{}]", backend.name);
        assert_eq!(unknown_body, body, "[{}]", backend.name);

        // ② 他人の PC の名前も変えられない。同じ言葉
        let 改名 = |agent: uuid::Uuid| {
            format!(
                "/api/hosts/{agent}/entry/rename?path={}&name={}",
                escape("/tmp/project/a.md"),
                escape("b.md")
            )
        };
        let (status, body) = browser.request("POST", &改名(their_agent_id.0), None).await;
        assert_eq!(status, 404, "[{}] {body}", backend.name);
        assert!(
            body.contains("繋がっていません"),
            "[{}] 存在が分かる断り方になっている: {body}",
            backend.name
        );

        // ②-2 他人の PC のファイルも消せない。同じ言葉（追記 2026-12-01）
        let 削除 = |agent: uuid::Uuid| {
            format!(
                "/api/hosts/{agent}/entry?path={}",
                escape("/tmp/project/a.md")
            )
        };
        let (status, body) = browser
            .request("DELETE", &削除(their_agent_id.0), None)
            .await;
        assert_eq!(status, 404, "[{}] {body}", backend.name);
        assert!(
            body.contains("繋がっていません"),
            "[{}] 存在が分かる断り方になっている: {body}",
            backend.name
        );

        // ②-3 他人の PC のファイルも移せない。同じ言葉（追記 2026-12-03）
        let 移動 = |agent: uuid::Uuid| {
            format!(
                "/api/hosts/{agent}/entry/move?path={}&to={}",
                escape("/tmp/project/a.md"),
                escape("/tmp/project/sub")
            )
        };
        let (status, body) = browser.request("POST", &移動(their_agent_id.0), None).await;
        assert_eq!(status, 404, "[{}] {body}", backend.name);
        assert!(
            body.contains("繋がっていません"),
            "[{}] 存在が分かる断り方になっている: {body}",
            backend.name
        );

        // ③ 肯定側：自分の PC なら通る。**根が PC へ運ばれること**も見る
        let my_agent_id = arena
            .registry
            .list(mine.account_id)
            .first()
            .and_then(|meta| meta.agent_id)
            .expect("自分の PC が分かること");
        server_core::db::projects::add(
            &backend.db,
            mine.account_id,
            Some(my_agent_id),
            "/tmp/project",
            1,
        )
        .await
        .expect("自分の枠を作れること");

        let (addr, cookie) = (browser.addr, browser.cookie.clone());
        let path = 作成(my_agent_id.0);
        let asking = tokio::task::spawn_blocking(move || {
            testkit::request(addr, "POST", &path, None, Some(&cookie))
        });
        let message = mine_agent
            .wait_for("作る問い", |message| {
                matches!(message, protocol::a2s::ServerToAgent::CreateEntry { .. })
            })
            .await;
        let protocol::a2s::ServerToAgent::CreateEntry {
            request_id,
            parent,
            name,
            kind,
            roots,
        } = message
        else {
            unreachable!()
        };
        assert_eq!(parent, "/tmp/project", "[{}]", backend.name);
        assert_eq!(name, "あたらしい", "[{}]", backend.name);
        assert_eq!(kind, protocol::fs::EntryKind::Dir, "[{}]", backend.name);
        assert!(
            roots.iter().any(|root| root == "/tmp/project"),
            "[{}] 根が運ばれていない: {roots:?}",
            backend.name
        );
        mine_agent
            .send(&AgentMessage::HostReply {
                request_id,
                reply: protocol::a2s::HostReply::Created(protocol::fs::EntryRef {
                    path: "/tmp/project/あたらしい".to_string(),
                    kind: protocol::fs::EntryKind::Dir,
                }),
            })
            .await;
        let own = asking
            .await
            .expect("HTTPスレッドが落ちないこと")
            .expect("応答を読めること");
        assert_eq!(own.status, 200, "[{}] {}", backend.name, own.body);
        assert!(
            own.body.contains("/tmp/project/あたらしい"),
            "[{}] 作った後のパスを返すこと: {}",
            backend.name,
            own.body
        );

        backend.finish().await;
    }
}

/// **作る口を名乗らない PC は 409 で断り、問いを投げない**（設計§6）。
///
/// 投げると PC は黙って無視するので、利用者には時間切れ（504）として現れる——
/// 「古い版だから」という直せる理由が、回線のせいに化ける。
#[tokio::test]
async fn 作る口を名乗らない_PC_は四〇九で断られる() {
    for backend in common::backends("tenancy-entry-old").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, mut mine_agent) = arena.tenant("ふるい").await;

        let my_agent_id = arena
            .registry
            .list(mine.account_id)
            .first()
            .and_then(|meta| meta.agent_id)
            .expect("自分の PC が分かること");

        // 保存済みの名乗りを「作る口を持たない」へ書き換える（古い PC を模す）
        let rows = pairing::capabilities_of(&backend.db, mine.account_id)
            .await
            .expect("名乗りを読めること");
        let (_, mut value) = rows
            .into_iter()
            .find(|(agent_id, _)| *agent_id == my_agent_id)
            .expect("自分の PC の名乗りが在ること");
        value["supports_fs_edit"] = serde_json::json!(false);
        value["supports_fs_move"] = serde_json::json!(false);
        pairing::save_capabilities(&backend.db, my_agent_id, value)
            .await
            .expect("名乗りを書き換えられること");

        // 根の外で先に 403 にならないよう、書ける枠を用意する
        server_core::db::projects::add(
            &backend.db,
            mine.account_id,
            Some(my_agent_id),
            "/tmp/project",
            1,
        )
        .await
        .expect("自分の枠を作れること");

        let browser = arena.browser(&mine).await;
        let (status, body) = browser
            .request(
                "POST",
                &format!(
                    "/api/hosts/{}/entry?path={}&name={}&kind=dir",
                    my_agent_id.0,
                    escape("/tmp/project"),
                    escape("あたらしい")
                ),
                None,
            )
            .await;

        assert_eq!(status, 409, "[{}] {body}", backend.name);
        assert!(
            body.contains("この PC は版が古い"),
            "[{}] 直せる理由を言うこと: {body}",
            backend.name
        );

        // **問いは投げない**（投げると 504 になり、理由が回線のせいに化ける）
        mine_agent
            .expect_none_of(Duration::from_millis(300), "作る問い", |message| {
                matches!(message, protocol::a2s::ServerToAgent::CreateEntry { .. })
            })
            .await;

        // 移す口も名乗らない PC は 409。**問いは投げない**（追記 2026-12-03）
        let (status, body) = browser
            .request(
                "POST",
                &format!(
                    "/api/hosts/{}/entry/move?path={}&to={}",
                    my_agent_id.0,
                    escape("/tmp/project/a.md"),
                    escape("/tmp/project/sub")
                ),
                None,
            )
            .await;
        assert_eq!(status, 409, "[{}] {body}", backend.name);
        assert!(
            body.contains("この PC は版が古い"),
            "[{}] 直せる理由を言うこと: {body}",
            backend.name
        );
        mine_agent
            .expect_none_of(Duration::from_millis(300), "移す問い", |message| {
                matches!(message, protocol::a2s::ServerToAgent::MoveEntry { .. })
            })
            .await;

        backend.finish().await;
    }
}

/// **窓読み（`as=range`）でも、他人の PC のファイルは引けない**（`ファイル閲覧の上限を設定から
/// 変え、大きいものは流し読みする` 設計§12-2）。
///
/// 肯定側では、**サーバが設定から決めた上限を PC へ運んでいる**ことも見る（サーバモードの
/// 既定＝3 MiB。`AppState::new` の既定）。ブラウザは上限を1バイトも決めない。
#[tokio::test]
async fn 他人の_PC_のファイルは窓読みでも引けない() {
    for backend in common::backends("tenancy-range").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, mut mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;

        let their_agent_id = arena
            .registry
            .list(theirs.account_id)
            .first()
            .and_then(|meta| meta.agent_id)
            .expect("相手の PC が分かること");

        let browser = arena.browser(&mine).await;
        let (status, body) = browser
            .get(&format!(
                "/api/hosts/{}/file?path=%2Ftmp%2Fa.txt&as=range&offset=0",
                their_agent_id.0
            ))
            .await;

        // **他人の PC と知らない PC を言い分けない**（他の口と同じ言葉）
        assert_eq!(status, 404, "[{}] {body}", backend.name);
        assert!(
            body.contains("繋がっていません"),
            "[{}] 存在が分かる断り方になっている: {body}",
            backend.name
        );

        let (unknown_status, unknown_body) = browser
            .get(&format!(
                "/api/hosts/{}/file?path=%2Ftmp%2Fa.txt&as=range&offset=0",
                uuid::Uuid::new_v4()
            ))
            .await;
        assert_eq!(unknown_status, status, "[{}]", backend.name);
        assert_eq!(unknown_body, body, "[{}]", backend.name);

        // **肯定側の裏取り。** 全部断っているだけの実装でも上は通ってしまう
        let my_agent_id = arena
            .registry
            .list(mine.account_id)
            .first()
            .and_then(|meta| meta.agent_id)
            .expect("自分の PC が分かること");
        let (addr, cookie) = (browser.addr, browser.cookie.clone());
        let path = format!(
            "/api/hosts/{}/file?path=%2Ftmp%2Fa.txt&as=range&offset=0",
            my_agent_id.0
        );
        let asking = tokio::task::spawn_blocking(move || {
            testkit::request(addr, "GET", &path, None, Some(&cookie))
        });

        let message = mine_agent
            .wait_for("自分の PC へ届く窓読みの問い", |message| {
                matches!(message, protocol::a2s::ServerToAgent::ReadFileRange { .. })
            })
            .await;
        let protocol::a2s::ServerToAgent::ReadFileRange {
            request_id,
            offset,
            length,
            align_line,
            max_bytes,
            ..
        } = message
        else {
            panic!("[{}] 窓読みの問いであること", backend.name);
        };
        assert_eq!(
            max_bytes,
            Some(3 * 1024 * 1024),
            "[{}] サーバが決めた上限（サーバモードの既定 3 MiB）を PC へ運ぶこと",
            backend.name
        );
        assert_eq!(offset, 0, "[{}]", backend.name);
        assert_eq!(length, protocol::fs::WINDOW_BYTES, "[{}]", backend.name);
        assert!(!align_line, "[{}]", backend.name);

        mine_agent
            .send(&protocol::a2s::AgentMessage::HostReply {
                request_id,
                reply: protocol::a2s::HostReply::FileRange(protocol::fs::FileChunk {
                    path: "/tmp/a.txt".to_string(),
                    start: 0,
                    end: 3,
                    bytes: 3,
                    text: "abc".to_string(),
                    stamp: "s".to_string(),
                    at_line_start: true,
                }),
            })
            .await;
        let own = asking
            .await
            .expect("HTTPスレッドが落ちないこと")
            .expect("応答を読めること");
        assert_eq!(own.status, 200, "[{}] {}", backend.name, own.body);
        assert!(
            own.body.contains("\"abc\""),
            "[{}] {}",
            backend.name,
            own.body
        );

        backend.finish().await;
    }
}

// ---------------------------------------------------------------------------
// CLI の札（CLI設計§5。テスト計画F3「札」）
//
// CLI は Cookie を持たず、`Authorization: Bearer` の札だけで名乗る。判定は
// `AuthContext::identify` の1箇所（§5-1）なので、REST と `/ws` の両方に同じ形で効く。
// ---------------------------------------------------------------------------

/// 札で REST を叩く（CLI の役）。`cookie` も渡せるのは「札が通らないとき Cookie へ
/// 落ちない」（§5-2）を試すため——正当な CLI は Cookie を持たない。
async fn bearer_request(
    addr: SocketAddr,
    method: &'static str,
    path: String,
    token: String,
    cookie: Option<String>,
) -> (u16, String) {
    let response = tokio::task::spawn_blocking(move || {
        let auth = format!("Bearer {token}");
        let mut headers: Vec<(&str, &str)> = vec![("Authorization", auth.as_str())];
        if let Some(cookie) = cookie.as_deref() {
            headers.push(("Cookie", cookie));
        }
        testkit::request_with(addr, method, &path, None, &headers)
    })
    .await
    .expect("HTTPスレッドが落ちないこと")
    .expect("応答を読めること");
    (response.status, response.body)
}

/// 札で `/ws` へ upgrade する（CLI の役。Cookie は載せない）。
async fn cli_ws(
    addr: SocketAddr,
    token: &str,
) -> Result<
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    tungstenite::Error,
> {
    let request = tungstenite::http::Request::builder()
        .uri(format!("ws://{addr}/ws"))
        .header("Host", addr.to_string())
        .header("Connection", "Upgrade")
        .header("Upgrade", "websocket")
        .header("Sec-WebSocket-Version", "13")
        .header(
            "Sec-WebSocket-Key",
            tungstenite::handshake::client::generate_key(),
        )
        .header("Authorization", format!("Bearer {token}"))
        .body(())
        .expect("要求を組み立てられること");
    tokio_tungstenite::connect_async(request)
        .await
        .map(|(socket, _)| socket)
}

/// upgrade の断りが 401 であることを見る。
fn assert_ws_unauthorized(result: Result<impl Sized, tungstenite::Error>, what: &str) {
    match result {
        Err(tungstenite::Error::Http(response)) => {
            assert_eq!(response.status().as_u16(), 401, "{what}");
        }
        Err(other) => panic!("{what}：401 ではない断られ方でした: {other:?}"),
        Ok(_) => panic!("{what}：通ってしまいました"),
    }
}

#[tokio::test]
async fn cliの札でrestが通り自分のカードだけが見える() {
    for backend in common::backends("tenancy-cli-rest").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;
        let token =
            pairing::issue_token(&arena.db, mine.account_id, "CLI", pairing::TokenKind::Cli)
                .await
                .expect("札を発行できること");

        // 通る。そして絞り込み（§8-6）は Cookie の経路とまったく同じに効く
        let (status, body) = bearer_request(
            arena.addr,
            "GET",
            "/api/sessions".into(),
            token.clone(),
            None,
        )
        .await;
        assert_eq!(status, 200, "[{}] {body}", backend.name);
        let listed: Vec<SessionMeta> = serde_json::from_str(&body).expect("読めること");
        assert_eq!(listed.len(), 1, "[{}] 実際: {body}", backend.name);
        assert_eq!(listed[0].card_id, mine.card_id, "[{}]", backend.name);

        // 他人のカードは名指しでも、でたらめな綴りと**同じ言葉**で断られる
        let (their_status, their_body) = bearer_request(
            arena.addr,
            "GET",
            format!("/api/sessions/{}/transcript", theirs.card_id),
            token.clone(),
            None,
        )
        .await;
        let (unknown_status, unknown_body) = bearer_request(
            arena.addr,
            "GET",
            format!("/api/sessions/{}/transcript", CardId::new()),
            token.clone(),
            None,
        )
        .await;
        assert_eq!(their_status, 404, "[{}] {their_body}", backend.name);
        assert_eq!(their_status, unknown_status, "[{}]", backend.name);
        assert_eq!(
            their_body, unknown_body,
            "[{}] 断り方の差で実在を探れる",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn cliの札でwsも通る() {
    for backend in common::backends("tenancy-cli-ws").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let token =
            pairing::issue_token(&arena.db, mine.account_id, "CLI", pairing::TokenKind::Cli)
                .await
                .expect("札を発行できること");

        // upgrade も同じ middleware を通る（§5-1）。名乗り（Hello）まで届けば通っている
        let mut socket = cli_ws(arena.addr, &token)
            .await
            .expect("札で /ws へ繋げること");
        let deadline = tokio::time::Instant::now() + TIMEOUT;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let next = tokio::time::timeout(remaining, socket.next())
                .await
                .unwrap_or_else(|_| panic!("[{}] Hello が届きませんでした", backend.name));
            match next {
                Some(Ok(tungstenite::Message::Text(text))) => {
                    if matches!(
                        serde_json::from_str::<ServerMessage>(&text),
                        Ok(ServerMessage::Hello { .. })
                    ) {
                        break;
                    }
                }
                Some(Ok(_)) => continue,
                other => panic!("[{}] Hello の前に切れました: {other:?}", backend.name),
            }
        }

        backend.finish().await;
    }
}

#[tokio::test]
async fn agentの札ではブラウザ側の口を通れない() {
    // 用途を分けた意味（§5-3）：PC の札が漏れても、鍵の内側の REST と `/ws` は開かない
    for backend in common::backends("tenancy-agent-kind").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let token =
            pairing::issue_token(&arena.db, mine.account_id, "PC", pairing::TokenKind::Agent)
                .await
                .expect("札を発行できること");

        let (status, body) = bearer_request(
            arena.addr,
            "GET",
            "/api/sessions".into(),
            token.clone(),
            None,
        )
        .await;
        assert_eq!(status, 401, "[{}] {body}", backend.name);
        assert_ws_unauthorized(
            cli_ws(arena.addr, &token).await,
            &format!("[{}] agent の札で /ws", backend.name),
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 他人のpcへ添付を置けない() {
    // `メッセージに画像を添付できるようにする` 設計§3-2。**書く口は帰属を必ず通る。**
    // 読む口（`GET /api/hosts/{host}/…`）と違い、こちらは相手のディスクへ痕跡を残すので、
    // すり抜けると「他人の機械にファイルを置ける」ことになる
    for backend in common::backends("tenancy-attach").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;
        let browser = arena.browser(&mine).await;

        let their_agent_id = arena
            .registry
            .list(theirs.account_id)
            .first()
            .and_then(|meta| meta.agent_id)
            .expect("相手の PC が分かること");
        let my_agent_id = arena
            .registry
            .list(mine.account_id)
            .first()
            .and_then(|meta| meta.agent_id)
            .expect("自分の PC が分かること");

        let (status, body) = browser
            .request(
                "POST",
                &format!(
                    "/api/hosts/{their_agent_id}/attachments?card={}",
                    theirs.card_id
                ),
                Some("dummy"),
            )
            .await;
        assert!(
            status == 403 || status == 404,
            "[{}] 他人の PC へ添付を置けてしまった: {status} {body}",
            backend.name
        );

        // **自分の PC は帰属で断られない。** ここを見ないと、口が丸ごと壊れていても
        // 上の主張だけは通ってしまう
        let (status, body) = browser
            .request(
                "POST",
                &format!("/api/hosts/{my_agent_id}/attachments?card={}", mine.card_id),
                Some("dummy"),
            )
            .await;
        assert!(
            status != 403 && status != 404,
            "[{}] 自分の PC が帰属で断られた: {status} {body}",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 他人のpcの添付を掃けない() {
    // メモ設計§10-2。**掃く口は帰属を必ず通る。** すり抜けると
    // 「他人の機械のファイルを消せる」ことになり、置ける（上のテスト）より重い
    for backend in common::backends("tenancy-sweep").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;
        let browser = arena.browser(&mine).await;

        let their_agent_id = arena
            .registry
            .list(theirs.account_id)
            .first()
            .and_then(|meta| meta.agent_id)
            .expect("相手の PC が分かること");
        let my_agent_id = arena
            .registry
            .list(mine.account_id)
            .first()
            .and_then(|meta| meta.agent_id)
            .expect("自分の PC が分かること");

        // **`apply=true` で試す。** 下見だけを見て通すと、消すほうが素通しでも気づけない
        let (status, body) = browser
            .request(
                "POST",
                &format!("/api/hosts/{their_agent_id}/attachments/sweep?apply=true"),
                Some(""),
            )
            .await;
        assert!(
            status == 403 || status == 404,
            "[{}] 他人の PC の添付を掃けてしまった: {status} {body}",
            backend.name
        );

        // **自分の PC は帰属で断られない。** ここを見ないと、口が丸ごと壊れていても
        // 上の主張だけは通ってしまう
        let (status, body) = browser
            .request(
                "POST",
                &format!("/api/hosts/{my_agent_id}/attachments/sweep"),
                Some(""),
            )
            .await;
        assert!(
            status != 403 && status != 404,
            "[{}] 自分の PC が帰属で断られた: {status} {body}",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 他人の全体メモの画像は読めないし掃けない() {
    // メモ設計§10-1 の【決着】。**全体メモの画像はアカウントに属する**ので、
    // 口と記録の両方で絞る（§8-6 の二重の鍵）。片方だけだと、口を1つ足したときに
    // 素通しの経路が生まれる
    for backend in common::backends("tenancy-memo-blob").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;
        let browser = arena.browser(&mine).await;

        // 相手の画像を1枚、記録へ直に置く
        let theirs_id = server_core::db::memo_blobs::put(
            &backend.db,
            theirs.account_id,
            "image/png",
            vec![1, 2, 3],
            server_core::db::now_ms(),
        )
        .await
        .expect("置けること");

        let (status, body) = browser
            .request("GET", &format!("/api/memo-blobs/{theirs_id}"), None)
            .await;
        assert!(
            status == 403 || status == 404,
            "[{}] 他人の全体メモの画像を読めてしまった: {status} {body}",
            backend.name
        );

        // **自分のぶんは読める。** ここを見ないと、口が丸ごと壊れていても上の主張だけは通る
        let mine_id = server_core::db::memo_blobs::put(
            &backend.db,
            mine.account_id,
            "image/png",
            vec![9],
            server_core::db::now_ms(),
        )
        .await
        .expect("置けること");
        let (status, body) = browser
            .request("GET", &format!("/api/memo-blobs/{mine_id}"), None)
            .await;
        assert!(
            status != 403 && status != 404,
            "[{}] 自分の画像が帰属で断られた: {status} {body}",
            backend.name
        );

        // **掃いても他人のぶんは消えない。** `apply=true` で試す——下見だけ見て通すと、
        // 消すほうが素通しでも気づけない
        let (status, _) = browser
            .request("POST", "/api/memo-blobs/sweep?apply=true", Some(""))
            .await;
        assert_eq!(status, 200, "[{}] 自分の掃除が通らない", backend.name);
        assert!(
            server_core::db::memo_blobs::get(&backend.db, theirs.account_id, theirs_id)
                .await
                .expect("引けること")
                .is_some(),
            "[{}] 他人の画像を掃いてしまった",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn cliの札ではpcの受け口を通れない() {
    // 逆向きも同じ（§5-3）：CLI の札が漏れても `/agent/ws` は開かない
    for backend in common::backends("tenancy-cli-kind").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let token =
            pairing::issue_token(&arena.db, mine.account_id, "CLI", pairing::TokenKind::Cli)
                .await
                .expect("札を発行できること");

        let result =
            common::connect_agent(arena.addr, Some(&token), Some(protocol::a2s::A2S_PROTOCOL))
                .await
                .map(|_| ());
        assert_ws_unauthorized(result, &format!("[{}] cli の札で /agent/ws", backend.name));

        backend.finish().await;
    }
}

#[tokio::test]
async fn 失効した札では通らない() {
    for backend in common::backends("tenancy-cli-revoked").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let token =
            pairing::issue_token(&arena.db, mine.account_id, "CLI", pairing::TokenKind::Cli)
                .await
                .expect("札を発行できること");
        let owner = pairing::resolve_token(&arena.db, &token, pairing::TokenKind::Cli)
            .await
            .expect("引けること")
            .expect("有効であること");
        pairing::revoke_token(&arena.db, owner.token_id)
            .await
            .expect("失効させられること");

        let (status, body) = bearer_request(
            arena.addr,
            "GET",
            "/api/sessions".into(),
            token.clone(),
            None,
        )
        .await;
        assert_eq!(status, 401, "[{}] {body}", backend.name);

        backend.finish().await;
    }
}

#[tokio::test]
async fn 札が通らなくてもcookieへ落ちない() {
    // §5-2 の核心。ここが破れると、失効させた札の持ち主が**たまたま持っている
    // Cookie で通り続け**、「外した」が嘘になる
    for backend in common::backends("tenancy-cli-fallback").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let browser = arena.browser(&mine).await;

        // 前提の裏取り：この Cookie 単体なら通る
        let (status, _) = browser.get("/api/sessions").await;
        assert_eq!(status, 200, "[{}] 入館証が生きていること", backend.name);

        // でたらめな札＋生きた Cookie → 401（Cookie で拾い直さない）
        let (status, body) = bearer_request(
            arena.addr,
            "GET",
            "/api/sessions".into(),
            "adp_detarame".to_string(),
            Some(browser.cookie.clone()),
        )
        .await;
        assert_eq!(
            status, 401,
            "[{}] 札が通らないのに Cookie で通っている: {body}",
            backend.name
        );

        // 失効した札＋生きた Cookie も同じ
        let token =
            pairing::issue_token(&arena.db, mine.account_id, "CLI", pairing::TokenKind::Cli)
                .await
                .expect("札を発行できること");
        let owner = pairing::resolve_token(&arena.db, &token, pairing::TokenKind::Cli)
            .await
            .expect("引けること")
            .expect("有効であること");
        pairing::revoke_token(&arena.db, owner.token_id)
            .await
            .expect("失効させられること");
        let (status, body) = bearer_request(
            arena.addr,
            "GET",
            "/api/sessions".into(),
            token,
            Some(browser.cookie.clone()),
        )
        .await;
        assert_eq!(
            status, 401,
            "[{}] 失効した札が Cookie で生き返っている: {body}",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 他人の枠は並べ替えられない() {
    // 並べ替えの口は**丸ごと受け取って 0 から詰め直す**（並べ替え設計§9-1）ので、
    // 他人の ID が1つ混ざっただけで**他人の並びを書き換えられる**形になりうる。
    // 「1つでも知らない ID があれば1行も書かない」がその防ぎ方で、ここで固定する
    for backend in common::backends("tenancy-project-order").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;
        let browser = arena.browser(&mine).await;

        let first =
            server_core::db::projects::add(&backend.db, mine.account_id, None, "/mine/a", 1)
                .await
                .expect("自分の枠を作れること");
        let second =
            server_core::db::projects::add(&backend.db, mine.account_id, None, "/mine/b", 2)
                .await
                .expect("自分の枠を作れること");
        let theirs_project =
            server_core::db::projects::add(&backend.db, theirs.account_id, None, "/theirs", 3)
                .await
                .expect("よその枠を作れること");

        // ① 他人の枠を混ぜた並べ替えは、**知らない枠と同じ 404**
        let body = serde_json::json!({ "ids": [second.id, theirs_project.id] }).to_string();
        let (status, _) = browser
            .request("PUT", "/api/projects/order", Some(&body))
            .await;
        assert_eq!(
            status, 404,
            "[{}] 他人の枠を並べ替えられてしまった",
            backend.name
        );
        let unknown = serde_json::json!({ "ids": [Uuid::new_v4()] }).to_string();
        let (unknown_status, _) = browser
            .request("PUT", "/api/projects/order", Some(&unknown))
            .await;
        assert_eq!(
            unknown_status, status,
            "[{}] 他人の枠と知らない枠を言い分けている",
            backend.name
        );

        // ② 断られただけでは足りない。**自分の枠も1行も動いていないこと**
        //    （半分だけ入ると、並びが壊れたまま残る）
        let still = server_core::db::projects::get(&backend.db, mine.account_id, second.id)
            .await
            .expect("読めること")
            .expect("自分の枠が残っていること");
        assert_eq!(
            still.position, second.position,
            "[{}] 断ったのに自分の枠が動いている",
            backend.name
        );

        // ③ 相手の枠も無傷であること
        let untouched =
            server_core::db::projects::get(&backend.db, theirs.account_id, theirs_project.id)
                .await
                .expect("読めること")
                .expect("よその枠が残っていること");
        assert_eq!(
            untouched.position, theirs_project.position,
            "[{}] 他人の枠の並びが動いている",
            backend.name
        );

        // ④ 正当な側では通ること（全部断っているだけの実装でも通らないように）
        let body = serde_json::json!({ "ids": [second.id, first.id] }).to_string();
        let (status, _) = browser
            .request("PUT", "/api/projects/order", Some(&body))
            .await;
        assert_eq!(status, 204, "[{}] 自分の枠を並べ替えられない", backend.name);
        let ordered = server_core::db::projects::list(&backend.db, mine.account_id)
            .await
            .expect("読めること");
        let paths: Vec<&str> = ordered.iter().map(|row| row.path.as_str()).collect();
        assert_eq!(
            paths,
            vec!["/mine/b", "/mine/a"],
            "[{}] 渡した順になっていない",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 他人のグループと枠は_グループの口から見えず触れない() {
    for backend in common::backends("tenancy-project-groups").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;
        let browser = arena.browser(&mine).await;

        let ours = server_core::db::projects::add(&backend.db, mine.account_id, None, "/mine", 1)
            .await
            .expect("自分の枠を作れること");
        let their_project =
            server_core::db::projects::add(&backend.db, theirs.account_id, None, "/theirs", 2)
                .await
                .expect("よその枠を作れること");
        let our_group =
            server_core::db::project_groups::create(&backend.db, mine.account_id, "じぶん", &[], 1)
                .await
                .expect("書けること")
                .expect("作れること");
        let their_group = server_core::db::project_groups::create(
            &backend.db,
            theirs.account_id,
            "よそ",
            &[their_project.id],
            1,
        )
        .await
        .expect("書けること")
        .expect("作れること");

        // ① 一覧に他人のグループは出ない
        let (status, body) = browser.get("/api/project-groups").await;
        assert_eq!(status, 200);
        let listed: Vec<serde_json::Value> = serde_json::from_str(&body).expect("読めること");
        assert_eq!(listed.len(), 1, "[{}] 実際: {body}", backend.name);
        assert_eq!(listed[0]["name"], "じぶん");

        // ② 他人のものへの操作は、知らないものと同じ 404・同じ文
        let move_to = |group: Uuid, project: Uuid| {
            serde_json::json!({ "op": "move", "project_ids": [project], "group_id": group })
                .to_string()
        };
        let rename = serde_json::json!({ "name": "のっとり" }).to_string();
        let asks = |group: Uuid, project: Uuid| {
            vec![
                (
                    "PUT",
                    format!("/api/project-groups/{group}"),
                    Some(rename.clone()),
                ),
                ("DELETE", format!("/api/project-groups/{group}"), None),
                (
                    "POST",
                    "/api/project-groups".to_string(),
                    Some(
                        serde_json::json!({ "name": "混ぜる", "project_ids": [project] })
                            .to_string(),
                    ),
                ),
                (
                    "PUT",
                    "/api/projects/layout".to_string(),
                    Some(move_to(group, ours.id)),
                ),
                (
                    "PUT",
                    "/api/projects/layout".to_string(),
                    Some(move_to(our_group.id, project)),
                ),
                (
                    "PUT",
                    "/api/projects/layout".to_string(),
                    Some(
                        serde_json::json!({
                            "op": "order", "group_id": group, "project_ids": [ours.id],
                        })
                        .to_string(),
                    ),
                ),
                (
                    "PUT",
                    "/api/projects/layout".to_string(),
                    Some(
                        serde_json::json!({
                            "op": "order", "group_id": null, "project_ids": [project],
                        })
                        .to_string(),
                    ),
                ),
                (
                    "PUT",
                    "/api/projects/layout".to_string(),
                    Some(serde_json::json!({ "op": "groups", "group_ids": [group] }).to_string()),
                ),
            ]
        };
        let foreign = asks(their_group.id, their_project.id);
        let unknown = asks(Uuid::new_v4(), Uuid::new_v4());
        for ((method, path, body), (_, unknown_path, unknown_body)) in
            foreign.into_iter().zip(unknown)
        {
            let refused = browser.request(method, &path, body.as_deref()).await;
            assert_eq!(
                refused.0, 404,
                "[{}] {method} {path} が他人のものに届いた",
                backend.name
            );
            assert_eq!(
                browser
                    .request(method, &unknown_path, unknown_body.as_deref())
                    .await,
                refused,
                "[{}] {method} {path}: 他人のものと知らないものを言い分けている",
                backend.name
            );
        }

        // ③ 相手も自分も無傷であること
        let groups = server_core::db::project_groups::list(&backend.db, theirs.account_id)
            .await
            .expect("読めること");
        assert_eq!(groups, vec![their_group.clone()], "[{}]", backend.name);
        let still =
            server_core::db::projects::get(&backend.db, theirs.account_id, their_project.id)
                .await
                .expect("読めること")
                .expect("残っていること");
        assert_eq!(still.group_id, Some(their_group.id), "[{}]", backend.name);
        assert_eq!(still.position, their_project.position);
        let groups = server_core::db::project_groups::list(&backend.db, mine.account_id)
            .await
            .expect("読めること");
        assert_eq!(groups, vec![our_group.clone()], "[{}]", backend.name);

        // ④ 正当な側では通ること。名前の重なりはアカウントの中だけで見る
        let create = serde_json::json!({ "name": "よそ", "project_ids": [ours.id] }).to_string();
        let (status, body) = browser
            .request("POST", "/api/project-groups", Some(&create))
            .await;
        assert_eq!(status, 200, "[{}] {body}", backend.name);
        let made: serde_json::Value = serde_json::from_str(&body).expect("読めること");
        let made = made["id"].as_str().expect("ID があること").to_string();
        let layout = serde_json::json!({ "op": "groups", "group_ids": [made] }).to_string();
        for (method, path, body) in [
            ("PUT", "/api/projects/layout".to_string(), Some(layout)),
            (
                "PUT",
                format!("/api/project-groups/{}", our_group.id),
                Some(rename.clone()),
            ),
            (
                "DELETE",
                format!("/api/project-groups/{}", our_group.id),
                None,
            ),
        ] {
            let (status, text) = browser.request(method, &path, body.as_deref()).await;
            assert_eq!(status, 204, "[{}] {method} {path}: {text}", backend.name);
        }

        backend.finish().await;
    }
}

#[tokio::test]
async fn 他人のカードは並べ替えられない() {
    // カードの並びは**枠の中で閉じている**ので、宛先の枠を要求の側で名指しする。
    // 自分の枠を名指しても、そこに居ないカード（＝他人のカード）は通らないこと
    for backend in common::backends("tenancy-session-order").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;
        let browser = arena.browser(&mine).await;

        let listed = arena.registry.list(mine.account_id);
        let ours = listed.first().expect("自分のカードが1枚あること");
        let host = ours
            .agent_id
            .map(|id| id.0.to_string())
            .unwrap_or_else(|| "local".to_string());
        let path = ours.project.0.clone();

        let before = arena
            .registry
            .list(theirs.account_id)
            .first()
            .expect("よそのカードが1枚あること")
            .position;

        // ① 他人のカードを混ぜた並べ替えは、**知らないカードと同じ 404**
        let body = serde_json::json!({
            "host": host,
            "path": path,
            "card_ids": [theirs.card_id],
        })
        .to_string();
        let (status, _) = browser
            .request("PUT", "/api/sessions/order", Some(&body))
            .await;
        assert_eq!(
            status, 404,
            "[{}] 他人のカードを並べ替えられてしまった",
            backend.name
        );
        let unknown = serde_json::json!({
            "host": host,
            "path": path,
            "card_ids": [Uuid::new_v4()],
        })
        .to_string();
        let (unknown_status, _) = browser
            .request("PUT", "/api/sessions/order", Some(&unknown))
            .await;
        assert_eq!(
            unknown_status, status,
            "[{}] 他人のカードと知らないカードを言い分けている",
            backend.name
        );

        // ② 相手のカードが無傷であること
        let after = arena
            .registry
            .list(theirs.account_id)
            .first()
            .expect("よそのカードが残っていること")
            .position;
        assert_eq!(
            after, before,
            "[{}] 他人のカードの並びが動いている",
            backend.name
        );

        // ③ 正当な側では通ること
        let body = serde_json::json!({
            "host": host,
            "path": path,
            "card_ids": [mine.card_id],
        })
        .to_string();
        let (status, _) = browser
            .request("PUT", "/api/sessions/order", Some(&body))
            .await;
        assert_eq!(
            status, 204,
            "[{}] 自分のカードを並べ替えられない",
            backend.name
        );

        backend.finish().await;
    }
}

/// 他人の CLI セッションは呼び戻せない（名前付け設計§11-4）。
///
/// # なぜ専用のテストが要るのか
///
/// `RecallSession` は**カードIDを運ばない**。`target_card` は「カードを名指しする口」に
/// 門をかける仕組みなので、この口はそこを素通りする——**記録を引くところで
/// `account_id` を条件に入れていないと、他人のセッションで本物の claude が起動する。**
///
/// 越境の配列（`他人のカードへの購読と操作は全部断られる`）には載せられない。
/// あちらは `card_id` を持つ口のためのもので、こちらは形が違う。
#[tokio::test]
async fn 他人のセッションは呼び戻せない() {
    for backend in common::backends("tenancy-recall").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, mut their_agent) = arena.tenant("よそのひと").await;

        // **呼び戻し先を持つカードを相手側に作る。** 既定の標本は
        // `claude_session_id` を持たないので、そのままだと「呼び戻す先が無い」で
        // 断られ、帰属で断られたのかが区別できない
        let 相手のセッション = protocol::ClaudeSessionId::new();
        let mut theirs_meta = common::meta(theirs.card_id);
        theirs_meta.claude_session_id = Some(相手のセッション);
        their_agent
            .send(&AgentMessage::SessionUpsert {
                session: Box::new(theirs_meta),
            })
            .await;
        // 記録に載るまで待つ（載る前に撃つと、無いから断られたのか帰属で断られたのかが
        // 区別できない）
        for _ in 0..100 {
            let listed = arena.registry.list(theirs.account_id);
            if listed
                .iter()
                .any(|meta| meta.claude_session_id == Some(相手のセッション))
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }

        let mut browser = arena.browser(&mine).await;
        browser
            .send(&ClientMessage::RecallSession {
                claude_session_id: 相手のセッション,
                permission_mode: None,
                agent_id: None,
            })
            .await;

        // **他人のセッションでも知らないセッションでも同じ言葉**
        let error = browser
            .wait_for("呼び戻しの断り", |message| {
                matches!(message, ServerMessage::Error { .. })
            })
            .await;
        match error {
            ServerMessage::Error { message, .. } => assert_eq!(
                message, "セッションが見つかりません",
                "[{}] 他人のセッションと知らないセッションを呼び分けている",
                backend.name
            ),
            other => panic!("[{}] 断りが返らなかった: {other:?}", backend.name),
        }

        // 相手のカードが無傷であること（増えていない）
        let theirs_after = arena.wait_for_listed(theirs.account_id, 1).await;
        assert_eq!(
            theirs_after.len(),
            1,
            "[{}] 相手のカードが増えている",
            backend.name
        );
        backend.finish().await;
    }
}

/// 過去のセッションの一覧に、他人のぶんが混ざらない（名前付け設計§11-4）。
#[tokio::test]
async fn 他人の過去のセッションは一覧に出ない() {
    for backend in common::backends("tenancy-past").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, mut their_agent) = arena.tenant("よそのひと").await;

        // 相手側に、**外した（＝過去の）カード**を1枚作る
        let 相手のセッション = protocol::ClaudeSessionId::new();
        let mut theirs_meta = common::meta(theirs.card_id);
        theirs_meta.claude_session_id = Some(相手のセッション);
        theirs_meta.status = protocol::SessionStatus::Ended { ok: true };
        their_agent
            .send(&AgentMessage::SessionUpsert {
                session: Box::new(theirs_meta),
            })
            .await;
        for _ in 0..100 {
            if arena
                .registry
                .list(theirs.account_id)
                .iter()
                .any(|meta| meta.claude_session_id == Some(相手のセッション))
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }

        let browser = arena.browser(&mine).await;
        let (status, body) = browser.get("/api/sessions/past").await;
        assert_eq!(status, 200, "[{}] 自分の一覧が引けない", backend.name);
        assert!(
            !body.contains(&相手のセッション.to_string()),
            "[{}] 他人の過去のセッションが一覧に出ている",
            backend.name
        );

        // **枠を名指ししても越えられない。** 絞り込みはアカウントを引いたあとに
        // 掛かるので、他人の枠を指定しても自分のぶんしか見えない——ここを
        // アカウントより先に効かせると、枠を総当たりして他人の記録を覗ける
        let 相手の枠 = format!(
            "/api/sessions/past?host=local&project={}",
            common::meta(theirs.card_id).project.0
        );
        let (status, body) = browser.get(&相手の枠).await;
        assert_eq!(status, 200, "[{}] 枠を指定した一覧が引けない", backend.name);
        assert!(
            !body.contains(&相手のセッション.to_string()),
            "[{}] 枠を名指しすると他人の過去のセッションが出る",
            backend.name
        );
        backend.finish().await;
    }
}

/// 他人の知らせは、一覧にも未読の数にも出ない（トーストとベル設計§4-2）。
///
/// **ベルは記録に残るので、越境すると後からいくらでも読める。** カード単位の断りは
/// メモリだけなので画面を閉じれば消えるが、こちらは残り続ける——だから総当たりへ足す。
#[tokio::test]
async fn 他人の知らせは一覧にも未読にも出ない() {
    for backend in common::backends("tenancy-notices").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;

        // 相手側にだけ知らせを1件積む。**記録へ直に積む**——`apply()` 経由だと
        // 報告の届く順を待つことになり、この総当たりの主題（絞り込み）がぼやける
        server_core::db::notices::push(
            &backend.db,
            theirs.account_id,
            None,
            "error",
            "other",
            "よそのひとの知らせ",
            server_core::db::now_ms(),
        )
        .await
        .expect("積めること");

        let browser = arena.browser(&mine).await;
        let (status, body) = browser.get("/api/notices").await;
        assert_eq!(status, 200, "[{}] 自分の知らせが引けない", backend.name);
        assert!(
            !body.contains("よそのひとの知らせ"),
            "[{}] 他人の知らせが一覧に出ている",
            backend.name
        );
        assert!(
            body.contains("\"unread_count\":0"),
            "[{}] 未読の数に他人のぶんが入っている：{body}",
            backend.name
        );

        backend.finish().await;
    }
}

/// **他人のメモは、宛先を知っていても出てこない**（メモ設計§12-3・要件14）。
///
/// # なぜ `crossings` に乗らないのか
///
/// 設計§12-3 は「セッション宛ては `crossings` に乗る」と書いているが、**乗らない。**
/// `crossings` は `expect_refused`——**断られること**を見る形で、断りの文言まで
/// 突き合わせている。ところがメモの口は**カードIDを運ばない**ので `target_card` の
/// 門が効かず、サーバは断らない。**空の一覧を返す。**
///
/// これは抜けではなく、**メモが「断る」ではなく「絞り込む」で守られている**という
/// ことである。他人の `ClaudeSessionId` を宛先にしてメモを書くこと自体は害が無い
/// ——書けるのは**自分のアカウントの記録**で、相手からは1行も見えない。
/// 確かめるべきは**絞り込みが効いていること**なので、知らせと同じ形になる。
///
/// **宛先2つとも見る。** 全体宛てだけ、あるいはセッション宛てだけ絞れていても
/// 分離は成立しない。
#[tokio::test]
async fn 他人のメモは宛先を知っていても出てこない() {
    for backend in common::backends("tenancy-memos").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;

        // **相手の宛先を、こちらが知っている**という前提を作る。ID を知られること
        // 自体は防げないので、知られても漏れないことを見る
        let their_session = protocol::ClaudeSessionId::new();

        // 相手側にだけ2件積む。**記録へ直に積む**——口を通すと、この総当たりの
        // 主題（絞り込み）が段取りの成否でぼやける
        for (kind, session, body) in [
            (
                server_core::db::memos::TARGET_GLOBAL,
                None,
                "よそのひとの全体メモ",
            ),
            (
                server_core::db::memos::TARGET_SESSION,
                Some(their_session.0),
                "よそのひとのセッションメモ",
            ),
        ] {
            server_core::db::memos::add(
                &backend.db,
                theirs.account_id,
                kind,
                session,
                serde_json::json!({ "text": body }),
            )
            .await
            .expect("積めること");
        }

        let mut browser = arena.browser(&mine).await;

        // 宛先2つとも、こちらから引くと**空**であること
        for (what, target) in [
            ("全体宛て", AnnotationTarget::Global),
            (
                "セッション宛て",
                AnnotationTarget::Session {
                    claude_session_id: their_session,
                },
            ),
        ] {
            browser
                .send(&ClientMessage::MemoList {
                    target: target.clone(),
                })
                .await;
            let received = browser
                .wait_for(what, |message| {
                    matches!(message, ServerMessage::Memos { .. })
                })
                .await;
            let ServerMessage::Memos { memos, .. } = received else {
                unreachable!()
            };
            assert!(
                memos.is_empty(),
                "[{}] {what}：他人のメモが出ている（{} 件）",
                backend.name,
                memos.len()
            );
        }

        // **こちらが同じ宛先へ書いても、相手のものは混ざらない。**
        // 2列（`target_kind` と `target_session_id`）の組で絞れていないと、
        // ここで相手のぶんが釣れる
        browser
            .send(&ClientMessage::MemoAdd {
                target: AnnotationTarget::Session {
                    claude_session_id: their_session,
                },
                body: serde_json::json!({ "text": "わたしのメモ" }),
            })
            .await;
        let received = browser
            .wait_for("書いたあと", |message| {
                matches!(message, ServerMessage::Memos { .. })
            })
            .await;
        let ServerMessage::Memos { memos, .. } = received else {
            unreachable!()
        };
        assert_eq!(
            memos.len(),
            1,
            "[{}] 自分のぶんだけが見えるはず（実際: {memos:?}）",
            backend.name
        );

        backend.finish().await;
    }
}

/// **他人の PC の使用上限は読めないこと**（status設計「保管」）。
///
/// # なぜ `crossings` に乗らないのか
///
/// 使用上限は**カードIDを運ばない**ので `target_card` の門が効かない。しかも**読む口が
/// REST（PC の一覧）だけ**で、`ClientMessage` が無いから「断られる」形にもならない。
/// メモと同じく、**守っているのは「断る」ではなく「絞り込む」**である。
///
/// 絞り込みの実体は**保管の鍵に `account_id` が入っていること**で、読む口
/// （`rate_limits_of`）も `agents_of` も同じ鍵で引く。
///
/// # 断る側だけでは足りない
///
/// **全部空を返す実装でも「他人のが見えない」は通る。** だから**自分のぶんが見えること**を
/// 対で置く——ここを外すと、分離が成立しているのか機能が死んでいるのか区別が付かない。
#[tokio::test]
async fn 他人のPCの使用上限は読めない() {
    for backend in common::backends("tenancy-rate-limits").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, _mine_agent) = arena.tenant("わたし").await;
        let (theirs, _their_agent) = arena.tenant("よそのひと").await;

        // **それぞれの PC を DB から引く**（`tenant()` が繋いだときに行が出来ている）。
        // **架空の id で流すと `agents_of` が1行も返さず、検査が空振りする**
        let agent_of = |account_id: Uuid| {
            let db = backend.db.clone();
            async move {
                use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};
                server_core::db::entity::agents::Entity::find()
                    .filter(server_core::db::entity::agents::Column::AccountId.eq(account_id))
                    .one(&db)
                    .await
                    .expect("PC の行を読めること")
                    .expect("PC の行が在ること")
                    .id
            }
        };
        let 私のPC = protocol::AgentId(agent_of(mine.account_id).await);
        let 相手のPC = protocol::AgentId(agent_of(theirs.account_id).await);

        // **相手の PC からだけ流す**
        arena
            .registry
            .apply(
                &server_core::registry::ReportOrigin {
                    account_id: theirs.account_id,
                    agent_id: Some(相手のPC),
                    account: None,
                },
                ServerMessage::RateLimits {
                    agent_id: None,
                    login: None,
                    limits: protocol::RateLimits {
                        windows: vec![protocol::RateLimitWindow {
                            name: "five_hour".to_string(),
                            used_percentage: 91,
                            resets_at: 1_000,
                        }],
                    },
                },
            )
            .await;

        // **断る側**：こちらの鍵では引けない（相手の PC を名指ししても）
        assert!(
            arena
                .registry
                .rate_limits_of(mine.account_id, Some(相手のPC))
                .is_none(),
            "[{}] 他人の PC の使用上限が、こちらのアカウントの鍵で読めている",
            backend.name
        );

        // **REST も同じ**。こちらの一覧に相手の値は乗らない
        let 私の一覧 = server_core::account::agents_of(&arena.hub, mine.account_id)
            .await
            .expect("PC の一覧を引けること");
        assert!(
            私の一覧.iter().all(|view| view.rate_limits.is_none()),
            "[{}] こちらの PC 一覧に他人の使用上限が乗っている: {:?}",
            backend.name,
            私の一覧
                .iter()
                .map(|view| &view.rate_limits)
                .collect::<Vec<_>>()
        );

        // **通る側**：自分の PC から流したものは、REST にちゃんと乗る。
        // **ここが無いと、全部空を返す実装でも上の検査が通る**
        arena
            .registry
            .apply(
                &server_core::registry::ReportOrigin {
                    account_id: mine.account_id,
                    agent_id: Some(私のPC),
                    account: None,
                },
                ServerMessage::RateLimits {
                    agent_id: None,
                    login: None,
                    limits: protocol::RateLimits {
                        windows: vec![protocol::RateLimitWindow {
                            name: "five_hour".to_string(),
                            used_percentage: 41,
                            resets_at: 1_000,
                        }],
                    },
                },
            )
            .await;
        let 私の一覧 = server_core::account::agents_of(&arena.hub, mine.account_id)
            .await
            .expect("PC の一覧を引けること");
        let 乗っている = 私の一覧
            .iter()
            .filter_map(|view| view.rate_limits.as_ref())
            .flat_map(|limits| limits.windows.iter().map(|w| w.used_percentage))
            .collect::<Vec<_>>();
        assert_eq!(
            乗っている,
            vec![41],
            "[{}] 自分の PC の使用上限が REST に乗っていない（初期スナップショットの経路が切れている）",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 他人のPCの在否の便は届かない() {
    for backend in common::backends("tenancy-presence").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, mine_agent) = arena.tenant("わたし").await;

        let mut browser = arena.browser(&mine).await;
        browser
            .wait_for("入場の挨拶", |message| {
                matches!(message, ServerMessage::Hello { .. })
            })
            .await;

        let agent_of = |account_id: Uuid| {
            let db = backend.db.clone();
            async move {
                use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};
                protocol::AgentId(
                    server_core::db::entity::agents::Entity::find()
                        .filter(server_core::db::entity::agents::Column::AccountId.eq(account_id))
                        .one(&db)
                        .await
                        .expect("PC の行を読めること")
                        .expect("PC の行が在ること")
                        .id,
                )
            }
        };
        let 私のPC = agent_of(mine.account_id).await;

        let mut 全体の配信 = arena.registry.subscribe_events();
        let (theirs, 相手のソケット) = arena.tenant("よそのひと").await;
        let 相手のPC = agent_of(theirs.account_id).await;
        drop(相手のソケット);

        let deadline = tokio::time::Instant::now() + TIMEOUT;
        loop {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(left, 全体の配信.recv()).await {
                Ok(Ok(server_core::registry::AccountEvent {
                    account_id,
                    message:
                        ServerMessage::AgentPresence {
                            agent_id,
                            connected: false,
                        },
                })) if account_id == theirs.account_id && agent_id == 相手のPC => break,
                Ok(_) => continue,
                Err(_) => panic!(
                    "[{}] 相手の PC の切れた便が、サーバから配られませんでした",
                    backend.name
                ),
            }
        }

        drop(mine_agent);
        let 届いた先 = std::cell::RefCell::new(Vec::new());
        browser
            .wait_for("自分の PC の切れた便", |message| {
                let ServerMessage::AgentPresence {
                    agent_id,
                    connected,
                } = message
                else {
                    return false;
                };
                届いた先.borrow_mut().push(*agent_id);
                *agent_id == 私のPC && !*connected
            })
            .await;
        assert!(
            届いた先.borrow().iter().all(|id| *id == 私のPC),
            "[{}] 他人の PC の在否の便が、こちらのブラウザへ届いている: {:?}",
            backend.name,
            届いた先.borrow()
        );

        backend.finish().await;
    }
}

/// **眠っているカードへの操作は、持ち主にだけ理由つきで断る。**
///
/// 「見つかりません」と言うと、起こせるものを「もう無い」と読ませる。ただし事情を言い分けてよい
/// のは持ち主の確認を通った後だけで、**他人のカードには眠っていても同じ言葉のまま**——
/// 言い分けると、IDの総当たりで他人のカードの存在を調べられる。
#[tokio::test]
async fn 自分の眠っているカードへの操作は理由つきで断られ他人のカードは言い分けない() {
    use protocol::ws::ErrorKind;

    async fn 眠らせる(arena: &Arena, tenant: &Tenant, mut agent: common::SessionHostSocket) {
        agent
            .send(&AgentMessage::SessionUpsert {
                session: Box::new(SessionMeta {
                    claude_session_id: Some(protocol::ClaudeSessionId::new()),
                    ..common::meta(tenant.card_id)
                }),
            })
            .await;
        let deadline = tokio::time::Instant::now() + TIMEOUT;
        while arena
            .registry
            .get(tenant.card_id)
            .is_none_or(|record| record.meta().claude_session_id.is_none())
        {
            assert!(
                tokio::time::Instant::now() < deadline,
                "戻す先を記録に載せられませんでした"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        drop(agent);
        while arena
            .registry
            .get(tenant.card_id)
            .is_some_and(|record| record.meta().agent_connected)
        {
            assert!(
                tokio::time::Instant::now() < deadline,
                "PC を切っても接続断にならない"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn 断りを受け取る(
        browser: &mut Browser,
        message: ClientMessage,
        card_id: CardId,
    ) -> (String, ErrorKind) {
        browser.send(&message).await;
        let got = browser
            .wait_for("カードを名指しした断り", |message| {
                matches!(
                    message,
                    ServerMessage::Error { card_id: Some(id), .. } if *id == card_id
                ) || matches!(
                    message,
                    ServerMessage::RewindOutcome { card_id: id, .. } if *id == card_id
                ) || matches!(
                    message,
                    ServerMessage::PromptResult { card_id: id, .. } if *id == card_id
                )
            })
            .await;
        match got {
            ServerMessage::Error { message, kind, .. } => (message, kind),
            ServerMessage::PromptResult {
                ok, op, message, ..
            } => {
                assert!(!ok, "確認への答えの断りが成功になっている");
                assert!(op.is_some(), "断りは頼んだ画面の印を持って返る");
                let kind = if message == "セッションが見つかりません" {
                    ErrorKind::NotFound
                } else {
                    ErrorKind::Other
                };
                (message, kind)
            }
            ServerMessage::RewindOutcome { outcome, op, .. } => {
                assert!(!outcome.ok, "巻き戻しの断りが成功になっている");
                assert!(op.is_some(), "断りは頼んだ画面の印を持って返る");
                let kind = if outcome.message == "セッションが見つかりません" {
                    ErrorKind::NotFound
                } else {
                    ErrorKind::Other
                };
                (outcome.message, kind)
            }
            _ => unreachable!(),
        }
    }

    for backend in common::backends("tenancy-bodiless").await {
        let arena = Arena::start(backend.db.clone()).await;
        let (mine, mine_agent) = arena.tenant("わたし").await;
        let (theirs, their_agent) = arena.tenant("よそのひと").await;
        眠らせる(&arena, &mine, mine_agent).await;
        眠らせる(&arena, &theirs, their_agent).await;
        let mut browser = arena.browser(&mine).await;

        let 操作 = |card_id: CardId| {
            [
                (
                    "端末の購読",
                    ClientMessage::SubPty {
                        card_id,
                        cols: 80,
                        rows: 24,
                    },
                    ErrorKind::SubPty,
                ),
                (
                    "権限モードの切替",
                    ClientMessage::SetPermissionMode {
                        card_id,
                        mode: protocol::PermissionMode::new("plan"),
                    },
                    ErrorKind::PermissionMode,
                ),
                (
                    "モデルの切替",
                    ClientMessage::SetModel {
                        card_id,
                        model: protocol::ModelId::new("opus"),
                    },
                    ErrorKind::Model,
                ),
                (
                    "エフォートの切替",
                    ClientMessage::SetEffort {
                        card_id,
                        level: "max".to_string(),
                    },
                    ErrorKind::Effort,
                ),
                (
                    "確認への答え",
                    ClientMessage::AnswerPrompt {
                        card_id,
                        request_id: "x".to_string(),
                        answer: protocol::PromptAnswer::Allow { suggestion: None },
                        op: Some(protocol::ws::OpId::new()),
                    },
                    ErrorKind::Other,
                ),
                (
                    "巻き戻し",
                    ClientMessage::Rewind {
                        card_id,
                        target: protocol::RewindTarget {
                            nth_from_latest: 0,
                            text_head: "こんにちは".to_string(),
                            same_text_after: None,
                        },
                        action: protocol::RewindAction::RestoreBoth,
                        op: Some(protocol::ws::OpId::new()),
                    },
                    ErrorKind::Other,
                ),
                (
                    "指示の送信",
                    ClientMessage::SendInput {
                        card_id,
                        text: "こんにちは".to_string(),
                        attachments: Vec::new(),
                        attachments_at: Vec::new(),
                        op: None,
                    },
                    ErrorKind::SendInput,
                ),
            ]
        };

        for (what, message, kind) in 操作(mine.card_id) {
            let (text, got) = 断りを受け取る(&mut browser, message, mine.card_id).await;
            assert_eq!(
                got, kind,
                "[{}] {what}：断りの種別が操作とずれている",
                backend.name
            );
            assert!(
                text.contains("眠っているか、PC との接続が切れています"),
                "[{}] {what}：眠っていると言っていない: {text}",
                backend.name
            );
            assert!(
                text.contains("『復旧』"),
                "[{}] {what}：次にすることを言っていない: {text}",
                backend.name
            );
            assert!(
                !text.contains("見つかりません"),
                "[{}] {what}：眠っているカードを「無い」と読ませている: {text}",
                backend.name
            );
        }

        for (what, message, _) in 操作(theirs.card_id) {
            let (text, got) = 断りを受け取る(&mut browser, message, theirs.card_id).await;
            assert_eq!(
                text, "セッションが見つかりません",
                "[{}] {what}：他人の眠っているカードだと分かる断り方になっている",
                backend.name
            );
            assert_eq!(got, ErrorKind::NotFound, "[{}] {what}", backend.name);
        }

        backend.finish().await;
    }
}
