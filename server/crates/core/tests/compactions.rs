#![allow(non_snake_case)]

mod common;

use agentdashboard_core::client;
use agentdashboard_core::compactions_api::{self, CompactionsApiState};
use agentdashboard_core::config::Config;
use common::TestServer;
use protocol::CardId;
use server_core::auth::Identity;
use session_host_core::compactions::{CompactionCounts, CompactionTally};
use session_host_core::offsets::OffsetStore;
use std::io::Write as _;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).ok();
    }
}

fn work_dir(name: &str) -> Scratch {
    let dir = std::env::temp_dir().join(format!(
        "agentdashboard-compactions-{}-{name}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("作業ディレクトリを作れること");
    Scratch(dir)
}

fn config_for(dir: &Path) -> Config {
    Config {
        state_dir: Some(dir.join("state")),
        claude_settings_path: Some(dir.join("claude-settings.json")),
        database_url: Some(format!("sqlite://{}", dir.join("dashboard.db").display())),
        ..Config::default()
    }
}

fn boundary(trigger: Option<&str>) -> String {
    let mut line = serde_json::json!({
        "type": "system",
        "subtype": "compact_boundary",
        "uuid": uuid::Uuid::new_v4().to_string(),
        "content": "Conversation compacted",
    });
    if let Some(trigger) = trigger {
        line["compactMetadata"] = serde_json::json!({ "trigger": trigger, "preTokens": 1000 });
    }
    line.to_string()
}

fn user(text: &str) -> String {
    serde_json::json!({
        "type": "user",
        "uuid": uuid::Uuid::new_v4().to_string(),
        "timestamp": "2026-12-06T00:00:00.000Z",
        "message": { "role": "user", "content": text },
    })
    .to_string()
}

fn append(path: &Path, lines: &[String]) {
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .expect("トランスクリプトへ書けること");
    for line in lines {
        writeln!(file, "{line}").expect("行を書けること");
    }
}

async fn tell_transcript(server: &TestServer, token: &str, transcript: &Path) {
    let payload = serde_json::json!({
        "session_id": "11111111-2222-3333-4444-555555555555",
        "transcript_path": transcript.to_string_lossy(),
        "hook_event_name": "SessionStart",
    });
    let status = server
        .post_hook(token, "SessionStart", &payload.to_string())
        .await;
    assert_eq!(status, 204, "フックが受理されること");
}

fn counts_of(body: &str) -> CompactionCounts {
    serde_json::from_str(body).unwrap_or_else(|err| panic!("数の形でない（{err}）: {body}"))
}

fn path_of(card_id: CardId) -> String {
    format!("/api/sessions/{card_id}/compactions")
}

fn identity(account_id: uuid::Uuid) -> Identity {
    Identity {
        account_id,
        name: "試験".to_string(),
        is_admin: false,
        from_loopback: true,
        token_id: None,
    }
}

async fn serve_as(state: CompactionsApiState, account_id: uuid::Uuid) -> SocketAddr {
    let router = compactions_api::routes(state).layer(axum::Extension(identity(account_id)));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.ok();
    });
    addr
}

async fn get(addr: SocketAddr, path: &str) -> (u16, String) {
    let path = path.to_string();
    let response =
        tokio::task::spawn_blocking(move || testkit::request(addr, "GET", &path, None, None))
            .await
            .expect("HTTPスレッドが落ちないこと")
            .expect("応答を読めること");
    (response.status, response.body)
}

