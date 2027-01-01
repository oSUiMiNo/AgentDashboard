//! 「どこまで読んだか」を進める条件（セルフホスト化設計§6-1、テスト計画フェーズ3）。
//!
//! フェーズ2 まで、位置を進めるのは**ノードを配った直後**だった。記録が DB になった
//! いま、「配った」と「残った」の間には時間がある。**その間に落ちるとノードが静かに
//! 消える**ので、進める条件を「記録に入ったことを確かめてから」へ揃えた。
//!
//! ここで見るのはローカルモードの経路。同じ約束をネットワーク越しに運ぶのが
//! ack（§6-1）で、そちらは A2S の統合テストが受け持つ。

#![allow(non_snake_case)]

use agentdashboard_core::local;
use protocol::{
    CardId, Node, NodeId, ProjectId, SessionMeta, SessionStatus, TreeNode, ws::ServerMessage,
};
use sea_orm::DatabaseConnection;
use server_core::registry::{
    NoticeLimits, RecordsView, SessionRecord, SessionRegistry, 更新の止め所, 止めた更新,
};
use session_host_core::{
    events::{EventSink, TranscriptReport},
    offsets::OffsetStore,
};
use std::{path::PathBuf, sync::Arc, time::Duration};

const WINDOW: usize = 100;
const TIMEOUT: Duration = Duration::from_secs(5);
const TRANSCRIPT: &str = "/tmp/project/session.jsonl";

struct Harness {
    dir: PathBuf,
    db: DatabaseConnection,
    registry: Arc<SessionRegistry>,
    offsets: Arc<OffsetStore>,
    sink: Arc<dyn EventSink>,
}

