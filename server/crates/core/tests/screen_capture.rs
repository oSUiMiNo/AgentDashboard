//! 本物の TUI の画面を採る（ローカルイシュー「送信以外の操作も Ctrl+Enter になっている」
//! テスト計画フェーズ1）。
//!
//! # 何のために在るか
//!
//! ブラウザの Enter を「改行」と「確定」で振り分けるには、**いま選択ダイアログが出ているか**
//! を画面から見分ける必要がある（同イシュー設計§4）。その目印を推測で決めると、実物に
//! 当たらないか、当たってはいけない画面にまで当たる。だから**実物の画面を1度だけ採って**、
//! それを判定の材料にする。
//!
//! 採るのは5種。前の3つが「選択待ち」、後ろの2つは**当たってはいけない側**の材料である。
//!
//! | ファイル | 何の画面か |
//! |---|---|
//! | `trust.txt` | フォルダ信頼の確認 |
//! | `permission.txt` | 権限確認 |
//! | `rewind.txt` | `/rewind` のメニュー |
//! | `welcome.txt` | 起動直後（**What's new に `trust` の語が出る**ことがある） |
//! | `after-turn.txt` | 普通に会話しているだけの画面 |
//!
//! # 実行方法
//!
//! ```text
//! make capture-screens
//! ```
//!
//! `#[ignore]` を付けてあるうえ、**`make test-cli` の通しには入らない**（あちらは
//! `--test real_cli` で対象を絞っている）。採取は一度きりで足りるので、通しのたびに
//! クォータを使わせない。
//!
//! # 置き場所
//!
//! 既定は**リポジトリの外**（一時ディレクトリ）。`AGENTDASHBOARD_SCREEN_CAPTURE_DIR` で
//! 変えられる。**匿名化と残存検査を通ったものだけを `fixtures/` へ置く**——本リポジトリは
//! 公開で、claude の TUI は起動直後の枠にログイン中のアカウントを出す（PJTガイドライン）。

mod common;

use agentdashboard_core::client;
use agentdashboard_core::config::Config;
use protocol::SessionStatus;
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::time::Instant;

/// 本物の CLI は考える時間があるので長めに待つ。（出所：`tests/real_cli.rs`）
const CLI_TIMEOUT: Duration = Duration::from_secs(180);

/// 画面を採る大きさ。既定は `session screen` と揃える（CLI設計§9-1）。
///
/// **環境変数で変えられる。** 判定は「最終行から N 行以内」で窓を切るので、
/// **採ったときの大きさが判定の当たり外れを決める**。スマホは 120×40 とはまるで
/// 違う形（実測で 47×18 前後）なので、そちらでも採れないと**広い端末でしか
/// 確かめていない判定**になる。
fn cols() -> u16 {
    size_from_env("AGENTDASHBOARD_SCREEN_CAPTURE_COLS", 120)
}

fn rows() -> u16 {
    size_from_env("AGENTDASHBOARD_SCREEN_CAPTURE_ROWS", 40)
}

