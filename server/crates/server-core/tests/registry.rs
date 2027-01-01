//! 記録層の振る舞い（セルフホスト化設計§3-2・§3-3）。
//!
//! セッションホストの報告を受けて「DB へ書いてからブラウザへ配る」（§9-1）ところを、
//! 報告を直に流し込んで確かめる。**SQLite と PostgreSQL の両方へ同じコードを通す**。

#![allow(non_snake_case)]

mod common;

use protocol::{
    AnnotationTarget, CardId, ClaudeSessionId, Node, NodeId, ProjectId, SessionMeta, SessionStatus,
    TreeNode,
    ws::{ErrorKind, SelfhealPhase, ServerMessage},
};
use server_core::registry::{NoticeLimits, ReportOrigin, SessionRegistry};

const WINDOW: usize = 100;

/// このテストの報告はすべてローカルモードの出どころから来る。
///
/// **セルフホストの出どころ（PC 付き）は `crates/core/tests/a2s.rs` が受け持つ** —— 記録層の
/// 側から見ると違いは `agent_id` が入るかどうかだけで、ここで確かめたいのは書き込みの
/// 順序と門であるため。
fn local() -> ReportOrigin {
    ReportOrigin::local()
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

fn upsert(card_id: CardId) -> ServerMessage {
    ServerMessage::SessionUpsert {
        session: Box::new(meta(card_id)),
    }
}

/// 残量の軽い便。`None` は「まだ分からない」（0% ではない）。
fn context_usage(card_id: CardId, percentage: Option<u8>) -> ServerMessage {
    ServerMessage::ContextUsage {
        card_id,
        usage: percentage.map(|used_percentage| protocol::ContextUsage {
            used_percentage,
            total_input_tokens: u64::from(used_percentage) * 10_000,
            context_window_size: 1_000_000,
        }),
    }
}

fn effort(card_id: CardId, level: Option<&str>) -> ServerMessage {
    ServerMessage::Effort {
        card_id,
        effort: level.map(str::to_string),
    }
}

/// 使用上限の便。**窓は (名前, 使用率, リセット時刻) で書く。**
fn rate_limits(windows: &[(&str, u8, i64)]) -> ServerMessage {
    ServerMessage::RateLimits {
        // **ここは詰めない。** `apply` が `origin` から詰め直すので、便に何を
        login: None,
        // 書いても無視される——それを確かめるテストが下に在る
        agent_id: None,
        limits: protocol::RateLimits {
            windows: windows
                .iter()
                .map(
                    |(name, used_percentage, resets_at)| protocol::RateLimitWindow {
                        name: (*name).to_string(),
                        used_percentage: *used_percentage,
                        resets_at: *resets_at,
                    },
                )
                .collect(),
        },
    }
}

/// **どの claude ログインから届いたか**を添えた使用上限の便。
///
/// 素の [`rate_limits`] は指紋を持たない（欄を持たない古い PC からの便と同じ形）。
/// 切り替えを見るテストは、**誰から届いたか**が要る。
fn rate_limits_as(login: &str, windows: &[(&str, u8, i64)]) -> ServerMessage {
    match rate_limits(windows) {
        ServerMessage::RateLimits {
            agent_id, limits, ..
        } => ServerMessage::RateLimits {
            agent_id,
            limits,
            login: Some(protocol::ClaudeLoginFingerprint(login.to_string())),
        },
        other => panic!("{other:?} が返っている"),
    }
}

/// その PC の窓を (名前, 使用率, リセット時刻) の並びで取り出す。
fn windows_of(
    registry: &SessionRegistry,
    agent_id: Option<protocol::AgentId>,
) -> Vec<(String, u8, i64)> {
    registry
        .rate_limits_of(server_core::db::LOCAL_ACCOUNT_ID, agent_id)
        .map(|limits| {
            limits
                .windows
                .into_iter()
                .map(|w| (w.name, w.used_percentage, w.resets_at))
                .collect()
        })
        .unwrap_or_default()
}

/// 費用の便。
fn session_cost(card_id: CardId, cents: i64) -> ServerMessage {
    ServerMessage::SessionCost {
        card_id,
        cost: protocol::SessionCost {
            total_cost_cents: cents,
            total_api_duration_ms: 1,
            total_duration_ms: 2,
            total_lines_added: 3,
            total_lines_removed: 4,
        },
    }
}

fn text_node(id: &str) -> TreeNode {
    TreeNode {
        id: NodeId(id.to_string()),
        parent: None,
        node: Node::AssistantText {
            text: id.to_string(),
            error: false,
        },
        ts: 0,
        branch: 0,
    }
}

#[tokio::test]
async fn 報告は書いてから配られる() {
    // 配信を受け取った時点で DB に入っていること（設計§9-1）。逆だと、ブラウザには
    // 出ているのに再読み込みで消えるという嘘になる
    for backend in common::backends("apply").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let mut events = registry.subscribe_events();
        let card_id = CardId::new();

        registry.apply(&local(), upsert(card_id)).await;

        let event = events.recv().await.expect("配信されること");
        assert_eq!(
            event.account_id,
            server_core::db::LOCAL_ACCOUNT_ID,
            "[{}] 誰のカードの話かが添えられていない",
            backend.name
        );
        assert!(
            matches!(event.message, ServerMessage::SessionUpsert { .. }),
            "[{}] 実際: {:?}",
            backend.name,
            event.message
        );
        // 配信を受け取った時点で、別に立てた記録層（＝DB だけを見る側）にも見えている
        let other =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("同じ DB から立て直せること");
        assert_eq!(
            other.list(server_core::db::LOCAL_ACCOUNT_ID).len(),
            1,
            "[{}] DB に入っていない",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 終わったカードと読み戻したカードにサブエージェントの数を残さない() {
    for backend in common::backends("subagentcount").await {
        let account = server_core::db::LOCAL_ACCOUNT_ID;
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let busy = |card_id: CardId, status: SessionStatus| {
            let mut meta = meta(card_id);
            meta.status = status;
            meta.subagent_active = 2;
            ServerMessage::SessionUpsert {
                session: Box::new(meta),
            }
        };
        let count = |registry: &SessionRegistry, card_id: CardId| {
            registry
                .list(account)
                .into_iter()
                .find(|meta| meta.card_id == card_id)
                .expect("カードが在る")
                .subagent_active
        };

        let working = CardId::new();
        let ended = CardId::new();
        let arrived_ended = CardId::new();
        registry
            .apply(&local(), busy(working, SessionStatus::Working))
            .await;
        registry
            .apply(&local(), busy(ended, SessionStatus::Working))
            .await;
        registry
            .apply(
                &local(),
                busy(arrived_ended, SessionStatus::Ended { ok: true }),
            )
            .await;
        assert_eq!(count(&registry, working), 2, "[{}]", backend.name);
        assert_eq!(count(&registry, arrived_ended), 0, "[{}]", backend.name);

        let mut events = registry.subscribe_events();
        registry
            .apply(
                &local(),
                ServerMessage::Status {
                    card_id: ended,
                    status: SessionStatus::Ended { ok: true },
                    subagent_active: 2,
                    last_activity_at: 1,
                    op: None,
                },
            )
            .await;
        assert_eq!(count(&registry, ended), 0, "[{}]", backend.name);
        let event = events.recv().await.expect("配信されること");
        assert!(
            matches!(
                event.message,
                ServerMessage::Status {
                    subagent_active: 0,
                    ..
                }
            ),
            "[{}] 実際: {:?}",
            backend.name,
            event.message
        );

        let other =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("同じ DB から立て直せること");
        for card_id in [working, ended, arrived_ended] {
            assert_eq!(count(&other, card_id), 0, "[{}]", backend.name);
        }

        backend.finish().await;
    }
}

#[tokio::test]
async fn 外したカードは後から届いた報告で戻らない() {
    // **回帰テスト。** 外す（archive）と記録は落ちるが、報告の待ち行列にはまだその
    // カードのぶんが残っている（切替の結果配信・見張りの1周・処理中のフック）。
    // それを素直に取り込むと記録が作り直され、消したはずのカードが一覧へ戻る。
    //
    // 実際に E2E がこれで壊れた——片付けたはずのカードが次のテストへ漏れ、
    // 通しで流すと一覧の枚数が合わなくなる形で出た
    for backend in common::backends("archived").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let card_id = CardId::new();

        registry.apply(&local(), upsert(card_id)).await;
        assert_eq!(
            registry.list(server_core::db::LOCAL_ACCOUNT_ID).len(),
            1,
            "[{}]",
            backend.name
        );

        registry
            .apply(&local(), ServerMessage::SessionRemoved { card_id })
            .await;
        assert!(
            registry.list(server_core::db::LOCAL_ACCOUNT_ID).is_empty(),
            "[{}] 外れていない",
            backend.name
        );

        // 遅れて届いた報告
        registry.apply(&local(), upsert(card_id)).await;
        assert!(
            registry.list(server_core::db::LOCAL_ACCOUNT_ID).is_empty(),
            "[{}] 外したカードが戻ってきた",
            backend.name
        );

        // 立て直しても戻らない（DB 側にも外した印が残っている）
        let again =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("立て直せること");
        assert!(
            again.list(server_core::db::LOCAL_ACCOUNT_ID).is_empty(),
            "[{}] 再起動で戻ってきた",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 記録から戻したこの機械のカードは全部終わった姿で配られる() {
    let 全部の状態 = [
        SessionStatus::Starting,
        SessionStatus::Working,
        SessionStatus::WaitingPermission,
        SessionStatus::WaitingSubagents,
        SessionStatus::WaitingInput,
        SessionStatus::Stalled,
        SessionStatus::Unknown,
        SessionStatus::Ended { ok: true },
        SessionStatus::Ended { ok: false },
    ];
    for backend in common::backends("stopped").await {
        let pc = ReportOrigin {
            agent_id: Some(
                server_core::db::pairing::ensure_agent(&backend.db, local().account_id, "別の PC")
                    .await
                    .expect("PC を登録できること"),
            ),
            ..local()
        };
        let 別のPCのカード = CardId::new();
        let カード: Vec<(CardId, SessionStatus)> = 全部の状態
            .into_iter()
            .map(|status| (CardId::new(), status))
            .collect();
        {
            let registry =
                SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                    .await
                    .expect("記録層を立てられること");
            let 報告 = |card_id, status| ServerMessage::SessionUpsert {
                session: Box::new(SessionMeta {
                    status,
                    subagent_active: 1,
                    ..meta(card_id)
                }),
            };
            for (card_id, status) in &カード {
                assert!(registry.apply(&local(), 報告(*card_id, *status)).await);
            }
            assert!(
                registry
                    .apply(&pc, 報告(別のPCのカード, SessionStatus::Working))
                    .await
            );
        }

        let restored =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("立て直せること");
        let listed = restored.list(server_core::db::LOCAL_ACCOUNT_ID);
        assert_eq!(listed.len(), カード.len() + 1, "[{}]", backend.name);

        for (card_id, status) in &カード {
            let got = listed
                .iter()
                .find(|meta| meta.card_id == *card_id)
                .expect("戻っていること");
            assert!(!got.agent_connected);
            if matches!(status, SessionStatus::Ended { .. }) {
                assert_eq!(got.status, *status, "[{}]", backend.name);
                assert_eq!(got.stopped_from, None, "[{}] {status:?}", backend.name);
            } else {
                assert_eq!(
                    got.status,
                    SessionStatus::Ended { ok: true },
                    "[{}] {status:?} が動いているように配られている",
                    backend.name
                );
                assert_eq!(got.stopped_from, Some(*status), "[{}]", backend.name);
            }
            assert_eq!(got.subagent_active, 0, "[{}]", backend.name);
        }

        let got = listed
            .iter()
            .find(|meta| meta.card_id == 別のPCのカード)
            .expect("戻っていること");
        assert_eq!(got.status, SessionStatus::Working, "[{}]", backend.name);
        assert_eq!(got.stopped_from, None, "[{}]", backend.name);

        backend.finish().await;
    }
}

#[tokio::test]
async fn 止まったカードは名前を付けても起こし直しても正しい() {
    use protocol::{a2s::KillOutcome, ws::OpId};

    for backend in common::backends("stopped-named").await {
        let card_id = CardId::new();
        let 報告 = |status| ServerMessage::SessionUpsert {
            session: Box::new(SessionMeta {
                claude_session_id: Some(ClaudeSessionId(uuid::Uuid::from_u128(1))),
                status,
                ..meta(card_id)
            }),
        };
        {
            let registry =
                SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                    .await
                    .expect("記録層を立てられること");
            assert!(
                registry
                    .apply(&local(), 報告(SessionStatus::WaitingInput))
                    .await
            );
        }
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("立て直せること");
        let 引く = || {
            registry
                .list(server_core::db::LOCAL_ACCOUNT_ID)
                .into_iter()
                .find(|meta| meta.card_id == card_id)
                .expect("居ること")
        };
        let mut events = registry.subscribe_events();

        for name in ["一つ目", "二つ目"] {
            registry
                .set_nickname(local().account_id, card_id, Some(name))
                .await
                .expect("名前を付けられること");
            let got = 引く();
            assert_eq!(got.nickname.as_deref(), Some(name), "[{}]", backend.name);
            assert_eq!(got.status, SessionStatus::Ended { ok: true });
            assert_eq!(
                got.stopped_from,
                Some(SessionStatus::WaitingInput),
                "[{}] 名前を付けたら止まる前の状態が消えた",
                backend.name
            );
            let event = events.recv().await.expect("配られること");
            let ServerMessage::SessionUpsert { session } = event.message else {
                panic!("姿の配信ではない: {:?}", event.message);
            };
            assert_eq!(*session, got, "[{}]", backend.name);
        }

        // 止めるものが無いカードの終了は、成功として答える
        let op = OpId::new();
        registry.answer_kill(&local(), card_id, op, KillOutcome::Nothing);
        let event = events.recv().await.expect("配られること");
        assert!(
            matches!(
                &event.message,
                ServerMessage::Status { op: Some(got), status: SessionStatus::Ended { .. }, .. }
                    if *got == op
            ),
            "[{}] {:?}",
            backend.name,
            event.message
        );

        assert!(registry.apply(&local(), 報告(SessionStatus::Working)).await);
        let got = 引く();
        assert!(got.agent_connected, "[{}]", backend.name);
        assert_eq!(got.status, SessionStatus::Working, "[{}]", backend.name);
        assert_eq!(got.stopped_from, None, "[{}]", backend.name);

        backend.finish().await;
    }
}

#[tokio::test]
async fn 再起動しても履歴は残り接続していない印が付く() {
    // 利用者判断：戻ってきたカードは一覧に出す。ただし PTY は道連れで死んでいるので、
    // **鮮度が落ちていること**を `agent_connected=false` で示す（設計§6-3 と同型）
    for backend in common::backends("restore").await {
        let card_id = CardId::new();
        {
            let registry =
                SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                    .await
                    .expect("記録層を立てられること");
            registry.apply(&local(), upsert(card_id)).await;
            registry
                .apply(
                    &local(),
                    ServerMessage::TranscriptAppend {
                        card_id,
                        nodes: vec![text_node("n1"), text_node("n2")],
                        snapshot: None,
                        more: None,
                    },
                )
                .await;
        }

        // サーバだけを起動し直した状態
        let restored =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("立て直せること");

        let listed = restored.list(server_core::db::LOCAL_ACCOUNT_ID);
        assert_eq!(listed.len(), 1, "[{}] 復元されていない", backend.name);
        assert!(
            !listed[0].agent_connected,
            "[{}] 生きているように見えている",
            backend.name
        );
        // 配る姿は「終わった」。何をしていたかは別の欄に残す
        assert_eq!(
            listed[0].status,
            SessionStatus::Ended { ok: true },
            "[{}]",
            backend.name
        );
        assert_eq!(
            listed[0].stopped_from,
            Some(SessionStatus::Working),
            "[{}]",
            backend.name
        );

        // 履歴は読める。窓は DB の直近ぶんで満たされている
        let record = restored.get(card_id).expect("記録があること");
        let ids: Vec<String> = record
            .transcript_snapshot()
            .into_iter()
            .map(|node| node.id.0)
            .collect();
        assert_eq!(ids, ["n1", "n2"], "[{}]", backend.name);

        backend.finish().await;
    }
}

#[tokio::test]
async fn 巻き戻りのあとも番号は最初から振り直される() {
    // 巻き戻し（/rewind）で全部消えるので、続きの番号から始めると並びに穴が空いたまま
    // 大きな値へ飛ぶ。消したなら番号も戻す
    for backend in common::backends("rewind").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let card_id = CardId::new();
        registry.apply(&local(), upsert(card_id)).await;

        registry
            .apply(
                &local(),
                ServerMessage::TranscriptAppend {
                    card_id,
                    nodes: vec![text_node("a"), text_node("b")],
                    snapshot: None,
                    more: None,
                },
            )
            .await;
        registry
            .apply(
                &local(),
                ServerMessage::TranscriptReset {
                    card_id,
                    history_through_ms: None,
                },
            )
            .await;
        registry
            .apply(
                &local(),
                ServerMessage::TranscriptAppend {
                    card_id,
                    nodes: vec![text_node("c")],
                    snapshot: None,
                    more: None,
                },
            )
            .await;

        let page = registry
            .transcript_page(server_core::db::LOCAL_ACCOUNT_ID, card_id, None, 10)
            .await
            .expect("読めること");
        let ids: Vec<String> = page.nodes.into_iter().map(|node| node.id.0).collect();
        assert_eq!(ids, ["c"], "[{}] 巻き戻りが効いていない", backend.name);

        backend.finish().await;
    }
}

#[tokio::test]
async fn 知らないカードの履歴は捨てる() {
    // 外した直後に届いたノードで一覧を汚さない
    for backend in common::backends("orphan").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let card_id = CardId::new();

        registry
            .apply(
                &local(),
                ServerMessage::TranscriptAppend {
                    card_id,
                    nodes: vec![text_node("x")],
                    snapshot: None,
                    more: None,
                },
            )
            .await;

        assert!(
            registry.list(server_core::db::LOCAL_ACCOUNT_ID).is_empty(),
            "[{}]",
            backend.name
        );
        assert_eq!(
            registry
                .transcript_page(server_core::db::LOCAL_ACCOUNT_ID, card_id, None, 10)
                .await
                .err(),
            Some(server_core::registry::PageError::NotFound),
            "[{}]",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn モデルの3つは未設定のまま往復する() {
    // 設計§3-2 の論点表：切替中という一時状態（model_requested）も保存する。
    // DB の境界でフィールドを間引くと「どれが一時状態か」を知る第2の場所が生まれる。
    // 切断中に「切替要求中」という最後の既知状態が見えるのは §6-3 の哲学と同型で、
    // 再接続後の最初の SessionUpsert が自己修正する
    for backend in common::backends("model").await {
        let bare = CardId::new();
        let filled = CardId::new();
        {
            let registry =
                SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                    .await
                    .expect("記録層を立てられること");
            registry.apply(&local(), upsert(bare)).await;

            let mut with_model = meta(filled);
            with_model.model = Some(protocol::ModelId::new("claude-opus-5"));
            with_model.model_label = Some("Opus 5".to_string());
            with_model.model_requested = Some(protocol::ModelId::new("sonnet"));
            registry
                .apply(
                    &local(),
                    ServerMessage::SessionUpsert {
                        session: Box::new(with_model),
                    },
                )
                .await;
        }

        let restored =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("立て直せること");

        let bare = restored.get(bare).expect("記録があること").meta();
        assert_eq!(bare.model, None, "[{}] 未設定が埋まった", backend.name);
        assert_eq!(bare.model_label, None, "[{}]", backend.name);
        assert_eq!(bare.model_requested, None, "[{}]", backend.name);

        let filled = restored.get(filled).expect("記録があること").meta();
        assert_eq!(
            filled.model.as_ref().map(protocol::ModelId::as_str),
            Some("claude-opus-5"),
            "[{}]",
            backend.name
        );
        assert_eq!(
            filled.model_label.as_deref(),
            Some("Opus 5"),
            "[{}]",
            backend.name
        );
        assert_eq!(
            filled
                .model_requested
                .as_ref()
                .map(protocol::ModelId::as_str),
            Some("sonnet"),
            "[{}] 切替中という一時状態が落ちた",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 実体が居ないカードもブラウザから外せる() {
    // **回帰テスト。** 外す指示は普段セッションホストへ頼むが、前回の起動が残したカードや
    // PC ごと落ちたあとのカードには頼む相手が居ない。行を消さない設計（履歴を残すため）
    // と噛み合うと、そういうカードは**一覧から二度と消せなくなる**——記録が残ることの
    // 利点ではなく害になる（compose で PC を落として実際に踏んだ）
    for backend in common::backends("archive-owned").await {
        let card_id = CardId::new();
        {
            let registry =
                SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                    .await
                    .expect("記録層を立てられること");
            registry.apply(&local(), upsert(card_id)).await;
        }

        // 立て直す＝実体がどこにも居ない状態
        let restored =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("同じ DB から立て直せること");
        assert_eq!(restored.list(server_core::db::LOCAL_ACCOUNT_ID).len(), 1);

        restored
            .archive_owned(server_core::db::LOCAL_ACCOUNT_ID, card_id)
            .await
            .expect("外せること");
        assert!(
            restored.list(server_core::db::LOCAL_ACCOUNT_ID).is_empty(),
            "[{}] 外したのに一覧へ残っている",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 他人のカードは名指ししても外せない() {
    // 実体の居ないカードを外す口を開けたので、**そこにも持ち主の確認が要る**。
    // 無いと、IDを名指しするだけで他人のカードを一覧から消せる（§8-6）
    for backend in common::backends("archive-owned-cross").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let card_id = CardId::new();
        registry.apply(&local(), upsert(card_id)).await;

        let stranger = server_core::db::pairing::ensure_account(&backend.db, "他人")
            .await
            .expect("アカウントを用意できること");
        registry
            .archive_owned(stranger, card_id)
            .await
            .expect("問い合わせ自体は成功すること");

        assert_eq!(
            registry.list(server_core::db::LOCAL_ACCOUNT_ID).len(),
            1,
            "[{}] 他人に外されている",
            backend.name
        );

        backend.finish().await;
    }
}

/// **回帰テスト。** 起こし直し（`revive`）は同じ CardId に別の実体を載せ直すので、
/// セッションホストは**そのとき採った時刻**を `created_at` として申告してくる。
/// 素直に取り込むと**一覧の並びが動く**——並びは `created_at` の昇順で、しかも
/// 「群の中の並びは追加した順で固定してあり、状態が変わっても動かない」と約束してある
/// （README。押そうとした瞬間に的が逃げないため）。
///
/// 実機で踏んだ（2026-08-23）。復旧した2枚が枠の末尾へ動いた。「全て復旧」なら群ごと動く。
#[tokio::test]
async fn 起こし直しの報告でカードの生まれた時刻は動かない() {
    for backend in common::backends("created_at").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let card_id = CardId::new();

        registry.apply(&local(), upsert(card_id)).await;
        let 最初 = registry
            .get(card_id)
            .expect("カードが在ること")
            .meta()
            .created_at;

        // 起こし直しの報告。**同じ CardId で、新しい時刻を名乗ってくる**
        let mut 起こし直し = meta(card_id);
        起こし直し.created_at = 最初 + 60_000;
        起こし直し.status = SessionStatus::Starting;
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(起こし直し),
                },
            )
            .await;

        let あと = registry.get(card_id).expect("カードが在ること").meta();
        assert_eq!(
            あと.created_at, 最初,
            "[{}] 生まれた時刻が動いた（一覧の並びが動く）",
            backend.name
        );
        assert_eq!(
            あと.status,
            SessionStatus::Starting,
            "[{}] 生まれた時刻以外は、いままでどおり新しい報告で更新されること",
            backend.name
        );

        // **記録にも残っていること。** メモリだけ守っても、起こし直しで元へ戻る
        let 読み直し =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立て直せること");
        assert_eq!(
            読み直し
                .get(card_id)
                .expect("記録から戻ること")
                .meta()
                .created_at,
            最初,
            "[{}] 記録の側が新しい時刻で上書きされている",
            backend.name
        );
    }
}

/// セッションの名前が記録へ残り、読み直しても戻ること（カード設計§6-2・§6-3）。
///
/// 名前は CLI が履歴へ**1行書くだけ**のもので、パーサがそれを拾って報告する。記録に
/// 持たないと、サーバを起こし直した瞬間に全部のカードから名前が消える——行はもう
/// 追記されないので、二度と戻らない。
#[tokio::test]
async fn セッションの名前は記録へ残り読み直しても戻る() {
    for backend in common::backends("session_title").await {
        let 名無し = CardId::new();
        let 名付き = CardId::new();
        {
            let registry =
                SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                    .await
                    .expect("記録層を立てられること");
            registry.apply(&local(), upsert(名無し)).await;

            let mut with_title = meta(名付き);
            with_title.session_title = Some("TODOを完了に変更する".to_string());
            registry
                .apply(
                    &local(),
                    ServerMessage::SessionUpsert {
                        session: Box::new(with_title),
                    },
                )
                .await;
        }

        let restored =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("立て直せること");

        assert_eq!(
            restored
                .get(名無し)
                .expect("記録があること")
                .meta()
                .session_title,
            None,
            "[{}] 名前の無いカードに何かが埋まった",
            backend.name
        );
        assert_eq!(
            restored
                .get(名付き)
                .expect("記録があること")
                .meta()
                .session_title
                .as_deref(),
            Some("TODOを完了に変更する"),
            "[{}] 名前が記録から戻らない",
            backend.name
        );

        backend.finish().await;
    }
}

/// **空の報告で、記録の名前を消さないこと**（カード設計§6-1）。
///
/// このイシューでいちばん静かに壊れるところ。名前の行は履歴の途中に1回書かれるだけ
/// なので、**カードの報告のほうが先に着く**。素直に取り込むと、記録に入っていた名前が
/// その1回で消える——パーサが読み直して報告し直すまでの隙間で消え、題の行がまだ無い
/// セッションでは永久に戻らない。
///
/// 生まれた時刻の据え置き（`起こし直しの報告でカードの生まれた時刻は動かない`）と
/// **同じ性質**で、書く場所も同じ（`upsert` の中）。
#[tokio::test]
async fn 名前の無い報告は記録の名前を消さない() {
    for backend in common::backends("session_title_keep").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let card_id = CardId::new();

        let mut 名付き = meta(card_id);
        名付き.session_title = Some("最初の題".to_string());
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(名付き),
                },
            )
            .await;

        // 起こし直しの報告。**同じ CardId で、名前を持たずに名乗ってくる**
        let mut 名無しの報告 = meta(card_id);
        名無しの報告.status = SessionStatus::Starting;
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(名無しの報告),
                },
            )
            .await;

        let あと = registry.get(card_id).expect("カードが在ること").meta();
        assert_eq!(
            あと.session_title.as_deref(),
            Some("最初の題"),
            "[{}] 空の報告で名前が消えた",
            backend.name
        );
        assert_eq!(
            あと.status,
            SessionStatus::Starting,
            "[{}] 名前以外は、いままでどおり新しい報告で更新されること",
            backend.name
        );

        // **記録にも残っていること。** メモリだけ守っても、起こし直しで元へ戻る
        let 読み直し =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立て直せること");
        assert_eq!(
            読み直し
                .get(card_id)
                .expect("記録から戻ること")
                .meta()
                .session_title
                .as_deref(),
            Some("最初の題"),
            "[{}] 記録の側が空で上書きされている",
            backend.name
        );

        backend.finish().await;
    }
}

/// **据え置きが、更新まで止めていないこと**（カード設計§6-1）。
///
/// 名前が変わるときは**新しい名前が書かれる**（空にはならない）ので、空を無視しても
/// 更新は届く。ここを取り違えて「一度付いたら動かさない」にすると、題が変わっても
/// 古い名前が残り続ける。
#[tokio::test]
async fn 新しい名前の報告はちゃんと更新される() {
    for backend in common::backends("session_title_update").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let card_id = CardId::new();

        let mut 最初 = meta(card_id);
        最初.session_title = Some("最初の題".to_string());
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(最初),
                },
            )
            .await;

        let mut あとの題 = meta(card_id);
        あとの題.session_title = Some("あとで付いた題".to_string());
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(あとの題),
                },
            )
            .await;

        assert_eq!(
            registry
                .get(card_id)
                .expect("カードが在ること")
                .meta()
                .session_title
                .as_deref(),
            Some("あとで付いた題"),
            "[{}] 据え置きが更新まで止めている",
            backend.name
        );

        let 読み直し =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立て直せること");
        assert_eq!(
            読み直し
                .get(card_id)
                .expect("記録から戻ること")
                .meta()
                .session_title
                .as_deref(),
            Some("あとで付いた題"),
            "[{}] 更新が記録まで届いていない",
            backend.name
        );

        backend.finish().await;
    }
}

