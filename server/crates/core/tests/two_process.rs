//! 2つの実行ファイルを本当に起こして繋ぐ（セルフホスト化設計§1-1・§14-4、テスト計画フェーズ3）。
//!
//! `a2s.rs` は同じプロセスの中に2つの役を立てていて、**配線の正しさ**を見る。こちらは
//! `agentdashboard --mode server` と `agentdashboard-agent` を**別々のプロセスとして
//! 起動する**ので、そこでしか出ない食い違い——設定の読み方、トークンの受け渡し、
//! フックの宛先ポート、起動の順序——を捕まえる。
//!
//! 検収条件「セッションホスト：ペアリング接続」と、5分セットアップ（§14-4）の手順3〜4を
//! 機械で通す形にあたる。
//!
//! 本物の claude は起こさない（`AGENTDASHBOARD_CLAUDE_BIN` で擬似 claude を指す）。

#![allow(non_snake_case)]

mod common;

use futures_util::{SinkExt as _, StreamExt as _};
use protocol::{
    SessionMeta, SessionStatus,
    ws::{ClientMessage, ServerMessage},
};
use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::Duration,
};

const TIMEOUT: Duration = Duration::from_secs(30);

/// 起こした2つのプロセス。
struct Pair {
    dir: PathBuf,
    addr: SocketAddr,
    server: Child,
    agent: Option<Child>,
    /// ログイン後の入館証。REST も `/ws` も同じ Cookie で通す（設計§8-2）
    cookie: Option<String>,
}

/// セットアップで作る管理者。**テストの中だけの値**なので伏せる意味は無い。
const ACCOUNT: &str = "テスト管理者";
const PASSWORD: &str = "つよいあいことば";

