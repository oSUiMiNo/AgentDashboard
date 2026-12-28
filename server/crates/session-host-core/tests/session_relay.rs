#![allow(non_snake_case)]

mod common;

use protocol::{SessionStatus, ws::ServerMessage};
use serde_json::json;
use session_host_core::{
    session::{Session, SessionManager, rewind},
    state::{HookEvent, HookInput},
};
use std::{sync::Arc, time::Duration};
use tokio::sync::broadcast;

fn フック(manager: &SessionManager, session: &Arc<Session>, event: HookEvent) {
    manager.handle_hook(session, &HookInput::new(event, json!({})));
}

async fn 画面を動かす(session: &Session, command: &str) {
    session
        .write_input(format!("{command}\r").as_bytes())
        .expect("擬似 claude へ命令を送れること");
    tokio::time::sleep(Duration::from_millis(500)).await;
}

async fn 起こす(status_hook: HookEvent) -> (Arc<SessionManager>, Arc<Session>, common::Watcher) {
    let manager = common::manager();
    let (session, watcher) = common::start_session(&manager).await;
    フック(&manager, &session, status_hook);
    (manager, session, watcher)
}

async fn 中継を待つ(
    manager: &SessionManager,
    receiver: &mut broadcast::Receiver<ServerMessage>,
    expected_shown: bool,
    within: Duration,
) -> Option<protocol::ScreenRelay> {
    tokio::time::timeout(within, async {
        loop {
            manager.sweep_once();
            let mut waited = 0;
            while waited < 100 {
                match receiver.try_recv() {
                    Ok(ServerMessage::ScreenRelay { relay, .. })
                        if relay.is_some() == expected_shown =>
                    {
                        return relay;
                    }
                    Ok(_) | Err(broadcast::error::TryRecvError::Lagged(_)) => continue,
                    Err(broadcast::error::TryRecvError::Empty) => {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                        waited += 10;
                    }
                    Err(err) => panic!("配信が閉じた: {err}"),
                }
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("画面の中継（出す={expected_shown}）が届かなかった"))
}

fn 中継が配られていないか(receiver: &mut broadcast::Receiver<ServerMessage>) -> bool {
    loop {
        match receiver.try_recv() {
            Ok(ServerMessage::ScreenRelay { .. }) => return false,
            Ok(_) | Err(broadcast::error::TryRecvError::Lagged(_)) => continue,
            Err(_) => return true,
        }
    }
}

#[tokio::test]
async fn フックの確認が無いダイアログが出たら画面の末尾が中継され消えれば取り下げられる() {
    let (manager, session, _watcher) = 起こす(HookEvent::Stop).await;
    let mut 便 = manager.subscribe_events();

    画面を動かす(&session, "ask").await;
    let relay = 中継を待つ(&manager, &mut 便, true, Duration::from_secs(8))
        .await
        .expect("出す便には中身がある");
    assert!(
        relay.text.lines().count() <= 24,
        "末尾は24行まで: {}",
        relay.text.lines().count()
    );
    assert!(!relay.text.trim().is_empty());
    assert_eq!(
        session.meta().screen_relay.as_ref().map(|r| &r.text),
        Some(&relay.text),
        "記録の欄にも同じものが入る"
    );

    画面を動かす(&session, "unask").await;
    let gone = 中継を待つ(&manager, &mut 便, false, Duration::from_secs(8)).await;
    assert_eq!(gone, None);
    assert_eq!(session.meta().screen_relay, None);
}

#[tokio::test]
async fn 普通の出力では中継を出さない() {
    let (manager, session, _watcher) = 起こす(HookEvent::Stop).await;
    let mut 便 = manager.subscribe_events();

    for text in [
        "paint hello world",
        "paint 1. 2. 3. 4.",
        "paint ✽ Ebbing… (3s · thinking)",
    ] {
        画面を動かす(&session, text).await;
        for _ in 0..30 {
            manager.sweep_once();
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    assert!(中継が配られていないか(&mut 便), "★普通の出力が中継された");
    assert_eq!(session.meta().screen_relay, None);
}

#[tokio::test]
async fn 同じダイアログは二度配らない() {
    let (manager, session, _watcher) = 起こす(HookEvent::Stop).await;
    let mut 便 = manager.subscribe_events();
    画面を動かす(&session, "ask").await;
    中継を待つ(&manager, &mut 便, true, Duration::from_secs(8)).await;
    for _ in 0..40 {
        manager.sweep_once();
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(中継が配られていないか(&mut 便), "同じ内容が続けて配られた");
}

#[tokio::test]
async fn 巻き戻しは入力待ちでないと始めず_キーを1つも送らない() {
    let (manager, session, mut watcher) = 起こす(HookEvent::PreToolUse).await;
    assert_eq!(session.status(), SessionStatus::Working);
    watcher.drain_quiet_for(Duration::from_millis(300)).await;
    let before = watcher.total_bytes;

    let target = protocol::RewindTarget {
        nth_from_latest: 0,
        text_head: "なんでもよい発言".to_string(),
        same_text_after: None,
    };
    let outcome = session
        .rewind(&target, protocol::RewindAction::RestoreBoth)
        .await;
    assert!(!outcome.ok);
    assert!(
        outcome.message.contains("入力待ちのとき"),
        "{}",
        outcome.message
    );
    watcher.drain_quiet_for(Duration::from_millis(300)).await;
    assert_eq!(watcher.total_bytes, before, "端末へ何も書いていない");
    assert!(!session.is_rewinding());
    let _ = manager;
}

#[tokio::test]
async fn 巻き戻しの結果は便で届き_不明なカードだけが呼び出しの失敗になる() {
    let (manager, session, _watcher) = 起こす(HookEvent::PreToolUse).await;
    let mut 便 = manager.subscribe_events();
    let op = protocol::ws::OpId::new();
    let target = protocol::RewindTarget {
        nth_from_latest: 0,
        text_head: "なんでもよい発言".to_string(),
        same_text_after: None,
    };
    manager
        .start_rewind(
            session.card_id,
            target.clone(),
            protocol::RewindAction::SummarizeFrom,
            Some(op),
        )
        .expect("頼みは渡せる");
    let (outcome, answered) = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match 便.recv().await {
                Ok(ServerMessage::RewindOutcome {
                    card_id,
                    outcome,
                    op,
                }) if card_id == session.card_id => {
                    return (outcome, op);
                }
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(err) => panic!("配信が閉じた: {err}"),
            }
        }
    })
    .await
    .expect("結果が届く");
    assert!(!outcome.ok, "応答中の断りも結果の便で返る");
    assert_eq!(answered, Some(op), "結果は頼んだ画面の印を持って返る");

    let unknown = protocol::CardId::new();
    let error = manager
        .start_rewind(unknown, target, protocol::RewindAction::SummarizeFrom, None)
        .expect_err("知らないカードは渡せない");
    assert!(error.contains("見つかりません"), "{error}");
}

#[tokio::test]
async fn 巻き戻しの最中は指示を送れず_中継も出さず_終われば戻る() {
    let (manager, session, _watcher) = 起こす(HookEvent::Stop).await;
    assert_eq!(session.status(), SessionStatus::WaitingInput);
    let mut 便 = manager.subscribe_events();
    let timing = rewind::Timing {
        menu_open: Duration::from_millis(1_800),
        ..rewind::Timing::default()
    };
    let target = protocol::RewindTarget {
        nth_from_latest: 0,
        text_head: "なんでもよい発言".to_string(),
        same_text_after: None,
    };
    let running = {
        let session = Arc::clone(&session);
        tokio::spawn(async move {
            session
                .rewind_with(&target, protocol::RewindAction::RestoreBoth, &timing)
                .await
        })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(session.is_rewinding());
    let error = session
        .send_instruction("こんにちは")
        .await
        .expect_err("巻き戻しの最中は指示を送らない");
    assert!(error.to_string().contains("巻き戻しの最中"), "{error}");
    let second = session
        .rewind(
            &protocol::RewindTarget {
                nth_from_latest: 0,
                text_head: "二重".to_string(),
                same_text_after: None,
            },
            protocol::RewindAction::RestoreBoth,
        )
        .await;
    assert!(!second.ok);
    assert!(
        second.message.contains("ほかの巻き戻し"),
        "{}",
        second.message
    );

    common::send_line(&session, "ask");
    tokio::time::sleep(Duration::from_millis(500)).await;
    for _ in 0..20 {
        manager.sweep_once();
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        中継が配られていないか(&mut 便),
        "巻き戻しの最中は中継を出さない"
    );

    let outcome = running.await.expect("タスクが終わる");
    assert!(!outcome.ok, "擬似 claude には /rewind の一覧が無い");
    assert!(!session.is_rewinding(), "終わったら印が下りる");
}

#[tokio::test]
async fn 巻き戻しの最中は端末への直接入力を断り_終われば通る() {
    let (_manager, session, _watcher) = 起こす(HookEvent::Stop).await;
    let timing = rewind::Timing {
        menu_open: Duration::from_millis(1_800),
        ..rewind::Timing::default()
    };
    let target = protocol::RewindTarget {
        nth_from_latest: 0,
        text_head: "なんでもよい発言".to_string(),
        same_text_after: None,
    };
    let running = {
        let session = Arc::clone(&session);
        tokio::spawn(async move {
            session
                .rewind_with(&target, protocol::RewindAction::RestoreBoth, &timing)
                .await
        })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(session.is_rewinding());
    let error = session
        .write_terminal_input(b"\r")
        .expect_err("巻き戻しの最中は端末への直接入力を通さない");
    assert_eq!(
        error.to_string(),
        session_host_core::session::REWIND_TERMINAL_INPUT_REFUSED
    );

    running.await.expect("タスクが終わる");
    assert!(!session.is_rewinding());
    session
        .write_terminal_input(b"")
        .expect("巻き戻しが終われば直接入力は通る");
}

#[tokio::test]
async fn 先に始まった送信が終わるまで巻き戻しは端末を操作し始めない() {
    let manager = common::manager_with(session_host_core::config::SessionHostConfig {
        attachment_mark_wait_ms: 1_500,
        ..Default::default()
    });
    let (session, _watcher) = common::start_session(&manager).await;
    フック(&manager, &session, HookEvent::Stop);

    let mark = session.scrollback_mark();
    let sending = {
        let session = Arc::clone(&session);
        tokio::spawn(async move {
            let result = session
                .send_instruction_with("こんにちは", &["/無い場所/無い画像.png".to_string()])
                .await;
            let typed_by_rewind = session
                .scrollback_since(mark, 64 * 1024)
                .contains("/rewind");
            (result, typed_by_rewind)
        })
    };
    tokio::time::sleep(Duration::from_millis(200)).await;
    let timing = rewind::Timing {
        menu_open: Duration::from_millis(300),
        ..rewind::Timing::default()
    };
    let target = protocol::RewindTarget {
        nth_from_latest: 0,
        text_head: "なんでもよい発言".to_string(),
        same_text_after: None,
    };
    let _ = session
        .rewind_with(&target, protocol::RewindAction::RestoreBoth, &timing)
        .await;
    let (_result, typed_by_rewind) = sending.await.expect("送信のタスクが終わる");
    assert!(
        !typed_by_rewind,
        "巻き戻しは、先に始まった送信が終わるまで端末へ /rewind を打たない"
    );
}
