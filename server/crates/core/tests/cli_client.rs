//! CLI のクライアント層（`client`）の統合テスト（CLIテスト計画 フェーズ3「読む系」）。
//!
//! `TestServer` を起こして、**クライアント層の関数を直に呼ぶ**。実行ファイルは起こさない
//! ——起こすと `dist` の入口と引数解釈まで束になり、落ちたときにどの層が壊れたのか
//! 分からなくなる。引数の解釈は `cli.rs` の単体テストが別に見ている。
//!
//! 相手はローカルモードの `TestServer`（`AuthMode::Open`・127.0.0.1 は素通し）なので、
//! 札を作らずに読む系の全部を通せる（CLI設計§13 の段1 が成り立つ根拠そのもの）。

// テスト名は日本語で書いている。英大文字（ID / PJT 等）が混ざると snake_case 判定に
// 引っかかるだけで実害はないため、このファイルに限って許可する。
#![allow(non_snake_case)]

mod common;

use agentdashboard_core::client;
use agentdashboard_core::config::Config;
use common::TestServer;
use std::path::PathBuf;

/// テストごとに独立した作業場所（`transcript.rs` と同じ理由——再開位置の混線防止）。
fn work_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "agentdashboard-cli-client-{}-{name}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("作業ディレクトリを作れること");
    dir
}

fn target_of(server: &TestServer) -> client::Target {
    client::Target::from_url(&format!("http://{}", server.addr)).expect("接続先を作れること")
}

#[tokio::test]
async fn 一覧を引くと起こしたセッションが載っている() {
    let server = TestServer::start().await;
    let target = target_of(&server);

    // まだ何も無い
    let (empty, raw) = client::sessions(&target).await.expect("一覧を引けること");
    assert!(empty.is_empty());
    assert_eq!(raw.trim(), "[]", "生の本文はサーバの応答そのもの");

    let (session, _watcher) = common::start_session(&server.manager).await;
    server
        .wait_for_listed("1枚が載る", |listed| listed.len() == 1)
        .await;

    let (listed, _) = client::sessions(&target).await.expect("一覧を引けること");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].card_id, session.card_id);
}

#[tokio::test]
async fn 前方一致の短いIDで一件に絞れる() {
    let server = TestServer::start().await;
    let target = target_of(&server);
    let (session, _watcher) = common::start_session(&server.manager).await;
    server
        .wait_for_listed("1枚が載り、名乗りも届き終わる", |listed| {
            listed.len() == 1 && listed[0].model.is_some() && listed[0].rate_limits.is_some()
        })
        .await;

    // UUID の先頭8文字（画面や `session ls` に出る形そのまま）で絞る
    let full = session.card_id.to_string();
    let (meta, raw_element) = client::session_show(&target, &full[..8])
        .await
        .expect("絞れること");
    assert_eq!(meta.card_id, session.card_id);
    // 生の切り出しはその1件の JSON になっている（配列ではない）
    let value: serde_json::Value =
        serde_json::from_str(&raw_element).expect("切り出しも JSON のまま");
    assert_eq!(value["card_id"].as_str(), Some(full.as_str()));

    // **生の切り出しは一覧の該当要素とバイト一致する**（CLI設計§10-2。コードレビュー対応10）。
    // `serde_json::Value` を経由すると鍵が辞書順へ並び替わり、整形も変わる
    let (_, raw_list) = client::sessions(&target).await.expect("一覧を引けること");
    let element = raw_list
        .trim()
        .strip_prefix('[')
        .and_then(|rest| rest.trim().strip_suffix(']'))
        .expect("一覧は配列")
        .trim();
    assert_eq!(
        raw_element, element,
        "show の切り出しが一覧の要素と食い違っている（並べ替えや整形をしていないか）"
    );

    // 当たらない指定は「見つかりません」で断られる（終了コード1の族）
    let err = client::session_show(&target, "ffffffff")
        .await
        .expect_err("見つからないこと");
    assert_eq!(err.exit_code(), 1);

    // 空の ID は「見つからない」ではなく**引数の誤り**（exit 2。コードレビュー対応6）
    // ——`session rm "$CARD"` の変数が空のとき、唯一のカードを掴ませない
    let err = client::session_show(&target, "")
        .await
        .expect_err("空は断られること");
    assert_eq!(err.exit_code(), 2, "実際の言葉: {err}");
}