impl Drop for Pair {
    fn drop(&mut self) {
        // **必ず畳む。** 残すと次のテストが同じポートで待ち受けられない
        if let Some(agent) = &mut self.agent {
            let _ = agent.kill();
            let _ = agent.wait();
        }
        let _ = self.server.kill();
        let _ = self.server.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// 空いているポートを1つ選ぶ。
///
/// 掴んで離すので厳密には競合しうるが、**子プロセスへは番号でしか渡せない**
/// （待ち受けそのものを渡せない）。使い捨ての DB と同じく、番号がぶつかったら
/// そのテストが落ちるだけで、他へは波及しない。
fn free_port() -> u16 {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("空きポートを取れること");
    listener.local_addr().expect("番号を読めること").port()
}

impl Pair {
    /// サーバとセッションホストを両方起こす。
    async fn start(label: &str) -> Self {
        let (mut pair, token) = Self::start_server_only(label).await;
        pair.start_agent(&token).await;
        pair
    }

    /// サーバだけ起こす（発行したトークンも返す）。
    async fn start_server_only(label: &str) -> (Self, String) {
        Self::start_server_only_with(label, "").await
    }

    /// [`Self::start_server_only`] の、設定ファイルの末尾へ `extra_config` を足す形。
    async fn start_server_only_with(label: &str, extra_config: &str) -> (Self, String) {
        let dir = std::env::temp_dir().join(format!(
            "agentdashboard-2p-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(dir.join("state")).expect("作業ディレクトリを作れること");

        let port = free_port();
        let addr: SocketAddr = format!("127.0.0.1:{port}")
            .parse()
            .expect("番号を読めること");
        let config_path = dir.join("config.toml");
        std::fs::write(
            &config_path,
            format!(
                "port = {port}\nstate_dir = \"{state}\"\ndatabase_url = \"sqlite://{db}\"\n{extra_config}",
                state = dir.join("state").display(),
                db = dir.join("dashboard.db").display(),
            ),
        )
        .expect("サーバの設定を書けること");

        // 1. トークンを発行する（5分セットアップの手順3）。**平文はここでしか手に入らない**
        let issued = Command::new(testkit::binary_path("agentdashboard"))
            .arg("--config")
            .arg(&config_path)
            .arg("pair-token")
            // **ブラウザで入るアカウントと同じにする。** 違うアカウントのトークンで
            // 繋いだ PC のカードは、そのアカウントでログインしないと見えない（§8-6）
            .arg("--account")
            .arg(ACCOUNT)
            .output()
            .expect("トークンを発行できること");
        assert!(
            issued.status.success(),
            "発行に失敗しました: {}",
            String::from_utf8_lossy(&issued.stderr)
        );
        let token = String::from_utf8_lossy(&issued.stdout).trim().to_string();
        assert!(token.starts_with("adp_"), "実際: {token}");

        // 2. サーバを起こす
        let server = Command::new(testkit::binary_path("agentdashboard"))
            .arg("--config")
            .arg(&config_path)
            .arg("--mode")
            .arg("server")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("サーバを起動できること");

        let mut pair = Self {
            dir: dir.clone(),
            addr,
            server,
            agent: None,
            cookie: None,
        };
        // 認証は「認証が要るかどうか」を答える口だけ素通し（設計§8-2）。
        // 起動待ちにはこちらを使う——`/api/sessions` は鍵の向こうなので、
        // 待ちに使うと「まだ起きていない」と「ログインしていない」が同じ 401 になる
        wait_for("サーバが応答する", || async {
            pair.get("/api/me")
                .await
                .is_some_and(|(code, _)| code == 200)
        })
        .await;
        // 3. 管理者を作って入る（5分セットアップの手順2）。**開いているのは最初の一度きり**
        pair.setup_admin().await;

        (pair, token)
    }

    /// セッションホストを起こす（手順4）。**設定はファイルで渡す**——実運用と同じ形で
    /// 読めることまで確かめたいので、環境変数だけで済ませない。
    async fn start_agent(&mut self, token: &str) {
        let dir = self.dir.clone();
        let port = self.addr.port();
        let agent_config = dir.join("agent.toml");
        std::fs::write(
            &agent_config,
            format!(
                "server_url = \"http://127.0.0.1:{port}\"\n\
                 pairing_token = \"{token}\"\n\
                 agent_name = \"テスト用PC\"\n\
                 state_dir = \"{state}\"\n\
                 claude_settings_path = \"{settings}\"\n\
                 selfheal_enabled = false\n",
                state = dir.join("agent-state").display(),
                settings = dir.join("claude-settings.json").display(),
            ),
        )
        .expect("セッションホストの設定を書けること");

        self.agent = Some(spawn_agent(&agent_config));
        // **繋がったことは「この PC が名乗った能力」で分かる。** 権限モードは
        // 起動している CLI にしか聞けないので、空でなくなった時点で Hello が渡っている
        let here = &*self;
        wait_for("セッションホストが名乗る", || async {
            !here.available_modes().await.is_empty()
        })
        .await;
    }

    /// 繋がっている PC が名乗った権限モード（誰も繋がっていなければ空）。
    async fn available_modes(&self) -> Vec<String> {
        let Some((_, body)) = self.get("/api/settings").await else {
            return Vec::new();
        };
        let view: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
        view["available_modes"]
            .as_array()
            .map(|modes| {
                modes
                    .iter()
                    .filter_map(|mode| mode.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// 最初の管理者を作り、その入館証を持ち回る。
    ///
    /// セルフホストは**ログインしないと何も見えない**（§8-6）ので、ブラウザの役をする
    /// テストはここを通る必要がある。素通しにすると、認証の入った経路を一度も踏まないまま
    /// 緑になる。
    async fn setup_admin(&mut self) {
        let addr = self.addr;
        let body = serde_json::json!({ "name": ACCOUNT, "password": PASSWORD }).to_string();
        let response = tokio::task::spawn_blocking(move || {
            testkit::request(addr, "POST", "/api/setup", Some(&body), None)
        })
        .await
        .expect("スレッドが落ちないこと")
        .expect("セットアップの応答を読めること");
        assert_eq!(response.status, 200, "管理者を作れない: {}", response.body);
        self.cookie = response.cookie;
        assert!(self.cookie.is_some(), "入館証が発行されていない");
    }

    async fn get(&self, path: &str) -> Option<(u16, String)> {
        let (addr, path, cookie) = (self.addr, path.to_string(), self.cookie.clone());
        tokio::task::spawn_blocking(move || {
            testkit::request(addr, "GET", &path, None, cookie.as_deref())
        })
        .await
        .ok()?
        .ok()
        .map(|response| (response.status, response.body))
    }

    async fn put(&self, path: &str, body: &str) -> Option<(u16, String)> {
        let (addr, path, body, cookie) = (
            self.addr,
            path.to_string(),
            body.to_string(),
            self.cookie.clone(),
        );
        tokio::task::spawn_blocking(move || {
            testkit::request(addr, "PUT", &path, Some(&body), cookie.as_deref())
        })
        .await
        .ok()?
        .ok()
        .map(|response| (response.status, response.body))
    }

    async fn sessions(&self) -> Vec<SessionMeta> {
        let Some((_, body)) = self.get("/api/sessions").await else {
            return Vec::new();
        };
        serde_json::from_str(&body).unwrap_or_default()
    }

    /// ブラウザの役で `/ws` へ繋ぐ。
    async fn browser(&self) -> Browser {
        // **入館証を載せて繋ぐ。** `/ws` も REST と同じ Cookie で認証する（§8-2）ので、
        // 載せないと upgrade の手前で 401 になる
        let request = tokio_tungstenite::tungstenite::http::Request::builder()
            .uri(format!("ws://{}/ws", self.addr))
            .header("Host", self.addr.to_string())
            .header("Connection", "Upgrade")
            .header("Upgrade", "websocket")
            .header("Sec-WebSocket-Version", "13")
            .header(
                "Sec-WebSocket-Key",
                tokio_tungstenite::tungstenite::handshake::client::generate_key(),
            )
            .header("Cookie", self.cookie.clone().unwrap_or_default())
            .body(())
            .expect("要求を組み立てられること");
        let (socket, _) = tokio_tungstenite::connect_async(request)
            .await
            .expect("ブラウザとして繋げること");
        Browser { socket }
    }

    fn kill_agent(&mut self) {
        if let Some(agent) = &mut self.agent {
            let _ = agent.kill();
            let _ = agent.wait();
        }
        self.agent = None;
    }
}

struct Browser {
    socket: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
}

impl Browser {
    async fn send(&mut self, message: &ClientMessage) {
        let text = serde_json::to_string(message).expect("組み立てられること");
        self.socket
            .send(tokio_tungstenite::tungstenite::Message::text(text))
            .await
            .expect("送れること");
    }

    /// 条件に合う知らせが届くまで受け取り続ける。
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
                Some(Ok(tokio_tungstenite::tungstenite::Message::Text(text))) => {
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
}

#[tokio::test]
async fn ペアリングして起動しフックまで通る() {
    let mut pair = Pair::start("full").await;

    // 起動の指示はブラウザから。**採番するのは PC 側**なので、できたカードは
    // `SessionUpsert` で返ってくる（設計§5-2）
    let mut browser = pair.browser().await;
    let cwd = pair.dir.join("project");
    std::fs::create_dir_all(&cwd).expect("作業ディレクトリを作れること");
    browser
        .send(&ClientMessage::Spawn {
            cwd: cwd.to_string_lossy().into_owned(),
            permission_mode: None,
            // 繋がっているのは1台だけなので、宛先は選ばない
            agent_id: None,
        })
        .await;

    let message = browser
        .wait_for("カードができる", |message| {
            matches!(message, ServerMessage::SessionUpsert { .. })
        })
        .await;
    let ServerMessage::SessionUpsert { session } = message else {
        unreachable!()
    };
    let card_id = session.card_id;
    assert!(
        session.agent_id.is_some(),
        "どの PC のカードか分からないまま記録されている"
    );
    // 帰属はトークンのアカウント。**ログインしているのと同じアカウントだから見えている**
    assert_eq!(session.account.as_deref(), Some(ACCOUNT));

    // 擬似 claude に、**注入された settings のフックを実際に起動させる**。
    // ここが通れば「焼き込み → セッションホストの 127.0.0.1 → 状態導出 → A2S → 記録」が
    // 端から端まで成立している（実機検証#5 の自動化）
    browser
        .send(&ClientMessage::SendInput {
            card_id,
            text: "hook UserPromptSubmit".to_string(),
            attachments: Vec::new(),
            attachments_at: Vec::new(),
            op: None,
        })
        .await;

    wait_for("作業中になる", || async {
        pair.sessions()
            .await
            .iter()
            .any(|meta| meta.card_id == card_id && meta.status == SessionStatus::Working)
    })
    .await;

    // セッションホストを落とすと、接続断の印だけが付く（状態は最後の既知のまま）
    pair.kill_agent();
    wait_for("接続断になる", || async {
        pair.sessions()
            .await
            .iter()
            .any(|meta| meta.card_id == card_id && !meta.agent_connected)
    })
    .await;

    let listed = pair.sessions().await;
    let meta = listed
        .iter()
        .find(|meta| meta.card_id == card_id)
        .expect("カードが残っていること");
    assert_eq!(
        meta.status,
        SessionStatus::Working,
        "接続が切れただけで状態まで書き換えている"
    );
}

#[tokio::test]
async fn 認められないトークンでは繋がらない() {
    // 発行していないトークンで起動しても、**1台も繋がらない**。セッションホストの側は
    // 繋がるまで試し直し続けるので、断り続けられていることを外から見る
    let (pair, _token) = Pair::start_server_only("bad-token").await;
    assert!(
        pair.available_modes().await.is_empty(),
        "まだ誰も繋がっていないこと"
    );

    let agent_config = pair.dir.join("bad-agent.toml");
    std::fs::write(
        &agent_config,
        format!(
            "server_url = \"http://{}\"\n\
             pairing_token = \"adp_でたらめ\"\n\
             agent_name = \"にせのPC\"\n\
             state_dir = \"{}\"\n\
             selfheal_enabled = false\n",
            pair.addr,
            pair.dir.join("bad-state").display(),
        ),
    )
    .expect("設定を書けること");

    let mut liar = spawn_agent(&agent_config);
    // 何度か試し直すだけの時間を与える（初回は 0.5 秒後、次は 1 秒後…）
    tokio::time::sleep(Duration::from_secs(3)).await;

    assert!(
        pair.available_modes().await.is_empty(),
        "認められないトークンの PC が繋がっている"
    );

    let _ = liar.kill();
    let _ = liar.wait();
}

#[tokio::test]
async fn セルフホストではサーバと_pc_が別々のログを持つ() {
    // ログ設計§1-1。**ローカルモードとの違いはここにしか出ない**——あちらは同居する
    // ので `dashboard-*` 1本に混ざるが、こちらは別の機械にある前提なので混ざらない。
    // 混ざったら、それは片方の置き場所がもう片方を指しているということで、
    // 「どちらの機械で起きたか」が読めなくなる
    let pair = Pair::start("logs").await;

    let サーバ = ログの顔ぶれ(&pair.dir.join("state"));
    let pc = ログの顔ぶれ(&pair.dir.join("agent-state"));

    assert!(
        サーバ.iter().any(|name| name.starts_with("dashboard-")),
        "サーバのログが無い: {サーバ:?}"
    );
    assert!(
        !サーバ.iter().any(|name| name.starts_with("session-host-")),
        "サーバの置き場所に PC のログが混ざっている: {サーバ:?}"
    );
    assert!(
        pc.iter().any(|name| name.starts_with("session-host-")),
        "PC のログが無い: {pc:?}"
    );
    assert!(
        !pc.iter().any(|name| name.starts_with("dashboard-")),
        "PC の置き場所にサーバのログが混ざっている: {pc:?}"
    );

    // 名前だけでなく中身も確かめる。**ファイル名は書き手の申告**なので、
    // それだけを見ていると「名前は合っているが中身が逆」を見逃す
    assert_eq!(欄の顔ぶれ(&pair.dir.join("state"), "proc"), ["dashboard"]);
    assert_eq!(
        欄の顔ぶれ(&pair.dir.join("agent-state"), "proc"),
        ["session-host"]
    );
}

/// サーバモードは、起動の形とクラウドの指定を設定の口へ渡し、判定と上限の変更をログに残す
/// （ファイル閲覧の上限 設計§7-4・§11、テスト計画 フェーズ4「起動の形の差し込み」）。
///
/// **本物の起動の道（`serve_server`）とログの出力層を通して見る**のはここだけ——手続きの中の
/// 試験にはログを捕まえる道具が無く、`AppState` と設定の口を別々に組むと、起動の道が
/// 片方へしか差し込んでいなくても緑になる。
#[tokio::test]
async fn サーバモードは起動の形とクラウドの指定を設定の口へ渡し_判定と変更をログに残す() {
    // PC は繋がない。クラウドは設定ファイルで「はい」にする（手元に DMI が無くても陽性の道を通す）
    let (pair, _token) = Pair::start_server_only_with("cloud", "metered_cloud = \"yes\"\n").await;

    let (status, body) = pair.get("/api/settings").await.expect("設定を読めること");
    assert_eq!(status, 200, "{body}");
    let view: serde_json::Value = serde_json::from_str(&body).expect("JSON であること");
    let file_view = &view["file_view"];
    assert_eq!(
        file_view["via_server"], true,
        "サーバモードであること: {file_view}"
    );
    assert_eq!(file_view["default_bytes"], 3 * 1024 * 1024, "{file_view}");
    assert_eq!(file_view["max_bytes"], 3 * 1024 * 1024, "{file_view}");
    assert_eq!(file_view["cloud"]["source"], "config", "{file_view}");
    // 名前は比べない——試す機械の DMI が陽性なら、その名前になる
    assert!(
        file_view["cloud"]["name"]
            .as_str()
            .is_some_and(|name| !name.is_empty()),
        "{file_view}"
    );
    assert_eq!(file_view["warn_from_bytes"], 5 * 1024 * 1024, "{file_view}");
    assert_eq!(
        file_view["editable"], true,
        "最初の管理者は変えられること: {file_view}"
    );

    let (status, body) = pair
        .put("/api/settings", r#"{"file_view_max_bytes":10485760}"#)
        .await
        .expect("設定を変えられること");
    assert_eq!(status, 200, "{body}");
    let after: serde_json::Value = serde_json::from_str(&body).expect("JSON であること");
    assert_eq!(after["file_view"]["max_bytes"], 10 * 1024 * 1024, "{body}");

    let state = pair.dir.join("state");
    wait_for(
        "起動時のクラウドの判定がログに出る",
        || async {
            行を探す(&state, "metered_cloud").iter().any(|line| {
                line["deployment"] == "server"
                    && line["source"] == "config"
                    && line["setting"] == "yes"
                    && line["dmi_fields"].is_u64()
            })
        },
    )
    .await;
    wait_for("上限の変更がログに出る", || async {
        行を探す(&state, "file_view_limit_changed")
            .iter()
            .any(|line| {
                line["from"] == 3 * 1024 * 1024
                    && line["to"] == 10 * 1024 * 1024
                    && line["deployment"] == "server"
                    && line["reset"] == false
            })
    })
    .await;
}

/// サーバモードの実行ファイルで `settings set file_view_max_bytes` を叩くと、当たる警告が
/// **保存の後で標準エラーに**出る（ファイル閲覧の上限 設計§8-2、テスト計画 フェーズ5
/// 「警告に当たる値を入れたら、保存の後で標準エラーに警告を出す」）。
///
/// **`--yes` を付けずに通ること**が、そのまま「確認を求めない」の確かめになる。
#[tokio::test]
async fn サーバモードのcliは上限を上げると警告を標準エラーに出し_下げると出さない() {
    let (pair, _token) =
        Pair::start_server_only_with("cli-warn", "metered_cloud = \"yes\"\n").await;
    let config_path = pair.dir.join("config.toml");

    // 管理者（`setup_admin` が同名のアカウントを管理者にしている）の CLI 用の札
    let issued = Command::new(testkit::binary_path("agentdashboard"))
        .arg("--config")
        .arg(&config_path)
        .arg("pair-token")
        .arg("--account")
        .arg(ACCOUNT)
        .arg("--kind")
        .arg("cli")
        .output()
        .expect("札を発行できること");
    assert!(
        issued.status.success(),
        "発行に失敗しました: {}",
        String::from_utf8_lossy(&issued.stderr)
    );
    let token = String::from_utf8_lossy(&issued.stdout).trim().to_string();
    assert!(token.starts_with("adp_"), "実際: {token}");

    let server_url = format!("http://{}", pair.addr);
    let settings_set = |value: &str| {
        Command::new(testkit::binary_path("agentdashboard"))
            .arg("--server")
            .arg(&server_url)
            .arg("--token")
            .arg(&token)
            .arg("settings")
            .arg("set")
            .arg("file_view_max_bytes")
            .arg(value)
            .output()
            .expect("CLI を実行できること")
    };
    let max_bytes = || async {
        let (status, body) = pair.get("/api/settings").await.expect("設定を読めること");
        assert_eq!(status, 200, "{body}");
        let view: serde_json::Value = serde_json::from_str(&body).expect("JSON であること");
        view["file_view"]["max_bytes"].as_u64().expect("上限の数")
    };

    // 上げる：3 MB → 10 MB。サーバ→クラウドの順に1回ずつ
    let raised = settings_set("10MB");
    let stderr = String::from_utf8_lossy(&raised.stderr).into_owned();
    let stdout = String::from_utf8_lossy(&raised.stdout).into_owned();
    assert!(raised.status.success(), "変えられない: {stderr}");
    assert!(
        stdout.contains("file_view_max_bytes を変えました"),
        "標準出力: {stdout}"
    );
    let via_server = stderr.find("警告：サーバを介す");
    let cloud = stderr.find("警告：このサーバは");
    assert!(
        via_server.is_some() && cloud.is_some() && via_server < cloud,
        "サーバ→クラウドの順に警告が出ていない: {stderr}"
    );
    assert_eq!(stderr.matches("警告：").count(), 2, "{stderr}");
    assert!(
        stderr.contains("（設定ファイル）"),
        "判定の出どころ: {stderr}"
    );
    assert!(
        !stdout.contains("警告："),
        "警告は標準出力に混ぜない: {stdout}"
    );
    assert_eq!(max_bytes().await, 10 * 1024 * 1024);

    // 下げる：10 MB → 5 MB。警告は出ない
    let lowered = settings_set("5MB");
    let stderr = String::from_utf8_lossy(&lowered.stderr).into_owned();
    assert!(lowered.status.success(), "変えられない: {stderr}");
    assert_eq!(stderr.matches("警告：").count(), 0, "{stderr}");
    assert_eq!(max_bytes().await, 5 * 1024 * 1024);

    // 選択肢に無い値は送る前に断る（引数の誤り＝終了コード 2）。サーバの値は動かない
    let refused = settings_set("2MB");
    let stderr = String::from_utf8_lossy(&refused.stderr).into_owned();
    assert_eq!(refused.status.code(), Some(2), "{stderr}");
    assert!(stderr.contains("次のどれか"), "{stderr}");
    assert_eq!(max_bytes().await, 5 * 1024 * 1024);
}

/// `<state_dir>/logs/` の全行のうち、`kind` が合うもの。
fn 行を探す(state_dir: &Path, kind: &str) -> Vec<serde_json::Value> {
    let mut found = Vec::new();
    let Ok(entries) = std::fs::read_dir(state_dir.join("logs")) else {
        return found;
    };
    for entry in entries.flatten() {
        let Ok(text) = std::fs::read_to_string(entry.path()) else {
            continue;
        };
        for line in text.lines().filter(|line| !line.trim().is_empty()) {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(line)
                && value["kind"] == kind
            {
                found.push(value);
            }
        }
    }
    found
}

/// `<state_dir>/logs/` にあるファイル名。
fn ログの顔ぶれ(state_dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(state_dir.join("logs"))
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .filter(|name| name.ends_with(".jsonl"))
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

/// `<state_dir>/logs/` の全行から、ある欄に現れた値の顔ぶれ（重複なし）。
fn 欄の顔ぶれ(state_dir: &Path, field: &str) -> Vec<String> {
    let mut values: Vec<String> = Vec::new();
    let Ok(entries) = std::fs::read_dir(state_dir.join("logs")) else {
        return values;
    };
    for entry in entries.flatten() {
        let Ok(text) = std::fs::read_to_string(entry.path()) else {
            continue;
        };
        for line in text.lines().filter(|line| !line.trim().is_empty()) {
            let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
                continue;
            };
            if let Some(found) = value.get(field).and_then(serde_json::Value::as_str)
                && !values.iter().any(|seen| seen == found)
            {
                values.push(found.to_string());
            }
        }
    }
    values.sort();
    values
}

/// 条件が満たされるまで待つ。
///
/// `Pair` のメソッドにしていないのは、**待つ間ずっと `Pair` を借りたままにしない**ため。
/// 途中でセッションホストを畳む（`&mut`）テストがあるので、借りる範囲は短いほうがよい。
async fn wait_for<F, Fut>(what: &str, mut check: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    loop {
        if check().await {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "{TIMEOUT:?} 以内に「{what}」になりませんでした"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// セッションホストを1つ起こす。**本物の claude は起こさない**（E2E と同じ差し替え口）。
fn spawn_agent(config: &Path) -> Child {
    Command::new(testkit::binary_path("agentdashboard-agent"))
        .arg("--config")
        .arg(config)
        .env(
            session_host_core::session::lifecycle::CLAUDE_BIN_ENV,
            common::fake_claude(),
        )
        .env(
            session_host_core::parser::PARSER_BIN_ENV,
            common::parser_program(),
        )
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("セッションホストを起動できること")
}

#[tokio::test]
async fn cli用の札はpair_tokenで発行でき平文は一度だけ出る() {
    // CLI設計§5-5。`pair-token` は DB を直に触る発行の道——**まだ誰もログインできない
    // 段階でも使える**のが存在理由なので、サーバを起こさずに叩けることまで含めて型
    let dir = std::env::temp_dir().join(format!(
        "agentdashboard-2p-pair-cli-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(dir.join("state")).expect("作業ディレクトリを作れること");
    let config_path = dir.join("config.toml");
    std::fs::write(
        &config_path,
        format!(
            "state_dir = \"{state}\"\ndatabase_url = \"sqlite://{db}\"\n",
            state = dir.join("state").display(),
            db = dir.join("dashboard.db").display(),
        ),
    )
    .expect("設定を書けること");

    let issued = Command::new(testkit::binary_path("agentdashboard"))
        .arg("--config")
        .arg(&config_path)
        .arg("pair-token")
        .arg("--account")
        .arg(ACCOUNT)
        .arg("--label")
        .arg("開発エージェント")
        .arg("--kind")
        .arg("cli")
        .output()
        .expect("発行を実行できること");
    assert!(
        issued.status.success(),
        "発行に失敗しました: {}",
        String::from_utf8_lossy(&issued.stderr)
    );

    // **平文は標準出力の1行だけ**（案内は標準エラー。パイプでそのまま次へ渡せる形）
    let stdout = String::from_utf8_lossy(&issued.stdout).into_owned();
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(lines.len(), 1, "平文以外が混ざっている: {stdout:?}");
    let token = lines[0].trim().to_string();
    assert!(token.starts_with("adp_"), "実際: {token}");
    let stderr = String::from_utf8_lossy(&issued.stderr).into_owned();
    assert!(stderr.contains("一度きり"), "実際: {stderr}");
    assert!(
        !stderr.contains(&token),
        "平文が標準エラーにも出ている（一度だけの約束が破れる）"
    );

    // DB に残るのは kind つきのハッシュ行だけ（平文はどこにも残らない）
    {
        use sea_orm::{ColumnTrait as _, EntityTrait as _, QueryFilter as _};
        let db =
            server_core::db::connect(&format!("sqlite://{}", dir.join("dashboard.db").display()))
                .await
                .expect("発行先の DB へ繋げること");
        let row = server_core::db::entity::pairing_tokens::Entity::find()
            .filter(
                server_core::db::entity::pairing_tokens::Column::TokenHash
                    .eq(server_core::db::pairing::token_hash(&token)),
            )
            .one(&db)
            .await
            .expect("読めること")
            .expect("発行した行があること");
        assert_eq!(row.kind, "cli", "用途が刻まれること");
        assert_eq!(row.label, "開発エージェント");
    }

    // 知らない用途は発行前に断られる（DB に行を作らない）
    let refused = Command::new(testkit::binary_path("agentdashboard"))
        .arg("--config")
        .arg(&config_path)
        .arg("pair-token")
        .arg("--kind")
        .arg("detarame")
        .output()
        .expect("実行できること");
    assert!(
        !refused.status.success(),
        "知らない用途で発行できてしまいました"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn 起動を待つ間の指示はpc側でも届いた順に送る() {
    let pair = Pair::start("order").await;
    let mut browser = pair.browser().await;
    let cwd = pair.dir.join("box");
    std::fs::create_dir_all(&cwd).expect("作業ディレクトリを作れること");
    std::fs::write(
        cwd.join(testkit::fake_claude::INPUT_BOX_MARKER_FILE),
        "boot=2000",
    )
    .expect("指定を書けること");
    browser
        .send(&ClientMessage::Spawn {
            cwd: cwd.to_string_lossy().into_owned(),
            permission_mode: None,
            agent_id: None,
        })
        .await;
    let message = browser
        .wait_for("カードができる", |message| {
            matches!(message, ServerMessage::SessionUpsert { .. })
        })
        .await;
    let ServerMessage::SessionUpsert { session } = message else {
        unreachable!()
    };

    for text in ["一つ目の指示", "二つ目の指示"] {
        browser
            .send(&ClientMessage::SendInput {
                card_id: session.card_id,
                text: text.to_string(),
                attachments: Vec::new(),
                attachments_at: Vec::new(),
                op: None,
            })
            .await;
    }

    let log = cwd.join(testkit::fake_claude::INPUT_BOX_LOG_FILE);
    let received = || {
        std::fs::read_to_string(&log)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| line.strip_prefix("[fake-claude] received: "))
            .map(str::to_string)
            .collect::<Vec<_>>()
    };
    wait_for("2つとも届く", || async { received().len() >= 2 }).await;
    assert_eq!(received(), ["一つ目の指示", "二つ目の指示"]);
}
