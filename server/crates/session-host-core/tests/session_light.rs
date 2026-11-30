//! 軽いモード（`--setting-sources project,local`）が、起こした子プロセスの引数まで届くこと。
//!
//! **仮置き（エージェントの設計・利用者未承認）。** 記録の値が `SessionManager` に載るところから、
//! 起動の入口（新規・権限モード付き・呼び戻し・引き継ぎ）を通って、子プロセスの argv に
//! 入るまでを、擬似 claude の `dump` で**子プロセス自身に聞く**（`session_env.rs` と同じ流儀）。
//! 親が組み立てた値を見るだけだと、起動の入口の1つに足し忘れても気づけない。
//!
//! 擬似 claude を相手にするので課金しない。本物の claude は起こさない。

#![allow(non_snake_case)]

mod common;

use protocol::{CardId, ClaudeSessionId, PermissionMode};
use session_host_core::session::Session;
use testkit::fake_claude;

/// 起こしたセッションに `dump` を撃って、擬似 claude が見た自分の引数を返す。
async fn 起動引数(session: &Session) -> Vec<String> {
    let mut watcher = common::Watcher::attach(session);
    watcher.wait_for(fake_claude::READY_MARKER).await;
    common::send_line(session, "dump");
    watcher.wait_for(fake_claude::DUMP_END_MARKER).await;
    watcher
        .seen()
        .lines()
        .filter_map(|line| {
            line.trim_end_matches('\r')
                .strip_prefix(fake_claude::ARGV_PREFIX)
        })
        .map(str::to_string)
        .collect()
}

fn 値(argv: &[String], flag: &str) -> Option<String> {
    let at = argv.iter().position(|arg| arg == flag)?;
    argv.get(at + 1).cloned()
}

fn 軽い引数が入っている(argv: &[String]) {
    assert_eq!(
        argv.iter()
            .filter(|arg| *arg == "--setting-sources")
            .count(),
        1,
        "--setting-sources が1つではない: {argv:?}"
    );
    assert_eq!(
        値(argv, "--setting-sources").as_deref(),
        Some("project,local"),
        "{argv:?}"
    );
}

fn フックの注入は残っている(argv: &[String]) {
    let settings = 値(argv, "--settings").unwrap_or_else(|| panic!("--settings が無い: {argv:?}"));
    assert!(settings.ends_with(".json"), "{argv:?}");
}

#[tokio::test]
async fn 既定では設定ソースを絞らない() {
    let manager = common::manager();
    assert!(!manager.light_sessions(), "既定でオンになっている");

    let session = manager
        .spawn_with_mode(
            &common::work_dir(),
            Some(PermissionMode::new("acceptEdits")),
        )
        .expect("起こせること");
    let argv = 起動引数(&session).await;

    assert!(
        !argv.iter().any(|arg| arg.starts_with("--setting-sources")),
        "軽いモードを選んでいないのに設定ソースを絞っている: {argv:?}"
    );
    フックの注入は残っている(&argv);
    session.kill();
}

#[tokio::test]
async fn 軽いモードなら新規起動で設定ソースが絞られフックと権限モードは残る() {
    let manager = common::manager();
    manager.set_light_sessions(true);

    let session = manager
        .spawn_with_mode(
            &common::work_dir(),
            Some(PermissionMode::new("acceptEdits")),
        )
        .expect("起こせること");
    let argv = 起動引数(&session).await;

    軽い引数が入っている(&argv);
    // **同時に残るもの。** 状態表示とモデル表示は `--settings` のフック・statusLine の
    // 注入で成り立つ。ここが外れると軽くなる代わりに画面が壊れる
    フックの注入は残っている(&argv);
    assert_eq!(
        値(&argv, "--permission-mode").as_deref(),
        Some("acceptEdits"),
        "権限モードが落ちている: {argv:?}"
    );
    assert!(
        argv.iter().any(|arg| arg == "--session-id"),
        "新規起動の自己採番が落ちている: {argv:?}"
    );
    session.kill();
}

