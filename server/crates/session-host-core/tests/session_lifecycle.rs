//! PTY ライフサイクルの検証（テスト計画フェーズ2「PTYライフサイクル」）。
//!
//! 起動 → 出力の読み取り → 入力の書き込み → リサイズ → 終了（正常/異常）→ EOF までを、
//! 擬似 claude を相手に通しで確かめる。設計§6/§14 の portable-pty 実装規約が実際に
//! 成立していること（特に slave 先行ドロップで読み取りスレッドが確実に終わること）も
//! ここで担保する。

mod common;

use portable_pty::{CommandBuilder, PtySize};
use protocol::{ClaudeSessionId, SessionStatus};
use session_host_core::config::SessionHostConfig;
use session_host_core::session::pty::PtyProcess;
use testkit::fake_claude;
use tokio::{sync::mpsc, time::timeout};

fn test_size() -> PtySize {
    PtySize {
        rows: 24,
        cols: 80,
        pixel_width: 0,
        pixel_height: 0,
    }
}

#[tokio::test]
async fn 起動して入出力とリサイズができ正常終了で_ended_になる() {
    let manager = common::manager();
    let (session, mut watcher) = common::start_session(&manager).await;

    // 起動直後はフックがまだ無いので、設計§5 の定義どおり Starting のまま
    assert_eq!(session.status(), SessionStatus::Starting);
    assert!(watcher.contains(fake_claude::READY_MARKER));

    common::send_line(&session, "こんにちは");
    watcher
        .wait_for(&format!("{}こんにちは", fake_claude::RECEIVED_PREFIX))
        .await;

    session.resize(120, 40).expect("リサイズできること");

    common::send_line(&session, "exit");
    watcher.wait_for(fake_claude::BYE_MARKER).await;
    common::wait_for_status(&session, SessionStatus::Ended { ok: true }).await;

    // 一覧に載る情報も終了を反映していること
    let meta = session.meta();
    assert_eq!(meta.status, SessionStatus::Ended { ok: true });
    assert!(meta.claude_session_id.is_some());
}

#[tokio::test]
async fn ダッシュボードから終了させた場合は正常終了として扱われる() {
    // 強制終了なので終了コードは非ゼロになるが、利用者が自分で終わらせたものを
    // 「異常終了」と表示すると落ちたように見えてしまう（フェーズ1からの引き継ぎ事項）
    let manager = common::manager();
    let (session, _watcher) = common::start_session(&manager).await;

    session.kill();
    common::wait_for_status(&session, SessionStatus::Ended { ok: true }).await;
}

#[tokio::test]
async fn 入れ替えで畳んだ分は直前の状態のまま預かり_入れ替えられなければ異常終了と言わない() {
    // 入れ替えはこちらの都合で全部の claude を止める。「落ちた」と記録すると、入れ替えるたびに
    // 全部のカードがエラーになる
    let manager = common::manager();
    let (session, mut watcher) = common::start_session(&manager).await;
    let before = session.status();

    manager.begin_take_down();
    common::send_line(&session, "crash 9");
    watcher.wait_for(fake_claude::CRASH_MARKER).await;
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    assert_eq!(session.status(), before, "止まったことを記録へ書いている");

    manager.cancel_take_down();
    common::wait_for_status(&session, SessionStatus::Ended { ok: true }).await;
}

#[tokio::test]
async fn 入れ替えを始めた後に起きたセッションは_入れ替えられなくても止めた扱いにしない() {
    // 止めていない実体に「こちらの都合で止めた」印を付けると、後で本当に落ちた時に正常終了と出る
    let manager = common::manager();
    manager.begin_take_down();
    let (session, mut watcher) = common::start_session(&manager).await;
    manager.cancel_take_down();

    common::send_line(&session, "crash 9");
    watcher.wait_for(fake_claude::CRASH_MARKER).await;
    common::wait_for_status(&session, SessionStatus::Ended { ok: false }).await;
}

