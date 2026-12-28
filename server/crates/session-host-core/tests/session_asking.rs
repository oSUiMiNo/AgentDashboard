#![allow(non_snake_case)]

mod common;

use protocol::SessionStatus;
use serde_json::json;
use session_host_core::{
    config::SessionHostConfig,
    session::{Session, SessionManager},
    state::{self, HookEvent, HookInput},
};
use std::{sync::Arc, time::Duration};

fn フック(manager: &SessionManager, session: &Arc<Session>, event: HookEvent) {
    manager.handle_hook(session, &HookInput::new(event, json!({})));
}

fn 通知(manager: &SessionManager, session: &Arc<Session>, kind: &str) {
    manager.handle_hook(
        session,
        &HookInput::new(
            HookEvent::Notification,
            json!({"notification_type": kind, "message": "Claude needs your permission"}),
        ),
    );
}

async fn 画面を動かす(session: &Session, command: &str) {
    session
        .write_input(format!("{command}\r").as_bytes())
        .expect("擬似 claude へ命令を送れること");
    tokio::time::sleep(Duration::from_millis(800)).await;
}

async fn 起こして作業中にする() -> (Arc<SessionManager>, Arc<Session>, common::Watcher) {
    let manager = common::manager();
    let (session, watcher) = common::start_session(&manager).await;
    フック(&manager, &session, HookEvent::PreToolUse);
    assert_eq!(session.status(), SessionStatus::Working);
    (manager, session, watcher)
}

fn 見張りを回す(manager: &SessionManager, times: usize) {
    for _ in 0..times {
        manager.sweep_once();
    }
}

fn 現在時刻() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("時計が進んでいる")
        .as_millis() as i64
}

#[tokio::test]
async fn 質問が画面に出たら作業中から権限確認待ちになる() {
    let (manager, session, _watcher) = 起こして作業中にする().await;

    画面を動かす(&session, "ask").await;
    見張りを回す(&manager, 1);
    assert_eq!(
        session.status(),
        SessionStatus::WaitingPermission,
        "★質問が出ているのに権限確認待ちにならない"
    );
}

#[tokio::test]
async fn 質問が出ていなければ作業中も入力待ちも動かさない() {
    let (manager, session, _watcher) = 起こして作業中にする().await;
    見張りを回す(&manager, 3);
    assert_eq!(session.status(), SessionStatus::Working);

    フック(&manager, &session, HookEvent::Stop);
    見張りを回す(&manager, 3);
    assert_eq!(session.status(), SessionStatus::WaitingInput);
}

#[tokio::test]
async fn スピナーが出ていれば質問の字が見えても権限確認待ちにしない() {
    let (manager, session, _watcher) = 起こして作業中にする().await;

    画面を動かす(&session, "paint ✽ Ebbing… (3s · thinking)").await;
    画面を動かす(&session, "ask").await;
    見張りを回す(&manager, 1);
    assert_eq!(session.status(), SessionStatus::Working);
}

#[tokio::test]
async fn 画面が立てた権限確認待ちはツールのフックで作業中へ戻らない() {
    let (manager, session, _watcher) = 起こして作業中にする().await;
    画面を動かす(&session, "ask").await;
    見張りを回す(&manager, 1);
    assert_eq!(session.status(), SessionStatus::WaitingPermission);

    フック(&manager, &session, HookEvent::PreToolUse);
    フック(&manager, &session, HookEvent::PostToolUse);
    assert_eq!(
        session.status(),
        SessionStatus::WaitingPermission,
        "★サブエージェントのツールのフックで、質問待ちが作業中に戻っている"
    );

    フック(&manager, &session, HookEvent::Stop);
    assert_eq!(
        session.status(),
        SessionStatus::WaitingPermission,
        "ターンの終わりでも下りない"
    );
}

#[tokio::test]
async fn 質問が消えたら画面が立てた権限確認待ちを下ろして活動の時刻を進める() {
    let (manager, session, _watcher) = 起こして作業中にする().await;
    画面を動かす(&session, "ask").await;
    見張りを回す(&manager, 1);
    assert_eq!(session.status(), SessionStatus::WaitingPermission);
    let 立てる前の活動 = session.meta().last_activity_at;

    画面を動かす(&session, "unask").await;
    見張りを回す(&manager, 1);
    assert_eq!(
        session.status(),
        SessionStatus::WaitingPermission,
        "消えて見えた1回だけでは下ろさない（描き直しの途中かもしれない）"
    );
    見張りを回す(&manager, 1);
    assert_eq!(
        session.status(),
        SessionStatus::WaitingInput,
        "★質問が消えたのに権限確認待ちのまま残っている"
    );

    let meta = session.meta();
    assert!(
        meta.last_activity_at > 立てる前の活動,
        "質問が閉じたことは活動である（古い時刻のままだと、閉じた直後に寝かされる）"
    );
    assert!(!state::due_for_auto_sleep(&meta, 現在時刻(), 3_600));
}

