//! 永続化層の単体検証（テスト計画フェーズ2）。
//!
//! **同じテストコードを SQLite と PostgreSQL の両方へ通す**（`common::backends`）。
//! 片方でしか出ない食い違い——型の厳密さ・JSON の扱い・主キーの制約——を、
//! ローカルで書いた段階で捕まえるのがこの並べ方の目的（設計§3-2）。

#![allow(non_snake_case)]

mod common;

use protocol::{
    AgentId, CardId, Node, NodeId, SessionStatus, ToolStatus, TreeNode, ws::ProjectKind,
};
use sea_orm::{ActiveValue::Set, EntityTrait, PaginatorTrait as _};
use server_core::db::{self, entity, settings, transcript};

/// FK を満たすための最小のカード行。
///
/// `transcript_nodes` は `sessions` を参照するので、履歴だけ先に入れることはできない。
/// 実際の経路でも `SessionUpsert` が先に来る（設計§5-1）ので、順序はこれで正しい。
async fn seed_session(db: &sea_orm::DatabaseConnection, card_id: CardId) {
    let row = entity::sessions::ActiveModel {
        card_id: Set(card_id.0),
        agent_id: Set(None),
        account_id: Set(db::LOCAL_ACCOUNT_ID),
        project: Set("/tmp/project".to_string()),
        claude_session_id: Set(None),
        resumed_from: Set(None),
        permission_mode: Set(None),
        model: Set(None),
        model_label: Set(None),
        model_requested: Set(None),
        status: Set(serde_json::to_value(SessionStatus::Working).unwrap()),
        subagent_active: Set(0),
        last_activity_at: Set(1),
        last_assistant_message: Set(None),
        created_at: Set(1),
        hooks_seen: Set(false),
        archived: Set(false),
        toml_account: Set(None),
        session_title: Set(None),
        // 並びはこの一式の関心事ではない。**枠の中で 0 が重なっても構わない**——
        // 並び順そのものを見るテストは、入れたあとで明示的に振り直す
        position: Set(0),
    };
    entity::sessions::Entity::insert(row)
        .exec(db)
        .await
        .expect("カード行を入れられること");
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
async fn マイグレーションは空のDBから全表を作り再実行しても壊れない() {
    // 手作業ゼロでスキーマが揃うことが5分セットアップ（設計§14-4）の前提。
    // 冪等でないと、2回目の起動から先へ進めなくなる
    for backend in common::backends("migrate").await {
        let card_id = CardId::new();
        seed_session(&backend.db, card_id).await;

        // 同じ DB へ繋ぎ直す＝マイグレーションがもう一度走る
        let again = db::connect(&backend.url)
            .await
            .unwrap_or_else(|err| panic!("[{}] 2回目の接続で落ちた: {err}", backend.name));
        let count = entity::sessions::Entity::find()
            .count(&again)
            .await
            .expect("再接続後も読めること");
        assert_eq!(count, 1, "[{}] 再実行で行が消えた", backend.name);
        let _ = sea_orm::DatabaseConnection::close(again).await;

        backend.finish().await;
    }
}

#[tokio::test]
async fn ローカルモードのアカウント行は起動時に用意される() {
    // `account_id` を NULL 許容にしないための土台（設計§8-6 の絞り込みを両モードで揃える）
    for backend in common::backends("account").await {
        let row = entity::accounts::Entity::find_by_id(db::LOCAL_ACCOUNT_ID)
            .one(&backend.db)
            .await
            .expect("読めること")
            .unwrap_or_else(|| panic!("[{}] ローカルアカウントが無い", backend.name));
        assert_eq!(row.name, db::LOCAL_ACCOUNT_NAME);
        assert!(
            row.password_hash.is_none(),
            "[{}] ログインできる形で作ってはいけない",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 同じノードを入れ直しても行は増えず内容だけ上書きされる() {
    // ツールコールは結果が届いた時点で同じIDで送り直される（upsert 契約）。
    // ここが破れると、切断からの復帰（設計§6-1 の再送）のたびに履歴が二重化する
    for backend in common::backends("upsert").await {
        let card_id = CardId::new();
        seed_session(&backend.db, card_id).await;

        let pending = TreeNode {
            id: NodeId("t1".to_string()),
            parent: None,
            node: Node::ToolCall {
                name: "Bash".to_string(),
                input: serde_json::json!({ "command": "ls" }),
                result: None,
                status: ToolStatus::Pending,
                subagent: None,
            },
            ts: 1,
            branch: 0,
        };
        let mut done = pending.clone();
        done.node = Node::ToolCall {
            name: "Bash".to_string(),
            input: serde_json::json!({ "command": "ls" }),
            result: Some(serde_json::json!("ok")),
            status: ToolStatus::Ok,
            subagent: None,
        };

        let mut next = transcript::next_seq(&backend.db, card_id).await.unwrap();
        transcript::append(&backend.db, card_id, &[pending], &mut next)
            .await
            .expect("1回目");
        // 送り直しは番号を進めた状態で来る（実際の経路と同じ）
        transcript::append(&backend.db, card_id, &[done.clone()], &mut next)
            .await
            .expect("2回目");

        let (nodes, _) = transcript::page(&backend.db, card_id, None, 100)
            .await
            .unwrap();
        assert_eq!(nodes.len(), 1, "[{}] 二重に積まれた", backend.name);
        assert_eq!(nodes[0], done, "[{}] 上書きされていない", backend.name);
        backend.finish().await;
    }
}

fn node_of(id: &str, parent: Option<&str>, node: Node) -> TreeNode {
    TreeNode {
        id: NodeId(id.to_string()),
        parent: parent.map(|parent| NodeId(parent.to_string())),
        node,
        ts: 0,
        branch: 0,
    }
}

fn launch(id: &str, parent: Option<&str>, result: serde_json::Value) -> TreeNode {
    node_of(
        id,
        parent,
        Node::ToolCall {
            name: "Agent".to_string(),
            input: serde_json::json!({
                "name": "調べ役", "description": "調べる", "prompt": "長い指示"
            }),
            result: Some(result),
            status: ToolStatus::Ok,
            subagent: None,
        },
    )
}

fn agent(id: &str, parent: Option<&str>) -> TreeNode {
    node_of(
        id,
        parent,
        Node::Subagent {
            agent_type: "Explore".to_string(),
            spawn_depth: 1,
            progress: None,
        },
    )
}

fn ids_of(nodes: &[TreeNode]) -> Vec<&str> {
    nodes.iter().map(|node| node.id.0.as_str()).collect()
}

#[tokio::test]
async fn サブエージェントの一覧は親を削り_中身は入れ子まで辿って上限で切る() {
    for backend in common::backends("subagents").await {
        let card_id = CardId::new();
        seed_session(&backend.db, card_id).await;
        let rows = [
            text_node("m0"),
            launch(
                "call1",
                Some("m0"),
                serde_json::json!({
                    "isAsync": true, "agentId": "a1", "status": "async_launched", "prompt": "長い指示"
                }),
            ),
            agent("agent:a1", Some("call1")),
            node_of("t1", Some("agent:a1"), text_node("t1").node),
            launch("call2", Some("t1"), serde_json::json!("文だけの結果")),
            text_node("m1"),
            agent("agent:a2", Some("call2")),
            node_of("u1", Some("agent:a2"), text_node("u1").node),
            node_of("u2", Some("agent:a2"), text_node("u2").node),
        ];
        let mut next = 0;
        transcript::append(&backend.db, card_id, &rows, &mut next)
            .await
            .expect("入れられる");

        let roster = transcript::subagents(&backend.db, card_id)
            .await
            .expect("読める");
        assert_eq!(
            ids_of(&roster),
            ["call1", "agent:a1", "call2", "agent:a2"],
            "[{}]",
            backend.name
        );
        let Node::ToolCall { input, result, .. } = &roster[0].node else {
            panic!("[{}] 起こした呼び出しではない", backend.name);
        };
        assert_eq!(
            input,
            &serde_json::json!({ "name": "調べ役", "description": "調べる" })
        );
        assert_eq!(
            result,
            &Some(serde_json::json!({
                "isAsync": true, "agentId": "a1", "status": "async_launched"
            }))
        );
        let Node::ToolCall { result, .. } = &roster[2].node else {
            panic!("[{}] 起こした呼び出しではない", backend.name);
        };
        assert_eq!(result, &None, "[{}]", backend.name);
        assert_eq!(roster[0].parent, None, "[{}]", backend.name);
        assert_eq!(
            roster[2].parent,
            rows[2].id.clone().into(),
            "[{}]",
            backend.name
        );

        let target = NodeId("agent:a1".to_string());
        let (nodes, truncated) = transcript::subagent_tree(&backend.db, card_id, &target, 100)
            .await
            .expect("読める")
            .expect("在る");
        assert!(!truncated, "[{}]", backend.name);
        assert_eq!(
            ids_of(&nodes),
            ["call1", "agent:a1", "t1", "call2", "agent:a2", "u1", "u2"],
            "[{}]",
            backend.name
        );
        assert_eq!(nodes[0], rows[1], "[{}] 呼び出しは削らない", backend.name);
        assert_eq!(nodes[3], rows[4], "[{}] 元の親のまま", backend.name);

        let (nodes, truncated) = transcript::subagent_tree(&backend.db, card_id, &target, 4)
            .await
            .expect("読める")
            .expect("在る");
        assert!(truncated, "[{}]", backend.name);
        assert_eq!(
            ids_of(&nodes),
            ["call1", "agent:a1", "u1", "u2"],
            "[{}]",
            backend.name
        );

        for missing in ["agent:none", "call1"] {
            let found =
                transcript::subagent_tree(&backend.db, card_id, &NodeId(missing.to_string()), 100)
                    .await
                    .expect("読める");
            assert!(found.is_none(), "[{}] {missing}", backend.name);
        }

        let looped = [
            node_of("x", Some("y"), text_node("x").node),
            node_of("y", Some("x"), text_node("y").node),
            launch("call3", Some("x"), serde_json::json!({})),
            agent("agent:a3", Some("call3")),
        ];
        transcript::append(&backend.db, card_id, &looped, &mut next)
            .await
            .expect("入れられる");
        let roster = transcript::subagents(&backend.db, card_id)
            .await
            .expect("読める");
        let call3 = roster
            .iter()
            .find(|node| node.id.0 == "call3")
            .expect("呼び出しが載る");
        assert_eq!(call3.parent, None, "[{}] 輪は根にする", backend.name);

        let late = [
            launch("call4", None, serde_json::json!({})),
            node_of("c1", Some("agent:a4"), text_node("c1").node),
            node_of("c2", Some("agent:a4"), text_node("c2").node),
            agent("agent:a4", Some("call4")),
        ];
        transcript::append(&backend.db, card_id, &late, &mut next)
            .await
            .expect("入れられる");
        let target = NodeId("agent:a4".to_string());
        let (nodes, _) = transcript::subagent_tree(&backend.db, card_id, &target, 100)
            .await
            .expect("読める")
            .expect("在る");
        assert_eq!(
            ids_of(&nodes),
            ["call4", "c1", "c2", "agent:a4"],
            "[{}] 相手の行より前の子も返す",
            backend.name
        );
        backend.finish().await;
    }
}

fn progressed(id: &str, parent: &str, tool_count: u32) -> TreeNode {
    node_of(
        id,
        Some(parent),
        Node::Subagent {
            agent_type: "Explore".to_string(),
            spawn_depth: 1,
            progress: Some(protocol::SubagentProgress {
                outcome: protocol::SubagentOutcome::Completed,
                started_at: 0,
                last_at: 100,
                tool_count,
                model: None,
                effort: None,
            }),
        },
    )
}

fn filler(prefix: &str, parent: &str, count: usize) -> Vec<TreeNode> {
    (0..count)
        .map(|n| node_of(&format!("{prefix}{n}"), Some(parent), text_node("x").node))
        .collect()
}

#[tokio::test]
async fn サブエージェントの中身は離れた行と後ろに来た親まで集める() {
    for backend in common::backends("subagentwalk").await {
        let card_id = CardId::new();
        seed_session(&backend.db, card_id).await;
        let mut rows = vec![
            launch("call", None, serde_json::json!({})),
            progressed("agent:a", "call", 2),
            node_of("deep", Some("agent:b"), text_node("deep").node),
            progressed("agent:b", "call-b", 0),
            launch("call-b", Some("agent:a"), serde_json::json!({})),
            progressed("agent:other", "call-other", 0),
        ];
        rows.extend(filler("other", "agent:other", 7_000));
        rows.push(launch("late-call", Some("agent:a"), serde_json::json!({})));
        rows.push(node_of("synthetic:1", Some("agent:a"), text_node("s").node));

        rows.push(launch("call-old", None, serde_json::json!({})));
        rows.push(agent("agent:old", Some("call-old")));
        rows.push(node_of("o1", Some("agent:old"), text_node("o1").node));
        rows.extend(filler("between", "agent:other", 4_000));
        rows.push(node_of("o2", Some("agent:old"), text_node("o2").node));

        let mut next = 0;
        for chunk in rows.chunks(1_000) {
            transcript::append(&backend.db, card_id, chunk, &mut next)
                .await
                .expect("入れられる");
        }

        for (target, expected) in [
            (
                "agent:a",
                &["call", "agent:a", "deep", "agent:b", "call-b", "late-call"][..],
            ),
            ("agent:old", &["call-old", "agent:old", "o1", "o2"][..]),
        ] {
            let target = NodeId(target.to_string());
            let (nodes, truncated) = transcript::subagent_tree(&backend.db, card_id, &target, 100)
                .await
                .expect("読める")
                .expect("在る");
            assert!(!truncated, "[{}] {}", backend.name, target.0);
            assert_eq!(ids_of(&nodes), expected, "[{}]", backend.name);
        }
        backend.finish().await;
    }
}

#[tokio::test]
async fn 上書きしても並びは動かない() {
    // 番号を振り直すと、結果が届いただけの古いツールコールが末尾へ飛び、画面が飛ぶ
    for backend in common::backends("seqstable").await {
        let card_id = CardId::new();
        seed_session(&backend.db, card_id).await;

        let mut next = transcript::next_seq(&backend.db, card_id).await.unwrap();
        let first = text_node("n1");
        transcript::append(
            &backend.db,
            card_id,
            &[first.clone(), text_node("n2"), text_node("n3")],
            &mut next,
        )
        .await
        .unwrap();

        // n1 を送り直す
        let mut updated = first.clone();
        updated.node = Node::AssistantText {
            text: "更新".to_string(),
            error: false,
        };
        transcript::append(&backend.db, card_id, &[updated], &mut next)
            .await
            .unwrap();

        let (nodes, _) = transcript::page(&backend.db, card_id, None, 100)
            .await
            .unwrap();
        let ids: Vec<String> = nodes.iter().map(|node| node.id.0.clone()).collect();
        assert_eq!(ids, ["n1", "n2", "n3"], "[{}] 並びが動いた", backend.name);
        backend.finish().await;
    }
}

#[tokio::test]
async fn seqの順で遡りが安定して返る() {
    for backend in common::backends("paging").await {
        let card_id = CardId::new();
        seed_session(&backend.db, card_id).await;

        let mut next = transcript::next_seq(&backend.db, card_id).await.unwrap();
        let nodes: Vec<TreeNode> = (0..10)
            .map(|index| text_node(&format!("n{index}")))
            .collect();
        transcript::append(&backend.db, card_id, &nodes, &mut next)
            .await
            .unwrap();

        // 起点なし＝最新から3件
        let (latest, has_more) = transcript::page(&backend.db, card_id, None, 3)
            .await
            .unwrap();
        let ids: Vec<String> = latest.iter().map(|node| node.id.0.clone()).collect();
        assert_eq!(ids, ["n7", "n8", "n9"], "[{}]", backend.name);
        assert!(has_more, "[{}] まだ前があるはず", backend.name);

        // n7 より前を3件
        let (before, has_more) =
            transcript::page(&backend.db, card_id, Some(&NodeId("n7".to_string())), 3)
                .await
                .unwrap();
        let ids: Vec<String> = before.iter().map(|node| node.id.0.clone()).collect();
        assert_eq!(ids, ["n4", "n5", "n6"], "[{}]", backend.name);
        assert!(has_more, "[{}]", backend.name);

        // 先頭まで遡ったら「もう無い」と言う
        let (head, has_more) =
            transcript::page(&backend.db, card_id, Some(&NodeId("n2".to_string())), 5)
                .await
                .unwrap();
        let ids: Vec<String> = head.iter().map(|node| node.id.0.clone()).collect();
        assert_eq!(ids, ["n0", "n1"], "[{}]", backend.name);
        assert!(!has_more, "[{}]", backend.name);

        backend.finish().await;
    }
}

#[tokio::test]
async fn 未知の構造を含むノードがそのまま往復する() {
    // 寛容パース（初期実装§3）の美点を DB スキーマが壊さないことの直接検証。
    // 列へ分解すると、ここで未知フィールドが落ちる
    for backend in common::backends("unknown").await {
        let card_id = CardId::new();
        seed_session(&backend.db, card_id).await;

        let raw = serde_json::json!({
            "type": "brand_new_record",
            "nested": { "深い": [1, 2, { "まだ知らない": true }] },
        });
        let node = TreeNode {
            id: NodeId("u1".to_string()),
            parent: Some(NodeId("root".to_string())),
            node: Node::Unknown {
                record_type: "brand_new_record".to_string(),
                raw: raw.clone(),
            },
            ts: 42,
            branch: 3,
        };

        let mut next = transcript::next_seq(&backend.db, card_id).await.unwrap();
        transcript::append(&backend.db, card_id, std::slice::from_ref(&node), &mut next)
            .await
            .unwrap();

        let (nodes, _) = transcript::page(&backend.db, card_id, None, 10)
            .await
            .unwrap();
        assert_eq!(nodes, vec![node], "[{}] 往復で形が変わった", backend.name);
        backend.finish().await;
    }
}

#[tokio::test]
async fn 巻き戻りでそのカードの履歴だけが消える() {
    for backend in common::backends("reset").await {
        let mine = CardId::new();
        let other = CardId::new();
        seed_session(&backend.db, mine).await;
        seed_session(&backend.db, other).await;

        let mut next = transcript::next_seq(&backend.db, mine).await.unwrap();
        transcript::append(&backend.db, mine, &[text_node("a")], &mut next)
            .await
            .unwrap();
        let mut next_other = transcript::next_seq(&backend.db, other).await.unwrap();
        transcript::append(&backend.db, other, &[text_node("b")], &mut next_other)
            .await
            .unwrap();

        transcript::reset(&backend.db, mine).await.unwrap();

        assert!(
            transcript::latest(&backend.db, mine, 10)
                .await
                .unwrap()
                .is_empty(),
            "[{}] 消えていない",
            backend.name
        );
        assert_eq!(
            transcript::latest(&backend.db, other, 10)
                .await
                .unwrap()
                .len(),
            1,
            "[{}] 巻き添えで消えた",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 番号は既にある行の続きから振られる() {
    // 再起動や再接続のあとに 0 から振り直すと、並びが壊れる
    for backend in common::backends("resume-seq").await {
        let card_id = CardId::new();
        seed_session(&backend.db, card_id).await;

        let mut next = transcript::next_seq(&backend.db, card_id).await.unwrap();
        transcript::append(
            &backend.db,
            card_id,
            &[text_node("n0"), text_node("n1")],
            &mut next,
        )
        .await
        .unwrap();

        // 別の起動を模して求め直す
        let mut fresh = transcript::next_seq(&backend.db, card_id).await.unwrap();
        assert_eq!(fresh, 2, "[{}] 続きから振っていない", backend.name);
        transcript::append(&backend.db, card_id, &[text_node("n2")], &mut fresh)
            .await
            .unwrap();

        let (nodes, _) = transcript::page(&backend.db, card_id, None, 10)
            .await
            .unwrap();
        let ids: Vec<String> = nodes.iter().map(|node| node.id.0.clone()).collect();
        assert_eq!(ids, ["n0", "n1", "n2"], "[{}]", backend.name);
        backend.finish().await;
    }
}

#[tokio::test]
async fn 更新確認を切る設定はサーバ全体で持つ() {
    // アカウント単位に持つと「片方が切ったのにもう片方の画面にボタンが出る」という
    // 食い違いが生まれる。更新すれば全員に効くので、持ち場もサーバ全体（CICD 設計§8）
    for backend in common::backends("update-check").await {
        // 行が無い＝既定（見に行く）
        assert!(
            settings::update_check_enabled(&backend.db).await.unwrap(),
            "[{}] 既定で見に行かないことになっている",
            backend.name
        );

        settings::set_update_check_enabled(&backend.db, false)
            .await
            .unwrap();
        assert!(
            !settings::update_check_enabled(&backend.db).await.unwrap(),
            "[{}] 切ったのに効いていない",
            backend.name
        );

        // アカウント側へ同じ綴りで書いても、サーバ全体の答えは動かない
        settings::put(
            &backend.db,
            db::LOCAL_ACCOUNT_ID,
            settings::UPDATE_CHECK_ENABLED,
            serde_json::json!(true),
        )
        .await
        .unwrap();
        assert!(
            !settings::update_check_enabled(&backend.db).await.unwrap(),
            "[{}] アカウント側の行に引きずられている",
            backend.name
        );

        // 消せば既定へ戻る
        settings::remove(
            &backend.db,
            db::SERVER_SCOPE_ID,
            settings::UPDATE_CHECK_ENABLED,
        )
        .await
        .unwrap();
        assert!(
            settings::update_check_enabled(&backend.db).await.unwrap(),
            "[{}] 消しても既定へ戻らない",
            backend.name
        );
    }
}

#[tokio::test]
async fn ファイル閲覧の上限はサーバ全体で持ち_無ければ起動の形の既定になる() {
    // 転送の費用を払うのはサーバの持ち主なので、持ち場はサーバ全体（設計§6-1）。
    // 値が無ければ起動の形の既定、選択肢に無い値は既定へ倒す（設計§5-2）
    use server_core::file_view::{FileViewPolicy, effective_limit};
    const MIB: u64 = 1024 * 1024;
    const GIB: u64 = 1024 * MIB;
    let local = FileViewPolicy::local(None);
    let server = FileViewPolicy::server(None);
    for backend in common::backends("file-view-limit").await {
        // 行が無い＝起動の形の既定
        assert_eq!(
            settings::file_view_max_bytes(&backend.db).await.unwrap(),
            None,
            "[{}] 行が無いのに値がある",
            backend.name
        );
        assert_eq!(
            effective_limit(&backend.db, &local).await,
            5 * GIB,
            "[{}] ローカルの既定が 5 GB でない",
            backend.name
        );
        assert_eq!(
            effective_limit(&backend.db, &server).await,
            3 * MIB,
            "[{}] サーバの既定が 3 MB でない",
            backend.name
        );

        // 入れた値はどちらの形でも効く
        settings::set_file_view_max_bytes(&backend.db, Some(10 * MIB))
            .await
            .unwrap();
        assert_eq!(
            settings::file_view_max_bytes(&backend.db).await.unwrap(),
            Some(10 * MIB),
            "[{}] 入れた値が読めない",
            backend.name
        );
        assert_eq!(effective_limit(&backend.db, &local).await, 10 * MIB);
        assert_eq!(effective_limit(&backend.db, &server).await, 10 * MIB);

        // アカウント側へ同じ綴りで書いても、サーバ全体の答えは動かない
        settings::put(
            &backend.db,
            db::LOCAL_ACCOUNT_ID,
            settings::FILE_VIEW_MAX_BYTES,
            serde_json::json!(MIB),
        )
        .await
        .unwrap();
        assert_eq!(
            effective_limit(&backend.db, &local).await,
            10 * MIB,
            "[{}] アカウント側の行に引きずられている",
            backend.name
        );

        // 選択肢に無い値が直に入っていたら、既定へ倒す（開けなくしない）
        settings::put(
            &backend.db,
            db::SERVER_SCOPE_ID,
            settings::FILE_VIEW_MAX_BYTES,
            serde_json::json!(2 * MIB),
        )
        .await
        .unwrap();
        // 何度呼んでも既定が返る（警告を1回にまとめても、返す値は変わらない。
        // コードレビュー対応 2026-11-23 対応7）
        for _ in 0..3 {
            assert_eq!(
                effective_limit(&backend.db, &local).await,
                5 * GIB,
                "[{}] 選択肢に無い値で既定へ倒れない",
                backend.name
            );
        }

        // 消せば既定へ戻る
        settings::set_file_view_max_bytes(&backend.db, None)
            .await
            .unwrap();
        assert_eq!(
            settings::file_view_max_bytes(&backend.db).await.unwrap(),
            None,
            "[{}] 消しても行が残っている",
            backend.name
        );
        assert_eq!(effective_limit(&backend.db, &server).await, 3 * MIB);
    }
}

#[tokio::test]
async fn 設定はアカウントとサーバ全体で別々に持てる() {
    // 設計§3-2 は主キーを (account_id nullable, key) としているが、PostgreSQL は
    // 主キーに NULL を許さない。nil UUID をサーバ全体スコープの印にしている
    for backend in common::backends("settings").await {
        // 選んでいない間は既定が返る（行を先に書かない。§13-3）
        let defaults = settings::intervals(&backend.db, db::LOCAL_ACCOUNT_ID)
            .await
            .unwrap();
        assert_eq!(
            defaults,
            settings::Intervals::default(),
            "[{}]",
            backend.name
        );
        assert!(
            settings::lan_password_hash(&backend.db)
                .await
                .unwrap()
                .is_none(),
            "[{}] 既定でパスワードが入っている",
            backend.name
        );

        settings::put(
            &backend.db,
            db::LOCAL_ACCOUNT_ID,
            settings::SYNC_INTERVAL_SECS,
            serde_json::json!(5),
        )
        .await
        .unwrap();
        settings::put(
            &backend.db,
            db::SERVER_SCOPE_ID,
            settings::LAN_PASSWORD_HASH,
            serde_json::json!("$argon2id$dummy"),
        )
        .await
        .unwrap();

        let chosen = settings::intervals(&backend.db, db::LOCAL_ACCOUNT_ID)
            .await
            .unwrap();
        assert_eq!(chosen.sync_interval_secs, 5, "[{}]", backend.name);
        // 選んでいないものは既定のまま
        assert_eq!(
            chosen.screen_interval_ms,
            settings::DEFAULT_SCREEN_INTERVAL_MS,
            "[{}]",
            backend.name
        );
        assert_eq!(
            settings::lan_password_hash(&backend.db).await.unwrap(),
            Some("$argon2id$dummy".to_string()),
            "[{}]",
            backend.name
        );
        // 同じキーへ書き直しても行は増えない（上書き）
        settings::put(
            &backend.db,
            db::LOCAL_ACCOUNT_ID,
            settings::SYNC_INTERVAL_SECS,
            serde_json::json!(60),
        )
        .await
        .unwrap();
        assert_eq!(
            settings::intervals(&backend.db, db::LOCAL_ACCOUNT_ID)
                .await
                .unwrap()
                .sync_interval_secs,
            60,
            "[{}]",
            backend.name
        );

        // 消したら既定へ戻る
        settings::remove(
            &backend.db,
            db::LOCAL_ACCOUNT_ID,
            settings::SYNC_INTERVAL_SECS,
        )
        .await
        .unwrap();
        assert_eq!(
            settings::intervals(&backend.db, db::LOCAL_ACCOUNT_ID)
                .await
                .unwrap()
                .sync_interval_secs,
            settings::DEFAULT_SYNC_INTERVAL_SECS,
            "[{}]",
            backend.name
        );

        backend.finish().await;
    }
}

/// 枠の自動起動は、行が無いあいだ既定で読める（イシューグループ_2026_0805_0514 §12）。
///
/// `always_bypass_permissions` と違って **PC 側に初期値の出どころが無い**ので、
/// `Option` ではなく既定で埋めて返す形になっている。ここが `None` を返す作りに
/// 変わると、画面が「まだ選んでいない」を扱う羽目になる。
#[tokio::test]
async fn 枠の自動起動は行が無ければ既定で読める() {
    for backend in common::backends("autostart").await {
        assert!(
            !settings::project_autostart_session(&backend.db, db::LOCAL_ACCOUNT_ID).await,
            "[{}] 行が無いのに ON で読めた",
            backend.name
        );

        settings::set_project_autostart_session(&backend.db, db::LOCAL_ACCOUNT_ID, true)
            .await
            .unwrap();
        assert!(
            settings::project_autostart_session(&backend.db, db::LOCAL_ACCOUNT_ID).await,
            "[{}] 書いた値が読めない",
            backend.name
        );

        // 消したら既定へ戻る（行が無いことに意味がある、という約束）
        settings::remove(
            &backend.db,
            db::LOCAL_ACCOUNT_ID,
            settings::PROJECT_AUTOSTART_SESSION,
        )
        .await
        .unwrap();
        assert!(
            !settings::project_autostart_session(&backend.db, db::LOCAL_ACCOUNT_ID).await,
            "[{}] 消しても ON のまま",
            backend.name
        );

        backend.finish().await;
    }
}

/// 軽いモードは、行が無いあいだ既定（オフ）で読める。
///
/// 付けていない側が既定なので、読めない・行が無いときにオンへ倒れると、
/// 利用者が選んでいないのに MCP やフックが外れてしまう。
#[tokio::test]
async fn 軽いモードは行が無ければ既定で読める() {
    for backend in common::backends("light").await {
        assert!(
            !settings::light_sessions(&backend.db, db::LOCAL_ACCOUNT_ID).await,
            "[{}] 行が無いのに ON で読めた",
            backend.name
        );

        settings::set_light_sessions(&backend.db, db::LOCAL_ACCOUNT_ID, true)
            .await
            .unwrap();
        assert!(
            settings::light_sessions(&backend.db, db::LOCAL_ACCOUNT_ID).await,
            "[{}] 書いた値が読めない",
            backend.name
        );

        settings::remove(&backend.db, db::LOCAL_ACCOUNT_ID, settings::LIGHT_SESSIONS)
            .await
            .unwrap();
        assert!(
            !settings::light_sessions(&backend.db, db::LOCAL_ACCOUNT_ID).await,
            "[{}] 消しても ON のまま",
            backend.name
        );

        backend.finish().await;
    }
}

/// ログインセッションの置き場所（設計§8-2）。**結線はフェーズ5**だが、置き場所は
/// 統合前に単体で固める（テスト計画F2）。
mod ログインセッション {
    use super::*;
    use server_core::db::web_session_store::DbSessionStore;
    use std::collections::HashMap;
    use time::OffsetDateTime;
    use tower_sessions::session::{Id, Record};
    use tower_sessions::session_store::{ExpiredDeletion, SessionStore};

    fn record(id: i128, expires_in_secs: i64) -> Record {
        Record {
            id: Id(id),
            data: HashMap::from([("who".to_string(), serde_json::json!("mao"))]),
            expiry_date: OffsetDateTime::now_utc() + time::Duration::seconds(expires_in_secs),
        }
    }

    #[tokio::test]
    async fn 作って読んで書き換えて消せる() {
        for backend in common::backends("websession").await {
            let store = DbSessionStore::new(backend.db.clone());
            let mut row = record(1, 3600);

            store.create(&mut row).await.expect("作れること");
            let loaded = store
                .load(&row.id)
                .await
                .expect("読めること")
                .unwrap_or_else(|| panic!("[{}] 作った直後に読めない", backend.name));
            assert_eq!(loaded.data, row.data, "[{}]", backend.name);

            row.data
                .insert("who".to_string(), serde_json::json!("別の人"));
            store.save(&row).await.expect("書き換えられること");
            assert_eq!(
                store.load(&row.id).await.unwrap().unwrap().data,
                row.data,
                "[{}] 書き換えが効いていない",
                backend.name
            );

            store.delete(&row.id).await.expect("消せること");
            assert!(
                store.load(&row.id).await.unwrap().is_none(),
                "[{}] 消えていない",
                backend.name
            );

            backend.finish().await;
        }
    }

    #[tokio::test]
    async fn 期限切れは掃除を待たずに読めなくなる() {
        // 掃除は1時間ごと。その間に失効したセッションが通ると TTL（設計§8-3 の5時間）が
        // 意味を失う
        for backend in common::backends("expiry").await {
            let store = DbSessionStore::new(backend.db.clone());
            let mut alive = record(10, 3600);
            let mut dead = record(11, -60);
            store.create(&mut alive).await.unwrap();
            store.create(&mut dead).await.unwrap();

            assert!(
                store.load(&dead.id).await.unwrap().is_none(),
                "[{}] 期限切れが読めてしまう",
                backend.name
            );
            assert!(
                store.load(&alive.id).await.unwrap().is_some(),
                "[{}] 生きているセッションまで消えた",
                backend.name
            );

            // 掃除は期限切れだけを落とす（溜まり続けないため）
            store.delete_expired().await.expect("掃除できること");
            assert!(
                store.load(&alive.id).await.unwrap().is_some(),
                "[{}] 掃除が巻き添えにした",
                backend.name
            );

            backend.finish().await;
        }
    }

    #[tokio::test]
    async fn 既にあるIDを踏んだら採番し直す() {
        // 上書きにすると、たまたま同じIDが出たときに**他人のセッションを乗っ取る**。
        // トレイトが create と save を分けているのはこのため
        for backend in common::backends("collision").await {
            let store = DbSessionStore::new(backend.db.clone());
            let mut first = record(42, 3600);
            store.create(&mut first).await.unwrap();

            let mut collided = record(42, 3600);
            collided
                .data
                .insert("who".to_string(), serde_json::json!("あとから来た人"));
            store.create(&mut collided).await.unwrap();

            assert_ne!(
                collided.id, first.id,
                "[{}] 採番し直していない",
                backend.name
            );
            assert_eq!(
                store.load(&first.id).await.unwrap().unwrap().data,
                first.data,
                "[{}] 先にあったセッションが書き換わった",
                backend.name
            );

            backend.finish().await;
        }
    }
}

/// 版を戻すときの門が使う、スキーマの名前の口（CICD設計§9）。
mod スキーマの名前 {
    use super::*;
    use sea_orm::ConnectionTrait as _;

    /// 「適用済みだが、この実行ファイルは知らない」形を1件だけ作る。
    async fn 知らないものを適用済みにする(
        db: &sea_orm::DatabaseConnection,
    ) -> String {
        let unknown = "m99999999_000099_知らない形".to_string();
        db.execute_unprepared(&format!(
            "INSERT INTO seaql_migrations (version, applied_at) VALUES ('{unknown}', 0)"
        ))
        .await
        .expect("記録の表へ書けること");
        unknown
    }

    #[tokio::test]
    async fn 自分が知っている名前を並べられる() {
        let names = db::migration_names();
        assert!(!names.is_empty(), "1つも知らないことはない");
        assert!(
            names.iter().all(|name| name.starts_with('m')),
            "ファイル名がそのまま名前になる: {names:?}"
        );
    }

    #[tokio::test]
    async fn 当てたあとは知っている名前と適用済みが揃う() {
        for backend in common::backends("names").await {
            let mut applied = db::applied_migration_names(&backend.db).await.unwrap();
            let mut known = db::migration_names();
            applied.sort();
            known.sort();
            assert_eq!(applied, known, "[{}] 揃っていない", backend.name);
            backend.finish().await;
        }
    }

    #[tokio::test]
    async fn 知らないものが適用済みでも生の行は読める() {
        // **整った形で返すほう（get_applied_migrations）は、まさにこの状況で落ちる。**
        // 門は「知らないものが適用済みか」を見たいので、記録の行をそのまま読む必要がある
        for backend in common::backends("raw").await {
            let unknown = 知らないものを適用済みにする(&backend.db).await;

            let applied = db::applied_migration_names(&backend.db)
                .await
                .unwrap_or_else(|err| panic!("[{}] 生の行すら読めない: {err}", backend.name));

            assert!(
                applied.contains(&unknown),
                "[{}] 知らないものが落ちている: {applied:?}",
                backend.name
            );
            backend.finish().await;
        }
    }

    #[tokio::test]
    async fn 知らないものが適用済みなら繋ぎ直せない() {
        // 後退の症状は**静かな破損ではなく「起動できない」**（設計§20-3）。
        // だから門の目的は破損を防ぐことではなく、袋小路を作らないことになる
        for backend in common::backends("stuck").await {
            知らないものを適用済みにする(&backend.db).await;

            let err = db::connect(&backend.url)
                .await
                .err()
                .unwrap_or_else(|| panic!("[{}] 繋げてしまった", backend.name));
            assert!(
                err.to_string().contains("スキーマを適用できません"),
                "[{}] 断り方が変わった: {err}",
                backend.name
            );
            backend.finish().await;
        }
    }
}

// --- PJT 枠（イシューグループ_2026_0805_0514 設計§2・§3）-----------------------

/// 枠を確かめるためのカード行。`archived` と時刻と宛先を指定できる。
async fn seed_card(
    db: &sea_orm::DatabaseConnection,
    agent_id: Option<uuid::Uuid>,
    project: &str,
    created_at: i64,
    archived: bool,
) {
    let row = entity::sessions::ActiveModel {
        card_id: Set(CardId::new().0),
        agent_id: Set(agent_id),
        account_id: Set(db::LOCAL_ACCOUNT_ID),
        project: Set(project.to_string()),
        claude_session_id: Set(None),
        resumed_from: Set(None),
        permission_mode: Set(None),
        model: Set(None),
        model_label: Set(None),
        model_requested: Set(None),
        status: Set(serde_json::to_value(SessionStatus::Working).unwrap()),
        subagent_active: Set(0),
        last_activity_at: Set(created_at),
        last_assistant_message: Set(None),
        created_at: Set(created_at),
        hooks_seen: Set(false),
        archived: Set(archived),
        toml_account: Set(None),
        session_title: Set(None),
        position: Set(0),
    };
    entity::sessions::Entity::insert(row)
        .exec(db)
        .await
        .expect("カード行を入れられること");
}

/// 枠の表だけを「まだ無い」状態へ戻す。
///
/// **製品コードへ検証用の口を増やさずに済ませるための手口。** 表を落として適用済みの
/// 記録を消せば、次に繋いだときにその1本だけがもう一度走る——つまり**本物の
/// マイグレーションが本物のカードを見て作り直す**ところを、そのまま観察できる。
async fn 枠の表を巻き戻す(db: &sea_orm::DatabaseConnection) {
    use sea_orm::ConnectionTrait as _;

    let names = db::migration_names();
    let projects = names
        .iter()
        .find(|name| name.contains("projects"))
        .expect("枠のマイグレーションが一覧に居ること");
    // **並び順の列は、枠の表へ後から足している。** 枠だけ巻き戻すと、作り直しで
    // できる表に `position` が無いまま残る（後の1本は適用済みなので再実行されない）。
    // 列を足した側も一緒に巻き戻して、両方が順に効き直すようにする。
    //
    // **`sessions` の列は落とさない。** 巻き戻してから作り直すまでの間にカードを
    // 入れるテストがあるので、ここで落とすとその挿入が通らなくなる。落とさなくても、
    // あちらの `up` は既にある列を飛ばす作りになっている
    let position = names
        .iter()
        .find(|name| name.contains("position"))
        .expect("並び順のマイグレーションが一覧に居ること");

    let kind = names
        .iter()
        .find(|name| name.contains("project_kind"))
        .expect("種類のマイグレーションが一覧に居ること");

    // 所属の列（`group_id`）も枠の表へ後から足している
    let group = names
        .iter()
        .find(|name| name.contains("project_groups"))
        .expect("グループのマイグレーションが一覧に居ること");

    db.execute_unprepared("DROP TABLE projects")
        .await
        .expect("枠の表を落とせること");
    db.execute_unprepared(&format!(
        "DELETE FROM seaql_migrations WHERE version IN ('{projects}', '{position}', '{kind}', '{group}')"
    ))
    .await
    .expect("適用済みの記録を消せること");
}

#[tokio::test]
async fn 同じ枠を二度足しても増えない() {
    // 二重に押したときに増えないことを、判定ではなくユニーク索引で担保している。
    // 判定に頼ると、並行して押されたときにすり抜ける
    for backend in common::backends("proj-dup").await {
        let path = "/home/example/dev/app";
        let first = db::projects::add(&backend.db, db::LOCAL_ACCOUNT_ID, None, path, 10)
            .await
            .expect("足せること");
        let again = db::projects::add(&backend.db, db::LOCAL_ACCOUNT_ID, None, path, 20)
            .await
            .expect("二度目も断られないこと");

        assert_eq!(first.id, again.id, "[{}] 別の行ができた", backend.name);
        // **既にある行をそのまま返す**（画面はこの id で消しにくる）
        assert_eq!(first.created_at, again.created_at);
        let rows = db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        assert_eq!(rows.len(), 1, "[{}] 行が増えた", backend.name);
        backend.finish().await;
    }
}

#[tokio::test]
async fn pcが違えば同じパスでも別の枠になる() {
    // 枠の同一性は「PC ＋ パス」（利用者判断）。ここが破れると、どの PC の枠なのかが
    // 分からなくなり、「+」を押したときの宛先も決まらない
    for backend in common::backends("proj-host").await {
        let path = "/home/osuim/Dev/App";
        let a = AgentId(uuid::Uuid::new_v4());
        let b = AgentId(uuid::Uuid::new_v4());

        db::projects::add(&backend.db, db::LOCAL_ACCOUNT_ID, Some(a), path, 1)
            .await
            .expect("足せること");
        db::projects::add(&backend.db, db::LOCAL_ACCOUNT_ID, Some(b), path, 2)
            .await
            .expect("足せること");
        // ローカル（番兵）もまた別の枠
        db::projects::add(&backend.db, db::LOCAL_ACCOUNT_ID, None, path, 3)
            .await
            .expect("足せること");

        let rows = db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        assert_eq!(rows.len(), 3, "[{}] 同じ枠に混ざった", backend.name);
        backend.finish().await;
    }
}

#[tokio::test]
async fn ローカルの枠は番兵で1つに揃う() {
    // **NULL を許すと PostgreSQL では NULL 同士が別物と扱われ、二重に入る。**
    // 番兵にしてあるのはそれを避けるため
    for backend in common::backends("proj-local").await {
        let path = "/home/example/dev/app";
        db::projects::add(&backend.db, db::LOCAL_ACCOUNT_ID, None, path, 1)
            .await
            .expect("足せること");
        db::projects::add(&backend.db, db::LOCAL_ACCOUNT_ID, None, path, 2)
            .await
            .expect("足せること");

        let rows = db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        assert_eq!(
            rows.len(),
            1,
            "[{}] ローカルの枠が二重に入った",
            backend.name
        );
        assert_eq!(rows[0].agent_id, db::projects::LOCAL_AGENT);
        assert_eq!(db::projects::from_column(rows[0].agent_id), None);
        backend.finish().await;
    }
}

#[test]
fn 番兵の綴りは1箇所にしか無い() {
    // 目視の約束にすると、次に触った人が2箇所目を作る。**同じ nil でも意味が違う**
    // （サーバ全体の印と、PC という単位が無いこと）ので、綴りを散らすと片方だけ直る
    let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut found = Vec::new();
    let mut stack = vec![src.clone()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).expect("ソースを読めること") {
            let path = entry.expect("項目を読めること").path();
            if path.is_dir() {
                stack.push(path);
            } else if path.extension().is_some_and(|ext| ext == "rs")
                && std::fs::read_to_string(&path)
                    .expect("読めること")
                    .contains("Uuid::nil()")
            {
                found.push(
                    path.strip_prefix(&src)
                        .expect("src の下")
                        .to_string_lossy()
                        .replace('\\', "/"),
                );
            }
        }
    }
    found.sort();
    assert_eq!(
        found,
        vec!["db/mod.rs".to_string(), "db/projects.rs".to_string()],
        "nil UUID の綴りが増えている。意味の違う nil を共有していないか確かめること"
    );
}

#[tokio::test]
async fn 作り直しは外していないカードから枠を起こす() {
    // これが無いと、版を上げた利用者の画面から枠が消える。しかも「消えた」ではなく
    // 「セッションが終わったら消える枠」に戻るので、原因が版上げにあると気づけない
    for backend in common::backends("proj-backfill").await {
        枠の表を巻き戻す(&backend.db).await;

        let agent = uuid::Uuid::new_v4();
        // カードは PC の行を参照するので、先に登録しておく
        entity::agents::Entity::insert(entity::agents::ActiveModel {
            id: Set(agent),
            account_id: Set(db::LOCAL_ACCOUNT_ID),
            name: Set("仕事用ノート".to_string()),
            created_at: Set(1),
            last_seen_at: Set(None),
            model_table: Set(None),
            capabilities: Set(None),
        })
        .exec(&backend.db)
        .await
        .expect("PC を登録できること");

        // 同じ組のカードが2枚。**古いほうの時刻が枠の時刻になる**
        seed_card(&backend.db, Some(agent), "/home/example/a", 300, false).await;
        seed_card(&backend.db, Some(agent), "/home/example/a", 100, false).await;
        // ローカル（`agent_id` が NULL）は番兵へ読み替わる
        seed_card(&backend.db, None, "/home/example/b", 200, false).await;
        // **外したカードからは起こさない**
        seed_card(&backend.db, Some(agent), "/home/example/gone", 50, true).await;

        let again = db::connect(&backend.url)
            .await
            .unwrap_or_else(|err| panic!("[{}] 繋ぎ直せない: {err}", backend.name));
        let mut rows = db::projects::list(&again, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        rows.sort_by(|a, b| a.path.cmp(&b.path));

        let paths: Vec<&str> = rows.iter().map(|row| row.path.as_str()).collect();
        assert_eq!(
            paths,
            vec!["/home/example/a", "/home/example/b"],
            "[{}] 起こした枠が違う（外したカードから起こしていないか）",
            backend.name
        );
        assert_eq!(rows[0].agent_id, agent);
        assert_eq!(
            rows[0].created_at, 100,
            "[{}] いちばん古いカードの時刻になっていない",
            backend.name
        );
        assert_eq!(rows[1].agent_id, db::projects::LOCAL_AGENT);
        assert_eq!(rows[1].created_at, 200);

        let _ = sea_orm::DatabaseConnection::close(again).await;
        backend.finish().await;
    }
}

#[tokio::test]
async fn 作り直しはカードが1枚も無ければ何も起こさない() {
    // 新規の利用者がここを通る。空の DB で落ちると**初めて動かした人だけ**起動できない
    for backend in common::backends("proj-empty").await {
        枠の表を巻き戻す(&backend.db).await;

        let again = db::connect(&backend.url)
            .await
            .unwrap_or_else(|err| panic!("[{}] 繋ぎ直せない: {err}", backend.name));
        let rows = db::projects::list(&again, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        assert!(rows.is_empty(), "[{}] 何も無いのに枠ができた", backend.name);

        let _ = sea_orm::DatabaseConnection::close(again).await;
        backend.finish().await;
    }
}

#[tokio::test]
async fn 枠は持ち主で絞って読み書きされる() {
    // 帰属の判定を呼び出し側の心がけに任せない（設計§18）。ここで絞っておけば、
    // 書き忘れても他人のものは出てこない
    for backend in common::backends("proj-owner").await {
        let other = uuid::Uuid::new_v4();
        entity::accounts::Entity::insert(entity::accounts::ActiveModel {
            id: Set(other),
            name: Set("よそ".to_string()),
            password_hash: Set(None),
            is_admin: Set(false),
            created_at: Set(1),
        })
        .exec(&backend.db)
        .await
        .expect("よそのアカウントを作れること");

        let mine = db::projects::add(&backend.db, db::LOCAL_ACCOUNT_ID, None, "/mine", 1)
            .await
            .expect("足せること");
        db::projects::add(&backend.db, other, None, "/theirs", 2)
            .await
            .expect("足せること");

        let rows = db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        assert_eq!(rows.len(), 1, "[{}] 他人の枠が混ざった", backend.name);

        // 他人の枠は引けないし消せない
        assert!(
            db::projects::get(&backend.db, other, mine.id)
                .await
                .expect("読めること")
                .is_none()
        );
        assert!(
            !db::projects::remove(&backend.db, other, mine.id)
                .await
                .expect("消せること")
        );
        assert!(
            db::projects::remove(&backend.db, db::LOCAL_ACCOUNT_ID, mine.id)
                .await
                .expect("消せること"),
            "[{}] 自分の枠は消せること",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 枠は種類を持ち既定はpjtである() {
    for backend in common::backends("proj-kind").await {
        let plain = db::projects::add(&backend.db, db::LOCAL_ACCOUNT_ID, None, "/dev/app", 1)
            .await
            .expect("足せること");
        let harness = db::projects::add_with_kind(
            &backend.db,
            db::LOCAL_ACCOUNT_ID,
            None,
            "/home/example/.claude",
            ProjectKind::Harness,
            2,
        )
        .await
        .expect("足せること");

        assert_eq!(
            plain.kind, "project",
            "[{}] 既定が pjt でない",
            backend.name
        );
        assert_eq!(harness.kind, "harness", "[{}]", backend.name);

        let rows = db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        let kinds: Vec<(&str, ProjectKind)> = rows
            .iter()
            .map(|row| (row.path.as_str(), ProjectKind::from_column(&row.kind)))
            .collect();
        assert_eq!(
            kinds,
            vec![
                ("/home/example/.claude", ProjectKind::Harness),
                ("/dev/app", ProjectKind::Project),
            ],
            "[{}] 読み戻した種類が違う",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 種類を変えて足し直すと同じ行が移る() {
    for backend in common::backends("proj-kind-switch").await {
        let path = "/home/example/.codex";
        let first = db::projects::add(&backend.db, db::LOCAL_ACCOUNT_ID, None, path, 10)
            .await
            .expect("足せること");
        db::projects::add(&backend.db, db::LOCAL_ACCOUNT_ID, None, "/dev/other", 11)
            .await
            .expect("足せること");
        let before = db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");

        for kind in [ProjectKind::Harness, ProjectKind::Project] {
            let again = db::projects::add_with_kind(
                &backend.db,
                db::LOCAL_ACCOUNT_ID,
                None,
                path,
                kind,
                99,
            )
            .await
            .expect("足し直せること");
            assert_eq!(first.id, again.id, "[{}] 別の行ができた", backend.name);
            assert_eq!(first.created_at, again.created_at);
            assert_eq!(first.position, again.position);
            assert_eq!(
                ProjectKind::from_column(&again.kind),
                kind,
                "[{}] 返った行の種類が付け替わっていない",
                backend.name
            );

            let rows = db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
                .await
                .expect("読めること");
            assert_eq!(rows.len(), before.len(), "[{}] 行が増えた", backend.name);
            let stored = rows
                .iter()
                .find(|row| row.id == first.id)
                .expect("同じ行が残っていること");
            assert_eq!(
                ProjectKind::from_column(&stored.kind),
                kind,
                "[{}] 記録の種類が付け替わっていない",
                backend.name
            );
            assert_eq!(
                rows.iter().map(|row| row.id).collect::<Vec<_>>(),
                before.iter().map(|row| row.id).collect::<Vec<_>>(),
                "[{}] 並びが動いた",
                backend.name
            );
        }
        backend.finish().await;
    }
}

#[tokio::test]
async fn ハーネスの枠を足しても別の種類の相対順は崩れない() {
    for backend in common::backends("proj-kind-order").await {
        let mut ids = std::collections::HashMap::new();
        for (name, path, kind) in [
            ("p1", "/dev/p1", ProjectKind::Project),
            ("h1", "/home/example/.claude", ProjectKind::Harness),
            ("p2", "/dev/p2", ProjectKind::Project),
            ("h2", "/home/example/.codex", ProjectKind::Harness),
            ("p3", "/dev/p3", ProjectKind::Project),
        ] {
            let row =
                db::projects::add_with_kind(&backend.db, db::LOCAL_ACCOUNT_ID, None, path, kind, 1)
                    .await
                    .expect("足せること");
            ids.insert(name, row.id);
        }

        async fn order_of(
            backend: &common::Backend,
            kind: ProjectKind,
            names: &std::collections::HashMap<uuid::Uuid, &'static str>,
        ) -> Vec<&'static str> {
            db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
                .await
                .expect("読めること")
                .iter()
                .filter(|row| ProjectKind::from_column(&row.kind) == kind)
                .map(|row| names[&row.id])
                .collect()
        }
        let names: std::collections::HashMap<uuid::Uuid, &'static str> =
            ids.iter().map(|(name, id)| (*id, *name)).collect();

        assert_eq!(
            order_of(&backend, ProjectKind::Harness, &names).await,
            vec!["h2", "h1"],
            "[{}] 足した順に先頭へ並ぶこと",
            backend.name
        );

        db::projects::reorder(
            &backend.db,
            db::LOCAL_ACCOUNT_ID,
            &[ids["p1"], ids["p3"], ids["p2"]],
        )
        .await
        .expect("並べ替えられること")
        .expect("断られないこと");
        assert_eq!(
            order_of(&backend, ProjectKind::Project, &names).await,
            vec!["p1", "p3", "p2"],
            "[{}] PJT だけを送った並べ替えが効いていない",
            backend.name
        );
        assert_eq!(
            order_of(&backend, ProjectKind::Harness, &names).await,
            vec!["h2", "h1"],
            "[{}] PJT の並べ替えでハーネスの相対順が崩れた",
            backend.name
        );

        db::projects::reorder(&backend.db, db::LOCAL_ACCOUNT_ID, &[ids["h1"], ids["h2"]])
            .await
            .expect("並べ替えられること")
            .expect("断られないこと");
        assert_eq!(
            order_of(&backend, ProjectKind::Harness, &names).await,
            vec!["h1", "h2"],
            "[{}] ハーネスだけを送った並べ替えが効いていない",
            backend.name
        );
        assert_eq!(
            order_of(&backend, ProjectKind::Project, &names).await,
            vec!["p1", "p3", "p2"],
            "[{}] ハーネスの並べ替えで PJT の相対順が崩れた",
            backend.name
        );
        backend.finish().await;
    }
}

async fn 種類の列を巻き戻す(db: &sea_orm::DatabaseConnection) {
    use sea_orm::ConnectionTrait as _;

    let version = db::migration_names()
        .into_iter()
        .find(|name| name.contains("project_kind"))
        .expect("種類のマイグレーションが一覧に居ること");
    db.execute_unprepared("ALTER TABLE projects DROP COLUMN kind")
        .await
        .expect("種類の列を落とせること");
    db.execute_unprepared(&format!(
        "DELETE FROM seaql_migrations WHERE version = '{version}'"
    ))
    .await
    .expect("適用済みの記録を消せること");
}

#[tokio::test]
async fn マイグレーションは末尾の一致した枠だけをハーネスへ移し知らせを積む() {
    for backend in common::backends("proj-kind-migrate").await {
        let accounts = [
            (db::LOCAL_ACCOUNT_ID, "ローカル"),
            (uuid::Uuid::new_v4(), "ふたりめ"),
            (uuid::Uuid::new_v4(), "ひとりも対象が無い"),
        ];
        for (id, name) in &accounts[1..] {
            entity::accounts::Entity::insert(entity::accounts::ActiveModel {
                id: Set(*id),
                name: Set(name.to_string()),
                password_hash: Set(None),
                is_admin: Set(false),
                created_at: Set(1),
            })
            .exec(&backend.db)
            .await
            .expect("アカウントを作れること");
        }

        let agent = Some(AgentId(uuid::Uuid::new_v4()));
        let planted: [(uuid::Uuid, Option<AgentId>, &str); 9] = [
            (accounts[0].0, None, "/home/x/.claude"),
            (accounts[0].0, agent, "/home/x/.codex"),
            (accounts[0].0, None, "/home/x/.config/opencode"),
            (accounts[0].0, None, "/dev/app"),
            (accounts[0].0, None, "/dev/app.claude"),
            (accounts[0].0, None, "/home/x/.claude/skills"),
            (accounts[1].0, None, "/home/y/.claude"),
            (accounts[1].0, None, "/dev/my.codex"),
            (accounts[2].0, None, "/dev/app"),
        ];
        for (at, (account, host, path)) in planted.iter().enumerate() {
            db::projects::add(&backend.db, *account, *host, path, at as i64)
                .await
                .expect("足せること");
        }

        種類の列を巻き戻す(&backend.db).await;
        let again = db::connect(&backend.url)
            .await
            .unwrap_or_else(|err| panic!("[{}] 繋ぎ直せない: {err}", backend.name));

        let mut moved = Vec::new();
        for (account, _) in &accounts {
            for row in db::projects::list(&again, *account)
                .await
                .expect("読めること")
            {
                if ProjectKind::from_column(&row.kind) == ProjectKind::Harness {
                    moved.push(row.path);
                }
            }
        }
        moved.sort();
        assert_eq!(
            moved,
            vec![
                "/home/x/.claude",
                "/home/x/.codex",
                "/home/x/.config/opencode",
                "/home/y/.claude",
            ],
            "[{}] 末尾の一致した枠だけが移ること",
            backend.name
        );

        for (account, expected) in [(accounts[0].0, 1), (accounts[1].0, 1), (accounts[2].0, 0)] {
            let (notices, _) = db::notices::list_page(&again, account, None, 50)
                .await
                .expect("読めること");
            let harness: Vec<_> = notices.iter().filter(|n| n.source == "harness").collect();
            assert_eq!(
                harness.len(),
                expected,
                "[{}] 知らせはアカウントごとに移したときだけ1件",
                backend.name
            );
            if let Some(notice) = harness.first() {
                assert!(
                    notice.read_at.is_none(),
                    "[{}] 未読で積むこと",
                    backend.name
                );
                assert!(notice.card_id.is_none());
            }
        }

        db::connect(&backend.url)
            .await
            .unwrap_or_else(|err| panic!("[{}] 二度目の接続: {err}", backend.name));
        let (notices, _) = db::notices::list_page(&again, accounts[0].0, None, 50)
            .await
            .expect("読めること");
        assert_eq!(
            notices.iter().filter(|n| n.source == "harness").count(),
            1,
            "[{}] 繋ぎ直しで知らせが増えた",
            backend.name
        );

        let _ = sea_orm::DatabaseConnection::close(again).await;
        backend.finish().await;
    }
}

#[tokio::test]
async fn 枠は足した順に先頭へ並ぶ() {
    // **並びの正は `position`**（並べ替え設計§2-3・§2-4）。足したものは先頭へ入るので、
    // 並びは `add` を呼んだ順の**逆**になる（項目14）。
    //
    // **時刻はもう並びを決めない。** ここで渡している時刻はわざと逆順にしてあり、
    // `created_at` で並べていた頃なら `/a → /b → /c` になった。値としては守り続けるが、
    // 順序の根拠ではなくなったことをこの並びが示している
    for backend in common::backends("proj-order").await {
        for (path, at) in [("/c", 30), ("/a", 10), ("/b", 20)] {
            db::projects::add(&backend.db, db::LOCAL_ACCOUNT_ID, None, path, at)
                .await
                .expect("足せること");
        }
        let rows = db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        let paths: Vec<&str> = rows.iter().map(|row| row.path.as_str()).collect();
        assert_eq!(
            paths,
            vec!["/b", "/a", "/c"],
            "[{}] 足した順に先頭へ並んでいない",
            backend.name
        );
        let positions: Vec<i32> = rows.iter().map(|row| row.position).collect();
        assert_eq!(
            positions,
            vec![-2, -1, 0],
            "[{}] 1つずつ小さい値が振られていない",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn kindを知らない書き手の札はagentとして埋まる() {
    // `kind` 列の migration（m20260810_000004）は DEFAULT 'agent' の1行で、
    // **既存行の埋めを既定値が兼ねる**（ALTER TABLE ADD COLUMN は SQLite でも
    // PostgreSQL でも既存行を既定値で埋める）。migration を段階実行する口は
    // 公開していないので、同じ機構を「列を知らない書き手」（列を省いた INSERT）で
    // 踏む——migration 前に書かれた行と、まだ列を知らない古い版の書き手の両方が
    // この形になる（CLI設計§5-3・テスト計画F3「札」）
    use sea_orm::ActiveValue::NotSet;
    use server_core::db::pairing;

    for backend in common::backends("db-token-kind").await {
        let account_id = pairing::ensure_account(&backend.db, "むかしのひと")
            .await
            .expect("アカウントを用意できること");
        let id = uuid::Uuid::new_v4();
        entity::pairing_tokens::Entity::insert(entity::pairing_tokens::ActiveModel {
            id: Set(id),
            account_id: Set(account_id),
            token_hash: Set(format!("kindを知らない書き手-{id}")),
            label: Set("旧い札".to_string()),
            kind: NotSet,
            created_at: Set(1),
            last_used_at: Set(None),
            revoked_at: Set(None),
        })
        .exec(&backend.db)
        .await
        .expect("列を省いた INSERT が通ること（通らないなら列に既定値が無い）");

        let row = entity::pairing_tokens::Entity::find_by_id(id)
            .one(&backend.db)
            .await
            .expect("読めること")
            .expect("行があること");
        assert_eq!(
            row.kind, "agent",
            "[{}] 既定値が agent で埋めること（既存の札はぜんぶ PC 用）",
            backend.name
        );
        assert_eq!(
            pairing::TokenKind::parse(&row.kind),
            Some(pairing::TokenKind::Agent),
            "[{}] 埋まった綴りが照合側の語彙と一致すること",
            backend.name
        );

        backend.finish().await;
    }
}

/// 静けさの段も**行が無ければ既定**（カード設計§9-5-2）。
///
/// 既定は「賑やか」。**画を変えない**——12枚の輪が回る画面は要望そのものなので、
/// 何も選んでいない全員の画が変わってしまう側へ倒さない。
///
/// あわせて、**知らない綴りが記録に入っていたら既定へ落とす**ことも見る。入口は
/// `check()` が守っているが、古い版が書いた値や手で書き換えられた行が残りうる。
#[tokio::test]
async fn 静けさは行が無ければ賑やかで読める() {
    for backend in common::backends("motion_quiet").await {
        assert_eq!(
            settings::motion_quiet(&backend.db, db::LOCAL_ACCOUNT_ID).await,
            "lively",
            "[{}] 行が無いのに既定以外で読めた",
            backend.name
        );

        settings::set_motion_quiet(&backend.db, db::LOCAL_ACCOUNT_ID, "still")
            .await
            .unwrap();
        assert_eq!(
            settings::motion_quiet(&backend.db, db::LOCAL_ACCOUNT_ID).await,
            "still",
            "[{}] 書いた値が読めない",
            backend.name
        );

        // **知らない綴りは既定へ落とす。** 読む側でも受け止める（入口だけに頼らない）
        settings::put(
            &backend.db,
            db::LOCAL_ACCOUNT_ID,
            settings::MOTION_QUIET,
            serde_json::json!("むかしの綴り"),
        )
        .await
        .unwrap();
        assert_eq!(
            settings::motion_quiet(&backend.db, db::LOCAL_ACCOUNT_ID).await,
            "lively",
            "[{}] 知らない綴りがそのまま読めた",
            backend.name
        );

        // 消したら既定へ戻る（行が無いことに意味がある、という約束）
        settings::remove(&backend.db, db::LOCAL_ACCOUNT_ID, settings::MOTION_QUIET)
            .await
            .unwrap();
        assert_eq!(
            settings::motion_quiet(&backend.db, db::LOCAL_ACCOUNT_ID).await,
            "lively",
            "[{}] 消しても既定へ戻らない",
            backend.name
        );

        backend.finish().await;
    }
}

/// 並び順の backfill だけをもう一度効かせる（列は残す）。
///
/// **列を落とさないのは、巻き戻してから作り直すまでの間に行を入れるテストがあるため。**
/// 適用済みの記録を消して番号を 0 へ均せば、`up` は在る列を飛ばして backfill だけを
/// 通す——「入れ替えた瞬間の見え方」を、入れ替え後の DB で作り直せる。
async fn 並び順を巻き戻す(db: &sea_orm::DatabaseConnection) {
    use sea_orm::ConnectionTrait as _;

    let names = db::migration_names();
    let version = names
        .iter()
        .find(|name| name.contains("position"))
        .expect("並び順のマイグレーションが一覧に居ること");
    db.execute_unprepared("UPDATE projects SET position = 0")
        .await
        .expect("枠の番号を均せること");
    db.execute_unprepared("UPDATE sessions SET position = 0")
        .await
        .expect("カードの番号を均せること");
    db.execute_unprepared(&format!(
        "DELETE FROM seaql_migrations WHERE version = '{version}'"
    ))
    .await
    .expect("適用済みの記録を消せること");
}

#[tokio::test]
async fn バックフィルはいまの見え方を焼き付ける() {
    // **この工事でいちばん見えやすい失敗**が「入れ替えた瞬間に並びが変わる」こと。
    // 列を足す前の見え方は「非 archived のカードを持つ枠 → 持たない枠」の2群で、
    // 各群の中は `created_at` 昇順だった。時刻をわざと交互にしてあるので、
    // **群分けを写さずに時刻順だけで振ると必ず落ちる**
    for backend in common::backends("backfill-order").await {
        let agent = uuid::Uuid::new_v4();
        entity::agents::Entity::insert(entity::agents::ActiveModel {
            id: Set(agent),
            account_id: Set(db::LOCAL_ACCOUNT_ID),
            name: Set("仕事用ノート".to_string()),
            created_at: Set(1),
            last_seen_at: Set(None),
            model_table: Set(None),
            capabilities: Set(None),
        })
        .exec(&backend.db)
        .await
        .expect("PC を登録できること");

        for (path, at) in [
            ("/居ない-古", 100),
            ("/居る-新", 400),
            ("/居ない-新", 500),
            ("/居る-古", 200),
            ("/外したのだけ", 300),
        ] {
            db::projects::add(
                &backend.db,
                db::LOCAL_ACCOUNT_ID,
                Some(AgentId(agent)),
                path,
                at,
            )
            .await
            .expect("枠を作れること");
        }
        seed_card(&backend.db, Some(agent), "/居る-新", 410, false).await;
        seed_card(&backend.db, Some(agent), "/居る-古", 210, false).await;
        // **外したカードしか無い枠は「居ない」側**。ここを間違えると群が入れ替わる
        seed_card(&backend.db, Some(agent), "/外したのだけ", 310, true).await;

        並び順を巻き戻す(&backend.db).await;
        let again = db::connect(&backend.url)
            .await
            .unwrap_or_else(|err| panic!("[{}] 繋ぎ直せない: {err}", backend.name));

        let rows = db::projects::list(&again, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        let paths: Vec<&str> = rows.iter().map(|row| row.path.as_str()).collect();
        assert_eq!(
            paths,
            vec![
                "/居る-古",
                "/居る-新",
                "/居ない-古",
                "/外したのだけ",
                "/居ない-新"
            ],
            "[{}] 入れ替える前の見え方が焼き付いていない",
            backend.name
        );
        let positions: Vec<i32> = rows.iter().map(|row| row.position).collect();
        assert_eq!(
            positions,
            vec![0, 1, 2, 3, 4],
            "[{}] 0 から詰めて振られていない",
            backend.name
        );

        let _ = sea_orm::DatabaseConnection::close(again).await;
        backend.finish().await;
    }
}

#[tokio::test]
async fn カードの並びは枠の中で閉じ外したカードにも番号が付く() {
    // **枠の中で閉じている**ので、別の枠のカードと番号は混ざらない（どちらも 0 から）。
    // **外したカードにも振る**——振らないと既定値の 0 が重なり、起こし直したときに
    // 生きているカードと番号がぶつかる
    for backend in common::backends("backfill-cards").await {
        seed_card(&backend.db, None, "/枠A", 120, false).await;
        seed_card(&backend.db, None, "/枠A", 110, false).await;
        seed_card(&backend.db, None, "/枠A", 105, true).await;
        seed_card(&backend.db, None, "/枠B", 900, false).await;

        並び順を巻き戻す(&backend.db).await;
        let again = db::connect(&backend.url)
            .await
            .unwrap_or_else(|err| panic!("[{}] 繋ぎ直せない: {err}", backend.name));

        let mut 枠A: Vec<(i32, i64, bool)> = Vec::new();
        let mut 枠B: Vec<(i32, i64, bool)> = Vec::new();
        for row in entity::sessions::Entity::find()
            .all(&again)
            .await
            .expect("読めること")
        {
            match row.project.as_str() {
                "/枠A" => 枠A.push((row.position, row.created_at, row.archived)),
                "/枠B" => 枠B.push((row.position, row.created_at, row.archived)),
                _ => {}
            }
        }
        枠A.sort();
        枠B.sort();

        // 生きているものが時刻順に 0,1。**外したものはその続き**
        assert_eq!(
            枠A,
            vec![(0, 110, false), (1, 120, false), (2, 105, true)],
            "[{}] 枠A の番号が違う",
            backend.name
        );
        // **別の枠も 0 から始まる**（枠をまたいで通し番号にしない）
        assert_eq!(
            枠B,
            vec![(0, 900, false)],
            "[{}] 枠B の番号が違う",
            backend.name
        );

        let _ = sea_orm::DatabaseConnection::close(again).await;
        backend.finish().await;
    }
}

#[tokio::test]
async fn 振り直しは相対順序を保ち足した枠は先頭へ入り続ける() {
    // 項目14で採番を負の向きへ変えたので、**0起点へ丸められても順が壊れないか**を見る。
    // `reorder` は渡された並びに 0.. を振り直すため、負の値は次の並べ替えで消える——
    // **消えてよいのは値だけで、順序は保たれなければならない。**
    //
    // あわせて、**丸められたあとに足した枠もちゃんと先頭へ入る**ことを見る。ここが
    // 抜けると「一度並べ替えたら、以後は末尾へ戻る」という壊れ方が素通りする
    for backend in common::backends("proj-renumber").await {
        let mut ids = Vec::new();
        for (path, at) in [("/a", 10), ("/b", 20), ("/c", 30)] {
            let row = db::projects::add(&backend.db, db::LOCAL_ACCOUNT_ID, None, path, at)
                .await
                .expect("足せること");
            ids.push(row.id);
        }

        // 足した順の逆＝ /c, /b, /a が並びになっている
        let 前 = db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        assert_eq!(
            前.iter().map(|row| row.path.as_str()).collect::<Vec<_>>(),
            vec!["/c", "/b", "/a"],
            "[{}] 先頭へ入っていない",
            backend.name
        );
        assert_eq!(
            前.iter().map(|row| row.position).collect::<Vec<_>>(),
            vec![-2, -1, 0],
            "[{}] 負の値が振られていない",
            backend.name
        );

        // **いまの並びのまま**振り直す。順は変わらず、値だけ 0 から詰まる
        let そのまま: Vec<uuid::Uuid> = 前.iter().map(|row| row.id).collect();
        db::projects::reorder(&backend.db, db::LOCAL_ACCOUNT_ID, &そのまま)
            .await
            .expect("読み書きできること")
            .expect("通ること");
        let 後 = db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        assert_eq!(
            後.iter().map(|row| row.path.as_str()).collect::<Vec<_>>(),
            vec!["/c", "/b", "/a"],
            "[{}] 振り直しで順が変わった",
            backend.name
        );
        assert_eq!(
            後.iter().map(|row| row.position).collect::<Vec<_>>(),
            vec![0, 1, 2],
            "[{}] 0 から詰め直していない",
            backend.name
        );

        // 丸めたあとに足しても、やはり先頭へ入る
        db::projects::add(&backend.db, db::LOCAL_ACCOUNT_ID, None, "/d", 40)
            .await
            .expect("足せること");
        let 足した後 = db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        assert_eq!(
            足した後
                .iter()
                .map(|row| row.path.as_str())
                .collect::<Vec<_>>(),
            vec!["/d", "/c", "/b", "/a"],
            "[{}] 振り直したあとに足した枠が先頭へ来ていない",
            backend.name
        );
        assert_eq!(
            足した後.iter().map(|row| row.position).collect::<Vec<_>>(),
            vec![-1, 0, 1, 2],
            "[{}] 振り直したあとの採番が違う",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 並べ替えは丸ごと受け取って0から詰め直す() {
    // 差分ではなく確定した並び全部を受け取る（設計§9-1）。**空きが空いていても、
    // 受け取った時点で 0 から詰め直る**ので、ずれが溜まらない
    for backend in common::backends("reorder-projects").await {
        let mut ids = Vec::new();
        for (path, at) in [("/a", 10), ("/b", 20), ("/c", 30)] {
            let row = db::projects::add(&backend.db, db::LOCAL_ACCOUNT_ID, None, path, at)
                .await
                .expect("足せること");
            ids.push(row.id);
        }

        // ① 逆順に並べ替える
        let 逆順: Vec<uuid::Uuid> = ids.iter().rev().copied().collect();
        db::projects::reorder(&backend.db, db::LOCAL_ACCOUNT_ID, &逆順)
            .await
            .expect("読み書きできること")
            .expect("通ること");
        let rows = db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        assert_eq!(
            rows.iter().map(|row| row.path.as_str()).collect::<Vec<_>>(),
            vec!["/c", "/b", "/a"],
            "[{}] 渡した順になっていない",
            backend.name
        );
        assert_eq!(
            rows.iter().map(|row| row.position).collect::<Vec<_>>(),
            vec![0, 1, 2],
            "[{}] 0 から詰め直していない",
            backend.name
        );

        // ② 渡さなかった枠は、今の順のまま後ろへ続く
        db::projects::reorder(&backend.db, db::LOCAL_ACCOUNT_ID, &[ids[0]])
            .await
            .expect("読み書きできること")
            .expect("通ること");
        let rows = db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        assert_eq!(
            rows.iter().map(|row| row.path.as_str()).collect::<Vec<_>>(),
            vec!["/a", "/c", "/b"],
            "[{}] 渡されなかった枠が今の順のまま後ろへ続いていない",
            backend.name
        );

        // ③ 知らない ID が混ざったら、**1行も書かない**
        let 前 = rows.iter().map(|row| row.position).collect::<Vec<_>>();
        let 混ぜた = vec![ids[1], uuid::Uuid::new_v4()];
        let refused = db::projects::reorder(&backend.db, db::LOCAL_ACCOUNT_ID, &混ぜた)
            .await
            .expect("読み書きできること")
            .expect_err("断られること");
        assert!(
            matches!(refused, db::projects::ReorderRefusal::Unknown(_)),
            "[{}] 断り方が違う: {refused:?}",
            backend.name
        );
        let 後 = db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること")
            .iter()
            .map(|row| row.position)
            .collect::<Vec<_>>();
        assert_eq!(前, 後, "[{}] 断ったのに並びが動いた", backend.name);

        // ④ 同じ ID が2回なら受けない（並びが決まらない）
        let 重複 = vec![ids[0], ids[0]];
        let refused = db::projects::reorder(&backend.db, db::LOCAL_ACCOUNT_ID, &重複)
            .await
            .expect("読み書きできること")
            .expect_err("断られること");
        assert!(
            matches!(refused, db::projects::ReorderRefusal::Duplicate(_)),
            "[{}] 断り方が違う: {refused:?}",
            backend.name
        );

        backend.finish().await;
    }
}

#[tokio::test]
async fn 並べ替えても生まれた時刻は動かない() {
    // 時刻は**並びの根拠ではなくなったが、値としては生き続ける**（§10）。
    // 小窓の「N分前」がここに乗っているので、並べ替えのついでに動くと表示が狂う
    for backend in common::backends("reorder-created-at").await {
        let mut ids = Vec::new();
        for (path, at) in [("/a", 10), ("/b", 20)] {
            let row = db::projects::add(&backend.db, db::LOCAL_ACCOUNT_ID, None, path, at)
                .await
                .expect("足せること");
            ids.push(row.id);
        }
        db::projects::reorder(&backend.db, db::LOCAL_ACCOUNT_ID, &[ids[1], ids[0]])
            .await
            .expect("読み書きできること")
            .expect("通ること");

        let rows = db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        let times: Vec<(&str, i64)> = rows
            .iter()
            .map(|row| (row.path.as_str(), row.created_at))
            .collect();
        assert_eq!(
            times,
            vec![("/b", 20), ("/a", 10)],
            "[{}] 並べ替えで時刻が動いた",
            backend.name
        );
        backend.finish().await;
    }
}

// --- 利用者が付けた名前の表（名前付け設計§4-1・§4-3）

#[tokio::test]
async fn 名前の表は同じ宛先へ二度書いても行が増えない() {
    // 主キーは `(account_id, claude_session_id)`。**付け替えであって、積み上げではない**
    for backend in common::backends("nickname_table").await {
        let session = uuid::Uuid::new_v4();
        for (n, 名前) in ["ひとつ目", "ふたつ目"].iter().enumerate() {
            let row = entity::session_nicknames::ActiveModel {
                account_id: Set(db::LOCAL_ACCOUNT_ID),
                claude_session_id: Set(session),
                nickname: Set((*名前).to_string()),
                updated_at: Set(n as i64),
            };
            entity::session_nicknames::Entity::insert(row)
                .on_conflict(
                    sea_orm::sea_query::OnConflict::columns([
                        entity::session_nicknames::Column::AccountId,
                        entity::session_nicknames::Column::ClaudeSessionId,
                    ])
                    .update_columns([
                        entity::session_nicknames::Column::Nickname,
                        entity::session_nicknames::Column::UpdatedAt,
                    ])
                    .to_owned(),
                )
                .exec(&backend.db)
                .await
                .expect("書けること");
        }

        let rows = entity::session_nicknames::Entity::find()
            .all(&backend.db)
            .await
            .expect("読めること");
        assert_eq!(rows.len(), 1, "[{}] 行が積み上がった", backend.name);
        assert_eq!(
            rows[0].nickname, "ふたつ目",
            "[{}] 付け替わっていない",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 名前はアカウントごとに分かれる() {
    // `claude_session_id` だけを主キーにすると、同じセッションを別のアカウントが
    // 見たときに名前を共有してしまう（設計§4-1）。
    //
    // **ここでは表の形だけを見る。** 口から越境できないことは `tenancy.rs` が見る。
    for backend in common::backends("nickname_by_account").await {
        let session = uuid::Uuid::new_v4();
        let よそのアカウント = uuid::Uuid::new_v4();
        let account = entity::accounts::ActiveModel {
            id: Set(よそのアカウント),
            name: Set("よその人".to_string()),
            password_hash: Set(None),
            is_admin: Set(false),
            created_at: Set(0),
        };
        entity::accounts::Entity::insert(account)
            .exec(&backend.db)
            .await
            .expect("アカウントを作れること");

        for (account_id, 名前) in [
            (db::LOCAL_ACCOUNT_ID, "こちらの名前"),
            (よそのアカウント, "よその名前"),
        ] {
            let row = entity::session_nicknames::ActiveModel {
                account_id: Set(account_id),
                claude_session_id: Set(session),
                nickname: Set(名前.to_string()),
                updated_at: Set(0),
            };
            entity::session_nicknames::Entity::insert(row)
                .exec(&backend.db)
                .await
                .expect("同じセッションでも別のアカウントなら入ること");
        }

        let rows = entity::session_nicknames::Entity::find()
            .all(&backend.db)
            .await
            .expect("読めること");
        assert_eq!(
            rows.len(),
            2,
            "[{}] アカウントで分かれていない",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 名前は_sessions_の列になっていない() {
    // **別表であることそのものの検査**（設計§4-1）。`sessions` へ列を足す形に戻すと、
    // パーサが `ai-title` を運んだ瞬間に利用者の名前が消える。
    //
    // 列の有無は `has_column` で直に問う——entity を見るだけでは、
    // 「entity にあるが migration に無い」形を捕まえられない。
    for backend in common::backends("nickname_not_in_sessions").await {
        let manager = sea_orm_migration::SchemaManager::new(&backend.db);
        assert!(
            !manager
                .has_column("sessions", "nickname")
                .await
                .expect("問い合わせられること"),
            "[{}] 名前が `sessions` の列になっている",
            backend.name
        );
        assert!(
            manager
                .has_table("session_nicknames")
                .await
                .expect("問い合わせられること"),
            "[{}] 名前の表が無い",
            backend.name
        );
        backend.finish().await;
    }
}

/// 枠を足して ID を返す（グループの試験の下ごしらえ）。
async fn 枠を足す(db: &sea_orm::DatabaseConnection, path: &str) -> uuid::Uuid {
    db::projects::add(db, db::LOCAL_ACCOUNT_ID, None, path, 1)
        .await
        .expect("足せること")
        .id
}

/// グループと枠の「いまの姿」。断った操作が何も書いていないことを、丸ごとの一致で見る。
async fn グループの姿(
    db: &sea_orm::DatabaseConnection,
) -> (
    Vec<(String, i32)>,
    Vec<(String, i32, Option<String>, String)>,
) {
    let groups = db::project_groups::list(db, db::LOCAL_ACCOUNT_ID)
        .await
        .expect("読めること");
    let projects = db::projects::list(db, db::LOCAL_ACCOUNT_ID)
        .await
        .expect("読めること")
        .into_iter()
        .map(|row| {
            let group = row.group_id.map(|id| {
                groups
                    .iter()
                    .find(|group| group.id == id)
                    .expect("消えたグループを指す枠が無いこと")
                    .name
                    .clone()
            });
            (row.path, row.position, group, row.kind)
        })
        .collect();
    (
        groups
            .into_iter()
            .map(|group| (group.name, group.position))
            .collect(),
        projects,
    )
}

async fn グループを作る(
    db: &sea_orm::DatabaseConnection,
    name: &str,
    projects: &[uuid::Uuid],
) -> uuid::Uuid {
    db::project_groups::create(db, db::LOCAL_ACCOUNT_ID, name, projects, 1)
        .await
        .expect("書けること")
        .expect("断られないこと")
        .id
}

#[tokio::test]
async fn グループは末尾に作られ_並べ直すと枠の順が通しで振り直され_設定フォルダは動かない() {
    for backend in common::backends("group-layout").await {
        let db_ = &backend.db;
        let harness = db::projects::add_with_kind(
            db_,
            db::LOCAL_ACCOUNT_ID,
            None,
            "/home/example/.claude",
            ProjectKind::Harness,
            1,
        )
        .await
        .expect("足せること");
        let a = 枠を足す(db_, "/dev/a").await;
        let b = 枠を足す(db_, "/dev/b").await;
        let c = 枠を足す(db_, "/dev/c").await;
        枠を足す(db_, "/dev/d").await;
        let 仕事 = グループを作る(db_, "仕事", &[a, b]).await;
        let 遊び = グループを作る(db_, "  遊び ", &[b, c]).await;

        let (groups, projects) = グループの姿(db_).await;
        assert_eq!(
            groups,
            vec![("仕事".to_string(), 0), ("遊び".to_string(), 1)],
            "[{}] 作った順に末尾へ並ぶこと",
            backend.name
        );
        let group_of = |path: &str| {
            projects
                .iter()
                .find(|row| row.0 == path)
                .expect("枠があること")
                .2
                .clone()
        };
        assert_eq!(group_of("/dev/a").as_deref(), Some("仕事"));
        assert_eq!(
            group_of("/dev/b").as_deref(),
            Some("遊び"),
            "[{}] 1つの枠は1つのグループにだけ入ること",
            backend.name
        );
        assert_eq!(group_of("/dev/d"), None);

        // 仕事には a、遊びには b・c、グループなしに d
        for op in [
            db::project_groups::LayoutOp::Groups {
                group_ids: vec![遊び, 仕事],
            },
            db::project_groups::LayoutOp::Move {
                project_ids: vec![a],
                group_id: Some(遊び),
            },
            db::project_groups::LayoutOp::Move {
                project_ids: vec![b],
                group_id: None,
            },
            db::project_groups::LayoutOp::Order {
                group_id: Some(遊び),
                project_ids: vec![a, c],
            },
        ] {
            db::project_groups::apply_layout(db_, db::LOCAL_ACCOUNT_ID, &op)
                .await
                .expect("書けること")
                .expect("断られないこと");
        }

        let (groups, projects) = グループの姿(db_).await;
        assert_eq!(
            groups,
            vec![("遊び".to_string(), 0), ("仕事".to_string(), 1)],
            "[{}]",
            backend.name
        );
        let placed: Vec<(&str, i32, Option<&str>)> = projects
            .iter()
            .filter(|row| row.3 == "project")
            .map(|row| (row.0.as_str(), row.1, row.2.as_deref()))
            .collect();
        assert_eq!(
            placed,
            vec![
                ("/dev/a", 0, Some("遊び")),
                ("/dev/c", 1, Some("遊び")),
                ("/dev/d", 2, None),
                ("/dev/b", 3, None),
            ],
            "[{}] グループの順 → 中の順 → グループなしで 0 から振ること",
            backend.name
        );
        let untouched = db::projects::get(db_, db::LOCAL_ACCOUNT_ID, harness.id)
            .await
            .expect("読めること")
            .expect("残っていること");
        assert_eq!(
            (untouched.position, untouched.group_id),
            (harness.position, None),
            "[{}] 設定フォルダの枠が動いた",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn 重複や知らないものを含む操作は_1つも書かない() {
    use db::project_groups::{GroupRefusal, LayoutOp};

    for backend in common::backends("group-refuse").await {
        let db_ = &backend.db;
        let harness = db::projects::add_with_kind(
            db_,
            db::LOCAL_ACCOUNT_ID,
            None,
            "/home/example/.claude",
            ProjectKind::Harness,
            1,
        )
        .await
        .expect("足せること")
        .id;
        let a = 枠を足す(db_, "/dev/a").await;
        let b = 枠を足す(db_, "/dev/b").await;
        let 一 = グループを作る(db_, "一", &[a]).await;
        let 二 = グループを作る(db_, "二", &[]).await;
        let before = グループの姿(db_).await;

        let moving = |project_ids: Vec<uuid::Uuid>| LayoutOp::Move {
            project_ids,
            group_id: Some(二),
        };
        let unknown = uuid::Uuid::new_v4();
        // どの操作も、正しい部分は今と違う形にしてある（途中まで書けば姿が変わる）
        for (what, op, expected) in [
            (
                "知らない移し先",
                LayoutOp::Move {
                    project_ids: vec![b],
                    group_id: Some(unknown),
                },
                GroupRefusal::Unknown,
            ),
            (
                "知らない枠",
                moving(vec![b, unknown]),
                GroupRefusal::Unknown,
            ),
            ("枠が2回", moving(vec![b, b]), GroupRefusal::Duplicate(b)),
            (
                "設定フォルダ",
                moving(vec![b, harness]),
                GroupRefusal::Harness(harness),
            ),
            (
                "知らないグループ",
                LayoutOp::Groups {
                    group_ids: vec![二, 一, unknown],
                },
                GroupRefusal::Unknown,
            ),
            (
                "グループが2回",
                LayoutOp::Groups {
                    group_ids: vec![二, 二],
                },
                GroupRefusal::Duplicate(二),
            ),
        ] {
            let refused = db::project_groups::apply_layout(db_, db::LOCAL_ACCOUNT_ID, &op)
                .await
                .expect("読めること");
            assert_eq!(refused, Err(expected), "[{}] {what}", backend.name);
            assert_eq!(
                グループの姿(db_).await,
                before,
                "[{}] {what}: 断ったのに書かれた",
                backend.name
            );
        }

        for (what, ids, expected) in [
            ("知らない枠", vec![b, unknown], GroupRefusal::Unknown),
            ("同じ枠が2回", vec![b, b], GroupRefusal::Duplicate(b)),
            (
                "設定フォルダ",
                vec![b, harness],
                GroupRefusal::Harness(harness),
            ),
        ] {
            let refused = db::project_groups::create(db_, db::LOCAL_ACCOUNT_ID, "三", &ids, 1)
                .await
                .expect("読めること");
            assert_eq!(refused, Err(expected), "[{}] {what}", backend.name);
            assert_eq!(
                グループの姿(db_).await,
                before,
                "[{}] {what}: 断ったのにグループか所属が書かれた",
                backend.name
            );
        }

        let taken = db::project_groups::create(db_, db::LOCAL_ACCOUNT_ID, " 一 ", &[b], 1)
            .await
            .expect("読めること");
        assert_eq!(taken, Err(GroupRefusal::NameTaken("一".to_string())));
        let taken = db::project_groups::rename(db_, db::LOCAL_ACCOUNT_ID, 二, "一")
            .await
            .expect("読めること");
        assert_eq!(taken, Err(GroupRefusal::NameTaken("一".to_string())));
        assert_eq!(グループの姿(db_).await, before, "[{}]", backend.name);
        let reserved = db::project_groups::create(db_, db::LOCAL_ACCOUNT_ID, " ハーネス ", &[b], 1)
            .await
            .expect("読めること");
        assert_eq!(reserved, Err(GroupRefusal::ReservedName("ハーネス")));
        let reserved = db::project_groups::rename(db_, db::LOCAL_ACCOUNT_ID, 二, "グループなし")
            .await
            .expect("読めること");
        assert_eq!(reserved, Err(GroupRefusal::ReservedName("グループなし")));
        assert_eq!(グループの姿(db_).await, before, "[{}]", backend.name);
        db::project_groups::rename(db_, db::LOCAL_ACCOUNT_ID, 一, "一")
            .await
            .expect("書けること")
            .expect("同じ名前への付け直しは通ること");
        backend.finish().await;
    }
}

#[tokio::test]
async fn 並べ直しが書いている途中で落ちても_半分だけは残らない() {
    use sea_orm::ConnectionTrait as _;

    for backend in common::backends("group-atomic").await {
        // 途中で落とす仕掛けは SQLite の書き方なので、SQLite だけで見る
        if backend.name != "sqlite" {
            backend.finish().await;
            continue;
        }
        let db_ = &backend.db;
        let a = 枠を足す(db_, "/dev/a").await;
        let b = 枠を足す(db_, "/dev/b").await;
        グループを作る(db_, "一", &[]).await;
        let 二 = グループを作る(db_, "二", &[]).await;
        let before = グループの姿(db_).await;
        db_.execute_unprepared(
            "CREATE TRIGGER boom BEFORE UPDATE OF group_id ON projects \
             WHEN NEW.path = '/dev/b' BEGIN SELECT RAISE(ABORT, 'boom'); END",
        )
        .await
        .expect("仕掛けを置けること");

        // /dev/a を書いた後、/dev/b で落ちる
        let outcome = db::project_groups::apply_layout(
            db_,
            db::LOCAL_ACCOUNT_ID,
            &db::project_groups::LayoutOp::Move {
                project_ids: vec![a, b],
                group_id: Some(二),
            },
        )
        .await;
        assert!(outcome.is_err(), "仕掛けが効いていること");
        assert_eq!(グループの姿(db_).await, before, "半分だけ書かれた");
        backend.finish().await;
    }
}

#[tokio::test]
async fn グループを消しても枠は残り_設定フォルダへ移した枠はグループから外れる() {
    for backend in common::backends("group-remove").await {
        let db_ = &backend.db;
        let a = 枠を足す(db_, "/dev/a").await;
        let b = 枠を足す(db_, "/dev/b").await;
        let 一 = グループを作る(db_, "一", &[a]).await;
        グループを作る(db_, "二", &[b]).await;

        db::project_groups::remove(db_, db::LOCAL_ACCOUNT_ID, 一)
            .await
            .expect("書けること")
            .expect("断られないこと");
        let row = db::projects::get(db_, db::LOCAL_ACCOUNT_ID, a)
            .await
            .expect("読めること")
            .expect("枠が残っていること");
        assert_eq!(row.group_id, None, "[{}]", backend.name);

        let moved = db::projects::add_with_kind(
            db_,
            db::LOCAL_ACCOUNT_ID,
            None,
            "/dev/b",
            ProjectKind::Harness,
            2,
        )
        .await
        .expect("移せること");
        assert_eq!(
            (moved.id, moved.group_id),
            (b, None),
            "[{}] 返る行がグループに残っている",
            backend.name
        );
        let back = db::projects::add(db_, db::LOCAL_ACCOUNT_ID, None, "/dev/b", 3)
            .await
            .expect("戻せること");
        assert_eq!(
            back.group_id, None,
            "[{}] 記録がグループに残っている",
            backend.name
        );
        let (groups, _) = グループの姿(db_).await;
        assert_eq!(
            groups,
            vec![("二".to_string(), 1)],
            "[{}] 空になったグループは残ること",
            backend.name
        );
        backend.finish().await;
    }
}

#[tokio::test]
async fn グループの移行は下げて上げ直せる() {
    for backend in common::backends("group-migrate").await {
        let version = db::migration_names()
            .into_iter()
            .position(|name| name.contains("project_groups"))
            .expect("グループのマイグレーションが一覧に居ること");
        let steps = (db::migration_names().len() - version) as u32;
        let a = 枠を足す(&backend.db, "/dev/a").await;
        グループを作る(&backend.db, "一", &[a]).await;

        db::rollback_migrations(&backend.db, steps)
            .await
            .unwrap_or_else(|err| panic!("[{}] 下げられない: {err}", backend.name));
        assert!(
            db::projects::list(&backend.db, db::LOCAL_ACCOUNT_ID)
                .await
                .is_err(),
            "[{}] 列が落ちていない",
            backend.name
        );

        let again = db::connect(&backend.url)
            .await
            .unwrap_or_else(|err| panic!("[{}] 上げ直せない: {err}", backend.name));
        let rows = db::projects::list(&again, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        assert_eq!(rows.len(), 1, "[{}] 枠が消えた", backend.name);
        assert_eq!(rows[0].group_id, None, "[{}]", backend.name);
        assert!(
            db::project_groups::list(&again, db::LOCAL_ACCOUNT_ID)
                .await
                .expect("読めること")
                .is_empty(),
            "[{}]",
            backend.name
        );
        again.close().await.ok();
        backend.finish().await;
    }
}

#[tokio::test]
async fn グループの順と枠の順の要求を同時に流しても_番号は重ならず両方の変更が残る() {
    for backend in common::backends("group-reorder-overlap").await {
        let db_ = &backend.db;
        let mut harness = Vec::new();
        for path in ["/home/example/.claude", "/home/example/.codex"] {
            let row = db::projects::add_with_kind(
                db_,
                db::LOCAL_ACCOUNT_ID,
                None,
                path,
                ProjectKind::Harness,
                1,
            )
            .await
            .expect("足せること");
            harness.push(row.id);
        }
        let a = 枠を足す(db_, "/dev/a").await;
        let b = 枠を足す(db_, "/dev/b").await;
        let 一 = グループを作る(db_, "一", &[a]).await;
        let 二 = グループを作る(db_, "二", &[b]).await;
        db::projects::reorder(db_, db::LOCAL_ACCOUNT_ID, &[a, b, harness[0], harness[1]])
            .await
            .expect("書けること")
            .expect("通ること");

        // 枠の順を先に走らせる。読んでから書くまでの間に、グループの順の取引が割り込める形
        let swapped = [harness[1], harness[0]];
        let groups = db::project_groups::LayoutOp::Groups {
            group_ids: vec![二, 一],
        };
        let (reordered, laid_out) = tokio::join!(
            db::projects::reorder(db_, db::LOCAL_ACCOUNT_ID, &swapped),
            db::project_groups::apply_layout(db_, db::LOCAL_ACCOUNT_ID, &groups),
        );
        reordered.expect("書けること").expect("通ること");
        laid_out.expect("書けること").expect("通ること");

        let rows = db::projects::list(db_, db::LOCAL_ACCOUNT_ID)
            .await
            .expect("読めること");
        let order_of = |kind: &str| -> Vec<(&str, i32)> {
            rows.iter()
                .filter(|row| row.kind == kind)
                .map(|row| (row.path.as_str(), row.position))
                .collect()
        };
        let projects = order_of("project");
        assert_eq!(
            projects.iter().map(|each| each.0).collect::<Vec<_>>(),
            vec!["/dev/b", "/dev/a"],
            "[{}] グループの順の変更が消えた: {projects:?}",
            backend.name
        );
        assert!(
            projects[0].1 < projects[1].1,
            "[{}] 番号が重なった: {projects:?}",
            backend.name
        );
        assert_eq!(
            order_of("harness")
                .iter()
                .map(|each| each.0)
                .collect::<Vec<_>>(),
            vec!["/home/example/.codex", "/home/example/.claude"],
            "[{}] 枠の順の変更が消えた",
            backend.name
        );
        backend.finish().await;
    }
}

/// 書く側と読む側の接続（[`db::Connections`]）。**ファイルの SQLite だけの性質**なので、
/// `common::backends` は使わず、ここで自分のファイルを開く。
mod 読む側の接続 {
    use super::*;
    use protocol::AnnotationTarget;
    use sea_orm::TransactionTrait as _;
    use server_core::registry::{NoticeLimits, SessionRegistry};
    use std::{path::PathBuf, time::Duration};
    use uuid::Uuid;

    /// 読むだけの口が全部返るまでに許す時間。待たされる形だと、接続の取り合いで30秒掛かる。
    const DEADLINE: Duration = Duration::from_secs(2);

    async fn open_file(label: &str) -> (PathBuf, db::Connections) {
        let dir = std::env::temp_dir().join(format!(
            "agentdashboard-test-readers-{label}-{}",
            Uuid::new_v4().simple()
        ));
        let url = format!("sqlite://{}", dir.join("dashboard.db").display());
        let connections = db::open(&url).await.expect("開けること");
        (dir, connections)
    }

    #[tokio::test]
    async fn 書き込みが終わらない間でも読むだけの口は返る() {
        let (dir, connections) = open_file("stall").await;
        let account = db::LOCAL_ACCOUNT_ID;
        let card_id = CardId::new();
        seed_session(connections.write(), card_id).await;
        let registry =
            SessionRegistry::load(connections.clone(), 10, None, NoticeLimits::default())
                .await
                .expect("記録層を立てられること");

        // 書く側の接続を握ったまま、1件書いて終わらせない（ディスクで詰まった書き込みの代わり）
        let held = connections.write().begin().await.expect("握れること");
        entity::project_groups::Entity::insert(entity::project_groups::ActiveModel {
            id: Set(Uuid::new_v4()),
            account_id: Set(account),
            name: Set("書きかけ".to_string()),
            position: Set(0),
            created_at: Set(1),
        })
        .exec(&held)
        .await
        .expect("書けること");

        let groups = tokio::time::timeout(DEADLINE, async {
            let reader = registry.reader();
            db::projects::list(reader, account)
                .await
                .expect("PJT の一覧を読めること");
            db::notices::list_page(reader, account, None, 10)
                .await
                .expect("お知らせの一覧を読めること");
            db::notices::unread_count(reader, account)
                .await
                .expect("未読の数を読めること");
            registry
                .memo_list(account, AnnotationTarget::Global)
                .await
                .expect("メモの一覧を読めること");
            assert!(
                registry
                    .transcript_page(account, card_id, None, 10)
                    .await
                    .is_ok(),
                "会話のページを読めること"
            );
            settings::intervals(reader, account)
                .await
                .expect("設定を読めること");
            db::project_groups::list(reader, account)
                .await
                .expect("グループの一覧を読めること")
        })
        .await
        .expect("★書き込みを待たせている間に、読むだけの口が返っていない");
        assert!(groups.is_empty(), "書き終わっていないぶんが見えている");

        held.commit().await.expect("書き終えられること");
        let groups = db::project_groups::list(registry.reader(), account)
            .await
            .expect("読めること");
        assert_eq!(groups.len(), 1, "書き終わったぶんが読む側に見えていない");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn 読む側の接続で書こうとしても断られる() {
        let (dir, connections) = open_file("query-only").await;
        let key = "読む側の試し";

        let refused = settings::put(
            connections.read(),
            db::LOCAL_ACCOUNT_ID,
            key,
            serde_json::json!(1),
        )
        .await
        .expect_err("★読む側の接続で書けてしまった");
        assert!(refused.to_string().contains("readonly"), "実際: {refused}");

        // 同じ書き方が書く側では通る（断られた理由が、書き方の誤りではないことを見る）
        settings::put(
            connections.write(),
            db::LOCAL_ACCOUNT_ID,
            key,
            serde_json::json!(1),
        )
        .await
        .expect("書く側では書けること");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