async fn harness(label: &str) -> Harness {
    let dir = std::env::temp_dir().join(format!(
        "agentdashboard-offset-test-{label}-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("一時ディレクトリを作れること");

    let db = server_core::db::connect(&format!("sqlite://{}", dir.join("dashboard.db").display()))
        .await
        .expect("使い捨ての DB へ繋げること");
    let registry = SessionRegistry::load(db.clone(), WINDOW, None, NoticeLimits::default())
        .await
        .expect("記録層を立てられること");
    let offsets = OffsetStore::open(dir.clone());
    let sink = local::reporting(Arc::clone(&registry), Arc::clone(&offsets));

    Harness {
        dir,
        db,
        registry,
        offsets,
        sink,
    }
}

fn meta(card_id: CardId) -> SessionMeta {
    SessionMeta {
        card_id,
        project: ProjectId("/tmp/project".to_string()),
        claude_session_id: None,
        resumed_from: None,
        permission_mode: None,
        model: None,
        model_label: None,
        model_requested: None,
        status: SessionStatus::Working,
        stopped_from: None,
        subagent_active: 0,
        last_activity_at: 1,
        last_assistant_message: None,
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

fn report(card_id: CardId, id: &str, next_offset: u64) -> TranscriptReport {
    TranscriptReport {
        card_id,
        transcript_path: TRANSCRIPT.to_string(),
        source: TRANSCRIPT.to_string(),
        next_offset,
        nodes: vec![TreeNode {
            id: NodeId(id.to_string()),
            parent: None,
            node: Node::AssistantText {
                text: id.to_string(),
                error: false,
            },
            ts: 1,
            branch: 0,
        }],
    }
}

/// 位置が期待どおりになるまで待つ（報告は待ち行列と DB を通るので即座ではない）。
async fn wait_for_offset(offsets: &OffsetStore, card_id: CardId, expected: u64) {
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    loop {
        if offsets.resume(card_id, TRANSCRIPT).get(TRANSCRIPT) == Some(&expected) {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "{TIMEOUT:?} 以内に位置が {expected} になりませんでした。実際: {:?}",
            offsets.resume(card_id, TRANSCRIPT)
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn 記録に入ってから位置が進む() {
    let harness = harness("commit").await;
    let card_id = CardId::new();
    harness.sink.emit(ServerMessage::SessionUpsert {
        session: Box::new(meta(card_id)),
    });

    harness.sink.report_transcript(report(card_id, "n1", 120));

    wait_for_offset(&harness.offsets, card_id, 120).await;
    // 位置が進んだ時点で、記録の側にも入っている（順序が逆なら欠落しうる）
    let page = harness
        .registry
        .transcript_page(server_core::db::LOCAL_ACCOUNT_ID, card_id, None, 10)
        .await
        .expect("読めること");
    assert_eq!(page.nodes.len(), 1);

    let _ = std::fs::remove_dir_all(harness.dir);
}

#[tokio::test]
async fn 記録に書けなければ位置は進まない() {
    // **回帰テスト。** DB 断のときに位置が進むと、そのぶんは二度と読み直されず
    // 履歴が確定的に欠ける（設計§12 の DB 断の行が「ack を返さない」で守っているもの）
    let harness = harness("db-down").await;
    let card_id = CardId::new();
    harness.sink.emit(ServerMessage::SessionUpsert {
        session: Box::new(meta(card_id)),
    });
    harness.sink.report_transcript(report(card_id, "n1", 120));
    wait_for_offset(&harness.offsets, card_id, 120).await;

    // ここで DB を落とす
    harness.db.close().await.expect("閉じられること");

    harness.sink.report_transcript(report(card_id, "n2", 240));
    // 進まないことの確認なので、待つのではなく**進む余地を与えてから**見る
    tokio::time::sleep(Duration::from_millis(300)).await;

    assert_eq!(
        harness.offsets.resume(card_id, TRANSCRIPT).get(TRANSCRIPT),
        Some(&120),
        "書けていないのに位置が進んだ（次の起動でこのぶんが欠ける）"
    );

    let _ = std::fs::remove_dir_all(harness.dir);
}

#[tokio::test]
async fn 取り込む先が無くても位置は進む() {
    // 外した直後のカード宛ての報告。**二度と書ける見込みが無い**ものを待ち続けると、
    // そのカードの位置が永久に止まり、次の起動で全部読み直すことになる
    let harness = harness("orphan").await;
    let card_id = CardId::new();

    harness.sink.report_transcript(report(card_id, "n1", 120));

    wait_for_offset(&harness.offsets, card_id, 120).await;
    assert!(
        harness
            .registry
            .list(server_core::db::LOCAL_ACCOUNT_ID)
            .is_empty(),
        "知らないカードが記録に増えている"
    );

    let _ = std::fs::remove_dir_all(harness.dir);
}

#[tokio::test]
async fn 巻き戻したら位置を忘れる() {
    // `/rewind` は同じファイルを読み直す必要がある。位置を残したまま先へ進むと、
    // 巻き戻した先のやりとりが二度と読まれない
    let harness = harness("rewind").await;
    let card_id = CardId::new();
    harness.sink.emit(ServerMessage::SessionUpsert {
        session: Box::new(meta(card_id)),
    });
    harness.sink.report_transcript(report(card_id, "n1", 120));
    wait_for_offset(&harness.offsets, card_id, 120).await;

    harness.sink.reset_transcript(card_id);

    let deadline = tokio::time::Instant::now() + TIMEOUT;
    while !harness.offsets.resume(card_id, TRANSCRIPT).is_empty() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "{TIMEOUT:?} 以内に位置を忘れませんでした"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let _ = std::fs::remove_dir_all(harness.dir);
}

fn 中継() -> protocol::ScreenRelay {
    protocol::ScreenRelay {
        text: "Select model".to_string(),
        requested_at: 1,
        fading: false,
        rev: Some(1),
        styled: None,
        decides: false,
    }
}

async fn 届くまで<T>(
    events: &mut tokio::sync::broadcast::Receiver<server_core::registry::AccountEvent>,
    見分ける: impl Fn(&ServerMessage) -> Option<T>,
) -> Option<T> {
    tokio::time::timeout(TIMEOUT, async {
        loop {
            let event = events.recv().await.expect("配る口が開いている");
            if let Some(found) = 見分ける(&event.message) {
                return found;
            }
        }
    })
    .await
    .ok()
}

#[tokio::test]
async fn 閉じた画面の中継の知らせは_前の報告の書き込みを待たずに届き_遅れた報告で戻らない() {
    let h = harness("relay-ahead").await;
    let card_id = CardId::new();
    let mut events = h.registry.subscribe_events();
    let 報告 = |relay: Option<protocol::ScreenRelay>| {
        let mut meta = meta(card_id);
        meta.screen_relay = relay;
        ServerMessage::SessionUpsert {
            session: Box::new(meta),
        }
    };
    let 更新の台 = |message: &ServerMessage| match message {
        ServerMessage::SessionUpsert { session } => Some(session.screen_relay.is_some()),
        _ => None,
    };
    h.sink.emit(報告(None));
    届くまで(&mut events, 更新の台).await.expect("記録に入る");

    let mut 止めた = h.registry.更新を止める(更新の止め所::記録を取る前);
    h.sink.emit(ServerMessage::ScreenRelay {
        card_id,
        relay: Some(中継()),
    });
    h.sink.emit(報告(Some(中継())));
    止めた.止まるまで待つ().await;
    h.sink.emit(ServerMessage::ScreenRelay {
        card_id,
        relay: None,
    });
    let 閉じた = 届くまで(&mut events, |message| match message {
        ServerMessage::ScreenRelay { relay: None, .. } => Some(()),
        _ => None,
    })
    .await;
    assert!(
        閉じた.is_some(),
        "★書き込みを待っている間、閉じた台が画面に残る"
    );

    止めた.進める();
    assert_eq!(
        届くまで(&mut events, 更新の台).await,
        Some(false),
        "★遅れて追いついた報告が、閉じた台を出し直した"
    );
    std::fs::remove_dir_all(&h.dir).ok();
}

#[tokio::test]
async fn 報告を書いている間に付けた名前と枝の印と並べ替えは_遅れた報告で戻らない() {
    let h = harness("user-values-ahead").await;
    let account = server_core::db::LOCAL_ACCOUNT_ID;
    let (カード, 隣) = (CardId::new(), CardId::new());
    let 会話 = protocol::ClaudeSessionId(uuid::Uuid::new_v4());
    let 元の会話 = protocol::ClaudeSessionId(uuid::Uuid::new_v4());
    let mut events = h.registry.subscribe_events();
    let 報告 = |card_id: CardId, status: SessionStatus| {
        let mut meta = meta(card_id);
        meta.status = status;
        meta.claude_session_id = (card_id == カード).then_some(会話);
        ServerMessage::SessionUpsert {
            session: Box::new(meta),
        }
    };
    let 済んだ報告 = |message: &ServerMessage| match message {
        ServerMessage::SessionUpsert { session }
            if session.card_id == カード && session.status == SessionStatus::WaitingInput =>
        {
            Some((**session).clone())
        }
        _ => None,
    };
    for card_id in [隣, カード] {
        h.sink.emit(報告(card_id, SessionStatus::Working));
        届くまで(&mut events, |message| match message {
            ServerMessage::SessionUpsert { session } if session.card_id == card_id => Some(()),
            _ => None,
        })
        .await
        .expect("記録に入る");
    }
    let 前 = h.registry.get(カード).expect("記録が在る").meta().position;

    let mut 止めた = h.registry.更新を止める(更新の止め所::記録を取る前);
    h.sink.emit(報告(カード, SessionStatus::WaitingInput));
    止めた.止まるまで待つ().await;
    h.registry
        .set_nickname(account, カード, Some("あとで直す"))
        .await
        .expect("名前を付けられる");
    h.registry
        .mark_branch(account, 会話, 元の会話)
        .await
        .expect("枝の印を付けられる");
    h.registry
        .reorder_cards(account, None, "/tmp/project", &[隣, カード])
        .await
        .expect("DB へ書ける")
        .expect("並べ替えられる");
    let 後 = h.registry.get(カード).expect("記録が在る").meta().position;
    assert_ne!(前, 後, "並べ替えで位置が変わる場面になっていない");

    止めた.進める();
    let 届いた = 届くまで(&mut events, 済んだ報告)
        .await
        .expect("遅れた報告が配られる");
    let 残った = h.registry.get(カード).expect("記録が在る").meta();
    for (どこ, meta) in [("配られた姿", &届いた), ("手元の記録", &残った)] {
        assert_eq!(
            meta.nickname.as_deref(),
            Some("あとで直す"),
            "★{どこ}：付けたばかりの名前が、遅れた報告で消えた"
        );
        assert_eq!(
            meta.branched_from,
            Some(元の会話),
            "★{どこ}：枝の印が、遅れた報告で消えた"
        );
        assert_eq!(
            meta.position, 後,
            "★{どこ}：並べ替えた順が、遅れた報告で戻った"
        );
    }
    std::fs::remove_dir_all(&h.dir).ok();
}

#[tokio::test]
async fn カードが記録に入る前に出た画面の中継も_入った時の姿に乗る() {
    let h = harness("relay-before-card").await;
    let card_id = CardId::new();
    let mut events = h.registry.subscribe_events();
    h.sink.emit(ServerMessage::ScreenRelay {
        card_id,
        relay: Some(中継()),
    });
    h.sink.emit(ServerMessage::SessionUpsert {
        session: Box::new(meta(card_id)),
    });
    assert_eq!(
        届くまで(&mut events, |message| match message {
            ServerMessage::SessionUpsert { session } => Some(session.screen_relay.is_some()),
            _ => None,
        })
        .await,
        Some(true),
        "★先に出た台が落ちた"
    );
    std::fs::remove_dir_all(&h.dir).ok();
}

fn 確認() -> protocol::PendingPrompt {
    protocol::PendingPrompt {
        request_id: "r1".to_string(),
        kind: protocol::PromptKind::Permission,
        tool_name: "Bash".to_string(),
        tool_input: serde_json::json!({"command": "ls"}),
        suggestions: Vec::new(),
        permission_mode: None,
        requested_at: 1,
        agent_type: None,
        subagent: false,
        waiting: 0,
        notice: None,
    }
}

fn 姿の報告(
    card_id: CardId,
    status: SessionStatus,
    prompt: Option<protocol::PendingPrompt>,
) -> ServerMessage {
    let mut meta = meta(card_id);
    meta.status = status;
    meta.pending_prompt = prompt;
    ServerMessage::SessionUpsert {
        session: Box::new(meta),
    }
}

fn 状態(card_id: CardId, status: SessionStatus, at: i64) -> ServerMessage {
    ServerMessage::Status {
        card_id,
        status,
        subagent_active: 0,
        last_activity_at: at,
        op: None,
    }
}

fn 番兵() -> ServerMessage {
    ServerMessage::Error {
        card_id: None,
        message: "番兵".to_string(),
        kind: protocol::ws::ErrorKind::Other,
        busy: None,
        withdrawn: None,
        ops: Vec::new(),
    }
}

async fn 番兵まで(
    events: &mut tokio::sync::broadcast::Receiver<server_core::registry::AccountEvent>,
) -> Vec<ServerMessage> {
    let mut 届いた = Vec::new();
    tokio::time::timeout(TIMEOUT, async {
        loop {
            let event = events.recv().await.expect("配る口が開いている");
            if matches!(&event.message, ServerMessage::Error { message, .. } if message == "番兵")
            {
                return;
            }
            届いた.push(event.message);
        }
    })
    .await
    .expect("番兵が届くこと");
    届いた
}

fn 確認の知らせ(card_id: CardId, prompt: Option<protocol::PendingPrompt>) -> ServerMessage {
    ServerMessage::Prompt { card_id, prompt }
}

#[tokio::test]
async fn 書き込みを待っている間も確認と状態の知らせは届き_遅れた報告で戻らない() {
    let h = harness("prompt-ahead").await;
    let card_id = CardId::new();
    let mut events = h.registry.subscribe_events();
    h.sink.emit(姿の報告(card_id, SessionStatus::Working, None));
    届くまで(&mut events, |message| {
        matches!(message, ServerMessage::SessionUpsert { .. }).then_some(())
    })
    .await
    .expect("記録に入る");

    let mut 止めた = h.registry.更新を止める(更新の止め所::記録を取る前);
    h.sink.emit(姿の報告(card_id, SessionStatus::Working, None));
    止めた.止まるまで待つ().await;

    h.sink.emit(確認の知らせ(card_id, Some(確認())));
    h.sink
        .emit(状態(card_id, SessionStatus::WaitingPermission, 2));
    let 出た = 届くまで(&mut events, |message| match message {
        ServerMessage::Prompt {
            prompt: Some(_), ..
        } => Some("確認"),
        ServerMessage::Status {
            status: SessionStatus::WaitingPermission,
            ..
        } => Some("状態"),
        _ => None,
    })
    .await;
    assert_eq!(
        出た,
        Some("確認"),
        "★書き込みを待っている間、許可の確認が届かない"
    );
    assert!(
        届くまで(&mut events, |message| matches!(
            message,
            ServerMessage::Status {
                status: SessionStatus::WaitingPermission,
                ..
            }
        )
        .then_some(()))
        .await
        .is_some(),
        "★書き込みを待っている間、状態が届かない"
    );

    h.sink.emit(姿の報告(
        card_id,
        SessionStatus::WaitingPermission,
        Some(確認()),
    ));
    h.sink.emit(確認の知らせ(card_id, None));
    h.sink.emit(状態(card_id, SessionStatus::Working, 3));
    assert!(
        届くまで(&mut events, |message| matches!(
            message,
            ServerMessage::Prompt { prompt: None, .. }
        )
        .then_some(()))
        .await
        .is_some(),
        "★書き込みを待っている間、片付いた確認が画面に残る"
    );
    assert!(
        届くまで(&mut events, |message| matches!(
            message,
            ServerMessage::Status {
                status: SessionStatus::Working,
                ..
            }
        )
        .then_some(()))
        .await
        .is_some(),
        "★書き込みを待っている間、状態が戻らない"
    );

    h.sink.emit(番兵());
    止めた.進める();
    let 遅れて = 番兵まで(&mut events).await;
    assert!(
        遅れて
            .iter()
            .any(|message| matches!(message, ServerMessage::SessionUpsert { .. })),
        "遅れた報告が配られること"
    );
    for message in &遅れて {
        match message {
            ServerMessage::SessionUpsert { session } => {
                assert_eq!(session.pending_prompt, None, "★片付いた確認を出し直した");
                assert_eq!(
                    session.status,
                    SessionStatus::Working,
                    "★古い状態を出し直した"
                );
            }
            ServerMessage::Status { status, .. } => {
                assert_eq!(*status, SessionStatus::Working, "★古い状態を出し直した");
            }
            ServerMessage::Prompt { prompt, .. } => {
                assert_eq!(*prompt, None, "★片付いた確認を出し直した");
            }
            _ => {}
        }
    }
    std::fs::remove_dir_all(&h.dir).ok();
}

#[tokio::test]
async fn カードが記録に入る前に出た確認と状態も_入った時の姿に乗る() {
    let h = harness("prompt-before-card").await;
    let card_id = CardId::new();
    let mut events = h.registry.subscribe_events();
    let mut 止めた = h.registry.更新を止める(更新の止め所::記録を取る前);
    h.sink.emit(姿の報告(card_id, SessionStatus::Working, None));
    止めた.止まるまで待つ().await;
    h.sink.emit(確認の知らせ(card_id, Some(確認())));
    h.sink
        .emit(状態(card_id, SessionStatus::WaitingPermission, 2));
    止めた.進める();
    let 入った時 = 届くまで(&mut events, |message| match message {
        ServerMessage::SessionUpsert { session } => Some(session.clone()),
        _ => None,
    })
    .await
    .expect("記録に入る");
    assert_eq!(
        入った時.pending_prompt,
        Some(確認()),
        "★先に出た確認が落ちた"
    );
    assert_eq!(
        入った時.status,
        SessionStatus::WaitingPermission,
        "★先に出た状態が落ちた"
    );
    std::fs::remove_dir_all(&h.dir).ok();
}

#[tokio::test]
async fn 先に配った状態は後からDBにも書かれ_起こし直しの報告は控えた値を消す() {
    let h = harness("status-db").await;
    let card_id = CardId::new();
    let mut events = h.registry.subscribe_events();
    h.sink.emit(姿の報告(card_id, SessionStatus::Working, None));
    h.sink.emit(ServerMessage::Effort {
        card_id,
        effort: Some("high".to_string()),
    });
    h.sink.emit(番兵());
    番兵まで(&mut events).await;

    h.sink
        .emit(姿の報告(card_id, SessionStatus::Starting, None));
    h.sink
        .emit(状態(card_id, SessionStatus::WaitingPermission, 7));
    h.sink.emit(番兵());
    let 届いた = 番兵まで(&mut events).await;
    assert!(
        届いた.iter().any(|message| matches!(
            message,
            ServerMessage::Status {
                status: SessionStatus::Starting,
                ..
            }
        )),
        "★姿の報告に在る状態が、先に配られない"
    );
    assert!(
        届いた.iter().all(|message| !matches!(
            message,
            ServerMessage::SessionUpsert { session } if session.effort.is_some()
        )),
        "★起こし直した姿に、前の実体の値が残った"
    );

    let 読み直し = SessionRegistry::load(h.db.clone(), WINDOW, None, NoticeLimits::default())
        .await
        .expect("記録層を立てられること");
    let 記録 = 読み直し.list(server_core::db::LOCAL_ACCOUNT_ID);
    assert_eq!(
        記録
            .first()
            .map(|meta| (meta.stopped_from, meta.last_activity_at)),
        Some((Some(SessionStatus::WaitingPermission), 7)),
        "★先に配った状態が DB に残らない"
    );
    std::fs::remove_dir_all(&h.dir).ok();
}

#[tokio::test]
async fn ターンの終わりの知らせは_先に積んだ報告を書いた後に届き_許可待ちは待たない() {
    let h = harness("turn-end").await;
    let card_id = CardId::new();
    let mut events = h.registry.subscribe_events();
    h.sink.emit(姿の報告(card_id, SessionStatus::Working, None));
    h.sink.emit(番兵());
    番兵まで(&mut events).await;

    let mut 止めた = h.registry.更新を止める(更新の止め所::記録を取る前);
    h.sink.emit(姿の報告(card_id, SessionStatus::Working, None));
    止めた.止まるまで待つ().await;
    h.sink.emit(状態(card_id, SessionStatus::WaitingInput, 5));
    h.sink.emit(確認の知らせ(card_id, Some(確認())));
    let 先に = 届くまで(&mut events, |message| match message {
        ServerMessage::Prompt { .. } => Some("確認"),
        ServerMessage::Status {
            status: SessionStatus::WaitingInput,
            ..
        } => Some("終わり"),
        _ => None,
    })
    .await;
    assert_eq!(
        先に,
        Some("確認"),
        "★書いていない行が在るのに、ターンの終わりが先に届いた"
    );
    h.sink.emit(番兵());
    止めた.進める();
    let 遅れて = 番兵まで(&mut events).await;
    let 姿の所 = 遅れて
        .iter()
        .position(|message| matches!(message, ServerMessage::SessionUpsert { .. }))
        .expect("先に積んだ報告が配られること");
    let 終わりの所 = 遅れて.iter().position(|message| {
        matches!(
            message,
            ServerMessage::Status {
                status: SessionStatus::WaitingInput,
                ..
            }
        )
    });
    assert!(
        終わりの所.is_some_and(|at| at > 姿の所),
        "★ターンの終わりが、先に積んだ報告の後に届かない"
    );
    assert!(
        matches!(
            &遅れて[姿の所],
            ServerMessage::SessionUpsert { session } if session.status == SessionStatus::Working
        ),
        "★先に積んだ報告に、まだ来ていないターンの終わりが乗った"
    );
    std::fs::remove_dir_all(&h.dir).ok();
}

/// 会話の行の配信を1通読む。**待たない**——先に配る行は、報告した呼び出しの中で出る。
fn 届いている便(
    receiver: &mut tokio::sync::broadcast::Receiver<Arc<String>>,
) -> Option<ServerMessage> {
    receiver
        .try_recv()
        .ok()
        .map(|text| serde_json::from_str(&text).expect("読めること"))
}

fn 行の名前(message: Option<ServerMessage>) -> Vec<String> {
    match message {
        Some(ServerMessage::TranscriptAppend { nodes, .. }) => {
            nodes.into_iter().map(|node| node.id.0).collect()
        }
        other => panic!("会話の行の便ではない: {other:?}"),
    }
}

fn 写しの名前(record: &SessionRecord) -> Vec<String> {
    record
        .transcript_snapshot()
        .into_iter()
        .map(|node| node.id.0)
        .collect()
}

async fn DBの行(db: &DatabaseConnection, card_id: CardId) -> Vec<String> {
    server_core::db::transcript::page(db, card_id, None, 100)
        .await
        .expect("読めること")
        .0
        .into_iter()
        .map(|node| node.id.0)
        .collect()
}

/// カードを記録へ入れてから、次の姿の報告で書き込みの列を止める。
async fn 列を止めたカード(h: &Harness, card_id: CardId) -> 止めた更新 {
    let mut events = h.registry.subscribe_events();
    h.sink.emit(姿の報告(card_id, SessionStatus::Working, None));
    h.sink.emit(番兵());
    番兵まで(&mut events).await;
    let mut 止めた = h.registry.更新を止める(更新の止め所::記録を取る前);
    h.sink.emit(姿の報告(card_id, SessionStatus::Working, None));
    止めた.止まるまで待つ().await;
    止めた
}

fn 記録(h: &Harness, card_id: CardId) -> Arc<SessionRecord> {
    h.registry
        .owned(server_core::db::LOCAL_ACCOUNT_ID, card_id)
        .expect("カードが記録にある")
}

fn 一ページ(
    h: &Harness,
    card_id: CardId,
    before: Option<&str>,
) -> tokio::task::JoinHandle<Vec<String>> {
    let registry = Arc::clone(&h.registry);
    let before = before.map(|id| NodeId(id.to_string()));
    tokio::spawn(async move {
        registry
            .transcript_page(server_core::db::LOCAL_ACCOUNT_ID, card_id, before, 10)
            .await
            .expect("読めること")
            .nodes
            .into_iter()
            .map(|node| node.id.0)
            .collect()
    })
}

#[tokio::test]
async fn 書き込みを待っている間も会話の行と返事の後のターンの終わりは届き_解けた後に同じ順でDBに入る()
 {
    let h = harness("lines-ahead").await;
    let card_id = CardId::new();
    let 止めた = 列を止めたカード(&h, card_id).await;
    let mut events = h.registry.subscribe_events();
    let (_, mut 行) = 記録(&h, card_id).subscribe_transcript(RecordsView::Full);

    h.sink.report_transcript(report(card_id, "n1", 120));
    h.sink.report_transcript(report(card_id, "n2", 240));
    assert_eq!(
        行の名前(届いている便(&mut 行)),
        ["n1"],
        "★書き込みを待っている間、会話の行が届かない"
    );
    assert_eq!(行の名前(届いている便(&mut 行)), ["n2"]);
    assert_eq!(写しの名前(&記録(&h, card_id)), ["n1", "n2"]);
    assert!(
        DBの行(&h.db, card_id).await.is_empty(),
        "列が止まっていない"
    );
    h.sink.emit(状態(card_id, SessionStatus::WaitingInput, 5));
    assert!(
        届くまで(&mut events, |message| matches!(
            message,
            ServerMessage::Status {
                status: SessionStatus::WaitingInput,
                ..
            }
        )
        .then_some(()))
        .await
        .is_some(),
        "★返事が見えているのに、ターンの終わりが届かない"
    );

    止めた.進める();
    wait_for_offset(&h.offsets, card_id, 240).await;
    assert_eq!(DBの行(&h.db, card_id).await, ["n1", "n2"]);
    assert!(届いている便(&mut 行).is_none(), "★同じ行を2度配った");
    std::fs::remove_dir_all(&h.dir).ok();
}

#[tokio::test]
async fn 書き込みを待っている間の作り直しは_画面も写しもDBも作り直しの後の行だけになる() {
    let h = harness("reset-ahead").await;
    let card_id = CardId::new();
    let mut events = h.registry.subscribe_events();
    h.sink.emit(姿の報告(card_id, SessionStatus::Working, None));
    h.sink.report_transcript(report(card_id, "消える行", 60));
    h.sink.emit(番兵());
    番兵まで(&mut events).await;
    wait_for_offset(&h.offsets, card_id, 60).await;
    let 止めた = 列を止めたカード(&h, card_id).await;
    let (_, mut 行) = 記録(&h, card_id).subscribe_transcript(RecordsView::Full);

    h.sink.report_transcript(report(card_id, "n2", 120));
    h.sink.reset_transcript(card_id);
    h.sink.report_transcript(report(card_id, "n3", 180));
    assert_eq!(行の名前(届いている便(&mut 行)), ["n2"]);
    assert!(
        matches!(
            届いている便(&mut 行),
            Some(ServerMessage::TranscriptReset { .. })
        ),
        "★書き込みを待っている間、作り直しが届かない"
    );
    assert_eq!(行の名前(届いている便(&mut 行)), ["n3"]);
    assert_eq!(写しの名前(&記録(&h, card_id)), ["n3"]);
    let mut 読み = 一ページ(&h, card_id, None);
    assert!(
        tokio::time::timeout(Duration::from_millis(300), &mut 読み)
            .await
            .is_err(),
        "★作り直しを書く前に、消えるはずの行を返した"
    );

    止めた.進める();
    assert_eq!(読み.await.expect("読めること"), ["n3"]);
    wait_for_offset(&h.offsets, card_id, 180).await;
    assert_eq!(DBの行(&h.db, card_id).await, ["n3"]);
    assert_eq!(写しの名前(&記録(&h, card_id)), ["n3"]);
    assert!(届いている便(&mut 行).is_none(), "★作り直しを2度配った");
    std::fs::remove_dir_all(&h.dir).ok();
}

#[tokio::test]
async fn カードの記録が無い間に届いた行を_後の行が追い越さない() {
    let h = harness("lines-before-card").await;
    let card_id = CardId::new();
    let mut 別のカード = h.registry.更新を止める(更新の止め所::配る前);
    h.sink
        .emit(姿の報告(CardId::new(), SessionStatus::Working, None));
    別のカード.止まるまで待つ().await;
    let mut 止めた = h.registry.更新を止める(更新の止め所::配る前);
    h.sink.emit(姿の報告(card_id, SessionStatus::Working, None));
    h.sink.report_transcript(report(card_id, "n1", 120));
    別のカード.進める();
    止めた.止まるまで待つ().await;

    let (_, mut 行) = 記録(&h, card_id).subscribe_transcript(RecordsView::Full);
    h.sink.report_transcript(report(card_id, "n2", 240));
    assert!(
        届いている便(&mut 行).is_none(),
        "★配られ待ちの行を、後の行が追い越した"
    );

    止めた.進める();
    wait_for_offset(&h.offsets, card_id, 240).await;
    assert_eq!(行の名前(届いている便(&mut 行)), ["n1"]);
    assert_eq!(行の名前(届いている便(&mut 行)), ["n2"]);
    assert_eq!(DBの行(&h.db, card_id).await, ["n1", "n2"]);
    h.sink.report_transcript(report(card_id, "n3", 360));
    assert_eq!(
        行の名前(届いている便(&mut 行)),
        ["n3"],
        "★列が追いついた後も、先に配らない"
    );
    std::fs::remove_dir_all(&h.dir).ok();
}

#[tokio::test]
async fn 起点の行がまだ書かれていないページは_書き終わってから続きを返す() {
    let h = harness("page-before").await;
    let card_id = CardId::new();
    let 止めた = 列を止めたカード(&h, card_id).await;
    h.sink.report_transcript(report(card_id, "n1", 120));
    h.sink.report_transcript(report(card_id, "n2", 240));

    let mut 読み = 一ページ(&h, card_id, Some("n2"));
    assert!(
        tokio::time::timeout(Duration::from_millis(300), &mut 読み)
            .await
            .is_err(),
        "★起点がまだ書かれていないのに、答えた"
    );
    止めた.進める();
    assert_eq!(読み.await.expect("読めること"), ["n1"]);
    std::fs::remove_dir_all(&h.dir).ok();
}
