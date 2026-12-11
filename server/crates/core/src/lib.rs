//! ローカルモードの AgentDashboard（設計§1・セルフホスト化設計§1-1）。
//!
//! PC 側（[`session_host_core`]）とサーバ側（[`server_core`]）を**1つのプロセスで束ねる**層。
//! 実体は次の3つしかない。
//!
//! - [`local::LocalSessionHost`] … サーバ側から見た「PC 側」を、同じプロセスの `session_host_core` へ直結する
//! - [`LocalServer::router`] … ブラウザ向け・フック受信・設定の3つのルータを合成する
//! - [`config::Config`] … 1つの `config.toml` から両側の設定を作る
//!
//! セルフホストモードでは、この束ねる層の代わりにネットワークが入る（フェーズ3）。
//! **どちらのモードでもブラウザから見た口は変わらない**というのが、この分け方の狙い。
//!
//! 実行ファイル（`agentdashboard`）は薄い入口で、中身はすべてこのライブラリ側にある。
//! こうしているのは、統合テストからサーバの組み立てをそのまま呼べるようにするため
//! （バイナリだけのクレートは `tests/` から参照できない）。

pub mod boot;
pub mod children;
pub mod cli;
pub mod client;
pub mod client_logs;
pub mod cloud;
pub mod compact_api;
pub mod compactions_api;
pub mod config;
pub mod gate;
pub mod local;
pub mod open_api;
pub mod settings_api;
pub mod versions_api;

use axum::Router;
use config::Config;
use local::LocalSessionHost;
use server_core::{
    auth::AuthContext,
    config::ServerConfig,
    embed,
    file_view::Deployment,
    gateway::SessionHostHub,
    registry::{NoticeLimits, SessionRegistry},
    ws,
};

/// 設定から知らせの上限を写す（トーストとベル設計§5-1）。
///
/// **2つの数を裸で並べて渡さない。** どちらも `u64` なので、入れ替えても
/// コンパイルは通り、「30件で頭打ち・200日保持」という誰も気づかない設定になる。
fn notice_limits(server: &ServerConfig) -> NoticeLimits {
    NoticeLimits {
        retention_days: server.notice_retention_days,
        max_rows: server.notice_max_rows,
    }
}
use session_host_core::{
    hooks, model_catalog, model_picker, offsets::OffsetStore, parser, parser::ParserSupervisor,
    selfheal, session, session::SessionManager, settings, settings::SettingsStore,
};
use settings_api::SettingsState;
use std::path::Path;
use std::sync::Arc;

/// ローカルモードで動くサーバ一式。
///
/// 両側の部品を持ち、[`Self::router`] で1つの待ち受けへ合成する。
pub struct LocalServer {
    manager: Arc<SessionManager>,
    /// カードの記録（セルフホスト化設計§3）。**実体（PTY）とは別物**で、
    /// こちらは DB に裏付けられている。再起動しても残るのはこちら
    registry: Arc<SessionRegistry>,
    config: Arc<ServerConfig>,
    /// パーサの世話役。**居なくても動く**（構造化ビューだけが縮退する）。
    ///
    /// 設計§11 の「パーサが停止しても、ターミナルと指示送信は通常動作」を型で表している。
    parser: Option<Arc<ParserSupervisor>>,
    /// 画面から書き換えられる設定（設計§7）。**居なくても動く**ので、統合テストは
    /// 設定画面を立てずにセッションの検証だけができる。
    settings: Option<Arc<SettingsStore>>,
    /// 入口の鍵（セルフホスト化設計§8-1）。**待ち受けの広さで中身が決まる**——
    /// 127.0.0.1 だけなら鍵なし、広げているなら LAN の共有パスワード。
    auth: Arc<AuthContext>,
    /// 版の保管庫の置き場所（CICD設計§14）。**居なくても動く**ので、既存の統合テストは
    /// 版の口を立てずにセッションの検証だけができる。
    state_dir: Option<std::path::PathBuf>,
    /// 版の口の残りの材料（CICD設計§9・§10）。`state_dir` と一緒に入る。
    versions: Option<VersionsWiring>,
    /// 縮小の設定（縮小設計§8）。**居なくても動く**ので、既存の統合テストは
    /// 縮小の口を立てずにセッションの検証だけができる。
    compact: Option<session_host_core::compact::CompactConfig>,
    /// ブラウザで起きたことの書き出し先（設計§12）。**居なくても動く**ので、
    /// 既存の統合テストはログの口を立てずにセッションの検証だけができる。
    client_logs: Option<Arc<dyn server_core::client_logs::ClientLogSink>>,
    /// ファイル閲覧の上限の既定を決める材料（`ファイル閲覧の上限を設定から変え、大きいものは
    /// 流し読みする` 設計§5-2）。**ローカルの器なので既定はローカル（5 GiB）**。
    /// クラウドの判定は起動の道が [`Self::with_file_view`] で差し込む
    file_view: server_core::file_view::FileViewPolicy,
    /// エクスプローラ・VSCode で開く口（`サイドバーにエクスプローラで開くボタンが欲しい`
    /// 設計§4）。**既定は無い**——テストの `LocalServer` に本物の道具を起こす口を生やさない
    open_in: Option<open_api::OpenApiState>,
    offsets: Option<Arc<OffsetStore>>,
    compactions: Arc<session_host_core::compactions::CompactionTally>,
}