#[tokio::test]
async fn 履歴を引けて遡りも効く() {
    let dir = work_dir("transcript");
    let mut config = Config {
        state_dir: Some(dir.join("state")),
        ..Config::default()
    };
    // 遡り（--before）を見るため、1ページを小さくする
    config.transcript_page_limit = 2;
    let server = TestServer::start_with_parser(config).await;
    let target = target_of(&server);

    let session = server
        .manager
        .spawn(&dir.to_string_lossy())
        .expect("セッションを起動できること");
    let transcript = dir.join("session.jsonl");
    let payload = serde_json::json!({
        "session_id": "11111111-2222-3333-4444-555555555555",
        "transcript_path": transcript.to_string_lossy(),
        "hook_event_name": "SessionStart",
    });
    let status = server
        .post_hook(session.token(), "SessionStart", &payload.to_string())
        .await;
    assert_eq!(status, 204, "フックが受理されること");

    // 会話1往復ぶん（transcript.rs の sample_lines と同じ形）
    let lines = [
        r#"{"type":"user","uuid":"u1","timestamp":"2026-07-29T00:00:00.000Z","version":"2.1.220","message":{"role":"user","content":"テストを流して"}}"#,
        r#"{"type":"assistant","uuid":"u2","parentUuid":"u1","timestamp":"2026-07-29T00:00:01.000Z","version":"2.1.220","message":{"role":"assistant","content":[{"type":"text","text":"流します"}]}}"#,
        r#"{"type":"assistant","uuid":"u3","parentUuid":"u2","timestamp":"2026-07-29T00:00:02.000Z","version":"2.1.220","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"npm test"}}]}}"#,
    ];
    {
        use std::io::Write as _;
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&transcript)
            .expect("トランスクリプトへ書けること");
        for line in lines {
            writeln!(file, "{line}").expect("行を書けること");
        }
    }
    server
        .wait_for_transcript(session.card_id, "3件以上", |nodes| nodes.len() >= 3)
        .await;

    // 短いIDで引ける（前方一致の解決が transcript の道でも効くこと）
    let card = session.card_id.to_string();
    let (page, raw) = client::transcript(&target, &card[..8], None, None)
        .await
        .expect("履歴を引けること");
    assert_eq!(page.nodes.len(), 2, "1ページの上限（2件）で切れること");
    assert!(page.has_more, "まだ前があると分かること");
    assert!(raw.contains("nodes"), "生の本文はサーバの応答そのもの");

    // 遡る：いま見えている先頭より前を頼むと、残りが届く
    let before = page.nodes[0].id.0.clone();
    let (older, _) = client::transcript(&target, &card[..8], Some(&before), None)
        .await
        .expect("遡れること");
    assert_eq!(older.nodes.len(), 1, "残りの1件が届くこと");
    assert!(!older.has_more, "これより前は無いと分かること");
}