/// **サーバを起こし直した直後の、最初の空の報告でも名前が消えないこと**（カード設計§6-1）。
///
/// 据え置きは「記録の名前」を引けることが前提だが、サーバを立て直した瞬間はメモリが
/// 空である。**起動時に記録を全件メモリへ読む**ので最初の報告の時点で引ける、という
/// のが設計の根拠——ここが崩れると、サーバの再起動のたびに名前が1回消える。
///
/// `名前の無い報告は記録の名前を消さない` と分けてあるのは、**守っている仕組みが違う**
/// ため。あちらはメモリに載っているカードの話で、こちらは**起動時の読み込み**の話。
#[tokio::test]
async fn サーバを起こし直しても最初の空の報告で名前が消えない() {
    for backend in common::backends("session_title_reboot").await {
        {
            let registry =
                SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                    .await
                    .expect("記録層を立てられること");
            let mut 名付き = meta(CardId::new());
            名付き.session_title = Some("起こし直しをまたぐ題".to_string());
            let card_id = 名付き.card_id;
            registry
                .apply(
                    &local(),
                    ServerMessage::SessionUpsert {
                        session: Box::new(名付き),
                    },
                )
                .await;

            // ここでサーバが落ちる。メモリは失われ、記録だけが残る
            drop(registry);

            let 起こし直し =
                SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                    .await
                    .expect("立て直せること");

            // 立て直した直後、**セッションホストは名前を持たずに名乗ってくる**
            // （パーサが読み直して報告し直すのは、このあと）
            let mut 名無しの報告 = meta(card_id);
            名無しの報告.status = SessionStatus::Starting;
            起こし直し
                .apply(
                    &local(),
                    ServerMessage::SessionUpsert {
                        session: Box::new(名無しの報告),
                    },
                )
                .await;

            assert_eq!(
                起こし直し
                    .get(card_id)
                    .expect("カードが在ること")
                    .meta()
                    .session_title
                    .as_deref(),
                Some("起こし直しをまたぐ題"),
                "[{}] サーバの再起動で名前が1回消えた",
                backend.name
            );
        }

        backend.finish().await;
    }
}

