//! 追加した PJT 枠の増減（テスト計画 フェーズ3「枠の増減」「縮退」）。
//!
//! # なぜ REST まで通して見るのか
//!
//! `server-core/tests/db.rs` が確かめているのは**記録の決まり**（二重に入らない・
//! 持ち主で絞る・作り直し）で、ここが確かめるのは**口を叩いたときに何が起きるか**である。
//! 設計§11 の「書けてから配る」は、記録層だけを見ていても、口だけを見ていても分からない。
//!
//! # 配られたかどうかは記録層の知らせで見る
//!
//! ブラウザの役をするより、`registry` の知らせを直に受けるほうが確かめたいことに近い。
//! WebSocket を張ると「届いたか」に接続の都合が混ざる（テスト計画 フェーズ4 の担当）。

#![allow(non_snake_case)]

mod common;

use protocol::ws::ServerMessage;
use sea_orm::{ActiveValue::Set, EntityTrait as _};
use server_core::db;
use std::time::Duration;

fn config_for(label: &str) -> agentdashboard_core::config::Config {
    let dir = std::env::temp_dir().join(format!(
        "agentdashboard-projects-{label}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("一時ディレクトリを作れること");

    agentdashboard_core::config::Config {
        state_dir: Some(dir.clone()),
        claude_settings_path: Some(dir.join("claude-settings.json")),
        database_url: Some(format!("sqlite://{}", dir.join("dashboard.db").display())),
        ..agentdashboard_core::config::Config::default()
    }
}

/// 枠の知らせだけを待つ。ほかの知らせ（カードの上下）は読み飛ばす。
async fn wait_for_project_event(
    events: &mut tokio::sync::broadcast::Receiver<server_core::registry::AccountEvent>,
    what: &str,
) -> ServerMessage {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!left.is_zero(), "{what} が配られない");
        match tokio::time::timeout(left, events.recv()).await {
            Ok(Ok(event)) => match event.message {
                message @ (ServerMessage::ProjectUpsert { .. }
                | ServerMessage::ProjectRemoved { .. }) => return message,
                _ => continue,
            },
            Ok(Err(err)) => panic!("{what} を待てない: {err}"),
            Err(_) => panic!("{what} が配られない"),
        }
    }
}

/// 枠の知らせが**来ないこと**を確かめる。
async fn expect_no_project_event(
    events: &mut tokio::sync::broadcast::Receiver<server_core::registry::AccountEvent>,
    what: &str,
) {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(300);
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        if left.is_zero() {
            return;
        }
        match tokio::time::timeout(left, events.recv()).await {
            Ok(Ok(event)) => {
                if matches!(
                    event.message,
                    ServerMessage::ProjectUpsert { .. } | ServerMessage::ProjectRemoved { .. }
                ) {
                    panic!("{what}: 書けていないのに配られた");
                }
            }
            // 何も来ないまま時間切れ＝期待どおり
            Ok(Err(_)) | Err(_) => return,
        }
    }
}

fn paths_of(body: &str) -> Vec<String> {
    serde_json::from_str::<Vec<serde_json::Value>>(body)
        .expect("枠の一覧を読めること")
        .into_iter()
        .map(|row| row["path"].as_str().expect("path があること").to_string())
        .collect()
}

