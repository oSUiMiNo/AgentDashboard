//! 本物の組み立て（`LocalServer::router`）が、大きい一覧を縮めて返すこと
//! （確認の台と選択の台の作り直し 設計F）。
#![allow(non_snake_case)]

mod common;

use common::TestServer;
use protocol::{CardId, ProjectId, SessionMeta, SessionStatus, ws::ServerMessage};
use server_core::registry::ReportOrigin;
use std::{
    io::{Read as _, Write as _},
    net::{SocketAddr, TcpStream},
};

fn card() -> SessionMeta {
    SessionMeta {
        card_id: CardId::new(),
        project: ProjectId("/tmp/project".to_string()),
        claude_session_id: None,
        resumed_from: None,
        permission_mode: None,
        model: None,
        model_label: None,
        model_requested: None,
        status: SessionStatus::Working,
        subagent_active: 0,
        last_activity_at: 1,
        last_assistant_message: Some("同じ言葉の続き。".repeat(100)),
        created_at: 1,
        hooks_seen: false,
        agent_id: None,
        agent_connected: true,
        account: None,
        toml_account: None,
        session_title: None,
        position: 0,
        nickname: None,
        branched_from: None,
        context_usage: None,
        effort: None,
        pending_prompt: None,
        screen_relay: None,
        rate_limits: None,
        cost: None,
    }
}

fn fetch(addr: SocketAddr, accept: Option<&str>) -> (String, usize) {
    let mut stream = TcpStream::connect(addr).expect("繋がること");
    let accept = accept.map_or_else(String::new, |kind| format!("Accept-Encoding: {kind}\r\n"));
    write!(
        stream,
        "GET /api/sessions HTTP/1.1\r\nHost: {addr}\r\n{accept}Connection: close\r\n\r\n"
    )
    .expect("送れること");
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).expect("読めること");
    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .expect("頭と本文の区切り");
    let head = String::from_utf8_lossy(&raw[..split]).to_ascii_lowercase();
    assert!(head.starts_with("http/1.1 200"), "{head}");
    (head, raw.len() - split - 4)
}

#[tokio::test]
async fn 一覧の応答は頼まれた形式で縮めて返す() {
    let server = TestServer::start().await;
    for _ in 0..8 {
        server
            .registry
            .apply(
                &ReportOrigin::local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(card()),
                },
            )
            .await;
    }
    let addr = server.addr;
    let (plain_head, plain) = tokio::task::spawn_blocking(move || fetch(addr, None))
        .await
        .expect("終わること");
    assert!(!plain_head.contains("content-encoding"), "{plain_head}");
    assert!(plain > 8_000, "縮める前の大きさ: {plain}");
    for kind in ["gzip", "br"] {
        let (head, size) = tokio::task::spawn_blocking(move || fetch(addr, Some(kind)))
            .await
            .expect("終わること");
        assert!(
            head.contains(&format!("content-encoding: {kind}")),
            "{head}"
        );
        assert!(size < plain / 4, "{kind}: {size} / {plain}");
    }
}
