//! 追加シートの「フォルダを探す」の口（`GET /api/hosts/{host}/dir/search`）。
//!
//! ローカルモードで、REST の入口から探す所までを1本で通す。**探し始める場所はホーム**なので、
//! このファイルのテストは全部、プロセスの `HOME` を使い捨ての木へ向けてから始める
//! （別のテストファイルへ漏れないよう、これ専用の試験の実行ファイルにしてある）。

#![allow(non_snake_case)]

mod common;

use std::path::PathBuf;
use std::sync::OnceLock;

/// 使い捨てのホーム。**実運用のホームを探さない。** 最初の1回だけ作って `HOME` を向ける。
fn sandbox_home() -> &'static PathBuf {
    static HOME: OnceLock<PathBuf> = OnceLock::new();
    HOME.get_or_init(|| {
        let path = std::env::temp_dir().join(format!(
            "agentdashboard-search-home-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(path.join("work/deep/MusicMix/.git")).expect("木を作れること");
        std::fs::create_dir_all(path.join("work/plain/音楽ミックス")).expect("木を作れること");
        std::fs::create_dir_all(path.join("work/node_modules/mix-dep")).expect("木を作れること");
        let path = std::fs::canonicalize(path).expect("実体を引けること");
        // SAFETY: このファイルの全テストは最初にここを通り、`HOME` はこの1回しか書かない
        unsafe { std::env::set_var("HOME", &path) };
        path
    })
}

fn config_for(label: &str) -> agentdashboard_core::config::Config {
    let dir = std::env::temp_dir().join(format!(
        "agentdashboard-search-state-{label}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("一時ディレクトリを作れること");

    agentdashboard_core::config::Config {
        state_dir: Some(dir.clone()),
        claude_settings_path: Some(dir.join("claude-settings.json")),
        database_url: Some(format!("sqlite://{}", dir.join("dashboard.db").display())),
        selfheal_enabled: false,
        ..agentdashboard_core::config::Config::default()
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

fn 探した結果(body: &str) -> protocol::fs::FolderSearchResult {
    serde_json::from_str(body).expect("FolderSearchResult の JSON")
}

#[tokio::test]
async fn ホームの深い所にある未登録のフォルダが名前で見つかる() {
    let home = sandbox_home().clone();
    let server = common::TestServer::start_with(config_for("deep")).await;

    let (status, body) = server
        .request("GET", "/api/hosts/local/dir/search?q=mix", None)
        .await;

    assert_eq!(status, 200, "{body}");
    let result = 探した結果(&body);
    let paths: Vec<&str> = result.hits.iter().map(|hit| hit.path.as_str()).collect();
    assert!(
        paths.contains(
            &home
                .join("work/deep/MusicMix")
                .display()
                .to_string()
                .as_str()
        ),
        "深い所のフォルダが見つかること：{body}"
    );
    let hit = result
        .hits
        .iter()
        .find(|hit| hit.path.ends_with("MusicMix"))
        .expect("在ること");
    assert!(hit.is_project, ".git を持つ印が付くこと：{body}");
    // 飛ばす名前の中は探されない
    assert!(
        !paths.iter().any(|path| path.contains("node_modules")),
        "node_modules の中は探さないこと：{body}"
    );
    assert!(!result.truncated);
}

#[tokio::test]
async fn 日本語の検索語でも当たり_空の検索語は空の答えを返す() {
    let _home = sandbox_home();
    let server = common::TestServer::start_with(config_for("jp")).await;

    let (status, body) = server
        .request(
            "GET",
            &format!("/api/hosts/local/dir/search?q={}", escape("ミックス")),
            None,
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert!(
        探した結果(&body)
            .hits
            .iter()
            .any(|hit| hit.path.ends_with("音楽ミックス")),
        "日本語の名前に当たること：{body}"
    );

    for path in [
        "/api/hosts/local/dir/search?q=",
        "/api/hosts/local/dir/search",
    ] {
        let (status, body) = server.request("GET", path, None).await;
        assert_eq!(status, 200, "{path}：{body}");
        let result = 探した結果(&body);
        assert!(result.hits.is_empty(), "{path}：{body}");
        assert!(!result.truncated);
    }
}

#[tokio::test]
async fn 知らない_PC_宛ては_404_で断る() {
    let _home = sandbox_home();
    let server = common::TestServer::start_with(config_for("unknown")).await;

    let (status, body) = server
        .request(
            "GET",
            &format!(
                "/api/hosts/{}/dir/search?q=mix",
                "00000000-0000-0000-0000-000000000001"
            ),
            None,
        )
        .await;

    assert_eq!(status, 404, "{body}");
}
