#![allow(non_snake_case)]
//! 権限確認のフック（`PermissionRequest`）の受け口が、画面からの答えを待って返す往復
//! （操作の強化 設計§2）。
//!
//! 本物の axum の受け口（`hooks::routes_with_prompt_wait`）を立て、本物の TCP で叩く。
//! 確かめたいのは**待つ・返す・消える**の継ぎ目で、関数を直接呼ぶ形では、
//! 「クライアントが切れたら axum が待ちを落とす」ことが確かめられない。

mod common;

use protocol::{PendingPrompt, PromptAnswer, PromptKind, ws::ServerMessage};
use serde_json::{Value, json};
use session_host_core::{
    config::SessionHostConfig,
    events::{EventSink, KillAnswered, LocalEventBus, ReviveAnswered, TranscriptReport},
    hooks,
    session::{Session, SessionManager},
};
use std::{
    io::Write as _,
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::broadcast,
};

const 待ち: Duration = Duration::from_secs(20);

struct 受け口 {
    addr: std::net::SocketAddr,
}

async fn 受け口を立てる(manager: &Arc<SessionManager>, 待つ上限: Duration) -> 受け口 {
    let (listener, port) = hooks::bind(0).await.expect("待ち受けられること");
    let app = hooks::routes_with_prompt_wait(Arc::clone(manager), 待つ上限);
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    受け口 {
        addr: std::net::SocketAddr::from(([127, 0, 0, 1], port)),
    }
}