fn size_from_env(name: &str, fallback: u16) -> u16 {
    std::env::var(name)
        .ok()
        .and_then(|raw| raw.parse::<u16>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(fallback)
}

// ---------------------------------------------------------------------------
// ここから4つは `tests/real_cli.rs` からの写し。
//
// 統合テストのバイナリどうしは import できないので写すしかない。**削らずそのまま写す**
// ——「最小限」へ削ると、削った部分が実は要件だったときに写した先だけが壊れ、原因が元との
// 差分を見るまで分からない（PJTガイドライン）。元が変わったらこちらも直す。
// ---------------------------------------------------------------------------

/// 使い捨ての作業ディレクトリ。テストが終わったら丸ごと消す。（出所：`tests/real_cli.rs`）
struct WorkDir(PathBuf);

impl WorkDir {
    fn new(name: &str) -> Self {
        // **親を差し替えられるようにしてある。** claude はフォルダ単位で信頼を覚えるが
        // （`~/.claude.json` の `hasTrustDialogAccepted`）、`/tmp` 配下では新しい名前でも
        // 信頼の確認が出ないことを実測した。あの画面を採りたいときは、この環境変数で
        // ホーム配下など別の場所を指す。
        let root = std::env::var("AGENTDASHBOARD_SCREEN_CAPTURE_WORKROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir().join("agentdashboard-screen-capture"));
        let path = root.join(format!("{name}-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&path).expect("作業ディレクトリを作れること");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }

    fn as_str(&self) -> String {
        self.0.to_string_lossy().into_owned()
    }
}

impl Drop for WorkDir {
    fn drop(&mut self) {
        // 落ちたときは消さない。中身を読みに行くため（出所：`tests/real_cli.rs`）
        if std::thread::panicking() {
            eprintln!(
                "落ちたので作業ディレクトリを残します（調べるならここ）: {}",
                self.0.display()
            );
            return;
        }
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 権限確認が必ず出るようにした claude を起動するラッパー。（出所：`tests/real_cli.rs`）
fn claude_wrapper(dir: &WorkDir, extra: &[&str]) -> PathBuf {
    let path = dir.path().join("claude-wrapper.sh");
    let args = extra.join(" ");
    std::fs::write(&path, format!("#!/bin/sh\nexec claude {args} \"$@\"\n"))
        .expect("ラッパーを書き出せること");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))
            .expect("実行権限を付けられること");
    }
    path
}

/// `session screen` 相当でいまの画面をテキストにする。（出所：`tests/real_cli.rs`）
///
/// **ここが要点**：`render_screen` は vt100 を通すので、返るのは**レンダリング済みの画面**
/// ——ブラウザの xterm がバッファに持っているものと同じ性質のテキストになる（設計§2）。
/// だから採ったものがそのまま web 側の判定の材料になる。
async fn cli_screen_text(target: &client::Target, prefix: &str) -> String {
    let shot = client::screen(target, prefix, cols(), rows())
        .await
        .expect("画面を受け取れること");
    client::render::render_screen(&shot.payload, shot.rows, shot.cols)
}

/// CLI の一覧でカードが目的の形になるまで待つ。（出所：`tests/real_cli.rs`）
async fn wait_via_cli(
    target: &client::Target,
    card: &str,
    what: &str,
    matches: impl Fn(&protocol::SessionMeta) -> bool,
) -> protocol::SessionMeta {
    let deadline = Instant::now() + CLI_TIMEOUT;
    loop {
        let (list, _) = client::sessions(target).await.expect("一覧を引けること");
        if let Some(meta) = list
            .iter()
            .find(|meta| meta.card_id.to_string() == card)
            .filter(|meta| matches(meta))
        {
            return meta.clone();
        }
        if Instant::now() >= deadline {
            let screen = cli_screen_text(target, &card[..8]).await;
            panic!("{CLI_TIMEOUT:?} 以内に {what} になりませんでした。実際の画面:\n{screen}");
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
}

/// 指示を送る前に、画面が落ち着くまで待つ。（出所：`tests/real_cli.rs`）
async fn wait_screen_settled(target: &client::Target, prefix: &str) -> String {
    let deadline = Instant::now() + CLI_TIMEOUT;
    let mut previous = String::new();
    loop {
        let text = cli_screen_text(target, prefix).await;
        if !previous.is_empty() && text == previous && text.contains("❯") {
            return text;
        }
        assert!(
            Instant::now() < deadline,
            "{CLI_TIMEOUT:?} 以内に画面が落ち着きませんでした: {text}"
        );
        previous = text;
        tokio::time::sleep(Duration::from_millis(700)).await;
    }
}

// ---------------------------------------------------------------------------
// ここからが採取そのもの
// ---------------------------------------------------------------------------

/// フォルダ信頼の確認を見分ける目印。
///
/// **`do you trust` では当たらない。** 実物の文言は
/// `Quick safety check: Is this a project you created or one you trust?` で、
/// `do you trust` という並びはどこにも無い（v2.1.228 で実測）。`real_cli.rs` もかつてその綴りで
/// 照合していて、**信頼済みのフォルダで走る限り素通りしていた**（いまは `common` の
/// `shows_trust_prompt` で、同じ語を見る）。
///
/// ここでは `session/selfheal` が実績を持っている綴り（`trust this folder`）を採り、
/// 問いかけの側（`one you trust`）も併せ持つ。**複数持ち、どれか1つでも当たれば**という
/// 作法（設計§4）は、この族の照合そのものに要る。
const TRUST_MARKERS: [&str; 2] = ["trust this folder", "one you trust"];

/// 信頼の確認が消えるまで、画面を読み直しながら1手ずつ答える（確定は「信頼する」の上でだけ）。
async fn answer_trust_until_gone(target: &client::Target, prefix: &str) {
    let mut answer = common::TrustAnswer::default();
    let deadline = Instant::now() + CLI_TIMEOUT;
    loop {
        let text = cli_screen_text(target, prefix).await;
        let lower = text.to_lowercase();
        if !TRUST_MARKERS.iter().any(|marker| lower.contains(marker)) {
            return;
        }
        common::answer_trust_by_keys(target, prefix, &text, &mut answer).await;
        assert!(
            Instant::now() < deadline,
            "{CLI_TIMEOUT:?} 以内に信頼確認が消えませんでした: {text}"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// 採った画面の置き場所。**既定はリポジトリの外**（PJTガイドライン）。
fn capture_dir() -> PathBuf {
    let dir = std::env::var("AGENTDASHBOARD_SCREEN_CAPTURE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir().join("agentdashboard-screens"));
    std::fs::create_dir_all(&dir).expect("置き場所を作れること");
    dir
}

/// 1枚を書き出す。**空の画面は採れたことにしない**——採取の失敗を「採れた」と記録すると、
/// あとで目印を数えるときに「その画面には目印が無い」という誤った結論になる。
fn save(dir: &Path, name: &str, text: &str) {
    assert!(
        text.trim().len() > 32,
        "{name} の画面が空に近いので採取できていません（{} 文字）",
        text.trim().len()
    );
    let path = dir.join(format!("{name}.txt"));
    std::fs::write(&path, text).expect("画面を書き出せること");
    println!("採取: {} （{} 文字）", path.display(), text.chars().count());
}

/// 選択ダイアログが出ている画面を、当たってはいけない側の画面と合わせて実物から採る。
///
/// **1セッションで5枚を採る。** 起こす回数を増やすとそのぶんクォータを使うので、
/// 1本の流れの中で採れるものは全部そこで採る。
#[tokio::test]
#[ignore = "本物の claude を起動し、アカウントのクォータを消費する（make capture-screens）"]
async fn 選択待ちの画面と_そうでない画面を実物から採る() {
    let out = capture_dir();
    let dir = WorkDir::new("markers");
    // モデルは haiku 固定でクォータを抑える。利用者のグローバル設定は外す——フックや
    // スキルが割り込むと画面の判定が狂う（PJTガイドライン）
    let program = claude_wrapper(
        &dir,
        &["--model", "haiku", "--setting-sources", "project,local"],
    );
    let server = common::TestServer::start_with_program(
        Config::default(),
        program.to_string_lossy().into_owned(),
    )
    .await;
    let target =
        client::Target::from_url(&format!("http://{}", server.addr)).expect("接続先を読めること");

    let spawned = client::spawn(&target, &dir.as_str(), None, None)
        .await
        .expect("CLI から起こせること");
    let card = spawned.human.clone();
    let prefix = &card[..8];

    // --- 1枚目：フォルダ信頼の確認 -------------------------------------------
    // 使い捨てのフォルダなので出るはず。**照合はダイアログの文言で行う**——裸の `trust`
    // では welcome の What's new にも当たる（実CLI で実測済み）
    let deadline = Instant::now() + CLI_TIMEOUT;
    let mut trust_seen = false;
    loop {
        let text = cli_screen_text(&target, prefix).await;
        let lower = text.to_lowercase();
        // **信頼確認の判定を先に置く。** あの画面も `❯ Yes, I trust this folder` を
        // 持つので、下の「入力欄が出た」の分岐が先だと必ずそちらへ落ちる
        if TRUST_MARKERS.iter().any(|marker| lower.contains(marker)) {
            save(&out, "trust", &text);
            trust_seen = true;
            break;
        }
        if lower.contains("welcome back") || text.contains("❯") {
            eprintln!("警告: 信頼確認が出ませんでした（既に信頼済みのフォルダ？）");
            break;
        }
        assert!(
            Instant::now() < deadline,
            "{CLI_TIMEOUT:?} 以内に信頼確認も起動後の画面も読めませんでした: {text}"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    if trust_seen {
        answer_trust_until_gone(&target, prefix).await;
    }

    wait_via_cli(&target, &card, "入力待ち", |meta| {
        meta.status == SessionStatus::WaitingInput
    })
    .await;

    // --- 2枚目：起動直後（当たってはいけない側）-------------------------------
    let welcome = wait_screen_settled(&target, prefix).await;
    save(&out, "welcome", &welcome);

    // --- 3枚目：権限確認 -----------------------------------------------------
    // **副作用のある操作を頼む**——`echo` のような読み取り専用に見えるものは版によっては
    // 確認なしで通り、確かめたい画面が1度も出ない（実CLI で実測済み）
    client::send_input(
        &target,
        prefix,
        "report.txt というファイルを作って、中身は ok の1行にして。",
        false,
        5,
    )
    .await
    .expect("指示を送れること");
    wait_via_cli(&target, &card, "権限確認待ち", |meta| {
        meta.status == SessionStatus::WaitingPermission
    })
    .await;
    let permission = cli_screen_text(&target, prefix).await;
    save(&out, "permission", &permission);

    client::send_keys(&target, prefix, &["enter".to_string()])
        .await
        .expect("許可を送れること");
    wait_via_cli(&target, &card, "入力待ちへ戻る", |meta| {
        meta.status == SessionStatus::WaitingInput
    })
    .await;

    // --- 4枚目：普通に会話しているだけの画面（当たってはいけない側）------------
    let after_turn = wait_screen_settled(&target, prefix).await;
    save(&out, "after-turn", &after_turn);

    // --- 5枚目：`/rewind` のメニュー -----------------------------------------
    client::send_input(&target, prefix, "/rewind", false, 5)
        .await
        .expect("メニューを開けること");
    // メニューは状態を変えないので、**画面が変わったこと**で待つ
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut rewind = String::new();
    loop {
        let text = cli_screen_text(&target, prefix).await;
        if text != after_turn && text.trim().len() > 32 {
            rewind = text;
            break;
        }
        if Instant::now() >= deadline {
            eprintln!("警告: /rewind のメニューが出ませんでした。この1枚は採れていません");
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    if !rewind.is_empty() {
        save(&out, "rewind", &rewind);
        // 閉じる（確定させない——巻き戻すとこのセッションの状態が変わる）
        client::send_keys(&target, prefix, &["esc".to_string()])
            .await
            .expect("メニューを閉じられること");
    }

    client::kill(&target, prefix).await.expect("終了できること");
    client::archive(&target, prefix).await.expect("外せること");

    println!("\n採取先: {}", out.display());
    println!("**匿名化と残存検査を通してから fixtures へ置くこと**");
}

/// 判定を直すために足りない画面を採る（ローカルイシュー「スマホで方向キーが要る場面に
/// 十字ボタンを出す」テスト計画フェーズ1）。
///
/// 既存の5枚は「選択待ちか、そうでないか」を分けるための材料だった。こちらは
/// **判定を直したときに、直したところが効いていることを確かめるための材料**である。
///
/// | ファイル | 何の画面か | 何の材料になるか |
/// |---|---|---|
/// | `multi-select.txt` | 未承認の MCP サーバの一括承認 | **既存の目印が2つとも外れる**（`Esc to reject all`・番号なし） |
/// | `working.txt` | 作業中 | **陰性対照。** `esc to interrupt` を選択待ちと読んではいけない |
/// | `numbered-echo.txt` | 番号で始まる発言のエコー | **字下げ0 の `❯ 1. …`** ——出荷済みの誤爆の実物 |
///
/// 別の関数にしてあるのは、1枚目が**別の作業ディレクトリ**（`.mcp.json` を置いたもの）を
/// 要求するためで、既存の流れへ差し込むと採れているものまで巻き添えにする。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "本物の claude を起動し、アカウントのクォータを消費する（make capture-screens）"]
async fn 判定を直すために足りない画面を実物から採る() {
    let out = capture_dir();

    // --- 1枚目：未承認の MCP サーバの一括承認 ---------------------------------
    //
    // **サーバが実在しなくてよい。** 承認を聞かれるのは起動するより前なので、
    // 名前だけ書いてあれば画面は出る
    //
    // **既に採れているものは採り直さない。** 3枚のうち1枚でも失敗すると全部やり直しに
    // なるが、採り直す理由が無いものに本物の claude を起こすのは、そのぶんクォータを
    // 捨てるだけである
    if out.join("multi-select.txt").exists() {
        eprintln!("multi-select.txt は既にあるので採り直しません");
    } else {
        let dir = WorkDir::new("multi-select");
        std::fs::write(
            dir.path().join(".mcp.json"),
            r#"{"mcpServers":{"probe-alpha":{"command":"true"},"probe-beta":{"command":"true"}}}"#,
        )
        .expect(".mcp.json を書けること");

        let program = claude_wrapper(
            &dir,
            &["--model", "haiku", "--setting-sources", "project,local"],
        );
        let server = common::TestServer::start_with_program(
            Config::default(),
            program.to_string_lossy().into_owned(),
        )
        .await;
        let target = client::Target::from_url(&format!("http://{}", server.addr))
            .expect("接続先を読めること");
        let spawned = client::spawn(&target, &dir.as_str(), None, None)
            .await
            .expect("CLI から起こせること");
        let prefix = spawned.human[..8].to_string();

        // 信頼の確認が先に出ることがある。出たら「信頼する」へカーソルを運んでから通す
        let mut trust_answer = common::TrustAnswer::default();
        let deadline = Instant::now() + CLI_TIMEOUT;
        let mut captured = false;
        loop {
            let text = cli_screen_text(&target, &prefix).await;
            let lower = text.to_lowercase();
            if lower.contains("reject all") || lower.contains("space to select") {
                save(&out, "multi-select", &text);
                captured = true;
                break;
            }
            if TRUST_MARKERS.iter().any(|marker| lower.contains(marker)) {
                common::answer_trust_by_keys(&target, &prefix, &text, &mut trust_answer).await;
            }
            if Instant::now() >= deadline {
                eprintln!("警告: 一括承認の画面が出ませんでした。この1枚は採れていません");
                break;
            }
            tokio::time::sleep(Duration::from_millis(700)).await;
        }
        if captured {
            // **確定させない。** 承認すると実在しないサーバを起こしにいく
            client::send_keys(&target, &prefix, &["esc".to_string()])
                .await
                .expect("画面を閉じられること");
        }
        let _ = client::kill(&target, &prefix).await;
        let _ = client::archive(&target, &prefix).await;
    }

    // --- 2枚目と3枚目：作業中と、番号で始まる発言のエコー ----------------------
    if out.join("working.txt").exists() && out.join("numbered-echo.txt").exists() {
        eprintln!("working.txt と numbered-echo.txt は既にあるので採り直しません");
    } else {
        let dir = WorkDir::new("working");
        let program = claude_wrapper(
            &dir,
            &["--model", "haiku", "--setting-sources", "project,local"],
        );
        let server = common::TestServer::start_with_program(
            Config::default(),
            program.to_string_lossy().into_owned(),
        )
        .await;
        let target = client::Target::from_url(&format!("http://{}", server.addr))
            .expect("接続先を読めること");
        let spawned = client::spawn(&target, &dir.as_str(), None, None)
            .await
            .expect("CLI から起こせること");
        let card = spawned.human.clone();
        let prefix = card[..8].to_string();

        let mut trust_answer = common::TrustAnswer::default();
        let deadline = Instant::now() + CLI_TIMEOUT;
        loop {
            let text = cli_screen_text(&target, &prefix).await;
            let lower = text.to_lowercase();
            if TRUST_MARKERS.iter().any(|marker| lower.contains(marker)) {
                common::answer_trust_by_keys(&target, &prefix, &text, &mut trust_answer).await;
            } else if lower.contains("welcome back") || text.contains("❯") {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "起動後の画面が読めません: {text}"
            );
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        wait_via_cli(&target, &card, "入力待ち", |meta| {
            meta.status == SessionStatus::WaitingInput
        })
        .await;
        // **状態が入力待ちになっただけでは送ってはいけない。** `SessionStart` は TUI が
        // 貼り付けを受け付けられるようになる**前に**飛ぶので、描画中に流し込むと括弧付き
        // 貼り付けの合図がただの文字として解釈され、**指示が入力欄に残ったまま静かに
        // 終わる**（初期実装§17）。実際にこれを踏んで1回ぶん採り損ねた
        let _ = wait_screen_settled(&target, &prefix).await;

        // **番号で始まる指示にする。** これがそのままエコーとして画面に残り、3枚目になる。
        // 送る側は待たない——待つと作業中の画面を通り過ぎる
        client::send_input(
            &target,
            &prefix,
            "1. 手順を書いて。2. そのあと1について詳しく説明して。",
            false,
            5,
        )
        .await
        .expect("指示を送れること");

        wait_via_cli(&target, &card, "作業中", |meta| {
            meta.status == SessionStatus::Working
        })
        .await;
        let working = cli_screen_text(&target, &prefix).await;
        save(&out, "working", &working);

        wait_via_cli(&target, &card, "入力待ちへ戻る", |meta| {
            meta.status == SessionStatus::WaitingInput
        })
        .await;
        let echo = wait_screen_settled(&target, &prefix).await;
        save(&out, "numbered-echo", &echo);

        let _ = client::kill(&target, &prefix).await;
        let _ = client::archive(&target, &prefix).await;
    }

    // --- 4枚目：入力欄に番号つきの文が残っている画面 ---------------------------
    //
    // **これが出荷済みの誤爆そのもの。** `❯ 1. …` が**画面のいちばん下**に、しかも
    // **字下げ0**で出る。3枚目（`numbered-echo`）はエコーが末尾から19行目に来るので
    // **位置の窓**で弾かれるが、こちらは窓の中に入るので**字下げの規則でしか弾けない**。
    //
    // 作り方は初期実装§17 の裏返しを使う。**画面が落ち着く前に流し込むと、括弧付き
    // 貼り付けの合図がただの文字として解釈され、本文が入力欄に残る**。2枚目を採るときに
    // これを踏んで1回ぶん採り損ねたので、今度は意図して踏む。
    {
        let dir = WorkDir::new("pending-input");
        let program = claude_wrapper(
            &dir,
            &["--model", "haiku", "--setting-sources", "project,local"],
        );
        let server = common::TestServer::start_with_program(
            Config::default(),
            program.to_string_lossy().into_owned(),
        )
        .await;
        let target = client::Target::from_url(&format!("http://{}", server.addr))
            .expect("接続先を読めること");
        let spawned = client::spawn(&target, &dir.as_str(), None, None)
            .await
            .expect("CLI から起こせること");
        let card = spawned.human.clone();
        let prefix = card[..8].to_string();

        wait_via_cli(&target, &card, "入力待ち", |meta| {
            meta.status == SessionStatus::WaitingInput
        })
        .await;
        // **落ち着くのを待たずに送る。** ここだけは待ってはいけない
        client::send_input(&target, &prefix, "1. 手順を書いて", false, 5)
            .await
            .expect("指示を送れること");
        tokio::time::sleep(Duration::from_secs(3)).await;

        let text = cli_screen_text(&target, &prefix).await;
        // 確定してしまった回は採らない。**採れなかったことを黙らない**
        if text.contains("❯ 1. 手順を書いて") {
            save(&out, "pending-input", &text);
        } else {
            eprintln!(
                "警告: 入力欄に残らず確定されたようです。この1枚は採れていません（採り直すこと）"
            );
        }

        let _ = client::kill(&target, &prefix).await;
        let _ = client::archive(&target, &prefix).await;
    }

    println!("\n採取先: {}", out.display());
    println!("**匿名化と残存検査を通してから fixtures へ置くこと**");
}

/// 120秒を超えるツール実行の最中も、走っている印が出続けるか。
///
/// **これは採取ではなく前提の検証である**（ローカルイシュー「止まっていて入力待ちの
/// はずのセッションが停滞ステータスになっている」テスト計画フェーズ1-B）。
///
/// あちらの設計は「停滞に落ちたカードの画面を見て、走っている印が無ければ入力待ちへ
/// 倒す」というもので、**長い作業を誤って入力待ちにしない**ことがその成立条件になって
/// いる（設計§3-3 が「この前提が崩れると案ごと崩れる」と名指ししている）。
///
/// 停滞は120秒の無音で落ちる。1本のツールが120秒を超えて走ると、その間フックは
/// 1件も来ないので**必ず停滞へ落ちる**——そこで画面に印が出ていなければ、走っている
/// カードを入力待ちと表示してしまう。
///
/// **既存の録画では確かめられない。** `fixtures/*/terminal/*.cast` は最長でも54秒で、
/// 120秒を超えるものが1本も無い（実測）。だからここだけ本物を起こす。
///
/// # 実行方法
///
/// ```text
/// TEST_TARGET=screen_capture ./scripts/test-cli 120秒
/// ```
///
/// **既存の5枚採りとは別関数にしてある。** 1回あたりの実行時間を混ぜないためと、
/// 採り直すときのクォータを分けるため。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "本物の claude を起動し、アカウントのクォータを消費する（make capture-screens）"]
async fn 長いツール実行の最中も走っている印が出続ける() {
    /// 走っている印。`<記号> <半角の語>…` の行がまるごとこの形をしているか。
    ///
    /// **判定器の本体はフェーズ2で `session/activity.rs` に作る。** ここは前提を
    /// 確かめるだけなので、同じ考え方の最小の実装を置いている。
    fn 走っている(text: &str) -> bool {
        text.lines().any(|line| {
            let Some((mark, rest)) = line.trim().split_once(' ') else {
                return false;
            };
            if mark.chars().count() != 1 {
                return false;
            }
            let Some((word, after)) = rest.trim_start().split_once('…') else {
                return false;
            };
            // `…` の直前が半角の語であること。枠の中で切られた案内（`…for Cla…`）や
            // エコーされたコマンド（`pass…)`）はここで落ちる
            !word.is_empty()
                && word.chars().all(|ch| ch.is_ascii_alphabetic())
                // 実物は `…` の後ろに `(経過 · 付随情報)` が続く（実測）。
                // 何も続かない形（採取済みフィクスチャ）も同じ印である
                && (after.is_empty() || after.starts_with(" ("))
        })
    }

    let out = capture_dir();
    let dir = WorkDir::new("long-run");
    // 長いコマンドを確認なしで走らせたいので承認を飛ばす。**利用者のグローバル設定を
    // 外すのと必ず組で使う**——バイパスだけだと利用者のフックやスキルまで自動承認で
    // 走る（PJTガイドライン「本物の claude を実験やテストで起動するとき」）
    let program = claude_wrapper(
        &dir,
        &[
            "--model",
            "haiku",
            "--setting-sources",
            "project,local",
            "--permission-mode",
            "bypassPermissions",
        ],
    );
    let server = common::TestServer::start_with_program(
        Config::default(),
        program.to_string_lossy().into_owned(),
    )
    .await;
    let target =
        client::Target::from_url(&format!("http://{}", server.addr)).expect("接続先を読めること");

    let spawned = client::spawn(&target, &dir.as_str(), None, None)
        .await
        .expect("CLI から起こせること");
    let card = spawned.human.clone();
    let prefix = &card[..8];

    // 信頼確認が出たら「信頼する」へカーソルを運んで確定する（1枚目の採取と同じ作法）
    let deadline = Instant::now() + CLI_TIMEOUT;
    loop {
        let text = cli_screen_text(&target, prefix).await;
        let lower = text.to_lowercase();
        if TRUST_MARKERS.iter().any(|marker| lower.contains(marker)) {
            answer_trust_until_gone(&target, prefix).await;
            break;
        }
        if lower.contains("welcome back") || text.contains("❯") {
            break;
        }
        assert!(Instant::now() < deadline, "起動後の画面を読めませんでした");
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    wait_via_cli(&target, &card, "入力待ち", |meta| {
        meta.status == SessionStatus::WaitingInput
    })
    .await;

    // --- 120秒を超えるツールを1本だけ走らせる --------------------------------
    // **素の `sleep` は使えない。** Claude Code 側が `standalone sleep` を拒み、
    // claude はバックグラウンドへ回してターンを18秒で終える（実測）。それでは
    // 「120秒走り続けるツール」が1本も走らず、確かめたい前提に触れないまま
    // 静止画面を眺めることになる（実際に2回そうなった）。
    //
    // 前面で回り続ける計算にする。バックグラウンドへ逃がさないことも明示する。
    client::send_input(
        &target,
        prefix,
        "bash で次を実行して。バックグラウンドにはせず、終わるまで前面で待って。\n\
         python3 -c \"import time; end=time.time()+150\nwhile time.time()<end: pass\nprint('ok')\"\n\
         終わったら「おわり」とだけ言って。他には何もしないで。",
        false,
        5,
    )
    .await
    .expect("指示を送れること");
    wait_via_cli(&target, &card, "作業中", |meta| {
        meta.status == SessionStatus::Working
    })
    .await;

    // --- 10秒ごとに画面を見る。120秒の境目をまたぐ ---------------------------
    let started = Instant::now();
    let mut 印が消えた: Vec<u64> = Vec::new();
    let mut 境目の後で見た回数 = 0;
    let mut 境目の後の画面: Option<String> = None;

    while started.elapsed() < Duration::from_secs(155) {
        tokio::time::sleep(Duration::from_secs(10)).await;
        let 経過 = started.elapsed().as_secs();
        // **状態も一緒に採る。** これが無いと「印が出ていない」のか
        // 「そもそも走っていない」のかを区別できず、段取りの失敗を
        // 前提の崩れと読み違える（実際に読み違えかけた）
        let (list, _) = client::sessions(&target).await.expect("一覧を引けること");
        let 作業中 = list
            .iter()
            .find(|meta| meta.card_id.to_string() == card)
            .is_some_and(|meta| meta.status == SessionStatus::Working);
        let text = cli_screen_text(&target, prefix).await;
        let 出ている = 走っている(&text);
        // **当たらなかったときに材料を残す。** 印が出ていないのか、判定が実物に
        // 当たっていないのかは、画面を見ないと区別が付かない
        let 気になる行: Vec<&str> = text
            .lines()
            .map(str::trim)
            .filter(|line| line.contains('…') || line.contains("esc to interrupt"))
            .collect();
        println!(
            "  {経過:>3}秒: 状態 {} / 走っている印 {} / 気になる行 {:?}",
            if 作業中 {
                "作業中"
            } else {
                "作業中でない"
            },
            if 出ている { "あり" } else { "なし" },
            気になる行
        );
        // **見るのは作業中の標本だけ。** ターンが終わったあとの静止画面に
        // 印が無いのは当たり前で、前提とは関係がない
        if 作業中 && !出ている {
            印が消えた.push(経過);
        }
        if 経過 > 120 && 作業中 {
            境目の後で見た回数 += 1;
            if 境目の後の画面.is_none() {
                境目の後の画面 = Some(text);
            }
        }
    }

    // **当たっても外れても1枚残す。** 外れたときこそ実物が要る
    if let Some(text) = 境目の後の画面.as_deref() {
        save(&out, "working-long", text);
    }

    // **ここが落ちたら、崩れているのは前提ではなく段取りである。**
    // 長い作業が最後まで走らなかったということなので、指示か環境を直して採り直す
    assert!(
        境目の後で見た回数 > 0,
        "120秒を越えても作業中である標本が1つも取れていません。\
         長い作業が最後まで走っていないので、**前提の可否は判定できていない**。\
         指示の出し方を直して採り直すこと（設計へ戻る話ではない）"
    );
    assert!(
        印が消えた.is_empty(),
        "走っている印が消えた時点があります（{印が消えた:?} 秒）。\
         設計§3-3 の前提が崩れるので、設計へ戻ること"
    );
}