/// 版の口が要る、`state_dir` 以外の材料。
///
/// 門は行き先の実行ファイルへ聞くだけでなく**その DB に適用済みの形**と突き合わせる
/// ので、記録への口が要る。`crates/core` は記録の道具を通常の依存に持っていないので、
/// 型ではなく関数で受け取る（CICD設計§23-9 と同じ形）。
pub struct VersionsWiring {
    pub config_arg: Option<std::path::PathBuf>,
    pub applied: versions_api::AppliedSchemas,
    pub stop: versions_api::Stopper,
}

impl LocalServer {
    pub fn new(
        manager: Arc<SessionManager>,
        registry: Arc<SessionRegistry>,
        config: Arc<ServerConfig>,
        auth: Arc<AuthContext>,
    ) -> Self {
        Self {
            manager,
            registry,
            config,
            parser: None,
            settings: None,
            auth,
            state_dir: None,
            versions: None,
            compact: None,
            client_logs: None,
            file_view: server_core::file_view::FileViewPolicy::local(None),
            open_in: None,
            offsets: None,
            compactions: session_host_core::compactions::CompactionTally::new(),
        }
    }

    pub fn with_offsets(mut self, offsets: Arc<OffsetStore>) -> Self {
        self.offsets = Some(offsets);
        self
    }

    /// 縮小の口を繋いだ状態にする（縮小設計§9）。
    pub fn with_compact(mut self, compact: session_host_core::compact::CompactConfig) -> Self {
        self.compact = Some(compact);
        self
    }

    /// エクスプローラ・VSCode で開く口を繋いだ状態にする（設計§5）。
    pub fn with_open_in(mut self, state: open_api::OpenApiState) -> Self {
        self.open_in = Some(state);
        self
    }

    /// パーサを繋いだ状態にする。
    pub fn with_parser(mut self, parser: Arc<ParserSupervisor>) -> Self {
        self.parser = Some(parser);
        self
    }

    /// 設定の持ち主を繋いだ状態にする。
    pub fn with_settings(mut self, settings: Arc<SettingsStore>) -> Self {
        self.settings = Some(settings);
        self
    }

    /// 版の保管庫を繋いだ状態にする。**見る口と消す口だけ**が生える。
    pub fn with_state_dir(mut self, state_dir: std::path::PathBuf) -> Self {
        self.state_dir = Some(state_dir);
        self
    }

    /// ブラウザで起きたことの書き出し先を差し込む（ログ設計§12）。
    ///
    /// **実体を `server-core` に置けない**ので、あちらは境界 trait だけを持ち、
    /// ここが差し込む（`server_core::client_logs` の冒頭）。差し込まれていない構成では
    /// 受け取って捨てる——口が 404 に変わると、ブラウザから「繋がらない」と
    /// 「残さない」が区別できなくなる。
    pub fn with_client_logs(
        mut self,
        sink: Arc<dyn server_core::client_logs::ClientLogSink>,
    ) -> Self {
        self.client_logs = Some(sink);
        self
    }

    /// ファイル閲覧の上限の既定を決める材料（起動の形とクラウドの判定）を差し込む。
    pub fn with_file_view(mut self, policy: server_core::file_view::FileViewPolicy) -> Self {
        self.file_view = policy;
        self
    }

