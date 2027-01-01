//! 実体の居ないカードへの操作を断る言い分（`server_core::refusal`）。
//!
//! 見るのは3つ。**記録が無いときだけ「見つかりません」になること**／眠っているカードと終わった
//! カードで**利用者が次にすること**を言い分けること／**どの言い分も、記録がある限り
//! 「見つかりません」を含まない**こと（眠っているカードを「もう無い」と読ませない）。

#![allow(non_snake_case)]

mod common;

use protocol::{CardId, ClaudeSessionId, SessionMeta, SessionStatus};
use server_core::refusal::{Attempt, bodiless};

const NOT_FOUND: &str = "セッションが見つかりません";

fn 眠っている(agent_id: Option<protocol::AgentId>) -> SessionMeta {
    SessionMeta {
        claude_session_id: Some(ClaudeSessionId::new()),
        agent_id,
        agent_connected: false,
        ..common::meta(CardId::new())
    }
}

const 全部: [Attempt; 4] = [
    Attempt::Send,
    Attempt::Mode,
    Attempt::Model,
    Attempt::Terminal,
];

#[test]
fn 記録が引けないときだけ見つかりませんと言う() {
    for attempt in 全部 {
        assert_eq!(bodiless(None, attempt), NOT_FOUND);
    }
}

#[test]
fn 眠っているカードには復旧で起こすよう言い見つかりませんとは言わない() {
    let meta = 眠っている(None);
    for attempt in 全部 {
        let message = bodiless(Some(&meta), attempt);
        assert!(message.contains("眠っています"), "{message}");
        assert!(message.contains("『復旧』で起こしてから"), "{message}");
        assert!(!message.contains("見つかりません"), "{message}");
    }
}

#[test]
fn 操作ごとに文の終わりが変わる() {
    let meta = 眠っている(None);
    assert!(bodiless(Some(&meta), Attempt::Send).ends_with("送ってください"));
    assert!(bodiless(Some(&meta), Attempt::Mode).ends_with("権限モードを切り替えてください"));
    assert!(bodiless(Some(&meta), Attempt::Model).ends_with("モデルを切り替えてください"));
    assert!(bodiless(Some(&meta), Attempt::Terminal).ends_with("端末を開いてください"));
}

#[test]
fn PCのあるカードにはPCとの接続が切れていることも言う() {
    let meta = 眠っている(Some(protocol::AgentId::new()));
    let message = bodiless(Some(&meta), Attempt::Send);
    assert!(message.contains("PC との接続が切れています"), "{message}");
    assert!(
        message.contains("PC が繋がっていれば『復旧』で"),
        "{message}"
    );
    assert!(!message.contains("見つかりません"), "{message}");
}

#[test]
fn 終了したカードは眠っているとは言わず終了していると言う() {
    let 終了 = SessionStatus::Ended { ok: true };
    let local = SessionMeta {
        status: 終了,
        stopped_from: None,
        ..眠っている(None)
    };
    let message = bodiless(Some(&local), Attempt::Send);
    assert!(message.contains("終了しています"), "{message}");
    assert!(message.contains("『復旧』で起こしてから"), "{message}");
    assert!(!message.contains("眠"), "{message}");

    let remote = SessionMeta {
        status: 終了,
        stopped_from: None,
        ..眠っている(Some(protocol::AgentId::new()))
    };
    let message = bodiless(Some(&remote), Attempt::Send);
    assert!(
        message.contains("終了しているか、PC との接続が切れています"),
        "{message}"
    );
}

#[test]
fn 起こし直す先の無いカードには終わっていると言う() {
    let meta = SessionMeta {
        claude_session_id: None,
        agent_connected: false,
        ..common::meta(CardId::new())
    };
    for attempt in 全部 {
        let message = bodiless(Some(&meta), attempt);
        assert!(message.contains("終わっていて"), "{message}");
        assert!(!message.contains("『復旧』"), "{message}");
        assert!(!message.contains("見つかりません"), "{message}");
    }
}

#[test]
fn 動いているはずのカードには待つよう言う() {
    // 実体の無いはずの経路へ来たが、記録は動いていると言っている（起こしている途中の行き違い）
    let meta = SessionMeta {
        claude_session_id: Some(ClaudeSessionId::new()),
        agent_connected: true,
        status: SessionStatus::Working,
        stopped_from: None,
        ..common::meta(CardId::new())
    };
    let message = bodiless(Some(&meta), Attempt::Send);
    assert!(message.contains("少し待って"), "{message}");
    assert!(!message.contains("見つかりません"), "{message}");
}

#[test]
fn 作業中のまま止まったカードは終了ではなく眠っていると言う() {
    // 配るときは状態を `Ended` にするが、利用者が終わらせたわけではない
    for agent_id in [None, Some(protocol::AgentId(uuid::Uuid::new_v4()))] {
        let meta = SessionMeta {
            status: SessionStatus::Ended { ok: true },
            stopped_from: Some(SessionStatus::Working),
            ..眠っている(agent_id)
        };
        for attempt in 全部 {
            let message = bodiless(Some(&meta), attempt);
            assert!(
                message.contains("眠っている") || message.contains("眠っています"),
                "{message}"
            );
            assert!(!message.contains("終了して"), "{message}");
        }
    }
}
