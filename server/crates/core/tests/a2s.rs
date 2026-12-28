//! セッションホストとサーバをネットワークで隔てて通す（セルフホスト化設計§4〜§6、テスト計画フェーズ3）。
//!
//! **同じプロセスの中で2つの役を立て、本物の WebSocket で繋ぐ**（§15-2 #1）。ローカル
//! モードのテストが「両方が同じ物を触る」形なのに対し、こちらは経路が
//! `parser → agent → A2S → server → DB → ブラウザ配信` へ伸びる。伸びた区間でしか
//! 起きない壊れ方——ack を待たずに位置が進む、切断で履歴が飛ぶ、指示が届かない——を
//! ここで捕まえる。
//!
//! 本物の claude は起こさない（擬似 claude と JSONL の直書き）。実 CLI 経由の確認は
//! `real_cli.rs` を agent 経由へ改修するフェーズ4 の担当。

#![allow(non_snake_case)]

mod common;

use protocol::{CardId, SessionStatus, TreeNode};
use server_core::{
    db::{pairing, settings as db_settings},
    gateway::{RemoteSessionHost, SessionHostHub},
    registry::{NoticeLimits, SessionRegistry},
    session_host::SessionHost,
};
use session_host_core::{
    config::SessionHostConfig,
    events::{EventSink, TranscriptReport},
    link::{Limits, LinkConfig, SessionHostLink},
    offsets::OffsetStore,
    session::SessionManager,
};
use std::{
    collections::HashMap,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

/// 畳みを見るテストのカードごとの上限（イシュー設計§4-1）。
///
/// ふつうの流れ（3ノード）では超えず、切断中に書き足すぶん（12ノード）では超える。
const FOLD_CARD_NODES: usize = 6;
/// 切断中に書き足すノード数。上限の2倍で、**畳まないと収まらない**大きさ。
const FOLD_APPEND: usize = 12;

const WINDOW: usize = 2000;
const TIMEOUT: Duration = Duration::from_secs(20);
/// テストの履歴同期間隔（秒）。既定の20秒だと1本ごとにそれだけ待つことになる
const SYNC_SECS: u64 = 1;
/// テストの画面更新間隔（ミリ秒）。同じ理由で詰める（既定は20秒。設計§13-3）
const SCREEN_MS: u64 = 100;

/// 線の上を覗き見する中継（検収条件「生 JSONL が流れない」の検査用）。
///
/// # なぜ素朴なバイト検査では足りないのか
///
/// WebSocket の**クライアント→サーバ方向は payload がマスクされる**（XOR）。生の
/// バイト列を眺めても平文は現れないので、「JSONL の行が流れていないこと」を素朴な
/// 文字列検索で確かめると、**何も流れていなくても通ってしまう**。ここではフレームを
/// 解いてマスクを外し、**実際に運ばれた中身**を記録する。
mod wire {
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    };
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::sync::broadcast;

    /// 覗き見しながら中継する相手。
    pub struct Sniffer {
        pub addr: std::net::SocketAddr,
        /// セッションホスト → サーバ方向に流れた文字フレーム
        pub sent: Arc<Mutex<Vec<String>>>,
        cut: broadcast::Sender<()>,
        /// 立っている間は**新しい接続も通さない**（下記）
        blocked: AtomicBool,
        /// サーバ → セッションホスト方向だけを堰き止める（下記 [`Sniffer::hold`]）
        held: tokio::sync::watch::Sender<bool>,
    }

    impl Sniffer {
        pub async fn start(upstream: std::net::SocketAddr) -> Arc<Self> {
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .expect("空きポートで待ち受けられること");
            let addr = listener.local_addr().expect("待ち受け先を取れること");
            let (cut, _) = broadcast::channel(8);
            let (held, _) = tokio::sync::watch::channel(false);
            let sniffer = Arc::new(Self {
                addr,
                sent: Arc::new(Mutex::new(Vec::new())),
                cut,
                blocked: AtomicBool::new(false),
                held,
            });

            let accepting = Arc::clone(&sniffer);
            tokio::spawn(async move {
                while let Ok((downstream, _)) = listener.accept().await {
                    // 塞いでいる間は繋がせない。**繋ぎ直しを止められないと、
                    // 「切れている状態」を観測できない**（下記 [`Sniffer::block`]）
                    if accepting.blocked.load(Ordering::SeqCst) {
                        drop(downstream);
                        continue;
                    }
                    let Ok(up) = tokio::net::TcpStream::connect(upstream).await else {
                        continue;
                    };
                    let (down_read, down_write) = downstream.into_split();
                    let (up_read, up_write) = up.into_split();
                    let sent = Arc::clone(&accepting.sent);
                    let mut cut_a = accepting.cut.subscribe();
                    let mut cut_b = accepting.cut.subscribe();
                    let held = accepting.held.subscribe();
                    tokio::spawn(async move {
                        tokio::select! {
                            _ = pump(down_read, up_write, Some(sent), None) => {}
                            _ = cut_a.recv() => {}
                        }
                    });
                    tokio::spawn(async move {
                        tokio::select! {
                            _ = pump(up_read, down_write, None, Some(held)) => {}
                            _ = cut_b.recv() => {}
                        }
                    });
                }
            });
            sniffer
        }

        /// いま繋がっているものを切る（電波断・スリープの再現）。
        pub fn cut(&self) {
            let _ = self.cut.send(());
        }

        /// 切ったうえで、**繋ぎ直しも通さない**（電波が戻らない状態）。
        ///
        /// # なぜ塞ぐ必要があるのか
        ///
        /// セッションホストは1度目の繋ぎ直しを待たずに試す（設計§6-3 の指数バックオフは
        /// **失敗してから**効く）。切っただけだと数十ミリ秒で戻ってしまい、
        /// 「接続断の印が付く」ことを観測できるかどうかが実行環境の速さ次第になる。
        /// 実際、塞がずに書いていたテストは**単体で走らせると必ず落ちる**状態だった。
        pub fn block(&self) {
            self.blocked.store(true, Ordering::SeqCst);
            self.cut();
        }

        /// また通す（電波が戻る）。
        pub fn unblock(&self) {
            self.blocked.store(false, Ordering::SeqCst);
        }

        /// **サーバ → セッションホスト方向だけ**を堰き止める（受け手が読まない状態）。
        ///
        /// # なぜ `cut` や `block` では代わりにならないか
        ///
        /// あちらは接続ごと落とすので、詰まりではなく**切断**になる。ここで作りたいのは
        /// 「繋がってはいるが、書いたものが相手へ流れていかない」状態——サーバ側の
        /// 書き手が `sink.send()` の途中で止まり、待ち行列が埋まっていく形である。
        /// **これがこのイシューの現場で起きていたこと**で、詰まりを作れないと
        /// 「約束は捨てない」も「詰まったら理由を残して畳む」も一度も踏めない。
        ///
        /// 相手が読まないだけでは足りない（送信バッファが数百 KiB 吸ってしまう）ので、
        /// 呼ぶ側はバッファより大きいものを1通流し込むこと。
        pub fn hold(&self) {
            let _ = self.held.send(true);
        }

        /// また流す。
        pub fn release(&self) {
            let _ = self.held.send(false);
        }

        pub fn sent_frames(&self) -> Vec<String> {
            self.sent.lock().expect("ロックが壊れていない").clone()
        }
    }

    /// 片方向を中継しつつ、文字フレームを記録する。
    async fn pump(
        mut from: tokio::net::tcp::OwnedReadHalf,
        mut to: tokio::net::tcp::OwnedWriteHalf,
        record: Option<Arc<Mutex<Vec<String>>>>,
        mut held: Option<tokio::sync::watch::Receiver<bool>>,
    ) {
        let mut buffer = Vec::new();
        let mut handshake_done = false;
        let mut chunk = vec![0u8; 16 * 1024];
        loop {
            // 堰き止められている間は**読まない**。読まなければ送り元（サーバ）の
            // 書き込みが詰まる——落とすのではなく詰まらせるのが狙い
            if let Some(held) = &mut held {
                while *held.borrow_and_update() {
                    if held.changed().await.is_err() {
                        return;
                    }
                }
            }
            let read = match from.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(read) => read,
            };
            if to.write_all(&chunk[..read]).await.is_err() {
                return;
            }
            let Some(record) = &record else { continue };

            buffer.extend_from_slice(&chunk[..read]);
            if !handshake_done {
                // 最初は素の HTTP（upgrade の要求）。フレームが始まるのはその後
                let Some(at) = find(&buffer, b"\r\n\r\n") else {
                    continue;
                };
                buffer.drain(..at + 4);
                handshake_done = true;
            }
            while let Some((opcode, payload, consumed)) = take_frame(&buffer) {
                buffer.drain(..consumed);
                if opcode == 0x1 {
                    record
                        .lock()
                        .expect("ロックが壊れていない")
                        .push(String::from_utf8_lossy(&payload).into_owned());
                }
            }
        }
    }

    fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
        haystack
            .windows(needle.len())
            .position(|window| window == needle)
    }

    /// 先頭の1フレームを取り出す（マスクを外した payload を返す）。
    fn take_frame(buffer: &[u8]) -> Option<(u8, Vec<u8>, usize)> {
        if buffer.len() < 2 {
            return None;
        }
        let opcode = buffer[0] & 0x0f;
        let masked = buffer[1] & 0x80 != 0;
        let short = (buffer[1] & 0x7f) as usize;

        let (length, mut at) = match short {
            126 => {
                if buffer.len() < 4 {
                    return None;
                }
                (u16::from_be_bytes([buffer[2], buffer[3]]) as usize, 4)
            }
            127 => {
                if buffer.len() < 10 {
                    return None;
                }
                let mut raw = [0u8; 8];
                raw.copy_from_slice(&buffer[2..10]);
                (u64::from_be_bytes(raw) as usize, 10)
            }
            other => (other, 2),
        };

        let mask = if masked {
            if buffer.len() < at + 4 {
                return None;
            }
            let mask = [buffer[at], buffer[at + 1], buffer[at + 2], buffer[at + 3]];
            at += 4;
            Some(mask)
        } else {
            None
        };

        if buffer.len() < at + length {
            return None;
        }
        let mut payload = buffer[at..at + length].to_vec();
        if let Some(mask) = mask {
            for (index, byte) in payload.iter_mut().enumerate() {
                *byte ^= mask[index % 4];
            }
        }
        Some((opcode, payload, at + length))
    }
}

/// 報告を数えながら素通しする（イシュー設計§4-4 の検査用）。
///
/// # なぜ数える必要があるのか
///
/// 「**切断中に読み直しが始まっていないこと**」は、始まっていないことの証明なので
/// 状態を見ても分からない（読み位置は畳んだ時点で消えており、届く先も切れている）。
/// **パーサが報告を出したかどうか**だけが、読み直しが走ったかどうかを直接に示す。
struct CountingSink {
    inner: Arc<dyn EventSink>,
    reports: Mutex<HashMap<CardId, usize>>,
    /// 報告に載ったノードIDを**出た順に全部**。同じIDが二度出れば読み直しが走っている
    seen: Mutex<HashMap<CardId, Vec<String>>>,
}

impl CountingSink {
    fn new(inner: Arc<dyn EventSink>) -> Arc<Self> {
        Arc::new(Self {
            inner,
            reports: Mutex::new(HashMap::new()),
            seen: Mutex::new(HashMap::new()),
        })
    }

    fn reports_of(&self, card_id: CardId) -> usize {
        self.reports
            .lock()
            .expect("ロックが壊れていない")
            .get(&card_id)
            .copied()
            .unwrap_or(0)
    }

    /// そのノードIDが報告に載った回数。
    ///
    /// **頭から読み直したかどうかは、これでしか時機に依らずに言えない。** 報告の
    /// 件数だけを見ると、数え始める時機と読み直しの速さの兼ね合いで見逃す
    /// （実際、壊し方5 をすり抜けた）。
    fn times_seen(&self, card_id: CardId, node_id: &str) -> usize {
        self.seen
            .lock()
            .expect("ロックが壊れていない")
            .get(&card_id)
            .map(|ids| ids.iter().filter(|id| *id == node_id).count())
            .unwrap_or(0)
    }
}

impl EventSink for CountingSink {
    fn emit(&self, event: protocol::ws::ServerMessage) {
        self.inner.emit(event);
    }

    fn subscribe(&self) -> tokio::sync::broadcast::Receiver<protocol::ws::ServerMessage> {
        self.inner.subscribe()
    }

    fn report_transcript(&self, report: TranscriptReport) {
        *self
            .reports
            .lock()
            .expect("ロックが壊れていない")
            .entry(report.card_id)
            .or_default() += 1;
        self.seen
            .lock()
            .expect("ロックが壊れていない")
            .entry(report.card_id)
            .or_default()
            .extend(report.nodes.iter().map(|node| node.id.0.clone()));
        self.inner.report_transcript(report);
    }

    fn reset_transcript(&self, card_id: CardId) {
        self.inner.reset_transcript(card_id);
    }

    fn kill_answered(&self, answer: session_host_core::events::KillAnswered) {
        self.inner.kill_answered(answer);
    }

    fn revive_answered(&self, answer: session_host_core::events::ReviveAnswered) {
        self.inner.revive_answered(answer);
    }

    fn model_aliases_changed(&self, aliases: serde_json::Value) {
        self.inner.model_aliases_changed(aliases);
    }

    fn screens_enabled(&self) -> bool {
        self.inner.screens_enabled()
    }

    fn screen_frame(&self, frame: Vec<u8>) {
        self.inner.screen_frame(frame);
    }
}

/// 2つの役を繋いだ一式。
struct A2s {
    dir: PathBuf,
    /// サーバ側
    /// ブラウザ役が REST を叩く先（設定の読み込みなど）
    addr: SocketAddr,
    registry: Arc<SessionRegistry>,
    hub: Arc<SessionHostHub>,
    /// ブラウザの代わり（`ws.rs` が使うのと同じ口）
    browser: Arc<dyn SessionHost>,
    account_id: uuid::Uuid,
    /// セッションホスト側
    manager: Arc<SessionManager>,
    link: Arc<SessionHostLink>,
    parser: Arc<session_host_core::parser::ParserSupervisor>,
    /// 「どこまで読んだか」。畳むと消えることを見るために持つ（イシュー設計§4-2 の3）
    offsets: Arc<OffsetStore>,
    /// パーサが報告を出した回数（読み直しが走ったかどうかの唯一の直接の証拠）
    reports: Arc<CountingSink>,
    sniffer: Option<Arc<wire::Sniffer>>,
    server_task: tokio::task::JoinHandle<()>,
}

impl Drop for A2s {
    fn drop(&mut self) {
        self.server_task.abort();
    }
}

impl A2s {
    async fn start(label: &str) -> Self {
        Self::start_with(label, false).await
    }

    /// `through_sniffer` を立てると、線の上を覗ける中継を間に挟む。
    async fn start_with(label: &str, through_sniffer: bool) -> Self {
        Self::start_full(label, through_sniffer, SYNC_SECS, None).await
    }

    /// 溜まりの上限を小さくして立てる（畳みを見るテスト用。イシュー設計§4-1）。
    ///
    /// **既定の 32,768 ノードは、統合テストから現実的な時間では踏めない。** 差し替え
    /// なしで書くと、畳みを確かめるつもりのテストが**一度も畳まないまま緑になる**。
    ///
    /// `FOLD_CARD_NODES` は、**繋がっている間のふつうの流れ（3ノード）では超えず、
    /// 切断中に書き足したぶん（12ノード）では超える**大きさに取ってある。どちらかに
    /// 寄せると、畳みが「起きっぱなし」か「起きない」になって性質が現れない。
    async fn start_folding(label: &str) -> Self {
        Self::start_full(
            label,
            true,
            SYNC_SECS,
            Some(Limits {
                card_nodes: FOLD_CARD_NODES,
                ..Limits::default()
            }),
        )
        .await
    }

    /// 履歴の同期間隔まで決めて立てる（設定の即時反映を見るテスト用）。
    async fn start_full(
        label: &str,
        through_sniffer: bool,
        sync_secs: u64,
        limits: Option<Limits>,
    ) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "agentdashboard-a2s-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(dir.join("state")).expect("作業ディレクトリを作れること");

        // --- サーバ側 -------------------------------------------------------
        let db =
            server_core::db::connect(&format!("sqlite://{}", dir.join("dashboard.db").display()))
                .await
                .expect("使い捨ての DB へ繋げること");
        let registry = SessionRegistry::load(db.clone(), WINDOW, None, NoticeLimits::default())
            .await
            .expect("記録層を立てられること");
        let hub = SessionHostHub::new(db.clone(), Arc::clone(&registry));

        // **鍵なしの構成が名乗るアカウント**を使う。ブラウザ役が REST を叩くとき、
        // `AuthContext::local` は必ずこの行を名乗るので、別の行を作ると
        // 「設定を書いた先」と「PC が繋がっている先」がずれる
        let account_id = pairing::ensure_account(&db, server_core::db::LOCAL_ACCOUNT_NAME)
            .await
            .expect("アカウントを用意できること");
        // 既定の20秒だと1本のテストがそれだけ待つ。**設定は DB から配られる**ので、
        // ここへ書けば名乗りの応答（Hello）に乗って届く（設計§13-3）
        db_settings::put(
            &db,
            account_id,
            db_settings::SYNC_INTERVAL_SECS,
            serde_json::json!(sync_secs),
        )
        .await
        .expect("同期間隔を書けること");
        // 画面の既定は20秒（§13-3）。無操作で1枚届くのを待てないので詰めておく。
        // **入力があったときの即時配信は間隔と無関係**なので、こちらを詰めても
        // ホットウィンドウの検証は成り立つ
        db_settings::put(
            &db,
            account_id,
            db_settings::SCREEN_INTERVAL_MS,
            serde_json::json!(SCREEN_MS),
        )
        .await
        .expect("画面の間隔を書けること");
        let token = pairing::issue_token(&db, account_id, "テスト", pairing::TokenKind::Agent)
            .await
            .expect("トークンを発行できること");