#[tokio::test]
async fn 自動と手動を分けて数え追記にも追いつく() {
    let scratch = work_dir("ok");
    let dir = scratch.0.as_path();
    let server = TestServer::start_with(config_for(dir)).await;
    let session = server
        .manager
        .spawn(&dir.to_string_lossy())
        .expect("セッションを起動できること");
    let transcript = dir.join("session.jsonl");
    tell_transcript(&server, session.token(), &transcript).await;
    server
        .wait_for_listed("1枚出る", |listed| listed.len() == 1)
        .await;

    append(
        &transcript,
        &[
            user("compact_boundary という語を含む発言"),
            boundary(Some("auto")),
            user("つづき"),
            boundary(Some("manual")),
            boundary(Some("auto")),
            boundary(None),
        ],
    );
    let (status, body) = server.get(&path_of(session.card_id)).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).expect("JSON であること"),
        serde_json::json!({ "auto": 2, "manual": 1, "other": 1 })
    );

    append(&transcript, &[boundary(Some("manual"))]);
    let (status, body) = server.get(&path_of(session.card_id)).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        counts_of(&body),
        CompactionCounts {
            auto: 2,
            manual: 2,
            other: 1,
        }
    );

    let card = session.card_id.to_string();
    let (counts, raw) = client::compactions(&client_target(&server), &card[..8])
        .await
        .expect("CLI の口からも引けること");
    assert_eq!(counts.manual, 2);
    assert!(
        raw.contains("\"auto\""),
        "生の本文はサーバの応答そのもの: {raw}"
    );

    session.kill();
}

fn client_target(server: &TestServer) -> client::Target {
    client::Target::from_url(&format!("http://{}", server.addr)).expect("接続先を作れること")
}

#[tokio::test]
async fn 場所が分からないカードと無いカードは404() {
    let scratch = work_dir("unknown");
    let dir = scratch.0.as_path();
    let server = TestServer::start_with(config_for(dir)).await;
    let session = server
        .manager
        .spawn(&dir.to_string_lossy())
        .expect("セッションを起動できること");
    server
        .wait_for_listed("1枚出る", |listed| listed.len() == 1)
        .await;

    let (status, body) = server.get(&path_of(session.card_id)).await;
    assert_eq!(
        status, 404,
        "場所を名乗っていないなら 0 回と答えない: {body}"
    );
    assert!(
        body.contains("場所"),
        "カードが無いのではなく場所が分からない: {body}"
    );

    let (status, body) = server.get(&path_of(CardId::new())).await;
    assert_eq!(status, 404, "無いカード");
    assert!(
        !body.contains("場所"),
        "無いカードは場所の話にしない: {body}"
    );

    let (status, _) = server.get("/api/sessions/カードでない/compactions").await;
    assert_eq!(status, 400, "カードIDの形でない");

    let transcript = dir.join("まだ無い.jsonl");
    tell_transcript(&server, session.token(), &transcript).await;
    let (status, body) = server.get(&path_of(session.card_id)).await;
    assert_eq!(
        status, 404,
        "場所が分かってもファイルが無ければ 404: {body}"
    );
    assert!(body.contains("ファイル"), "{body}");

    append(&transcript, &[boundary(Some("auto"))]);
    let (status, body) = server.get(&path_of(session.card_id)).await;
    assert_eq!(status, 200, "ファイルができたら数えられる: {body}");
    assert_eq!(counts_of(&body).auto, 1);

    session.kill();
}

#[tokio::test]
async fn ほかのアカウントのカードは無いカードと同じ404() {
    let scratch = work_dir("tenant");
    let dir = scratch.0.as_path();
    let server = TestServer::start_with(config_for(dir)).await;
    let session = server
        .manager
        .spawn(&dir.to_string_lossy())
        .expect("セッションを起動できること");
    let transcript = dir.join("session.jsonl");
    tell_transcript(&server, session.token(), &transcript).await;
    append(&transcript, &[boundary(Some("auto"))]);
    server
        .wait_for_listed("1枚出る", |listed| listed.len() == 1)
        .await;

    let state = || {
        CompactionsApiState::local(
            Arc::clone(&server.registry),
            Arc::clone(&server.manager),
            None,
            CompactionTally::new(),
        )
    };
    let mine = serve_as(state(), server_core::db::LOCAL_ACCOUNT_ID).await;
    let (status, body) = get(mine, &path_of(session.card_id)).await;
    assert_eq!(status, 200, "持ち主には数が返る: {body}");

    let theirs = serve_as(state(), uuid::Uuid::new_v4()).await;
    let (other_status, other_body) = get(theirs, &path_of(session.card_id)).await;
    let (missing_status, missing_body) = get(theirs, &path_of(CardId::new())).await;
    assert_eq!(
        other_status, 404,
        "ほかのアカウントには見せない: {other_body}"
    );
    assert_eq!(
        (other_status, other_body),
        (missing_status, missing_body),
        "ほかのアカウントのカードと無いカードを言い分けない"
    );

    session.kill();
}

