#![allow(non_snake_case)]
//! 構造化ビューから確認（質問・権限確認・プラン承認）に答える往復の通し（操作の強化 設計§2）。
//!
//! サーバ（ローカルモード）を立て、擬似 claude のカードに**権限確認のフックを直接 POST** し、
//! 画面の席（WebSocket）から答えて、**フックへ返る本文**を確かめる。確かめたいのは次の継ぎ目。
//!
//! - 画面が繋がっていなくても確認を持ち、後から CLI や画面で答えられる
//! - 画面に確認が出る（`Prompt`）・記録に載る（REST の一覧にも出る）
//! - 答えがフックの返事の本文になる・確認が消える
//! - 他の確認の答え（古い要求 ID・種類違い）が断られる

mod common;

use agentdashboard_core::client::{self, answer::AnswerSpec, ws::Ws};
use common::TestServer;
use protocol::{CardId, PendingPrompt, PlanApproveMode, PromptKind, ws::ServerMessage};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};

const 待ち: Duration = Duration::from_secs(20);

fn target_of(server: &TestServer) -> client::Target {
    client::Target::from_url(&format!("http://{}", server.addr)).expect("接続先を読めること")
}

async fn カードを起こす(server: &TestServer, target: &client::Target) -> (CardId, String) {
    let cwd = common::work_dir();
    client::spawn(target, &cwd, None, None)
        .await
        .expect("起こせること");
    let listed = server
        .wait_for_listed("カードが1枚載る", |list| list.len() == 1)
        .await;
    let card = listed[0].card_id;
    let session = server.manager.get(card).expect("実体が居ること");
    (card, session.token().to_string())
}

struct 応答 {
    status: u16,
}