    /// 版を**選ぶ・取ってくる・入れ替える**口まで生やす（CICD設計§9・§10）。
    ///
    /// 分けてあるのは、既存の統合テストが記録への口も終わり方も要らないため。
    /// **終わり方を差し替えられる形にしてある**のが要点——素直に落とすと、サーバを
    /// プロセス内に立てているテストがテストバイナリごと死ぬ。
    pub fn with_versions(mut self, wiring: VersionsWiring) -> Self {
        self.versions = Some(wiring);
        self
    }

    /// 3つのルータを合成する。
    ///
    /// | ルータ | 出どころ | なぜ分かれているか |
    /// |---|---|---|
    /// | `/ws`・`/api/sessions`・web アセット | [`server_core::routes`] | ブラウザ向け。セルフホストではクラウド側へ移る |
    /// | `/hook/*`・`/model/*` | [`session_host_core::hooks::routes`] | 宛先はどちらのモードでもセッションホストの 127.0.0.1（セルフホスト化設計§5-3） |
    /// | `/api/settings` | [`settings_api::routes`] | 応答の中身が PC 側にしか無い（§13-4 で作り替える予定） |
    ///
    /// いまは同じポートに同居しているが、**分けられる形にしておく**のがこの合成の意味。
    ///
    /// # フックの受信だけは鍵をかけない
    ///
    /// 叩くのは CLI が起動する `hook-post` で、宛先は 127.0.0.1、URL にセッションごとの
    /// トークンが入っている（設計§5-3）。ブラウザの Cookie を持ちようが無いので、
    /// ここに鍵をかけると**フックが1件も届かなくなる**。
    pub fn router(&self) -> Router {
        let mut agent = LocalSessionHost::new(Arc::clone(&self.manager))
            // 復旧は**記録から材料を引く**（抜け殻のカードを知っているのは記録だけ）
            .with_registry(Arc::clone(&self.registry));
        if let Some(parser) = &self.parser {
            agent = agent.with_parser(Arc::clone(parser));
        }
        let mut ws_state = ws::AppState::new(
            Arc::new(agent),
            Arc::clone(&self.registry),
            Arc::clone(&self.config),
        );
        if let Some(sink) = &self.client_logs {
            ws_state = ws_state.with_client_logs(Arc::clone(sink));
        }
        ws_state = ws_state.with_file_view(self.file_view.clone());

        let settings = server_core::guard(
            settings_api::routes(SettingsState {
                store: self.settings.clone(),
                manager: Arc::clone(&self.manager),
                auth: Arc::clone(&self.auth),
                registry: Arc::clone(&self.registry),
                file_view: self.file_view.clone(),
            }),
            Arc::clone(&self.auth),
        );

        let compactions = server_core::guard(
            compactions_api::routes(compactions_api::CompactionsApiState::local(
                Arc::clone(&self.registry),
                Arc::clone(&self.manager),
                self.offsets.clone(),
                Arc::clone(&self.compactions),
            )),
            Arc::clone(&self.auth),
        );

        let mut router = server_core::routes(ws_state, Arc::clone(&self.auth))
            .merge(hooks::routes(Arc::clone(&self.manager)))
            .merge(settings)
            .merge(compactions);
        if let Some(state_dir) = &self.state_dir {
            router = router.merge(server_core::guard(
                versions_api::routes(versions_api::VersionsState {
                    state_dir: state_dir.clone(),
                    auth: Arc::clone(&self.auth),
                    // **こちらは PTY の持ち主**。落とすと道連れになるカードがあるので、
                    // 押す前に数えられるようにする（CICD設計§10）
                    registry: Some(Arc::clone(&self.registry)),
                    config_arg: self
                        .versions
                        .as_ref()
                        .and_then(|wiring| wiring.config_arg.clone()),
                    applied: match &self.versions {
                        Some(wiring) => Arc::clone(&wiring.applied),
                        None => versions_api::no_schemas(),
                    },
                    ops: session_host_core::version_ops::detect(),
                    install: Arc::new(std::sync::Mutex::new(None)),
                    stop: match &self.versions {
                        Some(wiring) => Arc::clone(&wiring.stop),
                        None => versions_api::no_stop(),
                    },
                }),
                Arc::clone(&self.auth),
            ));
            // 縮小の口（縮小設計§9）。**`state_dir` と一緒に入る**——印も覚えていることも
            // あそこへ置くので、置き場所が決まっていなければ口だけ在っても意味がない
            if let Some(compact) = &self.compact {
                router = router.merge(server_core::guard(
                    compact_api::routes(compact_api::CompactApiState {
                        state_dir: state_dir.clone(),
                        cfg: compact.clone(),
                        quiet: Arc::new(session_host_core::compact::RealQuiet),
                        slack: Arc::new(session_host_core::compact::RealSlack),
                        launcher: Arc::new(session_host_core::compact::RealLauncher),
                        // **こちらは PTY の持ち主**。落とすと道連れになるカードを数える
                        registry: Some(Arc::clone(&self.registry)),
                    }),
                    Arc::clone(&self.auth),
                ));
            }
        }
        // エクスプローラ・VSCode で開く口（設計§5）。**`state_dir` に縛らない**——帳面は
        // メモリだけに持ち、置き場所を使わない
        if let Some(state) = &self.open_in {
            router = router.merge(server_core::guard(
                open_api::routes(state.clone()),
                Arc::clone(&self.auth),
            ));
        }
        server_core::auth::with_sessions(router, &self.auth)
    }
}