#[tokio::test]
async fn 誰も指示していない異常終了は異常終了のまま出る() {
    // 「利用者が終わらせた」と「落ちた」を取り違えないことの確認。
    // kill を経由せず、子プロセス自身が非ゼロで終わる経路をたどらせる
    let manager = common::manager();
    let (session, mut watcher) = common::start_session(&manager).await;

    common::send_line(&session, "crash 9");
    watcher.wait_for(fake_claude::CRASH_MARKER).await;
    common::wait_for_status(&session, SessionStatus::Ended { ok: false }).await;
}

#[tokio::test]
async fn 停止中のセッションをkillしても終了を検知できる() {
    // 読み取りを止めたまま kill すると、読み取りスレッドが待ったまま残りうる。
    // 起こしてから殺す順序になっているかの確認
    let manager = common::manager();
    let (session, _watcher) = common::start_session(&manager).await;

    session.set_client_pause(1, true);
    assert!(session.is_paused());

    session.kill();
    common::wait_for_status(&session, SessionStatus::Ended { ok: true }).await;
}

#[tokio::test]
async fn 異常終了の終了コードを取得できる() {
    let (chunks_tx, _chunks_rx) = mpsc::channel(8);

    let mut command = CommandBuilder::new(common::fake_claude());
    command.arg("--exit-code");
    command.arg("42");

    let (process, exit_rx) =
        PtyProcess::spawn(command, test_size(), chunks_tx).expect("PTY を開けること");

    let exit = timeout(common::TIMEOUT, exit_rx)
        .await
        .expect("時間内に終了すること")
        .expect("終了状態が届くこと");

    assert!(!exit.ok, "異常終了として扱われること");
    assert_eq!(exit.code, 42, "終了コードが伝わること");
    drop(process);
}