#[tokio::test]
async fn ハーネスとして足した枠は一覧で種類が分かり省略すればpjtになる() {
    let dir = work_dir("harness-add");
    let harness_dir = dir.join(".codex-sample");
    std::fs::create_dir_all(&harness_dir).expect("フォルダを作れること");
    let server = TestServer::start().await;
    let target = target_of(&server);

    let (harness, raw) = client::project_add(
        &target,
        "local",
        &harness_dir.to_string_lossy(),
        protocol::ws::ProjectKind::Harness,
    )
    .await
    .expect("ハーネスとして足せること");
    assert_eq!(harness.project.kind, protocol::ws::ProjectKind::Harness);
    assert!(!harness.spawned, "ハーネスの追加ではセッションを起こさない");
    let added: serde_json::Value = serde_json::from_str(&raw).expect("JSON であること");
    assert_eq!(added["project"]["kind"], "harness", "{raw}");

    let (plain, _) = client::project_add(
        &target,
        "local",
        &dir.to_string_lossy(),
        protocol::ws::ProjectKind::Project,
    )
    .await
    .expect("PJT として足せること");
    assert_eq!(plain.project.kind, protocol::ws::ProjectKind::Project);

    let (projects, raw) = client::projects(&target).await.expect("枠を引けること");
    let listed: serde_json::Value = serde_json::from_str(&raw).expect("JSON であること");
    let kinds: std::collections::BTreeMap<String, String> = listed
        .as_array()
        .expect("配列であること")
        .iter()
        .map(|row| {
            (
                row["path"].as_str().expect("path").to_string(),
                row["kind"].as_str().expect("kind").to_string(),
            )
        })
        .collect();
    assert_eq!(
        kinds,
        std::collections::BTreeMap::from([
            (
                harness_dir.to_string_lossy().into_owned(),
                "harness".to_string()
            ),
            (dir.to_string_lossy().into_owned(), "project".to_string()),
        ]),
        "`--json` は kind をそのまま含む"
    );

    let table = client::output::render_projects(&projects, None);
    let harness_line = table
        .lines()
        .find(|line| line.ends_with(".codex-sample"))
        .expect("ハーネスの行があること");
    assert!(harness_line.contains("ハーネス"), "{table}");
    let plain_line = table
        .lines()
        .find(|line| line.ends_with(dir.to_string_lossy().as_ref()))
        .expect("PJT の行があること");
    assert!(plain_line.contains("PJT"), "{table}");
}

#[tokio::test]
async fn 枠とフォルダとファイルと設定と版がそれぞれ引ける() {
    let dir = work_dir("read-all");
    // `settings show` も見るので、設定の持ち主（SettingsStore）ごと立てる
    // （素の `start()` は設定の口を配線せず、`GET /api/settings` は 404 が正しい挙動）
    let fake_global = dir.join("claude-settings.json");
    std::fs::write(&fake_global, "{}").expect("偽のグローバル設定を書けること");
    let server = TestServer::start_with_settings(Config::default(), fake_global).await;
    let target = target_of(&server);

    // --- project ls ---
    let body = format!(r#"{{"host":"local","path":"{}"}}"#, dir.to_string_lossy());
    let (status, response) = server.request("POST", "/api/projects", Some(&body)).await;
    assert_eq!(status, 200, "枠を足せること: {response}");
    let (projects, _) = client::projects(&target).await.expect("枠を引けること");
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0].path, dir.to_string_lossy());

    // --- host dir（日本語のパスがクエリを通ることも一緒に見る） ---
    let nested = dir.join("計画");
    std::fs::create_dir_all(&nested).expect("フォルダを作れること");
    std::fs::write(dir.join("メモ.md"), "# メモ\n本文\n").expect("ファイルを書けること");
    let (listing, _) = client::host_dir(&target, "local", Some(&dir.to_string_lossy()))
        .await
        .expect("フォルダを覗けること");
    let names: Vec<&str> = listing
        .entries
        .iter()
        .map(|entry| entry.name.as_str())
        .collect();
    assert!(names.contains(&"計画"), "フォルダが載る: {names:?}");
    assert!(names.contains(&"メモ.md"), "ファイルが載る: {names:?}");

    // --- host file ---
    let path = dir.join("メモ.md");
    let (content, _) = client::host_file(&target, "local", &path.to_string_lossy())
        .await
        .expect("ファイルを読めること");
    assert_eq!(content.text, "# メモ\n本文\n");
    assert!(!content.truncated);

    // --- settings show（解釈しない約束なので、形だけを見る） ---
    let raw = client::settings_raw(&target)
        .await
        .expect("設定を引けること");
    let value: serde_json::Value = serde_json::from_str(&raw).expect("JSON であること");
    assert!(
        value.get("available_modes").is_some(),
        "設定の応答に見えること: {raw}"
    );

    // --- version ls ---
    let (view, _) = client::versions(&target).await.expect("版を引けること");
    // `supported` は環境で変わる（このテストはコンテナの中で走ると `/.dockerenv` を
    // 見て偽になる）ので断言しない。**どの構成でも埋まる欄**（稼働中の版）だけを見る
    assert_eq!(
        view.running.0,
        env!("CARGO_PKG_VERSION"),
        "稼働中の版は自分の版"
    );
}