/// ダッシュボードサーバだけを起動する（セルフホスト化設計§1-1）。
///
/// **PC 側を作らない**のがローカルモードとの違い。PTY もフックの受信口も持たず、
/// セッションの実体は A2S の向こう（[`server_core::gateway`]）にある。
///
/// 落ちても、繋がっている PC のセッションは無傷（§9-6）。セッションホストは繋ぎ直し、
/// 未 ack のぶんを送り直して追いつく（§6-4）。
pub async fn serve_server(
    config: Config,
    config_arg: Option<std::path::PathBuf>,
) -> anyhow::Result<()> {
    let server_config = Arc::new(config.server());

    let db = server_core::db::connect(&config.resolved_database_url()).await?;

    // インスタンスを跨ぐ連絡係（設計§9）。**無ければプロセスの中で完結する**——
    // インスタンスが1台なら本当にそれで足りるので、必須にはしない
    let (incoming_tx, incoming_rx) = tokio::sync::mpsc::unbounded_channel();
    let bus = match &server_config.valkey_url {
        Some(url) => {
            let bus = server_core::bus::valkey::ValkeyBus::connect(url, incoming_tx).await?;
            Some(bus as Arc<dyn server_core::bus::Bus>)
        }
        None => {
            tracing::info!(
                "valkey_url が無いので連絡係を持ちません（インスタンスは1台の前提で動きます）"
            );
            None
        }
    };

    let registry = SessionRegistry::load(
        db.clone(),
        server_config.transcript_window_nodes,
        bus.clone(),
        notice_limits(&server_config),
    )
    .await?;
    let auth = AuthContext::server(db.clone(), &server_config);
    let update_db = db.clone();
    let gate_db = db.clone();
    let hub = SessionHostHub::new(db, Arc::clone(&registry));

    if let Some(bus) = &bus {
        server_core::cluster::start(
            Arc::clone(&registry),
            Arc::clone(&hub),
            incoming_rx,
            bus.state(),
        );
    }

    let agent: Arc<dyn server_core::session_host::SessionHost> = Arc::new(
        server_core::gateway::RemoteSessionHost::new(Arc::clone(&hub)),
    );
    // ファイル閲覧の上限の決まり（設計§7-4）。既定はサーバ（3 MiB）、クラウドは起動時に1回だけ判定する
    let file_view = cloud::policy(Deployment::Server, config.metered_cloud(), Path::new("/"));
    // ブラウザで起きたことの受け皿（設計§12）。**サーバモードでも同じ場所へ落ちる**——
    // PTY は持たないが、ブラウザと話しているのはこちらである
    let ws_state = ws::AppState::new(agent, Arc::clone(&registry), Arc::clone(&server_config))
        .with_client_logs(client_logs::LoggingSink::open(&config.agent()))
        // 読む口（`AppState`）と設定の口が**同じ決まり**を見る。別々に組むと、設定画面の
        // 既定と実際に断る上限が食い違う
        .with_file_view(file_view.clone());
    let router = server_core::routes(ws_state, Arc::clone(&auth))
        // セッションホストの受け口は**ブラウザとは別の鍵**（ペアリングトークン。§8-4）。
        // Cookie の middleware をかけると、PC が Cookie を持たないだけで断られる
        .merge(server_core::gateway::agent_routes(Arc::clone(&hub)))
        .merge(server_core::guard(
            settings_api::server_routes_with(Arc::clone(&hub), file_view)
                // アカウント画面（トークンの発行・失効・PC 一覧。§11-1）。
                // **ローカルモードには無い**——A2S の受け口が無いので、繋いでくる
                // PC が存在せず、鍵を配る相手も居ない
                .merge(server_core::account::routes(Arc::clone(&hub)))
                // 版の切替はサーバモードでも要る。**PTY は持たないが、版を
                // 切り替えられる主体であることは変わらない**（CICD設計§14）
                .merge(versions_api::routes(versions_api::VersionsState {
                    state_dir: config.agent().resolved_state_dir(),
                    auth: Arc::clone(&auth),
                    // **PTY を持たないので道連れにするものが無い。** 記録は持っている
                    // が、あれは PC 側が生かし続けるセッションの写し（CICD設計§10）
                    registry: None,
                    config_arg: config_arg.clone(),
                    // 記録への口は**型を書かずに関数で受け取る**（設計§23-9 と同じ形）
                    applied: {
                        let db = gate_db;
                        Arc::new(move || {
                            let db = db.clone();
                            Box::pin(async move {
                                server_core::db::applied_migration_names(&db)
                                    .await
                                    .map_err(|err| format!("適用済みの記録の形を読めません: {err}"))
                            })
                        })
                    },
                    ops: session_host_core::version_ops::detect(),
                    install: Arc::new(std::sync::Mutex::new(None)),
                    // **落とすのではなく入れ替える。** 常駐に載っていない機械
                    // （ソースビルド）では、落ちると誰も起こさない
                    stop: versions_api::hand_over_process(
                        config.agent().resolved_state_dir(),
                        // **PTY を持たないので測らない**（設計§25。入れ替えで返るメモリが無い）
                        None,
                    ),
                }))
                // 縮小の口は**サーバモードにも生やす**（縮小設計§9）。サーバは機械を
                // 持たないので必ず 501 で断るが、**断る道そのものが台帳に載る**——
                // 口が片方のモードにしか無いと、台帳を読む人が「remote はどうなるのか」
                // に答えられない
                .merge(compact_api::routes(compact_api::CompactApiState {
                    state_dir: config.agent().resolved_state_dir(),
                    cfg: config.compact(),
                    quiet: Arc::new(session_host_core::compact::RealQuiet),
                    slack: Arc::new(session_host_core::compact::RealSlack),
                    launcher: Arc::new(session_host_core::compact::RealLauncher),
                    // **PTY を持たないので道連れにするものが無い**（版の口と同じ）
                    registry: None,
                }))
                // エクスプローラ・VSCode で開く口も**サーバモードに生やして必ず 501**
                // （設計§5）。縮小と同じく、断る道を両モードに置く
                .merge(open_api::routes(open_api::OpenApiState::server_mode()))
                .merge(compactions_api::routes(
                    compactions_api::CompactionsApiState::server_mode(Arc::clone(&registry)),
                )),
            Arc::clone(&auth),
        ));
    let router = server_core::auth::with_sessions(router, &auth);

    let listener = bind(&server_config).await?;
    // 乗り換えの印を消す（CICD設計§11）。**サーバモードでも同じ**——PTY は持たないが、
    // 版を切り替えられる主体であることは変わらない
    session_host_core::version::confirm_started(&config.agent().resolved_state_dir());
    // **縮小の印も拾う**（設計§4-1）。サーバモードで縮小は起きないが、**片方だけに
    // 置くとサーバモードで起動したとき印が永久に残る**——次にローカルで起きたとき、
    // 前回のものを今回の結果として読んでしまう
    session_host_core::compact::settle_compact(
        &config.agent().resolved_state_dir(),
        config.compact().result_path.as_deref(),
    );
    tokio::spawn(watch_updates(
        config.agent().resolved_state_dir(),
        move || {
            let db = update_db.clone();
            async move {
                server_core::db::settings::update_check_enabled(&db)
                    .await
                    .unwrap_or(server_core::db::settings::DEFAULT_UPDATE_CHECK_ENABLED)
            }
        },
    ));
    tracing::info!(
        "AgentDashboard（サーバ）を起動しました: http://{}",
        listener.local_addr()?
    );
    serve_router(listener, router).await
}