#[tokio::test]
async fn 質問が消えてスピナーが出ていれば作業中へ戻る() {
    let (manager, session, _watcher) = 起こして作業中にする().await;
    画面を動かす(&session, "ask").await;
    見張りを回す(&manager, 1);
    assert_eq!(session.status(), SessionStatus::WaitingPermission);

    画面を動かす(&session, "unask").await;
    画面を動かす(&session, "paint ✽ Ebbing… (1s · thinking)").await;
    見張りを回す(&manager, 2);
    assert_eq!(session.status(), SessionStatus::Working);
}

#[tokio::test]
async fn 質問が閉じたあと人が指示を打てば作業中になり質問が残っていれば戻る() {
    let (manager, session, _watcher) = 起こして作業中にする().await;
    画面を動かす(&session, "ask").await;
    見張りを回す(&manager, 1);
    assert_eq!(session.status(), SessionStatus::WaitingPermission);

    フック(&manager, &session, HookEvent::UserPromptSubmit);
    assert_eq!(
        session.status(),
        SessionStatus::Working,
        "人の指示では下りる"
    );
    tokio::time::sleep(Duration::from_millis(5_100)).await;
    見張りを回す(&manager, 1);
    assert_eq!(
        session.status(),
        SessionStatus::WaitingPermission,
        "質問は画面に残っているので、次の見張りで戻る"
    );
}

#[tokio::test]
async fn フックが立てた権限確認待ちは画面に質問が無くても下ろさない() {
    let (manager, session, _watcher) = 起こして作業中にする().await;
    通知(&manager, &session, "permission_prompt");
    assert_eq!(session.status(), SessionStatus::WaitingPermission);

    見張りを回す(&manager, 4);
    assert_eq!(
        session.status(),
        SessionStatus::WaitingPermission,
        "★画面読みが外れても、フックが立てた本物の権限確認を見落とさない側に倒れていない"
    );

    フック(&manager, &session, HookEvent::PreToolUse);
    assert_eq!(
        session.status(),
        SessionStatus::Working,
        "フックが立てたものは、今までどおりツールのフックで下りる"
    );
}

#[tokio::test]
async fn 画面が立てたあとにフックの通知が届けばフックのものとして残る() {
    let (manager, session, _watcher) = 起こして作業中にする().await;
    画面を動かす(&session, "ask").await;
    見張りを回す(&manager, 1);
    assert_eq!(session.status(), SessionStatus::WaitingPermission);

    通知(&manager, &session, "permission_prompt");
    画面を動かす(&session, "unask").await;
    見張りを回す(&manager, 4);
    assert_eq!(
        session.status(),
        SessionStatus::WaitingPermission,
        "フックが言い直したものは、画面から質問が消えても下ろさない"
    );
}

#[tokio::test]
async fn 入力待ちのカードでも画面に選択待ちが出れば権限確認待ちになり閉じれば戻る() {
    let manager = common::manager();
    let (session, _watcher) = common::start_session(&manager).await;
    フック(&manager, &session, HookEvent::Stop);
    assert_eq!(session.status(), SessionStatus::WaitingInput);

    画面を動かす(&session, "ask").await;
    見張りを回す(&manager, 1);
    assert_eq!(session.status(), SessionStatus::WaitingPermission);

    画面を動かす(&session, "unask").await;
    見張りを回す(&manager, 2);
    assert_eq!(session.status(), SessionStatus::WaitingInput);
}

#[tokio::test]
async fn 停滞に落ちる周でも質問が出ていれば権限確認待ちになる() {
    let manager = common::manager_with(SessionHostConfig {
        stalled_threshold_secs: 1,
        ..Default::default()
    });
    let (session, _watcher) = common::start_session(&manager).await;
    フック(&manager, &session, HookEvent::UserPromptSubmit);
    画面を動かす(&session, "ask").await;
    tokio::time::sleep(Duration::from_millis(400)).await;

    見張りを回す(&manager, 1);
    assert_eq!(
        session.status(),
        SessionStatus::WaitingPermission,
        "停滞に落ちる周でも、質問が出ていれば人の番として出す"
    );
}

#[tokio::test]
async fn 画面読みで権限確認待ちにしたこととその画面の末尾がログに残る() {
    let (manager, session, _watcher) = 起こして作業中にする().await;
    画面を動かす(&session, "ask").await;

    let 溜め = 行の溜め::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(溜め.clone())
        .with_ansi(false)
        .with_max_level(tracing::Level::INFO)
        .finish();
    tracing::subscriber::with_default(subscriber, || {
        見張りを回す(&manager, 1);
    });
    let 行 = String::from_utf8_lossy(&溜め.0.lock().expect("ロックが壊れていない")).into_owned();
    assert!(
        行.contains("画面に選択待ちが出ているので、権限確認待ちにした"),
        "{行}"
    );
    assert!(
        行.contains("Esc to cancel"),
        "画面の末尾が材料として残る: {行}"
    );
}

#[derive(Clone, Default)]
struct 行の溜め(Arc<std::sync::Mutex<Vec<u8>>>);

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
