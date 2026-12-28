//! 書き込みがディスクで詰まっている間も、読むだけの口は返ることを、**本物の実行ファイルを
//! 起こして**確かめる。
//!
//! 読むだけの接続を分ける組み立ては `serve` の中にある。渡し忘れても型では気づけない
//! （1本の接続はそのまま「書く側＝読む側」として受け取れる）ので、起こした実物を HTTP で叩く。

#![allow(non_snake_case)]

use sea_orm::{ConnectionTrait as _, Database};
use std::{
    net::SocketAddr,
    path::PathBuf,
    process::{Child, Stdio},
    time::{Duration, Instant},
};

/// 起動を待つ上限。
const STARTUP: Duration = Duration::from_secs(30);

/// 読むだけの口が全部返るまでに許す時間。
const DEADLINE: Duration = Duration::from_secs(2);

/// 書く口の要求が、サーバの中で書く順番を待ち始めるまで置く時間。
///
/// SQLite が鍵を待つのは5秒なので、ここと [`DEADLINE`] を足しても届かない長さにしてある。
const SETTLE: Duration = Duration::from_millis(500);

struct Server {
    dir: PathBuf,
    addr: SocketAddr,
    child: Child,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Server {
    async fn start() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "agentdashboard-stalled-write-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(dir.join("state")).expect("作業ディレクトリを作れること");
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .expect("空きポートを取れること")
            .local_addr()
            .expect("番号を読めること")
            .port();
        let config = dir.join("config.toml");
        std::fs::write(
            &config,
            format!(
                "port = {port}\n\
                 state_dir = \"{state}\"\n\
                 database_url = \"sqlite://{db}\"\n\
                 claude_settings_path = \"{settings}\"\n\
                 selfheal_enabled = false\n",
                state = dir.join("state").display(),
                db = dir.join("dashboard.db").display(),
                settings = dir.join("claude-settings.json").display(),
            ),
        )
        .expect("設定を書けること");

        let log = std::fs::File::create(dir.join("server.log")).expect("ログを作れること");
        let child = testkit::binary_command("agentdashboard")
            .arg("--config")
            .arg(&config)
            .env("HOME", &dir)
            .env(
                session_host_core::session::lifecycle::CLAUDE_BIN_ENV,
                testkit::fake_claude::path(),
            )
            .stdout(Stdio::null())
            .stderr(log)
            .spawn()
            .expect("起こせること");
        let server = Self {
            addr: SocketAddr::from(([127, 0, 0, 1], port)),
            dir,
            child,
        };

        let started = Instant::now();
        loop {
            let addr = server.addr;
            let answered = tokio::task::spawn_blocking(move || {
                testkit::request(addr, "GET", "/api/me", None, None)
                    .is_ok_and(|response| response.status == 200)
            })
            .await
            .expect("HTTPスレッドが落ちないこと");
            if answered {
                return server;
            }
            assert!(
                started.elapsed() < STARTUP,
                "サーバが起きません:\n{}",
                std::fs::read_to_string(server.dir.join("server.log")).unwrap_or_default()
            );
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    fn request(
        &self,
        method: &'static str,
        path: &'static str,
        body: Option<&'static str>,
    ) -> tokio::task::JoinHandle<(u16, String)> {
        let addr = self.addr;
        tokio::task::spawn_blocking(move || {
            let response =
                testkit::request(addr, method, path, body, None).expect("応答を読めること");
            (response.status, response.body)
        })
    }
}

#[tokio::test]
async fn 書き込みが詰まっている間でも画面の読み込みは返る() {
    let server = Server::start().await;

    // 別の接続で同じファイルの書く鍵を握る。サーバの書き込みは、離すまで待たされる
    let holder = Database::connect(format!(
        "sqlite://{}",
        server.dir.join("dashboard.db").display()
    ))
    .await
    .expect("同じ DB へ繋げること");
    holder
        .execute_unprepared("BEGIN IMMEDIATE")
        .await
        .expect("書く鍵を握れること");

    let put = server.request(
        "PUT",
        "/api/settings",
        Some(r#"{"project_autostart_session":false}"#),
    );
    tokio::time::sleep(SETTLE).await;

    let started = Instant::now();
    for path in [
        "/api/settings",
        "/api/projects",
        "/api/project-groups",
        "/api/notices",
    ] {
        let left = DEADLINE.saturating_sub(started.elapsed());
        let (status, body) = tokio::time::timeout(left, server.request("GET", path, None))
            .await
            .unwrap_or_else(|_| panic!("★書く口を待たせている間に GET {path} が返らない"))
            .expect("HTTPスレッドが落ちないこと");
        assert_eq!(status, 200, "GET {path}: {body}");
    }
    assert!(
        !put.is_finished(),
        "書く口が待たされていない（詰まった状態を作れていない）"
    );

    holder
        .execute_unprepared("ROLLBACK")
        .await
        .expect("鍵を離せること");
    let (status, body) = put.await.expect("HTTPスレッドが落ちないこと");
    assert_eq!(status, 200, "鍵を離した後の PUT: {body}");
}