#[tokio::test]
async fn 新しいカードは枠の先頭へ入り報告のたびに戻らない() {
    // **先頭へ入る**（項目13）。起こしたばかりのセッションはいちばん見たいものなので
    // 目の前に出す。あわせて、**報告が届くたびに並びが 0 へ戻らない**ことを見る——
    // セッションホストは並び順を知らないので 0 を名乗る。記録の値で上書きしないと、
    // 並べ替えた結果がフックのたびに巻き戻る
    for backend in common::backends("card-position").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        let first = CardId::new();
        let second = CardId::new();
        registry.apply(&local(), upsert(first)).await;
        registry.apply(&local(), upsert(second)).await;

        let listed = registry.list(server_core::db::LOCAL_ACCOUNT_ID);
        assert_eq!(
            listed.iter().map(|meta| meta.position).collect::<Vec<_>>(),
            vec![-1, 0],
            "[{}] 先頭へ入っていない",
            backend.name
        );
        assert_eq!(listed[0].card_id, second, "[{}] 並びが違う", backend.name);

        // 2枚目の報告がもう一度届いても、番号は 0 へ戻らない
        registry.apply(&local(), upsert(second)).await;
        let listed = registry.list(server_core::db::LOCAL_ACCOUNT_ID);
        let again = listed
            .iter()
            .find(|meta| meta.card_id == second)
            .expect("残っていること");
        assert_eq!(
            again.position, -1,
            "[{}] 報告のたびに並びが振り直されている",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 復旧したカードは元の位置へ戻る() {
    // 項目13で「新しい1枚は先頭へ」に変えたので、**起こし直しまで先頭へ寄ってしまわ
    // ないか**を見る。記録が残っているカードは `記録の並び` が `Some` になり、
    // 採番の枝を通らない——ここが壊れると、復旧のたびに並びが崩れる。
    //
    // **端ではなく真ん中の1枚で見る。** 先頭や末尾で見ると「いつも先頭へ寄せる」
    // 実装でも偶然通ってしまう
    for backend in common::backends("card-revive-position").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        // 足した順に 0 → -1 → -2 が振られるので、並びは c, b, a になる
        let a = CardId::new();
        let b = CardId::new();
        let c = CardId::new();
        registry.apply(&local(), upsert(a)).await;
        registry.apply(&local(), upsert(b)).await;
        registry.apply(&local(), upsert(c)).await;

        let listed = registry.list(server_core::db::LOCAL_ACCOUNT_ID);
        assert_eq!(
            listed.iter().map(|meta| meta.card_id).collect::<Vec<_>>(),
            vec![c, b, a],
            "[{}] 新しいものから先頭に並んでいない",
            backend.name
        );
        assert_eq!(
            listed.iter().map(|meta| meta.position).collect::<Vec<_>>(),
            vec![-2, -1, 0],
            "[{}] 採番が違う",
            backend.name
        );

        // **真ん中の b** をもう一度報告する（＝復旧。セッションホストは 0 を名乗る）
        registry.apply(&local(), upsert(b)).await;

        let listed = registry.list(server_core::db::LOCAL_ACCOUNT_ID);
        assert_eq!(
            listed.iter().map(|meta| meta.card_id).collect::<Vec<_>>(),
            vec![c, b, a],
            "[{}] 復旧で並びが動いた",
            backend.name
        );
        let revived = listed
            .iter()
            .find(|meta| meta.card_id == b)
            .expect("残っていること");
        assert_eq!(
            revived.position, -1,
            "[{}] 復旧したカードが元の位置に戻っていない",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn カードの並べ替えは枠の中で丸ごと詰め直す() {
    // 枠は `(agent, project)` で名指す。**その枠に居ないカードは断る**——枠をまたいだ
    // 移動をやらないので、宛先を要求の側に書かせておけば受け手が見分けられる
    for backend in common::backends("card-reorder").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        let first = CardId::new();
        let second = CardId::new();
        let third = CardId::new();
        for card_id in [first, second, third] {
            registry.apply(&local(), upsert(card_id)).await;
        }

        // ① 逆順に並べ替える
        registry
            .reorder_cards(
                server_core::db::LOCAL_ACCOUNT_ID,
                None,
                "/tmp/project",
                &[third, second, first],
            )
            .await
            .expect("読み書きできること")
            .expect("通ること");
        let order: Vec<CardId> = registry
            .list(server_core::db::LOCAL_ACCOUNT_ID)
            .into_iter()
            .map(|meta| meta.card_id)
            .collect();
        assert_eq!(
            order,
            vec![third, second, first],
            "[{}] 渡した順になっていない",
            backend.name
        );

        // ② 別に立てた記録層（＝DB だけを見る側）にも同じ並びで見えること
        let other =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("同じ DB から立て直せること");
        let stored: Vec<CardId> = other
            .list(server_core::db::LOCAL_ACCOUNT_ID)
            .into_iter()
            .map(|meta| meta.card_id)
            .collect();
        assert_eq!(
            stored, order,
            "[{}] 記録に残っていない（手元の写しだけ直している）",
            backend.name
        );

        // ③ その枠に居ないカードは断る。**1枚も動かない**
        let 前: Vec<CardId> = order.clone();
        let refused = registry
            .reorder_cards(
                server_core::db::LOCAL_ACCOUNT_ID,
                None,
                "/tmp/別の枠",
                &[first],
            )
            .await
            .expect("読み書きできること")
            .expect_err("断られること");
        assert!(
            matches!(
                refused,
                server_core::db::projects::ReorderRefusal::Unknown(_)
            ),
            "[{}] 断り方が違う: {refused:?}",
            backend.name
        );
        let 後: Vec<CardId> = registry
            .list(server_core::db::LOCAL_ACCOUNT_ID)
            .into_iter()
            .map(|meta| meta.card_id)
            .collect();
        assert_eq!(前, 後, "[{}] 断ったのに並びが動いた", backend.name);

        backend.finish().await;
    }
}

// --- 利用者が付けた名前（名前付け設計§4）
//
// **記録側が正**である、を4つの向きから確かめる。名前は `sessions` の列ではなく
// 別表（`session_nicknames`）に置き、鍵は**カードではなく CLI セッション**である。

/// 宛先の CLI セッションを持つカードの報告を作る。
///
/// 名前は `claude_session_id` に紐づくので、**それを持たないカードには名前が付かない**。
fn meta_with_session(card_id: CardId, session: ClaudeSessionId) -> SessionMeta {
    let mut meta = meta(card_id);
    meta.claude_session_id = Some(session);
    meta
}

#[tokio::test]
async fn 付けた名前は丸ごとの写しで配られる() {
    // **要件は「PC で付けた名前をスマホで読む」こと**なので、頼んだ端末へ返すだけでは
    // 足りない。配信に載らないと、他のブラウザは**読み込み直すまで古い名前のまま**になる。
    //
    // そして**`Status` の差分では届かない**（名前を運ぶ欄が無い）。丸ごとの写し
    // （`SessionUpsert`）で配ること——ここが設計§5-4 の言っていることである。
    for backend in common::backends("nickname_publish").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let card = CardId::new();
        let session = ClaudeSessionId::new();
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(meta_with_session(card, session)),
                },
            )
            .await;

        // **名前を付ける前に**耳を立てる（別のブラウザが繋がっている状態）
        let mut 別のブラウザ = registry.subscribe_events();

        registry
            .set_nickname(local().account_id, card, Some("スマホで読むやつ"))
            .await
            .expect("名前を付けられること");

        let event = 別のブラウザ.recv().await.expect("配信されること");
        assert_eq!(
            event.account_id,
            server_core::db::LOCAL_ACCOUNT_ID,
            "[{}] 誰のカードの話かが添えられていない",
            backend.name
        );
        let ServerMessage::SessionUpsert { session: meta } = event.message else {
            panic!(
                "[{}] 丸ごとの写しで配られていない: {:?}",
                backend.name, event.message
            );
        };
        assert_eq!(meta.card_id, card, "[{}]", backend.name);
        assert_eq!(
            meta.nickname.as_deref(),
            Some("スマホで読むやつ"),
            "[{}] 配られた写しに名前が載っていない",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 利用者が付けた名前は記録へ残り読み直しても戻る() {
    for backend in common::backends("nickname_persist").await {
        let card = CardId::new();
        let session = ClaudeSessionId::new();
        {
            let registry =
                SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                    .await
                    .expect("記録層を立てられること");
            registry
                .apply(
                    &local(),
                    ServerMessage::SessionUpsert {
                        session: Box::new(meta_with_session(card, session)),
                    },
                )
                .await;
            registry
                .set_nickname(local().account_id, card, Some("あとで直すやつ"))
                .await
                .expect("名前を付けられること");
        }

        let restored =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("立て直せること");
        assert_eq!(
            restored
                .get(card)
                .expect("記録があること")
                .meta()
                .nickname
                .as_deref(),
            Some("あとで直すやつ"),
            "[{}] 名前が記録から戻らない",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 名前を消すと行ごと消える() {
    for backend in common::backends("nickname_clear").await {
        let card = CardId::new();
        let session = ClaudeSessionId::new();
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(meta_with_session(card, session)),
                },
            )
            .await;
        registry
            .set_nickname(local().account_id, card, Some("あとで直すやつ"))
            .await
            .expect("付けられること");
        registry
            .set_nickname(local().account_id, card, None)
            .await
            .expect("消せること");

        assert_eq!(
            registry.get(card).expect("記録があること").meta().nickname,
            None,
            "[{}] 消したのに残っている",
            backend.name
        );

        // 立て直しても戻ってこない（**行ごと消えている**）
        let restored =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("立て直せること");
        assert_eq!(
            restored.get(card).expect("記録があること").meta().nickname,
            None,
            "[{}] 消した名前が記録から蘇った",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 報告に名前が入っていても記録の側が勝つ() {
    // **セッションホストは名前を知らない**（設計§4-2）。素直に取り込むと、報告が届く
    // たびに名前が入れ替わる——生まれた時刻・題・並びとまったく同じ性質である。
    for backend in common::backends("nickname_record_wins").await {
        let card = CardId::new();
        let session = ClaudeSessionId::new();
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(meta_with_session(card, session)),
                },
            )
            .await;
        registry
            .set_nickname(local().account_id, card, Some("記録の名前"))
            .await
            .expect("付けられること");

        // PC が勝手な名前を名乗ってくる（あるいは古い写しを送ってくる）
        let mut 嘘の報告 = meta_with_session(card, session);
        嘘の報告.nickname = Some("報告の名前".to_string());
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(嘘の報告),
                },
            )
            .await;

        assert_eq!(
            registry
                .get(card)
                .expect("記録があること")
                .meta()
                .nickname
                .as_deref(),
            Some("記録の名前"),
            "[{}] 報告の値が記録を上書きした",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 名前と_cli_の題は互いを潰さない() {
    // **これが別表にした決定的な理由**（設計§4-1 の理由3）。同じ欄へ載せると、
    // パーサが `ai-title` を運んだ瞬間に利用者の名前が消える。
    for backend in common::backends("nickname_vs_title").await {
        let card = CardId::new();
        let session = ClaudeSessionId::new();
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(meta_with_session(card, session)),
                },
            )
            .await;
        registry
            .set_nickname(local().account_id, card, Some("あとで直すやつ"))
            .await
            .expect("付けられること");

        // パーサが履歴から題を拾って運んでくる
        let mut 題つきの報告 = meta_with_session(card, session);
        題つきの報告.session_title = Some("TODOを完了に変更する".to_string());
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(題つきの報告),
                },
            )
            .await;

        let meta = registry.get(card).expect("記録があること").meta();
        assert_eq!(
            meta.nickname.as_deref(),
            Some("あとで直すやつ"),
            "[{}] CLI の題が利用者の名前を潰した",
            backend.name
        );
        assert_eq!(
            meta.session_title.as_deref(),
            Some("TODOを完了に変更する"),
            "[{}] 利用者の名前が CLI の題を潰した",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 呼び戻し先を持たないカードには名前を付けられない() {
    // 名前は CLI セッションに紐づくので、宛先が決まっていなければ書きようがない。
    // **黙って何もしない道を作らない**——理由を言って断る（設計§5-3）。
    for backend in common::backends("nickname_no_target").await {
        let card = CardId::new();
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        registry.apply(&local(), upsert(card)).await; // `claude_session_id` を持たない

        let err = registry
            .set_nickname(local().account_id, card, Some("あとで直すやつ"))
            .await
            .expect_err("断られること");
        assert!(
            err.contains("まだ名前を付けられません"),
            "[{}] 理由を言っていない：{err}",
            backend.name
        );
        assert_eq!(
            registry.get(card).expect("記録があること").meta().nickname,
            None,
            "[{}] 断ったのに何かが入った",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 乗り換えると乗り換え先の名前が出て前の名前は残らない() {
    // **要件が名指しした失敗そのもの**——名前をカードに紐づけると、`--resume` で
    // 乗り換えたときに前の名前が残る。紐づけ先が CLI セッションなら、カードの
    // 呼び戻し先が張り替わった時点で名前も入れ替わる。
    //
    // **実際には張り替わらない**（本物の `--resume` はIDを振り直さない。設計§2）ので、
    // 張り替えを人工的に起こして見る。**起きない前提に寄りかかると、CLI の振る舞いが
    // 変わった日に静かに壊れる。**
    for backend in common::backends("nickname_switch").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let card = CardId::new();
        let 前 = ClaudeSessionId::new();
        let 後 = ClaudeSessionId::new();

        // 前のセッションで起こして、名前を付ける
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(meta_with_session(card, 前)),
                },
            )
            .await;
        registry
            .set_nickname(local().account_id, card, Some("前の名前"))
            .await
            .expect("付けられること");

        // **同じカードのまま、呼び戻し先だけが張り替わる**（フックが別のIDを名乗った形）
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(meta_with_session(card, 後)),
                },
            )
            .await;

        assert_eq!(
            registry.get(card).expect("記録があること").meta().nickname,
            None,
            "[{}] 乗り換えたのに前の名前が残っている",
            backend.name
        );

        // 乗り換え先へ名前を付けると、そちらが出る
        registry
            .set_nickname(local().account_id, card, Some("後の名前"))
            .await
            .expect("付けられること");
        assert_eq!(
            registry
                .get(card)
                .expect("記録があること")
                .meta()
                .nickname
                .as_deref(),
            Some("後の名前"),
            "[{}] 乗り換え先の名前が出ていない",
            backend.name
        );

        // **前の名前は消えていない。** 戻ってきたらまた出る（記録は CLI セッションに付く）
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(meta_with_session(card, 前)),
                },
            )
            .await;
        assert_eq!(
            registry
                .get(card)
                .expect("記録があること")
                .meta()
                .nickname
                .as_deref(),
            Some("前の名前"),
            "[{}] 前のセッションへ戻ったのに名前が失われている",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 同じセッションを指すカードには同じ名前が出る() {
    // 名前が付くのは**カードではなくセッション**なので、乗り換えの履歴で残っている
    // 別のカードにも同じ名前が出る。1枚だけ配ると、もう1枚が古い名前のまま居座る。
    for backend in common::backends("nickname_shared").await {
        let 一枚目 = CardId::new();
        let 二枚目 = CardId::new();
        let session = ClaudeSessionId::new();
        let 別のセッション = ClaudeSessionId::new();
        let 無関係 = CardId::new();

        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        for (card, s) in [
            (一枚目, session),
            (二枚目, session),
            (無関係, 別のセッション),
        ] {
            registry
                .apply(
                    &local(),
                    ServerMessage::SessionUpsert {
                        session: Box::new(meta_with_session(card, s)),
                    },
                )
                .await;
        }

        registry
            .set_nickname(local().account_id, 一枚目, Some("あとで直すやつ"))
            .await
            .expect("付けられること");

        for card in [一枚目, 二枚目] {
            assert_eq!(
                registry
                    .get(card)
                    .expect("記録があること")
                    .meta()
                    .nickname
                    .as_deref(),
                Some("あとで直すやつ"),
                "[{}] 同じセッションを指すカードに名前が出ていない",
                backend.name
            );
        }
        assert_eq!(
            registry
                .get(無関係)
                .expect("記録があること")
                .meta()
                .nickname,
            None,
            "[{}] 別のセッションのカードにまで名前が付いた",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 名前の決まりは記録層が断る() {
    // 画面だけで止めると CLI から入る（設計§10）
    for backend in common::backends("nickname_rules").await {
        let card = CardId::new();
        let session = ClaudeSessionId::new();
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(meta_with_session(card, session)),
                },
            )
            .await;

        assert!(
            registry
                .set_nickname(local().account_id, card, Some("上の行\n下の行"))
                .await
                .is_err(),
            "[{}] 改行が通った",
            backend.name
        );
        assert!(
            registry
                .set_nickname(
                    local().account_id,
                    card,
                    Some(&"あ".repeat(protocol::NICKNAME_MAX_CHARS + 1))
                )
                .await
                .is_err(),
            "[{}] 上限を超える名前が通った",
            backend.name
        );

        // 前後の空白は落ち、空白だけは「消す」と同義になる
        registry
            .set_nickname(local().account_id, card, Some("  あとで直すやつ  "))
            .await
            .expect("通ること");
        assert_eq!(
            registry
                .get(card)
                .expect("記録があること")
                .meta()
                .nickname
                .as_deref(),
            Some("あとで直すやつ"),
            "[{}] 前後の空白が落ちていない",
            backend.name
        );
        registry
            .set_nickname(local().account_id, card, Some("   "))
            .await
            .expect("通ること");
        assert_eq!(
            registry.get(card).expect("記録があること").meta().nickname,
            None,
            "[{}] 空白だけの名前が付いている扱いになった",
            backend.name
        );
        backend.finish().await;
    }
}

// --- 過去のセッションの一覧（名前付け設計§6）

/// 外したカードを1枚作る。**`archive` を通す**——`archived` を直に書くと、
/// 実際の経路（画面の「×」）と違う道を試すことになる。
async fn 外したカード(
    registry: &std::sync::Arc<SessionRegistry>,
    session: ClaudeSessionId,
    last_activity_at: i64,
) -> CardId {
    let card = CardId::new();
    let mut meta = meta_with_session(card, session);
    meta.last_activity_at = last_activity_at;
    registry
        .apply(
            &local(),
            ServerMessage::SessionUpsert {
                session: Box::new(meta),
            },
        )
        .await;
    registry
        .archive_owned(local().account_id, card)
        .await
        .expect("外せること");
    card
}

#[tokio::test]
async fn 張り替えが起きても元の会話は一覧に残る() {
    // **このイシューの本命。**
    //
    // 呼び戻しは元の会話のIDをカードに先に入れて起こすが、`--resume` した claude が
    // 別のIDを名乗るとカードはそちらへ張り替わる。**張り替えたあと頼んだIDが
    // どこにも残らないと、元の会話は一覧から消えて二度と戻せない。**
    //
    // 実測（2026-09-10）：`sessions` 194行のうち 22行（11%）がこの形で壊れていた。
    for backend in common::backends("past_resumed_from").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        let 頼んだ会話 = ClaudeSessionId::new();
        let 名乗られた会話 = ClaudeSessionId::new();
        let card = CardId::new();
        let mut meta = meta_with_session(card, 名乗られた会話);
        // 頼んだのは別の会話だった、という状態を作る
        meta.resumed_from = Some(頼んだ会話);
        meta.last_activity_at = 100;
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(meta),
                },
            )
            .await;
        registry
            .archive_owned(local().account_id, card)
            .await
            .expect("外せること");

        let past = registry
            .past_sessions(local().account_id, None)
            .await
            .expect("引けること");
        let ids: Vec<ClaudeSessionId> = past.iter().map(|row| row.claude_session_id).collect();
        assert!(
            ids.contains(&頼んだ会話),
            "[{}] 張り替えで元の会話が一覧から消えた",
            backend.name
        );
        assert!(
            ids.contains(&名乗られた会話),
            "[{}] いま動いている会話まで消えた",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 行を失った枝の親も一覧に出る() {
    // **`resumed_from` を足す前に壊れたものを救う側。**
    //
    // あの欄は**これから起こすものにしか入らない**ので、既に行を失った会話は
    // 救えない。**枝の印だけが「枝 → 分かれ元」を覚えている**ので、そこから辿る。
    //
    // 組み立ては `past_session_of` をそのまま呼んでいる——**同じ迂回を2箇所に書くと、
    // 片方だけ直したときに「一覧には出るのに呼び戻せない」が起きる。**
    for backend in common::backends("past_branch_rescue").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        // 枝だけが行を持ち、親は1行も持たない——枝がカードを乗っ取った状態
        let 親 = ClaudeSessionId::new();
        let 枝 = ClaudeSessionId::new();
        外したカード(&registry, 枝, 200).await;
        registry
            .mark_branch(local().account_id, 枝, 親)
            .await
            .expect("枝の印を付けられること");

        let past = registry
            .past_sessions(local().account_id, None)
            .await
            .expect("引けること");
        let 拾えた = past.iter().find(|row| row.claude_session_id == 親);
        assert!(
            拾えた.is_some(),
            "[{}] 行を失った枝の親が一覧に出てこない",
            backend.name
        );
        // 枠は枝から借りる。**元の会話は必ず同じ枠に居る**
        assert_eq!(
            拾えた.map(|row| row.project.0.as_str()),
            past.iter()
                .find(|row| row.claude_session_id == 枝)
                .map(|row| row.project.0.as_str()),
            "[{}] 枝の枠を借りていない",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 過去の一覧は外したカードも返す() {
    // `GET /api/sessions` は外したカードを返さない（読み込みから除かれている）。
    // **この口が無いと、過去のセッションを引く道が1つも無い**（設計§6-1）
    for backend in common::backends("past_archived").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let session = ClaudeSessionId::new();
        外したカード(&registry, session, 100).await;

        let past = registry
            .past_sessions(local().account_id, None)
            .await
            .expect("引けること");
        assert_eq!(past.len(), 1, "[{}] 外したカードが出てこない", backend.name);
        assert_eq!(past[0].claude_session_id, session, "[{}]", backend.name);
        assert!(
            registry.list(local().account_id).is_empty(),
            "[{}] 外したのに一覧へ残っている（前提の確認）",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 同じセッションを指すカードは1件に畳まれる() {
    // 実機で実際に起きている——外したカード90枚に対して別のセッションは81本しかない
    // （設計§13）。**新しいほうを採る**
    for backend in common::backends("past_fold").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let session = ClaudeSessionId::new();
        外したカード(&registry, session, 100).await;
        外したカード(&registry, session, 300).await;

        let past = registry
            .past_sessions(local().account_id, None)
            .await
            .expect("引けること");
        assert_eq!(past.len(), 1, "[{}] 畳まれていない", backend.name);
        assert_eq!(
            past[0].last_activity_at, 300,
            "[{}] 古いほうが採られている",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 実体があるカードが指しているセッションは出ない() {
    // 起こしても二重になるだけで、利用者が求めているのは「戻ってこないもの」（設計§6-4）。
    // **接続断・終了のカードが指しているものは出す**
    for backend in common::backends("past_live").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        let 生きている = ClaudeSessionId::new();
        let mut meta = meta_with_session(CardId::new(), 生きている);
        meta.agent_connected = true;
        meta.status = SessionStatus::Working;
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(meta),
                },
            )
            .await;

        let 終わった = ClaudeSessionId::new();
        let mut meta = meta_with_session(CardId::new(), 終わった);
        meta.agent_connected = true;
        meta.status = SessionStatus::Ended { ok: true };
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(meta),
                },
            )
            .await;

        let past = registry
            .past_sessions(local().account_id, None)
            .await
            .expect("引けること");
        let ids: Vec<ClaudeSessionId> = past.iter().map(|row| row.claude_session_id).collect();
        assert!(
            !ids.contains(&生きている),
            "[{}] 動いているセッションが選択肢に出ている",
            backend.name
        );
        assert!(
            ids.contains(&終わった),
            "[{}] 終わったセッションが出てこない",
            backend.name
        );
        backend.finish().await;
    }
}

/// 枠（PC と作業ディレクトリの組）を指定して、外したカードを1枚作る。
async fn 枠つきの外したカード(
    registry: &std::sync::Arc<SessionRegistry>,
    session: ClaudeSessionId,
    agent_id: Option<protocol::AgentId>,
    project: &str,
) -> CardId {
    let card = CardId::new();
    let mut meta = meta_with_session(card, session);
    meta.agent_id = agent_id;
    meta.project = ProjectId(project.to_string());
    registry
        .apply(
            &ReportOrigin {
                account_id: local().account_id,
                agent_id,
                account: None,
            },
            ServerMessage::SessionUpsert {
                session: Box::new(meta),
            },
        )
        .await;
    registry
        .archive_owned(local().account_id, card)
        .await
        .expect("外せること");
    card
}

#[tokio::test]
async fn 枠を指定するとその枠のぶんだけ返る() {
    // **枠の「＋」は「この PJT で起こす」操作**なので、別の PJT のセッションを混ぜると
    // 押した先に別の枠のカードができる（設計§6-2）。
    //
    // **絞るのは記録層の仕事。** かつては全件返して画面が捨てていたが、そうすると
    // 「どの枠か」の規則が2箇所に在ることになり、しかも件数の上限が枠を跨いで先に
    // 効くので、枠あたり数件しか残らなかった（実測：75本 → 上限20 → 枠で絞って8件）。
    for backend in common::backends("past_frame").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        // **PC は先に登録する。** 記録の側が実在する PC しか受けないので、
        // 登録せずに名乗ると行が書けずに黙って消える（テストの下ごしらえの話）
        let 別の_pc =
            server_core::db::pairing::ensure_agent(&backend.db, local().account_id, "別の PC")
                .await
                .expect("PC を登録できること");
        let ここ = ClaudeSessionId::new();
        let 別のパス = ClaudeSessionId::new();
        let 別の機械 = ClaudeSessionId::new();
        枠つきの外したカード(&registry, ここ, None, "/tmp/ここ").await;
        枠つきの外したカード(&registry, 別のパス, None, "/tmp/よそ").await;
        // **パスが同じでも PC が違えば別の枠。** パスだけで絞ると、別の機械の
        // 同名 PJT のセッションが混ざる（設計§16）
        枠つきの外したカード(&registry, 別の機械, Some(別の_pc), "/tmp/ここ").await;

        let 絞った = registry
            .past_sessions(local().account_id, Some((None, "/tmp/ここ")))
            .await
            .expect("引けること");
        let ids: Vec<ClaudeSessionId> = 絞った.iter().map(|row| row.claude_session_id).collect();
        assert_eq!(ids, vec![ここ], "[{}] 実際: {ids:?}", backend.name);

        // 枠を指定しなければ全部返る（CLI から眺める道を塞がない）
        let 全部 = registry
            .past_sessions(local().account_id, None)
            .await
            .expect("引けること");
        assert_eq!(全部.len(), 3, "[{}] 枠なしで絞られている", backend.name);

        backend.finish().await;
    }
}

#[tokio::test]
async fn 無名は件数で切られず名前付きが先に来る() {
    // **2026-09-10 に上限（`cap_unnamed`）を外した。** 上限は黙って落とすので、
    // 利用者からは見失ったのと区別が付かなかった。
    //
    // **「付けた行為が『また使う』の意思表示」（設計§6-3）という判断は正しかったので、
    // それを件数ではなく順序で表す**——名前付きを先に並べ、無名は捨てない。
    for backend in common::backends("past_limit").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        // いちばん古いものへ名前を付ける。**外す前に付ける**——外したカードは一覧から
        // 消えているので、そもそも押せない（`set_nickname` も「見つかりません」で断る）
        let 名付き = ClaudeSessionId::new();
        let card = CardId::new();
        let mut meta = meta_with_session(card, 名付き);
        meta.last_activity_at = 1;
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(meta),
                },
            )
            .await;
        registry
            .set_nickname(local().account_id, card, Some("大事なやつ"))
            .await
            .expect("付けられること");
        registry
            .archive_owned(local().account_id, card)
            .await
            .expect("外せること");

        // 名前の無いものを5本、あとから足す
        for n in 0..5 {
            外したカード(&registry, ClaudeSessionId::new(), 100 + n).await;
        }

        let past = registry
            .past_sessions(local().account_id, None)
            .await
            .expect("引けること");
        let ids: Vec<ClaudeSessionId> = past.iter().map(|row| row.claude_session_id).collect();
        assert!(
            ids.contains(&名付き),
            "[{}] 名前を付けたものが一覧から消えた",
            backend.name
        );
        // **6本とも出る。** かつては無名が上限で切られていた
        assert_eq!(
            past.len(),
            6,
            "[{}] 無名が件数で切られている（上限は外したはず）",
            backend.name
        );
        // **名前付きが先頭。** いちばん古いのに先へ来る——順序が「また使う」の
        // 意思表示を表している。ここが崩れると、上限を外した代償を払っただけになる
        assert_eq!(
            past.first().map(|row| row.claude_session_id),
            Some(名付き),
            "[{}] 名前付きが先頭に来ていない",
            backend.name
        );
        backend.finish().await;
    }
}

/// 記録に何件入ったかを、DB だけを見て数える。
async fn 記録の件数(
    backend: &common::Backend,
) -> Vec<server_core::db::entity::notices::Model> {
    let (rows, _) = server_core::db::notices::list_page(
        &backend.db,
        server_core::db::LOCAL_ACCOUNT_ID,
        None,
        100,
    )
    .await
    .expect("知らせを引けること");
    rows
}

#[tokio::test]
async fn 名指し先の無いエラーは記録に残る() {
    // **今回の設計の核心**（トーストとベル設計§4-2）。`apply()` を通った知らせだけが
    // 記録に残る。ここが壊れると**画面には出るのに記録に残らない**——ベルが空のまま、
    // 別の端末からも読めない、という形で静かに壊れる。
    for backend in common::backends("notice-apply-error").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        registry
            .apply(
                &local(),
                ServerMessage::Error {
                    card_id: None,
                    message: "起こせませんでした".to_string(),
                    kind: ErrorKind::Revive,
                    busy: None,
                    withdrawn: None,
                    ops: Vec::new(),
                },
            )
            .await;

        let rows = 記録の件数(&backend).await;
        assert_eq!(rows.len(), 1, "[{}] 記録に残っていない", backend.name);
        assert_eq!(rows[0].message, "起こせませんでした", "[{}]", backend.name);
        assert_eq!(rows[0].source, "error", "[{}] 出どころ", backend.name);
        assert_eq!(rows[0].kind, "revive", "[{}] 種別", backend.name);
        assert_eq!(
            rows[0].account_id,
            server_core::db::LOCAL_ACCOUNT_ID,
            "[{}] 出どころのアカウントで書かれていない",
            backend.name
        );
        assert!(
            rows[0].read_at.is_none(),
            "[{}] 未読で入らない",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 自己修復の段階は日本語で記録に残る() {
    // **CLI は画面を通らない**ので、記録へ書く時点で日本語が確定していないと
    // `agentdashboard notice ls` から読めない（設計§7-1）。`selfheal_label` の担保も兼ねる。
    for backend in common::backends("notice-apply-selfheal").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        registry
            .apply(
                &local(),
                ServerMessage::Selfheal {
                    phase: SelfhealPhase::Cooldown,
                    detail: None,
                },
            )
            .await;
        registry
            .apply(
                &local(),
                ServerMessage::Selfheal {
                    phase: SelfhealPhase::Swapped,
                    detail: Some("2.1.259".to_string()),
                },
            )
            .await;

        let rows = 記録の件数(&backend).await;
        assert_eq!(rows.len(), 2, "[{}] 2件とも残っていない", backend.name);

        let 本文: Vec<&str> = rows.iter().map(|row| row.message.as_str()).collect();
        assert!(
            本文.contains(&"同じ版への再挑戦を控えています"),
            "[{}] ラベルが日本語で入っていない。実際: {:?}",
            backend.name,
            本文
        );
        assert!(
            本文.contains(&"パーサを差し替えました 2.1.259"),
            "[{}] 詳細がラベルの後ろに付いていない。実際: {:?}",
            backend.name,
            本文
        );
        assert!(
            rows.iter().all(|row| row.source == "selfheal"),
            "[{}] 出どころが selfheal になっていない",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn カードを名指しするエラーは記録に残らない() {
    // カード単位の断りは**別物**である（設計§4-2）。あちらはカードのベルが持ち、
    // メモリだけで生きる。ここへ混ぜると、同じ出来事が2箇所に溜まる。
    for backend in common::backends("notice-apply-card").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        registry
            .apply(
                &local(),
                ServerMessage::Error {
                    card_id: Some(CardId::new()),
                    message: "このカードだけの断り".to_string(),
                    kind: ErrorKind::SendInput,
                    busy: None,
                    withdrawn: None,
                    ops: Vec::new(),
                },
            )
            .await;

        let rows = 記録の件数(&backend).await;
        assert!(
            rows.is_empty(),
            "[{}] カード名指しの断りが記録へ混ざっている。実際: {:?}",
            backend.name,
            rows.iter().map(|row| &row.message).collect::<Vec<_>>()
        );

        backend.finish().await;
    }
}

/// 残量の軽い便が、手元の記録と鮮度の印を更新すること（コンテキスト残量設計§4）。
///
/// **素通しの腕へ落ちていると、配信だけが起きてここが更新されない。** 包括の腕が
/// あるのでコンパイラは拾わず、腕を足し忘れても他のテストは1本も落ちない——
/// だからこの1本が要る。
#[tokio::test]
async fn 残量の便で手元の記録と鮮度の印が更新される() {
    for backend in common::backends("ctx_apply").await {
        let card_id = CardId::new();
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        registry.apply(&local(), upsert(card_id)).await;

        registry
            .apply(&local(), context_usage(card_id, Some(24)))
            .await;

        let listed = registry.list(server_core::db::LOCAL_ACCOUNT_ID);
        let usage = listed[0]
            .context_usage
            .expect("[{}] 便のあと値が見えること");
        assert_eq!(usage.used_percentage, 24, "[{}] 使用率", backend.name);
        assert_eq!(
            usage.context_window_size, 1_000_000,
            "[{}] 分母も一緒に運ばれる",
            backend.name
        );
        backend.finish().await;
    }
}

/// **「まだ分からない」へ戻る向きも運ぶこと**（`/compact` の直後）。
///
/// 古い値がゲージに残り続けると、畳んだのに満杯のまま見える。
#[tokio::test]
async fn 残量は消える向きも運ばれる() {
    for backend in common::backends("ctx_clear").await {
        let card_id = CardId::new();
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        registry.apply(&local(), upsert(card_id)).await;
        registry
            .apply(&local(), context_usage(card_id, Some(24)))
            .await;

        // **2拍目。これが無いと空振りする**——助っ人が `None` を入れて組み立てるので、
        // 実装が値を1度も扱わなくても下の `None` は通ってしまう
        assert!(
            registry.list(server_core::db::LOCAL_ACCOUNT_ID)[0]
                .context_usage
                .is_some(),
            "[{}] 消す前に値が乗っていること",
            backend.name
        );

        registry.apply(&local(), context_usage(card_id, None)).await;

        assert_eq!(
            registry.list(server_core::db::LOCAL_ACCOUNT_ID)[0].context_usage,
            None,
            "[{}] 畳んだあとは「まだ分からない」へ戻る",
            backend.name
        );
        backend.finish().await;
    }
}

/// **起こし直した直後に値が無いこと**——保存していないことの証明（設計§13）。
///
/// # 列の有無を見ないこと
///
/// 「DB を触っていない」を列名で確かめると、**実装の形を変えた瞬間に意味を失う**
/// （列が無いのは当たり前なので、いつでも通る）。確かめるのは振る舞いのほうである。
///
/// # 「入れて・見えて・消える」の3拍子で書く
///
/// 助っ人 `meta()` は `context_usage: None` を入れて組み立てるので、**`None` だけを
/// 確かめると実装が値を1度も扱わなくても通る**。途中で見えていることを挟んで、
/// 空振りを防ぐ。
/// **軽い便を受けても、記録の行を1つも書き換えないこと**（レビュー対応 対応10）。
///
/// # これまでの検査は無条件に通っていた
///
/// `残量は起こし直すと消えている` は `meta_from_row` が `context_usage: None` を
/// 固定しているので、**記録を触ったかどうかと関係なく緑になる**（列が無いのは
/// 当たり前なので、いつでも通る）。
///
/// **したがって、誰かが軽い便を `status()` と同じ `update_many` の道へ通しても**
/// （「鮮度のために `last_activity_at` も」など）、**3秒×セッション数の書き込みが
/// 戻るのに全部緑のまま**だった。
///
/// # 行を丸ごと突き合わせる
///
/// この表に更新時刻の列は無いので、**行そのもの**を前後で比べる。列を1つ足す
/// 変更が入っても、この検査は勝手に広がる。
#[tokio::test]
async fn 軽い便は記録の行を書き換えない() {
    use sea_orm::EntityTrait;

    for backend in common::backends("ctx_no_write").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let card_id = CardId::new();
        registry.apply(&local(), upsert(card_id)).await;

        let 前 = server_core::db::entity::sessions::Entity::find_by_id(card_id.0)
            .one(&backend.db)
            .await
            .expect("行を読めること")
            .expect("カード行が在ること");

        // **値が動く便を3回。** 関門を通る形（毎回違う割合）で送る
        for 割合 in [10u8, 20, 30] {
            registry
                .apply(&local(), context_usage(card_id, Some(割合)))
                .await;
        }
        // 消える向きも
        registry.apply(&local(), context_usage(card_id, None)).await;

        let あと = server_core::db::entity::sessions::Entity::find_by_id(card_id.0)
            .one(&backend.db)
            .await
            .expect("行を読めること")
            .expect("カード行が在ること");

        assert_eq!(
            前, あと,
            "[{}] 軽い便で記録の行が書き換わっている（DB を触らない決定が破れている）",
            backend.name
        );
    }
}

/// **読み直しても、控えた使い具合が消えないこと**（レビュー対応 対応4）。
///
/// `reload_account` は `meta_from_row` で meta を組み直して手元を上書きする。
/// 列を持たないと決めた値なので、**かぶせないと読み直しのたびに消える**——同じ関数の
/// 中で `branched_from` と `agent_connected` が、まったく同じ理由で引き直している。
///
/// # 戻る道が細いので、消えると長く空く
///
/// 戻るのは PC が名乗り直すか、整数パーセントが動いて軽い便が再送されたときだけ。
/// **止まっているセッションはパーセントが動かない**ので、送る側の関門が再送を
/// 抑えたまま空欄が残る。
#[tokio::test]
async fn 読み直しても残量は消えない() {
    for backend in common::backends("ctx_reload").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let card_id = CardId::new();
        registry.apply(&local(), upsert(card_id)).await;
        registry
            .apply(&local(), context_usage(card_id, Some(24)))
            .await;

        // 2拍目。ここが無いと、実装が値を1度も扱わなくても下が通る
        assert!(
            registry.list(server_core::db::LOCAL_ACCOUNT_ID)[0]
                .context_usage
                .is_some(),
            "[{}] 読み直す前に値が乗っていること",
            backend.name
        );

        registry
            .reload_account(server_core::db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読み直せること");

        assert_eq!(
            registry.list(server_core::db::LOCAL_ACCOUNT_ID)[0]
                .context_usage
                .map(|u| u.used_percentage),
            Some(24),
            "[{}] 読み直しで値が消えている（引き直しが漏れている）",
            backend.name
        );
    }
}

fn 確認() -> protocol::PendingPrompt {
    protocol::PendingPrompt {
        request_id: "r1".to_string(),
        kind: protocol::PromptKind::Permission,
        tool_name: "Bash".to_string(),
        tool_input: serde_json::json!({"command": "ls"}),
        suggestions: vec![],
        permission_mode: None,
        requested_at: 1,
        agent_type: None,
        subagent: false,
        waiting: 0,
        notice: None,
    }
}

/// **このサーバー自身が接続を持つカードの確認と中継は、DB の読み直しで消えない。別のサーバー由来の値は戻さない。**
#[tokio::test]
async fn 読み直しても自分が持つ接続の確認と中継は消えず別のサーバー由来のものは戻さない() {
    for backend in common::backends("prompt_reload").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let mine = CardId::new();
        let theirs = CardId::new();
        registry.apply(&local(), upsert(mine)).await;
        registry.apply(&local(), upsert(theirs)).await;
        let relay = protocol::ScreenRelay {
            text: "Do you trust this folder?\n❯ 1. Yes".to_string(),
            requested_at: 5,
            fading: false,
            rev: None,
            styled: None,
            decides: false,
        };
        registry
            .apply(
                &local(),
                ServerMessage::Prompt {
                    card_id: mine,
                    prompt: Some(確認()),
                },
            )
            .await;
        registry
            .apply(
                &local(),
                ServerMessage::ScreenRelay {
                    card_id: mine,
                    relay: Some(relay.clone()),
                },
            )
            .await;
        registry
            .adopt(
                server_core::db::LOCAL_ACCOUNT_ID,
                ServerMessage::Prompt {
                    card_id: theirs,
                    prompt: Some(確認()),
                },
            )
            .await;

        registry
            .reload_account(server_core::db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読み直せること");

        let list = registry.list(server_core::db::LOCAL_ACCOUNT_ID);
        let find = |id: CardId| list.iter().find(|meta| meta.card_id == id).expect("在る");
        assert_eq!(
            find(mine).pending_prompt,
            Some(確認()),
            "[{}] 自分が持つ接続の確認が読み直しで消えている",
            backend.name
        );
        assert_eq!(
            find(mine).screen_relay,
            Some(relay),
            "[{}] 自分が持つ接続の中継が読み直しで消えている",
            backend.name
        );
        assert_eq!(
            find(theirs).pending_prompt,
            None,
            "[{}] 別のサーバー由来の古い確認を戻している",
            backend.name
        );
    }
}

/// **エフォートの軽い便は記録の行を書き換えず、読み直しても消えず、消える向きも届くこと。**
///
/// 残量（`軽い便は記録の行を書き換えない`・`読み直しても残量は消えない`）と同じ3つを、
/// エフォートについて1本で固定する。入れて・見えて・消える、の順に書く。
#[tokio::test]
async fn エフォートは記録を触らず_読み直しても消えず_消える向きも届く() {
    use sea_orm::EntityTrait;

    for backend in common::backends("effort_reload").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let card_id = CardId::new();
        registry.apply(&local(), upsert(card_id)).await;
        let 前 = server_core::db::entity::sessions::Entity::find_by_id(card_id.0)
            .one(&backend.db)
            .await
            .expect("行を読めること")
            .expect("カード行が在ること");

        for level in ["low", "high", "xhigh"] {
            registry.apply(&local(), effort(card_id, Some(level))).await;
        }
        assert_eq!(
            registry.list(server_core::db::LOCAL_ACCOUNT_ID)[0]
                .effort
                .as_deref(),
            Some("xhigh"),
            "[{}] 便で値が乗ること",
            backend.name
        );
        let あと = server_core::db::entity::sessions::Entity::find_by_id(card_id.0)
            .one(&backend.db)
            .await
            .expect("行を読めること")
            .expect("カード行が在ること");
        assert_eq!(
            前, あと,
            "[{}] エフォートの便で記録の行が書き換わっている",
            backend.name
        );

        registry
            .reload_account(server_core::db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読み直せること");
        assert_eq!(
            registry.list(server_core::db::LOCAL_ACCOUNT_ID)[0]
                .effort
                .as_deref(),
            Some("xhigh"),
            "[{}] 読み直しで値が消えている（引き直しが漏れている）",
            backend.name
        );

        registry.apply(&local(), effort(card_id, None)).await;
        assert_eq!(
            registry.list(server_core::db::LOCAL_ACCOUNT_ID)[0].effort,
            None,
            "[{}] 消える向きが届いていない",
            backend.name
        );
    }
}

/// **手元に記録が無いカードでは、DB に無い値を捏造しないこと**（レビュー対応 対応4）。
///
/// 引き直しは `agent_connected` と同じ形——**手元の記録がある場合だけ引き継ぐ**。
/// 別のインスタンスが持っているカードを読み直したときに、こちらの手元に無い値を
/// でっち上げてはいけない。
#[tokio::test]
async fn 手元に記録が無いカードの残量は空のまま() {
    for backend in common::backends("ctx_reload_cold").await {
        let card_id = CardId::new();
        {
            let registry =
                SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                    .await
                    .expect("記録層を立てられること");
            registry.apply(&local(), upsert(card_id)).await;
            registry
                .apply(&local(), context_usage(card_id, Some(24)))
                .await;
        }

        // 手元を持たない別のインスタンスとして立て直す
        let 立て直し =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("立て直せること");
        立て直し
            .reload_account(server_core::db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読み直せること");

        assert_eq!(
            立て直し.list(server_core::db::LOCAL_ACCOUNT_ID)[0].context_usage,
            None,
            "[{}] DB に無い値を捏造している",
            backend.name
        );
    }
}

#[tokio::test]
async fn 残量は起こし直すと消えている() {
    for backend in common::backends("ctx_restart").await {
        let card_id = CardId::new();
        {
            let registry =
                SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                    .await
                    .expect("記録層を立てられること");
            registry.apply(&local(), upsert(card_id)).await;
            registry
                .apply(&local(), context_usage(card_id, Some(24)))
                .await;

            // 2拍目。ここが無いと、実装が何もしなくても下の `None` は通る
            assert!(
                registry.list(server_core::db::LOCAL_ACCOUNT_ID)[0]
                    .context_usage
                    .is_some(),
                "[{}] 落とす前に値が乗っていること",
                backend.name
            );
        }

        let restored =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("立て直せること");

        assert_eq!(
            restored.list(server_core::db::LOCAL_ACCOUNT_ID)[0].context_usage,
            None,
            "[{}] 保存していないので、起こし直した直後は「まだ分からない」",
            backend.name
        );
        backend.finish().await;
    }
}

/// **後から繋いだブラウザの初期スナップショットに値が乗ること。**
///
/// 便は「いま繋がっている人」へ配られるだけなので、手元の記録が更新されていないと
/// **後から開いた画面が空のまま**になる。しかも軽い便は使用率が動いたときだけ飛ぶので、
/// 会話が止まっていれば何分でも埋まらない。
#[tokio::test]
async fn 後から読み出しても残量が乗っている() {
    for backend in common::backends("ctx_snapshot").await {
        let card_id = CardId::new();
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        registry.apply(&local(), upsert(card_id)).await;
        registry
            .apply(&local(), context_usage(card_id, Some(24)))
            .await;

        // 配信ではなく、あとから記録を読む道（新しいブラウザが繋いだときと同じ）
        let snapshot = registry.list(server_core::db::LOCAL_ACCOUNT_ID);
        assert_eq!(
            snapshot[0]
                .context_usage
                .expect("初期スナップショットに乗っていること")
                .used_percentage,
            24,
            "[{}] 後から繋いだ画面にも値が出る",
            backend.name
        );
        backend.finish().await;
    }
}

/// 全体の報告（`SessionUpsert`）が飛んでも、軽い便で入れた値が消えないこと（設計§2）。
///
/// 正本はセッションホストの `SessionMeta` なので、報告には値が同乗している。
/// **同乗していない古い報告で上書きされると、ゲージが「まだ分からない」へ戻る。**
#[tokio::test]
async fn 全体の報告は残量を消さない() {
    for backend in common::backends("ctx_upsert").await {
        let card_id = CardId::new();
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        registry.apply(&local(), upsert(card_id)).await;
        registry
            .apply(&local(), context_usage(card_id, Some(24)))
            .await;

        // 正本を持った報告が飛ぶ（値が同乗している形）
        let mut carried = meta(card_id);
        carried.context_usage = Some(protocol::ContextUsage {
            used_percentage: 31,
            total_input_tokens: 310_000,
            context_window_size: 1_000_000,
        });
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(carried),
                },
            )
            .await;

        assert_eq!(
            registry.list(server_core::db::LOCAL_ACCOUNT_ID)[0]
                .context_usage
                .expect("報告のあとも値が残る")
                .used_percentage,
            31,
            "[{}] 正本を持った報告で上書きされる",
            backend.name
        );
        backend.finish().await;
    }
}

/// **バス経由（サーバ2台以上）でも、残量が手元の記録へ入ること。**
///
/// # なぜ別に要るのか
///
/// `adopt` は `apply` とは別の match で、こちらにも包括の腕がある。**片方だけ埋めると、
/// PC を抱えていないインスタンスに繋いだブラウザだけが値を得られない**——本番で
/// サーバを2台並べたときにしか出ないので、気づくのが遅れる。
///
/// 実運用でこの道を踏むのは `make e2e-compose`（サーバ2台＋Valkey）だが、
/// **`adopt` は公開されているので単体で直に叩ける。**
#[tokio::test]
async fn バス経由の残量も手元の記録へ入る() {
    for backend in common::backends("ctx_adopt").await {
        let card_id = CardId::new();
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        registry.apply(&local(), upsert(card_id)).await;

        // 他インスタンスから連絡係（バス）を通って届いた形
        registry
            .adopt(
                server_core::db::LOCAL_ACCOUNT_ID,
                context_usage(card_id, Some(42)),
            )
            .await;

        assert_eq!(
            registry.list(server_core::db::LOCAL_ACCOUNT_ID)[0]
                .context_usage
                .expect("バス経由でも値が乗ること")
                .used_percentage,
            42,
            "[{}] 2台構成でも初期スナップショットに出る",
            backend.name
        );
        backend.finish().await;
    }
}

/// **セッションホストが送ってきたメモの便は捨てる**（メモ設計§1-2・§12-3）。
///
/// メモはサーバの記録だけで完結し、A2S にも載せていない。だから `apply` に来ること
/// 自体が異常である。
///
/// # なぜこのテストが要るのか
///
/// `apply` の末尾には**素通しの腕**があり、知らない種別は `publish` へ流れる——
/// **手元とバスの両方へ配られる。** つまり明示の腕を外すと、**記録に1行も無いメモが
/// 全端末の画面に出る。** しかも包括の腕があるのでコンパイラは何も言わず、
/// 既存のテストも1本も落ちない。
///
/// **帰属の総当たり（`tenancy.rs`）ではここを捕まえられない。** あちらが見ているのは
/// 「受け口が断ること」であって、「配る側が何を流すか」ではない。
#[tokio::test]
async fn セッションホストが送ってきたメモの便は捨てる() {
    for backend in common::backends("memo_apply_drop").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let mut events = registry.subscribe_events();

        registry
            .apply(
                &local(),
                ServerMessage::Memos {
                    target: AnnotationTarget::Global,
                    memos: vec![protocol::ws::MemoView {
                        id: protocol::MemoId::new(),
                        body: serde_json::json!({"blocks": [{"text": "偽のメモ"}]}),
                        noted_at: 1_700_000_000_000,
                        checked_at: None,
                    }],
                },
            )
            .await;

        // **配信が1つも起きないこと。** 素通しの腕へ落ちていると、ここに `Memos` が来る
        let leaked =
            tokio::time::timeout(std::time::Duration::from_millis(200), events.recv()).await;
        assert!(
            leaked.is_err(),
            "[{}] セッションホストから来たメモが配られている（記録に無いものが画面へ出る）: {:?}",
            backend.name,
            leaked.map(|event| event.map(|e| e.message))
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn セッションホストが名乗ってきた在否の便は捨てる() {
    for backend in common::backends("presence_apply_drop").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let mut events = registry.subscribe_events();

        registry
            .apply(
                &local(),
                ServerMessage::AgentPresence {
                    agent_id: protocol::AgentId::new(),
                    connected: false,
                },
            )
            .await;

        let leaked =
            tokio::time::timeout(std::time::Duration::from_millis(200), events.recv()).await;
        assert!(
            leaked.is_err(),
            "[{}] セッションホストが名乗った在否の便が配られている（他の PC の在否を偽れる）: {:?}",
            backend.name,
            leaked.map(|event| event.map(|e| e.message))
        );

        backend.finish().await;
    }
}

/// **PC ごとに1つの欄へ入ること**（status設計「保管」）。
///
/// # 1セッションぶんだけ流すと、鍵が何であっても通る
///
/// この値はアカウントに1つではなく**PC ごと**である。ところが**セッションを1本しか
/// 流さないと、鍵がアカウントだけでも PC ごとでも同じ結果になる**——鍵の形を
/// 確かめたことにならない。だから**2台の PC から流して、互いを上書きしないことを見る。**
///
/// そして**同じ PC の別セッションから届いたものは同じ欄に入る**（経路は N 本あるが、
/// 持ち主は1つ）。これも対で見る。
#[tokio::test]
async fn 使用上限はPCごとに分かれ同じPCなら1つにまとまる() {
    for backend in common::backends("rl_per_agent").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        let 甲 = protocol::AgentId::new();
        let 乙 = protocol::AgentId::new();
        let 甲から = ReportOrigin {
            agent_id: Some(甲),
            ..local()
        };
        let 乙から = ReportOrigin {
            agent_id: Some(乙),
            ..local()
        };

        registry
            .apply(&甲から, rate_limits(&[("five_hour", 41, 1_000)]))
            .await;
        registry
            .apply(&乙から, rate_limits(&[("five_hour", 77, 1_000)]))
            .await;

        // **上書きし合わないこと**（アカウントに1つだと、あとの 77 が前を消す）
        assert_eq!(
            windows_of(&registry, Some(甲)),
            vec![("five_hour".to_string(), 41, 1_000)],
            "[{}] 甲の値が乙に上書きされている（鍵が PC ごとになっていない）",
            backend.name
        );
        assert_eq!(
            windows_of(&registry, Some(乙)),
            vec![("five_hour".to_string(), 77, 1_000)],
            "[{}] 乙の値が入っていない",
            backend.name
        );

        // **同じ PC の別セッションから届いたぶんは、同じ欄に畳み込まれる。**
        // 経路はセッションごとに在るが、持ち主は PC なので欄は増えない
        registry
            .apply(&甲から, rate_limits(&[("seven_day", 63, 2_000)]))
            .await;
        assert_eq!(
            windows_of(&registry, Some(甲)),
            vec![
                ("five_hour".to_string(), 41, 1_000),
                ("seven_day".to_string(), 63, 2_000),
            ],
            "[{}] 同じ PC の別の窓が畳み込まれていない",
            backend.name
        );

        backend.finish().await;
    }
}

/// **帰属はサーバが決める。便に乗ってきた `agent_id` は使わない**（`ReportOrigin` の doc）。
///
/// # 便の側を偽っても、入る欄は変わらないこと
///
/// セッションホストが他人の PC を名乗る道を作らないための検査である。**`apply` が
/// `origin` から詰め直しているかどうかは、便に嘘を書いて確かめるしかない**——
/// 素直な値だけを流すと、どちらから詰めていても同じ結果になる。
#[tokio::test]
async fn 便が名乗ったPCではなく出どころのPCへ入る() {
    for backend in common::backends("rl_origin_wins").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        let 本当の主 = protocol::AgentId::new();
        let 騙り = protocol::AgentId::new();

        // **便には「騙り」を書き、出どころは「本当の主」にする**
        let ServerMessage::RateLimits { limits, .. } = rate_limits(&[("five_hour", 55, 1_000)])
        else {
            unreachable!("使用上限の便であること")
        };
        registry
            .apply(
                &ReportOrigin {
                    agent_id: Some(本当の主),
                    ..local()
                },
                ServerMessage::RateLimits {
                    agent_id: Some(騙り),
                    login: None,
                    limits,
                },
            )
            .await;

        assert_eq!(
            windows_of(&registry, Some(本当の主)),
            vec![("five_hour".to_string(), 55, 1_000)],
            "[{}] 出どころの PC へ入っていない",
            backend.name
        );
        assert!(
            windows_of(&registry, Some(騙り)).is_empty(),
            "[{}] 便が名乗った PC へ入っている（他人の PC を名乗れてしまう）",
            backend.name
        );

        backend.finish().await;
    }
}

/// **同じ窓なら、後から届いた報告を採る**（`merge_rate_limits` の doc「同じ窓なら後勝ち」）。
///
/// # 「大きいほうを採る」だったものの書き換え（2026-11-30）
///
/// かつては「同じ窓の中では使用率は減らない」として、小さい報告で上書きしなかった。
/// **リセット（上限を途中で戻す手段）は `resets_at` を動かさずに使用率だけを下げる**ので、
/// 下がった新しい値が捨てられ、画面が週の区切りまで 100% のまま固まった
/// （`使用上限をリセットしても、画面の週の使用率が100%のまま下がらない`）。
///
/// # 大きい値を先に、小さい値を後に流す
///
/// 「大きいほうを採る」実装と「後勝ち」の実装を分けるのは、**小さい値が後から届く順**だけ。
/// 大→小の順で流して、**小さい値が採られる**ことを見る。
///
/// 休んでいるセッションが古い値を送り続けても数字が行き来しないことは、サーバではなく
/// **送る側の関門**が受け持つ（`session-host-core` の `休んでいるセッションが古い値を送り
/// 続けても報告しない`）。
#[tokio::test]
async fn 同じ窓でも後から届いた報告を採る() {
    for backend in common::backends("rl_last_wins").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let 甲 = protocol::AgentId::new();
        let 甲から = ReportOrigin {
            agent_id: Some(甲),
            ..local()
        };

        // 週の上限に達して止まった
        registry
            .apply(&甲から, rate_limits(&[("seven_day", 100, 1_000)]))
            .await;
        // **リセットを使った。** 区切りの時刻はそのまま、使用率だけが下がる
        registry
            .apply(&甲から, rate_limits(&[("seven_day", 0, 1_000)]))
            .await;
        assert_eq!(
            windows_of(&registry, Some(甲)),
            vec![("seven_day".to_string(), 0, 1_000)],
            "[{}] リセットで下がった値が捨てられている（週の使用率が100%のまま固まる）",
            backend.name
        );

        // そのあとの使い増しも、そのまま追いかける
        registry
            .apply(&甲から, rate_limits(&[("seven_day", 3, 1_000)]))
            .await;
        assert_eq!(
            windows_of(&registry, Some(甲)),
            vec![("seven_day".to_string(), 3, 1_000)],
            "[{}] リセット後の報告を採っていない",
            backend.name
        );

        backend.finish().await;
    }
}

/// **5時間の窓も同じ決まりで扱う。** リセットは全部の上限に効くので、5時間の行も同じ形で
/// 固まりうる。**2本を同じ報告に載せ、片方だけが下がる**形で、窓ごとに採られることを見る。
#[tokio::test]
async fn 窓ごとに後勝ちで採る() {
    for backend in common::backends("rl_last_wins_per_window").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let 甲 = protocol::AgentId::new();
        let 甲から = ReportOrigin {
            agent_id: Some(甲),
            ..local()
        };

        registry
            .apply(
                &甲から,
                rate_limits(&[("five_hour", 100, 1_000), ("seven_day", 87, 5_000)]),
            )
            .await;
        registry
            .apply(
                &甲から,
                rate_limits(&[("five_hour", 2, 1_000), ("seven_day", 88, 5_000)]),
            )
            .await;

        assert_eq!(
            windows_of(&registry, Some(甲)),
            vec![
                ("five_hour".to_string(), 2, 1_000),
                ("seven_day".to_string(), 88, 5_000),
            ],
            "[{}] 窓ごとに後から届いた値を採っていない",
            backend.name
        );

        backend.finish().await;
    }
}