#[tokio::test]
async fn 軽いモードなら権限モードを渡さない新規起動でも絞られる() {
    let manager = common::manager();
    manager.set_light_sessions(true);

    let session = manager.spawn(&common::work_dir()).expect("起こせること");
    let argv = 起動引数(&session).await;

    軽い引数が入っている(&argv);
    フックの注入は残っている(&argv);
    assert!(
        !argv.iter().any(|arg| arg == "--permission-mode"),
        "指定していない権限モードが入っている: {argv:?}"
    );
    session.kill();
}

#[tokio::test]
async fn 軽いモードなら呼び戻しでも設定ソースが絞られる() {
    let manager = common::manager();
    manager.set_light_sessions(true);
    let target = ClaudeSessionId::new();

    let session = manager
        .recall(
            &common::work_dir(),
            Some(PermissionMode::new("acceptEdits")),
            target,
        )
        .expect("起こせること");
    let argv = 起動引数(&session).await;

    軽い引数が入っている(&argv);
    フックの注入は残っている(&argv);
    assert_eq!(
        値(&argv, "--resume").as_deref(),
        Some(target.to_string().as_str()),
        "呼び戻し先が落ちている: {argv:?}"
    );
    assert_eq!(
        値(&argv, "--permission-mode").as_deref(),
        Some("acceptEdits"),
        "{argv:?}"
    );
    session.kill();
}

#[tokio::test]
async fn 軽いモードなら続きからでも設定ソースが絞られる() {
    let manager = common::manager();
    manager.set_light_sessions(true);
    let target = ClaudeSessionId::new();

    let session = manager
        .resume(&common::work_dir(), target)
        .expect("起こせること");
    let argv = 起動引数(&session).await;

    軽い引数が入っている(&argv);
    フックの注入は残っている(&argv);
    assert!(
        !argv.iter().any(|arg| arg == "--session-id"),
        "引き継ぎなのに自己採番している: {argv:?}"
    );
    session.kill();
}

#[tokio::test]
async fn 軽いモードなら起こし直しでも設定ソースが絞られる() {
    // 復旧ボタン・枝分かれの起こし直しは `revive` を通る（`recall` とは別の入口）
    let manager = common::manager();
    manager.set_light_sessions(true);
    let target = ClaudeSessionId::new();

    let in_flight = manager
        .begin_revive(CardId::new(), None)
        .expect("印が立つこと");
    let session = manager
        .revive(
            in_flight,
            &common::work_dir(),
            Some(PermissionMode::new("acceptEdits")),
            target,
        )
        .await
        .expect("起こし直せること");
    let argv = 起動引数(&session).await;

    軽い引数が入っている(&argv);
    フックの注入は残っている(&argv);
    assert_eq!(
        値(&argv, "--resume").as_deref(),
        Some(target.to_string().as_str()),
        "{argv:?}"
    );
    session.kill();
}

#[tokio::test]
async fn 軽いモードを戻すと次に起こすものからは絞られない() {
    let manager = common::manager();
    manager.set_light_sessions(true);
    let 軽い = manager.spawn(&common::work_dir()).expect("1本目");
    軽い引数が入っている(&起動引数(&軽い).await);

    manager.set_light_sessions(false);
    let 通常 = manager.spawn(&common::work_dir()).expect("2本目");
    let argv = 起動引数(&通常).await;

    assert!(
        !argv.iter().any(|arg| arg.starts_with("--setting-sources")),
        "戻したのに設定ソースを絞っている: {argv:?}"
    );
    フックの注入は残っている(&argv);
    軽い.kill();
    通常.kill();
}

#[tokio::test]
async fn 修復セッションが自分で渡す設定ソースは二重にならない() {
    // 自己修復の無人セッションは `--setting-sources project,local` を自分で渡す。
    // 軽いモードがオンでも、同じ引数を重ねて渡さない
    let manager = common::manager();
    manager.set_light_sessions(true);
    let args: Vec<String> = [
        "--permission-mode",
        "acceptEdits",
        "--setting-sources",
        "project,local",
    ]
    .iter()
    .map(|arg| arg.to_string())
    .collect();

    let session = manager
        .spawn_with_args(&common::work_dir(), &args)
        .expect("起こせること");
    let argv = 起動引数(&session).await;

    軽い引数が入っている(&argv);
    assert_eq!(
        argv.iter().filter(|arg| *arg == "project,local").count(),
        1,
        "{argv:?}"
    );
    session.kill();
}