async fn フックを撃つ(server: &TestServer, token: &str, event: &str, body: &str) -> 応答 {
    let mut stream = TcpStream::connect(server.addr).await.expect("繋がること");
    let 文 = format!(
        "POST /hook/{token}/{event} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(文.as_bytes()).await.expect("送れること");
    let mut raw = Vec::new();
    tokio::time::timeout(待ち, stream.read_to_end(&mut raw))
        .await
        .expect("応答が返ること")
        .expect("読めること");
    let text = String::from_utf8_lossy(&raw).into_owned();
    let head = text
        .split_once("\r\n\r\n")
        .map_or(text.as_str(), |(head, _)| head);
    応答 {
        status: head
            .split_whitespace()
            .nth(1)
            .and_then(|code| code.parse().ok())
            .expect("状態行"),
    }
}

async fn 確認を待つ(ws: &mut Ws, card: CardId) -> PendingPrompt {
    tokio::time::timeout(待ち, async {
        loop {
            if let ServerMessage::Prompt {
                card_id,
                prompt: Some(prompt),
            } = ws.next_event().await.expect("受け取れること")
                && card_id == card
            {
                return prompt;
            }
        }
    })
    .await
    .expect("確認が画面へ届くこと")
}

async fn 確認の消滅を待つ(ws: &mut Ws, card: CardId) {
    tokio::time::timeout(待ち, async {
        loop {
            if let ServerMessage::Prompt {
                card_id,
                prompt: None,
            } = ws.next_event().await.expect("受け取れること")
                && card_id == card
            {
                return;
            }
        }
    })
    .await
    .expect("確認の消滅が画面へ届くこと");
}

fn 質問の入力() -> String {
    json!({
        "tool_name": "AskUserQuestion",
        "tool_input": {"questions": [
            {"question": "好きな果物は？", "header": "果物", "multiSelect": true,
             "options": [{"label": "りんご", "description": "赤い"}, {"label": "みかん", "description": "橙"}]}
        ]}
    })
    .to_string()
}

#[tokio::test]
async fn 画面が1つも繋がっていなくても確認を持ち後から答えられる() {
    let server = TestServer::start().await;
    let target = target_of(&server);
    let (card, token) = カードを起こす(&server, &target).await;

    let 撃つ = {
        let (addr, token) = (server.addr, token.clone());
        tokio::spawn(async move {
            let mut stream = TcpStream::connect(addr).await.expect("繋がること");
            let body = 質問の入力();
            let 文 = format!(
                "POST /hook/{token}/PermissionRequest HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(文.as_bytes()).await.expect("送れること");
            let mut raw = Vec::new();
            stream.read_to_end(&mut raw).await.expect("読めること");
            String::from_utf8_lossy(&raw).into_owned()
        })
    };

    let prefix = &card.to_string()[..8];
    let prompt = tokio::time::timeout(待ち, async {
        loop {
            let (prompt, _) = client::prompt_show(&target, prefix)
                .await
                .expect("読めること");
            if let Some(prompt) = prompt {
                return prompt;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("見ている画面が無くても確認を持つこと");
    client::answer_prompt(
        &target,
        prefix,
        Some(&prompt.request_id),
        &AnswerSpec {
            choose: vec!["好きな果物は？=りんご".to_string()],
            ..Default::default()
        },
    )
    .await
    .expect("答えられること");
    let 受け取った = tokio::time::timeout(待ち, 撃つ)
        .await
        .expect("フックが返ること")
        .expect("終わること");
    assert!(受け取った.starts_with("HTTP/1.1 200"), "{受け取った}");
}

#[tokio::test]
async fn 質問にcliで答えるとフックへ_answers_つきの許可が返る() {
    let server = TestServer::start().await;
    let target = target_of(&server);
    let (card, token) = カードを起こす(&server, &target).await;
    let mut 見張り = Ws::connect(&target).await.expect("画面の席に着けること");

    let 撃つ = {
        let (addr, token) = (server.addr, token.clone());
        tokio::spawn(async move {
            let stream = TcpStream::connect(addr).await;
            let mut stream = stream.expect("繋がること");
            let body = 質問の入力();
            let 文 = format!(
                "POST /hook/{token}/PermissionRequest HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(文.as_bytes()).await.expect("送れること");
            let mut raw = Vec::new();
            stream.read_to_end(&mut raw).await.expect("読めること");
            String::from_utf8_lossy(&raw).into_owned()
        })
    };

    let prompt = 確認を待つ(&mut 見張り, card).await;
    assert_eq!(prompt.kind, PromptKind::Question);
    assert_eq!(prompt.tool_name, "AskUserQuestion");

    let prefix = &card.to_string()[..8];
    let (shown, raw) = client::prompt_show(&target, prefix)
        .await
        .expect("読めること");
    assert_eq!(
        shown.as_ref().map(|p| &p.request_id),
        Some(&prompt.request_id),
        "記録（REST の一覧）にも載っている"
    );
    assert!(raw.contains("AskUserQuestion"), "{raw}");

    let 古い = client::answer_prompt(
        &target,
        prefix,
        Some("ふるいid"),
        &AnswerSpec {
            allow: true,
            ..Default::default()
        },
    )
    .await
    .expect_err("古い要求 ID は送らずに断る");
    assert!(format!("{古い:?}").contains("古く"), "{古い:?}");

    let 要求IDなし = client::answer_prompt(
        &target,
        prefix,
        None,
        &AnswerSpec {
            allow: true,
            ..Default::default()
        },
    )
    .await
    .expect_err("許可は要求 ID なしでは送らずに断る");
    assert!(
        format!("{要求IDなし:?}").contains("要求 ID"),
        "{要求IDなし:?}"
    );

    let 種類違い = client::answer_prompt(
        &target,
        prefix,
        Some(&prompt.request_id),
        &AnswerSpec {
            allow: true,
            ..Default::default()
        },
    )
    .await
    .expect_err("質問に許可では答えられない");
    assert!(
        format!("{種類違い:?}").contains("答えられません"),
        "{種類違い:?}"
    );

    let outcome = client::answer_prompt(
        &target,
        prefix,
        Some(&prompt.request_id),
        &AnswerSpec {
            choose: vec![
                "好きな果物は？=りんご".to_string(),
                "好きな果物は？=みかん".to_string(),
            ],
            ..Default::default()
        },
    )
    .await
    .expect("答えられること");
    assert!(outcome.human.contains("答えました"), "{}", outcome.human);

    let 受け取った = tokio::time::timeout(待ち, 撃つ)
        .await
        .expect("フックが返ること")
        .expect("終わること");
    assert!(受け取った.starts_with("HTTP/1.1 200"), "{受け取った}");
    let 本文 = 受け取った.split_once("\r\n\r\n").expect("本文").1.trim();
    let 本文: Value = serde_json::from_str(本文).expect("JSON");
    let decision = &本文["hookSpecificOutput"]["decision"];
    assert_eq!(decision["behavior"], "allow", "{本文}");
    assert_eq!(
        decision["updatedInput"]["answers"],
        json!({"好きな果物は？": "りんご, みかん"})
    );
    assert_eq!(
        decision["updatedInput"]["questions"][0]["question"], "好きな果物は？",
        "元の questions も運ぶ"
    );

    let (after, _) = client::prompt_show(&target, prefix)
        .await
        .expect("読めること");
    assert!(after.is_none(), "答えたら確認は消える");
}

#[tokio::test]
async fn プランの承認と権限の拒否がフックへ返る() {
    let server = TestServer::start().await;
    let target = target_of(&server);
    let (card, token) = カードを起こす(&server, &target).await;
    let mut 見張り = Ws::connect(&target).await.expect("画面の席に着けること");
    let prefix = card.to_string()[..8].to_string();

    for (入力, 答え, 確かめる) in [
        (
            json!({"tool_name": "ExitPlanMode", "tool_input": {"plan": "1. やる"}}),
            AnswerSpec {
                approve_plan: Some(PlanApproveMode::Auto),
                ..Default::default()
            },
            json!({"behavior": "allow", "updatedInput": {"plan": "1. やる"},
                   "updatedPermissions": [{"type": "setMode", "mode": "auto", "destination": "session"}]}),
        ),
        (
            json!({"tool_name": "Bash", "tool_input": {"command": "rm -rf x"}}),
            AnswerSpec {
                deny: true,
                message: Some("消さないで".to_string()),
                ..Default::default()
            },
            json!({"behavior": "deny", "message": "The user doesn't want to proceed with this tool use. The user rejected it themselves; this was not an automatic block. The user said: 消さないで"}),
        ),
    ] {
        let 撃つ = {
            let (server_addr, token, body) = (server.addr, token.clone(), 入力.to_string());
            tokio::spawn(async move {
                let mut stream = TcpStream::connect(server_addr).await.expect("繋がること");
                let 文 = format!(
                    "POST /hook/{token}/PermissionRequest HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(文.as_bytes()).await.expect("送れること");
                let mut raw = Vec::new();
                stream.read_to_end(&mut raw).await.expect("読めること");
                String::from_utf8_lossy(&raw).into_owned()
            })
        };
        let 出た確認 = 確認を待つ(&mut 見張り, card).await;
        client::answer_prompt(&target, &prefix, Some(&出た確認.request_id), &答え)
            .await
            .expect("答えられること");
        let 受け取った = tokio::time::timeout(待ち, 撃つ)
            .await
            .expect("フックが返ること")
            .expect("終わること");
        let 本文: Value =
            serde_json::from_str(受け取った.split_once("\r\n\r\n").expect("本文").1.trim())
                .expect("JSON");
        assert_eq!(本文["hookSpecificOutput"]["decision"], 確かめる, "{本文}");
        確認の消滅を待つ(&mut 見張り, card).await;
    }
}

#[tokio::test]
async fn ターミナルで済んだ確認は次のフックで画面から消える() {
    let server = TestServer::start().await;
    let target = target_of(&server);
    let (card, token) = カードを起こす(&server, &target).await;
    let mut 見張り = Ws::connect(&target).await.expect("画面の席に着けること");

    let 撃つ = {
        let (addr, token) = (server.addr, token.clone());
        tokio::spawn(async move {
            let mut stream = TcpStream::connect(addr).await.expect("繋がること");
            let body = json!({"tool_name": "Bash", "tool_input": {"command": "ls"}}).to_string();
            let 文 = format!(
                "POST /hook/{token}/PermissionRequest HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(文.as_bytes()).await.expect("送れること");
            let mut raw = Vec::new();
            stream.read_to_end(&mut raw).await.expect("読めること");
            String::from_utf8_lossy(&raw).into_owned()
        })
    };
    確認を待つ(&mut 見張り, card).await;

    assert_eq!(
        フックを撃つ(
            &server,
            &token,
            "PostToolUse",
            &json!({"tool_name": "Bash", "tool_input": {"command": "ls"}}).to_string()
        )
        .await
        .status,
        204
    );
    確認の消滅を待つ(&mut 見張り, card).await;
    let 受け取った = tokio::time::timeout(待ち, 撃つ)
        .await
        .expect("待っていたフックが返ること")
        .expect("終わること");
    assert!(受け取った.starts_with("HTTP/1.1 204"), "{受け取った}");
}