/// **`resets_at` が新しければ採る。古ければ捨てる**（`RateLimitWindow::resets_at` の doc）。
///
/// # 使用率を同じにして `resets_at` だけ動かす
///
/// **`resets_at` を鍵から抜いた実装でも、使用率が動けば通ってしまう。** だから
/// **使用率を据え置いて時刻だけ変える**——切替を見ているかどうかがこれで分かれる。
///
/// 窓が切り替われば使用率は当然下がるので、**「大きいほうを採る」より `resets_at` が
/// 先に効く**ことも、ここで一緒に確かめている（41 → 新しい窓の 3 へ下がる）。
#[tokio::test]
async fn 窓が切り替わったら使用率が下がっても採る() {
    for backend in common::backends("rl_window_switch").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let 甲 = protocol::AgentId::new();
        let 甲から = ReportOrigin {
            agent_id: Some(甲),
            ..local()
        };

        registry
            .apply(&甲から, rate_limits(&[("five_hour", 41, 1_000)]))
            .await;

        // **使用率は同じで、時刻だけ古い** → 捨てる
        registry
            .apply(&甲から, rate_limits(&[("five_hour", 41, 500)]))
            .await;
        assert_eq!(
            windows_of(&registry, Some(甲)),
            vec![("five_hour".to_string(), 41, 1_000)],
            "[{}] 古い `resets_at` の報告を採っている",
            backend.name
        );

        // **窓が切り替わった** → 使用率が下がっても採る
        registry
            .apply(&甲から, rate_limits(&[("five_hour", 3, 2_000)]))
            .await;
        assert_eq!(
            windows_of(&registry, Some(甲)),
            vec![("five_hour".to_string(), 3, 2_000)],
            "[{}] 窓の切替を採り落としている（`resets_at` が鍵に入っていない）",
            backend.name
        );

        backend.finish().await;
    }
}

