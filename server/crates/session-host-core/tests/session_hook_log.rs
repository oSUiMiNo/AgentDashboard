#![allow(non_snake_case)]

mod common;

use serde_json::json;
use session_host_core::state::{HookEvent, HookInput};
use std::sync::Arc;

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

async fn フックを送ってログを集める(events: Vec<HookInput>) -> String {
    let manager = common::manager();
    let (session, _watcher) = common::start_session(&manager).await;
    let 溜め = 行の溜め::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(溜め.clone())
        .with_ansi(false)
        .with_max_level(tracing::Level::INFO)
        .finish();
    tracing::subscriber::with_default(subscriber, || {
        for input in &events {
            manager.handle_hook(&session, input);
        }
    });
    let bytes = 溜め.0.lock().expect("ロックが壊れていない").clone();
    String::from_utf8_lossy(&bytes).into_owned()
}

fn 通知(payload: serde_json::Value) -> HookInput {
    HookInput::new(HookEvent::Notification, payload)
}

#[tokio::test]
async fn 通知の種類と文面と欄の名前と前後の状態が1行で残る() {
    let 行 = フックを送ってログを集める(vec![
        HookInput::new(HookEvent::PreToolUse, json!({})),
        通知(json!({
            "notification_type": "permission_prompt",
            "title": "Claude Code",
            "message": "Held peer message — from uds:/tmp/cc-socks/0000.sock (peer claims name: example)",
            "session_id": "x"
        })),
    ])
    .await;

    assert_eq!(行.matches("通知を受け取った").count(), 1, "{行}");
    assert!(
        行.contains("notification_type=\"permission_prompt\""),
        "{行}"
    );
    assert!(行.contains("notification_title=Claude Code"), "{行}");
    assert!(
        行.contains("notification_message=Held peer message — from uds:/tmp/cc-socks/0000.sock"),
        "{行}"
    );
    assert!(
        行.contains("payload_keys=message,notification_type,session_id,title"),
        "{行}"
    );
    assert!(
        行.contains("before=Working") && 行.contains("after=WaitingPermission"),
        "{行}"
    );
    assert!(
        行.contains("kind=\"hook\"") && 行.contains("card_id="),
        "{行}"
    );
}

#[tokio::test]
async fn 長い文面は先頭だけを残して全体の長さを数える() {
    let 長い = "あ".repeat(400);
    let 行 = フックを送ってログを集める(vec![通知(json!({
        "notification_type": "idle_prompt",
        "message": 長い
    }))])
    .await;

    assert!(行.contains("message_chars=400"), "{行}");
    assert!(
        行.contains(&format!("notification_message={}", "あ".repeat(160))),
        "{行}"
    );
    assert!(!行.contains(&"あ".repeat(161)), "{行}");
}

#[tokio::test]
async fn 知らない種類の通知や欄の無い通知もそのまま残す() {
    let 行 = フックを送ってログを集める(vec![
        通知(json!({"notification_type": "future_kind"})),
        通知(json!({})),
    ])
    .await;

    assert_eq!(行.matches("通知を受け取った").count(), 2, "{行}");
    assert!(行.contains("notification_type=\"future_kind\""), "{行}");
    assert!(行.contains("notification_type=\"-\""), "{行}");
}

#[tokio::test]
async fn 通知以外のフックは1行も残さない() {
    let 行 = フックを送ってログを集める(vec![
        HookInput::new(HookEvent::PreToolUse, json!({})),
        HookInput::new(HookEvent::PostToolUse, json!({})),
        HookInput::new(HookEvent::UserPromptSubmit, json!({})),
    ])
    .await;

    assert!(!行.contains("通知を受け取った"), "{行}");
}