/// 終わった子が、終了状態を引き取られずに残らない（ゾンビ設計§6-2）。
///
/// **`exit_rx` が返るだけでは足りない。** あれは待ちスレッドが `wait()` を終えた合図だが、
/// 「OS のプロセス表から消えたか」までは言っていない。**実機で78体溜まったときも、
/// カードは正しく `Ended` になっていた**——画面の勘定と OS の勘定は別々に動く。
///
/// # 即死する子を使わない
///
/// 最初は `--exit-code 0` で起こしていたが、**あれは起こした瞬間に終わる**ので、
/// 数えに行くまでに引き取られていることがある。すると「1本見えること」の側で落ちて、
/// **本題（引き取られたか）を確かめる前に赤くなる**（別セッションの機械で実際に起きた）。
///
/// **生き続ける子を起こし、見えたことを確かめてから、こちらで終わらせる。** 競合そのものが
/// 無くなるうえ、実機で起きている形（走っているセッションを畳む）にも近い。
#[tokio::test]
async fn 終わった子はプロセス表に残らない() {
    if std::fs::read_dir("/proc").is_err() {
        // Linux 以外。**読めないことは異常ではない**
        return;
    }

    let (chunks_tx, _chunks_rx) = mpsc::channel(8);
    // **終了コードを渡さない**＝指示を待ち続ける。数え終えるまで生きている
    let command = CommandBuilder::new(common::fake_claude());

    // **起こす前の顔ぶれを控える。** 「子はちょうど1本」を仮定すると、他に1本でも
    // 居る機械で落ちる——**増えたぶんを見る**ほうが、何が同居していても成り立つ
    let 起こす前 = 自分の子(std::process::id());

    let (process, exit_rx) =
        PtyProcess::spawn(command, test_size(), chunks_tx).expect("PTY を開けること");

    // 増えた子が見えるまで待つ。**`fork` から `/proc` に現れるまでには間がある**
    let 期限 = std::time::Instant::now() + common::TIMEOUT;
    let pid = loop {
        let 増えた: Vec<u32> = 自分の子(std::process::id())
            .into_iter()
            .filter(|pid| !起こす前.contains(pid))
            .collect();
        match 増えた.as_slice() {
            [pid] => break *pid,
            found => assert!(
                std::time::Instant::now() < 期限,
                "起こした子が1本だけ増えること: {found:?}（起こす前: {起こす前:?}）"
            ),
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    };

    process.kill();
    timeout(common::TIMEOUT, exit_rx)
        .await
        .expect("時間内に終了すること")
        .expect("終了状態が届くこと");
    drop(process);

    // 待ちスレッドが引き取り終えるまでの間、プロセス表にはまだ見えうる
    let 期限 = std::time::Instant::now() + common::TIMEOUT;
    while std::path::Path::new(&format!("/proc/{pid}")).exists() {
        assert!(
            std::time::Instant::now() < 期限,
            "終わった子が引き取られないまま残っている: {pid}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

/// `/proc` を読んで、親が `parent` の子の PID を並べる。
///
/// **`comm` は括弧で囲まれていて空白も括弧も含みうる**ので、最後の `)` で切ってから割る。
fn 自分の子(parent: u32) -> Vec<u32> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str().and_then(|name| name.parse::<u32>().ok()) else {
            continue;
        };
        let Ok(line) = std::fs::read_to_string(entry.path().join("stat")) else {
            continue;
        };
        let Some(close) = line.rfind(')') else {
            continue;
        };
        let mut rest = line[close + 1..].split_whitespace();
        let (Some(_state), Some(ppid)) = (rest.next(), rest.next()) else {
            continue;
        };
        if ppid.parse::<u32>() == Ok(parent) {
            found.push(name);
        }
    }
    found
}

#[tokio::test]
async fn 子プロセスが終わると読み取りスレッドが畳まれて待ち行列が閉じる() {
    // slave を先に落としているおかげで、子が終われば master 側の読み取りも必ず終わる。
    // 送信側（＝読み取りスレッド）が消えると待ち行列が閉じるので、それを終了の証拠にする
    let (chunks_tx, mut chunks_rx) = mpsc::channel(8);

    let (process, exit_rx) = PtyProcess::spawn(
        CommandBuilder::new(common::fake_claude()),
        test_size(),
        chunks_tx,
    )
    .expect("PTY を開けること");

    process
        .write_input(b"exit\r")
        .expect("端末へ書き込めること");

    let exit = timeout(common::TIMEOUT, exit_rx)
        .await
        .expect("時間内に終了すること")
        .expect("終了状態が届くこと");
    assert!(exit.ok);

    while timeout(common::TIMEOUT, chunks_rx.recv())
        .await
        .expect("待ち行列が時間内に閉じること")
        .is_some()
    {
        // 残っている出力を読み切る。送信側が畳まれれば None が返って抜ける
    }
}

#[tokio::test]
async fn 存在しない作業ディレクトリでは起動せずエラーを返す() {
    let manager = common::manager();
    let err = manager
        .spawn("/存在しないはずのディレクトリ/agentdashboard")
        .expect_err("エラーになること");
    assert!(
        err.to_string().contains("作業ディレクトリが存在しません"),
        "実際: {err}"
    );
    assert!(manager.list().is_empty(), "カードは作られないこと");
}

// 以下4件は、利用者が実際に打つ・貼る形をそのまま受け取れることの担保。
// 本アプリは WSL の上で動き、パスは Windows 側のエクスプローラから来ることがある。

#[tokio::test]
async fn バックスラッシュ区切りの作業ディレクトリでも起動できる() {
    let manager = common::manager();
    let typed = common::work_dir().replace('/', "\\");

    let session = manager.spawn(&typed).expect("セッションを起動できること");
    let mut watcher = common::Watcher::attach(&session);
    watcher.wait_for(fake_claude::READY_MARKER).await;

    // 一覧のグループ化キーは、入力した形ではなく解決後の絶対パスになること。
    // ここが入力のままだと、同じフォルダなのに打ち方の違いで別グループに割れる
    let expected = std::path::Path::new(&common::work_dir())
        .canonicalize()
        .expect("一時ディレクトリを解決できること");
    assert_eq!(session.meta().project.0, expected.to_string_lossy());

    session.kill();
    common::wait_for_status(&session, SessionStatus::Ended { ok: true }).await;
}

#[tokio::test]
async fn 先頭の区切りが抜けていても起動できる() {
    let manager = common::manager();
    let typed = common::work_dir().trim_start_matches('/').to_string();

    let session = manager.spawn(&typed).expect("セッションを起動できること");
    let mut watcher = common::Watcher::attach(&session);
    watcher.wait_for(fake_claude::READY_MARKER).await;

    let expected = std::path::Path::new(&common::work_dir())
        .canonicalize()
        .expect("一時ディレクトリを解決できること");
    assert_eq!(session.meta().project.0, expected.to_string_lossy());

    session.kill();
    common::wait_for_status(&session, SessionStatus::Ended { ok: true }).await;
}

#[tokio::test]
async fn フォルダではないものを指したときは存在しない場合と理由が分かれる() {
    // 読み替えは効くが存在の判定は緩めていない、ということの確認でもある。
    // 読み替えが効いていなければ「存在しません」になってしまう
    let path = std::env::temp_dir().join(format!(
        "agentdashboard-cwd-{}-{}.txt",
        std::process::id(),
        line!()
    ));
    std::fs::write(&path, b"").expect("一時ファイルを作れること");
    let typed = path.to_string_lossy().replace('/', "\\");

    let manager = common::manager();
    let err = manager.spawn(&typed).expect_err("エラーになること");
    assert!(
        err.to_string().contains("フォルダではありません"),
        "実際: {err}"
    );

    let _ = std::fs::remove_file(&path);
}

#[tokio::test]
async fn 見つからないときは何として解釈したかを添える() {
    // 読み替えが効いていないのか、読み替えた先が無いのかを画面のエラーだけで見分けられること
    let manager = common::manager();
    let err = manager
        .spawn(r"\存在しないはずの\ディレクトリ")
        .expect_err("エラーになること");
    assert!(
        err.to_string()
            .contains("/存在しないはずの/ディレクトリ として解釈しました"),
        "実際: {err}"
    );
}

#[tokio::test]
async fn archiveでカードが一覧から消える() {
    let manager = common::manager();
    let (session, _watcher) = common::start_session(&manager).await;
    assert_eq!(manager.list().len(), 1);

    manager.archive(session.card_id).expect("消せること");
    assert!(manager.list().is_empty());
    assert!(manager.get(session.card_id).is_none());
}

/// カードを外したら、そのカードの添付も畳まれること
/// （`入力欄の状態を端末をまたいで保つ` 段1）。
///
/// # なぜ `attachments::forget` を直に呼ぶテストでは足りないのか
///
/// あちらは**畳む関数そのもの**が効くことしか言わない。**呼ばれているか**は別の主張で、
/// 実際この配線は長らく繋がっていなかった——`forget` は定義だけがあり、製品コードから
/// 1本も呼ばれていなかった。**ここで見るのは「`archive` から届くこと」だけ**である。
#[tokio::test]
async fn archiveでそのカードの添付も畳まれる() {
    let state = std::env::temp_dir().join(format!(
        "agentdashboard-archive-attachments-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let config = SessionHostConfig {
        state_dir: Some(state.clone()),
        ..SessionHostConfig::default()
    };
    let manager = common::manager_with(config);
    let (session, _watcher) = common::start_session(&manager).await;

    // 添付を1枚置いた形を作る（置く口は通さない——見たいのは畳む側）
    let dir = state
        .join("attachments")
        .join(session.card_id.0.to_string());
    std::fs::create_dir_all(&dir).expect("作れること");
    let one = dir.join("20200101-000000-aaaaaaaa.png");
    std::fs::write(&one, "x").expect("書けること");
    assert!(one.exists(), "前提：置けていること");

    manager.archive(session.card_id).expect("消せること");

    assert!(!one.exists(), "カードを外したのに添付が残っている");
    assert!(!dir.exists(), "カードのディレクトリごと畳まれていない");
    std::fs::remove_dir_all(&state).ok();
}

/// 起こし直し（復旧）では添付を畳まないこと。
///
/// **復旧は `archive` と本体（`fold`）を共有している。** 畳む処理をあちらへ入れると、
/// **復旧のたびに添付が消える**——外したときと同じ道を通るためで、目で見て気づけない。
/// 畳む呼び出しを `fold` の中ではなく `archive` に置いた理由が、これである。
#[tokio::test]
async fn 復旧では添付を畳まない() {
    let state = std::env::temp_dir().join(format!(
        "agentdashboard-revive-attachments-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let config = SessionHostConfig {
        state_dir: Some(state.clone()),
        ..SessionHostConfig::default()
    };
    let manager = common::manager_with(config);
    let (session, _watcher) = common::start_session(&manager).await;

    let dir = state
        .join("attachments")
        .join(session.card_id.0.to_string());
    std::fs::create_dir_all(&dir).expect("作れること");
    let one = dir.join("20200101-000000-aaaaaaaa.png");
    std::fs::write(&one, "x").expect("書けること");

    let in_flight = manager
        .begin_revive(session.card_id, None)
        .expect("印が立つこと");
    manager
        .revive(in_flight, &common::work_dir(), None, ClaudeSessionId::new())
        .await
        .expect("起こし直せること");

    assert!(one.exists(), "復旧の道で添付が消えている");
    std::fs::remove_dir_all(&state).ok();
}

#[tokio::test]
async fn 起こしたセッションは_toml_が名乗る名前を申告する() {
    // 正当系（テスト計画フェーズ5）。**申告するだけ**で、帰属を決めるのはサーバ側
    // （設計§8-5）。ここで見るのは「線に載る」ところまで
    let root = std::env::temp_dir().join(format!(
        "agentdashboard-toml-account-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let deep = root.join("app");
    std::fs::create_dir_all(&deep).expect("作業ディレクトリを作れること");
    std::fs::write(
        root.join(session_host_core::session::account_toml::FILE_NAME),
        "account = \"わたし\"\n",
    )
    .expect("書けること");

    let manager = common::manager();
    let session = manager
        .spawn(&deep.to_string_lossy())
        .expect("セッションを起動できること");

    // 上へ辿って根の1枚が効くこと（cwd 直下に置かなくてよい）
    assert_eq!(
        session.meta().toml_account.as_deref(),
        Some("わたし"),
        "申告が線に載っていない"
    );
    // 申告と帰属は別。セッションホスト側は自分の帰属を知らない（設計§5-1 の手順4）
    assert_eq!(session.meta().account, None);

    session.kill();
    let _ = std::fs::remove_dir_all(root);
}

/// 子が居なくなっても端末への書き込みは失敗しない（実測）。
///
/// **この事実が、送出失敗（設計§10-3 の `send_key`）の回帰テストを置けない理由である。**
/// master への書き込みは相手が居なくても通るので、warn を通す注入がこの経路には無い。
///
/// 声を持たない口から書けないことは、`session/mod.rs` の
/// `端末への書き込みは声を持つ口だけを通る` が綴りで固定している。
#[tokio::test]
async fn 子が居なくなっても端末への書き込みは失敗しない() {
    let manager = common::manager();
    let (session, _watcher) = common::start_session(&manager).await;

    session.kill();
    common::wait_for_status(&session, SessionStatus::Ended { ok: true }).await;

    assert!(
        session.write_input(b"x").is_ok(),
        "ここが Err になったなら、送出失敗の回帰テストが書けるようになったということ。\
         そのときは send_key の warn を実測で押さえること"
    );
}

/// ログを集める（`tracing` の出力先を差し替える。**同じスレッドで走ったぶんだけ**拾う）。
#[derive(Clone, Default)]
struct 行の溜め(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for 行の溜め {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0
            .lock()
            .expect("ロックが壊れていない")
            .extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for 行の溜め {
    type Writer = Self;

    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}

fn ログを集める<T>(body: impl FnOnce() -> T) -> (T, String) {
    let 溜め = 行の溜め::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(溜め.clone())
        .with_ansi(false)
        .with_max_level(tracing::Level::INFO)
        .finish();
    let out = tracing::subscriber::with_default(subscriber, body);
    let text = String::from_utf8_lossy(&溜め.0.lock().expect("ロックが壊れていない")).into_owned();
    (out, text)
}

/// 起動に失敗したら、ダッシュボードのログに WARN を1行残す（2026-11-20）。
///
/// 縮小の台本が `wsl.exe … -- 実行ファイル` で起こしたダッシュボードは PATH に
/// `~/.local/bin` を持たず、起こし直しが5回とも失敗した。**断りは画面へ返っていたが、
/// ログには1行も残らなかった**ので、後から読んでも試みられたことすら分からなかった。
#[tokio::test]
async fn 起動に失敗したらwarnを1行残す() {
    let manager = common::build_manager(
        std::sync::Arc::new(SessionHostConfig::default()),
        "agentdashboard-no-such-claude".to_string(),
    );

    let (起こした, 行) = ログを集める(|| manager.spawn(&common::work_dir()));

    let 断り = 起こした
        .expect_err("無い CLI では起こせないこと")
        .to_string();
    assert!(断り.contains("セッションを起動できませんでした"), "{断り}");
    assert!(
        行.contains("WARN") && 行.contains("セッションを起こせませんでした"),
        "★起動に失敗したのに、ログに WARN が残っていない: {行}"
    );
    assert!(
        行.contains("agentdashboard-no-such-claude"),
        "何を起こそうとしたかが行に無い: {行}"
    );
}

/// 起動する CLI が PATH に見つからなければ、起動時の1行を WARN にする（2026-11-20）。
#[test]
fn 起動する_cliが_pathに見つからなければ_warnで残す() {
    let path = std::ffi::OsString::from("/agentdashboard-no-such-dir");
    let (見つけた, 行) = ログを集める(|| {
        session_host_core::session::lifecycle::announce_program("claude", Some(path.as_os_str()))
    });

    assert_eq!(見つけた, None);
    assert!(
        行.contains("WARN") && 行.contains("PATH に見つかりません"),
        "★CLI が見つからないのに、起動時の行が WARN になっていない: {行}"
    );
    assert!(
        行.contains("/agentdashboard-no-such-dir"),
        "見た PATH が行に無い（何が抜けているか判断できない）: {行}"
    );
}

/// 見つかるときは今までどおり INFO で名乗る（WARN を出さない）。
#[test]
fn 起動する_cliが見つかれば_infoで名乗る() {
    let fake = common::fake_claude();
    let dir = fake
        .parent()
        .expect("擬似 claude には置き場所がある")
        .to_path_buf();
    let name = fake
        .file_name()
        .expect("擬似 claude には名前がある")
        .to_string_lossy()
        .into_owned();
    let path = std::env::join_paths([std::path::PathBuf::from("/agentdashboard-no-such-dir"), dir])
        .expect("PATH を組めること");

    let (見つけた, 行) = ログを集める(|| {
        session_host_core::session::lifecycle::announce_program(&name, Some(path.as_os_str()))
    });

    assert_eq!(見つけた.as_deref(), Some(fake.as_path()));
    assert!(行.contains("INFO") && 行.contains("起動する CLI"), "{行}");
    assert!(
        !行.contains("WARN"),
        "見つかったのに WARN を出している: {行}"
    );
}