/// **別のアカウントへログインし直したら、前のアカウントの数字を残さない**
/// （2026-09-14 申告の修正）。
///
/// # なぜ壊れていたのか
///
/// 合流（`merge_rate_limits`）は「**リセット時刻は前へ戻らない**」を頼りに、遅れて
/// 届いた報告を捨てている。同じ PC で N 本のセッションが同じ値を報告するので、この
/// 関門が無いと数字が跳ね回る——**1つのログインの中では正しい**。
///
/// **破れるのはログインが変わったときだけ。** 新しいアカウントの窓は前のアカウントより
/// **手前で戻る**ことがあり（使い始めたばかりなら当然そうなる）、合流はそれを
/// 「遅れて届いたもの」と読んで捨てる。**画面には前のアカウントの数字が残り続ける。**
///
/// 値だけを見ても切り替えと遅延は見分けられないので、**誰の上限かを添えて**判別する。
#[tokio::test]
async fn 別のログインへ切り替わったら使用上限を入れ替える() {
    for backend in common::backends("rl_login_switch").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        // 前のアカウント。7日窓をだいぶ使っている
        registry
            .apply(
                &local(),
                rate_limits_as("1111aaaa1111aaaa", &[("seven_day", 56, 2_000)]),
            )
            .await;

        // **別のアカウントへログインし直した。** 使い始めたばかりなので、
        // 戻り時刻は前のアカウントより手前になる
        registry
            .apply(
                &local(),
                rate_limits_as("2222bbbb2222bbbb", &[("seven_day", 3, 1_000)]),
            )
            .await;

        assert_eq!(
            windows_of(&registry, None),
            vec![("seven_day".to_string(), 3, 1_000)],
            "[{}] 前のアカウントの数字が残っている（合流が切り替えを遅延と読んでいる）",
            backend.name
        );

        backend.finish().await;
    }
}