#[tokio::test]
async fn 枠を足すと記録に残り知らせが配られる() {
    let server = common::TestServer::start_with(config_for("add")).await;
    let mut events = server.registry.subscribe_events();

    let (status, body) = server
        .request(
            "POST",
            "/api/projects",
            Some(r#"{"host":"local","path":"/home/example/dev/app"}"#),
        )
        .await;
    assert_eq!(status, 200, "{body}");

    let added: serde_json::Value = serde_json::from_str(&body).expect("応答を読めること");
    assert_eq!(added["project"]["host"], "local");
    assert_eq!(added["project"]["path"], "/home/example/dev/app");
    // 設定を切っているあいだは起こさない（既定 OFF。設計§12）
    assert_eq!(added["spawned"], false);
    assert!(
        added.get("spawn_error").is_none(),
        "起こそうとしていないのに理由が付いている: {body}"
    );

    match wait_for_project_event(&mut events, "枠が増えたこと").await {
        ServerMessage::ProjectUpsert { project } => {
            assert_eq!(project.path, "/home/example/dev/app");
            assert_eq!(project.host, "local");
        }
        other => panic!("別の知らせが来た: {other:?}"),
    }

    let (status, body) = server.get("/api/projects").await;
    assert_eq!(status, 200);
    assert_eq!(paths_of(&body), vec!["/home/example/dev/app".to_string()]);

    // 二度押しても増えない（記録層のユニーク索引が効いている）
    let (status, _) = server
        .request(
            "POST",
            "/api/projects",
            Some(r#"{"host":"local","path":"/home/example/dev/app"}"#),
        )
        .await;
    assert_eq!(status, 200);
    let (_, body) = server.get("/api/projects").await;
    assert_eq!(paths_of(&body).len(), 1, "二度押しで増えた");
}

#[tokio::test]
async fn 枠を消すと記録から消え知らせが配られる() {
    let server = common::TestServer::start_with(config_for("remove")).await;

    let (_, body) = server
        .request(
            "POST",
            "/api/projects",
            Some(r#"{"host":"local","path":"/home/example/dev/app"}"#),
        )
        .await;
    let added: serde_json::Value = serde_json::from_str(&body).expect("応答を読めること");
    let id = added["project"]["id"].as_str().expect("id があること");

    let mut events = server.registry.subscribe_events();
    let (status, body) = server
        .request("DELETE", &format!("/api/projects/{id}"), None)
        .await;
    assert_eq!(status, 204, "{body}");

    match wait_for_project_event(&mut events, "枠が消えたこと").await {
        ServerMessage::ProjectRemoved { project_id } => {
            assert_eq!(project_id.to_string(), id);
        }
        other => panic!("別の知らせが来た: {other:?}"),
    }

    let (_, body) = server.get("/api/projects").await;
    assert!(paths_of(&body).is_empty(), "消えていない: {body}");
}

#[tokio::test]
async fn セッションが居る枠は消せない() {
    // 走っている作業を巻き添えにしないため（設計§13）。押せない理由も返す
    let server = common::TestServer::start_with(config_for("busy")).await;
    let (_session, _watcher) = common::start_session(&server.manager).await;

    let project = server
        .wait_for_listed("1枚が載ること", |listed| listed.len() == 1)
        .await
        .first()
        .expect("カードが1枚")
        .project
        .0
        .clone();

    let (_, body) = server
        .request(
            "POST",
            "/api/projects",
            Some(&serde_json::json!({ "host": "local", "path": project }).to_string()),
        )
        .await;
    let added: serde_json::Value = serde_json::from_str(&body).expect("応答を読めること");
    let id = added["project"]["id"].as_str().expect("id があること");

    let mut events = server.registry.subscribe_events();
    let (status, body) = server
        .request("DELETE", &format!("/api/projects/{id}"), None)
        .await;
    assert_eq!(status, 409, "セッションが居るのに消せた: {body}");
    assert!(
        body.contains("セッション"),
        "押せない理由が伝わらない: {body}"
    );
    expect_no_project_event(&mut events, "断られた削除").await;

    let (_, body) = server.get("/api/projects").await;
    assert_eq!(paths_of(&body).len(), 1, "断ったのに消えている");
}

#[tokio::test]
async fn 書けなかったものは配らない() {
    // 配ってから書くと、画面には出ているのに読み込み直すと消える——嘘をつくことになる。
    // ここでは「断られた要求」で確かめる：**記録が動いていないなら知らせも出ない**
    let server = common::TestServer::start_with(config_for("silent")).await;
    let mut events = server.registry.subscribe_events();

    // ① 知らない PC（他人の PC と同じ言葉で断る）
    let (status, _) = server
        .request(
            "POST",
            "/api/projects",
            Some(r#"{"host":"これはUUIDではない","path":"/x"}"#),
        )
        .await;
    assert_eq!(status, 404);

    // ② 登録されていない PC
    let (status, _) = server
        .request(
            "POST",
            "/api/projects",
            Some(&serde_json::json!({ "host": uuid::Uuid::new_v4(), "path": "/x" }).to_string()),
        )
        .await;
    assert_eq!(status, 404);

    // ③ 無い枠を消す
    let (status, _) = server
        .request(
            "DELETE",
            &format!("/api/projects/{}", uuid::Uuid::new_v4()),
            None,
        )
        .await;
    assert_eq!(status, 404);

    expect_no_project_event(&mut events, "断られた3つ").await;
    let (_, body) = server.get("/api/projects").await;
    assert!(paths_of(&body).is_empty(), "断ったのに増えている: {body}");
}

#[tokio::test]
async fn サーバを起こし直しても枠は残る() {
    // 要件「追加された PJT 枠はアプリを落として再起動しても保たれる」
    let config = config_for("persist");

    {
        let server = common::TestServer::start_with(config.clone()).await;
        let (status, _) = server
            .request(
                "POST",
                "/api/projects",
                Some(r#"{"host":"local","path":"/home/example/dev/app"}"#),
            )
            .await;
        assert_eq!(status, 200);
    }

    let server = common::TestServer::start_with(config).await;
    let (status, body) = server.get("/api/projects").await;
    assert_eq!(status, 200);
    assert_eq!(
        paths_of(&body),
        vec!["/home/example/dev/app".to_string()],
        "起こし直したら消えた"
    );
}

#[tokio::test]
async fn 繋がっていないpcの枠も足せて一覧に出る() {
    // 設計§17「枠そのものは必ず出す」。**帰属は記録で見る**ので、電源を切っている PC の
    // 枠も足せる——接続で判定すると、寝ている PC の枠を作れなくなる
    let server = common::TestServer::start_with(config_for("offline")).await;

    let agent = uuid::Uuid::new_v4();
    db::entity::agents::Entity::insert(db::entity::agents::ActiveModel {
        id: Set(agent),
        account_id: Set(db::LOCAL_ACCOUNT_ID),
        name: Set("寝ているノート".to_string()),
        created_at: Set(1),
        last_seen_at: Set(None),
        model_table: Set(None),
        capabilities: Set(None),
    })
    .exec(server.registry.db())
    .await
    .expect("PC を登録できること");

    let (status, body) = server
        .request(
            "POST",
            "/api/projects",
            Some(
                &serde_json::json!({ "host": agent, "path": "/home/example/dev/app" }).to_string(),
            ),
        )
        .await;
    assert_eq!(status, 200, "繋がっていない PC の枠を作れない: {body}");

    let (_, body) = server.get("/api/projects").await;
    let rows: Vec<serde_json::Value> = serde_json::from_str(&body).expect("読めること");
    assert_eq!(rows.len(), 1);
    // 画面はこの `host` をそのまま REST のパスへ載せる
    assert_eq!(rows[0]["host"], agent.to_string());
}

/// 設定が ON なら、枠を足したその場でセッションが**1本だけ**起きること（設計§12）。
///
/// **数を見るのが要点。** 「起きたこと」だけを見ると、2本起こしていても通ってしまう。
#[tokio::test]
async fn 設定がonなら追加と同時に1本だけ起きる() {
    let server = common::TestServer::start_with(config_for("autostart-on")).await;

    let (status, body) = server
        .put("/api/settings", r#"{"project_autostart_session":true}"#)
        .await;
    assert_eq!(status, 200, "{body}");

    let (status, body) = server
        .request(
            "POST",
            "/api/projects",
            Some(r#"{"host":"local","path":"/tmp"}"#),
        )
        .await;
    assert_eq!(status, 200, "{body}");

    let added: serde_json::Value = serde_json::from_str(&body).expect("応答を読めること");
    assert_eq!(
        added["spawned"], true,
        "起こしたことが応答に載らない: {body}"
    );
    assert!(
        added.get("spawn_error").is_none(),
        "起きたのに理由が付いている: {body}"
    );

    let listed = server
        .wait_for_listed("1枚が載ること", |listed| !listed.is_empty())
        .await;
    assert_eq!(listed.len(), 1, "1本だけのはずが {} 本", listed.len());
    assert_eq!(listed[0].project.0, "/tmp");

    // 枠も残っていること（枠が先、セッションは後）
    let (_, body) = server.get("/api/projects").await;
    assert_eq!(paths_of(&body), vec!["/tmp".to_string()]);
}

/// 設定が OFF なら、枠だけが増えてセッションは起きないこと（設計§12）。
#[tokio::test]
async fn 設定がoffなら枠だけが増える() {
    let server = common::TestServer::start_with(config_for("autostart-off")).await;

    // 既定が OFF であることも一緒に見る（明示的に切らずに足す）
    let (status, body) = server
        .request(
            "POST",
            "/api/projects",
            Some(r#"{"host":"local","path":"/tmp"}"#),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap()["spawned"],
        false
    );

    // **「まだ起きていない」と「起きない」は待たないと区別できない。**
    // カードが載るのを待つ形にすると、載らないことを確かめようがない
    tokio::time::sleep(Duration::from_millis(600)).await;
    let (_, listed) = server.get("/api/sessions").await;
    assert_eq!(
        serde_json::from_str::<Vec<serde_json::Value>>(&listed)
            .expect("一覧を読めること")
            .len(),
        0,
        "切っているのに起きた: {listed}"
    );

    let (_, body) = server.get("/api/projects").await;
    assert_eq!(paths_of(&body), vec!["/tmp".to_string()]);
}

/// 起こせなくても枠は残り、**理由が応答に載る**こと（設計§26-1）。
///
/// 消してしまうと、PC が寝ているだけなのに「追加そのものが失敗した」ように見える。
#[tokio::test]
async fn 起こせなくても枠は残り理由が返る() {
    let server = common::TestServer::start_with(config_for("autostart-fail")).await;

    let (status, _) = server
        .put("/api/settings", r#"{"project_autostart_session":true}"#)
        .await;
    assert_eq!(status, 200);

    // 存在しないフォルダ＝起こせない。枠のほうは**パスの実在を見ない**ので足せる
    let (status, body) = server
        .request(
            "POST",
            "/api/projects",
            Some(r#"{"host":"local","path":"/存在しないはずのフォルダ"}"#),
        )
        .await;
    assert_eq!(status, 200, "起こせないだけで枠まで断られた: {body}");

    let added: serde_json::Value = serde_json::from_str(&body).expect("応答を読めること");
    assert_eq!(added["spawned"], false, "{body}");
    let reason = added["spawn_error"]
        .as_str()
        .unwrap_or_else(|| panic!("理由が載っていない: {body}"));
    assert!(!reason.is_empty(), "理由が空: {body}");

    let (_, body) = server.get("/api/projects").await;
    assert_eq!(
        paths_of(&body),
        vec!["/存在しないはずのフォルダ".to_string()],
        "起こせなかったせいで枠まで消えている"
    );
}

#[tokio::test]
async fn ハーネスとして足した枠は種類を返す() {
    let server = common::TestServer::start_with(config_for("kind-harness")).await;

    let (status, body) = server
        .request(
            "POST",
            "/api/projects",
            Some(r#"{"host":"local","path":"/home/example/.claude","kind":"harness"}"#),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let added: serde_json::Value = serde_json::from_str(&body).expect("応答を読めること");
    assert_eq!(added["project"]["kind"], "harness", "{body}");

    let (status, body) = server
        .request(
            "POST",
            "/api/projects",
            Some(r#"{"host":"local","path":"/home/example/dev/app"}"#),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let added: serde_json::Value = serde_json::from_str(&body).expect("応答を読めること");
    assert_eq!(
        added["project"]["kind"], "project",
        "種類を送らない追加は PJT のまま: {body}"
    );

    let (_, body) = server.get("/api/projects").await;
    let kinds: std::collections::BTreeMap<String, String> =
        serde_json::from_str::<Vec<serde_json::Value>>(&body)
            .expect("枠の一覧を読めること")
            .into_iter()
            .map(|row| {
                (
                    row["path"].as_str().expect("path があること").to_string(),
                    row["kind"].as_str().expect("kind があること").to_string(),
                )
            })
            .collect();
    assert_eq!(
        kinds,
        std::collections::BTreeMap::from([
            ("/home/example/.claude".to_string(), "harness".to_string()),
            ("/home/example/dev/app".to_string(), "project".to_string()),
        ])
    );
}

#[tokio::test]
async fn 設定フォルダは種類を省いた追加では動かない() {
    let server = common::TestServer::start_with(config_for("kind-guard")).await;

    // 設定フォルダとして足す
    let (status, body) = server
        .request(
            "POST",
            "/api/projects",
            Some(r#"{"host":"local","path":"/home/example/.claude","kind":"harness"}"#),
        )
        .await;
    assert_eq!(status, 200, "{body}");

    // 画面の PJT 追加（種類を省く）では動かない。**画面の一覧が未着でも記録で断る**
    let (status, body) = server
        .request(
            "POST",
            "/api/projects",
            Some(r#"{"host":"local","path":"/home/example/.claude"}"#),
        )
        .await;
    assert_eq!(status, 409, "{body}");
    assert!(body.contains("設定フォルダ"), "{body}");

    // 明示の種類（CLI の付け替え）は今までどおり通る
    let (status, body) = server
        .request(
            "POST",
            "/api/projects",
            Some(r#"{"host":"local","path":"/home/example/.claude","kind":"project"}"#),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let switched: serde_json::Value = serde_json::from_str(&body).expect("応答を読めること");
    assert_eq!(switched["project"]["kind"], "project", "{body}");
}

#[tokio::test]
async fn ハーネスの枠は設定がonでもセッションを起こさない() {
    let server = common::TestServer::start_with(config_for("kind-no-autostart")).await;

    let (status, body) = server
        .put("/api/settings", r#"{"project_autostart_session":true}"#)
        .await;
    assert_eq!(status, 200, "{body}");

    let (status, body) = server
        .request(
            "POST",
            "/api/projects",
            Some(r#"{"host":"local","path":"/usr","kind":"harness"}"#),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let added: serde_json::Value = serde_json::from_str(&body).expect("応答を読めること");
    assert_eq!(added["spawned"], false, "{body}");
    assert!(
        added.get("spawn_error").is_none(),
        "起こそうとしていないのに理由が付いている: {body}"
    );

    tokio::time::sleep(Duration::from_millis(600)).await;
    let (_, listed) = server.get("/api/sessions").await;
    assert_eq!(
        serde_json::from_str::<Vec<serde_json::Value>>(&listed)
            .expect("一覧を読めること")
            .len(),
        0,
        "ハーネスの追加でセッションが起きた: {listed}"
    );

    let (status, body) = server
        .request(
            "POST",
            "/api/projects",
            Some(r#"{"host":"local","path":"/tmp"}"#),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let added: serde_json::Value = serde_json::from_str(&body).expect("応答を読めること");
    assert_eq!(
        added["spawned"], true,
        "設定が ON のはずなのに PJT の追加で起きない: {body}"
    );
    let listed = server
        .wait_for_listed("PJT の1枚が載ること", |listed| !listed.is_empty())
        .await;
    assert_eq!(listed.len(), 1, "{} 本", listed.len());
    assert_eq!(listed[0].project.0, "/tmp");
}

#[tokio::test]
async fn pjtの枠をハーネスとして足し直すと移る() {
    let server = common::TestServer::start_with(config_for("kind-switch")).await;
    let mut events = server.registry.subscribe_events();

    let (status, body) = server
        .request(
            "POST",
            "/api/projects",
            Some(r#"{"host":"local","path":"/home/example/.codex"}"#),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let first: serde_json::Value = serde_json::from_str(&body).expect("応答を読めること");
    assert_eq!(first["project"]["kind"], "project");
    let ServerMessage::ProjectUpsert { project } =
        wait_for_project_event(&mut events, "枠が増えたこと").await
    else {
        panic!("枠の増減が配られること");
    };
    assert_eq!(project.kind, protocol::ws::ProjectKind::Project);

    for (kind, expected) in [
        ("harness", protocol::ws::ProjectKind::Harness),
        ("project", protocol::ws::ProjectKind::Project),
    ] {
        let (status, body) = server
            .request(
                "POST",
                "/api/projects",
                Some(&format!(
                    r#"{{"host":"local","path":"/home/example/.codex","kind":"{kind}"}}"#
                )),
            )
            .await;
        assert_eq!(status, 200, "{body}");
        let again: serde_json::Value = serde_json::from_str(&body).expect("応答を読めること");
        assert_eq!(again["project"]["id"], first["project"]["id"], "{body}");
        assert_eq!(again["project"]["kind"], kind, "{body}");

        let ServerMessage::ProjectUpsert { project } =
            wait_for_project_event(&mut events, "付け替えが配られること").await
        else {
            panic!("枠の増減が配られること");
        };
        assert_eq!(project.kind, expected);
        assert_eq!(project.id.to_string(), first["project"]["id"]);

        let (_, body) = server.get("/api/projects").await;
        assert_eq!(paths_of(&body), vec!["/home/example/.codex".to_string()]);
    }
}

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

async fn names_in(server: &common::TestServer, dir: &str) -> Vec<String> {
    let (status, body) = server
        .get(&format!("/api/hosts/local/dir?path={}", escape(dir)))
        .await;
    assert_eq!(status, 200, "{body}");
    let listing: protocol::fs::DirListing = serde_json::from_str(&body).expect("一覧を読めること");
    let mut names: Vec<String> = listing
        .entries
        .into_iter()
        .map(|entry| entry.name)
        .collect();
    names.sort();
    names
}

#[tokio::test]
async fn ハーネスの枠の配下の鍵のファイルは一覧に出ず開けず書けない() {
    let dir = std::env::temp_dir().join(format!(
        "agentdashboard-keyfiles-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("skills")).expect("作業場所を作れること");
    std::fs::write(dir.join(".credentials.json"), r#"{"token":"secret"}"#).expect("置けること");
    std::fs::write(dir.join("auth.json"), r#"{"token":"secret"}"#).expect("置けること");
    std::fs::write(dir.join("settings.json"), "{}").expect("置けること");
    let root = dir.display().to_string();
    let key = dir.join(".credentials.json").display().to_string();
    let settings = dir.join("settings.json").display().to_string();

    let server = common::TestServer::start_with(config_for("keyfiles")).await;
    let add = |kind: &'static str| {
        let body = format!(r#"{{"host":"local","path":"{root}","kind":"{kind}"}}"#);
        let server = &server;
        async move {
            let (status, text) = server.request("POST", "/api/projects", Some(&body)).await;
            assert_eq!(status, 200, "{text}");
        }
    };

    add("project").await;
    assert_eq!(
        names_in(&server, &root).await,
        vec![".credentials.json", "auth.json", "settings.json", "skills"],
        "PJT の枠なら鍵のファイルも今までどおり出る"
    );
    let (status, body) = server
        .get(&format!("/api/hosts/local/file?path={}", escape(&key)))
        .await;
    assert_eq!(status, 200, "PJT の枠なら鍵のファイルも読める: {body}");
    let content: protocol::fs::FileContent = serde_json::from_str(&body).expect("JSON");
    assert!(content.writable);
    let write_path = format!(
        "/api/hosts/local/file?path={}&stamp={}",
        escape(&key),
        escape(&content.stamp)
    );

    add("harness").await;
    assert_eq!(
        names_in(&server, &root).await,
        vec!["settings.json", "skills"],
        "ハーネスの枠の配下では鍵のファイルが一覧から消える"
    );
    for shape in ["", "&as=raw", "&as=preview", "&as=range&offset=0"] {
        let (status, body) = server
            .get(&format!(
                "/api/hosts/local/file?path={}{shape}",
                escape(&key)
            ))
            .await;
        assert_eq!(
            status, 403,
            "[{shape}] 鍵のファイルを開けてしまった: {body}"
        );
        assert!(!body.contains("secret"), "[{shape}] 中身が漏れた: {body}");
    }
    let (status, body) = server.put(&write_path, "{\"token\":\"changed\"}").await;
    assert_eq!(status, 403, "鍵のファイルを書けてしまった: {body}");
    assert_eq!(
        std::fs::read_to_string(dir.join(".credentials.json")).expect("読めること"),
        r#"{"token":"secret"}"#,
        "断ったのに書き換わっている"
    );

    let (status, body) = server
        .get(&format!("/api/hosts/local/file?path={}", escape(&settings)))
        .await;
    assert_eq!(status, 200, "鍵でないファイルまで止めている: {body}");

    add("project").await;
    assert_eq!(
        names_in(&server, &root).await,
        vec![".credentials.json", "auth.json", "settings.json", "skills"],
        "PJT へ戻せば鍵のファイルも出る"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

/// 配られたグループの便を全部集める（枠の1枚ずつの便が混ざっていないことも見る）。
async fn group_events(
    events: &mut tokio::sync::broadcast::Receiver<server_core::registry::AccountEvent>,
) -> Vec<ServerMessage> {
    let mut found = Vec::new();
    while let Ok(Ok(event)) = tokio::time::timeout(Duration::from_millis(300), events.recv()).await
    {
        if matches!(
            event.message,
            ServerMessage::ProjectGroups { .. }
                | ServerMessage::ProjectUpsert { .. }
                | ServerMessage::ProjectRemoved { .. }
        ) {
            found.push(event.message);
        }
    }
    found
}

/// 1通だけ配られたことを確かめて、グループの名前と枠の（パス, 所属の名前）を返す。
fn one_group_event(found: Vec<ServerMessage>) -> (Vec<String>, Vec<(String, Option<String>)>) {
    let [ServerMessage::ProjectGroups { groups, projects }] = found.as_slice() else {
        panic!("グループの便が1通だけであること: {found:?}");
    };
    let placed = projects
        .iter()
        .map(|project| {
            let group = project.group_id.map(|id| {
                groups
                    .iter()
                    .find(|group| group.id == id)
                    .expect("同じ便のグループを指すこと")
                    .name
                    .clone()
            });
            (project.path.clone(), group)
        })
        .collect();
    (
        groups.iter().map(|group| group.name.clone()).collect(),
        placed,
    )
}

#[tokio::test]
async fn グループの操作は_変わった枠と一緒に1通で配られる() {
    let server = common::TestServer::start_with(config_for("groups")).await;
    let mut ids = Vec::new();
    for path in ["/home/example/dev/a", "/home/example/dev/b"] {
        let body = serde_json::json!({ "host": "local", "path": path }).to_string();
        let (status, text) = server.request("POST", "/api/projects", Some(&body)).await;
        assert_eq!(status, 200, "{text}");
        let added: serde_json::Value = serde_json::from_str(&text).expect("読めること");
        ids.push(added["project"]["id"].as_str().expect("ID").to_string());
    }
    let mut events = server.registry.subscribe_events();
    let a = |group: Option<&str>| ("/home/example/dev/a".to_string(), group.map(str::to_string));
    let b = |group: Option<&str>| ("/home/example/dev/b".to_string(), group.map(str::to_string));

    let body = serde_json::json!({ "name": " 仕事 ", "project_ids": [ids[0]] }).to_string();
    let (status, text) = server
        .request("POST", "/api/project-groups", Some(&body))
        .await;
    assert_eq!(status, 200, "{text}");
    let group: serde_json::Value = serde_json::from_str(&text).expect("読めること");
    assert_eq!(group["name"], "仕事");
    assert_eq!(group["position"], 0);
    let id = group["id"].as_str().expect("ID").to_string();
    let (names, placed) = one_group_event(group_events(&mut events).await);
    assert_eq!(names, vec!["仕事"]);
    assert_eq!(placed, vec![b(None), a(Some("仕事"))]);

    let (status, text) = server.get("/api/projects").await;
    assert_eq!(status, 200);
    let listed: Vec<serde_json::Value> = serde_json::from_str(&text).expect("読めること");
    assert!(
        listed[0].get("group_id").is_none(),
        "所属の無い枠は欄ごと省く: {text}"
    );
    assert_eq!(listed[1]["group_id"], id.as_str());

    let move_to = |project: &str, group: Option<&str>| {
        serde_json::json!({ "op": "move", "project_ids": [project], "group_id": group }).to_string()
    };
    let (status, text) = server
        .request(
            "PUT",
            "/api/projects/layout",
            Some(&move_to(&ids[1], Some(&id))),
        )
        .await;
    assert_eq!(status, 204, "{text}");
    let (_, placed) = one_group_event(group_events(&mut events).await);
    assert_eq!(placed, vec![a(Some("仕事")), b(Some("仕事"))]);

    let (status, text) = server
        .request(
            "PUT",
            &format!("/api/project-groups/{id}"),
            Some(r#"{"name":"本業"}"#),
        )
        .await;
    assert_eq!(status, 204, "{text}");
    let (names, placed) = one_group_event(group_events(&mut events).await);
    assert_eq!(names, vec!["本業"]);
    assert!(placed.is_empty(), "名前だけの変更は枠を運ばない");

    // 断った操作は何も配らない。文は利用者がそのまま読める日本語
    for (body, expected_status, expected) in [
        (r#"{"name":"本業"}"#.to_string(), 409, "もうあります"),
        (r#"{"name":"  "}"#.to_string(), 400, "名前を入れてください"),
        (
            serde_json::json!({ "name": "あ".repeat(61) }).to_string(),
            400,
            "60字まで",
        ),
    ] {
        let (status, text) = server
            .request("POST", "/api/project-groups", Some(&body))
            .await;
        assert_eq!(status, expected_status, "{text}");
        assert!(text.contains(expected), "{text}");
    }
    let (status, text) = server
        .request(
            "PUT",
            "/api/projects/layout",
            Some(&move_to(&ids[0], Some(&uuid::Uuid::new_v4().to_string()))),
        )
        .await;
    assert_eq!(status, 404, "{text}");
    assert!(text.contains("見つかりません"), "{text}");
    assert!(
        group_events(&mut events).await.is_empty(),
        "断ったのに配られた"
    );

    let (status, text) = server
        .request("DELETE", &format!("/api/project-groups/{id}"), None)
        .await;
    assert_eq!(status, 204, "{text}");
    let (names, placed) = one_group_event(group_events(&mut events).await);
    assert!(names.is_empty());
    assert_eq!(placed, vec![a(None), b(None)]);
}

#[tokio::test]
async fn 続けて送った移動は_後のものが前のものを戻さない() {
    let server = common::TestServer::start_with(config_for("groups-ops")).await;
    let mut ids = Vec::new();
    for path in ["/home/example/dev/a", "/home/example/dev/b"] {
        let body = serde_json::json!({ "host": "local", "path": path }).to_string();
        let (status, text) = server.request("POST", "/api/projects", Some(&body)).await;
        assert_eq!(status, 200, "{text}");
        let added: serde_json::Value = serde_json::from_str(&text).expect("読めること");
        ids.push(added["project"]["id"].as_str().expect("ID").to_string());
    }
    let (status, text) = server
        .request("POST", "/api/project-groups", Some(r#"{"name":"仕事"}"#))
        .await;
    assert_eq!(status, 200, "{text}");
    let group: serde_json::Value = serde_json::from_str(&text).expect("読めること");
    let group = group["id"].as_str().expect("ID").to_string();

    // どちらも、移す前の並びを見ている送り手からの操作
    for project in &ids {
        let body = serde_json::json!({ "op": "move", "project_ids": [project], "group_id": group })
            .to_string();
        let (status, text) = server
            .request("PUT", "/api/projects/layout", Some(&body))
            .await;
        assert_eq!(status, 204, "{text}");
    }
    let (_, text) = server.get("/api/projects").await;
    let listed: Vec<serde_json::Value> = serde_json::from_str(&text).expect("読めること");
    assert!(
        listed.iter().all(|each| each["group_id"] == group.as_str()),
        "両方がグループに居ること: {text}"
    );
}

#[tokio::test]
async fn 設定フォルダの枠はどの口からもグループへ入れられず_固定の名前は使えない() {
    let server = common::TestServer::start_with(config_for("groups-harness")).await;
    let add = async |path: &str, kind: &str| {
        let body = serde_json::json!({ "host": "local", "path": path, "kind": kind }).to_string();
        let (status, text) = server.request("POST", "/api/projects", Some(&body)).await;
        assert_eq!(status, 200, "{text}");
        let added: serde_json::Value = serde_json::from_str(&text).expect("読めること");
        added["project"]["id"].as_str().expect("ID").to_string()
    };
    let project = add("/home/example/dev/a", "project").await;
    let harness = add("/home/example/.claude", "harness").await;
    let (status, text) = server
        .request("POST", "/api/project-groups", Some(r#"{"name":"仕事"}"#))
        .await;
    assert_eq!(status, 200, "{text}");
    let group: serde_json::Value = serde_json::from_str(&text).expect("読めること");
    let id = group["id"].as_str().expect("ID").to_string();
    let mut events = server.registry.subscribe_events();

    for (method, path, body, expected) in [
        (
            "POST",
            "/api/project-groups".to_string(),
            serde_json::json!({ "name": "設定", "project_ids": [harness] }),
            "設定フォルダはグループに入れられません",
        ),
        (
            "PUT",
            "/api/projects/layout".to_string(),
            serde_json::json!({ "op": "move", "project_ids": [project, harness], "group_id": id }),
            "設定フォルダはグループに入れられません",
        ),
        (
            "PUT",
            "/api/projects/layout".to_string(),
            serde_json::json!({ "op": "order", "project_ids": [harness], "group_id": null }),
            "設定フォルダはグループに入れられません",
        ),
        (
            "POST",
            "/api/project-groups".to_string(),
            serde_json::json!({ "name": "ハーネス" }),
            "「ハーネス」は固定の見出しの名前",
        ),
        (
            "POST",
            "/api/project-groups".to_string(),
            serde_json::json!({ "name": "グループなし" }),
            "「グループなし」は固定の見出しの名前",
        ),
        (
            "PUT",
            format!("/api/project-groups/{id}"),
            serde_json::json!({ "name": "未登録のフォルダ" }),
            "「未登録のフォルダ」は固定の見出しの名前",
        ),
    ] {
        let (status, text) = server.request(method, &path, Some(&body.to_string())).await;
        assert_eq!(status, 400, "{method} {path} {body}: {text}");
        assert!(text.contains(expected), "{text}");
    }
    assert!(
        group_events(&mut events).await.is_empty(),
        "断ったのに配られた"
    );
    let (_, text) = server.get("/api/projects").await;
    assert!(!text.contains("group_id"), "所属が書かれた: {text}");
    let (_, text) = server.get("/api/project-groups").await;
    let groups: Vec<serde_json::Value> = serde_json::from_str(&text).expect("読めること");
    assert_eq!(groups.len(), 1, "{text}");
    assert_eq!(groups[0]["name"], "仕事");
}