#[tokio::test]
async fn サーバモードは自分のカードでも501で無いカードは404() {
    let scratch = work_dir("remote");
    let dir = scratch.0.as_path();
    let server = TestServer::start_with(config_for(dir)).await;
    let session = server
        .manager
        .spawn(&dir.to_string_lossy())
        .expect("セッションを起動できること");
    let transcript = dir.join("session.jsonl");
    tell_transcript(&server, session.token(), &transcript).await;
    append(&transcript, &[boundary(Some("auto"))]);
    server
        .wait_for_listed("1枚出る", |listed| listed.len() == 1)
        .await;

    let state = || CompactionsApiState::server_mode(Arc::clone(&server.registry));
    let mine = serve_as(state(), server_core::db::LOCAL_ACCOUNT_ID).await;
    let (status, body) = get(mine, &path_of(session.card_id)).await;
    assert_eq!(status, 501, "別の PC の記録は読めない: {body}");
    let (status, _) = get(mine, &path_of(CardId::new())).await;
    assert_eq!(status, 404, "無いカードは 501 より先に 404");

    let theirs = serve_as(state(), uuid::Uuid::new_v4()).await;
    let (status, _) = get(theirs, &path_of(session.card_id)).await;
    assert_eq!(status, 404, "ほかのアカウントのカードは 501 ではなく 404");

    session.kill();
}

#[tokio::test]
async fn 起こし直した後も控えた場所から数えられる() {
    let scratch = work_dir("restart");
    let dir = scratch.0.as_path();
    let config = config_for(dir);
    let transcript = dir.join("session.jsonl");

    let session = {
        let server = TestServer::start_with_parser(config.clone()).await;
        let session = server
            .manager
            .spawn(&dir.to_string_lossy())
            .expect("セッションを起動できること");
        tell_transcript(&server, session.token(), &transcript).await;
        append(
            &transcript,
            &[user("はじめ"), boundary(Some("auto")), user("つづき")],
        );
        server
            .wait_for_transcript(session.card_id, "2件以上", |nodes| nodes.len() >= 2)
            .await;
        let state_dir = config.state_dir.clone().expect("置き場所があること");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let saved = OffsetStore::open(state_dir.clone()).transcript_path(session.card_id);
            if saved.as_deref() == Some(transcript.to_string_lossy().as_ref()) {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "読み位置の控えに場所が書かれない: {saved:?}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        session
    };
    let card_id = session.card_id;
    tokio::time::sleep(Duration::from_millis(200)).await;

    let server = TestServer::start_with(config).await;
    assert!(
        server.manager.get(card_id).is_none(),
        "起こし直した後は実体が居ない（フックの場所も無い）"
    );
    server
        .wait_for_listed("前回のカードが戻る", |listed| {
            listed.iter().any(|meta| meta.card_id == card_id)
        })
        .await;

    let (status, body) = server.get(&path_of(card_id)).await;
    assert_eq!(status, 200, "控えた場所から数えられること: {body}");
    assert_eq!(
        counts_of(&body),
        CompactionCounts {
            auto: 1,
            manual: 0,
            other: 0,
        }
    );

    session.kill();
}

#[test]
fn 本番の組み立ても読み位置の控えを口へ渡している() {
    let lib = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/lib.rs");
    let text = std::fs::read_to_string(&lib).expect("lib.rs が読めること");
    let serve = text
        .find("pub async fn serve(")
        .map(|at| &text[at..])
        .expect("serve があること");
    let end = serve.find("\n}\n").unwrap_or(serve.len());
    assert!(
        serve[..end].contains(".with_offsets("),
        "serve() が LocalServer へ読み位置の控えを渡していない。起こし直した後のカードの圧縮の回数が 404 になる"
    );
}