/// **同じログインの中では、古い窓の報告で数字を戻さない。**
///
/// 切り替えを入れ替えにしたことで、**合流そのものを壊していないか**を見る。ここが
/// 緩むと、遅れて届いた前の窓の報告で数字が戻る（`resets_at` が古いものを捨てる腕）。
#[tokio::test]
async fn 同じログインでも古い窓の報告では数字は戻らない() {
    for backend in common::backends("rl_same_login").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        let 同じ = "1111aaaa1111aaaa";

        // 腕1：手元より**新しい**窓はそのまま採る
        registry
            .apply(&local(), rate_limits_as(同じ, &[("five_hour", 41, 1_000)]))
            .await;
        registry
            .apply(&local(), rate_limits_as(同じ, &[("five_hour", 4, 2_000)]))
            .await;
        assert_eq!(
            windows_of(&registry, None),
            vec![("five_hour".to_string(), 4, 2_000)],
            "[{}] 窓が切り替わったのに採られていない",
            backend.name
        );

        // 腕2：**同じ**窓なら、後から届いた報告を採る（2026-11-30 に「大きいほうを採る」から
        // 変えた。リセットで下がった値を捨てて固まったため）
        registry
            .apply(&local(), rate_limits_as(同じ, &[("five_hour", 2, 2_000)]))
            .await;
        assert_eq!(
            windows_of(&registry, None),
            vec![("five_hour".to_string(), 2, 2_000)],
            "[{}] 同じ窓の後から届いた値を採っていない",
            backend.name
        );

        // 腕3：手元より**古い**窓は捨てる
        registry
            .apply(&local(), rate_limits_as(同じ, &[("five_hour", 99, 1_000)]))
            .await;
        assert_eq!(
            windows_of(&registry, None),
            vec![("five_hour".to_string(), 2, 2_000)],
            "[{}] 遅れて届いた古い窓が採られている",
            backend.name
        );

        backend.finish().await;
    }
}

/// **指紋が読めない報告は「切り替わった」ではない。**
///
/// 読めない環境（ログインしていない・API キー・欄を持たない古い PC）では `None` が
/// **3秒ごとに**届く。これを切り替えと読むと合流が丸ごと効かなくなり、数字が跳ね回る。
#[tokio::test]
async fn 指紋が読めない報告では入れ替えない() {
    for backend in common::backends("rl_login_unknown").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        registry
            .apply(
                &local(),
                rate_limits_as("1111aaaa1111aaaa", &[("five_hour", 41, 2_000)]),
            )
            .await;

        // 指紋を持たない便（`login` が無い）。**入れ替えず、合流する**
        registry
            .apply(&local(), rate_limits(&[("five_hour", 4, 1_000)]))
            .await;
        assert_eq!(
            windows_of(&registry, None),
            vec![("five_hour".to_string(), 41, 2_000)],
            "[{}] 読めなかっただけの報告で入れ替えている",
            backend.name
        );

        // **知らなかった相手を初めて知ったときも、切り替えではない。**
        // 版を上げた直後の古い PC がこの形になる
        registry
            .apply(
                &local(),
                rate_limits_as("1111aaaa1111aaaa", &[("five_hour", 4, 1_000)]),
            )
            .await;
        assert_eq!(
            windows_of(&registry, None),
            vec![("five_hour".to_string(), 41, 2_000)],
            "[{}] 指紋を初めて受け取っただけで入れ替えている",
            backend.name
        );

        backend.finish().await;
    }
}