#[tokio::test]
async fn 相手が居ないときは繋げないという言葉と終了コードになる() {
    // 予約だけして誰も聞いていないポートへ話しかける
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("空きポートを取れること");
    let addr = listener.local_addr().expect("番号を読めること");
    drop(listener);
    let target = client::Target::from_url(&format!("http://{addr}")).expect("接続先を作れること");
    let err = client::sessions(&target).await.expect_err("繋げないこと");
    assert_eq!(err.exit_code(), 4, "「待って再試行」の族であること");
    let text = err.to_string();
    assert!(text.contains("相手が居ません"), "言葉が違う: {text}");
}

#[tokio::test]
async fn 前段がchunkedで返しても読める() {
    // 同梱の前段設定は Content-Length を保つが、**利用者が Caddy へ `encode gzip` を
    // 1行足すだけで chunked が現れる**（CLI設計§15-1 の実測）。手書きクライアントなら
    // ここで壊れる——hyper を借りた判断（§6-2）が実際に効いていることを、chunked を
    // 返すスタブで机の上に固定する（テスト計画F4「前段が chunked で返しても読めること」）
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("空きポートを取れること");
    let addr = listener.local_addr().expect("番号を読めること");
    let serve = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.expect("接続が来ること");
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        // 要求ヘッダを読み切る（中身は見ない——ここはただの前段役）
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            let read = socket.read(&mut chunk).await.expect("読めること");
            buffer.extend_from_slice(&chunk[..read]);
            if read == 0 || buffer.windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
        }
        // `[]` を2バイトの chunk 1つ＋終端で返す
        socket
            .write_all(
                b"HTTP/1.1 200 OK\r\n\
                  Content-Type: application/json\r\n\
                  Transfer-Encoding: chunked\r\n\
                  Connection: close\r\n\
                  \r\n\
                  2\r\n[]\r\n0\r\n\r\n",
            )
            .await
            .expect("書けること");
    });

    let target = client::Target::from_url(&format!("http://{addr}")).expect("接続先を作れること");
    let (sessions, raw) = client::sessions(&target).await.expect("読めること");
    assert!(sessions.is_empty(), "chunked の本文が解けること: {raw}");
    serve.await.expect("スタブが最後まで生きること");
}