        let browser: Arc<dyn SessionHost> = Arc::new(RemoteSessionHost::new(Arc::clone(&hub)));
        let ws_state = server_core::ws::AppState::new(
            Arc::clone(&browser),
            Arc::clone(&registry),
            Arc::new(server_core::config::ServerConfig::default()),
        );
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("空きポートで待ち受けられること");
        let addr: SocketAddr = listener.local_addr().expect("待ち受け先を取れること");
        // ここはローカルの 127.0.0.1 相当（＝鍵なし）で立てる。認証そのものは
        // `auth.rs` の単体と `tenancy.rs` の総当たりが受け持つ
        let auth = server_core::auth::AuthContext::local(
            db.clone(),
            &server_core::config::ServerConfig::default(),
        );
        let router = server_core::auth::with_sessions(
            server_core::routes(ws_state, Arc::clone(&auth))
                .merge(server_core::gateway::agent_routes(Arc::clone(&hub)))
                // 設定の口も生やす。**読み込んだ間隔が繋がっている PC へ配られるか**は、
                // 実際に PC を繋いだこの土台でしか見られない（持ち出し設計§12）
                .merge(server_core::guard(
                    agentdashboard_core::settings_api::server_routes(Arc::clone(&hub)),
                    Arc::clone(&auth),
                )),
            &auth,
        );
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });

        // --- セッションホスト側 -------------------------------------------------
        let sniffer = if through_sniffer {
            Some(wire::Sniffer::start(addr).await)
        } else {
            None
        };
        let server_url = format!(
            "http://{}",
            sniffer.as_ref().map(|s| s.addr).unwrap_or(addr)
        );

        // **先にポートを確定させてから設定を作る。** 注入する settings にフックの宛先が
        // 焼き込まれるので、後から番号が変わると届かない（設計§5-3）
        let (hook_listener, hook_port) = session_host_core::hooks::bind(0)
            .await
            .expect("フックの受信口を開けること");
        let agent_config = Arc::new(SessionHostConfig {
            state_dir: Some(dir.join("state")),
            claude_settings_path: Some(dir.join("claude-settings.json")),
            hook_port,
            ..SessionHostConfig::default()
        });
        let offsets = OffsetStore::open(agent_config.resolved_state_dir());
        // 本番と同じ入口（環境変数）でビルド済みのパーサを指す。統合テストは
        // ライブラリとして動くので、`current_exe()` の隣にはパーサが居ない
        unsafe {
            std::env::set_var(
                session_host_core::parser::PARSER_BIN_ENV,
                common::parser_program(),
            );
        }

        let link = SessionHostLink::new(LinkConfig {
            server_url,
            pairing_token: token,
            agent_name: "テスト用PC".to_string(),
            available_modes: vec![protocol::PermissionMode::new("default")],
            always_bypass_permissions: false,
        });
        // **繋ぎ始める前に差し替える**（常駐タスクは起きるときに1度だけ読む）
        if let Some(limits) = limits {
            link.set_limits(limits);
        }
        let reports = CountingSink::new(Arc::clone(&link) as Arc<dyn EventSink>);
        let manager = common::build_manager_with(
            Arc::clone(&agent_config),
            common::fake_claude().to_string_lossy().into_owned(),
            Arc::clone(&reports) as Arc<dyn EventSink>,
        );
        session_host_core::hooks::serve(hook_listener, Arc::clone(&manager));
        let parser = session_host_core::parser::ParserSupervisor::start(
            Arc::clone(&manager),
            Arc::clone(&agent_config),
            Arc::clone(&offsets),
        );
        manager.attach_parser(parser.handle());
        link.attach(Arc::clone(&manager), Arc::clone(&offsets));
        // **最初の接続は、時間ではなく繋がったことで待つ。**
        //
        // 固定の待ち時間だと、負荷が高いとき（`make ci` は48個のテストバイナリを同時に
        // 走らせる）に繋がる前を抜ける。そこから先の壊れ方は2通りあり、どちらも実際に
        // 起きた——「PC が1台も居ないので `target: None` の指示が断られる」か、遅れて
        // 繋がった拍子に**溜めていたぶんが一気に届いて**「長い間隔にしたのにすぐ来た」
        // と見えるか。**再実行で通るので、直さないと本物の壊れ方を見落とす側へ倒れる**
        let deadline = tokio::time::Instant::now() + TIMEOUT;
        while hub.online_of(account_id).await.is_empty() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "{TIMEOUT:?} 以内に PC が繋がりませんでした"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        Self {
            dir,
            addr,
            registry,
            hub,
            account_id,
            parser,
            offsets,
            reports,
            browser,
            manager,
            link,
            sniffer,
            server_task,
        }
    }

    /// 一覧が条件を満たすまで待つ。
    async fn wait_for_listed(
        &self,
        what: &str,
        matches: impl Fn(&[protocol::SessionMeta]) -> bool,
    ) -> Vec<protocol::SessionMeta> {
        let deadline = tokio::time::Instant::now() + TIMEOUT;
        loop {
            let listed = self.registry.list(self.account_id);
            if matches(&listed) {
                return listed;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "{TIMEOUT:?} 以内に一覧が {what} になりませんでした（{} 枚）",
                listed.len()
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// 記録側の履歴が条件を満たすまで待つ。
    async fn wait_for_nodes(&self, card_id: CardId, at_least: usize) -> Vec<TreeNode> {
        let deadline = tokio::time::Instant::now() + TIMEOUT;
        loop {
            let nodes = self
                .registry
                .get(card_id)
                .map(|record| record.transcript_snapshot())
                .unwrap_or_default();
            if nodes.len() >= at_least {
                return nodes;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "{TIMEOUT:?} 以内に履歴が {at_least} 件になりませんでした（{} 件）",
                nodes.len()
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// セッションホスト側でセッションを1本起こし、トランスクリプトの場所を教える。
    fn start_session(&self) -> (Arc<session_host_core::session::Session>, PathBuf) {
        let cwd = self.dir.join("project");
        std::fs::create_dir_all(&cwd).expect("作業ディレクトリを作れること");
        let session = self
            .manager
            .spawn(&cwd.to_string_lossy())
            .expect("セッションを起動できること");
        (session, cwd.join("session.jsonl"))
    }

    async fn tell_transcript(
        &self,
        session: &session_host_core::session::Session,
        transcript: &Path,
    ) {
        let payload = serde_json::json!({
            "session_id": "11111111-2222-3333-4444-555555555555",
            "transcript_path": transcript.to_string_lossy(),
            "hook_event_name": "SessionStart",
        });
        self.post_hook(session.token(), "SessionStart", &payload.to_string())
            .await;
    }

    /// そのカードの読み位置。**畳むと消える**（`Unwatch` が `offsets.forget()` を兼ねる）。
    fn read_offset(&self, card_id: CardId, transcript: &Path) -> Option<u64> {
        let path = transcript.to_string_lossy().into_owned();
        self.offsets.resume(card_id, &path).get(&path).copied()
    }

    /// 条件が満たされるまで待つ。満たされなければ落とす。
    async fn wait_until(&self, what: &str, mut done: impl FnMut() -> bool) {
        let deadline = tokio::time::Instant::now() + TIMEOUT;
        while !done() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "{TIMEOUT:?} 以内に {what} になりませんでした"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    async fn wait_for_footer(&self, session: &session_host_core::session::Session) {
        self.wait_until("端末にフッタが出る", || {
            session.scrollback_text().contains("manual mode on")
        })
        .await;
    }

    /// セッションホスト自身のフック受信口を叩く（**サーバの口ではない**。設計§5-3）。
    async fn post_hook(&self, token: &str, event: &str, body: &str) -> u16 {
        let port = self.manager.hook_port();
        let (path, body) = (format!("/hook/{token}/{event}"), body.to_string());
        tokio::task::spawn_blocking(move || {
            testkit::post_json(SocketAddr::from(([127, 0, 0, 1], port)), &path, &body)
        })
        .await
        .expect("送信スレッドが正常に終わること")
        .expect("受信口へ送れること")
    }
}

/// 会話1往復ぶんの最小トランスクリプト（`transcript.rs` と同じ形）。
fn sample_lines() -> Vec<String> {
    vec![
        r#"{"type":"user","uuid":"u1","timestamp":"2026-07-29T00:00:00.000Z","version":"2.1.220","message":{"role":"user","content":"テストを流して"}}"#.to_string(),
        r#"{"type":"assistant","uuid":"u2","parentUuid":"u1","timestamp":"2026-07-29T00:00:01.000Z","version":"2.1.220","message":{"role":"assistant","content":[{"type":"text","text":"流します"}]}}"#.to_string(),
        r#"{"type":"assistant","uuid":"u3","parentUuid":"u2","timestamp":"2026-07-29T00:00:02.000Z","version":"2.1.220","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"npm test"}}]}}"#.to_string(),
    ]
}

fn more_lines() -> Vec<String> {
    vec![
        r#"{"type":"user","uuid":"u4","parentUuid":"u3","timestamp":"2026-07-29T00:00:03.000Z","version":"2.1.220","toolUseResult":{"stdout":"1 passed"},"message":{"role":"user","content":[{"tool_use_id":"toolu_1","type":"tool_result","content":"1 passed"}]}}"#.to_string(),
        r#"{"type":"assistant","uuid":"u5","parentUuid":"u4","timestamp":"2026-07-29T00:00:04.000Z","version":"2.1.220","message":{"role":"assistant","content":[{"type":"text","text":"通りました"}]}}"#.to_string(),
    ]
}

/// 上限を超えさせるための、素直なアシスタント発言の連なり。
///
/// **1レコード＝1ノード**なので、行数がそのまま溜まりの大きさになる。
fn many_lines(count: usize) -> Vec<String> {
    (0..count)
        .map(|i| {
            let uuid = format!("m{i}");
            let parent = if i == 0 {
                "u3".to_string()
            } else {
                format!("m{}", i - 1)
            };
            format!(
                r#"{{"type":"assistant","uuid":"{uuid}","parentUuid":"{parent}","timestamp":"2026-07-29T00:01:{:02}.000Z","version":"2.1.220","message":{{"role":"assistant","content":[{{"type":"text","text":"{uuid} 番目"}}]}}}}"#,
                i.min(59)
            )
        })
        .collect()
}

fn append(path: &std::path::Path, lines: &[String]) {
    use std::io::Write as _;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .expect("トランスクリプトへ書けること");
    for line in lines {
        writeln!(file, "{line}").expect("行を書けること");
    }
}

#[tokio::test]
async fn 名乗りを交わすと_PC_のカードとしてサーバに現れる() {
    let a2s = A2s::start("hello").await;
    let (session, _transcript) = a2s.start_session();

    let listed = a2s
        .wait_for_listed("1枚出る", |listed| listed.len() == 1)
        .await;
    assert_eq!(listed[0].card_id, session.card_id);
    assert!(
        listed[0].agent_id.is_some(),
        "どの PC のカードか分からないまま記録されている"
    );
    assert!(listed[0].agent_connected, "繋がっているのに印が落ちている");
    assert_eq!(
        listed[0].account.as_deref(),
        Some(server_core::db::LOCAL_ACCOUNT_NAME)
    );

    // 繋がっている PC は1台
    assert_eq!(a2s.hub.connected().len(), 1);

    session.kill();
}

#[tokio::test]
async fn ブラウザからの指示が_PC_まで届く() {
    // ブラウザ配信（`ws.rs`）が使うのと同じ口を通して、A2S の向こうまで届くことを見る
    let a2s = A2s::start("relay").await;

    a2s.browser
        .spawn(server_core::session_host::SpawnRequest {
            account_id: a2s.account_id,
            // 繋がっているのは1台だけなので、宛先を選ばずに通る
            target: None,
            cwd: &a2s.dir.to_string_lossy(),
            permission_mode: None,
        })
        .await
        .expect("起動の指示を出せること");

    let listed = a2s
        .wait_for_listed("1枚出る", |listed| listed.len() == 1)
        .await;
    let card_id = listed[0].card_id;
    // **CardId を採番したのはセッションホスト側**（設計§5-2）。サーバは知らない ID の
    // 報告を新規登録として扱う
    assert!(a2s.manager.get(card_id).is_some(), "PC 側に実体が無い");

    // 指示送信も渡る。**PTY まで届いたこと**を PC 側で確かめる——ここで止まっていると、
    // 画面には出ているのに CLI は何も受け取っていない、という形で壊れる
    a2s.browser
        .send_input(
            card_id,
            "こんにちは".to_string(),
            Vec::new(),
            Vec::new(),
            false,
            None,
        )
        .await
        .expect("指示を送れること");
    let session = a2s.manager.get(card_id).expect("実体があること");
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    while !session.scrollback_text().contains("こんにちは") {
        assert!(
            tokio::time::Instant::now() < deadline,
            "{TIMEOUT:?} 以内に指示が PTY へ届きませんでした"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // 外す指示も渡り、一覧から消える
    a2s.browser.archive(card_id).expect("外せること");
    a2s.wait_for_listed("空になる", |listed| listed.is_empty())
        .await;
}

#[tokio::test]
async fn フックはセッションホストの口で受けて状態がサーバまで届く() {
    // 実機検証#5 の自動化。分離しても「焼き込み → 127.0.0.1 で受信 → 状態導出 →
    // 即時の報告」が成立すること（設計§5-3・§5-4）
    let a2s = A2s::start("hook").await;
    let (session, _transcript) = a2s.start_session();
    a2s.wait_for_listed("1枚出る", |listed| listed.len() == 1)
        .await;

    a2s.post_hook(session.token(), "UserPromptSubmit", "{}")
        .await;

    let listed = a2s
        .wait_for_listed("作業中になる", |listed| {
            listed.len() == 1 && listed[0].status == SessionStatus::Working
        })
        .await;
    assert!(listed[0].hooks_seen, "フックを受けた印が立っていない");

    session.kill();
}

#[tokio::test]
async fn 履歴はバッチで渡り_DB_に入る() {
    let a2s = A2s::start("transcript").await;
    let (session, transcript) = a2s.start_session();
    a2s.tell_transcript(&session, &transcript).await;

    append(&transcript, &sample_lines());
    let nodes = a2s.wait_for_nodes(session.card_id, 3).await;
    assert_eq!(nodes.len(), 3);

    // REST の遡りも DB から返る（パーサはセッションホスト側に居て、サーバは知らない）
    let page = a2s
        .registry
        .transcript_page(a2s.account_id, session.card_id, None, 10)
        .await
        .expect("読めること");
    assert_eq!(page.nodes.len(), 3);

    session.kill();
}

#[tokio::test]
async fn 切断して繋ぎ直しても履歴に欠落も重複も出ない() {
    // 検収条件「復帰後、欠落・重複なく追いつく」。欠落なしは ack が、重複なしは
    // 主キーが担保する（設計§6-1）
    let a2s = A2s::start_with("resume", true).await;
    let sniffer = a2s.sniffer.as_ref().expect("覗き見の中継を挟んである");
    let (session, transcript) = a2s.start_session();
    a2s.tell_transcript(&session, &transcript).await;

    append(&transcript, &sample_lines());
    a2s.wait_for_nodes(session.card_id, 3).await;

    // ここで線を切る（電波断・スリープの再現）
    sniffer.cut();

    // **切断中も PC の中では動き続ける。** パーサは読み、セッションホストは手元に溜める
    append(&transcript, &more_lines());
    tokio::time::sleep(Duration::from_millis(500)).await;

    // 繋ぎ直したら、溜めていたぶんが届いて追いつく。
    //
    // 4件なのは、ツールコールの結果（u4）が**同じノード（u3）の上書き**として届くため。
    // 切断を跨いでも上書きが上書きのまま扱われることまで、ここで確かめている
    let nodes = a2s.wait_for_nodes(session.card_id, 4).await;
    assert_eq!(nodes.len(), 4, "重複している: {nodes:?}");
    let ids: Vec<&str> = nodes.iter().map(|node| node.id.0.as_str()).collect();
    // ノードIDは「レコードの uuid ＋ 何番目の中身か」で組み立てられる（パーサの規約）
    assert_eq!(ids, ["u1.0", "u2.0", "u3.0", "u5.0"], "並びが崩れている");
    assert!(
        matches!(
            nodes[2].node,
            protocol::Node::ToolCall {
                status: protocol::ToolStatus::Ok,
                ..
            }
        ),
        "切断を跨いだ上書きが届いていない: {:?}",
        nodes[2].node
    );

    session.kill();
}

#[tokio::test]
async fn 線の上に生の_JSONL_は流れない() {
    // 検収条件「データ」。**運ぶのは構造化されたノードだけ**（設計§5-3）。
    // マスクを外して実際の中身を見ないと、この検査は空振りする
    let a2s = A2s::start_with("no-raw", true).await;
    let sniffer = a2s.sniffer.as_ref().expect("覗き見の中継を挟んである");
    let (session, transcript) = a2s.start_session();
    a2s.tell_transcript(&session, &transcript).await;

    append(&transcript, &sample_lines());
    a2s.wait_for_nodes(session.card_id, 3).await;
    a2s.post_hook(
        session.token(),
        "UserPromptSubmit",
        r#"{"prompt":"フックの生ペイロード"}"#,
    )
    .await;
    a2s.wait_for_listed("作業中になる", |listed| {
        listed.len() == 1 && listed[0].status == SessionStatus::Working
    })
    .await;

    let frames = sniffer.sent_frames();
    assert!(
        !frames.is_empty(),
        "1フレームも観測できていない（検査が空振り）"
    );
    let all = frames.join("\n");

    // JSONL にしかないキー。ノードへ写す時点で落ちるので、線に現れたら生の行が
    // そのまま流れている
    for marker in ["parentUuid", "toolUseResult", r#""version":"2.1.220""#] {
        assert!(
            !all.contains(marker),
            "生の JSONL が流れている（{marker} を含む）"
        );
    }
    // フックの生ペイロードも流れない（状態だけが渡る）
    assert!(
        !all.contains("フックの生ペイロード"),
        "フックの生ペイロードが流れている"
    );

    // 空振りでないことの裏取り：構造化されたノードのほうは確かに流れている
    assert!(
        all.contains("transcript_batch"),
        "履歴のバッチが観測できていない"
    );
    assert!(all.contains("流します"), "ノードの中身が観測できていない");

    session.kill();
}

#[tokio::test]
async fn 切断すると接続断の印が付き_状態は書き換わらない() {
    let a2s = A2s::start_with("offline", true).await;
    let sniffer = a2s.sniffer.as_ref().expect("覗き見の中継を挟んである");
    let (session, _transcript) = a2s.start_session();
    a2s.post_hook(session.token(), "UserPromptSubmit", "{}")
        .await;
    a2s.wait_for_listed("作業中になる", |listed| {
        listed.len() == 1 && listed[0].status == SessionStatus::Working
    })
    .await;

    // **繋ぎ直しごと塞ぐ。** 切るだけだと即座に戻ってしまい、印が付いたことを
    // 観測できるかどうかが実行環境の速さ次第になる
    sniffer.block();

    let listed = a2s
        .wait_for_listed("接続断になる", |listed| {
            listed.len() == 1 && !listed[0].agent_connected
        })
        .await;
    assert_eq!(
        listed[0].status,
        SessionStatus::Working,
        "状態まで書き換えている（最後の既知状態を残すのが約束）"
    );

    // 繋ぎ直せば印は戻る（復帰手順で全セッションが送り直される）
    sniffer.unblock();
    let listed = a2s
        .wait_for_listed("繋がり直す", |listed| {
            listed.len() == 1 && listed[0].agent_connected
        })
        .await;
    assert_eq!(listed[0].status, SessionStatus::Working);

    session.kill();
}

/// 畳みが起きるところまで進めた土台を作る（下の2本で共有する）。
///
/// 戻すのは「セッション」「トランスクリプトの場所」「畳んだ時点の報告回数」。
async fn 畳ませる(a2s: &A2s) -> (Arc<session_host_core::session::Session>, PathBuf, usize) {
    let sniffer = a2s.sniffer.as_ref().expect("覗き見の中継を挟んである");
    let (session, transcript) = a2s.start_session();
    a2s.tell_transcript(&session, &transcript).await;

    // 繋がっている間はふつうに流れ、読み位置も進む
    append(&transcript, &sample_lines());
    a2s.wait_for_nodes(session.card_id, 3).await;
    a2s.wait_until("読み位置が進む", || {
        a2s.read_offset(session.card_id, &transcript).unwrap_or(0) > 0
    })
    .await;

    // **繋ぎ直しごと塞ぐ。** 切るだけだと即座に戻り、切断中に溜まる形を作れない
    sniffer.block();
    append(&transcript, &many_lines(FOLD_APPEND));

    // 畳まれたことは**読み位置が消えること**で分かる。`Unwatch` が `offsets.forget()` を
    // 兼ねているので、位置が消えたなら監視を止める依頼がパーサへ届いている（設計§4-2 の3）
    a2s.wait_until("畳まれて読み位置が消える", || {
        a2s.read_offset(session.card_id, &transcript).is_none()
    })
    .await;

    let 畳んだ時点 = a2s.reports.reports_of(session.card_id);
    (session, transcript, 畳んだ時点)
}

#[tokio::test]
async fn 切断中に上限を超えたカードは畳まれ_読み直しは始まらない() {
    // 設計§4-2 の3 と §4-4。畳んだそばから読み直させると、切断が続いている間に
    // 同じ量がまた溜まり、**畳んでは読み直す輪**になる
    let a2s = A2s::start_folding("fold-cut").await;
    let (session, transcript, 畳んだ時点) = 畳ませる(&a2s).await;

    // 読み位置が消えた状態で、しばらく置いても**報告が1件も増えない**。
    // 増えるなら、止めたはずの監視が生きているか、読み直しが始まっている
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        a2s.reports.reports_of(session.card_id),
        畳んだ時点,
        "切断中に読み直しが始まっている（畳んでは読み直す輪に入る）"
    );
    // **件数だけでは足りない。** 数え始める時機と読み直しの速さの兼ね合いで、
    // 既に走り終えた読み直しを見逃す。頭のノードが二度来ていないことまで見る
    assert_eq!(
        a2s.reports.times_seen(session.card_id, "u1.0"),
        1,
        "頭から読み直している（切断中に読み直しを頼んでいる）"
    );
    assert!(
        a2s.read_offset(session.card_id, &transcript).is_none(),
        "読み位置が戻っている（切断中に読み進めている）"
    );

    session.kill();
}

#[tokio::test]
async fn 繋ぎ直すと畳んだカードを頭から読み直して履歴が揃う() {
    // 設計§1-2 の2段目と§4-5。畳んで捨てたのは**送る予定だった写し**だけで、
    // 履歴そのものは利用者の機械の JSONL に残っている
    let a2s = A2s::start_folding("fold-resume").await;
    let sniffer = a2s.sniffer.as_ref().expect("覗き見の中継を挟んである");
    let (session, _transcript, 畳んだ時点) = 畳ませる(&a2s).await;

    // 電波が戻る → 巻き戻しが渡って ack が返る → 読み直しが頼まれる
    sniffer.unblock();

    // **畳む前に送っていたぶんも含めて全部揃う。** 3（畳む前に届いていた）＋12（切断中）
    let nodes = a2s.wait_for_nodes(session.card_id, 3 + FOLD_APPEND).await;
    assert!(
        a2s.reports.reports_of(session.card_id) > 畳んだ時点,
        "繋ぎ直しても読み直しが始まっていない"
    );

    // **頭から読み直している。** 位置を捨てたので、いちばん最初のレコードが再び来る——
    // 途中から読んでいれば `u1.0` の報告は1回きりのままになる
    assert!(
        a2s.reports.times_seen(session.card_id, "u1.0") >= 2,
        "頭から読み直していない（途中から読んでいる）"
    );
    let ids: Vec<&str> = nodes.iter().map(|node| node.id.0.as_str()).collect();
    assert!(
        ids.contains(&"u1.0"),
        "頭から読み直していない（畳む前のぶんが欠けている）: {ids:?}"
    );
    for i in 0..FOLD_APPEND {
        let id = format!("m{i}.0");
        assert!(
            ids.contains(&id.as_str()),
            "切断中に書き足したぶんが欠けている（{id}）: {ids:?}"
        );
    }

    session.kill();
}

#[tokio::test]
async fn モデルの表は_PC_ごとに保存される() {
    // CLI の版は PC ごとに違う（設計§13-4）。**表はセッションホスト単位のデータ**なので、
    // サーバは中身を解釈せずそのまま `agents.model_table` へ置く
    let a2s = A2s::start("model-table").await;
    a2s.link.set_model_table(
        "2.1.220".to_string(),
        serde_json::json!([{ "id": "claude-opus-5", "label": "Opus 5" }]),
        serde_json::json!([{ "alias": "opus", "resolved": "claude-opus-5" }]),
        serde_json::json!({ "options": [{ "model": "sol", "label": "Sol" }] }),
    );

    let table = wait_for_model_table(&a2s, |table| table["cli_version"] == "2.1.220").await;
    assert_eq!(table["catalog"][0]["id"], "claude-opus-5");
    assert_eq!(table["aliases"][0]["alias"], "opus");
    // CLI の `/model` の行の材料も、**解釈せずそのまま**保存して配り直す
    assert_eq!(table["picker"]["options"][0]["model"], "sol");

    // **別名の実測が変わったら送り直す**（§13-4）。実際の契機は「初めて選んだ別名が
    // 何に解決されたか分かったとき」で、そこから呼ばれるのがこの口
    a2s.link.model_aliases_changed(serde_json::json!([
        { "alias": "sonnet", "resolved": "claude-sonnet-5" }
    ]));

    let table = wait_for_model_table(&a2s, |table| table["aliases"][0]["alias"] == "sonnet").await;
    assert_eq!(
        table["cli_version"], "2.1.220",
        "別名だけを差し替えるはずが、表ごと作り直している"
    );
}

/// 保存されたモデルの表が条件を満たすまで待つ。
async fn wait_for_model_table(
    a2s: &A2s,
    matches: impl Fn(&serde_json::Value) -> bool,
) -> serde_json::Value {
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    loop {
        let tables = pairing::model_tables(a2s.hub.db(), a2s.account_id)
            .await
            .expect("読めること");
        if let Some((_, table)) = tables.first()
            && matches(table)
        {
            return table.clone();
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "{TIMEOUT:?} 以内にモデルの表が期待どおりになりませんでした"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn PC_の版が名乗りから一覧まで運ばれる() {
    // **A2S の形も記録の形も変えていない**（CICD設計§16）。版は名乗りに最初から
    // 載っていて、ログへ出て消えていただけ——運び忘れていないかだけを見る。
    //
    // 見せるのは、危ない組み合わせに気づけるようにするため。サーバのほうが古いと、
    // 必須の項目が1つ増えるだけで報告全体が解けなくなり、カードが1枚も出なくなる
    let a2s = A2s::start("agent-version").await;

    let deadline = tokio::time::Instant::now() + TIMEOUT;
    loop {
        let agents = server_core::account::agents_of(&a2s.hub, a2s.account_id)
            .await
            .expect("PC の一覧を読めること");
        if let Some(version) = agents.first().and_then(|agent| agent.version.clone()) {
            assert_eq!(version, env!("CARGO_PKG_VERSION"), "別の版を名乗っている");
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "{TIMEOUT:?} 以内に PC の版が運ばれてきませんでした: {agents:?}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn PC_の起こし直しの名乗りが一覧まで運ばれる() {
    // 押せない理由を**4通り言い分ける**（復旧設計§3-2）ために、画面は「この PC が
    // 起こし直しに対応しているか」を知る必要がある。**版から推し量らない**——
    // §5-2 が「能力ごとに1欄」と決めているので、画面側だけ版で判定すると食い違う。
    //
    // 値は名乗りから記録（`agents.capabilities`）まで既に届いている。ここで見るのは
    // **一覧へ運び忘れていないか**だけで、落とすと画面が全部「版が古い」と言い出す。
    let a2s = A2s::start("agent-revive").await;

    let deadline = tokio::time::Instant::now() + TIMEOUT;
    loop {
        let agents = server_core::account::agents_of(&a2s.hub, a2s.account_id)
            .await
            .expect("PC の一覧を読めること");
        if let Some(agent) = agents.first()
            && agent.supports_revive
        {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "{TIMEOUT:?} 以内に起こし直しの名乗りが運ばれてきませんでした: {agents:?}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn 同期間隔の変更は次の接続を待たずに効く() {
    // 設定を変えたのに「次に繋ぎ直すまで古い間隔で送り続ける」のでは、変えた意味が
    // 半分無くなる（設計§13-3）。**間隔が長い状態から始めて、押し込んだら届く**ことを見る
    let a2s = A2s::start_full("intervals", false, 600, None).await;
    let (session, transcript) = a2s.start_session();
    a2s.tell_transcript(&session, &transcript).await;
    append(&transcript, &sample_lines());

    // 10分間隔なので、待っても来ない
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert!(
        a2s.registry
            .get(session.card_id)
            .map(|record| record.transcript_snapshot().is_empty())
            .unwrap_or(true),
        "長い間隔を指定したのに、すぐ送られてきている"
    );

    a2s.hub
        .set_intervals(
            a2s.account_id,
            server_core::db::settings::Intervals {
                sync_interval_secs: 1,
                ..Default::default()
            },
        )
        .await
        .expect("設定を変えられること");

    let nodes = a2s.wait_for_nodes(session.card_id, 3).await;
    assert_eq!(nodes.len(), 3);

    session.kill();
}

#[tokio::test]
async fn パーサの縮退と自己修復の進みはブラウザまで中継される() {
    // 自己修復は **PC の中で完結する**（設計§10-1）。分離で変わるのは「進み具合が
    // ブラウザまで届くか」だけなので、そこを見る。届かないと、修復が走っていることに
    // 誰も気づけないまま構造化ビューだけが空になる
    let a2s = A2s::start("selfheal-relay").await;
    let mut events = a2s.registry.subscribe_events();

    // パーサの縮退。**自己修復が修復に失敗したときに通る道と同じ**入口を使う
    a2s.parser.degrade("テストのため縮退させました".to_string());
    // 自己修復の進み。`Selfheal::notify` が内部で呼ぶのと同じ経路
    a2s.manager
        .broadcast(protocol::ws::ServerMessage::Selfheal {
            phase: protocol::ws::SelfhealPhase::Repairing,
            detail: Some("パーサを直しています".to_string()),
        });

    let mut saw_parser = false;
    let mut saw_selfheal = false;
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    while !(saw_parser && saw_selfheal) {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let event = tokio::time::timeout(remaining, events.recv())
            .await
            .unwrap_or_else(|_| panic!("{TIMEOUT:?} 以内に中継されませんでした"))
            .expect("配信が閉じていないこと");
        match event.message {
            protocol::ws::ServerMessage::ParserStatus { state, detail } => {
                assert_eq!(state, protocol::ws::ParserState::Degraded);
                assert!(detail.is_some(), "理由が落ちている（画面に出せない）");
                saw_parser = true;
            }
            protocol::ws::ServerMessage::Selfheal { phase, detail } => {
                assert_eq!(phase, protocol::ws::SelfhealPhase::Repairing);
                assert_eq!(detail.as_deref(), Some("パーサを直しています"));
                saw_selfheal = true;
            }
            _ => continue,
        }
    }
}

#[tokio::test]
async fn モデル切替の指示が渡り_押した手応えが返る() {
    // 切替そのもの（TUI へのキー送出・グローバル既定の保護）は PC の中で完結していて、
    // ローカルモードのテストが受け持つ。ここで見るのは**指示が渡り、押した手応え
    // （楽観更新）が記録まで戻ってくる**こと（設計§5-6）
    let a2s = A2s::start("set-model").await;
    let (session, _transcript) = a2s.start_session();
    a2s.wait_for_listed("1枚出る", |listed| listed.len() == 1)
        .await;

    a2s.wait_for_footer(&session).await;
    a2s.browser
        .set_model(session.card_id, protocol::ModelId::new("opus"))
        .await
        .expect("切替を指示できること");

    let listed = a2s
        .wait_for_listed("切替中の印が付く", |listed| {
            listed
                .first()
                .and_then(|meta| meta.model_requested.as_ref())
                .map(protocol::ModelId::as_str)
                == Some("opus")
        })
        .await;
    assert_eq!(listed[0].card_id, session.card_id);

    session.kill();
}

#[tokio::test]
async fn エフォートの切替が_A2S_越しに渡り_端末でスライダーを開く() {
    // 切替の頼みが線を越えて**そのセッションの端末へ**届くこと。段階を引数に付けた形
    // （`/effort xhigh`）は、利用者のグローバル既定（`settings.json`）を書き換える
    let a2s = A2s::start("set-effort").await;
    let (session, _transcript) = a2s.start_session();
    a2s.wait_for_listed("1枚出る", |listed| listed.len() == 1)
        .await;

    a2s.wait_for_footer(&session).await;
    a2s.browser
        .set_effort(session.card_id, "xhigh".to_string())
        .await
        .expect("切替を指示できること");

    a2s.wait_until("端末へ1行が届く", || {
        session.scrollback_text().contains("/effort")
    })
    .await;
    assert!(
        !session.scrollback_text().contains("/effort xhigh"),
        "段階を引数に付けて送らないこと"
    );

    session.kill();
}

#[tokio::test]
async fn 段階でない値は端末へ何も送らずに断る() {
    // 検査は PC 側が持つ（サーバは段階を知らなくてよい）。`ultracode`・改行入りは、
    // 通すと**全体が1つのプロンプトとして送信される**
    let a2s = A2s::start("set-effort-invalid").await;
    let (session, _transcript) = a2s.start_session();
    a2s.wait_for_listed("1枚出る", |listed| listed.len() == 1)
        .await;

    for bad in ["ultracode", "", "high\n本当の指示", "High"] {
        let err = session
            .request_effort(bad)
            .await
            .expect_err("段階でない値は断ること");
        assert!(
            matches!(
                err,
                session_host_core::session::EffortSwitchError::InvalidLevel(_)
            ),
            "{bad:?} は「受け取れない値」として断ること: {err}"
        );
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(
        !session.scrollback_text().contains("/effort"),
        "断った値は端末へ1文字も送らないこと"
    );

    session.kill();
}

#[tokio::test]
async fn エフォートの切替を名乗らない_PC_へは投げずに断る() {
    let a2s = A2s::start("set-effort-old").await;
    let (session, _transcript) = a2s.start_session();
    a2s.wait_for_listed("1枚出る", |listed| listed.len() == 1)
        .await;
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    // 切替の口は名乗らない古い版と同じ状態にする
    let old = serde_json::json!({
        "available_modes": ["default"],
        "always_bypass_permissions": false,
        "agent_version": "0.1.150",
        "supports_host_fs": true,
    });
    pairing::save_capabilities(a2s.hub.db(), target, old)
        .await
        .expect("名乗りを書き換えられること");

    let started = tokio::time::Instant::now();
    let message = a2s
        .browser
        .set_effort(session.card_id, "high".to_string())
        .await
        .expect_err("断ること");

    assert!(
        message.contains("古く"),
        "古い版だと利用者に分かる文であること: {message}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "投げる前に断ること（{:?} かかった）",
        started.elapsed()
    );
    // 投げていないことを端末で確かめる（無視されただけ、を区別する）
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!session.scrollback_text().contains("/effort"));

    session.kill();
}

#[tokio::test]
async fn エフォートの便が記録まで届き_消える向きも届く() {
    // `statusLine` が告げた値を控えて配る道（`apply_effort`）が、A2S を越えて**サーバの
    // 記録（一覧）まで**届くこと。一覧は後から繋いだブラウザの初期スナップショットの
    // 材料なので、ここに乗らないと、開き直した画面だけ値が空になる
    let a2s = A2s::start("effort-report").await;
    let (session, _transcript) = a2s.start_session();
    a2s.wait_for_listed("1枚出る", |listed| listed.len() == 1)
        .await;

    assert!(a2s.manager.apply_effort(&session, Some("high".to_string())));
    a2s.wait_for_listed("エフォートが載る", |listed| {
        listed.first().and_then(|meta| meta.effort.as_deref()) == Some("high")
    })
    .await;

    // 変わっていなければ配らない（3秒ごとに届くので、洪水の歯止め）
    assert!(!a2s.manager.apply_effort(&session, Some("high".to_string())));

    // 受け付けないモデルへ替わった（欄ごと無い）。消える向きも届く
    assert!(a2s.manager.apply_effort(&session, None));
    a2s.wait_for_listed("エフォートが消える", |listed| {
        listed.first().is_some_and(|meta| meta.effort.is_none())
    })
    .await;

    session.kill();
}

// ---------------------------------------------------------------------------
// 画面配信（設計§7、テスト計画フェーズ4）
// ---------------------------------------------------------------------------

/// ブラウザの役で受け取ったフレームを、xterm.js の代わりに vt100 へ書く。
///
/// **フレームの意味論をブラウザと同じに解釈する**のが要点（設計§4-3）。
/// 0x03 は画面を作り直してから書く、0x01 は書き足す——`TerminalPane` の実装と同じ約束で、
/// これが成り立っていることが「フロント無改修」の中身になる。
struct Mirror {
    parser: vt100::Parser,
    cols: u16,
    rows: u16,
    snapshots: usize,
    outputs: usize,
}

impl Mirror {
    fn new(cols: u16, rows: u16) -> Self {
        Self {
            parser: vt100::Parser::new(rows, cols, 1000),
            cols,
            rows,
            snapshots: 0,
            outputs: 0,
        }
    }

    fn apply(&mut self, framed: &[u8]) {
        let frame = protocol::frame::decode(framed).expect("フレームを分解できること");
        match frame.kind {
            protocol::frame::FrameKind::PtySnapshot => {
                // 「画面をリセットしてから書け」
                self.parser = vt100::Parser::new(self.rows, self.cols, 1000);
                self.parser.process(frame.payload);
                self.snapshots += 1;
            }
            protocol::frame::FrameKind::PtyOutput => {
                self.parser.process(frame.payload);
                self.outputs += 1;
            }
            other => panic!("ブラウザ向けの経路に画面のフレームが漏れています: {other:?}"),
        }
    }

    fn text(&self) -> String {
        self.parser.screen().contents()
    }
}

/// 目印が画面に現れるまでフレームを受け取り続ける。
async fn wait_for_screen(
    frames: &mut tokio::sync::broadcast::Receiver<bytes::Bytes>,
    mirror: &mut Mirror,
    marker: &str,
) {
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    while !mirror.text().contains(marker) {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let received = tokio::time::timeout(remaining, frames.recv())
            .await
            .unwrap_or_else(|_| {
                panic!(
                    "{TIMEOUT:?} 以内に {marker:?} が画面へ現れませんでした。実際の画面:\n{}",
                    mirror.text()
                )
            });
        match received {
            Ok(framed) => mirror.apply(&framed),
            Err(err) => panic!("画面の配信が切れました: {err}"),
        }
    }
}

#[tokio::test]
async fn 端末を開くと画面が届き_閉じると止まる() {
    // 検収「配信対象」。**誰も見ていないセッションの画面は1バイトも出ない**（要件5-2）
    let a2s = A2s::start("screen").await;
    let (session, _transcript) = a2s.start_session();
    a2s.wait_for_listed("1枚出る", |listed| listed.len() == 1)
        .await;
    let card_id = session.card_id;

    let (blank, mut frames) = a2s
        .browser
        .subscribe_pty(card_id, 1, 100, 30)
        .expect("端末を開けること");

    // 最初に渡されるのは「画面を消せ」だけ。リモートに“いまの生バイト”は存在しない
    let frame = protocol::frame::decode(&blank).expect("フレームを分解できること");
    assert_eq!(frame.kind, protocol::frame::FrameKind::PtySnapshot);
    assert!(frame.payload.is_empty(), "空でない画面が渡されています");

    // PC の中で組み立てられた画面が、ブラウザの意味論のまま再現される
    let mut mirror = Mirror::new(100, 30);
    wait_for_screen(&mut frames, &mut mirror, testkit::fake_claude::READY_MARKER).await;
    assert!(mirror.snapshots > 0, "全画面から始まっていません");

    // 閉じると止まる
    a2s.browser.release_client(card_id, 1);
    tokio::time::sleep(Duration::from_millis(SCREEN_MS * 4)).await;
    while frames.try_recv().is_ok() {}
    common::send_line(&session, "echo とまったはず");
    tokio::time::sleep(Duration::from_millis(SCREEN_MS * 4)).await;
    assert!(
        frames.try_recv().is_err(),
        "閉じたのに画面が流れ続けています"
    );

    session.kill();
}

#[tokio::test]
async fn 入力すると待たずに画面が追いつく() {
    // 設計§7-5 のホットウィンドウ。TUI の描き直しは入力から遅れて届くので、
    // 「入力を受けたら1回だけ返す」では描く前の画面を掴む
    let a2s = A2s::start("screen-hot").await;
    let (session, _transcript) = a2s.start_session();
    a2s.wait_for_listed("1枚出る", |listed| listed.len() == 1)
        .await;

    let (_blank, mut frames) = a2s
        .browser
        .subscribe_pty(session.card_id, 1, 100, 30)
        .expect("端末を開けること");
    let mut mirror = Mirror::new(100, 30);
    wait_for_screen(&mut frames, &mut mirror, testkit::fake_claude::READY_MARKER).await;

    // ブラウザからのキー入力（0x02）と同じ経路で送る
    a2s.browser
        .write_input(session.card_id, "echo ホットウィンドウ\r".as_bytes())
        .expect("端末へ書けること");

    wait_for_screen(&mut frames, &mut mirror, "ホットウィンドウ").await;
    assert!(mirror.outputs > 0, "差分ではなく全画面ばかり送っています");

    session.kill();
}

#[tokio::test]
async fn 大きさを変えると画面が作り直される() {
    // 設計§7-4。PC 側の端末を同じ桁に揃えてから全画面を送り直す
    let a2s = A2s::start("screen-resize").await;
    let (session, _transcript) = a2s.start_session();
    a2s.wait_for_listed("1枚出る", |listed| listed.len() == 1)
        .await;

    let (_blank, mut frames) = a2s
        .browser
        .subscribe_pty(session.card_id, 1, 100, 30)
        .expect("端末を開けること");
    let mut mirror = Mirror::new(100, 30);
    wait_for_screen(&mut frames, &mut mirror, testkit::fake_claude::READY_MARKER).await;
    let before = mirror.snapshots;

    // 開き直し＝新しい大きさでの購読（ブラウザ側の `SubPty` はこの形で届く）
    let (_blank, mut frames) = a2s
        .browser
        .subscribe_pty(session.card_id, 1, 60, 20)
        .expect("端末を開けること");
    let mut mirror = Mirror::new(60, 20);
    wait_for_screen(&mut frames, &mut mirror, testkit::fake_claude::READY_MARKER).await;

    assert!(
        mirror.snapshots > 0,
        "大きさを変えたのに全画面が来ていません（前回 {before} 枚）"
    );
    let (rows, cols) = mirror.parser.screen().size();
    assert_eq!((cols, rows), (60, 20), "画面の大きさが揃っていません");

    session.kill();
}

#[tokio::test]
async fn 画面の設定を変えると動いているセッションにも効く() {
    // 設計§13-3。**次に繋ぎ直すまで古い間隔で送り続けない**のが要点で、動いている
    // セッションの端末を作り直す（遡り行数）ところまで含めて効かせる。
    //
    // 送る周期のほうも見る。画面に「更新間隔 0.3秒」と出ていても、**その値が端末まで
    // 運ばれていなければ表示が嘘になる**（DB → A2S → 端末と3段あるので、手前だけ見ても
    // 一致の保証が無い）。**周期そのものを時間で測ることはしない**——負荷に左右される
    // 数値を合否にすると、通しのときだけ落ちるテストが増える（PJTガイドライン）。
    //
    // 2つの値をわざと違う数にしてあるのは、**取り違えても気づけるようにする**ため。
    // 同じ数だと、片方をもう片方から取ってくる実装でも両方の断言が通る。
    let a2s = A2s::start("screen-intervals").await;
    let (session, _transcript) = a2s.start_session();
    a2s.wait_for_listed("1枚出る", |listed| listed.len() == 1)
        .await;

    let screen = session
        .screen()
        .expect("セルフホストなら端末がある")
        .clone();
    assert_eq!(
        screen.scrollback_lines(),
        server_core::db::settings::Intervals::default().scrollback_lines as usize,
        "名乗りの応答で受け取った既定が効いていない"
    );
    assert_eq!(
        screen.screen_ms(),
        SCREEN_MS,
        "名乗りの応答で受け取った周期が効いていない"
    );

    a2s.hub
        .set_intervals(
            a2s.account_id,
            server_core::db::settings::Intervals {
                sync_interval_secs: 1,
                // 画面の選択肢に足した値そのもの（要件「0.05秒と1秒の谷を埋める」）
                screen_interval_ms: 300,
                scrollback_lines: 400,
            },
        )
        .await
        .expect("設定を変えられること");

    let deadline = tokio::time::Instant::now() + TIMEOUT;
    while screen.scrollback_lines() != 400 || screen.screen_ms() != 300 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "{TIMEOUT:?} 以内に届きませんでした（遡り {} 行 / 周期 {} ミリ秒）",
            screen.scrollback_lines(),
            screen.screen_ms()
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    session.kill();
}

#[tokio::test]
async fn 読み込んだ間隔は次の接続を待たずに配られる() {
    // **読み込みだけ別の道を作らない**（持ち出し設計§12）。ファイルから入った間隔も
    // `PUT` と同じ経路（`SessionHostHub::set_intervals`）を通るので、繋がっている PC へ
    // その場で届く。届かないと、次に繋ぎ直すまで古い間隔で送り続ける
    let a2s = A2s::start_full("import-intervals", false, 600, None).await;
    let (session, transcript) = a2s.start_session();
    a2s.tell_transcript(&session, &transcript).await;
    append(&transcript, &sample_lines());

    // 10分間隔なので、待っても来ない
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert!(
        a2s.registry
            .get(session.card_id)
            .map(|record| record.transcript_snapshot().is_empty())
            .unwrap_or(true),
        "長い間隔を指定したのに、すぐ送られてきている"
    );

    // ファイルを読み込ませる（画面がやることと同じ）
    let addr = a2s.addr;
    let body = format!(
        r#"{{"kind":"{}","format":{},"settings":{{"sync_interval_secs":1}}}}"#,
        server_core::portable::KIND,
        server_core::portable::FORMAT
    );
    let response = tokio::task::spawn_blocking(move || {
        testkit::request(addr, "POST", "/api/settings/import", Some(&body), None)
    })
    .await
    .expect("HTTPスレッドが落ちないこと")
    .expect("応答を読めること");
    assert_eq!(response.status, 200, "{}", response.body);

    let nodes = a2s.wait_for_nodes(session.card_id, 3).await;
    assert_eq!(nodes.len(), 3, "読み込んだ間隔が PC へ配られていない");

    session.kill();
}

// --- フォルダとファイルの往復（イシューグループ_2026_0805_0514 設計§5〜§7）------

/// 使い捨ての木を1つ作り、その場所を返す。
fn sample_tree(dir: &Path) -> PathBuf {
    let root = dir.join("覗く先");
    std::fs::create_dir_all(root.join("src")).expect("フォルダを作れること");
    std::fs::write(root.join("計画.md"), "# 計画\n- [x] 済み\n").expect("ファイルを作れること");
    root
}

fn ask(
    account_id: uuid::Uuid,
    target: Option<protocol::AgentId>,
) -> server_core::session_host::HostAskRequest {
    server_core::session_host::HostAskRequest { account_id, target }
}

#[tokio::test]
async fn 一覧と中身が_A2S_越しに取れる() {
    // ローカルの単体（`session-host-core`）が確かめているのは読み方の決まりで、
    // ここが確かめるのは**線を跨いで往復すること**。この線には ack しか往復が無く、
    // 「答えが要る問い」を通すのは初めてになる（設計§4）
    let a2s = A2s::start("hostfs-roundtrip").await;
    let root = sample_tree(&a2s.dir);
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    let listing = a2s
        .browser
        .list_dir(
            ask(a2s.account_id, Some(target)),
            Some(&root.display().to_string()),
        )
        .await
        .expect("一覧が取れること");
    let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(
        names,
        vec!["src", "計画.md"],
        "読み方の決まりが線の向こうから届くこと"
    );

    let content = a2s
        .browser
        .read_file(
            ask(a2s.account_id, Some(target)),
            &root.join("計画.md").display().to_string(),
        )
        .await
        .expect("中身が取れること");
    assert!(content.text.contains("- [x] 済み"));
}

#[tokio::test]
async fn 答えが返らないときは時間で打ち切り空の一覧を返さない() {
    // **黙って空を返すのがいちばん悪い。** フォルダが本当に空なのか、届かなかったのかを
    // 利用者が区別できなくなる（設計§7）
    let a2s = A2s::start_with("hostfs-timeout", true).await;
    let root = sample_tree(&a2s.dir);
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    // 線を塞ぐ。**切るのではなく塞ぐ**——切ると繋ぎ直して答えが届いてしまう
    a2s.sniffer.as_ref().expect("中継が居ること").block();

    let err = a2s
        .browser
        .list_dir(
            ask(a2s.account_id, Some(target)),
            Some(&root.display().to_string()),
        )
        .await
        .expect_err("打ち切られること");

    assert_eq!(err, server_core::session_host::HostAskError::Timeout);
    assert_eq!(err.message(), "PC が応じません");
}

#[tokio::test]
async fn 識別子の合わない答えは捨てられる() {
    // このチャネルはアカウント単位なので、**問うていないインスタンスにも届く**。
    // 番号が合わないものを取り込むと、別の要求へ他人の答えを渡すことになる
    let a2s = A2s::start("hostfs-stray").await;

    let stray = protocol::a2s::RequestId::new();
    let accepted = a2s.hub.resolve_reply(
        stray,
        protocol::a2s::HostReply::Failed {
            reason: protocol::a2s::HostFailure::NotFound,
            detail: "誰も待っていない".to_string(),
        },
    );

    assert!(
        accepted.is_some(),
        "待っていない番号の答えは受け取らず、渡せなかったものとして返ってくること"
    );
}

/// `mark` から後で、この相関キーを持つ行。
fn 声(mark: usize, 欄: &str, 値: &str) -> Vec<serde_json::Value> {
    session_host_core::logging::capture::sink().matching(mark, 欄, 値)
}

#[tokio::test]
async fn 打ち切られた要求へ遅れて届いた答えは黙って消えない() {
    // 待ち手が消えたあとに届いた答えは、いままで無音で消えていた。画面には既に
    // 「PC が応じません」が出ているので、**本当に届かなかった**のか
    // **間に合わなかっただけ**なのかを、後から読んで区別できない（設計§10-3）
    let a2s = A2s::start("hostfs-late-voice").await;
    let sink = session_host_core::logging::capture::sink();
    let mark = sink.mark();

    let id = protocol::a2s::RequestId::new();
    // 待ち口を開けてから受け手を落とす＝時間切れで諦めた形
    drop(a2s.hub.expect_reply(id));

    let back = a2s.hub.resolve_reply(
        id,
        protocol::a2s::HostReply::Failed {
            reason: protocol::a2s::HostFailure::NotFound,
            detail: "遅れて届いた".to_string(),
        },
    );
    assert!(
        back.is_some(),
        "渡せなかったので返ってくること（**制御の流れは変えない**）"
    );

    let lines = 声(mark, "request_id", &id.to_string());
    assert_eq!(lines.len(), 1, "1行だけ出ること: {lines:#?}");
    assert_eq!(lines[0]["level"], "WARN");
    // 中身は載せず種別だけ（設計§9-1。一覧 512 KiB・中身 3 MiB）
    assert_eq!(lines[0]["kind"], "failed");
}

#[tokio::test]
async fn 自分宛てでない答えは_debug_に留まる() {
    // **このチャネルはアカウント単位なので、問うていないインスタンスにも毎回届く。**
    // ここを warn にすると鳴り続けて読まれなくなる（設計§10-1）。
    // 過剰に鳴らす実装なら落ちる向きのテストで、§10-3 の判断を機械で固定できるのはここだけ
    let a2s = A2s::start("hostfs-stray-voice").await;
    let sink = session_host_core::logging::capture::sink();
    let mark = sink.mark();

    let stray = protocol::a2s::RequestId::new();
    let back = a2s.hub.resolve_reply(
        stray,
        protocol::a2s::HostReply::Failed {
            reason: protocol::a2s::HostFailure::NotFound,
            detail: "誰も待っていない".to_string(),
        },
    );
    assert!(back.is_some());

    let lines = 声(mark, "request_id", &stray.to_string());
    assert_eq!(lines.len(), 1, "{lines:#?}");
    assert_eq!(
        lines[0]["level"], "DEBUG",
        "毎回起きる経路を warn にしてはいけない"
    );
}

#[tokio::test]
async fn 大きさ変更を伝えられないときは理由が残る() {
    // `relay` は届かない理由を返すのに、呼び出し側が捨てていた（設計§10-3）。
    // **同じ経路に `tell_agent`（画面の送出開始・停止）も乗っている。**
    let a2s = A2s::start("resize-voice").await;
    let sink = session_host_core::logging::capture::sink();
    let mark = sink.mark();

    // 記録に無いカード＝どのインスタンスも持っていない
    let unknown = CardId::new();
    a2s.browser.resize(unknown, 80, 24);

    let lines = 声(mark, "card_id", &unknown.to_string());
    assert_eq!(lines.len(), 1, "{lines:#?}");
    assert_eq!(lines[0]["level"], "WARN");
    // **数値は欄に置く。** 本文へ埋めると間引きの鍵が散り、窓を掴んで動かすあいだ
    // 1行ずつ増える（設計§6-3）
    assert_eq!(lines[0]["cols"], 80);
    assert_eq!(lines[0]["rows"], 24);
    assert!(
        lines[0]["reason"].as_str().is_some_and(|r| !r.is_empty()),
        "届かない理由が載ること: {lines:#?}"
    );
}

#[tokio::test]
async fn 打ち切ったあとに届いた答えは待ち行列に溜まらない() {
    // 消し忘れると、遅れて届いた答えが誰にも渡らないまま積み上がる（設計§7）。
    // 打ち切った**あと**に同じ番号で渡してみて、受け取られないことで確かめる
    let a2s = A2s::start_with("hostfs-late", true).await;
    let root = sample_tree(&a2s.dir);
    let target = a2s.hub.online_of(a2s.account_id).await[0];
    a2s.sniffer.as_ref().expect("中継が居ること").block();

    let err = a2s
        .browser
        .list_dir(
            ask(a2s.account_id, Some(target)),
            Some(&root.display().to_string()),
        )
        .await
        .expect_err("打ち切られること");
    assert_eq!(err, server_core::session_host::HostAskError::Timeout);

    // 打ち切った時点の番号は分からないが、**待ち行列が空**なら、どんな番号を渡しても
    // 受け取られない。1つでも残っていれば、その番号は受け取られるはず
    for _ in 0..4 {
        let accepted = a2s.hub.resolve_reply(
            protocol::a2s::RequestId::new(),
            protocol::a2s::HostReply::Failed {
                reason: protocol::a2s::HostFailure::NotFound,
                detail: String::new(),
            },
        );
        assert!(
            accepted.is_some(),
            "打ち切ったあとの答えは受け取られないこと"
        );
    }
}

#[tokio::test]
async fn 能力を名乗らない_PC_へは問いを投げない() {
    // 古いホストは知らない種別を受け取っても**接続を保ち、警告を出して無視する**
    // （§23-1 の実測）。投げると時間切れの「応じません」しか出せず、本当の理由
    // （版が古い）を伝えられない
    let a2s = A2s::start("hostfs-old").await;
    let root = sample_tree(&a2s.dir);
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    // 名乗りを「古い版」へ書き換える（能力の欄を持たない Hello と同じ状態）
    let old = serde_json::json!({
        "available_modes": ["default"],
        "always_bypass_permissions": false,
        "agent_version": "0.1.5",
    });
    pairing::save_capabilities(a2s.hub.db(), target, old)
        .await
        .expect("名乗りを書き換えられること");

    let started = tokio::time::Instant::now();
    let err = a2s
        .browser
        .list_dir(
            ask(a2s.account_id, Some(target)),
            Some(&root.display().to_string()),
        )
        .await
        .expect_err("断ること");

    assert_eq!(err, server_core::session_host::HostAskError::Unsupported);
    // **待たずに断ること。** 時間切れを待つなら、判定を置いた意味が無い
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "投げる前に断ること（{:?} かかった）",
        started.elapsed()
    );
    // 接続は無事（この PC はまだセッションを起こせる）
    assert!(!a2s.hub.online_of(a2s.account_id).await.is_empty());
}

/// バイト列の名乗りが無い PC でも、**フォルダとテキストは今までどおり読める**
/// （`ファイル閲覧で画像とHTMLも表示する` 設計§3-4。テスト計画フェーズ3）。
///
/// **`Need::HostFs` に相乗りさせていないことの裏取りである。** まとめてしまうと
/// 「フォルダも読めません」に退化するが、**断り方が同じ 409 なので画面からは気づけない。**
#[tokio::test]
async fn バイト列を名乗らない_PC_でもフォルダとテキストは読める() {
    let a2s = A2s::start("blob-old").await;
    let root = sample_tree(&a2s.dir);
    std::fs::write(root.join("撮った.png"), [0x89, 0x50, 0x4e, 0x47]).expect("置けること");
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    // フォルダとログは名乗るが、**バイト列だけ名乗らない**古い版と同じ状態にする
    let old = serde_json::json!({
        "available_modes": ["default"],
        "always_bypass_permissions": false,
        "agent_version": "0.1.32",
        "supports_host_fs": true,
        "supports_log_read": true,
    });
    pairing::save_capabilities(a2s.hub.db(), target, old)
        .await
        .expect("名乗りを書き換えられること");

    let started = tokio::time::Instant::now();
    let err = a2s
        .browser
        .read_blob(
            ask(a2s.account_id, Some(target)),
            &root.join("撮った.png").display().to_string(),
        )
        .await
        .expect_err("断ること");

    assert_eq!(err, server_core::session_host::HostAskError::Unsupported);
    // **待たずに断ること。** 投げてしまうと、古いホストは黙るので時間切れまで返らない
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "投げる前に断ること（{:?} かかった）",
        started.elapsed()
    );

    // **ここがこのテストの主眼。** 同じ PC で、フォルダとテキストは通り続ける
    let listing = a2s
        .browser
        .list_dir(
            ask(a2s.account_id, Some(target)),
            Some(&root.display().to_string()),
        )
        .await
        .expect("フォルダは今までどおり読めること");
    assert!(!listing.entries.is_empty());

    let content = a2s
        .browser
        .read_file(
            ask(a2s.account_id, Some(target)),
            &root.join("計画.md").display().to_string(),
        )
        .await
        .expect("テキストも今までどおり読めること");
    assert!(content.text.contains("- [x] 済み"));
}

/// 線の上限いっぱい（10 MiB）の画像が、**本物の線を往復する**
/// （設計§4-2・§15 の1。テスト計画フェーズ1 未決1 の恒久版）。
///
/// 机上では「base64 で 13.3 MiB、フレームの上限 16 MiB の内側」と言えるが、
/// **通ることは通してみないと言えない**。ここが唯一その1通を実際に流す場所になる。
/// 天井（`MAX_BLOB_BYTES`、100 MiB）ではなく線の上限（`WIRE_BLOB_MAX_BYTES`）で流す——
/// サーバを介す道で運べるのはこちらまでで、天井の大きさは線に載せずに断る。
#[tokio::test]
async fn 上限いっぱいの画像が線を往復する() {
    let a2s = A2s::start("blob-large").await;
    let root = sample_tree(&a2s.dir);
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    // **その場で作ってその場で消す**（`fixtures/` にも一時フォルダにも残さない）。
    // 中身を 0 埋めにしないのは、base64 の往復で桁がずれても気づけるようにするため
    let size = protocol::fs::WIRE_BLOB_MAX_BYTES as usize;
    let body: Vec<u8> = (0..size).map(|at| (at % 251) as u8).collect();
    let path = root.join("大きい.png");
    std::fs::write(&path, &body).expect("置けること");

    let blob = a2s
        .browser
        .read_blob(
            ask(a2s.account_id, Some(target)),
            &path.display().to_string(),
        )
        .await
        .expect("上限いっぱいでも往復すること");

    assert_eq!(blob.bytes, size as u64);
    assert_eq!(blob.data.len(), size, "丸ごと届くこと");
    // 全バイトを比べる。**長さだけ見ると、途中が化けても通る**
    assert_eq!(blob.data, body, "1バイトも化けていないこと");
    assert_eq!(blob.media_type, "image/png");

    let _ = std::fs::remove_file(&path);
}

/// 線の上限を超える画像は、**PC が線へ載せずに**大きすぎると断る。
///
/// 載せると 16 MiB のフレームを超えて、受け取る側が**無言で接続を切る**
/// （`session-host-core/src/link.rs` の注記）。断りが返ることと、**断った後も接続が生きて
/// いること**の両方を見る——切れていれば、続く小さな読みが落ちる。
#[tokio::test]
async fn 線の上限を超える画像は_PC_が線へ載せずに大きすぎると断る() {
    let a2s = A2s::start("blob-over-wire").await;
    let root = sample_tree(&a2s.dir);
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    // 中身を読まずに大きさで断るので、大きさだけ持つ空のファイルでよい
    let path = root.join("大きい.png");
    let file = std::fs::File::create(&path).expect("置けること");
    file.set_len(protocol::fs::WIRE_BLOB_MAX_BYTES + 1)
        .expect("大きさを決められること");
    drop(file);

    let err = a2s
        .browser
        .read_blob(
            ask(a2s.account_id, Some(target)),
            &path.display().to_string(),
        )
        .await
        .expect_err("断ること");
    match err {
        server_core::session_host::HostAskError::Failed {
            reason: protocol::a2s::HostFailure::TooLarge,
            detail,
        } => assert!(
            detail.contains("サーバを介すと"),
            "サーバを介す構成の理由が出ること: {detail}"
        ),
        other => panic!("TooLarge で断ること: {other:?}"),
    }
    let _ = std::fs::remove_file(&path);

    // 接続は無事。同じ線で小さな画像が読める
    let small = root.join("小さい.png");
    std::fs::write(&small, vec![0x89u8; 1024]).expect("置けること");
    let blob = a2s
        .browser
        .read_blob(
            ask(a2s.account_id, Some(target)),
            &small.display().to_string(),
        )
        .await
        .expect("断った後も同じ線で読めること");
    assert_eq!(blob.bytes, 1024);
    let _ = std::fs::remove_file(&small);
}

/// 線の上限を超える添付は、**サーバが線へ載せずに**大きすぎると断る（書く向き）。
///
/// 読む向きの試験（上）の鏡。載せてしまうと、PC へ届く前にフレームの壁で接続が切れる。
#[tokio::test]
async fn 線の上限を超える添付は_サーバが線へ載せずに大きすぎると断る() {
    let a2s = A2s::start("blob-write-over-wire").await;
    let target = a2s.hub.online_of(a2s.account_id).await[0];
    let card_id = protocol::CardId(uuid::Uuid::new_v4());

    let err = a2s
        .browser
        .write_blob(
            ask(a2s.account_id, Some(target)),
            card_id,
            "image/png",
            vec![0u8; protocol::fs::WIRE_BLOB_MAX_BYTES as usize + 1],
        )
        .await
        .expect_err("断ること");
    match err {
        server_core::session_host::HostAskError::Failed {
            reason: protocol::a2s::HostFailure::TooLarge,
            detail,
        } => assert!(
            detail.contains("サーバを介すと"),
            "サーバを介す構成の理由が出ること: {detail}"
        ),
        other => panic!("TooLarge で断ること: {other:?}"),
    }

    // 接続は無事。同じ線で小さな添付が置ける
    let written = a2s
        .browser
        .write_blob(
            ask(a2s.account_id, Some(target)),
            card_id,
            "image/png",
            vec![0x89, 0x50, 0x4e, 0x47],
        )
        .await
        .expect("断った後も同じ線で置けること");
    assert_eq!(written.bytes, 4);
}

/// 上限いっぱいの**テキスト**が、本物の線を往復する
/// （`表示できるテキストの上限を3MBへ上げる`）。
///
/// **画像側にはこの1本が在ったが、テキスト側には無かった。** 上限が 256 KiB のうちは
/// 気にする大きさではなかったが、3 MiB になったので画像と同じ理由でここが要る——
/// 机上では「フレームの上限 16 MiB の内側」と言えても、**通ることは通してみないと
/// 言えない**。
///
/// ついでに `HOST_FS_TIMEOUT`（5秒）も見ている。**この経路は時間切れを持っている**ので、
/// 遅すぎれば往復そのものが `Timeout` で落ちる。かかった時間は印字して記録に残す
/// （判定にはしない——載っている機械の混み具合で動くため）。
#[tokio::test]
async fn 上限いっぱいのテキストが線を往復する() {
    let a2s = A2s::start("file-large").await;
    let root = sample_tree(&a2s.dir);
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    // **同じ字の繰り返しにしない。** JSON にするとき膨らむ字（引用符・バックスラッシュ・
    // 改行・タブ）と多バイト字を混ぜておかないと、**エスケープの往復で化けても気づけない**。
    // 最後は ASCII で埋めて、上限ちょうどのバイト数に合わせる
    let size = protocol::fs::WHOLE_TEXT_BYTES as usize;
    let unit = "あ\"\\\n行\t";
    let mut body = String::with_capacity(size + unit.len());
    while body.len() + unit.len() <= size {
        body.push_str(unit);
    }
    while body.len() < size {
        body.push('a');
    }
    assert_eq!(body.len(), size, "材料が上限ちょうどであること");

    let path = root.join("大きい.txt");
    std::fs::write(&path, &body).expect("置けること");

    let started = std::time::Instant::now();
    let content = a2s
        .browser
        .read_file(
            ask(a2s.account_id, Some(target)),
            &path.display().to_string(),
        )
        .await
        .expect("上限いっぱいでも往復すること");
    let took = started.elapsed();

    assert_eq!(content.bytes, size as u64);
    assert_eq!(content.text.len(), size, "丸ごと届くこと");
    // 全文を比べる。**長さだけ見ると、途中が化けても通る**
    assert_eq!(content.text, body, "1バイトも化けていないこと");
    // 上限の内側なので、切ったことにはならない
    assert!(!content.truncated, "上限の内側では切らないこと");

    eprintln!("上限いっぱい（{size} バイト）の往復にかかった時間：{took:?}");

    let _ = std::fs::remove_file(&path);
}

// --- 設定の上限と窓読み（`ファイル閲覧の上限を設定から変え、大きいものは流し読みする`
// 設計§4。テスト計画フェーズ2）------------------------------------------------------

/// 試験で渡す「設定の上限」。選択肢の 5 GB（ローカルの既定）
const FIVE_GIB: u64 = 5 * 1024 * 1024 * 1024;

/// 窓読みだけを名乗らない PC の名乗り（`supports_host_fs` は真のまま、
/// `supports_file_range` だけを欠く）。**全部の欄が無い古い名乗りにすると
/// `Need::HostFs` で先に 409 になり、窓読みの判定まで届かない**
fn 窓読みを名乗らない名乗り() -> serde_json::Value {
    serde_json::json!({
        "available_modes": ["default"],
        "always_bypass_permissions": false,
        "agent_version": "0.1.160",
        "supports_host_fs": true,
        "supports_log_read": true,
        "supports_blob_read": true,
        "supports_file_write": true,
    })
}

/// サーバが渡した設定の上限が**線を渡って PC まで届き、PC がそれで断る**。
///
/// PC の既定（3 MiB）なら 2 MiB は読めるので、1 MiB で断られたなら上限が線を渡っている。
#[tokio::test]
async fn 設定の上限が_PC_まで届きそれで断られる() {
    let a2s = A2s::start("file-limit").await;
    let root = sample_tree(&a2s.dir);
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    let size = 2 * 1024 * 1024usize;
    let unit = "abcあいう\n";
    let mut body = String::with_capacity(size + unit.len());
    while body.len() + unit.len() <= size {
        body.push_str(unit);
    }
    while body.len() < size {
        body.push('z');
    }
    let path = root.join("中くらい.txt");
    std::fs::write(&path, &body).expect("置けること");
    let path_text = path.display().to_string();

    let err = a2s
        .browser
        .read_file_within(ask(a2s.account_id, Some(target)), &path_text, 1024 * 1024)
        .await
        .expect_err("1 MiB の上限で断ること");
    let server_core::session_host::HostAskError::Failed { reason, detail } = err else {
        panic!("PC の断りとして返ること：{err:?}");
    };
    assert_eq!(reason, protocol::a2s::HostFailure::TooLarge);
    assert!(
        detail.contains(&size.to_string()),
        "実際の大きさの数字が入ること：{detail}"
    );

    // 同じファイルを大きい上限で読むと、一括で読む線の内側なので全文が届く
    let content = a2s
        .browser
        .read_file_within(ask(a2s.account_id, Some(target)), &path_text, FIVE_GIB)
        .await
        .expect("大きい上限なら読めること");
    assert!(!content.truncated, "一括で読む線の内側では切らないこと");
    assert_eq!(content.text, body, "1バイトも化けていないこと");

    let _ = std::fs::remove_file(&path);
}

/// 一括で読む線を超えるファイルが、**先頭の窓＋窓読みの繰り返しで線を往復し**、継ぐと
/// 元と1バイトも違わない。
#[tokio::test]
async fn 窓読みが線を往復し継ぐと元と一致する() {
    let a2s = A2s::start("file-range").await;
    let root = sample_tree(&a2s.dir);
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    // `上限いっぱいのテキストが線を往復する` と同じく、JSON で膨らむ字と多バイト字を混ぜる
    let size = (protocol::fs::WHOLE_TEXT_BYTES + 1024 * 1024) as usize;
    let unit = "あ\"\\\n行\t";
    let mut body = String::with_capacity(size + unit.len());
    while body.len() + unit.len() <= size {
        body.push_str(unit);
    }
    while body.len() < size {
        body.push('a');
    }
    let path = root.join("大きすぎる.txt");
    std::fs::write(&path, &body).expect("置けること");
    let path_text = path.display().to_string();

    let head = a2s
        .browser
        .read_file_within(ask(a2s.account_id, Some(target)), &path_text, FIVE_GIB)
        .await
        .expect("上限の内側なら読めること");
    assert!(
        head.truncated,
        "一括で読む線を超えたら先頭の窓だけを返すこと"
    );
    assert_eq!(head.bytes, size as u64);
    assert!(head.text.len() as u64 <= protocol::fs::WINDOW_BYTES);
    assert!(
        body.starts_with(&head.text),
        "先頭の窓が本文の先頭であること"
    );

    let mut joined = head.text.clone();
    let mut end = head.text.len() as u64;
    let mut slowest = Duration::ZERO;
    while end < size as u64 {
        let started = std::time::Instant::now();
        let chunk = a2s
            .browser
            .read_file_range(
                ask(a2s.account_id, Some(target)),
                &path_text,
                protocol::fs::FileRange {
                    offset: end,
                    length: protocol::fs::RANGE_MAX_BYTES,
                    align_line: false,
                },
                FIVE_GIB,
            )
            .await
            .expect("窓が線を往復すること（時間切れにならないこと）");
        slowest = slowest.max(started.elapsed());
        assert_eq!(chunk.start, end, "前の窓の終わりから続くこと");
        assert!(chunk.end > chunk.start, "進むこと");
        assert_eq!(chunk.bytes, size as u64);
        joined.push_str(&chunk.text);
        end = chunk.end;
    }
    // 全文を比べる。**長さだけ見ると、継ぎ目が欠けても重なっても通ることがある**
    assert_eq!(joined, body, "継ぐと1バイトも違わないこと");
    eprintln!("窓1つの往復で最も遅かったもの：{slowest:?}");

    let _ = std::fs::remove_file(&path);
}

/// 窓読みを名乗らない PC へは**窓読みを投げずに 409 で返し、待ち続けない**（設計§4-3）。
///
/// 本物の古い PC は知らない種別を黙って無視するので、投げると答えが永遠に返らない。
/// 試験の PC は実物の新しい版なので、投げてしまえば答えが返って `Ok` になる——
/// どちらの壊れ方でも、時間切れで包んだこの試験は赤になる。
#[tokio::test]
async fn 窓読みを名乗らない_PC_へは窓読みを投げずに断る() {
    let a2s = A2s::start("range-old").await;
    let root = sample_tree(&a2s.dir);
    let target = a2s.hub.online_of(a2s.account_id).await[0];
    pairing::save_capabilities(a2s.hub.db(), target, 窓読みを名乗らない名乗り())
        .await
        .expect("名乗りを書き換えられること");

    let started = tokio::time::Instant::now();
    let answer = tokio::time::timeout(
        Duration::from_secs(10),
        a2s.browser.read_file_range(
            ask(a2s.account_id, Some(target)),
            &root.join("計画.md").display().to_string(),
            protocol::fs::FileRange {
                offset: 0,
                length: protocol::fs::WINDOW_BYTES,
                align_line: false,
            },
            FIVE_GIB,
        ),
    )
    .await
    .expect("待ち続けないこと（固まらずに答えが出ること）");
    let err = answer.expect_err("名乗らない PC には投げずに断ること");
    assert_eq!(err, server_core::session_host::HostAskError::Unsupported);
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "投げる前に断ること（{:?} かかった）",
        started.elapsed()
    );
    // 接続は無事
    assert!(!a2s.hub.online_of(a2s.account_id).await.is_empty());
}

/// 窓読みを名乗らない PC で一括で読む線を超えるファイルを開くと、**501 と「PC 側が古い」の文**
/// になる（設計§4-3）。「設定から変えられる」とは言わない——その PC では上げても開けない。
///
/// 試験の PC は実物の新しい版。サーバが上限を `WHOLE_TEXT_BYTES` に切って渡すので PC が
/// `TooLarge` を返し、言い換えの道を通る。切って渡していないと PC は先頭の窓を返して
/// `Ok` になり、この試験が落ちる——それ自体が設計§4-3 の守り。
#[tokio::test]
async fn 窓読みを名乗らない_PC_で大きいファイルを開くと古い版だと言う() {
    let a2s = A2s::start("large-old").await;
    let root = sample_tree(&a2s.dir);
    let target = a2s.hub.online_of(a2s.account_id).await[0];
    pairing::save_capabilities(a2s.hub.db(), target, 窓読みを名乗らない名乗り())
        .await
        .expect("名乗りを書き換えられること");

    let path = root.join("大きい.log");
    std::fs::write(
        &path,
        "a".repeat(protocol::fs::WHOLE_TEXT_BYTES as usize + 1),
    )
    .expect("置けること");

    let err = a2s
        .browser
        .read_file_within(
            ask(a2s.account_id, Some(target)),
            &path.display().to_string(),
            FIVE_GIB,
        )
        .await
        .expect_err("古い PC では開けないこと");
    let server_core::session_host::HostAskError::Failed { reason, detail } = err else {
        panic!("PC の断りとして返ること：{err:?}");
    };
    assert_eq!(reason, protocol::a2s::HostFailure::Unavailable);
    assert!(
        detail.contains("版が古い"),
        "PC 側が古いと言うこと：{detail}"
    );
    assert!(
        detail.contains(&protocol::fs::human_bytes(protocol::fs::WHOLE_TEXT_BYTES)),
        "一括で読む線の大きさを言うこと：{detail}"
    );
    assert!(
        !detail.contains("設定"),
        "設定から変えられるとは言わないこと：{detail}"
    );

    // 同じ PC・同じ上限でも、一括で読む線の内側のファイルは今までどおり読める
    let content = a2s
        .browser
        .read_file_within(
            ask(a2s.account_id, Some(target)),
            &root.join("計画.md").display().to_string(),
            FIVE_GIB,
        )
        .await
        .expect("小さいファイルは今までどおり読めること");
    assert!(content.text.contains("- [x] 済み"));

    let _ = std::fs::remove_file(&path);
}

#[tokio::test]
async fn 他人の_PC_と知らない_PC_は同じ言葉で断られる() {
    // 言い分けると、IDを総当たりして他人の PC の存在を調べられる（設計§18）
    let a2s = A2s::start("hostfs-tenancy").await;
    let root = sample_tree(&a2s.dir);

    // ① 知らない PC
    let unknown = protocol::AgentId(uuid::Uuid::new_v4());
    let err_unknown = a2s
        .browser
        .list_dir(
            ask(a2s.account_id, Some(unknown)),
            Some(&root.display().to_string()),
        )
        .await
        .expect_err("断ること");

    // ② 他人のアカウントの PC（実在する行）
    let other_account = pairing::ensure_account(a2s.hub.db(), "よそのひと")
        .await
        .expect("別のアカウントを作れること");
    let other_agent = pairing::ensure_agent(a2s.hub.db(), other_account, "よその PC")
        .await
        .expect("別の PC を登録できること");
    let err_other = a2s
        .browser
        .list_dir(
            ask(a2s.account_id, Some(other_agent)),
            Some(&root.display().to_string()),
        )
        .await
        .expect_err("断ること");

    assert_eq!(
        err_unknown,
        server_core::session_host::HostAskError::UnknownHost
    );
    assert_eq!(err_other, err_unknown, "同じ言葉で断ること");

    // 中身の口も同じ扱いであること（片方だけ穴が空くのを防ぐ）
    let err_file = a2s
        .browser
        .read_file(
            ask(a2s.account_id, Some(other_agent)),
            &root.join("計画.md").display().to_string(),
        )
        .await
        .expect_err("断ること");
    assert_eq!(err_file, err_unknown);
}

#[tokio::test]
async fn 繋がっていない_PC_は理由が返る() {
    // **枠そのものは出す**ので、辿れない理由が要る（設計§17）。黙って空だと
    // 「追加したはずの PJT が消えた」に見える
    let a2s = A2s::start("hostfs-offline").await;
    let root = sample_tree(&a2s.dir);

    // 同じアカウントの、一度も繋がっていない PC を登録する
    let sleeping = pairing::ensure_agent(a2s.hub.db(), a2s.account_id, "寝ている PC")
        .await
        .expect("PC を登録できること");

    let err = a2s
        .browser
        .list_dir(
            ask(a2s.account_id, Some(sleeping)),
            Some(&root.display().to_string()),
        )
        .await
        .expect_err("断ること");

    assert_eq!(err.message(), "指定された PC が繋がっていません");
}

// --- 抜け殻のカードを起こし直す（接続断のカードを復旧ボタンで戻す 設計§6）---------

/// カードを1枚、**呼び戻し先つきで抜け殻にする**。
///
/// # なぜ「PC は繋がったまま」なのか
///
/// この機能の本命は**セルフホストでセッションホストだけが起き直した状態**である。
/// 繋ぎ直しのとき、サーバはその PC の全カードを一旦倒し、PC が報告し直したものだけ
/// 戻す（`gateway.rs` の `set_agent_live`）。だから**起き直して失われたカードは、
/// PC が繋がっていても倒れたまま残る**——ここで作るのはその状態である。
///
/// 線ごと切ってしまうと「PC が繋がっていません」で断られる側しか試せず、
/// **設計§6-1 がひっくり返した肝心のところを1度も通らない。**
async fn 抜け殻にする(
    a2s: &A2s,
) -> (Arc<session_host_core::session::Session>, protocol::CardId) {
    let (session, _transcript) = a2s.start_session();
    let claude_session_id = protocol::ClaudeSessionId::new();
    a2s.post_hook(
        session.token(),
        "SessionStart",
        &format!(r#"{{"session_id":"{claude_session_id}"}}"#),
    )
    .await;
    let listed = a2s
        .wait_for_listed("呼び戻し先が載る", |listed| {
            listed.len() == 1 && listed[0].claude_session_id == Some(claude_session_id)
        })
        .await;
    let card_id = listed[0].card_id;
    let agent_id = listed[0].agent_id.expect("PC を名乗っていること");

    // 繋ぎ直しと同じ手で鮮度だけを落とす。**実体（PC 側の PTY）はそのまま**なので、
    // これは「サーバから見て失われたカード」になる
    a2s.registry.set_agent_live(agent_id, false);
    let listed = a2s
        .wait_for_listed("接続断になる", |listed| {
            listed.len() == 1 && !listed[0].agent_connected
        })
        .await;
    assert!(listed[0].revivable(), "戻せる状態として見えていない");
    (session, card_id)
}

#[tokio::test]
async fn 接続断のカードでも宛先が解決できて指示が届く() {
    // **設計§6-1 がひっくり返したところ。** 既存の中継（`relay`）は
    // `agent_connected == true` を要求するので、`Kill` の形を写すと **100% 断られる**。
    // 動かないのではなく、いつも断られる
    let a2s = A2s::start("revive-cross").await;
    let (session, card_id) = 抜け殻にする(&a2s).await;

    a2s.browser
        .revive(server_core::session_host::ReviveRequest {
            account_id: a2s.account_id,
            card_id,
            op: None,
        })
        .await
        .expect("接続断のカードでも宛先が解決できること");

    // 届いた証拠は、**PC 側が同じ札で実体を載せ直したこと**。古い実体は畳まれている
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    loop {
        let live = a2s.manager.get(card_id);
        if live.is_some_and(|live| !Arc::ptr_eq(&live, &session)) {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "{TIMEOUT:?} 以内に起こし直されませんでした"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // 鮮度も戻る（新しい実体の報告が届くので）
    let listed = a2s
        .wait_for_listed("繋がった1枚になる", |listed| {
            listed.len() == 1 && listed[0].agent_connected
        })
        .await;
    assert_eq!(listed[0].card_id, card_id, "別のカードとして起きている");

    a2s.manager.get(card_id).expect("実体があること").kill();
}

#[tokio::test]
async fn 起こし直しの宛先が無い_PC_は理由が返る() {
    // 一度も繋がっていない PC のカード。**枠そのものは出す**ので、辿れない理由が要る
    let a2s = A2s::start("revive-offline").await;
    let (session, card_id) = 抜け殻にする(&a2s).await;

    // カードの名乗りを、繋がっていない PC へ付け替える
    let sleeping = pairing::ensure_agent(a2s.hub.db(), a2s.account_id, "寝ている PC")
        .await
        .expect("PC を登録できること");
    let mut 寝ている = a2s.registry.get(card_id).expect("記録があること").meta();
    寝ている.agent_id = Some(sleeping);
    寝ている.agent_connected = false;
    a2s.registry
        .apply(
            &server_core::registry::ReportOrigin {
                account_id: a2s.account_id,
                agent_id: Some(sleeping),
                account: None,
            },
            protocol::ws::ServerMessage::SessionUpsert {
                session: Box::new(寝ている),
            },
        )
        .await;

    let err = a2s
        .browser
        .revive(server_core::session_host::ReviveRequest {
            account_id: a2s.account_id,
            card_id,
            op: None,
        })
        .await
        .expect_err("断ること");
    assert_eq!(err, "指定された PC が繋がっていません");

    session.kill();
}

#[tokio::test]
async fn 起こし直しを名乗らない_PC_へは投げない() {
    // 古いホストは知らない種別を**接続を保ったまま警告を出して無視する**。投げると
    // 永遠に何も起きず、画面には理由すら出せない（設計§5-3）
    let a2s = A2s::start("revive-old").await;
    let (session, card_id) = 抜け殻にする(&a2s).await;
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    // 名乗りを「古い版」へ書き換える（能力の欄を持たない Hello と同じ状態）
    let old = serde_json::json!({
        "available_modes": ["default"],
        "always_bypass_permissions": false,
        "agent_version": "0.1.5",
    });
    pairing::save_capabilities(a2s.hub.db(), target, old)
        .await
        .expect("名乗りを書き換えられること");

    let started = tokio::time::Instant::now();
    let err = a2s
        .browser
        .revive(server_core::session_host::ReviveRequest {
            account_id: a2s.account_id,
            card_id,
            op: None,
        })
        .await
        .expect_err("断ること");
    assert!(
        err.contains("版が古い"),
        "版が古いことが読めない断り方: {err}"
    );
    // **待たずに断ること。** 時間切れを待つなら、判定を置いた意味が無い
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "投げる前に断ること（{:?} かかった）",
        started.elapsed()
    );
    // 起こし直していない（古い実体がそのまま）
    assert!(
        a2s.manager
            .get(card_id)
            .is_some_and(|live| Arc::ptr_eq(&live, &session)),
        "断ったのに起こし直している"
    );
    session.kill();
}

#[tokio::test]
async fn 資源を跨いで聞ける() {
    // 「全て復旧」を押す前に画面が聞く口（起こし直し設計§18-4）。**答えるのは PC**で、
    // サーバが自分の `/proc/meminfo` を読んではいけない——別の機械の話になる
    let a2s = A2s::start("resources").await;
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    let resources = a2s
        .browser
        .host_resources(server_core::session_host::HostAskRequest {
            account_id: a2s.account_id,
            target: Some(target),
        })
        .await
        .expect("答えが返ること");

    assert!(resources.total_mb > 0, "積んでいる量が読めること");
    assert_eq!(
        resources.estimate_mb,
        session_host_core::config::SessionHostConfig::default().revive_estimate_mb,
        "PC 側の設定がそのまま載ること"
    );
}

#[tokio::test]
async fn 資源を名乗らない_PC_へは聞かない() {
    // 名乗らない相手に聞くと**永遠に答えが返らない**。時間切れを待つのではなく、
    // 投げる前に断る（設計§18-4）。
    //
    // **名乗りは「解釈できるが資源だけ偽」にする。** 欄ごと落とした JSON にすると
    // `Capabilities` の解釈そのものが失敗し、`supports()` は need を見る前に false を
    // 返す——**能力の欄を見ていることを一度も確かめないまま緑になる**（当てて確かめた）。
    let a2s = A2s::start("resources-old").await;
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    let 資源だけ非対応 = serde_json::json!({
        "available_modes": ["default"],
        "always_bypass_permissions": false,
        "agent_version": "0.1.30",
        "supports_host_fs": true,
        "supports_log_read": true,
        "supports_resources": false,
        "supports_revive": true,
    });
    pairing::save_capabilities(a2s.hub.db(), target, 資源だけ非対応)
        .await
        .expect("名乗りを書き換えられること");

    let started = tokio::time::Instant::now();
    let err = a2s
        .browser
        .host_resources(server_core::session_host::HostAskRequest {
            account_id: a2s.account_id,
            target: Some(target),
        })
        .await
        .expect_err("断ること");

    assert!(
        err.message().contains("版が古い"),
        "版が古いことが読める断り方であること: {err:?}／{}",
        err.message()
    );
    // **待たずに断ること。** 時間切れを待つなら、判定を置いた意味が無い
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "投げる前に断ること（{:?} かかった）",
        started.elapsed()
    );
}

#[tokio::test]
async fn 資源の欄を持たない古い名乗りでも他の能力は生きている() {
    // **この工事で一度壊した。** `Capabilities` に必須の欄を足すと、**この工事より前に
    // 保存された名乗りが丸ごと解けなくなる**——`supports()` は解けなければ false を
    // 返すので、繋いである PC が**フォルダもログも復旧も全部できなくなる**。
    //
    // 気づけたのは、上のテストの壊し方が空振りしたからである。
    let a2s = A2s::start("resources-legacy").await;
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    // 資源の欄を**持たない**、この工事より前の形
    let 古い名乗り = serde_json::json!({
        "available_modes": ["default"],
        "always_bypass_permissions": false,
        "agent_version": "0.1.29",
        "supports_host_fs": true,
        "supports_log_read": true,
        "supports_revive": true,
    });
    pairing::save_capabilities(a2s.hub.db(), target, 古い名乗り)
        .await
        .expect("名乗りを書き換えられること");

    // フォルダは今までどおり引けること（＝名乗りが解けていること）
    a2s.browser
        .list_dir(
            server_core::session_host::HostAskRequest {
                account_id: a2s.account_id,
                target: Some(target),
            },
            None,
        )
        .await
        .expect("古い名乗りでもフォルダは引けること");

    // 資源だけは名乗っていないので断られる
    a2s.browser
        .host_resources(server_core::session_host::HostAskRequest {
            account_id: a2s.account_id,
            target: Some(target),
        })
        .await
        .expect_err("名乗っていない能力は断られること");
}

// --- ログの往復（ログ設計§13・§25）--------------------------------------------

/// PC 側の `<state_dir>/logs/` へ1本置く。
///
/// **本物のプロセスが書いた行は使わない。** `ts` を仕込めないと、時計のずれ
/// （設計§18-7）も上限も試せない——時刻を引数で受けられることがこの土台の要点になる。
fn place_log(dir: &Path, name: &str, lines: &[&str]) {
    let logs = dir.join("state").join("logs");
    std::fs::create_dir_all(&logs).expect("作れること");
    let body: String = lines.iter().map(|line| format!("{line}\n")).collect();
    std::fs::write(logs.join(name), body).expect("書けること");
}

fn log_record(ts: &str, msg: &str) -> String {
    format!(
        r#"{{"ts":"{ts}","level":"INFO","target":"t","proc":"session-host","pid":9,"run_id":"r","msg":"{msg}"}}"#
    )
}

fn log_query() -> protocol::logs::LogQuery {
    protocol::logs::LogQuery {
        since: "2000-01-01T00:00:00.000Z".to_string(),
        level: "TRACE".to_string(),
        card: None,
        proc: None,
        grep: None,
        grep_on_raw: false,
        sanitize: false,
    }
}

#[tokio::test]
async fn ログが_A2S_越しに引ける() {
    // フォルダと同じ1本の問答の道に乗る。**新しいチャネルは作っていない**
    let a2s = A2s::start("logs-roundtrip").await;
    let target = a2s.hub.online_of(a2s.account_id).await[0];
    let one = log_record("2026-08-08T00:00:00.000Z", "ひとつめ");
    let two = log_record("2026-08-08T00:00:01.000Z", "ふたつめ");
    place_log(&a2s.dir, "session-host-9.2026-08-08.jsonl", &[&one, &two]);

    let chunk = a2s
        .browser
        .read_log(ask(a2s.account_id, Some(target)), &log_query())
        .await
        .expect("引けること");

    assert_eq!(chunk.lines, vec![one, two]);
    // **PC は空で返す。** 埋めるのは REST の口（`hosts.rs`）
    assert_eq!(chunk.host, "");
    assert!(chunk.host_now.ends_with('Z'), "{}", chunk.host_now);
    assert!(!chunk.truncated);
}

#[tokio::test]
async fn 引いた行の時刻は書き換えられない() {
    // **受け手の時計へ正規化したくなるが、やってはいけない**（設計§25-4）。
    // 書き換えると、その PC の上で `agentdashboard-agent logs` を叩いた出力と
    // 突き合わせられなくなり、いちばん確かな相互参照を失う。
    //
    // 時計をずらす仕掛けは無いので、**ファイルの中身として未来と過去を仕込む**
    let a2s = A2s::start("logs-clock").await;
    let target = a2s.hub.online_of(a2s.account_id).await[0];
    let past = log_record("2001-02-03T04:05:06.007Z", "むかし");
    let future = log_record("2099-12-31T23:59:59.999Z", "みらい");
    place_log(
        &a2s.dir,
        "session-host-9.2026-08-08.jsonl",
        &[&past, &future],
    );

    let chunk = a2s
        .browser
        .read_log(ask(a2s.account_id, Some(target)), &log_query())
        .await
        .expect("引けること");

    // 仕込んだままの綴りで返ること（順は `ts` 順で、実時刻とは無関係）
    assert_eq!(chunk.lines, vec![past, future]);
    // 答えた瞬間の PC の時計は別の欄で運ぶ。**これが「併記する」の実体**
    assert!(chunk.host_now.as_str() > "2026-01-01T00:00:00.000Z");
}

#[tokio::test]
async fn 能力を名乗らない_PC_へはログの問いを投げない() {
    // 能力は**頼みごとに別の欄**なので、フォルダの名乗りでログを通してはいけない。
    // 通すと相手は黙るだけで、画面には時間切れの「応じません」しか出せない
    let a2s = A2s::start("logs-old").await;
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    // フォルダは覗けるが、ログは名乗っていない版（欄を1つだけ持つ Hello と同じ状態）
    let half = serde_json::json!({
        "available_modes": ["default"],
        "always_bypass_permissions": false,
        "agent_version": "0.1.10",
        "supports_host_fs": true,
    });
    pairing::save_capabilities(a2s.hub.db(), target, half)
        .await
        .expect("名乗りを書き換えられること");

    let started = tokio::time::Instant::now();
    let err = a2s
        .browser
        .read_log(ask(a2s.account_id, Some(target)), &log_query())
        .await
        .expect_err("断ること");

    assert_eq!(err, server_core::session_host::HostAskError::Unsupported);
    // **待たずに断ること。** 時間切れを待つなら、判定を置いた意味が無い
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "投げる前に断ること（{:?} かかった）",
        started.elapsed()
    );

    // **肯定側の裏取り。** 同じ土台でフォルダは通る＝「全部断っている」のではない
    let root = sample_tree(&a2s.dir);
    a2s.browser
        .list_dir(
            ask(a2s.account_id, Some(target)),
            Some(&root.display().to_string()),
        )
        .await
        .expect("フォルダは覗けること");
}

#[tokio::test]
async fn ログの答えが返らないときは時間で打ち切る() {
    // **切るのではなく塞ぐ。** 切ると繋ぎ直して答えが届いてしまう（§23-1）
    let a2s = A2s::start_with("logs-timeout", true).await;
    let target = a2s.hub.online_of(a2s.account_id).await[0];
    place_log(
        &a2s.dir,
        "session-host-9.2026-08-08.jsonl",
        &[&log_record("2026-08-08T00:00:00.000Z", "届かない")],
    );
    a2s.sniffer.as_ref().expect("中継が居ること").block();

    let err = a2s
        .browser
        .read_log(ask(a2s.account_id, Some(target)), &log_query())
        .await
        .expect_err("断ること");

    assert_eq!(err, server_core::session_host::HostAskError::Timeout);
    assert_eq!(err.message(), "PC が応じません");
}

#[tokio::test]
async fn 約束を積めないときは理由が残って畳まれる() {
    // このイシューの現場（設計§6）。実機では生存確認を積めずに `break` していたが
    // **1行も残していなかった**ので、記録には「PC が切断しました」しか出ず、
    // 詰まって切れたのか相手が畳んだのかを後から区別できなかった。
    //
    // ここで作るのは「繋がってはいるが、書いたものが流れていかない」状態である。
    // 落とす（`cut` ／ `block`）のとは別物で、**詰まりでしか踏めない経路**がある。
    let a2s = A2s::start_with("promise-voice", true).await;
    let sniffer = a2s.sniffer.as_ref().expect("覗き見の中継を挟んである");
    let (session, transcript) = a2s.start_session();
    a2s.tell_transcript(&session, &transcript).await;

    // 先にふつうに流れることを見ておく。ここが動いていないと、後の「届かない」が
    // 詰まりのせいなのか元から繋がっていないのか分からない
    append(&transcript, &sample_lines());
    a2s.wait_for_nodes(session.card_id, 3).await;

    // 約束のレーンを1にして繋ぎ直させる。**深さは接続ごとに決まる**ので、
    // 繋ぎ直さないと新しい値が効かない
    a2s.hub.set_lane_depths(server_core::gateway::LaneDepths {
        promise: 1,
        command: 2,
    });
    sniffer.block();
    a2s.wait_until("いったん切れる", || {
        a2s.hub.conn_for_card(session.card_id).is_none()
    })
    .await;
    sniffer.unblock();
    a2s.wait_until("繋ぎ直る", || {
        a2s.hub.conn_for_card(session.card_id).is_some()
    })
    .await;
    let conn = a2s
        .hub
        .conn_for_card(session.card_id)
        .expect("繋ぎ直った接続を引けること");

    // --- 書き手を詰まらせる ------------------------------------------------
    // **先に約束のレーンが掃けるのを待つ。** 直前の append で積まれた約束が
    // 送られ切る前に hold すると、レーンに残ったままになり、この後の disconnect が
    // 積めない（環境の速さで結果が変わる）。**積めないことを試すのは、空の状態から**
    a2s.wait_until("約束のレーンが掃ける", || {
        conn.queued_promise() == 0
    })
    .await;
    sniffer.hold();
    a2s.browser
        .send_input(
            session.card_id,
            "x".repeat(4 * 1024 * 1024),
            Vec::new(),
            Vec::new(),
            false,
            None,
        )
        .await
        .expect("宛先が引けること");
    a2s.wait_until("書き手が大きな指示を掴む", || {
        conn.queued_command() == 0
    })
    .await;

    // 約束のレーン（深さ1）を埋める。**Close も約束**なので、これで満杯になる
    conn.disconnect();
    assert_eq!(
        conn.queued_promise(),
        1,
        "約束のレーンが埋まっていない＝書き手が止まっていない"
    );

    // --- 詰まった状態で履歴が届くと、ack を積めない ------------------------
    let sink = session_host_core::logging::capture::sink();
    let mark = sink.mark();
    append(&transcript, &more_lines());

    a2s.wait_until("積めなかった理由が残る", || {
        !声(mark, "card_id", &session.card_id.to_string()).is_empty()
    })
    .await;

    let lines = 声(mark, "card_id", &session.card_id.to_string());
    assert_eq!(lines[0]["level"], "WARN", "{lines:#?}");
    assert!(
        lines[0]["agent_id"]
            .as_str()
            .is_some_and(|id| !id.is_empty()),
        "どの PC かが載ること（相関キー。設計§7）: {lines:#?}"
    );
    assert!(
        lines[0]["queued"].as_u64().is_some(),
        "溜まっている数が載ること: {lines:#?}"
    );
    assert!(
        lines[0]["msg"]
            .as_str()
            .is_some_and(|msg| msg.contains("約束のレーン")),
        "どの列が詰まったのかが分かる言葉であること: {lines:#?}"
    );

    // **黙って捨てず、畳む。** 捨てて続けると、セッションホストは ack が返らない
    // ぶんを送り直し、それがまたレーンを埋める（実機で239回繰り返した形）。
    //
    // **`wait_until` の 20 秒では確かめられない。** 詰まったまま放っておくと、
    // 10 秒後の生存確認が同じレーンで詰まって**あちらが畳んでしまう**ので、
    // 「ack で畳んだ」と「生存確認で畳んだ」を区別できない（畳まない壊し方を
    // 当てても落ちなかったのがこれ）。**生存確認より早いこと**まで見る
    let 早く = tokio::time::Instant::now() + Duration::from_secs(3);
    while a2s.hub.conn_for_card(session.card_id).is_some() {
        assert!(
            tokio::time::Instant::now() < 早く,
            "ack を積めなかったのに畳んでいない（3秒以内。これを過ぎると生存確認の側が畳んでしまい、どちらが畳んだのか分からなくなる）"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    session.kill();
}

#[tokio::test]
async fn 生存確認を積めないときも理由が残る() {
    // **実機で25秒ごとに切れていたのは、たぶんここ**だった——たぶん、としか言えな
    // かったのは1行も残していなかったからで、この行が入って初めて裏取りができる
    // （設計§6・§9-4）。
    //
    // ack の側（`約束を積めないときは理由が残って畳まれる`）とは**別の枝**である。
    // あちらは報告を受けた流れの中、こちらは誰も喋っていないときに独りでに起きる。
    let a2s = A2s::start_with("ping-voice", true).await;
    let sniffer = a2s.sniffer.as_ref().expect("覗き見の中継を挟んである");
    let (session, transcript) = a2s.start_session();
    a2s.tell_transcript(&session, &transcript).await;
    append(&transcript, &sample_lines());
    a2s.wait_for_nodes(session.card_id, 3).await;

    a2s.hub.set_lane_depths(server_core::gateway::LaneDepths {
        promise: 1,
        command: 2,
    });
    sniffer.block();
    a2s.wait_until("いったん切れる", || {
        a2s.hub.conn_for_card(session.card_id).is_none()
    })
    .await;
    sniffer.unblock();
    a2s.wait_until("繋ぎ直る", || {
        a2s.hub.conn_for_card(session.card_id).is_some()
    })
    .await;
    let conn = a2s
        .hub
        .conn_for_card(session.card_id)
        .expect("繋ぎ直った接続を引けること");
    let agent_id = conn.agent_id.to_string();

    sniffer.hold();
    a2s.browser
        .send_input(
            session.card_id,
            "x".repeat(4 * 1024 * 1024),
            Vec::new(),
            Vec::new(),
            false,
            None,
        )
        .await
        .expect("宛先が引けること");
    a2s.wait_until("書き手が大きな指示を掴む", || {
        conn.queued_command() == 0
    })
    .await;
    conn.disconnect();

    // **ここから先は何も足さない。** 履歴を書き足すと ack の枝が先に発火して、
    // 確かめたい枝を一度も踏まないまま緑になる
    let sink = session_host_core::logging::capture::sink();
    let mark = sink.mark();
    a2s.wait_until("生存確認を積めなかった理由が残る", || {
        声(mark, "agent_id", &agent_id).iter().any(|line| {
            line["msg"]
                .as_str()
                .is_some_and(|msg| msg.contains("生存確認"))
        })
    })
    .await;

    let lines: Vec<_> = 声(mark, "agent_id", &agent_id)
        .into_iter()
        .filter(|line| {
            line["msg"]
                .as_str()
                .is_some_and(|msg| msg.contains("生存確認"))
        })
        .collect();
    assert_eq!(lines[0]["level"], "WARN", "{lines:#?}");
    assert!(
        lines[0]["queued"].as_u64().is_some(),
        "溜まっている数が載ること: {lines:#?}"
    );

    session.kill();
}

// --- 過去のセッション：実在の確認と呼び戻し（名前付け設計§6〜§8）------------------

/// 偽のホームへ履歴を1本置く。**実在の判定はここを総なめする**（設計§8-4）。
///
/// フォルダ名はわざと規則から外してある。規則を当てにする実装へ戻したら見つからなくなる。
fn 履歴を置く(home: &Path, id: protocol::ClaudeSessionId) {
    let dir = home
        .join(".claude")
        .join("projects")
        .join("規則では当たらない名前");
    std::fs::create_dir_all(&dir).expect("作れること");
    std::fs::write(dir.join(format!("{id}.jsonl")), "{}\n").expect("置けること");
}

/// 走査元を偽装する。**環境変数にしてあるのは、別プロセスのサーバへも届かせるため**
/// （設計§13-1）。`cargo nextest` はテストごとにプロセスを分けるので混ざらない。
fn 偽のホーム(a2s: &A2s) -> PathBuf {
    let home = a2s.dir.join("claude-home");
    std::fs::create_dir_all(&home).expect("作れること");
    unsafe { std::env::set_var(session_host_core::claude_home::CLAUDE_HOME_ENV, &home) };
    home
}

/// カードを1枚起こして CLI セッションを名乗らせ、**外して過去のものにする**。
///
/// 「×」を通す——`archived` を直に書くと、画面が通る道と違うところを試すことになる。
///
/// `nickname` は**外す前に**付ける。外したカードは `owned` から引けないので、あとからは
/// 付けられない（設計§5-2-1）。画面でも同じで、一覧に居ないカードの鉛筆は押せない。
async fn 過去のセッションを1本作る(
    a2s: &A2s,
    nickname: Option<&str>,
) -> protocol::ClaudeSessionId {
    let (claude_session_id, card_id) = セッションを1本起こす(a2s).await;
    if let Some(name) = nickname {
        a2s.registry
            .set_nickname(a2s.account_id, card_id, Some(name))
            .await
            .expect("名前を付けられること");
    }
    外す(a2s, card_id).await;
    claude_session_id
}

/// カードを1枚起こし、CLI セッションを名乗らせる。**外さない**ので、外す前に手を
/// 入れたいテスト（宛先の付け替えなど）はこちらを使う。
async fn セッションを1本起こす(a2s: &A2s) -> (protocol::ClaudeSessionId, CardId) {
    let (session, _) = a2s.start_session();
    let claude_session_id = protocol::ClaudeSessionId::new();
    a2s.post_hook(
        session.token(),
        "SessionStart",
        &format!(r#"{{"session_id":"{claude_session_id}"}}"#),
    )
    .await;
    let listed = a2s
        .wait_for_listed("呼び戻し先が載る", |listed| {
            listed
                .iter()
                .any(|meta| meta.claude_session_id == Some(claude_session_id))
        })
        .await;
    let card_id = listed
        .iter()
        .find(|meta| meta.claude_session_id == Some(claude_session_id))
        .expect("いま作ったカード")
        .card_id;
    session.kill();
    a2s.wait_for_listed("終わったことも載る", |listed| {
        listed.iter().any(|meta| {
            meta.card_id == card_id && matches!(meta.status, protocol::SessionStatus::Ended { .. })
        })
    })
    .await;
    (claude_session_id, card_id)
}

async fn 外す(a2s: &A2s, card_id: CardId) {
    a2s.registry
        .archive_owned(a2s.account_id, card_id)
        .await
        .expect("外せること");
}

/// `GET /api/sessions/past` をブラウザと同じ道で叩く。
async fn 過去の一覧(a2s: &A2s) -> Vec<protocol::PastSession> {
    let addr = a2s.addr;
    let response = tokio::task::spawn_blocking(move || {
        testkit::request(addr, "GET", "/api/sessions/past", None, None)
    })
    .await
    .expect("HTTPスレッドが落ちないこと")
    .expect("応答を読めること");
    assert_eq!(response.status, 200, "{}", response.body);
    serde_json::from_str(&response.body).expect("一覧として読めること")
}

#[tokio::test]
async fn 繋がっている_PC_には実在を確かめて結果が載る() {
    let a2s = A2s::start("past-exists").await;
    let home = 偽のホーム(&a2s);
    let 在る = 過去のセッションを1本作る(&a2s, None).await;
    履歴を置く(&home, 在る);

    let past = 過去の一覧(&a2s).await;

    let row = past
        .iter()
        .find(|row| row.claude_session_id == 在る)
        .expect("一覧に出ること");
    assert_eq!(
        row.exists,
        Some(true),
        "繋がっているのに確かめた結果が載っていない"
    );
}

#[tokio::test]
async fn 実体の無いものは印付きで残り_名前も残る() {
    // **記録は消さない。** 実体が消えただけで、名前を付けた事実は残る——PC を繋ぎ直せば
    // また選べるようにするため（設計§8-5）
    let a2s = A2s::start("past-gone").await;
    let home = 偽のホーム(&a2s);
    let 在る = 過去のセッションを1本作る(&a2s, None).await;
    let 消えた = 過去のセッションを1本作る(&a2s, Some("消えたやつ")).await;
    履歴を置く(&home, 在る);

    let past = 過去の一覧(&a2s).await;

    assert!(
        past.iter().any(|row| row.claude_session_id == 在る),
        "実在するものが消えている"
    );
    // **実体の無いものも一覧に出す**（2026-09-10 に変えた）。かつては外していたが、
    // 外すと**利用者からは見失ったのと区別が付かない**——探し続けることになる。
    //
    // 外していた理由（押させないため。設計§8-2——消えたIDへの `--resume` は製品の中では
    // 「正常終了」に見える）は**画面が押させないことで満たす**。ここでは
    // **`exists` に「確かめて無かった」が立っていること**を見る
    let 消えた行 = past
        .iter()
        .find(|row| row.claude_session_id == 消えた)
        .expect("実体の無いものが一覧から落ちている（見失ったのと区別が付かない）");
    assert_eq!(
        消えた行.exists,
        Some(false),
        "実体が無いのに「確かめて無かった」が立っていない（画面が押させる形になる）"
    );
    // **記録が残っていることは、戻してみて確かめる。** 実体が戻れば、名前つきで
    // また選べること——これが「消していない」の意味である
    履歴を置く(&home, 消えた);
    let past = 過去の一覧(&a2s).await;
    let 戻った = past
        .iter()
        .find(|row| row.claude_session_id == 消えた)
        .expect("実体が戻ったのに選択肢へ出てこない");
    assert_eq!(
        戻った.nickname.as_deref(),
        Some("消えたやつ"),
        "一覧から外すときに記録の名前まで消している"
    );
}

#[tokio::test]
async fn PC_が寝ていても一覧から消えない() {
    // **「確かめられなかった」と「無い」は別物**（設計§8-5）。ここで消すと、PC を
    // 閉じている間だけ選択肢が空になり、しかも消えた理由が画面に出ない
    let a2s = A2s::start("past-offline").await;
    let _home = 偽のホーム(&a2s);
    // 履歴は**置かない**。それでも消えないことを見る
    let (session, card_id) = セッションを1本起こす(&a2s).await;

    // 一度も繋がっていない PC へ宛先を付け替える（`起こし直しの宛先が無い_PC_は理由が返る`
    // と同じ手）。**鮮度の旗を落とすだけでは足りない**——線はまだ生きているので、
    // サーバは問いを投げられてしまい「無い」という答えが返る
    let 寝ている先 = pairing::ensure_agent(a2s.hub.db(), a2s.account_id, "寝ている PC")
        .await
        .expect("PC を登録できること");
    let mut meta = a2s.registry.get(card_id).expect("記録があること").meta();
    meta.agent_id = Some(寝ている先);
    meta.agent_connected = false;
    a2s.registry
        .apply(
            &server_core::registry::ReportOrigin {
                account_id: a2s.account_id,
                agent_id: Some(寝ている先),
                account: None,
            },
            protocol::ws::ServerMessage::SessionUpsert {
                session: Box::new(meta),
            },
        )
        .await;
    外す(&a2s, card_id).await;

    let past = 過去の一覧(&a2s).await;

    let row = past
        .iter()
        .find(|row| row.claude_session_id == session)
        .expect("PC が寝ている間に選択肢から消えている");
    assert_eq!(row.exists, None, "確かめていないのに答えが載っている");
}

#[tokio::test]
async fn 版の古い_PC_にも実在は聞かず一覧から消さない() {
    // 古いホストは知らない種別を**接続を保ったまま無視する**ので、投げると時間切れまで
    // 待つことになる。投げる前に断り、**答えは「確かめていない」にする**
    let a2s = A2s::start("past-old").await;
    let _home = 偽のホーム(&a2s);
    let session = 過去のセッションを1本作る(&a2s, None).await;
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    // 呼び戻しの欄を持たない、この工事より前の名乗り
    let 古い名乗り = serde_json::json!({
        "available_modes": ["default"],
        "always_bypass_permissions": false,
        "agent_version": "0.1.29",
        "supports_host_fs": true,
        "supports_revive": true,
    });
    pairing::save_capabilities(a2s.hub.db(), target, 古い名乗り)
        .await
        .expect("名乗りを書き換えられること");

    let started = tokio::time::Instant::now();
    let past = 過去の一覧(&a2s).await;
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "投げる前に断っていない（{:?} かかった）",
        started.elapsed()
    );

    let row = past
        .iter()
        .find(|row| row.claude_session_id == session)
        .expect("版が古いというだけで選択肢から消えている");
    assert_eq!(row.exists, None, "確かめていないのに答えが載っている");
}

#[tokio::test]
async fn 過去のセッションを起こすと名前つきの新しいカードが現れる() {
    // **これが要件そのもの。** 名前は `claude_session_id` で引くので、呼び戻し先を
    // 先に入れてあれば**最初の報告から**名前が出る（設計§7-5）
    let a2s = A2s::start("recall-named").await;
    let home = 偽のホーム(&a2s);
    let session = 過去のセッションを1本作る(&a2s, Some("あとで読む")).await;
    履歴を置く(&home, session);

    let past = 過去の一覧(&a2s).await;
    let row = past
        .iter()
        .find(|row| row.claude_session_id == session)
        .expect("一覧に出ること");

    a2s.browser
        .recall(server_core::session_host::RecallRequest {
            account_id: a2s.account_id,
            target: row.agent_id,
            cwd: row.project.0.clone(),
            permission_mode: None,
            claude_session_id: session,
        })
        .await
        .expect("起こせること");

    let listed = a2s
        .wait_for_listed("起こしたカードが現れる", |listed| {
            listed
                .iter()
                .any(|meta| meta.claude_session_id == Some(session))
        })
        .await;
    let 起きた = listed
        .iter()
        .find(|meta| meta.claude_session_id == Some(session))
        .expect("いま起こしたカード");
    assert_eq!(
        起きた.nickname.as_deref(),
        Some("あとで読む"),
        "起こしたカードに名前が付いていない"
    );
    assert_eq!(
        起きた.project.0, row.project.0,
        "作業ディレクトリが記録から引かれていない"
    );
}

#[tokio::test]
async fn 呼び戻しを名乗らない_PC_へは投げない() {
    // 投げると**永遠に何も起きず、画面には理由すら出せない**。時間切れを待つのではなく
    // 投げる前に断る（設計§7-3）
    let a2s = A2s::start("recall-old").await;
    let home = 偽のホーム(&a2s);
    let session = 過去のセッションを1本作る(&a2s, None).await;
    履歴を置く(&home, session);
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    let 古い名乗り = serde_json::json!({
        "available_modes": ["default"],
        "always_bypass_permissions": false,
        "agent_version": "0.1.29",
        "supports_host_fs": true,
        "supports_revive": true,
    });
    pairing::save_capabilities(a2s.hub.db(), target, 古い名乗り)
        .await
        .expect("名乗りを書き換えられること");

    let started = tokio::time::Instant::now();
    let err = a2s
        .browser
        .recall(server_core::session_host::RecallRequest {
            account_id: a2s.account_id,
            target: Some(target),
            cwd: a2s.dir.join("project").to_string_lossy().into_owned(),
            permission_mode: None,
            claude_session_id: session,
        })
        .await
        .expect_err("断ること");
    assert!(
        err.contains("版が古い"),
        "版が古いことが読めない断り方: {err}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "投げる前に断ること（{:?} かかった）",
        started.elapsed()
    );
}

#[tokio::test]
async fn 実在しないものが混ざっても全部返り印が付く() {
    // **2026-09-10 に契約が変わった。** かつてここは「枠で絞る → 実在を確かめる →
    // 件数を切る」の順序を見ていた（逆にすると上限より少なくなる）。
    // **上限そのものを外した**ので、いま見るのは別のことである。
    //
    // | 変えたこと | なぜ |
    // |---|---|
    // | 無名20件の上限を外した | 黙って落ちるので、利用者からは見失ったのと区別が付かない |
    // | 実在しないものを落とさない | 同上。**代わりに印を付けて、画面が押させない** |
    //
    // 実在しないものを**いちばん新しい側**へ置くのは元のままにしてある——
    // かつて件数で切られていた位置なので、**上限が復活したら真っ先に消える場所**である。
    let a2s = A2s::start("past-cap-order").await;
    let home = 偽のホーム(&a2s);

    // 1本だけ本物を起こして、記録の雛形にする（残りは PTY を起こさずに書く）
    let (種, card_id) = セッションを1本起こす(&a2s).await;
    履歴を置く(&home, 種);
    let 雛形 = a2s.registry.get(card_id).expect("記録があること").meta();
    let agent_id = 雛形.agent_id;
    外す(&a2s, card_id).await;

    // かつての上限ちょうどまで「実在するもの」を積み、その上に「実在しないもの」を2本乗せる
    let かつての上限 = 20usize;
    let mut 在るもの = Vec::new();
    for n in 0..かつての上限 {
        let session = protocol::ClaudeSessionId::new();
        履歴を置く(&home, session);
        書き足す(&a2s, &雛形, agent_id, session, 100 + n as i64).await;
        在るもの.push(session);
    }
    let mut 消えたもの = Vec::new();
    for n in 0..2 {
        let session = protocol::ClaudeSessionId::new();
        // **履歴は置かない**
        書き足す(&a2s, &雛形, agent_id, session, 900 + n).await;
        消えたもの.push(session);
    }

    let past = 過去の一覧(&a2s).await;

    // **実在するものが1本も欠けない。** 上限が復活すると、ここが真っ先に落ちる
    for 在る in &在るもの {
        assert!(
            past.iter().any(|row| row.claude_session_id == *在る),
            "実在するものが一覧から落ちている（件数で切っていないか）"
        );
    }
    // **実在しないものも出る。ただし印が付く**——出すのは「戻せない」と分かる
    // ようにするためで、押させるためではない（押させないのは画面の仕事）
    for 消えた in &消えたもの {
        let 行 = past
            .iter()
            .find(|row| row.claude_session_id == *消えた)
            .expect("実体の無いものが一覧から落ちている");
        assert_eq!(
            行.exists,
            Some(false),
            "実体が無いのに「確かめて無かった」が立っていない"
        );
    }
}

/// 記録へ1行だけ足す。**PTY は起こさない**——件数の性質を見るのに実体は要らない。
async fn 書き足す(
    a2s: &A2s,
    雛形: &protocol::SessionMeta,
    agent_id: Option<protocol::AgentId>,
    session: protocol::ClaudeSessionId,
    last_activity_at: i64,
) {
    let mut meta = 雛形.clone();
    meta.card_id = CardId::new();
    meta.claude_session_id = Some(session);
    meta.last_activity_at = last_activity_at;
    a2s.registry
        .apply(
            &server_core::registry::ReportOrigin {
                account_id: a2s.account_id,
                agent_id,
                account: None,
            },
            protocol::ws::ServerMessage::SessionUpsert {
                session: Box::new(meta.clone()),
            },
        )
        .await;
    外す(a2s, meta.card_id).await;
}

// ---------------------------------------------------------------------------
// 起こし直しの知らせの性質（寝ているカードばかりなのに、メモリ不足でセッションを
// 起こせない 設計§7-3・§8-4）
// ---------------------------------------------------------------------------

/// そのカード宛ての起こし直しの知らせが配信に現れるまで待ち、`busy` を返す。
async fn 起こし直しの知らせを待つ(
    events: &mut tokio::sync::broadcast::Receiver<server_core::registry::AccountEvent>,
    card_id: CardId,
) -> Option<bool> {
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let event = tokio::time::timeout(remaining, events.recv())
            .await
            .unwrap_or_else(|_| panic!("{TIMEOUT:?} 以内に起こし直しの知らせが届きませんでした"))
            .expect("配信が閉じていないこと");
        if let protocol::ws::ServerMessage::Error {
            card_id: Some(id),
            kind: protocol::ws::ErrorKind::Revive,
            busy,
            ..
        } = event.message
            && id == card_id
        {
            return busy;
        }
    }
}

/// 空きが足りない機械（PC 側の起こし直しを本物の断りで終わらせるため）。
#[derive(Debug)]
struct 足りないメモリ;

impl session_host_core::resources::Probe for 足りないメモリ {
    fn read(&self) -> Option<session_host_core::resources::Memory> {
        Some(session_host_core::resources::Memory {
            total_mb: 16_000,
            available_mb: 1_000,
            swap_free_mb: 0,
            free_mb: 1_000,
        })
    }
}

#[tokio::test]
async fn PC_側の起こし直しの競合は競合のままサーバの配信まで届く() {
    // 設計§8-4・§12-7。**PC → サーバの間は別の型（`AgentMessage::Error`）が運ぶ。**
    // どこかで `busy` を落とすと、セルフホストでだけ競合が「判別できない」に化け、
    // 断りの側は拾えなくなる。`wait_for` へ直に差し込むテストでは、この継ぎ目を通らない
    let a2s = A2s::start("revive-busy").await;
    let (session, card_id) = 抜け殻にする(&a2s).await;
    let mut events = a2s.registry.subscribe_events();

    // PC 側で先に起こし直しが進んでいる、という状態を作る（席を握ったまま放さない）
    let 先に起こしている = a2s
        .manager
        .begin_revive(card_id, None)
        .expect("席を取れること");
    a2s.browser
        .revive(server_core::session_host::ReviveRequest {
            account_id: a2s.account_id,
            card_id,
            op: None,
        })
        .await
        .expect("頼みは PC まで渡ること");

    assert_eq!(
        起こし直しの知らせを待つ(&mut events, card_id).await,
        Some(true),
        "★PC 側の競合が競合のまま届いていない（枝分かれを失敗させる恐れ）"
    );

    drop(先に起こしている);
    session.kill();
}

#[tokio::test]
async fn PC_側の起こし直しの断りは終わった断りとしてサーバの配信まで届く() {
    // 設計§7-3。競合の裏側。**終わった断りが `None` に化けると、セルフホストの枝分かれは
    // 180 秒待ってから事実と違う理由で終わる**
    let a2s = A2s::start("revive-refused").await;
    let (session, card_id) = 抜け殻にする(&a2s).await;
    a2s.manager.set_memory_probe(Arc::new(足りないメモリ));
    let mut events = a2s.registry.subscribe_events();

    a2s.browser
        .revive(server_core::session_host::ReviveRequest {
            account_id: a2s.account_id,
            card_id,
            op: None,
        })
        .await
        .expect("頼みは PC まで渡ること");

    assert_eq!(
        起こし直しの知らせを待つ(&mut events, card_id).await,
        Some(false),
        "★PC 側の断りが終わった断りとして届いていない"
    );

    session.kill();
}

// ---------------------------------------------------------------------------
// 起こし直しの確かめ中に外したカードは、PC も起こさない（実装レビュー Astra 1）
// ---------------------------------------------------------------------------

#[tokio::test]
async fn 接続断のカードを起こし直しの確かめ中に外すと_PC_は確かめが済んでも起こさない() {
    // **サーバから見て実体が無い**（接続断）カードは、外すと記録だけが外れる。PC の側では
    // 起こし直しが確かめを待っている——サーバは PC へ知らせないと、確かめが済んだ後に
    // 起きたプロセスの報告を捨て、画面に出ないままメモリを食わせる
    let a2s = A2s::start("revive-withdrawn").await;
    let (session, card_id) = 抜け殻にする(&a2s).await;
    let agent_id = a2s
        .registry
        .get(card_id)
        .and_then(|record| record.meta().agent_id)
        .expect("PC を名乗っていること");
    // **PC が実体を失ったカードにする**（PC が起き直したときの形）。`抜け殻にする` は実体を
    // 生かしたまま鮮度だけを落とすので、実体の報告が届くと「繋がっている」に戻り、外す口が
    // 記録だけを外す側を通らなくなる（負荷が高いときに実際に揺れた）
    //
    // **`forget` は使わない。** あちらは外した印を残すので、その後の起こし直しが確かめに
    // 入る前に断られ、ここで作りたい「確かめ中」に届かない（実装レビュー第2回 Astra 1）
    a2s.manager.実体だけを畳む(card_id);
    session.kill();
    tokio::time::sleep(Duration::from_millis(300)).await;
    a2s.registry.set_agent_live(agent_id, false);
    let (外, host_free, _門) = common::確かめで止める(&a2s.manager);

    a2s.browser
        .revive(server_core::session_host::ReviveRequest {
            account_id: a2s.account_id,
            card_id,
            op: None,
        })
        .await
        .expect("頼みは PC まで渡ること");
    外.聞かれるまで待つ(0).await;
    assert!(
        !a2s.browser.exists(card_id),
        "サーバから見て実体があるなら、記録だけを外す側を通らない"
    );

    // 画面と CLI が通る「外す」口（ws の `Archive`）から外す
    let mut events = a2s.registry.subscribe_events();
    let target = agentdashboard_core::client::Target::from_url(&format!("http://{}", a2s.addr))
        .expect("接続先を読めること");
    agentdashboard_core::client::archive(&target, &card_id.to_string())
        .await
        .expect("外せること");

    // PC が知らせを受けて起こし直しを取り下げるのを待つ（取り下げた断りが届く）。
    // **ここでは落とさない**——届かない壊れ方は、門を開けた後の★で落とす
    let 期限 = tokio::time::Instant::now() + Duration::from_secs(10);
    while let Ok(Ok(event)) = tokio::time::timeout_at(期限, events.recv()).await {
        if let protocol::ws::ServerMessage::Error {
            card_id: Some(id),
            kind: protocol::ws::ErrorKind::Revive,
            ..
        } = event.message
            && id == card_id
        {
            break;
        }
    }

    外.開ける();
    common::取得が終わるまで待つ(&host_free).await;
    // 確かめが済んでから起こすまでの間を与える（起こすなら、ここで既に起きている）
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(
        a2s.manager.get(card_id).is_none(),
        "★外したカードの実体が PC に起きている（外したことが PC に届かず、確かめの後に起こしている）"
    );
    assert!(a2s.registry.get(card_id).is_none(), "記録から外れていない");

    // **外せた後は、遅れて届いた頼みも PC が外したと断る**（実装レビュー第2回 Astra 1）。外した
    // 印は、記録を外せた後の `Forget` が立てる（第3回 Astra 1）。宛先は外す前に引いてある
    let in_flight = a2s
        .manager
        .begin_revive(card_id, None)
        .expect("外したカードへの頼みを、競合（復旧中）として断らないこと");
    let 断り = a2s
        .manager
        .revive(
            in_flight,
            &common::work_dir(),
            None,
            protocol::ClaudeSessionId::new(),
        )
        .await
        .expect_err(
            "★外せた後に遅れて届いた頼みで、PC が実体を起こしている（外した印が立っていない）",
        )
        .to_string();
    assert!(断り.contains("一覧から外された"), "{断り}");
}

/// 起こし直しの確かめ中に、記録の側だけで外すカードを作る（PC が実体を失った抜け殻を、確かめで
/// 止めて起こし直させる）。返すのは外すカードと確かめの門。
async fn 確かめ中の抜け殻にする(
    a2s: &A2s,
    session: Arc<session_host_core::session::Session>,
    card_id: protocol::CardId,
    agent_id: protocol::AgentId,
) -> (
    Arc<common::止める外側>,
    Arc<session_host_core::resources::HostFree>,
    common::門を開けて去る,
) {
    a2s.manager.実体だけを畳む(card_id);
    session.kill();
    tokio::time::sleep(Duration::from_millis(300)).await;
    a2s.registry.set_agent_live(agent_id, false);
    let (外, host_free, 門) = common::確かめで止める(&a2s.manager);
    a2s.browser
        .revive(server_core::session_host::ReviveRequest {
            account_id: a2s.account_id,
            card_id,
            op: None,
        })
        .await
        .expect("頼みは PC まで渡ること");
    外.聞かれるまで待つ(0).await;
    assert!(
        !a2s.browser.exists(card_id),
        "サーバから見て実体があるなら、記録だけを外す側を通らない"
    );
    (外, host_free, 門)
}

/// そのカードの起こし直しが、外したことで取り下げられた断りを待つ。届けば `true`。
async fn 外したことで取り下げられるのを待つ(
    events: &mut tokio::sync::broadcast::Receiver<server_core::registry::AccountEvent>,
    card_id: protocol::CardId,
) -> bool {
    let 期限 = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        match tokio::time::timeout_at(期限, events.recv()).await {
            Ok(Ok(event)) => {
                if let protocol::ws::ServerMessage::Error {
                    card_id: Some(id),
                    kind: protocol::ws::ErrorKind::Revive,
                    withdrawn:
                        Some(protocol::ws::Withdrawal::Removing | protocol::ws::Withdrawal::Remove),
                    ..
                } = event.message
                    && id == card_id
                {
                    return true;
                }
            }
            Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => {}
            Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) | Err(_) => return false,
        }
    }
}

#[tokio::test]
async fn 指示の列が詰まっていても外した知らせは_PC_へ届き起こし直しを取り下げる() {
    // 実装レビュー第7回 Astra 1。記録の側だけで外すとき、サーバは PC へ `StopForRemoval` と
    // `Forget` を送る。以前は指示の列（溢れたら捨てる）に積み、**積めたかを見ずに成功と
    // していた**——列が満杯だと両方とも捨てられ、記録だけが外れる。PC は確かめを待ち続け、
    // 済んだ後に**一覧に出ず操作もできないプロセス**を起こした。
    //
    // 取り下げの断りが**確かめの門を開ける前に**届くことを見る。届かないまま起こし、後から
    // 照合（`外した知らせが届かないうちに…`）で片付けられた形をここで通さないため
    let a2s = A2s::start_with("revive-withdrawn-clogged", true).await;
    let sniffer = a2s.sniffer.as_ref().expect("覗き見の中継を挟んである");
    let (session, card_id) = 抜け殻にする(&a2s).await;
    let agent_id = a2s
        .registry
        .get(card_id)
        .and_then(|record| record.meta().agent_id)
        .expect("PC を名乗っていること");

    // 指示の列を浅くして繋ぎ直させる（深さは接続ごとに決まる）。**鮮度を落とす前に済ませる**
    // ——繋ぎ直すと PC が手持ちを名乗り直し、カードが「繋がっている」に戻る
    a2s.hub.set_lane_depths(server_core::gateway::LaneDepths {
        promise: 64,
        command: 2,
    });
    sniffer.block();
    a2s.wait_until("いったん切れる", || a2s.hub.conn(agent_id).is_none())
        .await;
    sniffer.unblock();
    a2s.wait_until("繋ぎ直る", || a2s.hub.conn(agent_id).is_some())
        .await;
    let conn = a2s.hub.conn(agent_id).expect("繋ぎ直った接続を引けること");
    // 列を詰まらせる相手。**実体の無いカードへの入力は届けられない**ので、生きたものを別に用意する
    let (詰まらせる, _) = a2s.start_session();
    a2s.wait_until("詰まらせる相手が記録に載る", || {
        a2s.registry.get(詰まらせる.card_id).is_some()
    })
    .await;

    let (外, host_free, _門) = 確かめ中の抜け殻にする(&a2s, session, card_id, agent_id).await;

    // --- 指示の列を満杯にする ---------------------------------------------------
    sniffer.hold();
    a2s.browser
        .send_input(
            詰まらせる.card_id,
            "x".repeat(4 * 1024 * 1024),
            Vec::new(),
            Vec::new(),
            false,
            None,
        )
        .await
        .expect("宛先が引けること");
    a2s.wait_until("書き手が大きな指示を掴む", || {
        conn.queued_command() == 0
    })
    .await;
    for _ in 0..2 {
        a2s.browser
            .send_input(
                詰まらせる.card_id,
                "y".to_string(),
                Vec::new(),
                Vec::new(),
                false,
                None,
            )
            .await
            .expect("深さぶんは積めること");
    }
    assert_eq!(
        conn.queued_command(),
        2,
        "指示の列が満杯になっていない（形を作れていない）"
    );
    // **積めなかった頼みを、届けたと言わない**（同じ種類の口）。番号付きの終了なら、呼んだ側が
    // この断りに番号を添えてその場で返せる（以前は時間切れまで待たせた）
    let 断り = a2s
        .browser
        .kill(
            a2s.account_id,
            詰まらせる.card_id,
            Some(protocol::ws::OpId::new()),
        )
        .await
        .expect_err("★指示の列に積めなかった終了の頼みを、届けたと答えている");
    assert!(断り.contains("詰まって"), "{断り}");
    // 外す・起こし直し・起動・呼び戻しも同じ（どれも積めなかったので、PC では何も起きない）
    let 断り = a2s
        .browser
        .archive(詰まらせる.card_id)
        .expect_err("★指示の列に積めなかった外す頼みを、届けたと答えている");
    assert!(断り.contains("詰まって"), "{断り}");
    let 断り = a2s
        .browser
        .revive(server_core::session_host::ReviveRequest {
            account_id: a2s.account_id,
            card_id,
            op: Some(protocol::ws::OpId::new()),
        })
        .await
        .expect_err("★指示の列に積めなかった起こし直しの頼みを、届けたと答えている");
    assert!(断り.contains("詰まって"), "{断り}");
    let 断り = a2s
        .browser
        .spawn(server_core::session_host::SpawnRequest {
            account_id: a2s.account_id,
            target: Some(agent_id),
            cwd: &common::work_dir(),
            permission_mode: None,
        })
        .await
        .expect_err("★指示の列に積めなかった起動の頼みを、届けたと答えている");
    assert!(断り.contains("詰まって"), "{断り}");
    // 宛先を指名しない起動（繋がっている PC が1台なら、そこへ送る道）
    let 断り = a2s
        .browser
        .spawn(server_core::session_host::SpawnRequest {
            account_id: a2s.account_id,
            target: None,
            cwd: &common::work_dir(),
            permission_mode: None,
        })
        .await
        .expect_err("★指示の列に積めなかった起動の頼み（宛先を指名しない）を、届けたと答えている");
    assert!(断り.contains("詰まって"), "{断り}");
    let 断り = a2s
        .browser
        .recall(server_core::session_host::RecallRequest {
            account_id: a2s.account_id,
            target: Some(agent_id),
            cwd: common::work_dir(),
            permission_mode: None,
            claude_session_id: protocol::ClaudeSessionId::new(),
        })
        .await
        .expect_err("★指示の列に積めなかった呼び戻しの頼みを、届けたと答えている");
    assert!(断り.contains("詰まって"), "{断り}");
    assert_eq!(conn.queued_command(), 2, "断った頼みが列に積まれている");

    // --- 外す口（`ws.rs` の `Archive`）と同じ3段で外す ---------------------------
    // **CLI の口からは外さない。** CLI は記録が外れた知らせで戻るので、3段目（外した知らせ）が
    // 書き手を流した後に走りうる——列が詰まった形で知らせたことにならない（直す前のコードでも
    // 通った）。口の順序そのものは `接続断のカードを起こし直しの確かめ中に外すと…` が CLI で通す
    let mut events = a2s.registry.subscribe_events();
    let owner = Some(agent_id);
    let 止めた = a2s
        .browser
        .stop_for_removal(a2s.account_id, card_id, owner)
        .await;
    a2s.registry
        .archive_owned(a2s.account_id, card_id)
        .await
        .expect("記録を外せること");
    let 知らせた = a2s.browser.forget(a2s.account_id, card_id, owner).await;
    assert_eq!(
        conn.queued_command(),
        2,
        "外している間に書き手が流れ出している（列が詰まった形で知らせていない）"
    );

    a2s.manager.実体だけを畳む(詰まらせる.card_id);
    詰まらせる.kill();

    // 書き手を流す（約束の列が先に出る）
    sniffer.release();
    assert!(
        外したことで取り下げられるのを待つ(&mut events, card_id).await,
        "★指示の列が詰まっている間に外すと、外した知らせが PC へ届かず、起こし直しが取り下げられない"
    );
    assert_eq!(
        (止めた, 知らせた),
        (Ok(()), Ok(())),
        "列が詰まっていても、取り下げの知らせは積めたと答えること"
    );

    外.開ける();
    common::取得が終わるまで待つ(&host_free).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(
        a2s.manager.get(card_id).is_none(),
        "外したカードの実体が PC に起きている"
    );
}

#[tokio::test]
async fn 取り下げの知らせを約束の列にも積めなければ届けたと言わない() {
    // 実装レビュー第7回 Astra 1。取り下げの知らせは約束の列（溢れても捨てない）へ乗せたが、
    // その列も満杯なら積めない。**積めなかったことを成功と言わない**——外す口はその断りをログへ
    // 残して記録を外す。そのうえで接続をその場で畳み、PC が繋ぎ直して名乗ったときの照合に任せる
    // （実装レビュー第8回 Astra 1）
    let a2s = A2s::start_with("removal-promise-full", true).await;
    let sniffer = a2s.sniffer.as_ref().expect("覗き見の中継を挟んである");
    let (session, _transcript) = a2s.start_session();
    a2s.wait_until("カードが記録に載る", || {
        a2s.registry.get(session.card_id).is_some()
    })
    .await;
    let agent_id = a2s
        .registry
        .get(session.card_id)
        .and_then(|record| record.meta().agent_id)
        .expect("PC を名乗っていること");
    a2s.hub.set_lane_depths(server_core::gateway::LaneDepths {
        promise: 1,
        command: 2,
    });
    sniffer.block();
    a2s.wait_until("いったん切れる", || a2s.hub.conn(agent_id).is_none())
        .await;
    sniffer.unblock();
    a2s.wait_until("繋ぎ直る", || a2s.hub.conn(agent_id).is_some())
        .await;
    let conn = a2s.hub.conn(agent_id).expect("繋ぎ直った接続を引けること");

    // 書き手を止め、約束の列（深さ1）を埋める（Close も約束）
    sniffer.hold();
    a2s.browser
        .send_input(
            session.card_id,
            "x".repeat(4 * 1024 * 1024),
            Vec::new(),
            Vec::new(),
            false,
            None,
        )
        .await
        .expect("宛先が引けること");
    a2s.wait_until("書き手が大きな指示を掴む", || {
        conn.queued_command() == 0
    })
    .await;
    conn.disconnect();
    assert_eq!(
        conn.queued_promise(),
        1,
        "約束の列が埋まっていない（形を作れていない）"
    );

    let owner = Some(agent_id);
    let mark = session_host_core::logging::capture::sink().mark();
    let 断り = a2s
        .browser
        .stop_for_removal(a2s.account_id, session.card_id, owner)
        .await
        .expect_err("★約束の列に積めなかった外し始めた知らせを、届けたと答えている");
    assert!(断り.contains("詰まって"), "{断り}");
    // **積めなかったら、その場で接続を畳むと決める**（実装レビュー第8回 Astra 1）。断りを返すだけ
    // だと接続は保たれ、PC がそのカードを二度と名乗らなければ取り下げは二度と送られない。理由は
    // 送った側が1行残す。**時間では見ない**——深さ1では次の生存確認も積めずに畳まれるので、
    // 待つとどちらが畳んだのか分からなくなる
    assert!(
        声(mark, "agent_id", &agent_id.to_string())
            .iter()
            .any(|line| line["msg"]
                .as_str()
                .is_some_and(|msg| msg.contains("取り下げの知らせを積めません"))),
        "★約束の列に積めなかった取り下げの知らせで、接続を畳むと決めていない"
    );
    a2s.wait_until("接続が畳まれる", || {
        a2s.hub
            .conn(agent_id)
            .is_none_or(|now| !Arc::ptr_eq(&now, &conn))
    })
    .await;
    // 畳んだ後の知らせも、届けたとは言わない（繋がっていない）
    a2s.browser
        .forget(a2s.account_id, session.card_id, owner)
        .await
        .expect_err("★畳んだ接続へ外した知らせを、届けたと答えている");
    session.kill();
}

#[tokio::test]
async fn 外した知らせが届かないうちに_PC_が起こしても名乗ったところで片付けさせる() {
    // 実装レビュー第7回 Astra 1。外す知らせは、PC が繋がっていなければ届かない（列に積めない
    // ときも同じ）。届かないまま確かめが済むと、PC は**一覧に出ず操作もできないプロセス**を
    // 起こす。外したことは DB に残っているので、PC がそのカードを名乗った時点でサーバが照合し、
    // 外した知らせを送り直す。PC は繋ぎ直すたびに手持ちを全部名乗り直す
    let a2s = A2s::start_with("revive-reconcile", true).await;
    let sniffer = a2s.sniffer.as_ref().expect("覗き見の中継を挟んである");
    let (session, card_id) = 抜け殻にする(&a2s).await;
    let agent_id = a2s
        .registry
        .get(card_id)
        .and_then(|record| record.meta().agent_id)
        .expect("PC を名乗っていること");
    let (外, host_free, _門) = 確かめ中の抜け殻にする(&a2s, session, card_id, agent_id).await;

    // PC との線を切ったまま外す（外す知らせは届かない）
    sniffer.block();
    a2s.wait_until("切れる", || a2s.hub.conn(agent_id).is_none())
        .await;
    let target = agentdashboard_core::client::Target::from_url(&format!("http://{}", a2s.addr))
        .expect("接続先を読めること");
    agentdashboard_core::client::archive(&target, &card_id.to_string())
        .await
        .expect("PC へ知らせられなくても、記録は外せること");
    assert!(a2s.registry.get(card_id).is_none(), "記録から外れていない");

    // 確かめが済むと、外したことを知らない PC は起こす（**原因が出ていることを先に確かめる**）
    外.開ける();
    common::取得が終わるまで待つ(&host_free).await;
    a2s.wait_until("外したことを知らない PC が起こす", || {
        a2s.manager.get(card_id).is_some()
    })
    .await;

    sniffer.unblock();
    a2s.wait_until(
        "★（外したカードを PC が名乗っても、サーバが片付けさせない）PC から実体が消える",
        || a2s.manager.get(card_id).is_none(),
    )
    .await;
    assert!(
        a2s.registry.get(card_id).is_none(),
        "外したカードの記録が作り直されている"
    );
    // 片付けた後は、遅れて届いた頼みも外したと断る（外した印が立っている）
    let in_flight = a2s
        .manager
        .begin_revive(card_id, None)
        .expect("外したカードへの頼みを、競合（復旧中）として断らないこと");
    let 断り = a2s
        .manager
        .revive(
            in_flight,
            &common::work_dir(),
            None,
            protocol::ClaudeSessionId::new(),
        )
        .await
        .expect_err("片付けた後に遅れて届いた頼みで、PC が実体を起こしている")
        .to_string();
    assert!(断り.contains("一覧から外された"), "{断り}");
}

#[tokio::test]
async fn 接続断のカードを起こし直しの確かめ中に終了させると_CLI_は止まったと返し_PC_は起こさない() {
    // 実装レビュー第4回 Astra 1・第6回 Astra 1（セルフホスト）。実体の無いカードでは `Ended` が
    // 来ないので、CLI の終了は PC の答え（`KillAnswer`）を記録層が合否にした**番号付きの状態**で
    // 満ちる。**PC → サーバ（`AgentMessage`）→ CLI の口（`ServerMessage`）のどこかで答えか番号を
    // 落とすと、セルフホストでだけ上限まで待ち切る**。`wait_for` へ直に差し込む単体では、この
    // 継ぎ目を通らない。取り下げの理由（`withdrawn`）は、起こし直しの断りとして配信に残る（下で見る）
    let a2s = A2s::start("revive-killed").await;
    let (session, card_id) = 抜け殻にする(&a2s).await;
    let agent_id = a2s
        .registry
        .get(card_id)
        .and_then(|record| record.meta().agent_id)
        .expect("PC を名乗っていること");
    // PC が実体を失ったカードにする（`接続断のカードを起こし直しの確かめ中に外すと…` と同じ形）
    a2s.manager.実体だけを畳む(card_id);
    session.kill();
    tokio::time::sleep(Duration::from_millis(300)).await;
    a2s.registry.set_agent_live(agent_id, false);
    let (外, host_free, _門) = common::確かめで止める(&a2s.manager);

    let mut events = a2s.registry.subscribe_events();
    a2s.browser
        .revive(server_core::session_host::ReviveRequest {
            account_id: a2s.account_id,
            card_id,
            op: None,
        })
        .await
        .expect("頼みは PC まで渡ること");
    外.聞かれるまで待つ(0).await;
    assert!(
        !a2s.browser.exists(card_id),
        "サーバから見て実体が無いこと（ここが崩れると、CLI は Ended を待つ側へ回る）"
    );

    let target = agentdashboard_core::client::Target::from_url(&format!("http://{}", a2s.addr))
        .expect("接続先を読めること");
    let 終了 = tokio::time::timeout(
        Duration::from_secs(10),
        agentdashboard_core::client::kill(&target, &card_id.to_string()),
    )
    .await
    .expect("★終了の頼みへの番号付きの答えが PC から CLI まで届かず、CLI が上限まで待ち続けている")
    .expect("★起こし直しを止めたのに、終了できなかったと返している");
    // **頼みへの答え（番号付きの状態）で満ちたこと**（実装レビュー第6回 Astra 1）。PC の答え
    // （`KillAnswer`）が A2S を通り、記録層が合否にして配っている
    assert!(
        終了.raw.contains(r#""t": "status""#) && 終了.raw.contains(r#""op": ""#),
        "★終了の頼みへの番号付きの答えではないもので満ちている: {}",
        終了.raw
    );
    // 断りは取り下げた起こし直しが返したもの——その時点で起こし直しは起こさずに終わっている
    assert!(
        a2s.manager.get(card_id).is_none(),
        "★終了を頼んだのに、PC が起こし直しの実体を起こしている"
    );
    // 起こし直しの断りは**届くまで待つ**。CLI が満ちる終了の答えは PC が頼みを受けたその場で
    // 返し、起こし直しの断りは起こし直しの作業が目を覚ましてから返すので、CLI が受け取った
    // 時点でこちらに届いているとは限らない（以前は届いている前提で読み、通しのときに落ちた）
    let mut 取り下げの理由 = None;
    let 期限 = tokio::time::Instant::now() + Duration::from_secs(10);
    while 取り下げの理由.is_none() {
        let event = match tokio::time::timeout_at(期限, events.recv()).await {
            Ok(Ok(event)) => event,
            Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(_)) | Err(_) => break,
        };
        if let protocol::ws::ServerMessage::Error {
            card_id: Some(id),
            kind: protocol::ws::ErrorKind::Revive,
            withdrawn,
            ..
        } = event.message
            && id == card_id
        {
            取り下げの理由 = withdrawn;
        }
    }
    assert_eq!(
        取り下げの理由,
        Some(protocol::ws::Withdrawal::Kill),
        "取り下げの理由がサーバの配信まで届いていること"
    );

    外.開ける();
    common::取得が終わるまで待つ(&host_free).await;
    assert!(
        a2s.registry.get(card_id).is_some(),
        "終了しただけのカードは一覧に残ること"
    );
}

#[tokio::test]
async fn 接続断のカードの記録を外せなければ_PC_は取り下げた起こし直しを戻さず新しい頼みは通す() {
    // 実装レビュー第3回 Astra 1（セルフホスト）。以前は記録を外す**前に** `Forget` を送って
    // 外した印を立てさせていたので、記録を外す書き込みが DB の失敗で落ちると、カードは一覧に
    // 残るのに、その PC では以後の起こし直しが「一覧から外された」で断られ続けた。いまは外す前に
    // `StopForRemoval`（印なしで止める）、外せてから `Forget` を送る
    let a2s = A2s::start("archive-db-failed").await;
    let (session, card_id) = 抜け殻にする(&a2s).await;
    let agent_id = a2s
        .registry
        .get(card_id)
        .and_then(|record| record.meta().agent_id)
        .expect("PC を名乗っていること");
    a2s.manager.実体だけを畳む(card_id);
    session.kill();
    tokio::time::sleep(Duration::from_millis(300)).await;
    a2s.registry.set_agent_live(agent_id, false);
    let (外, host_free, _門) = common::確かめで止める(&a2s.manager);

    let mut events = a2s.registry.subscribe_events();
    a2s.browser
        .revive(server_core::session_host::ReviveRequest {
            account_id: a2s.account_id,
            card_id,
            op: None,
        })
        .await
        .expect("頼みは PC まで渡ること");
    外.聞かれるまで待つ(0).await;
    assert!(
        !a2s.browser.exists(card_id),
        "サーバから見て実体があるなら、記録だけを外す側を通らない"
    );

    // 記録を外す書き込みだけを DB の側で落とす
    let db = server_core::db::connect(&format!(
        "sqlite://{}",
        a2s.dir.join("dashboard.db").display()
    ))
    .await
    .expect("同じ DB へ繋げること");
    sea_orm::ConnectionTrait::execute_unprepared(
        &db,
        "CREATE TRIGGER refuse_archive BEFORE UPDATE OF archived ON sessions \
         WHEN NEW.archived BEGIN SELECT RAISE(ABORT, 'test: archive refused'); END",
    )
    .await
    .expect("トリガを張れること");
    let target = agentdashboard_core::client::Target::from_url(&format!("http://{}", a2s.addr))
        .expect("接続先を読めること");
    let 断り = agentdashboard_core::client::archive(&target, &card_id.to_string())
        .await
        .expect_err("記録を外せなかったことを返すこと")
        .to_string();
    assert!(断り.contains("記録を外せませんでした"), "{断り}");
    assert!(
        a2s.registry.get(card_id).is_some(),
        "記録を外せなかったカードは一覧に残っていること"
    );
    // PC が外し始めの知らせを受けて、起こし直しを取り下げる
    assert_eq!(
        起こし直しの知らせを待つ(&mut events, card_id).await,
        Some(false),
        "取り下げた起こし直しを、終わった断りとして返すこと"
    );

    外.開ける();
    common::取得が終わるまで待つ(&host_free).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(
        a2s.manager.get(card_id).is_none(),
        "★外し始めて取り下げた起こし直しを、確かめが済んだ後に PC が起こしている"
    );

    // **新しい頼みは PC で通る**（外した印が立っていない）
    a2s.browser
        .revive(server_core::session_host::ReviveRequest {
            account_id: a2s.account_id,
            card_id,
            op: None,
        })
        .await
        .expect("頼みは PC まで渡ること");
    let 期限 = tokio::time::Instant::now() + TIMEOUT;
    while a2s.manager.get(card_id).is_none() {
        assert!(
            tokio::time::Instant::now() < 期限,
            "★記録を外せなかった（一覧に残った）カードを、PC が外したものとして断っている"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn 外した知らせが起こし直しの頼みより先に_PC_へ届いても起こさない() {
    // 実装レビュー第2回 Astra 1。**サーバが起こし直しの材料を記録から引いた後**、別の画面で
    // 外すと、外した知らせ（`Forget`）が頼み（`ReviveSession`）より先に PC へ届く。外す側には
    // 下ろす札がまだ無く、後から届いた頼みが誰にも見えない実体を起こしていた。
    //
    // 順は「知らせを送る → 材料を引いて頼みを送る → 記録を外す」で固定する。材料を引くのが
    // 知らせの前でも後でも、**記録を外す前なら引ける**ので、PC へ届く順（知らせ → 頼み）は
    // 同じになる。同じ接続で送るので、届く順は送った順である
    let a2s = A2s::start("forget-before-revive").await;
    let (session, card_id) = 抜け殻にする(&a2s).await;
    let agent_id = a2s
        .registry
        .get(card_id)
        .and_then(|record| record.meta().agent_id)
        .expect("PC を名乗っていること");
    // PC が実体を失ったカードにする（サーバから見て実体が無い＝記録だけを外す側）
    a2s.manager.実体だけを畳む(card_id);
    session.kill();
    tokio::time::sleep(Duration::from_millis(300)).await;
    a2s.registry.set_agent_live(agent_id, false);
    let 外 = common::止める外側::開いたまま();
    let host_free = session_host_core::resources::HostFree::new(
        true,
        Arc::clone(&外) as Arc<dyn session_host_core::resources::HostFreeProbe>,
        Duration::from_secs(60),
    );
    a2s.manager.set_host_free(host_free);
    a2s.manager.set_memory_probe(Arc::new(common::十分なメモリ));
    let mut events = a2s.registry.subscribe_events();

    a2s.browser
        .forget(a2s.account_id, card_id, Some(agent_id))
        .await
        .expect("外した知らせを PC へ送れること");
    a2s.browser
        .revive(server_core::session_host::ReviveRequest {
            account_id: a2s.account_id,
            card_id,
            op: None,
        })
        .await
        .expect("頼みは PC まで渡ること");
    a2s.registry
        .archive_owned(a2s.account_id, card_id)
        .await
        .expect("記録を外せること");

    assert_eq!(
        起こし直しの知らせを待つ(&mut events, card_id).await,
        Some(false),
        "★外したカードへの頼みを、終わった断りとして返していない"
    );
    // 起こすなら、ここで既に起きている
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(
        a2s.manager.get(card_id).is_none(),
        "★外したカードの実体を、後から届いた頼みで PC に起こしている"
    );
    assert_eq!(
        外.聞かれた(),
        0,
        "外したカードのために Windows 側を聞きに行かないこと"
    );
}

#[tokio::test]
async fn 束が満ちた後の起こし直しの頼みには_PC_がその番号への終わった断りを返す() {
    // 実装レビュー第10回 Astra 2（セルフホスト）。競合で断った頼みの番号は PC の札へ束ねるが、
    // 束には上限がある。満ちた後の頼みの番号はどこにも残らないので、PC はその場で終わった断り
    // （`busy: Some(false)`）を番号付きで返す。束ねた頼みは従来どおり競合（`busy: Some(true)`）
    use session_host_core::session::{REVIVE_OPS_KEPT, TOO_MANY_REVIVE_REQUESTS};
    let a2s = A2s::start("revive-ops-overflow").await;
    let (session, card_id) = 抜け殻にする(&a2s).await;
    // 先に起こしている札を PC の表に置いたままにする
    let _先の起こし直し = a2s
        .manager
        .begin_revive(card_id, None)
        .expect("先の札が立つこと");
    let mut events = a2s.registry.subscribe_events();

    let 頼み: Vec<protocol::ws::OpId> = (0..REVIVE_OPS_KEPT + 3)
        .map(|_| protocol::ws::OpId::new())
        .collect();
    for op in &頼み {
        a2s.browser
            .revive(server_core::session_host::ReviveRequest {
                account_id: a2s.account_id,
                card_id,
                op: Some(*op),
            })
            .await
            .expect("頼みは PC まで渡ること");
    }
    let mut 答え: HashMap<protocol::ws::OpId, (Option<bool>, String)> = HashMap::new();
    let 期限 = tokio::time::Instant::now() + Duration::from_secs(10);
    while 答え.len() < 頼み.len() {
        match tokio::time::timeout_at(期限, events.recv()).await {
            Ok(Ok(event)) => {
                if let protocol::ws::ServerMessage::Error {
                    card_id: Some(id),
                    kind: protocol::ws::ErrorKind::Revive,
                    busy,
                    message,
                    ops,
                    ..
                } = event.message
                    && id == card_id
                    && let [op] = ops.as_slice()
                {
                    答え.insert(*op, (busy, message));
                }
            }
            Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => {}
            Ok(Err(_)) | Err(_) => break,
        }
    }
    let 溢れた: Vec<_> = 頼み
        .iter()
        .filter(|op| {
            答え.get(op).is_some_and(|(busy, message)| {
                *busy == Some(false) && message == TOO_MANY_REVIVE_REQUESTS
            })
        })
        .collect();
    let 束ねた = 頼み
        .iter()
        .filter(|op| 答え.get(op).is_some_and(|(busy, _)| *busy == Some(true)))
        .count();
    assert!(
        !溢れた.is_empty(),
        "★束が満ちた後の頼みの番号へ、PC が終わった断りを返していない: {答え:?}"
    );
    assert_eq!(
        溢れた.len() + 束ねた,
        頼み.len(),
        "どの頼みにも、競合か終わった断りのどちらかで答えること: {答え:?}"
    );
    session.kill();
}

// --- 作る・名前を変える問い（`フォルダとファイルを追加できるようにしてほしい` 設計§4-4。
// テスト計画 TP2-6）-------------------------------------------------------------

#[tokio::test]
async fn 作る問いと改名の問いが線を往復する() {
    // **A2S の新しい問いは、この構成でしか実物を通らない**（ローカルモードは
    // `hostfs` を直に呼ぶ）。答えの型（`Created`／`Renamed`）まで往復させる
    let a2s = A2s::start("fs-edit").await;
    let root = sample_tree(&a2s.dir);
    let target = a2s.hub.online_of(a2s.account_id).await[0];
    let root_text = root.display().to_string();
    let roots = vec![
        std::fs::canonicalize(&root)
            .expect("実体を引けること")
            .display()
            .to_string(),
    ];

    let made = a2s
        .browser
        .create_entry(
            ask(a2s.account_id, Some(target)),
            &root_text,
            "新しいフォルダ",
            protocol::fs::EntryKind::Dir,
            &roots,
        )
        .await
        .expect("作れること");
    assert_eq!(made.kind, protocol::fs::EntryKind::Dir);
    assert!(Path::new(&made.path).is_dir(), "PC 側に実体が出来ること");

    let made_file = a2s
        .browser
        .create_entry(
            ask(a2s.account_id, Some(target)),
            &root_text,
            "新しい.txt",
            protocol::fs::EntryKind::File,
            &roots,
        )
        .await
        .expect("ファイルも作れること");
    assert_eq!(
        std::fs::metadata(&made_file.path).expect("あること").len(),
        0,
        "空で作ること"
    );

    let renamed = a2s
        .browser
        .rename_entry(
            ask(a2s.account_id, Some(target)),
            &made.path,
            "改名後",
            &roots,
        )
        .await
        .expect("名前を変えられること");
    assert!(Path::new(&renamed.path).is_dir(), "新しい名前で在ること");
    assert!(!Path::new(&made.path).exists(), "元の名前は消えること");

    // 断りも往復する（名前として使えない → InvalidName）
    let err = a2s
        .browser
        .create_entry(
            ask(a2s.account_id, Some(target)),
            &root_text,
            "a/b",
            protocol::fs::EntryKind::File,
            &roots,
        )
        .await
        .expect_err("断ること");
    assert!(
        matches!(
            err,
            server_core::session_host::HostAskError::Failed {
                reason: protocol::a2s::HostFailure::InvalidName,
                ..
            }
        ),
        "名前の断りは InvalidName で届くこと: {err:?}"
    );
}

/// 作る・改名だけを名乗らない PC の名乗り（`supports_host_fs` と `supports_file_write`
/// は真のまま）。**全部の欄が無い古い名乗りにすると `Need::HostFs` で先に 409 になり、
/// `Need::FsEdit` の判定まで届かない**
fn 作る口を名乗らない名乗り() -> serde_json::Value {
    serde_json::json!({
        "available_modes": ["default"],
        "always_bypass_permissions": false,
        "agent_version": "0.1.171",
        "supports_host_fs": true,
        "supports_log_read": true,
        "supports_blob_read": true,
        "supports_file_write": true,
        "supports_file_range": true,
    })
}

/// 名乗らない PC へは**投げずに** `Unsupported`（＝更新すれば変わる）で断る。
///
/// 投げると相手は接続を保ったまま無視するので、永遠に答えが返らない
/// （`フォルダとファイルを追加できるようにしてほしい` 設計§4-4・§6。テスト計画 TP3-4）。
#[tokio::test]
async fn 作る口を名乗らない_PC_には投げずに断る() {
    let a2s = A2s::start("fs-edit-old").await;
    let root = sample_tree(&a2s.dir);
    let target = a2s.hub.online_of(a2s.account_id).await[0];
    pairing::save_capabilities(a2s.hub.db(), target, 作る口を名乗らない名乗り())
        .await
        .expect("名乗りを差し替えられること");

    let root_text = root.display().to_string();
    let roots = vec![
        std::fs::canonicalize(&root)
            .expect("実体を引けること")
            .display()
            .to_string(),
    ];

    let err = a2s
        .browser
        .create_entry(
            ask(a2s.account_id, Some(target)),
            &root_text,
            "作れない.txt",
            protocol::fs::EntryKind::File,
            &roots,
        )
        .await
        .expect_err("名乗らない PC へは投げないこと");
    assert_eq!(
        err,
        server_core::session_host::HostAskError::Unsupported,
        "更新すれば変わる断り（409）になること"
    );
    assert!(
        !Path::new(&root_text).join("作れない.txt").exists(),
        "PC 側に何も作られていないこと"
    );

    // **他の能力は巻き添えにしない。** 名乗りは能力ごとに見るので、作る口が
    // 偽でも一覧と読みは通る（まとめて偽にすると「フォルダも読めません」になる）
    let listing = a2s
        .browser
        .list_dir(ask(a2s.account_id, Some(target)), Some(&root_text))
        .await
        .expect("一覧は今までどおり読めること");
    assert!(!listing.entries.is_empty(), "中身が読めること");
}

#[tokio::test]
async fn フォルダ探しが_A2S_越しに往復する() {
    // **線を跨いで往復すること**だけを確かめる。探し方の決まりは `session-host-core` の
    // 単体が持つ。探すのはこの PC のホームなので、**当たらない検索語**で答えの型だけを見る
    let a2s = A2s::start("hostfs-search-roundtrip").await;
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    let result = a2s
        .browser
        .search_folders(
            ask(a2s.account_id, Some(target)),
            &format!("zz-none-{}", uuid::Uuid::new_v4().simple()),
        )
        .await
        .expect("答えが返ること");

    assert!(result.hits.is_empty());
}

#[tokio::test]
async fn フォルダ探しを名乗らない_PC_へは問いを投げない() {
    let a2s = A2s::start("hostfs-search-old").await;
    let target = a2s.hub.online_of(a2s.account_id).await[0];

    // フォルダは読めるが、探す口は名乗らない古い版と同じ状態にする
    let old = serde_json::json!({
        "available_modes": ["default"],
        "always_bypass_permissions": false,
        "agent_version": "0.1.150",
        "supports_host_fs": true,
    });
    pairing::save_capabilities(a2s.hub.db(), target, old)
        .await
        .expect("名乗りを書き換えられること");

    let started = tokio::time::Instant::now();
    let err = a2s
        .browser
        .search_folders(ask(a2s.account_id, Some(target)), "mix")
        .await
        .expect_err("断ること");

    assert_eq!(err, server_core::session_host::HostAskError::Unsupported);
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "投げる前に断ること（{:?} かかった）",
        started.elapsed()
    );
}