/// **同じ表示形なら配らない**（サーバ側の関門。status設計「手当ては2つ」）。
///
/// # 材料が同じで順が変わらないと、2回目が配られても気づけない
///
/// 値を見るだけでは「2回目も同じ値が入っている」ことしか分からない。**配信の回数を
/// 数える**ことで、余計な便が飛んでいないかが分かる。
///
/// # なぜサーバ側にも関門が要るのか
///
/// 送る側の関門は**セッションごとにしか効かない**（`SessionRegistry::rate_limits` の doc）。
/// **別のセッションから同じ値が届くと、そちらの関門は「初めて見た値」として通す**ので、
/// セッションを N 本走らせていれば同じ値が N 回ここへ来る。
#[tokio::test]
async fn 同じ使用上限は二度配らない() {
    for backend in common::backends("rl_quantize").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let 甲 = protocol::AgentId::new();
        let 甲から = ReportOrigin {
            agent_id: Some(甲),
            ..local()
        };
        let mut events = registry.subscribe_events();

        registry
            .apply(&甲から, rate_limits(&[("five_hour", 41, 1_000)]))
            .await;
        // 1回目は配られる
        let first =
            tokio::time::timeout(std::time::Duration::from_millis(200), events.recv()).await;
        assert!(
            first.is_ok(),
            "[{}] 1回目が配られていない（腕が届いていない）",
            backend.name
        );

        // **同じ値を、別のセッションのつもりでもう2回。** どちらも配ってはいけない
        for _ in 0..2 {
            registry
                .apply(&甲から, rate_limits(&[("five_hour", 41, 1_000)]))
                .await;
        }
        let leaked =
            tokio::time::timeout(std::time::Duration::from_millis(200), events.recv()).await;
        assert!(
            leaked.is_err(),
            "[{}] 同じ表示形が配り直されている（セッションの本数だけ配信が増える）: {:?}",
            backend.name,
            leaked.map(|event| event.map(|e| e.message))
        );

        backend.finish().await;
    }
}

/// **使用上限は記録（DB）の行を書き換えない**（status設計「保管」）。
///
/// # 「列が無いこと」ではなく「行が動かないこと」を見る
///
/// 列の有無を見ると、**別の経路で書いていても通る**。`軽い便は記録の行を書き換えない`
/// と同じ形で、**行そのものを前後で比べる。**
///
/// 保存すると**繋がっていない PC の古い数字が残る**——コンテキスト残量が「空の
/// セッションに前回の使用率」を避けているのと同じ理由だが、**誰の実態と食い違うかが違う。**
#[tokio::test]
async fn 使用上限と費用は記録の行を書き換えない() {
    use sea_orm::EntityTrait;

    for backend in common::backends("rl_no_write").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let card_id = CardId::new();
        registry.apply(&local(), upsert(card_id)).await;

        let 前 = server_core::db::entity::sessions::Entity::find_by_id(card_id.0)
            .one(&backend.db)
            .await
            .expect("行を読めること")
            .expect("カード行が在ること");

        // **値が動く形で3回ずつ**（関門を通る）
        for (i, 割合) in [10u8, 20, 30].into_iter().enumerate() {
            registry
                .apply(
                    &local(),
                    rate_limits(&[("five_hour", 割合, 1_000 + i as i64)]),
                )
                .await;
            registry
                .apply(&local(), session_cost(card_id, 100 * (i as i64 + 1)))
                .await;
        }

        let あと = server_core::db::entity::sessions::Entity::find_by_id(card_id.0)
            .one(&backend.db)
            .await
            .expect("行を読めること")
            .expect("カード行が在ること");

        assert_eq!(
            前, あと,
            "[{}] 使用上限か費用で記録の行が書き換わっている（DB を触らない決定が破れている）",
            backend.name
        );

        backend.finish().await;
    }
}

/// **費用はカードの記録に入り、配られること。**
///
/// 使用上限と違って**カードに属する**ので、置き場所も宛先もカード側である
/// （`SessionCost` の doc「出す場所が違う」）。
#[tokio::test]
async fn 費用はカードの記録に入る() {
    for backend in common::backends("cost_apply").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let card_id = CardId::new();
        registry.apply(&local(), upsert(card_id)).await;

        // **途中で見えていることを挟む**（助っ人 `meta()` は `cost: None` を入れるので、
        // `None` だけを確かめると実装が値を1度も扱わなくても通る）
        registry.apply(&local(), session_cost(card_id, 6_477)).await;
        assert_eq!(
            registry.list(server_core::db::LOCAL_ACCOUNT_ID)[0]
                .cost
                .map(|cost| cost.total_cost_cents),
            Some(6_477),
            "[{}] 費用がカードの記録に入っていない",
            backend.name
        );

        backend.finish().await;
    }
}

/// **他インスタンスから来た便も、手元の保管へ入れること**（`adopt` の明示の腕）。
///
/// # 素通しにすると、サーバを2台以上並べたときだけ欠ける
///
/// バスから来た便を配るだけにすると、**PC を抱えていないインスタンスに繋いだ
/// ブラウザ**が REST で空を受け取る。1台構成では差が出ないので、**保管に入った
/// ことを直に見る。**
#[tokio::test]
async fn バスから来た使用上限も手元の保管へ入る() {
    for backend in common::backends("rl_adopt").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let 甲 = protocol::AgentId::new();

        let ServerMessage::RateLimits { limits, .. } = rate_limits(&[("seven_day", 63, 3_000)])
        else {
            unreachable!("使用上限の便であること")
        };
        registry
            .adopt(
                server_core::db::LOCAL_ACCOUNT_ID,
                ServerMessage::RateLimits {
                    // **バス経由では `apply` が既に詰めてあるので、こちらは便の値を使う**
                    login: None,
                    agent_id: Some(甲),
                    limits,
                },
            )
            .await;

        assert_eq!(
            windows_of(&registry, Some(甲)),
            vec![("seven_day".to_string(), 63, 3_000)],
            "[{}] バスから来た使用上限が手元の保管へ入っていない（2台構成で欠ける）",
            backend.name
        );

        backend.finish().await;
    }
}

fn 起こし直しの知らせ(
    card_id: CardId,
    message: &str,
    busy: Option<bool>,
    ops: &[protocol::ws::OpId],
) -> ServerMessage {
    ServerMessage::Error {
        card_id: Some(card_id),
        message: message.to_string(),
        kind: ErrorKind::Revive,
        busy,
        withdrawn: None,
        ops: ops.to_vec(),
    }
}

#[tokio::test]
async fn 起こし直しの終わった断りは配った後も記録から引ける() {
    // 実装レビュー Astra 4・第6回 Astra 3。配信を取りこぼした待ち手（枝分かれ）が、配られた
    // はずの断りを引き直すための口。**手元の報告（`apply`）も、他インスタンスからの便（`adopt`）
    // も残す**。引くのは頼みの番号で——他の頼みへの断りは、いつ取り込まれても返さない
    use protocol::ws::OpId;
    for backend in common::backends("revive-refusal").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let account = server_core::db::LOCAL_ACCOUNT_ID;
        let card_id = CardId::new();
        let 頼み = OpId::new();
        registry.apply(&local(), upsert(card_id)).await;

        // 別の頼みへの断り（前に押した人のもの）は返さない
        registry
            .apply(
                &local(),
                起こし直しの知らせ(card_id, "前の断り", Some(false), &[OpId::new()]),
            )
            .await;
        assert_eq!(
            registry.revive_refusal_for(account, card_id, 頼み),
            None,
            "[{}] 別の頼みへの断りを拾っている",
            backend.name
        );

        // 競合と判別できない知らせ・番号の無い知らせは残さない
        registry
            .apply(
                &local(),
                起こし直しの知らせ(card_id, "競合", Some(true), &[頼み]),
            )
            .await;
        registry
            .apply(
                &local(),
                起こし直しの知らせ(card_id, "古い PC", None, &[頼み]),
            )
            .await;
        registry
            .apply(
                &local(),
                起こし直しの知らせ(card_id, "番号の無い断り", Some(false), &[]),
            )
            .await;
        assert_eq!(
            registry.revive_refusal_for(account, card_id, 頼み),
            None,
            "[{}] 終わった断りでないもの・番号の無いものを残している",
            backend.name
        );

        registry
            .apply(
                &local(),
                起こし直しの知らせ(
                    card_id,
                    "メモリが足りない",
                    Some(false),
                    &[OpId::new(), 頼み],
                ),
            )
            .await;
        // **後から別の頼みの断りが来ても上書きしない**（以前は1枚1件で、遅れた断りが消していた）
        registry
            .apply(
                &local(),
                起こし直しの知らせ(card_id, "後の断り", Some(false), &[OpId::new()]),
            )
            .await;
        assert_eq!(
            registry
                .revive_refusal_for(account, card_id, 頼み)
                .as_deref(),
            Some("メモリが足りない"),
            "[{}] ★配った断りが記録に残っていない（束ねられた番号でも引けること）",
            backend.name
        );
        assert_eq!(
            registry.revive_refusal_for(account, CardId::new(), 頼み),
            None,
            "[{}] 他のカードの断りとして返している",
            backend.name
        );

        // 他インスタンスから回ってきた断りも残す（ブラウザ→A・PC→B の配置）
        let 跨ぎの頼み = OpId::new();
        registry
            .adopt(
                account,
                起こし直しの知らせ(card_id, "跨いできた断り", Some(false), &[跨ぎの頼み]),
            )
            .await;
        assert_eq!(
            registry
                .revive_refusal_for(account, card_id, 跨ぎの頼み)
                .as_deref(),
            Some("跨いできた断り"),
            "[{}] ★連絡係から来た断りが記録に残っていない",
            backend.name
        );

        backend.finish().await;
    }
}

/// 外したと記録へ書けなくする（`archived` を立てる更新だけを断る）。**報告の更新は通る**——
/// `write_session` の更新列に `archived` は無いので、この仕掛けには掛からない。
async fn 外すのを断らせる(backend: &common::Backend) {
    use sea_orm::ConnectionTrait as _;
    let statements: &[&str] = if backend.name == "sqlite" {
        &[
            "CREATE TRIGGER refuse_archive BEFORE UPDATE OF archived ON sessions \
           WHEN NEW.archived BEGIN SELECT RAISE(ABORT, 'test: archive refused'); END",
        ]
    } else {
        &[
            "CREATE FUNCTION refuse_archive() RETURNS trigger LANGUAGE plpgsql AS \
             $$ BEGIN RAISE EXCEPTION 'test: archive refused'; END $$",
            "CREATE TRIGGER refuse_archive BEFORE UPDATE OF archived ON sessions \
             FOR EACH ROW WHEN (NEW.archived) EXECUTE FUNCTION refuse_archive()",
        ]
    };
    for statement in statements {
        backend
            .db
            .execute_unprepared(statement)
            .await
            .unwrap_or_else(|err| panic!("[{}] 仕掛けを張れること: {err}", backend.name));
    }
}

async fn 外すのを断らせない(backend: &common::Backend) {
    use sea_orm::ConnectionTrait as _;
    let statement = if backend.name == "sqlite" {
        "DROP TRIGGER refuse_archive"
    } else {
        "DROP TRIGGER refuse_archive ON sessions"
    };
    backend
        .db
        .execute_unprepared(statement)
        .await
        .unwrap_or_else(|err| panic!("[{}] 仕掛けを外せること: {err}", backend.name));
}

#[tokio::test]
async fn 外した報告の取り込み直しと行き違った更新は外したカードを一覧へ戻さない() {
    // 実装レビュー第5回 Astra 1。外した報告を記録へ書けず、取り込み直しが待っている間に、遅れて
    // 届いた更新が入ってくる。「更新が止まっている → 取り込み直しが外し終える → 更新が再開」の順を
    // 止める口で固定する。止める所は2つ——記録を取る前（更新が記録を作り直す）と、配る前（外した
    // 知らせの後に更新の知らせが届く）
    use sea_orm::EntityTrait;
    use server_core::registry::更新の止め所;
    for 止め所 in [更新の止め所::記録を取る前, 更新の止め所::配る前] {
        for backend in common::backends("removal-retry-race").await {
            let registry =
                SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                    .await
                    .expect("記録層を立てられること");
            let 名札 = format!("{} / {止め所:?}", backend.name);
            // 取り込み直しは急かす口でだけ進める（時計に頼らない）
            registry.外した報告の取り込み直しの間隔(
                std::time::Duration::from_secs(3_600),
            );
            let card_id = CardId::new();
            assert!(registry.apply(&local(), upsert(card_id)).await);

            外すのを断らせる(&backend).await;
            assert!(
                !registry
                    .apply(&local(), ServerMessage::SessionRemoved { card_id })
                    .await,
                "[{名札}] 外したと書けないこと"
            );
            assert!(
                registry.get(card_id).is_some(),
                "[{名札}] 書けないうちは残る"
            );
            外すのを断らせない(&backend).await;

            let mut events = registry.subscribe_events();
            let mut 止めた = registry.更新を止める(止め所);
            let 更新 = tokio::spawn({
                let registry = std::sync::Arc::clone(&registry);
                async move { registry.apply(&local(), upsert(card_id)).await }
            });
            止めた.止まるまで待つ().await;

            // 更新が止まっている間に、取り込み直しが外し終える
            let 外れた = tokio::time::timeout(std::time::Duration::from_secs(10), async {
                loop {
                    registry.外した報告の取り込み直しを急かす();
                    if let Ok(Ok(event)) =
                        tokio::time::timeout(std::time::Duration::from_millis(200), events.recv())
                            .await
                        && matches!(
                            event.message,
                            ServerMessage::SessionRemoved { card_id: id } if id == card_id
                        )
                    {
                        return;
                    }
                }
            })
            .await;
            assert!(外れた.is_ok(), "[{名札}] 取り込み直しが外し終えること");

            止めた.進める();
            assert!(
                更新.await.expect("落ちないこと"),
                "[{名札}] 更新には ack を返す（二度と書けないものを再送させない）"
            );
            assert!(
                registry.get(card_id).is_none(),
                "[{名札}] ★外したカードの記録を、行き違った更新が作り直している"
            );
            // 上の待ちは外した知らせを受け取って抜けたので、そこから数え始める
            let mut 最後 = Some("外した");
            while let Ok(event) = events.try_recv() {
                match event.message {
                    ServerMessage::SessionUpsert { session } if session.card_id == card_id => {
                        最後 = Some("更新");
                    }
                    ServerMessage::SessionRemoved { card_id: id } if id == card_id => {
                        最後 = Some("外した");
                    }
                    _ => {}
                }
            }
            assert_eq!(
                最後,
                Some("外した"),
                "[{名札}] ★最後に配られたのが外した知らせではない（ブラウザの一覧に戻る）"
            );
            let row = server_core::db::entity::sessions::Entity::find_by_id(card_id.0)
                .one(&backend.db)
                .await
                .expect("引けること")
                .expect("行は消さない");
            assert!(row.archived, "[{名札}] DB で外れていること");

            backend.finish().await;
        }
    }
}

/// 配られた知らせを全部取る（待たない）。
fn 配られたもの(
    events: &mut tokio::sync::broadcast::Receiver<server_core::registry::AccountEvent>,
) -> Vec<ServerMessage> {
    let mut seen = Vec::new();
    while let Ok(event) = events.try_recv() {
        seen.push(event.message);
    }
    seen
}