fn 要求の文(token: &str, event: &str, body: &str) -> String {
    format!(
        "POST /hook/{token}/{event} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

struct 応答 {
    status: u16,
    headers: String,
    body: String,
}

fn 応答を読む(raw: &[u8]) -> 応答 {
    let text = String::from_utf8_lossy(raw).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse().ok())
        .expect("状態行を読めること");
    応答 {
        status,
        headers: head.to_string(),
        body: body.to_string(),
    }
}

async fn 送って待つ(addr: std::net::SocketAddr, 文: String) -> 応答 {
    let mut stream = TcpStream::connect(addr).await.expect("繋がること");
    stream.write_all(文.as_bytes()).await.expect("送れること");
    let mut raw = Vec::new();
    tokio::time::timeout(待ち, stream.read_to_end(&mut raw))
        .await
        .expect("応答が返ること")
        .expect("読めること");
    応答を読む(&raw)
}

async fn 次の便(
    receiver: &mut broadcast::Receiver<ServerMessage>,
    what: &str,
    matches: impl Fn(&Option<PendingPrompt>) -> bool,
) -> Option<PendingPrompt> {
    tokio::time::timeout(待ち, async {
        loop {
            match receiver.recv().await {
                Ok(ServerMessage::Prompt { prompt, .. }) if matches(&prompt) => return prompt,
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(err) => panic!("配信が閉じた: {err}"),
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("{what} が届かなかった"))
}

fn 権限の入力() -> String {
    json!({
        "tool_name": "Bash",
        "tool_input": {"command": "ls", "description": "一覧"},
        "permission_suggestions": [
            {"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": "ls *"}],
             "behavior": "allow", "destination": "session"}
        ],
        "permission_mode": "default"
    })
    .to_string()
}

async fn 準備(
    待つ上限: Duration,
) -> (Arc<SessionManager>, Arc<Session>, 受け口, common::Watcher) {
    let manager = common::manager();
    let (session, watcher) = common::start_session(&manager).await;
    let 口 = 受け口を立てる(&manager, 待つ上限).await;
    (manager, session, 口, watcher)
}

#[tokio::test]
async fn 答えがそのままフックの返事の本文になる() {
    let (manager, session, 口, _watcher) = 準備(Duration::from_secs(30)).await;
    let mut 便 = manager.subscribe_events();
    let 文 = 要求の文(session.token(), "PermissionRequest", &権限の入力());
    let addr = 口.addr;
    let 待っている = tokio::spawn(async move { 送って待つ(addr, 文).await });

    let prompt = 次の便(&mut 便, "確認の出現", |p| p.is_some())
        .await
        .expect("出現");
    assert_eq!(prompt.kind, PromptKind::Permission);
    assert_eq!(prompt.tool_name, "Bash");
    assert_eq!(prompt.suggestions.len(), 1);
    assert_eq!(
        session
            .meta()
            .pending_prompt
            .as_ref()
            .map(|p| &p.request_id),
        Some(&prompt.request_id),
        "器の控えにも載っている（後から繋いだ画面が現状を得られる）"
    );

    manager
        .answer_prompt(
            session.card_id,
            &prompt.request_id,
            &PromptAnswer::Allow {
                suggestion: Some(0),
            },
        )
        .expect("答えられること");

    let 応答 = 待っている.await.expect("終わること");
    assert_eq!(応答.status, 200);
    assert!(
        応答.headers.to_lowercase().contains("application/json"),
        "{}",
        応答.headers
    );
    let 本文: Value = serde_json::from_str(応答.body.trim()).expect("本文が JSON であること");
    assert_eq!(
        本文["hookSpecificOutput"]["hookEventName"],
        "PermissionRequest"
    );
    assert_eq!(
        本文["hookSpecificOutput"]["decision"]["behavior"], "allow",
        "{本文}"
    );
    assert_eq!(
        本文["hookSpecificOutput"]["decision"]["updatedPermissions"][0]["type"],
        "addRules"
    );

    次の便(&mut 便, "確認の消滅", |p| p.is_none()).await;
    assert!(session.meta().pending_prompt.is_none());
}

async fn 権限確認待ちにして確認を出す(
    manager: &Arc<SessionManager>,
    session: &Arc<Session>,
    口: &受け口,
) -> (tokio::task::JoinHandle<応答>, PendingPrompt) {
    let mut 便 = manager.subscribe_events();
    let 文 = 要求の文(session.token(), "PermissionRequest", &権限の入力());
    let addr = 口.addr;
    let 待っている = tokio::spawn(async move { 送って待つ(addr, 文).await });
    let prompt = 次の便(&mut 便, "確認の出現", |p| p.is_some())
        .await
        .expect("出現");
    let 通知 = json!({
        "notification_type": "permission_prompt",
        "message": "Claude needs your permission to use Bash"
    })
    .to_string();
    送って待つ(口.addr, 要求の文(session.token(), "Notification", &通知)).await;
    assert_eq!(
        session.status(),
        protocol::SessionStatus::WaitingPermission,
        "通知でフックが権限確認待ちを立てる"
    );
    (待っている, prompt)
}

#[tokio::test]
async fn 拒否で答えたら権限確認待ちを下ろし_返答が終われば入力待ちになる() {
    let (manager, session, 口, _watcher) = 準備(Duration::from_secs(30)).await;
    let (待っている, prompt) = 権限確認待ちにして確認を出す(&manager, &session, &口).await;

    manager
        .answer_prompt(
            session.card_id,
            &prompt.request_id,
            &PromptAnswer::Deny {
                message: Some("だめ".to_string()),
                interrupt: false,
            },
        )
        .expect("答えられること");
    待っている.await.expect("終わること");
    assert_eq!(
        session.status(),
        protocol::SessionStatus::Working,
        "拒否はツールが動かず、戻すフックが来ない。答えた時点で作業中へ戻す"
    );

    送って待つ(口.addr, 要求の文(session.token(), "Stop", "{}")).await;
    assert_eq!(
        session.status(),
        protocol::SessionStatus::WaitingInput,
        "返答が終われば入力待ち（権限確認待ちのまま残らない）"
    );
}

#[tokio::test]
async fn 会話ごと中断する拒否は入力待ちへ下ろす() {
    let (manager, session, 口, _watcher) = 準備(Duration::from_secs(30)).await;
    let (待っている, prompt) = 権限確認待ちにして確認を出す(&manager, &session, &口).await;

    manager
        .answer_prompt(
            session.card_id,
            &prompt.request_id,
            &PromptAnswer::Deny {
                message: None,
                interrupt: true,
            },
        )
        .expect("答えられること");
    待っている.await.expect("終わること");
    assert_eq!(session.status(), protocol::SessionStatus::WaitingInput);
}

#[tokio::test]
async fn 要求idが違う答えは断られ確認も受け口も動かない() {
    let (manager, session, 口, _watcher) = 準備(Duration::from_secs(30)).await;
    let mut 便 = manager.subscribe_events();
    let 文 = 要求の文(session.token(), "PermissionRequest", &権限の入力());
    let addr = 口.addr;
    let 待っている = tokio::spawn(async move { 送って待つ(addr, 文).await });
    let prompt = 次の便(&mut 便, "確認の出現", |p| p.is_some())
        .await
        .expect("出現");

    let err = manager
        .answer_prompt(
            session.card_id,
            "ちがうid",
            &PromptAnswer::Allow { suggestion: None },
        )
        .expect_err("断られること");
    assert!(err.contains("古く"), "{err}");
    assert_eq!(
        session.meta().pending_prompt.map(|p| p.request_id),
        Some(prompt.request_id.clone()),
        "確認は残る"
    );
    assert!(!待っている.is_finished(), "受け口はまだ待っている");

    let err = manager
        .answer_prompt(
            session.card_id,
            &prompt.request_id,
            &PromptAnswer::PlanApprove {
                mode: protocol::PlanApproveMode::Auto,
            },
        )
        .expect_err("種類に合わない答えは断られること");
    assert!(err.contains("答えられません"), "{err}");
    assert!(session.meta().pending_prompt.is_some());

    manager
        .answer_prompt(
            session.card_id,
            &prompt.request_id,
            &PromptAnswer::Deny {
                message: Some("だめ".to_string()),
                interrupt: false,
            },
        )
        .expect("正しい答えは通ること");
    let 応答 = 待っている.await.expect("終わること");
    let 本文: Value = serde_json::from_str(応答.body.trim()).expect("JSON");
    assert_eq!(本文["hookSpecificOutput"]["decision"]["behavior"], "deny");
    assert_eq!(本文["hookSpecificOutput"]["decision"]["message"], "だめ");
}

async fn 結果を待つ(
    receiver: &mut broadcast::Receiver<ServerMessage>,
    op: protocol::ws::OpId,
) -> (bool, String) {
    tokio::time::timeout(待ち, async {
        loop {
            match receiver.recv().await {
                Ok(ServerMessage::PromptResult {
                    op: Some(answered),
                    ok,
                    message,
                    ..
                }) if answered == op => return (ok, message),
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(err) => panic!("配信が閉じた: {err}"),
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("答えの結果が届かなかった"))
}

#[tokio::test]
async fn 印つきの答えは渡せたかを確認が消える知らせより先に印つきで返す() {
    let (manager, session, 口, _watcher) = 準備(Duration::from_secs(30)).await;
    let mut 便 = manager.subscribe_events();
    let 文 = 要求の文(session.token(), "PermissionRequest", &権限の入力());
    let addr = 口.addr;
    let 待っている = tokio::spawn(async move { 送って待つ(addr, 文).await });
    let prompt = 次の便(&mut 便, "確認の出現", |p| p.is_some())
        .await
        .expect("出現");

    let 他の画面の印 = protocol::ws::OpId::new();
    let 印 = protocol::ws::OpId::new();
    manager
        .answer_prompt_op(
            session.card_id,
            "ちがうid",
            &PromptAnswer::Allow { suggestion: None },
            Some(他の画面の印),
        )
        .expect("印つきの断りは Err にしない（二重に知らせない）");
    let (ok, message) = 結果を待つ(&mut 便, 他の画面の印).await;
    assert!(!ok, "要求 ID が違う答えは渡せない");
    assert!(message.contains("古く"), "{message}");
    assert!(session.meta().pending_prompt.is_some(), "確認は残る");

    manager
        .answer_prompt_op(
            session.card_id,
            &prompt.request_id,
            &PromptAnswer::Allow { suggestion: None },
            Some(印),
        )
        .expect("答えられること");
    loop {
        match tokio::time::timeout(待ち, 便.recv())
            .await
            .expect("届くこと")
            .expect("配信が生きている")
        {
            ServerMessage::PromptResult {
                op: Some(answered),
                ok,
                ..
            } if answered == 印 => {
                assert!(ok, "受け口へ渡せた");
                break;
            }
            ServerMessage::Prompt { prompt: None, .. } => {
                panic!("★確認が消えた知らせが、渡せた結果より先に届いた")
            }
            _ => {}
        }
    }
    待っている.await.expect("終わること");
    次の便(&mut 便, "確認の消滅", |p| p.is_none()).await;
}

#[tokio::test]
async fn 印つきの答えは確認がもう無ければ渡せなかった理由を返す() {
    let (manager, session, 口, _watcher) = 準備(Duration::from_secs(30)).await;
    let mut 便 = manager.subscribe_events();
    let mut stream = TcpStream::connect(口.addr).await.expect("繋がること");
    stream
        .write_all(要求の文(session.token(), "PermissionRequest", &権限の入力()).as_bytes())
        .await
        .expect("送れること");
    let prompt = 次の便(&mut 便, "確認の出現", |p| p.is_some())
        .await
        .expect("出現");
    drop(stream);
    次の便(&mut 便, "接続断による確認の消滅", |p| {
        p.is_none()
    })
    .await;

    let 印 = protocol::ws::OpId::new();
    manager
        .answer_prompt_op(
            session.card_id,
            &prompt.request_id,
            &PromptAnswer::Allow { suggestion: None },
            Some(印),
        )
        .expect("印つきの断りは Err にしない");
    let (ok, message) = 結果を待つ(&mut 便, 印).await;
    assert!(!ok, "もう答える先が無い");
    assert!(!message.is_empty(), "理由を添える");
}

#[tokio::test]
async fn 待ちの上限が来たら本文なしで返して確認を消す() {
    let (manager, session, 口, _watcher) = 準備(Duration::from_millis(400)).await;
    let mut 便 = manager.subscribe_events();
    let 文 = 要求の文(session.token(), "PermissionRequest", &権限の入力());
    let 応答 = 送って待つ(口.addr, 文).await;
    assert_eq!(応答.status, 204);
    assert!(応答.body.is_empty());
    次の便(&mut 便, "確認の出現", |p| p.is_some()).await;
    次の便(&mut 便, "確認の消滅", |p| p.is_none()).await;
    assert!(session.meta().pending_prompt.is_none());
}

#[tokio::test]
async fn フックの接続が切れたら確認を消す() {
    let (manager, session, 口, _watcher) = 準備(Duration::from_secs(30)).await;
    let mut 便 = manager.subscribe_events();
    let mut stream = TcpStream::connect(口.addr).await.expect("繋がること");
    stream
        .write_all(要求の文(session.token(), "PermissionRequest", &権限の入力()).as_bytes())
        .await
        .expect("送れること");
    次の便(&mut 便, "確認の出現", |p| p.is_some()).await;
    assert!(session.meta().pending_prompt.is_some());

    drop(stream);

    次の便(&mut 便, "接続断による確認の消滅", |p| {
        p.is_none()
    })
    .await;
    assert!(session.meta().pending_prompt.is_none());
    let err = manager
        .answer_prompt(
            session.card_id,
            "どれでも",
            &PromptAnswer::Allow { suggestion: None },
        )
        .expect_err("もう答える先が無い");
    assert!(err.contains("ありません"), "{err}");
}

async fn 通知で待たせてからフックを切る(
    manager: &Arc<SessionManager>,
    session: &Arc<Session>,
    口: &受け口,
) {
    let mut 便 = manager.subscribe_events();
    let mut stream = TcpStream::connect(口.addr).await.expect("繋がること");
    stream
        .write_all(要求の文(session.token(), "PermissionRequest", &権限の入力()).as_bytes())
        .await
        .expect("送れること");
    次の便(&mut 便, "確認の出現", |p| p.is_some()).await;
    let 通知 = json!({
        "notification_type": "permission_prompt",
        "message": "Claude needs your permission to use Bash"
    })
    .to_string();
    送って待つ(口.addr, 要求の文(session.token(), "Notification", &通知)).await;
    assert_eq!(
        session.status(),
        protocol::SessionStatus::WaitingPermission,
        "通知でフックが権限確認待ちを立てる"
    );
    drop(stream);
    次の便(&mut 便, "接続断による確認の消滅", |p| {
        p.is_none()
    })
    .await;
}

#[tokio::test]
async fn ターミナルで拒否して画面にダイアログが無ければ権限確認待ちを下ろす() {
    let (manager, session, 口, _watcher) = 準備(Duration::from_secs(30)).await;
    通知で待たせてからフックを切る(&manager, &session, &口).await;

    for _ in 0..4 {
        manager.sweep_once();
    }
    assert_ne!(
        session.status(),
        protocol::SessionStatus::WaitingPermission,
        "★ダイアログが消えたのに、通知が立てた権限確認待ちが残っている"
    );
}

#[tokio::test]
async fn フックが切れてもダイアログが画面に残っていれば権限確認待ちは下ろさない() {
    let (manager, session, 口, _watcher) = 準備(Duration::from_secs(30)).await;
    session
        .send_instruction("ask")
        .await
        .expect("擬似 claude へ命令を送れること");
    tokio::time::sleep(Duration::from_millis(800)).await;
    通知で待たせてからフックを切る(&manager, &session, &口).await;

    for _ in 0..4 {
        manager.sweep_once();
    }
    assert_eq!(
        session.status(),
        protocol::SessionStatus::WaitingPermission,
        "ダイアログが残っているうちは待ちを下ろさない"
    );
}

fn 同じ呼び出しの入力() -> Value {
    serde_json::from_str(&権限の入力()).expect("JSON")
}

fn 呼び出しの便(event: &str, agent_id: Option<&str>, same_call: bool) -> String {
    let mut body = if same_call {
        let input = 同じ呼び出しの入力();
        json!({"tool_name": input["tool_name"], "tool_input": input["tool_input"]})
    } else {
        json!({"tool_name": "Bash", "tool_input": {"command": "pwd"}})
    };
    if let Some(id) = agent_id {
        body["agent_id"] = json!(id);
        body["agent_type"] = json!("general-purpose");
    }
    let _ = event;
    body.to_string()
}

async fn 確認を出して便を送る(
    event: &str,
    body: &str,
    agent_id: Option<&str>,
) -> (
    Arc<SessionManager>,
    Arc<Session>,
    受け口,
    common::Watcher,
    tokio::task::JoinHandle<応答>,
) {
    let (manager, session, 口, watcher) = 準備(Duration::from_secs(30)).await;
    let mut 便 = manager.subscribe_events();
    let mut input = 同じ呼び出しの入力();
    if let Some(id) = agent_id {
        input["agent_id"] = json!(id);
    }
    let 文 = 要求の文(session.token(), "PermissionRequest", &input.to_string());
    let addr = 口.addr;
    let 待っている = tokio::spawn(async move { 送って待つ(addr, 文).await });
    次の便(&mut 便, "確認の出現", |p| p.is_some()).await;
    let 次 = 送って待つ(口.addr, 要求の文(session.token(), event, body)).await;
    assert_eq!(次.status, 204, "{event}");
    (manager, session, 口, watcher, 待っている)
}

#[tokio::test]
async fn 同じカードの次のフックが届いたら確認を消す() {
    let 同じ = 呼び出しの便("", None, true);
    let 別 = 呼び出しの便("", None, false);
    for (event, body) in [
        ("PreToolUse", 別.as_str()),
        ("PostToolUse", 同じ.as_str()),
        ("Stop", "{}"),
        ("UserPromptSubmit", "{}"),
        ("SessionEnd", "{}"),
    ] {
        let (manager, session, 口, _watcher) = 準備(Duration::from_secs(30)).await;
        let mut 便 = manager.subscribe_events();
        let 文 = 要求の文(session.token(), "PermissionRequest", &権限の入力());
        let addr = 口.addr;
        let 待っている = tokio::spawn(async move { 送って待つ(addr, 文).await });
        次の便(&mut 便, "確認の出現", |p| p.is_some()).await;

        let 次 = 送って待つ(口.addr, 要求の文(session.token(), event, body)).await;
        assert_eq!(次.status, 204, "{event}");

        次の便(&mut 便, &format!("{event} による消滅"), |p| {
            p.is_none()
        })
        .await;
        assert!(session.meta().pending_prompt.is_none(), "{event}");
        let 最初 = tokio::time::timeout(待ち, 待っている)
            .await
            .unwrap_or_else(|_| panic!("{event}：待っていた受け口が返らない"))
            .expect("終わること");
        assert_eq!(
            最初.status, 204,
            "{event}：ターミナルで済んだ確認は本文なし"
        );
        assert!(最初.body.is_empty(), "{event}");
    }
}

#[tokio::test]
async fn 遅れて届いた同じ呼び出しの道具の前フックでは確認は消えない() {
    let body = 呼び出しの便("PreToolUse", None, true);
    let (_manager, session, _口, _watcher, 待っている) =
        確認を出して便を送る("PreToolUse", &body, None).await;
    assert!(
        session.meta().pending_prompt.is_some(),
        "確認の前に出た同じ呼び出しの PreToolUse が遅れて届いただけでは消さない"
    );
    assert!(!待っている.is_finished(), "受け口はまだ答えを待っている");
    待っている.abort();
}

#[tokio::test]
async fn 別の動き手の道具のフックでは確認は消えない() {
    for event in ["PreToolUse", "PostToolUse"] {
        for same_call in [true, false] {
            let body = 呼び出しの便(event, Some("sub-1"), same_call);
            let (_manager, session, _口, _watcher, 待っている) =
                確認を出して便を送る(event, &body, None).await;
            assert!(
                session.meta().pending_prompt.is_some(),
                "{event}（同じ呼び出し={same_call}）：サブエージェントの道具のフックで本体の確認は消さない"
            );
            待っている.abort();
        }
    }
    for event in ["PreToolUse", "PostToolUse"] {
        let body = 呼び出しの便(event, None, false);
        let (_manager, session, _口, _watcher, 待っている) =
            確認を出して便を送る(event, &body, Some("sub-1")).await;
        assert!(
            session.meta().pending_prompt.is_some(),
            "{event}：本体の道具のフックでサブエージェントの確認は消さない"
        );
        待っている.abort();
    }
}

#[tokio::test]
async fn 同じ動き手の別の呼び出しの道具の前フックなら確認は消える() {
    for agent in [None, Some("sub-1")] {
        let body = 呼び出しの便("PreToolUse", agent, false);
        let (_manager, session, _口, _watcher, 待っている) =
            確認を出して便を送る("PreToolUse", &body, agent).await;
        assert!(
            session.meta().pending_prompt.is_none(),
            "{agent:?}：拒否されてモデルが次の道具へ進んだ"
        );
        待っている.abort();
    }
}

#[tokio::test]
async fn 同じ動き手の同じ呼び出しの道具の後フックなら確認は消える() {
    for agent in [None, Some("sub-1")] {
        let body = 呼び出しの便("PostToolUse", agent, true);
        let (_manager, session, _口, _watcher, 待っている) =
            確認を出して便を送る("PostToolUse", &body, agent).await;
        assert!(
            session.meta().pending_prompt.is_none(),
            "{agent:?}：ターミナルで許可されて道具が動いた"
        );
        待っている.abort();
    }
}

#[tokio::test]
async fn サブエージェントの終わりのフックでは確認は消えない() {
    let (_manager, session, _口, _watcher, 待っている) =
        確認を出して便を送る("SubagentStop", "{}", None).await;
    assert!(session.meta().pending_prompt.is_some());
    待っている.abort();
}

#[tokio::test]
async fn 観測のフックや確認の無い種別は待たずに204() {
    let (_manager, session, 口, _watcher) = 準備(Duration::from_secs(30)).await;
    for event in ["Notification", "PreToolUse"] {
        let 応答 = tokio::time::timeout(
            Duration::from_secs(5),
            送って待つ(口.addr, 要求の文(session.token(), event, "{}")),
        )
        .await
        .expect("待たされないこと");
        assert_eq!(応答.status, 204, "{event}");
    }
    let 応答 = 送って待つ(
        口.addr,
        要求の文(session.token(), "PermissionRequest", "{}"),
    )
    .await;
    assert_eq!(応答.status, 204, "道具の名前が無い入力は待たない");
    assert!(session.meta().pending_prompt.is_none());
}

#[tokio::test]
async fn 合言葉が違うなら確認は出ない() {
    let (_manager, session, 口, _watcher) = 準備(Duration::from_secs(30)).await;
    let 応答 = 送って待つ(
        口.addr,
        要求の文("でたらめ", "PermissionRequest", &権限の入力()),
    )
    .await;
    assert_eq!(応答.status, 404);
    assert!(session.meta().pending_prompt.is_none());
}

#[tokio::test]
async fn 同時に2つ目が来たら1つ目を消してから出す() {
    let (manager, session, 口, _watcher) = 準備(Duration::from_secs(30)).await;
    let mut 便 = manager.subscribe_events();
    let addr = 口.addr;
    let token = session.token().to_string();
    let first = {
        let 文 = 要求の文(&token, "PermissionRequest", &権限の入力());
        tokio::spawn(async move { 送って待つ(addr, 文).await })
    };
    let a = 次の便(&mut 便, "1つ目の出現", |p| p.is_some())
        .await
        .expect("出現");

    let second_input =
        json!({"tool_name": "ExitPlanMode", "tool_input": {"plan": "p"}}).to_string();
    let second = {
        let 文 = 要求の文(&token, "PermissionRequest", &second_input);
        tokio::spawn(async move { 送って待つ(addr, 文).await })
    };
    次の便(&mut 便, "1つ目の消滅", |p| p.is_none()).await;
    let b = 次の便(&mut 便, "2つ目の出現", |p| p.is_some())
        .await
        .expect("出現");
    assert_ne!(a.request_id, b.request_id);
    assert_eq!(b.kind, PromptKind::Plan);

    let 最初の応答 = tokio::time::timeout(待ち, first)
        .await
        .expect("1つ目が返ること")
        .expect("終わること");
    assert_eq!(最初の応答.status, 204, "追い出された確認は本文なし");

    assert!(
        manager
            .answer_prompt(
                session.card_id,
                &a.request_id,
                &PromptAnswer::Allow { suggestion: None }
            )
            .is_err(),
        "追い出された確認には答えられない"
    );
    manager
        .answer_prompt(
            session.card_id,
            &b.request_id,
            &PromptAnswer::PlanApprove {
                mode: protocol::PlanApproveMode::Auto,
            },
        )
        .expect("2つ目には答えられる");
    let 応答 = second.await.expect("終わること");
    let 本文: Value = serde_json::from_str(応答.body.trim()).expect("JSON");
    assert_eq!(
        本文["hookSpecificOutput"]["decision"]["updatedPermissions"][0]["mode"],
        "auto"
    );
}

struct 見る人がいない(LocalEventBus);

impl EventSink for 見る人がいない {
    fn emit(&self, event: ServerMessage) {
        self.0.emit(event)
    }
    fn subscribe(&self) -> broadcast::Receiver<ServerMessage> {
        self.0.subscribe()
    }
    fn report_transcript(&self, _: TranscriptReport) {}
    fn reset_transcript(&self, _: protocol::CardId) {}
    fn kill_answered(&self, _: KillAnswered) {}
    fn revive_answered(&self, _: ReviveAnswered) {}
    fn prompt_listener_present(&self) -> bool {
        false
    }
}

#[tokio::test]
async fn 答える先の画面が無いときは待たずに204を返し確認も出さない() {
    let manager = common::build_manager_with(
        Arc::new(SessionHostConfig::default()),
        common::fake_claude().to_string_lossy().into_owned(),
        Arc::new(見る人がいない(LocalEventBus::new())),
    );
    let (session, _watcher) = common::start_session(&manager).await;
    let 口 = 受け口を立てる(&manager, Duration::from_secs(30)).await;
    let 応答 = tokio::time::timeout(
        Duration::from_secs(5),
        送って待つ(
            口.addr,
            要求の文(session.token(), "PermissionRequest", &権限の入力()),
        ),
    )
    .await
    .expect("待たされないこと");
    assert_eq!(応答.status, 204);
    assert!(session.meta().pending_prompt.is_none());
}

fn hook_postを流す(args: &[&str], url: &str, stdin: &str) -> std::process::Output {
    let mut child = Command::new(common::hook_program())
        .arg("hook-post")
        .args(args)
        .arg("--url")
        .arg(url)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("hook-post を起動できること");
    child
        .stdin
        .take()
        .expect("stdin")
        .write_all(stdin.as_bytes())
        .expect("渡せること");
    child.wait_with_output().expect("終了を待てること")
}

#[tokio::test]
async fn hook_post_reply_は答えをそのまま標準出力へ書く() {
    let (manager, session, 口, _watcher) = 準備(Duration::from_secs(30)).await;
    let mut 便 = manager.subscribe_events();
    let url = format!(
        "http://{}/hook/{}/PermissionRequest",
        口.addr,
        session.token()
    );
    let 入力 = 権限の入力();
    let 子 = tokio::task::spawn_blocking(move || hook_postを流す(&["--reply"], &url, &入力));
    let prompt = 次の便(&mut 便, "確認の出現", |p| p.is_some())
        .await
        .expect("出現");
    manager
        .answer_prompt(
            session.card_id,
            &prompt.request_id,
            &PromptAnswer::Allow { suggestion: None },
        )
        .expect("答えられること");
    let 出力 = 子.await.expect("終わること");
    assert!(出力.status.success());
    let 本文: Value =
        serde_json::from_slice(&出力.stdout).expect("標準出力が JSON そのものであること");
    assert_eq!(
        本文,
        json!({"hookSpecificOutput": {"hookEventName": "PermissionRequest",
                                      "decision": {"behavior": "allow"}}})
    );
}

#[tokio::test]
async fn hook_post_reply_はターミナルで済んだ確認では何も書かず終了コード0() {
    let (manager, session, 口, _watcher) = 準備(Duration::from_secs(30)).await;
    let mut 便 = manager.subscribe_events();
    let url = format!(
        "http://{}/hook/{}/PermissionRequest",
        口.addr,
        session.token()
    );
    let 入力 = 権限の入力();
    let 子 = tokio::task::spawn_blocking(move || hook_postを流す(&["--reply"], &url, &入力));
    次の便(&mut 便, "確認の出現", |p| p.is_some()).await;
    送って待つ(口.addr, 要求の文(session.token(), "PostToolUse", "{}")).await;
    let 出力 = 子.await.expect("終わること");
    assert!(出力.status.success());
    assert!(出力.stdout.is_empty(), "{:?}", 出力.stdout);
}

#[tokio::test]
async fn hook_postは_reply_が無ければ200の本文が返っても何も書かない() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("待ち受けられること");
    let addr = listener.local_addr().expect("アドレス");
    tokio::spawn(async move {
        if let Ok((mut stream, _)) = listener.accept().await {
            let mut buf = vec![0u8; 4096];
            let _ = stream.read(&mut buf).await;
            let body = r#"{"hookSpecificOutput":{"decision":{"behavior":"allow"}}}"#;
            let _ = stream
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await;
        }
    });
    let url = format!("http://{addr}/hook/t/PermissionRequest");
    let 出力 = tokio::task::spawn_blocking(move || hook_postを流す(&[], &url, "{}"))
        .await
        .expect("終わること");
    assert!(出力.status.success());
    assert!(
        出力.stdout.is_empty(),
        "従来の呼び方は標準出力に何も書かない（Claude へ注入されてしまう）: {:?}",
        String::from_utf8_lossy(&出力.stdout)
    );
}
