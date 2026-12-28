#![allow(non_snake_case)]

mod common;

use protocol::ws::ServerMessage;
use serde_json::json;
use session_host_core::{
    session::{Session, SessionManager},
    state::{HookEvent, HookInput},
};
use std::{sync::Arc, time::Duration};
use tokio::sync::broadcast;

async fn 起こす() -> (Arc<SessionManager>, Arc<Session>, common::Watcher) {
    let manager = common::manager();
    let (session, watcher) = common::start_session(&manager).await;
    manager.handle_hook(&session, &HookInput::new(HookEvent::Stop, json!({})));
    (manager, session, watcher)
}

async fn 画面を動かす(session: &Session, command: &str) {
    session
        .write_input(format!("{command}\r").as_bytes())
        .expect("擬似 claude へ命令を送れること");
    tokio::time::sleep(Duration::from_millis(500)).await;
}

async fn 中継を待つ(
    manager: &SessionManager,
    receiver: &mut broadcast::Receiver<ServerMessage>,
    expected: impl Fn(&Option<protocol::ScreenRelay>) -> bool,
) -> Option<protocol::ScreenRelay> {
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            manager.sweep_once();
            loop {
                match receiver.try_recv() {
                    Ok(ServerMessage::ScreenRelay { relay, .. }) if expected(&relay) => {
                        return relay;
                    }
                    Ok(_) | Err(broadcast::error::TryRecvError::Lagged(_)) => continue,
                    Err(broadcast::error::TryRecvError::Empty) => break,
                    Err(err) => panic!("配信が閉じた: {err}"),
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("期待した中継が届かなかった"))
}

#[tokio::test]
async fn 中継のキーは押した中継がまだ出ていて画面にダイアログがあるときだけ端末へ送る() {
    let (manager, session, _watcher) = 起こす().await;
    let mut 便 = manager.subscribe_events();
    画面を動かす(&session, "ask").await;
    let relay = 中継を待つ(&manager, &mut 便, |relay| {
        relay.as_ref().is_some_and(|relay| !relay.fading)
    })
    .await
    .expect("出る");

    assert_eq!(
        manager.press_relay_key(session.card_id, "down", relay.requested_at),
        Ok(()),
        "出ている中継のキーは通る"
    );
    let err = manager
        .press_relay_key(session.card_id, "down", relay.requested_at + 1)
        .expect_err("別の中継のキーは断る");
    assert_eq!(err, "画面が変わったので送りませんでした");
    let err = manager
        .press_relay_key(session.card_id, "ctrl-x", relay.requested_at)
        .expect_err("決めたキー以外は断る");
    assert!(err.contains("押せないキー"), "{err}");
}

#[tokio::test]
async fn ダイアログが消えたら消えかけの間もキーを送らない() {
    let (manager, session, _watcher) = 起こす().await;
    let mut 便 = manager.subscribe_events();
    画面を動かす(&session, "ask").await;
    let relay = 中継を待つ(&manager, &mut 便, |relay| {
        relay.as_ref().is_some_and(|relay| !relay.fading)
    })
    .await
    .expect("出る");

    画面を動かす(&session, "unask").await;
    let fading = 中継を待つ(&manager, &mut 便, |relay| {
        relay.as_ref().is_some_and(|relay| relay.fading)
    })
    .await
    .expect("消えたと最初に見た時点で、消えかけの印つきで配り直す");
    assert_eq!(fading.requested_at, relay.requested_at, "同じ中継のまま");
    assert_eq!(
        manager.press_relay_key(session.card_id, "enter", relay.requested_at),
        Err("画面が変わったので送りませんでした".to_string()),
        "★消えた後のキーが次の画面（入力欄）へ入る"
    );
    中継を待つ(&manager, &mut 便, |relay| relay.is_none()).await;
    assert_eq!(
        manager.press_relay_key(session.card_id, "enter", relay.requested_at),
        Err("画面が変わったので送りませんでした".to_string())
    );
}