#[tokio::test]
async fn 終了の答えは記録と合わせて合否にし番号を添えて配る() {
    // 実装レビュー第6回 Astra 1。PC は「何をしたか」だけを言い、合否はここで決める。以前は
    // CLI が接続直後の写しで「止めるものが無かった」を見分け、**届かなかった頼みの断りまで成功に
    // 変えていた**。成功は記録のいまの状態に番号を添えた `Status`、失敗は番号付きの断り
    use protocol::{a2s::KillOutcome, ws::OpId};
    for backend in common::backends("kill-answer").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let 動いている = CardId::new();
        let 寝ている = CardId::new();
        registry.apply(&local(), upsert(動いている)).await;
        let mut 寝た姿 = meta(寝ている);
        寝た姿.status = SessionStatus::Ended { ok: true };
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(寝た姿),
                },
            )
            .await;
        let mut events = registry.subscribe_events();

        let 成功 = |card_id: CardId, op: OpId, seen: &[ServerMessage]| {
            matches!(
                seen,
                [ServerMessage::Status { card_id: got, op: Some(got_op), .. }]
                    if *got == card_id && *got_op == op
            )
        };
        let 失敗 = |card_id: CardId, op: OpId, seen: &[ServerMessage]| {
            matches!(
                seen,
                [ServerMessage::Error { card_id: Some(got), kind: ErrorKind::Kill, ops, .. }]
                    if *got == card_id && ops == &vec![op]
            )
        };

        // 止めた・取り下げた・既に終わっていた：記録の状態を問わず成功
        for outcome in [
            KillOutcome::Stopped,
            KillOutcome::Withdrew,
            KillOutcome::AlreadyEnded,
        ] {
            let op = OpId::new();
            registry.answer_kill(&local(), 動いている, op, outcome);
            let seen = 配られたもの(&mut events);
            assert!(
                成功(動いている, op, &seen),
                "[{}] ★{outcome:?} を成功として番号付きで配っていない: {seen:?}",
                backend.name
            );
        }

        // 何も無かった：記録が終わっていれば成功（前回の起動が残した抜け殻）
        let op = OpId::new();
        registry.answer_kill(&local(), 寝ている, op, KillOutcome::Nothing);
        let seen = 配られたもの(&mut events);
        assert!(
            成功(寝ている, op, &seen),
            "[{}] ★止めるものが無かっただけの抜け殻を成功にしていない: {seen:?}",
            backend.name
        );
        // 記録の上では動いているのに PC に何も無い：失敗（食い違い）
        let op = OpId::new();
        registry.answer_kill(&local(), 動いている, op, KillOutcome::Nothing);
        let seen = 配られたもの(&mut events);
        assert!(
            失敗(動いている, op, &seen),
            "[{}] ★記録の上で動いているカードに何も無いのを成功にしている: {seen:?}",
            backend.name
        );
        // 知らない綴り：成功とは読まない
        let op = OpId::new();
        registry.answer_kill(&local(), 寝ている, op, KillOutcome::Unknown);
        let seen = 配られたもの(&mut events);
        assert!(
            失敗(寝ている, op, &seen),
            "[{}] ★知らない答えを成功にしている: {seen:?}",
            backend.name
        );
        // 記録が無い（外した）：状態を添えられないので失敗
        let 外した = CardId::new();
        let op = OpId::new();
        registry.answer_kill(&local(), 外した, op, KillOutcome::Stopped);
        let seen = 配られたもの(&mut events);
        assert!(
            失敗(外した, op, &seen),
            "[{}] ★記録の無いカードの答えを黙って捨てている: {seen:?}",
            backend.name
        );

        // **答えは記録を書き換えない**（値は記録のいまの姿。跨いで届いた答えも同じ）
        let op = OpId::new();
        registry
            .adopt(
                server_core::db::LOCAL_ACCOUNT_ID,
                ServerMessage::Status {
                    card_id: 寝ている,
                    status: SessionStatus::Working,
                    subagent_active: 0,
                    last_activity_at: 1,
                    op: Some(op),
                },
            )
            .await;
        let seen = 配られたもの(&mut events);
        assert!(
            成功(寝ている, op, &seen),
            "[{}] ★跨いで届いた答えの番号を落としている: {seen:?}",
            backend.name
        );
        assert!(
            matches!(
                registry
                    .get(寝ている)
                    .expect("記録があること")
                    .meta()
                    .status,
                SessionStatus::Ended { .. }
            ),
            "[{}] ★答えの便で記録の状態を書き換えている",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 別のサーバで外したカードは手元に古い記録があっても書かず配り直さず外した知らせで締める() {
    // 実装レビュー第9回 Astra 2。外した知らせを購読していなかったサーバには古い記録が残る。以前は
    // 「手元に記録がある」ので DB を見ず、PC の報告（`apply`）も他のサーバから回ってきた姿
    // （`adopt`）も、そのまま外した行へ書き、一覧へ配り直した。DB が外したと言ったら、書かずに
    // 古い記録を外し、外した知らせで締める
    use sea_orm::EntityTrait as _;
    for backend in common::backends("stale-record").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let account = server_core::db::LOCAL_ACCOUNT_ID;
        let (この_pc, 跨ぎ) = (CardId::new(), CardId::new());
        for card_id in [この_pc, 跨ぎ] {
            registry.apply(&local(), upsert(card_id)).await;
        }
        // 別のサーバで外す（このサーバは外した知らせを受けない）
        let よそのサーバ =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        for card_id in [この_pc, 跨ぎ] {
            よそのサーバ
                .archive_owned(account, card_id)
                .await
                .expect("外せること");
            assert!(
                registry.get(card_id).is_some(),
                "[{}] 古い記録が残っていない（形を作れていない）",
                backend.name
            );
        }
        let mut events = registry.subscribe_events();
        let mut 終わった姿 = meta(この_pc);
        終わった姿.status = SessionStatus::Ended { ok: true };
        registry
            .apply(
                &local(),
                ServerMessage::SessionUpsert {
                    session: Box::new(終わった姿),
                },
            )
            .await;
        registry.adopt(account, upsert(跨ぎ)).await;

        let seen = 配られたもの(&mut events);
        for (what, card_id) in [("この PC の報告", この_pc), ("跨いで届いた姿", 跨ぎ)]
        {
            let 最後 = seen.iter().rev().find_map(|message| match message {
                ServerMessage::SessionUpsert { session } if session.card_id == card_id => {
                    Some("SessionUpsert")
                }
                ServerMessage::SessionRemoved { card_id: got } if *got == card_id => {
                    Some("SessionRemoved")
                }
                _ => None,
            });
            assert_eq!(
                最後,
                Some("SessionRemoved"),
                "[{}] ★{what}：別のサーバで外したカードを、外した知らせで締めていない: {seen:?}",
                backend.name
            );
            assert!(
                !seen.iter().any(|message| matches!(
                    message,
                    ServerMessage::SessionUpsert { session } if session.card_id == card_id
                )),
                "[{}] ★{what}：別のサーバで外したカードを一覧へ配り直している",
                backend.name
            );
            assert!(
                registry.get(card_id).is_none(),
                "[{}] {what}：古い記録が残っている",
                backend.name
            );
        }
        let row = server_core::db::entity::sessions::Entity::find_by_id(この_pc.0)
            .one(&backend.db)
            .await
            .expect("引けること")
            .expect("行は消さない");
        assert!(row.archived, "[{}] 外した印が戻っている", backend.name);
        assert_eq!(
            row.status,
            serde_json::to_value(SessionStatus::Working).expect("書けること"),
            "[{}] ★外した行へ、後から届いた報告を書いている",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 多くの番号を運ぶ断りを控えても本体は1つを分け合う() {
    // 実装レビュー第10回 Astra 2。断り1件は束ねた頼みの番号を全部運ぶ。控えは番号ごとに答えを
    // 持つので、本体を番号ごとに写すと束の大きさの2乗で育っていた（番号 200 個なら 40,000 個ぶん）
    use protocol::ws::OpId;
    for backend in common::backends("op-answer-shared").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let account = server_core::db::LOCAL_ACCOUNT_ID;
        let card_id = CardId::new();
        registry.apply(&local(), upsert(card_id)).await;
        let ops: Vec<OpId> = (0..200).map(|_| OpId::new()).collect();
        for op in &ops {
            registry.accept_op(account, card_id, *op);
        }
        registry
            .apply(
                &local(),
                ServerMessage::Error {
                    card_id: Some(card_id),
                    message: "起こし直せませんでした".to_string(),
                    kind: ErrorKind::Revive,
                    busy: Some(false),
                    withdrawn: None,
                    ops: ops.clone(),
                },
            )
            .await;
        assert_eq!(
            registry.控えの答えが持つ番号の数(),
            ops.len(),
            "[{}] ★答えの本体を番号ごとに写している",
            backend.name
        );
        for op in [ops[0], ops[199]] {
            assert!(
                matches!(
                    registry.op_answer(account, op),
                    Some(ServerMessage::Error { ops: got, .. }) if got.len() == 200
                ),
                "[{}] 分け合った本体から、番号で引けること",
                backend.name
            );
        }

        backend.finish().await;
    }
}

#[tokio::test]
async fn 受け付けた頼みの答えは配る前に控え配信が溢れても外した後でも番号で引き直せる() {
    // 実装レビュー第7回 Astra 4。番号付きの答えは1回しか出ないのに、ふだんの知らせと同じ配信
    // （溢れたら古いものを捨てる）へ流すだけだった。捨てられると後の知らせには番号が無く、
    // **止まっていても CLI は時間切れになった**。配る前に控え、取りこぼした接続が番号で引き直す。
    // 控えはカードの記録と別なので、外した後でも引ける（Astra 3 と同じ切り離し）
    use protocol::{a2s::KillOutcome, ws::OpId};
    for backend in common::backends("op-answer-ledger").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let account = server_core::db::LOCAL_ACCOUNT_ID;
        let card_id = CardId::new();
        registry.apply(&local(), upsert(card_id)).await;
        let (受け付けた, 受け付けていない) = (OpId::new(), OpId::new());
        registry.accept_op(account, card_id, 受け付けた);
        let mut 遅い受け手 = registry.subscribe_events();

        registry.answer_kill(&local(), card_id, 受け付けた, KillOutcome::Stopped);
        registry.answer_kill(&local(), card_id, 受け付けていない, KillOutcome::Stopped);
        // 配信をわざと溢れさせる（深さ 256 を超える軽い便）
        for i in 0..600u32 {
            registry
                .apply(&local(), context_usage(card_id, Some((i % 100) as u8)))
                .await;
        }
        assert!(
            matches!(
                遅い受け手.try_recv(),
                Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_))
            ),
            "[{}] 配信が溢れていない（形を作れていない）",
            backend.name
        );
        assert!(
            !配られたもの(&mut 遅い受け手)
                .iter()
                .any(|message| matches!(message, ServerMessage::Status { op: Some(_), .. })),
            "[{}] 答えが配信に残っている（取りこぼした形になっていない）",
            backend.name
        );

        assert!(
            matches!(
                registry.op_answer(account, 受け付けた),
                Some(ServerMessage::Status { card_id: got, op: Some(got_op), .. })
                    if got == card_id && got_op == 受け付けた
            ),
            "[{}] ★配信を取りこぼした答えを、番号で引き直せない",
            backend.name
        );
        assert!(
            registry.op_answer(account, 受け付けていない).is_none(),
            "[{}] 受け付けていない頼みの答えまで控えている",
            backend.name
        );
        assert!(
            registry
                .op_answer(uuid::Uuid::new_v4(), 受け付けた)
                .is_none(),
            "[{}] 他のアカウントに、頼みの答えを引かせている",
            backend.name
        );

        registry
            .archive_owned(account, card_id)
            .await
            .expect("外せること");
        assert!(
            registry.op_answer(account, 受け付けた).is_some(),
            "[{}] ★カードを外すと、受け付けた頼みの答えを引き直せなくなる",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 外した後に跨いで届いた答えは受け付けた頼みなら配り持ち主の違う答えは配らない() {
    // 実装レビュー第7回 Astra 3。他のインスタンスから回ってきた番号付きの状態は、カードの記録が
    // 手元にあることを持ち主の確かめにしていたので、外すのが先に済むと捨てていた。**持ち主の
    // 確かめは保つ**——受け付けた頼みの控えと、アカウント・カードが合うものだけを配る
    use protocol::ws::OpId;
    for backend in common::backends("op-answer-adopt").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let account = server_core::db::LOCAL_ACCOUNT_ID;
        let card_id = CardId::new();
        registry.apply(&local(), upsert(card_id)).await;
        let op = OpId::new();
        registry.accept_op(account, card_id, op);
        registry
            .archive_owned(account, card_id)
            .await
            .expect("外せること");
        let mut events = registry.subscribe_events();
        let 完了 = |card_id: CardId, op: OpId| ServerMessage::Status {
            card_id,
            status: SessionStatus::Ended { ok: true },
            subagent_active: 0,
            last_activity_at: 1,
            op: Some(op),
        };

        // 持ち主の違う答え：他のアカウント・受け付けていない番号・別のカード
        registry
            .adopt(uuid::Uuid::new_v4(), 完了(card_id, op))
            .await;
        registry.adopt(account, 完了(card_id, OpId::new())).await;
        registry.adopt(account, 完了(CardId::new(), op)).await;
        let seen = 配られたもの(&mut events);
        assert!(
            seen.is_empty(),
            "[{}] ★受け付けていない頼み・他人の頼みの答えを配っている: {seen:?}",
            backend.name
        );

        registry.adopt(account, 完了(card_id, op)).await;
        let seen = 配られたもの(&mut events);
        assert!(
            matches!(
                seen.as_slice(),
                [ServerMessage::Status { card_id: got, op: Some(got_op), .. }]
                    if *got == card_id && *got_op == op
            ),
            "[{}] ★外した後に跨いで届いた、受け付けた頼みの答えを捨てている: {seen:?}",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 起こし直しの成功の答えは記録の状態に番号を添えて配り記録が無ければ番号付きで断る() {
    // 実装レビュー第6回（`session revive` の待ち）。PC は起こせたことだけを言い、ここで記録の
    // いまの状態に番号を添えて配る（終了の答えと同じ形）。答えが届く前に外されたら、黙って捨てず
    // 番号付きの断りにする——捨てると CLI は上限まで待つ
    use protocol::ws::OpId;
    for backend in common::backends("revive-answer").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");
        let card_id = CardId::new();
        registry.apply(&local(), upsert(card_id)).await;
        let mut events = registry.subscribe_events();

        let op = OpId::new();
        registry.answer_revive(&local(), card_id, op);
        let seen = 配られたもの(&mut events);
        assert!(
            matches!(
                seen.as_slice(),
                [ServerMessage::Status { card_id: got, op: Some(got_op), status: SessionStatus::Working, .. }]
                    if *got == card_id && *got_op == op
            ),
            "[{}] ★起こし直しの答えを番号付きで配っていない: {seen:?}",
            backend.name
        );

        let 外した = CardId::new();
        let op = OpId::new();
        registry.answer_revive(&local(), 外した, op);
        let seen = 配られたもの(&mut events);
        assert!(
            matches!(
                seen.as_slice(),
                [ServerMessage::Error { card_id: Some(got), ops, .. }]
                    if *got == 外した && ops == &vec![op]
            ),
            "[{}] ★記録の無いカードへの答えを黙って捨てている: {seen:?}",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 同じ段階の自己修復の知らせは短い間に積み直さない() {
    // カードごとに違う版の集計が交互に届くと、文が少しずつ違って「直前と同じ」を
    // すり抜ける。記録側でも同じ段階は畳む（2026-12-02）。
    for backend in common::backends("notice-selfheal-dedupe").await {
        let registry =
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        for version in ["2.1.332", "2.1.334", "2.1.332"] {
            registry
                .apply(
                    &local(),
                    ServerMessage::Selfheal {
                        phase: SelfhealPhase::Cooldown,
                        detail: Some(format!(
                            "知らない Claude Code の版を見つけました: {version}。\
                             直前の修復から間を置いています"
                        )),
                    },
                )
                .await;
        }

        let rows = 記録の件数(&backend).await;
        assert_eq!(
            rows.len(),
            1,
            "[{}] 同じ段階の知らせが {} 件積まれた",
            backend.name,
            rows.len()
        );
        assert_eq!(rows[0].kind, "cooldown", "[{}]", backend.name);

        backend.finish().await;
    }
}

#[tokio::test]
async fn サブエージェントの一覧と中身は列に積んだ分が書かれるのを待ってから読む() {
    for backend in common::backends("subagentlag").await {
        let registry = std::sync::Arc::new(
            SessionRegistry::load(backend.db.clone(), WINDOW, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること"),
        );
        let card_id = CardId::new();
        registry.apply(&local(), upsert(card_id)).await;

        let mut agent = text_node("agent:a1");
        agent.node = Node::Subagent {
            agent_type: "Explore".to_string(),
            spawn_depth: 1,
            progress: None,
        };
        let mut queued = None;
        registry.transcript_ahead(
            &local(),
            card_id,
            ServerMessage::TranscriptAppend {
                card_id,
                nodes: vec![agent],
                snapshot: None,
                more: None,
            },
            |line| queued = Some(line),
        );
        let queued = queued.expect("列へ積まれる");

        let writer = {
            let registry = std::sync::Arc::clone(&registry);
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                registry.apply_queued(&local(), queued).await;
            })
        };
        let account = server_core::db::LOCAL_ACCOUNT_ID;
        let (roster, tree) = tokio::join!(
            registry.subagents(account, card_id),
            registry.subagent_tree(account, card_id, NodeId("agent:a1".to_string())),
        );
        writer.await.expect("書き手が終わる");

        let roster = roster.expect("一覧が読める");
        assert!(
            roster.nodes.iter().any(|node| node.id.0 == "agent:a1"),
            "[{}] 列に在る分が一覧に出ていない",
            backend.name
        );
        assert!(tree.is_ok(), "[{}] 中身が読めない", backend.name);

        backend.finish().await;
    }
}