/// 新しい版が出ていないか、背景で見に行く（CICD設計§8）。
///
/// **見に行くだけ。** 取ってくることも入れ替えることもしない。起動を待たせないよう
/// 背景へ逃がす——献立表の取得は実測 0.6 秒だが、回線が遅ければその待ち時間が
/// そのまま起動に乗る。
///
/// 実際に外へ出るかは [`session_host_core::version_ops::due`] が決める。**「起動時に1回」だけに
/// すると頻度の上限が再起動の回数になる**ので、前回から経っていなければ見に行かない。
///
/// 設定の読み方を関数で受け取っているのは、`crates/core` が記録の道具を通常の依存に
/// 持っていないため。**型を書かずに呼べる形**にしておく（設定の綴りとスコープは
/// `server_core::db::settings` の薄いラッパが持っている）。
async fn watch_updates<F, Fut>(state_dir: std::path::PathBuf, enabled: F)
where
    F: Fn() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    /// 設定の入り切りに追随できるよう、様子を見に来る間隔。
    /// 外へ出るかどうかは別（[`session_host_core::version_ops::CHECK_INTERVAL_MS`]）。
    const POLL: std::time::Duration = std::time::Duration::from_secs(3600);

    let Ok(ops) = tokio::task::spawn_blocking(session_host_core::version_ops::detect).await else {
        return;
    };
    if let Some(reason) = ops.unavailable_reason() {
        // **黙って何もしないと原因を辿れない。** 取ってくる道具は入れ直しで生えたり
        // 消えたりするので、理由を1行残す
        tracing::info!("新しい版の確認はできません: {reason}");
        return;
    }

    loop {
        if enabled().await {
            let state_dir = state_dir.clone();
            let ops = Arc::clone(&ops);
            let now = session_host_core::session::now_ms();
            let checked = tokio::task::spawn_blocking(move || {
                use session_host_core::version_ops as v;
                if !v::due(&v::read_notice(&state_dir), now, v::CHECK_INTERVAL_MS) {
                    return None;
                }
                Some(v::check_once(&state_dir, ops.as_ref(), now))
            })
            .await;
            match checked {
                Ok(Some(Ok(latest))) => {
                    tracing::info!(version = %latest.version, "最新版を確認しました");
                }
                // 読めなかった（回線が無い等）ときは黙って次へ。**打てる手が無いことを
                // 出し続けない**（設計§8）
                Ok(Some(Err(error))) => tracing::debug!("新しい版を確認できませんでした: {error}"),
                _ => {}
            }
        }
        tokio::time::sleep(POLL).await;
    }
}

