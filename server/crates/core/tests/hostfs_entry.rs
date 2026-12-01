//! サイドバーからの作成・改名の口（`フォルダとファイルを追加できるようにしてほしい` 設計§5-1・§5-2・§10-3）。
//!
//! ローカルモードで、断りの状態コードと文面・成功時の `EntryRef`・ディスクの実体を
//! 1本ずつ確かめる。否定形の試験（根の外・鍵のファイル）は、**断りの理由がそこに在る**
//! ことを同じ文字列から示してから叩く——空の検査にしない。

#![allow(non_snake_case)]

mod common;

/// 使い捨ての作業場所。**実運用の場所を触らない。**
struct Sandbox(std::path::PathBuf);

impl Sandbox {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "agentdashboard-entry-{label}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("作業場所を作れること");
        Self(path)
    }

    fn path(&self) -> String {
        self.0.display().to_string()
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn config_for(label: &str) -> agentdashboard_core::config::Config {
    let dir = std::env::temp_dir().join(format!(
        "agentdashboard-entry-state-{label}-{}-{}",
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

/// `?` に載せる形へ。日本語のパスもそのまま来る。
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

async fn 作業場所を書ける場所にする(server: &common::TestServer, sandbox: &Sandbox) {
    server_core::db::settings::set_writable_roots(
        server.registry.db(),
        server_core::db::LOCAL_ACCOUNT_ID,
        &[sandbox.path()],
    )
    .await
    .expect("書ける場所を入れられること");
}

fn 作成の道(parent: &str, name: &str, kind: &str) -> String {
    format!(
        "/api/hosts/local/entry?path={}&name={}&kind={kind}",
        escape(parent),
        escape(name)
    )
}

fn 改名の道(path: &str, name: &str) -> String {
    format!(
        "/api/hosts/local/entry/rename?path={}&name={}",
        escape(path),
        escape(name)
    )
}

fn 作ったもの(body: &str) -> protocol::fs::EntryRef {
    serde_json::from_str(body).expect("EntryRef の JSON")
}

#[tokio::test]
async fn フォルダを作ると_一覧の行になってディスクに実体が出来る() {
    let server = common::TestServer::start_with(config_for("createdir")).await;
    let sandbox = Sandbox::new("createdir");
    作業場所を書ける場所にする(&server, &sandbox).await;

    let (status, body) = server
        .request(
            "POST",
            &作成の道(&sandbox.path(), "新しいフォルダ", "dir"),
            None,
        )
        .await;

    assert_eq!(status, 200, "{body}");
    let created = 作ったもの(&body);
    assert_eq!(created.kind, protocol::fs::EntryKind::Dir);
    assert_eq!(created.path, format!("{}/新しいフォルダ", sandbox.path()));
    assert!(
        std::path::Path::new(&created.path).is_dir(),
        "ディスクにフォルダが出来ていること：{body}"
    );
}

#[tokio::test]
async fn ファイルを作ると空で置かれる() {
    let server = common::TestServer::start_with(config_for("createfile")).await;
    let sandbox = Sandbox::new("createfile");
    作業場所を書ける場所にする(&server, &sandbox).await;

    let (status, body) = server
        .request("POST", &作成の道(&sandbox.path(), "メモ.md", "file"), None)
        .await;

    assert_eq!(status, 200, "{body}");
    let created = 作ったもの(&body);
    assert_eq!(created.kind, protocol::fs::EntryKind::File);
    let meta = std::fs::metadata(&created.path).expect("置かれたファイルが在ること");
    assert_eq!(meta.len(), 0, "空で作ること（中身は編集しない）：{body}");
}

#[tokio::test]
async fn 名前が空や区切り入りなら_文を添えて四〇〇で断る() {
    let server = common::TestServer::start_with(config_for("createbad")).await;
    let sandbox = Sandbox::new("createbad");
    作業場所を書ける場所にする(&server, &sandbox).await;

    for (name, 文) in [
        ("", "名前を入れてください"),
        ("a/b", "名前に / や \\ は使えません"),
        ("..", "「.」と「..」は名前として使えません"),
    ] {
        let (status, body) = server
            .request("POST", &作成の道(&sandbox.path(), name, "dir"), None)
            .await;
        assert_eq!(status, 400, "name = {name:?}: {body}");
        assert!(body.contains(文), "name = {name:?} の断り文：{body}");
    }
}

#[tokio::test]
async fn 知らないkindは四〇〇で断る() {
    let server = common::TestServer::start_with(config_for("createkind")).await;
    let sandbox = Sandbox::new("createkind");
    作業場所を書ける場所にする(&server, &sandbox).await;

    let (status, body) = server
        .request("POST", &作成の道(&sandbox.path(), "x", "txt"), None)
        .await;

    assert_eq!(status, 400, "{body}");
    assert!(body.contains("kind は dir か file です"), "{body}");
}

#[tokio::test]
async fn 許可した場所の外には作れない() {
    let server = common::TestServer::start_with(config_for("createout")).await;
    let sandbox = Sandbox::new("createout");
    作業場所を書ける場所にする(&server, &sandbox).await;

    // **理由がそこに在ることを先に示す**：許可の一覧に /etc は無い
    assert!(
        !sandbox.path().starts_with("/etc"),
        "許可したのは使い捨ての場所であること"
    );

    let (status, body) = server
        .request("POST", &作成の道("/etc", "あたらしい", "dir"), None)
        .await;

    assert_eq!(status, 403, "{body}");
    assert!(
        body.contains("/etc は、保存を許可した場所の外です"),
        "どこを断ったかを言うこと：{body}"
    );
    assert!(
        body.contains(&sandbox.path()),
        "どこなら作れるかを添えること：{body}"
    );
}

#[tokio::test]
async fn 同じ名前が既にあれば_上書きせずに四〇九で断る() {
    let server = common::TestServer::start_with(config_for("createexists")).await;
    let sandbox = Sandbox::new("createexists");
    作業場所を書ける場所にする(&server, &sandbox).await;

    let (status, body) = server
        .request(
            "POST",
            &作成の道(&sandbox.path(), "あるフォルダ", "dir"),
            None,
        )
        .await;
    assert_eq!(status, 200, "{body}");

    let (status, body) = server
        .request(
            "POST",
            &作成の道(&sandbox.path(), "あるフォルダ", "dir"),
            None,
        )
        .await;
    assert_eq!(status, 409, "2回目は上書きせず断ること：{body}");
    assert!(body.contains("は既にあります"), "{body}");
}

#[tokio::test]
async fn ハーネスの根の中の鍵のファイルは作れない() {
    let server = common::TestServer::start_with(config_for("createkey")).await;
    let harness = Sandbox::new("createkey-harness");

    // ハーネスの根を1つ足す。**鍵が住むのはここだけ**（設計§5-2）
    server_core::db::projects::add_with_kind(
        server.registry.db(),
        server_core::db::LOCAL_ACCOUNT_ID,
        None,
        &harness.path(),
        protocol::ws::ProjectKind::Harness,
        0,
    )
    .await
    .expect("ハーネスの根を足せること");

    // **理由がそこに在ることを先に示す**：作ろうとする場所はハーネスの根の中である
    let 宛先 = format!("{}/auth.json", harness.path());
    assert!(
        protocol::path::is_under(&harness.path(), &宛先),
        "宛先がハーネスの根の中であること"
    );

    let (status, body) = server
        .request(
            "POST",
            &作成の道(&harness.path(), "auth.json", "file"),
            None,
        )
        .await;

    assert_eq!(status, 403, "{body}");
    assert!(body.contains("鍵のファイルは画面から作れません"), "{body}");
    assert!(
        !std::path::Path::new(&宛先).exists(),
        "断ったときは実体も作らないこと"
    );
}

#[tokio::test]
async fn 名前を変えるとパスが変わり元は消える() {
    let server = common::TestServer::start_with(config_for("renameok")).await;
    let sandbox = Sandbox::new("renameok");
    作業場所を書ける場所にする(&server, &sandbox).await;

    let 元 = format!("{}/もとの名前.md", sandbox.path());
    std::fs::write(&元, "中身").expect("元を置けること");

    let (status, body) = server
        .request("POST", &改名の道(&元, "あとの名前.md"), None)
        .await;

    assert_eq!(status, 200, "{body}");
    let renamed = 作ったもの(&body);
    assert_eq!(renamed.path, format!("{}/あとの名前.md", sandbox.path()));
    assert_eq!(renamed.kind, protocol::fs::EntryKind::File);
    assert!(!std::path::Path::new(&元).exists(), "元は消えること");
    assert_eq!(
        std::fs::read_to_string(&renamed.path).expect("読めること"),
        "中身",
        "中身は変えないこと"
    );
}

#[tokio::test]
async fn 元が無い改名は四〇四で断る() {
    let server = common::TestServer::start_with(config_for("renamemissing")).await;
    let sandbox = Sandbox::new("renamemissing");
    作業場所を書ける場所にする(&server, &sandbox).await;

    let 元 = format!("{}/いない.md", sandbox.path());
    let (status, body) = server
        .request("POST", &改名の道(&元, "あたらしい.md"), None)
        .await;

    assert_eq!(status, 404, "{body}");
    assert!(
        body.contains("を開けません"),
        "PC の断りをそのまま返すこと：{body}"
    );
}

#[tokio::test]
async fn 許可した場所の外の改名は断る() {
    let server = common::TestServer::start_with(config_for("renameout")).await;
    let sandbox = Sandbox::new("renameout");
    作業場所を書ける場所にする(&server, &sandbox).await;

    let (status, body) = server
        .request("POST", &改名の道("/etc/passwd", "そと.md"), None)
        .await;

    assert_eq!(status, 403, "{body}");
    assert!(body.contains("保存を許可した場所の外です"), "{body}");
}

#[tokio::test]
async fn 鍵のファイルは元でも宛先でも名前を変えられない() {
    let server = common::TestServer::start_with(config_for("renamekey")).await;
    let harness = Sandbox::new("renamekey-harness");
    server_core::db::projects::add_with_kind(
        server.registry.db(),
        server_core::db::LOCAL_ACCOUNT_ID,
        None,
        &harness.path(),
        protocol::ws::ProjectKind::Harness,
        0,
    )
    .await
    .expect("ハーネスの根を足せること");

    let 元 = format!("{}/auth.json", harness.path());
    std::fs::write(&元, "{\"token\": \"x\"}").expect("鍵のファイルを置けること");

    // **元が鍵ファイル**：別名へ逃がしてから読ませる道を作らない（メインの判断）
    let (status, body) = server
        .request("POST", &改名の道(&元, "ふつうの名前.json"), None)
        .await;
    assert_eq!(status, 403, "元が鍵ファイルなら断ること：{body}");
    assert!(
        body.contains("鍵のファイルの名前は変えられません"),
        "{body}"
    );
    assert!(
        std::path::Path::new(&元).exists(),
        "断ったときは動かさないこと"
    );

    // **宛先が鍵ファイル**：普通のファイルを auth.json へ改名することも断る
    let ふつう = format!("{}/ふつう.json", harness.path());
    std::fs::write(&ふつう, "{}").expect("普通のファイルを置けること");
    let (status, body) = server
        .request("POST", &改名の道(&ふつう, "auth.json"), None)
        .await;
    assert_eq!(status, 403, "宛先が鍵ファイルなら断ること：{body}");
    assert!(
        body.contains("鍵のファイルの名前は変えられません"),
        "{body}"
    );
    assert!(
        std::path::Path::new(&ふつう).exists(),
        "断ったときは動かさないこと"
    );
}

#[tokio::test]
async fn 書ける根そのものの改名は四〇九で断る() {
    // 画面は根の名前変更を出さないが、API では通る。通すと、プロジェクトの登録が
    // 指す実体が消えて一覧が開けなくなる（コードレビューの指摘への対応）
    let server = common::TestServer::start_with(config_for("renameroot")).await;
    let sandbox = Sandbox::new("renameroot");
    作業場所を書ける場所にする(&server, &sandbox).await;

    let (status, body) = server
        .request("POST", &改名の道(&sandbox.path(), "あたらしい根"), None)
        .await;

    assert_eq!(status, 409, "根そのものの改名は断ること：{body}");
    assert!(body.contains("根は名前を変えられません"), "{body}");
    assert!(
        std::path::Path::new(&sandbox.path()).is_dir(),
        "断ったときは動かさないこと"
    );
}

fn 削除の道(path: &str) -> String {
    format!("/api/hosts/local/entry?path={}", escape(path))
}

#[tokio::test]
async fn ファイルを消すと実体が消える() {
    let server = common::TestServer::start_with(config_for("deleteok")).await;
    let sandbox = Sandbox::new("deleteok");
    作業場所を書ける場所にする(&server, &sandbox).await;

    let 対象 = format!("{}/消す.md", sandbox.path());
    std::fs::write(&対象, "中身").expect("置けること");

    let (status, body) = server.request("DELETE", &削除の道(&対象), None).await;

    assert_eq!(status, 200, "{body}");
    let deleted = 作ったもの(&body);
    assert_eq!(deleted.path, 対象, "呼び出し側の綴りを返すこと");
    assert_eq!(deleted.kind, protocol::fs::EntryKind::File);
    assert!(!std::path::Path::new(&対象).exists(), "実体が消えること");
}

#[tokio::test]
async fn 空のフォルダは消せるが_中身のあるフォルダは四〇九で断る() {
    let server = common::TestServer::start_with(config_for("deletedir")).await;
    let sandbox = Sandbox::new("deletedir");
    作業場所を書ける場所にする(&server, &sandbox).await;

    let 空 = format!("{}/空", sandbox.path());
    std::fs::create_dir(&空).expect("作れること");
    let (status, body) = server.request("DELETE", &削除の道(&空), None).await;
    assert_eq!(status, 200, "{body}");
    assert!(!std::path::Path::new(&空).exists());

    let 中身あり = format!("{}/中身あり", sandbox.path());
    std::fs::create_dir(&中身あり).expect("作れること");
    std::fs::write(format!("{中身あり}/a.md"), "x").expect("置けること");

    let (status, body) = server.request("DELETE", &削除の道(&中身あり), None).await;
    assert_eq!(status, 409, "中身のあるフォルダは断ること：{body}");
    assert!(body.contains("中が空ではありません"), "{body}");
    assert!(
        std::path::Path::new(&中身あり).join("a.md").exists(),
        "中身は残ること（再帰削除しない）"
    );
}

#[tokio::test]
async fn 無いものの削除は四〇四で断る() {
    let server = common::TestServer::start_with(config_for("deletemissing")).await;
    let sandbox = Sandbox::new("deletemissing");
    作業場所を書ける場所にする(&server, &sandbox).await;

    let 対象 = format!("{}/いない.md", sandbox.path());
    let (status, body) = server.request("DELETE", &削除の道(&対象), None).await;

    assert_eq!(status, 404, "{body}");
}

#[tokio::test]
async fn 許可した場所の外は削除できない() {
    let server = common::TestServer::start_with(config_for("deleteoutside")).await;
    let sandbox = Sandbox::new("deleteoutside");
    作業場所を書ける場所にする(&server, &sandbox).await;

    let 外 = sandbox.0.join("..").join(format!(
        "deleteoutside-{}-{}.md",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::write(&外, "x").expect("置けること");

    let (status, body) = server
        .request("DELETE", &削除の道(&外.display().to_string()), None)
        .await;

    assert_eq!(status, 403, "{body}");
    assert!(外.exists(), "断ったときは消さないこと");
    let _ = std::fs::remove_file(&外);
}

#[tokio::test]
async fn 書ける根そのものは四〇九で断る() {
    let server = common::TestServer::start_with(config_for("deleteroot")).await;
    let sandbox = Sandbox::new("deleteroot");
    作業場所を書ける場所にする(&server, &sandbox).await;

    let (status, body) = server
        .request("DELETE", &削除の道(&sandbox.path()), None)
        .await;

    assert_eq!(status, 409, "根そのものは消せないこと：{body}");
    assert!(body.contains("根は消せません"), "{body}");
    assert!(std::path::Path::new(&sandbox.path()).is_dir(), "残ること");
}

#[tokio::test]
async fn ハーネスの根の中の鍵のファイルは消せない() {
    let server = common::TestServer::start_with(config_for("deletekey")).await;
    let harness = Sandbox::new("deletekey-harness");

    server_core::db::projects::add_with_kind(
        server.registry.db(),
        server_core::db::LOCAL_ACCOUNT_ID,
        None,
        &harness.path(),
        protocol::ws::ProjectKind::Harness,
        0,
    )
    .await
    .expect("ハーネスの根を足せること");

    let 宛先 = format!("{}/auth.json", harness.path());
    std::fs::write(&宛先, "{}").expect("置けること");
    assert!(
        protocol::path::is_under(&harness.path(), &宛先),
        "対象がハーネスの根の中であること"
    );

    let (status, body) = server.request("DELETE", &削除の道(&宛先), None).await;

    assert_eq!(status, 403, "{body}");
    assert!(body.contains("鍵のファイルは画面から消せません"), "{body}");
    assert!(std::path::Path::new(&宛先).exists(), "消さないこと");
}