#[tokio::test]
async fn 並べ替えは画面と同じことがCLIからできる() {
    // **画面に口を足したら CLI にも同じことができる**という約束（CLI設計）の実地確認。
    // 台帳（`cli_surface.toml`）は「写したか」を見るだけなので、**実際に効くか**は
    // ここで見る
    let dir = work_dir("reorder-cli");
    let server = TestServer::start().await;
    let target = target_of(&server);

    // 枠を3つ足す。**足した順に先頭へ入る**（項目14）ので、並びは逆順が出発点になる
    for name in ["a", "b", "c"] {
        let path = dir.join(name);
        let body = format!(r#"{{"host":"local","path":"{}"}}"#, path.to_string_lossy());
        let (status, response) = server.request("POST", "/api/projects", Some(&body)).await;
        assert_eq!(status, 200, "枠を足せること: {response}");
    }
    let (projects, _) = client::projects(&target).await.expect("枠を引けること");
    let 名前 = |list: &[protocol::ws::ProjectView]| -> Vec<String> {
        list.iter()
            .map(|view| {
                std::path::Path::new(&view.path)
                    .file_name()
                    .map(|name| name.to_string_lossy().to_string())
                    .unwrap_or_default()
            })
            .collect()
    };
    assert_eq!(
        名前(&projects),
        vec!["c", "b", "a"],
        "足した順の逆に並んでいること"
    );

    // **ID の前方一致で解決できること。** 画面は ID を全部持っているが、CLI は
    // 一覧の先頭数文字しか打たないので、ここが効かないと使い物にならない
    let 短い: Vec<String> = projects
        .iter()
        .rev()
        .map(|view| view.id.to_string()[..8].to_string())
        .collect();
    let ordered = client::project_reorder(&target, &短い)
        .await
        .expect("並べ替えられること");
    assert_eq!(ordered.len(), 3, "3枚とも解決されること");

    let (projects, _) = client::projects(&target).await.expect("枠を引けること");
    assert_eq!(
        名前(&projects),
        vec!["a", "b", "c"],
        "CLI から渡した順になっていること"
    );

    // **知らない ID は断られ、並びは動かない**（画面と同じ門が効いていること）
    let 前 = 名前(&projects);
    let err = client::project_reorder(&target, &[uuid::Uuid::new_v4().to_string()])
        .await
        .expect_err("断られること");
    assert!(
        format!("{err}").contains("見つかりません"),
        "断りの言葉が違う: {err}"
    );
    let (projects, _) = client::projects(&target).await.expect("枠を引けること");
    assert_eq!(名前(&projects), 前, "断ったのに並びが動いた");
}

#[tokio::test]
async fn グループは画面と同じことがコマンドからできる() {
    let dir = work_dir("group-cli");
    let server = TestServer::start().await;
    let target = target_of(&server);

    for name in ["a", "b"] {
        let path = dir.join(name);
        let body = format!(r#"{{"host":"local","path":"{}"}}"#, path.to_string_lossy());
        let (status, response) = server.request("POST", "/api/projects", Some(&body)).await;
        assert_eq!(status, 200, "枠を足せること: {response}");
    }
    let (projects, _) = client::projects(&target).await.expect("枠を引けること");
    let short: Vec<String> = projects
        .iter()
        .map(|view| view.id.to_string()[..8].to_string())
        .collect();

    let (work, _) = client::project_group_add(&target, "仕事", &short[..1])
        .await
        .expect("作れること");
    let (play, _) = client::project_group_add(&target, "遊び", &[])
        .await
        .expect("作れること");

    // 名前でも ID の先頭でも指せる
    client::project_group_set(&target, &short[1], Some("仕事"))
        .await
        .expect("入れられること");
    client::project_group_set(&target, &short[0], Some(&play.id.to_string()[..8]))
        .await
        .expect("移せること");
    client::project_group_rename(&target, "遊び", "趣味")
        .await
        .expect("名前を変えられること");

    let (groups, _) = client::project_groups(&target).await.expect("引けること");
    let (projects, _) = client::projects(&target).await.expect("引けること");
    let names: Vec<&str> = groups.iter().map(|group| group.name.as_str()).collect();
    assert_eq!(names, vec!["仕事", "趣味"]);
    let of = |id: &str| {
        projects
            .iter()
            .find(|view| view.id.to_string().starts_with(id))
            .expect("枠があること")
            .group_id
    };
    assert_eq!(of(&short[0]), Some(play.id));
    assert_eq!(of(&short[1]), Some(work.id));

    // 設定フォルダの枠は固定の「ハーネス」に居て、どの道からも動かせない
    let body = format!(
        r#"{{"host":"local","path":"{}","kind":"harness"}}"#,
        dir.join(".claude").to_string_lossy()
    );
    let (status, response) = server.request("POST", "/api/projects", Some(&body)).await;
    assert_eq!(status, 200, "枠を足せること: {response}");
    let (listed, _) = client::projects(&target).await.expect("引けること");
    let harness = listed
        .iter()
        .find(|view| view.kind == protocol::ws::ProjectKind::Harness)
        .expect("設定フォルダの枠があること")
        .id
        .to_string();
    for refused in [
        client::project_group_set(&target, &harness, Some("仕事"))
            .await
            .map(|_| ()),
        client::project_group_set(&target, &harness, None)
            .await
            .map(|_| ()),
        client::project_group_add(&target, "設定", std::slice::from_ref(&harness))
            .await
            .map(|_| ()),
        client::project_group_add(&target, "ハーネス", &[])
            .await
            .map(|_| ()),
        client::project_group_rename(&target, "仕事", "ハーネス")
            .await
            .map(|_| ()),
        client::project_group_rename(&target, "ハーネス", "別の名前")
            .await
            .map(|_| ()),
        client::project_group_remove(&target, "ハーネス")
            .await
            .map(|_| ()),
        client::project_group_set(&target, &short[0], Some("ハーネス"))
            .await
            .map(|_| ()),
    ] {
        let message = format!("{}", refused.expect_err("断られること"));
        assert!(
            message.contains("固定の")
                || message.contains("設定フォルダはグループに入れられません"),
            "断りの言葉が違う: {message}"
        );
    }

    // 書かなかったグループは今の順のまま後ろ
    let ordered = client::project_group_reorder(&target, &["趣味".to_string()])
        .await
        .expect("並べ替えられること");
    assert_eq!(ordered, vec![play.id]);
    let (groups, _) = client::project_groups(&target).await.expect("引けること");
    let names: Vec<&str> = groups.iter().map(|group| group.name.as_str()).collect();
    assert_eq!(names, vec!["趣味", "仕事"]);
    client::project_group_reorder(&target, &[work.id.to_string()[..8].to_string()])
        .await
        .expect("ID の先頭でも指せること");
    let (groups, _) = client::project_groups(&target).await.expect("引けること");
    assert_eq!(groups[0].name, "仕事");
    let err = client::project_group_reorder(&target, &["無いグループ".to_string()])
        .await
        .expect_err("断られること");
    assert!(format!("{err}").contains("見つかりません"), "{err}");

    // `none` という名前のグループは、外すことと取り違えない
    let (named, _) = client::project_group_add(&target, "none", &[])
        .await
        .expect("作れること");
    client::project_group_set(&target, &short[0], Some("none"))
        .await
        .expect("入れられること");
    let (projects, _) = client::projects(&target).await.expect("引けること");
    assert!(projects.iter().any(|view| view.group_id == Some(named.id)));
    client::project_group_remove(&target, "none")
        .await
        .expect("消せること");

    client::project_group_set(&target, &short[0], None)
        .await
        .expect("外せること");
    client::project_group_remove(&target, "仕事")
        .await
        .expect("消せること");
    let (projects, _) = client::projects(&target).await.expect("引けること");
    assert_eq!(projects.len(), 3, "枠は消えないこと");
    assert!(projects.iter().all(|view| view.group_id.is_none()));

    let err = client::project_group_remove(&target, "無いグループ")
        .await
        .expect_err("断られること");
    assert!(
        format!("{err}").contains("見つかりません"),
        "断りの言葉が違う: {err}"
    );
}

#[tokio::test]
async fn CLIから並べ替えるとブラウザにも届く() {
    // 画面を開いたまま CLI で並べ替えたとき、**開いているタブが古い並びのまま
    // 残らないこと**。残ると、次にそのタブで触ったときに古い並びで上書きされる
    let dir = work_dir("reorder-broadcast");
    let server = TestServer::start().await;
    let target = target_of(&server);

    for name in ["a", "b"] {
        let path = dir.join(name);
        let body = format!(r#"{{"host":"local","path":"{}"}}"#, path.to_string_lossy());
        let (status, _) = server.request("POST", "/api/projects", Some(&body)).await;
        assert_eq!(status, 200);
    }
    let (projects, _) = client::projects(&target).await.expect("枠を引けること");
    let ids: Vec<String> = projects.iter().map(|view| view.id.to_string()).collect();

    // 並べ替えの前から購読しておく（後から繋ぐと、配られた知らせを取りこぼす）。
    // **見るのは記録層の配信**——`manager` は実体（PTY）側で、枠の知らせは通らない
    let mut events = server.registry.subscribe_events();

    client::project_reorder(&target, &[ids[1].clone(), ids[0].clone()])
        .await
        .expect("並べ替えられること");

    // 枠の数だけ配り直す（動いた枠だけを配ると、受け手が動かなかった枠の番号を
    // 推し量ることになる）ので、少なくとも1件は届く
    let 届いた = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let event = events.recv().await.expect("配信されること");
            if let protocol::ws::ServerMessage::ProjectUpsert { project } = event.message {
                return project;
            }
        }
    })
    .await
    .expect("5秒以内に届くこと");

    assert!(
        届いた.path.ends_with("a") || 届いた.path.ends_with("b"),
        "知らない枠が届いた: {}",
        届いた.path
    );
}