/// 待ち受けを開く。
async fn bind(config: &ServerConfig) -> anyhow::Result<tokio::net::TcpListener> {
    let listener = tokio::net::TcpListener::bind((config.bind_addr.as_str(), config.port)).await?;
    Ok(listener)
}

/// 待ち受けを始める。**接続元のアドレスを渡す形で**動かす。
///
/// 素の `axum::serve` はピアアドレスをハンドラへ渡さない。LAN 開放の
/// 「127.0.0.1 は常に免除」（設計§8-3）は**接続そのもの**を見て決める必要があり、
/// `X-Forwarded-For` のようなヘッダで代用してはいけない——偽装ヘッダ一発で
/// 免除が取れる穴になる。
async fn serve_router(listener: tokio::net::TcpListener, router: Router) -> anyhow::Result<()> {
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .await?;
    Ok(())
}

/// 設定からサーバ一式を組み立てて起動する（ローカルモード）。
pub async fn serve(config: Config, config_arg: Option<std::path::PathBuf>) -> anyhow::Result<()> {
    // 1つのファイルから、セッションホスト側とサーバ側の2つへ射影する（セルフホスト化設計§13-2）。
    // 分けておくと、フェーズ3 で両者が別プロセスになったときに、この行より下は
    // ほとんど動かさずに済む
    let agent_config = Arc::new(config.agent());
    let server_config = Arc::new(config.server());

    // **繋げなければ起動しない**（利用者判断）。DB が真実である以上、無い状態で
    // 動かすと一覧も履歴も嘘になる。設計§12 の「DB 断」は稼働中に落ちた場合の縮退の
    // 話で、起動時の検査とは別に扱う——ここで失敗するのはたいてい設定の打ち間違いで、
    // そのときに黙って動くほうが害が大きい
    let database_url = config.resolved_database_url();
    let db = server_core::db::connect(&database_url).await?;

    // **鍵なしで開ける事故を仕組みで防ぐ**（要件1-1・設計§8-3）。待ち受けを広げて
    // いるのに LAN のパスワードが無いなら、警告ではなく起動そのものを止める——
    // 警告は読まれないことがあるし、読まれたときには既に開いている
    server_core::auth::ensure_lan_password(&db, &server_config).await?;
    let auth = server_core::auth::AuthContext::local(db.clone(), &server_config);
    let update_db = db.clone();
    let gate_db = db.clone();

    let registry = SessionRegistry::load(
        db,
        server_config.transcript_window_nodes,
        None,
        notice_limits(&server_config),
    )
    .await?;

    // 再開位置の置き場所は、パーサの世話役（読む側）と報告の運び手（進める側）で
    // 共有する。**進めてよいのは記録に入ってから**（設計§6-1）
    let offsets = OffsetStore::open(agent_config.resolved_state_dir());

    // 報告先を記録層へ繋いでからマネージャを作る。**報告 → DB → ブラウザ**の順序が
    // ここで決まる（設計§9-1「耐久データは DB へ書いてから publish する」）
    let manager = SessionManager::with_sink(
        Arc::clone(&agent_config),
        local::reporting(Arc::clone(&registry), Arc::clone(&offsets)),
    );
    session_host_core::session::lifecycle::announce_program(
        manager.program(),
        std::env::var_os("PATH").as_deref(),
    );
    settings_api::apply_stored_light_sessions(&manager, &auth).await;

    // 起動している CLI へ問い合わせる2つを、まとめてブロッキング用のスレッドへ逃がす。
    //
    // - 受け付ける権限モード（`--help`。設計§3）
    // - 正式名と通称の対応表（バイナリの走査。設計§13）
    //
    // どちらも子プロセスの起動と大きなファイル読みで、**待ち受けを始める前とはいえ
    // async の上で直接やる仕事ではない**。対応表の走査は版が読めない環境だと
    // 275MB を頭から読むことがある。なお `--help` も対応表もモデルへ問い合わせないので
    // クォータは使わない
    let (available_modes, catalog, picker) = {
        let program = manager.program().to_string();
        let state_dir = agent_config.resolved_state_dir();
        tokio::task::spawn_blocking(move || {
            let modes = session::permission::supported_modes(&program);
            let catalog = model_catalog::ModelCatalog::resolve(&program, Some(state_dir));
            // CLI の `/model` の行の材料。**読めなければ null** で、画面は組み込みだけになる
            let picker = model_picker::discover();
            (modes, catalog, picker)
        })
        .await?
    };
    tracing::info!(
        "権限モード: {}",
        available_modes
            .iter()
            .map(protocol::PermissionMode::as_str)
            .collect::<Vec<_>>()
            .join(", ")
    );
    let settings = Arc::new(
        settings::SettingsStore::with_version(
            &agent_config,
            available_modes,
            catalog.models().to_vec(),
            catalog.cli_version().to_string(),
        )
        .with_picker(picker),
    );

    // 「作業中」の表示のまま実はハングしている、という見落としを防ぐ見張り（設計§5）
    manager.start_sweeper();

    // 履歴を読むパーサは別プロセス。落ちてもターミナルと状態表示は無傷（設計§11）
    let parser = parser::ParserSupervisor::start(
        Arc::clone(&manager),
        Arc::clone(&agent_config),
        Arc::clone(&offsets),
    );
    manager.attach_parser(parser.handle());

    // フォーマット変更に自分で追随する仕組み（設計§9）。
    // 修復には Docker とダッシュボード自身のソースが要る。無い環境では検知の通知だけ行う
    let ops = match agent_config.resolved_repo_dir() {
        Some(repo) => Some(Arc::new(selfheal::ops::HostOps::new(
            repo,
            manager.program().to_string(),
        )) as Arc<dyn selfheal::ops::SelfhealOps>),
        None => {
            // **ここでは画面へ出さない**（設計§25 読み替え3）。パースは正常なのに
            // 起動しただけで縮退バナーが出ると、配ったバイナリでは出っぱなしになる。
            // 伝えるのは実際に検知が発火したとき
            tracing::warn!(
                "ダッシュボード自身のソースが見つかりません。自己修復は検知の通知だけになります\
                 （パーサの更新が要るときは画面に出ます）"
            );
            None
        }
    };
    selfheal::Selfheal::start(
        Arc::clone(&manager),
        Arc::clone(&parser),
        Arc::clone(&agent_config),
        ops,
        // 版は対応表を取り出したときに読んである。ここで読み直すと CLI を2回起こす
        catalog.cli_version().to_string(),
    );

    // 版の入れ替えの前後でメモリを測る一式（設計§25）。器を渡す前に借りておく
    let memory_watch = manager.memory_watch();
    // ファイル閲覧の上限の決まり（設計§7-4）。既定はローカル（5 GiB）、クラウドは起動時に1回だけ判定する
    let file_view = cloud::policy(Deployment::Local, config.metered_cloud(), Path::new("/"));
    let server = LocalServer::new(manager, registry, Arc::clone(&server_config), auth)
        .with_parser(parser)
        .with_offsets(offsets)
        .with_settings(settings)
        .with_file_view(file_view)
        // ブラウザで起きたことの受け皿（設計§12）。**同じ `logs/` へ落ちる**ので、
        // `agentdashboard logs` は経路を意識せずに混ぜて出せる
        .with_client_logs(client_logs::LoggingSink::open(&agent_config))
        .with_state_dir(agent_config.resolved_state_dir())
        // 縮小の口（縮小設計§9）。**ローカルモードが本番**——縮めるのはこの機械の
        // 仮想ディスクなので、PTY を持っている側だけが道連れを数えられる
        .with_compact(config.compact())
        // エクスプローラ・VSCode で開く口（設計§5）。本物の起こし口を選ぶのはここだけ
        // （`AGENTDASHBOARD_OPEN_IN` で塞げる）
        .with_open_in(open_api::OpenApiState::from_env())
        .with_versions(VersionsWiring {
            config_arg,
            // 記録への口は**型を書かずに関数で受け取る**（設計§23-9 と同じ形）
            applied: {
                let db = gate_db;
                Arc::new(move || {
                    let db = db.clone();
                    Box::pin(async move {
                        server_core::db::applied_migration_names(&db)
                            .await
                            .map_err(|err| format!("適用済みの記録の形を読めません: {err}"))
                    })
                })
            },
            stop: versions_api::hand_over_process(
                agent_config.resolved_state_dir(),
                Some(Arc::clone(&memory_watch)),
            ),
        });
    let listener = bind(&server_config).await?;
    // **待ち受けを確保できた時点で、乗り換えの印を消す**（CICD設計§11）。ここより後ろへ
    // ずらすと、印を消す前に落ちる隙間が広がる
    session_host_core::version::confirm_started(&agent_config.resolved_state_dir());
    // **入れ替えの前に測ったメモリの続きを測る**（設計§25）。直前の行もここで書く——入れ替える
    // 前のプロセスが書いた行は、ログが非同期なので `exec` で消えうる。ログの初期化より後で
    // なければ書いても残らないので、`boot.rs` には置けない
    memory_watch.resume_after_swap_if_handed_over(&agent_config.resolved_state_dir());
    // **待ち受けを確保できたここで、縮小の結果も確定させる**（設計§4-1）。`boot.rs`
    // へ置けないのは、あそこがログの初期化より前に走るからである——`kind=compact_done`
    // を出しても、どこにも残らない
    session_host_core::compact::settle_compact(
        &agent_config.resolved_state_dir(),
        config.compact().result_path.as_deref(),
    );
    tokio::spawn(watch_updates(
        agent_config.resolved_state_dir(),
        move || {
            let db = update_db.clone();
            async move {
                server_core::db::settings::update_check_enabled(&db)
                    .await
                    .unwrap_or(server_core::db::settings::DEFAULT_UPDATE_CHECK_ENABLED)
            }
        },
    ));
    // **静かなときの自動は、ローカルモードにだけ生やす**（設計§7）。縮小は機械に効く
    // 操作で、サーバは機械を持たない。
    //
    // **口（`compact_api::routes`）が両モードに在るのとは違う。** あちらは「remote は
    // どうなるのか」に台帳で答えるために、断る道ごと両方へ置いてある。見回りに同じ
    // 理屈は当てはまらない——サーバモードで回しても、縮める相手が無い
    tokio::spawn(compact_api::watch_compact(compact_api::CompactApiState {
        state_dir: agent_config.resolved_state_dir(),
        cfg: config.compact(),
        quiet: Arc::new(session_host_core::compact::RealQuiet),
        slack: Arc::new(session_host_core::compact::RealSlack),
        launcher: Arc::new(session_host_core::compact::RealLauncher),
        registry: Some(Arc::clone(&server.registry)),
    }));
    let address = listener.local_addr()?;

    tracing::info!("AgentDashboard を起動しました: http://{address}");
    if embed::list().is_empty() {
        // ビルド順を間違えると起きる。黙って空白のページを返すより理由を出す
        tracing::warn!(
            "web アセットが同梱されていません。`make build` で web を先にビルドしてください"
        );
    }

    serve_router(listener, server.router()).await
}
