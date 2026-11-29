//! 受け口ごとの本文の上限と、超えたときの日本語の断り
//! （`入力欄から2MBを超える画像を送れず、英語のエラーが出る`）。
//!
//! axum は上限を書かないと本文を 2 MiB で切り、英語の 413 を返す。今まで 2 MiB を超える
//! 本文を本物の口へ通す試験が1本も無く、画像の口がその壁に当たっていることに気づけなかった。
//!
//! 添付の口は今、カードが在るかを見ていない（原因調査の「別に見つけたこと」）。
//! そのため試験のカードの番号は、どのカードにも当たらない新しい UUID にしている。

#![allow(non_snake_case)]

mod common;

const MIB: usize = 1024 * 1024;

/// 使い捨ての作業場所。**実運用の場所を触らない。**
struct Sandbox(std::path::PathBuf);

impl Sandbox {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "agentdashboard-body-{label}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("作業場所を作れること");
        Self(path)
    }

    fn file(&self, name: &str, body: &[u8]) -> String {
        let path = self.0.join(name);
        std::fs::write(&path, body).expect("置けること");
        path.display().to_string()
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn config_for(label: &str) -> agentdashboard_core::config::Config {
    let dir = std::env::temp_dir().join(format!(
        "agentdashboard-body-state-{label}-{}-{}",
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

/// `?path=` に載せる形へ。日本語のパスがそのまま来る。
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

/// 1x1 の PNG の頭（署名の8バイト）＋ 0 埋めで、指定のバイト数ちょうどにする。中身は誰も見ない。
fn 画像(bytes: usize) -> Vec<u8> {
    let mut body = b"\x89PNG\r\n\x1a\n".to_vec();
    body.resize(bytes, 0);
    body
}

/// 添付の口の道。カードは在るかを見られないので、新しい番号でよい。
fn 添付の道() -> String {
    format!("/api/hosts/local/attachments?card={}", uuid::Uuid::new_v4())
}

/// 指定のバイト数ちょうどの、UTF-8 として正しい文。
fn 文(bytes: usize) -> Vec<u8> {
    let unit = "あいう\n".as_bytes();
    let mut body = Vec::with_capacity(bytes + unit.len());
    while body.len() + unit.len() <= bytes {
        body.extend_from_slice(unit);
    }
    body.resize(bytes, b'a');
    body
}

/// 書ける場所へ置いた `.md` を読んで、書き戻しの道（`PUT …/file?path=…&stamp=…`）を返す。
async fn 書き戻しの道(server: &common::TestServer, path: &str) -> String {
    let (status, body) = server
        .get(&format!("/api/hosts/local/file?path={}", escape(path)))
        .await;
    assert_eq!(status, 200, "{body}");
    let content: protocol::fs::FileContent = serde_json::from_str(&body).expect("JSON");
    assert!(content.writable, "書ける場所のファイルであること：{body}");
    format!(
        "/api/hosts/local/file?path={}&stamp={}",
        escape(path),
        escape(&content.stamp)
    )
}

async fn 作業場所を書ける場所にする(server: &common::TestServer, sandbox: &Sandbox) {
    server_core::db::settings::set_writable_roots(
        server.registry.db(),
        server_core::db::LOCAL_ACCOUNT_ID,
        &[sandbox.0.display().to_string()],
    )
    .await
    .expect("書ける場所を入れられること");
}

#[tokio::test]
async fn 二メビバイトを超える添付も受け口を通って置かれる() {
    let server = common::TestServer::start_with(config_for("attach3")).await;

    let response = server
        .send_bytes("POST", &添付の道(), "image/png", 画像(3 * MIB))
        .await;

    let text = String::from_utf8_lossy(&response.body).into_owned();
    assert_eq!(response.status, 200, "{text}");
    let written: protocol::fs::WrittenBlob = serde_json::from_slice(&response.body).expect("JSON");
    assert_eq!(written.bytes, (3 * MIB) as u64);
    let meta = std::fs::metadata(&written.path).expect("置かれたファイルが在ること");
    assert_eq!(
        meta.len(),
        (3 * MIB) as u64,
        "置かれた大きさが同じであること"
    );
}

#[tokio::test]
async fn 上限ちょうどの添付は置ける() {
    let server = common::TestServer::start_with(config_for("attachmax")).await;
    // 既定の上限（設定を変えていないとき）ちょうど
    let limit = protocol::fs::DEFAULT_IMAGE_UPLOAD_MAX_BYTES as usize;

    let response = server
        .send_bytes("POST", &添付の道(), "image/png", 画像(limit))
        .await;

    let text = String::from_utf8_lossy(&response.body).into_owned();
    assert_eq!(response.status, 200, "{text}");
    let written: protocol::fs::WrittenBlob = serde_json::from_slice(&response.body).expect("JSON");
    assert_eq!(written.bytes, protocol::fs::DEFAULT_IMAGE_UPLOAD_MAX_BYTES);
}

#[tokio::test]
async fn 上限を超える添付は日本語で断る() {
    let server = common::TestServer::start_with(config_for("attachover")).await;
    let limit = protocol::fs::DEFAULT_IMAGE_UPLOAD_MAX_BYTES as usize;

    let response = server
        .send_bytes("POST", &添付の道(), "image/png", 画像(limit + 1))
        .await;

    let text = String::from_utf8_lossy(&response.body).into_owned();
    assert_eq!(response.status, 413, "{text}");
    assert!(text.contains("大きすぎ"), "日本語で断ること：{text}");
    assert!(
        text.contains(&protocol::fs::limit_label(
            protocol::fs::DEFAULT_IMAGE_UPLOAD_MAX_BYTES
        )),
        "上限の大きさを言うこと：{text}"
    );
    assert!(text.contains("10 MB"), "いまの上限を言うこと：{text}");
    assert!(
        text.contains("設定"),
        "設定で上げられることを案内すること：{text}"
    );
    assert!(
        !text.contains("Failed to buffer") && !text.contains("length limit"),
        "英語の部品の文を返さないこと：{text}"
    );
}

#[tokio::test]
async fn 二メビバイトを超えるメモの画像も置ける() {
    let server = common::TestServer::start_with(config_for("memo3")).await;

    let response = server
        .send_bytes("POST", "/api/memo-blobs", "image/png", 画像(3 * MIB))
        .await;

    let text = String::from_utf8_lossy(&response.body).into_owned();
    assert_eq!(response.status, 200, "{text}");
    let answer: serde_json::Value = serde_json::from_slice(&response.body).expect("JSON");
    assert_eq!(answer["bytes"], (3 * MIB) as u64, "{text}");
    assert!(
        answer["url"]
            .as_str()
            .is_some_and(|url| url.starts_with("/api/memo-blobs/")),
        "{text}"
    );
}

#[tokio::test]
async fn 上限を超えるメモの画像は日本語で断る() {
    let server = common::TestServer::start_with(config_for("memoover")).await;
    let limit = protocol::fs::DEFAULT_IMAGE_UPLOAD_MAX_BYTES as usize;

    let response = server
        .send_bytes("POST", "/api/memo-blobs", "image/png", 画像(limit + 1))
        .await;

    let text = String::from_utf8_lossy(&response.body).into_owned();
    assert_eq!(response.status, 413, "{text}");
    assert!(text.contains("大きすぎ"), "日本語で断ること：{text}");
    assert!(text.contains("10 MB"), "いまの上限を言うこと：{text}");
    assert!(
        !text.contains("Failed to buffer") && !text.contains("length limit"),
        "英語の部品の文を返さないこと：{text}"
    );
}

/// 画素数（幅×高さ）だけを名乗る小さな PNG。中身は空で、読む側はヘッダしか見ない。
fn 画素数だけのpng(幅: u32, 高さ: u32) -> Vec<u8> {
    let mut body = b"\x89PNG\r\n\x1a\n".to_vec();
    body.extend_from_slice(&[0, 0, 0, 13]);
    body.extend_from_slice(b"IHDR");
    body.extend_from_slice(&幅.to_be_bytes());
    body.extend_from_slice(&高さ.to_be_bytes());
    body.extend_from_slice(&[8, 6, 0, 0, 0]);
    // CRC（読む側は見ない）
    body.extend_from_slice(&[0, 0, 0, 0]);
    body.extend_from_slice(&[0, 0, 0, 0]);
    body.extend_from_slice(b"IEND");
    body.extend_from_slice(&[0xAE, 0x42, 0x60, 0x82]);
    body
}

#[tokio::test]
async fn 画素数が多すぎる添付は置く前に日本語で断る() {
    let server = common::TestServer::start_with(config_for("pixelsover")).await;

    let response = server
        .send_bytes(
            "POST",
            &添付の道(),
            "image/png",
            画素数だけのpng(16384, 16384),
        )
        .await;

    let text = String::from_utf8_lossy(&response.body).into_owned();
    assert_eq!(response.status, 422, "{text}");
    assert!(text.contains("16384×16384"), "画素数を言うこと：{text}");
    assert!(text.contains("画素"), "日本語で断ること：{text}");
}

#[tokio::test]
async fn 画素数の上限ちょうどの添付は置ける() {
    let server = common::TestServer::start_with(config_for("pixelsmax")).await;

    let response = server
        .send_bytes(
            "POST",
            &添付の道(),
            "image/png",
            画素数だけのpng(16383, 16383),
        )
        .await;

    let text = String::from_utf8_lossy(&response.body).into_owned();
    assert_eq!(response.status, 200, "{text}");
}

#[tokio::test]
async fn 横長でも画素数が上限以下なら置ける() {
    let server = common::TestServer::start_with(config_for("pixelswide")).await;

    let response = server
        .send_bytes(
            "POST",
            &添付の道(),
            "image/png",
            画素数だけのpng(12000, 3000),
        )
        .await;

    let text = String::from_utf8_lossy(&response.body).into_owned();
    assert_eq!(response.status, 200, "{text}");
}

/// 設定で上限を変える（`PUT /api/settings`）。
async fn 画像の上限を変える(server: &common::TestServer, bytes: u64) {
    let (status, body) = server
        .put(
            "/api/settings",
            &format!(r#"{{"image_upload_max_bytes":{bytes}}}"#),
        )
        .await;
    assert_eq!(status, 200, "{body}");
}

#[tokio::test]
async fn 設定で上げると_既定を超える添付も置ける() {
    let server = common::TestServer::start_with(config_for("attachraised")).await;
    画像の上限を変える(&server, 20 * MIB as u64).await;

    let response = server
        .send_bytes("POST", &添付の道(), "image/png", 画像(15 * MIB))
        .await;

    let text = String::from_utf8_lossy(&response.body).into_owned();
    assert_eq!(response.status, 200, "{text}");
    let written: protocol::fs::WrittenBlob = serde_json::from_slice(&response.body).expect("JSON");
    assert_eq!(written.bytes, (15 * MIB) as u64);
}

#[tokio::test]
async fn 設定で上げると_既定を超えるメモの画像も置ける() {
    let server = common::TestServer::start_with(config_for("memoraised")).await;
    画像の上限を変える(&server, 20 * MIB as u64).await;

    let response = server
        .send_bytes("POST", "/api/memo-blobs", "image/png", 画像(15 * MIB))
        .await;

    let text = String::from_utf8_lossy(&response.body).into_owned();
    assert_eq!(response.status, 200, "{text}");
    let answer: serde_json::Value = serde_json::from_slice(&response.body).expect("JSON");
    assert_eq!(answer["bytes"], (15 * MIB) as u64, "{text}");
}

#[tokio::test]
async fn 天井を超える添付は_設定に関係なく日本語で断る() {
    let server = common::TestServer::start_with(config_for("attachcap")).await;
    画像の上限を変える(&server, protocol::fs::MAX_BLOB_BYTES).await;
    let limit = protocol::fs::MAX_BLOB_BYTES as usize;

    let response = server
        .send_bytes("POST", &添付の道(), "image/png", 画像(limit + 1))
        .await;

    let text = String::from_utf8_lossy(&response.body).into_owned();
    assert_eq!(response.status, 413, "{text}");
    assert!(text.contains("大きすぎ"), "日本語で断ること：{text}");
    assert!(text.contains("100 MB"), "天井の大きさを言うこと：{text}");
    assert!(
        !text.contains("Failed to buffer") && !text.contains("length limit"),
        "英語の部品の文を返さないこと：{text}"
    );
}

#[tokio::test]
async fn 二メビバイトを超える中身も書き戻せる() {
    let sandbox = Sandbox::new("write25");
    let before = 文(2 * MIB + MIB / 2);
    let path = sandbox.file("大きい.md", &before);
    let server = common::TestServer::start_with(config_for("write25")).await;
    作業場所を書ける場所にする(&server, &sandbox).await;
    let route = 書き戻しの道(&server, &path).await;

    let mut after = before.clone();
    after[0..3].copy_from_slice("ん".as_bytes());
    assert_ne!(after, before, "中身を変えてあること");
    let response = server
        .send_bytes("PUT", &route, "text/plain; charset=utf-8", after.clone())
        .await;

    let text = String::from_utf8_lossy(&response.body).into_owned();
    assert_eq!(response.status, 200, "{text}");
    assert!(
        std::fs::read(&path).expect("読めること") == after,
        "ファイルの中身が送った文になっていること"
    );
}

#[tokio::test]
async fn 書き戻せる大きさを超える中身は日本語で断る() {
    let sandbox = Sandbox::new("write4");
    let path = sandbox.file("小さい.md", "# 見出し\n".as_bytes());
    let server = common::TestServer::start_with(config_for("write4")).await;
    作業場所を書ける場所にする(&server, &sandbox).await;
    let route = 書き戻しの道(&server, &path).await;

    let response = server
        .send_bytes("PUT", &route, "text/plain; charset=utf-8", 文(4 * MIB + 1))
        .await;

    let text = String::from_utf8_lossy(&response.body).into_owned();
    assert_eq!(response.status, 413, "{text}");
    assert!(text.contains("大きすぎ"), "日本語で断ること：{text}");
    assert!(text.contains("4 MB"), "上限の大きさを言うこと：{text}");
    assert!(
        !text.contains("Failed to buffer") && !text.contains("length limit"),
        "英語の部品の文を返さないこと：{text}"
    );
    assert_eq!(
        std::fs::read_to_string(&path).expect("読めること"),
        "# 見出し\n",
        "ファイルの中身は元のままであること"
    );
}

#[tokio::test]
async fn ほかの口の本文の上限は広げていない() {
    // **全体の上限を広げていない**ことの見張り。画像の口・書き戻しの口にだけ口ごとに書くので、
    // ほかの口は axum の既定（2 MiB）のまま断る。直す前も後も 413 のはず
    let server = common::TestServer::start_with(config_for("others")).await;
    let head = r#"{"path":""#;
    let tail = r#""}"#;
    let mut body = head.as_bytes().to_vec();
    body.resize(2 * MIB + 1 - tail.len(), b'a');
    body.extend_from_slice(tail.as_bytes());
    assert_eq!(body.len(), 2 * MIB + 1);

    let response = server
        .send_bytes("POST", "/api/projects", "application/json", body)
        .await;

    let text = String::from_utf8_lossy(&response.body).into_owned();
    assert_eq!(response.status, 413, "{text}");
}
