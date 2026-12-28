//! 構造化履歴の**読みキャッシュ**（セルフホスト化設計§3-3）。
//!
//! # 真実は DB。ここは書き抜けの写し
//!
//! 初期実装では、この窓が履歴の持ち主だった——メモリに直近ぶんを持ち、そこから落ちた
//! 範囲はパーサに JSONL を読み直してもらう（`read_range`）という作り。フェーズ2 で
//! **DB が真実**になったので、窓は「いま書いたばかりのぶんを、DB へ問い合わせずに
//! 返すための写し」へ格下げになった（設計§3-3）。
//!
//! そのため、初期実装で持っていた**まばらな索引と `Anchor` は消えている**。
//! 遡りはバイト位置ではなく `seq` の順で DB に聞く（[`crate::db::transcript::page`]）ので、
//! 「ウィンドウから落ちたノードの位置を覚えておく」必要が無くなった。
//!
//! # 窓が空でも困らない
//!
//! サーバを再起動すると窓は空になるが、履歴は DB に残っている。復元のときに DB から
//! 直近ぶんを詰め直すので（[`crate::registry::SessionRegistry`]）、購読を始めた
//! クライアントには同じものが届く。

use protocol::ws::ServerMessage;
use protocol::{CardId, Node, TreeNode};
use std::collections::VecDeque;

/// 画面が受け取った直後に捨てる記録の種類。**送る前に中身（`raw`）を空にする**——
/// 履歴の JSON の約3分の1がこれで、送って読ませて捨てさせていた（画面が固まる元）。
///
/// 画面の `web/src/lib/readableNodes.ts` の `BACKSTAGE_RECORDS` と同じ一覧でなければならない
/// （食い違うと `crates/core/tests/backstage.rs` が落ちる）。片方にしか無い種類は、画面に
/// 出るのに中身が空になるか、空にできるのに送り続けるかのどちらかになる。
pub const BACKSTAGE_RECORDS: &[&str] = &[
    "api-request",
    "api-request-blob",
    "api-request-route",
    "api-request-shape",
    "atis-latch",
    "session-owner",
    "call-started",
    "tools-used",
    "data-flow-records",
    "data-flow-incomplete",
    "derived-from",
    "cost-state",
    "custom-title",
    "agent-name",
];

/// 履歴の写しを分けて送るときの、1通の JSON の上限の目安（バイト）。
///
/// 画面は1通を丸ごと読んでから次のことができるので、大きい1通はその間ずっと固まる。
/// **1件でこれを超える行は、1件で1通**にする（行は割れない）。
pub const HISTORY_MESSAGE_BYTES: usize = 512 * 1024;

fn is_backstage(node: &Node) -> bool {
    matches!(node, Node::Unknown { record_type, .. } if BACKSTAGE_RECORDS.contains(&record_type.as_str()))
}

/// 画面へ送る形の行。捨てられる種類は中身だけを空にし、行そのもの（親子のつながりと
/// 件数の数え方に要る）は残す。**中身を写してから消さない**——大きいのは中身だけである。
pub(crate) fn for_screen(node: &TreeNode) -> TreeNode {
    match &node.node {
        Node::Unknown { record_type, .. } if is_backstage(&node.node) => TreeNode {
            id: node.id.clone(),
            parent: node.parent.clone(),
            node: Node::Unknown {
                record_type: record_type.clone(),
                raw: serde_json::Value::Null,
            },
            ts: node.ts,
            branch: node.branch,
        },
        _ => node.clone(),
    }
}

/// 追記の便を画面向けに作り直す。**削るものが無ければ `None`**（元の便をそのまま使う）。
pub(crate) fn screen_message(message: &ServerMessage) -> Option<ServerMessage> {
    match message {
        ServerMessage::TranscriptAppend {
            card_id,
            nodes,
            snapshot,
            more,
        } if nodes.iter().any(|node| is_backstage(&node.node)) => {
            Some(ServerMessage::TranscriptAppend {
                card_id: *card_id,
                nodes: nodes.iter().map(for_screen).collect(),
                snapshot: *snapshot,
                more: *more,
            })
        }
        _ => None,
    }
}

/// 履歴の写しを、[`HISTORY_MESSAGE_BYTES`] を超えない追記の便（JSON）へ分ける。
///
/// 並びは変えない。最後の便以外に `more` を立てる。**取り出した行はその場で JSON にして
/// 手放す**ので、写しと JSON を丸ごと二重には持たない。
pub fn history_messages(
    card_id: CardId,
    nodes: Vec<TreeNode>,
) -> impl Iterator<Item = String> + Send {
    // 便の外側は型から作る。欄の名前や並びを手で書くと、型を変えたときにずれる
    let envelope = move |more: Option<bool>, items: &str| {
        let empty = serde_json::to_string(&ServerMessage::TranscriptAppend {
            card_id,
            nodes: Vec::new(),
            snapshot: Some(true),
            more,
        })
        .expect("自分の型は必ず JSON へ直せる");
        empty.replacen("\"nodes\":[]", &format!("\"nodes\":[{items}]"), 1)
    };
    // 中身の無い便の長さぶんを、行に使える量から引く
    let room = HISTORY_MESSAGE_BYTES.saturating_sub(envelope(Some(true), "").len());
    let mut rest = nodes.into_iter().filter_map(|node| {
        serde_json::to_string(&node)
            .map_err(|err| tracing::error!("履歴の行をシリアライズできません: {err}"))
            .ok()
    });
    let mut carried: Option<String> = None;
    std::iter::from_fn(move || {
        let mut items = carried.take().or_else(|| rest.next())?;
        for next in rest.by_ref() {
            if items.len() + 1 + next.len() > room {
                carried = Some(next);
                return Some(envelope(Some(true), &items));
            }
            items.push(',');
            items.push_str(&next);
        }
        Some(envelope(None, &items))
    })
}

/// 直近ぶんだけを持つ窓。
#[derive(Debug)]
pub struct TranscriptWindow {
    limit: usize,
    nodes: VecDeque<TreeNode>,
}

impl TranscriptWindow {
    pub fn new(limit: usize) -> Self {
        Self {
            limit: limit.max(1),
            nodes: VecDeque::new(),
        }
    }

    /// 直近ぶんで満たす（DB から復元するときに使う）。
    pub fn fill(&mut self, nodes: Vec<TreeNode>) {
        self.nodes = nodes.into();
        self.trim();
    }

    /// ノードを取り込む。**同じIDは上書き**する（設計§4 の upsert 契約）。
    pub fn append(&mut self, incoming: &[TreeNode]) {
        for node in incoming {
            // 更新の対象になるのはほぼ直近のノード（ツールコールの結果）なので、
            // 後ろから探すと実質1回で当たる
            match self.nodes.iter_mut().rev().find(|held| held.id == node.id) {
                Some(slot) => *slot = node.clone(),
                None if matches!(
                    node.node,
                    Node::Subagent {
                        progress: Some(_),
                        ..
                    }
                ) => {}
                None => self.nodes.push_back(node.clone()),
            }
        }
        self.trim();
    }

    /// いま持っているぶんの写し（中身もそのまま）。
    pub fn snapshot(&self) -> Vec<TreeNode> {
        self.nodes.iter().cloned().collect()
    }

    /// 画面へ送る写し。捨てられる中身は**写す前に**落とす（[`for_screen`]）。
    pub(crate) fn screen_snapshot(&self) -> Vec<TreeNode> {
        self.nodes.iter().map(for_screen).collect()
    }

    /// 巻き戻り（`/rewind`）を受けて全部捨てる。
    pub fn clear(&mut self) {
        self.nodes.clear();
    }

    pub fn len(&self) -> usize {
        self.nodes.len()
    }

    pub fn is_empty(&self) -> bool {
        self.nodes.is_empty()
    }

    fn trim(&mut self) {
        while self.nodes.len() > self.limit {
            self.nodes.pop_front();
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;
    use protocol::{NodeId, SubagentOutcome, SubagentProgress, ToolStatus};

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

    fn agent_node(id: &str, progressed: bool) -> TreeNode {
        TreeNode {
            id: NodeId(id.to_string()),
            parent: None,
            node: Node::Subagent {
                agent_type: "Explore".to_string(),
                spawn_depth: 1,
                progress: progressed.then_some(SubagentProgress {
                    outcome: SubagentOutcome::Completed,
                    started_at: 1,
                    last_at: 2,
                    tool_count: 0,
                    model: None,
                    effort: None,
                }),
            },
            ts: 0,
            branch: 0,
        }
    }

    fn record_node(id: &str, parent: Option<&str>, record_type: &str) -> TreeNode {
        TreeNode {
            id: NodeId(id.to_string()),
            parent: parent.map(|id| NodeId(id.to_string())),
            node: Node::Unknown {
                record_type: record_type.to_string(),
                raw: serde_json::json!({ "body": "中身" }),
            },
            ts: 7,
            branch: 2,
        }
    }

    #[test]
    fn 画面が捨てる種類は中身だけを空にする() {
        let dropped = record_node("b", Some("a"), "api-request-blob");
        let kept = record_node("k", Some("a"), "attachment");
        let mut window = TranscriptWindow::new(10);
        window.append(&[text_node("a"), dropped.clone(), kept.clone()]);

        let sent = window.screen_snapshot();
        let mut emptied = dropped;
        emptied.node = Node::Unknown {
            record_type: "api-request-blob".to_string(),
            raw: serde_json::Value::Null,
        };
        assert_eq!(sent, [text_node("a"), emptied, kept]);
        assert_ne!(window.snapshot(), sent, "手元の記録は変えない");
    }

    fn parse(card_id: CardId, message: &str) -> (Vec<TreeNode>, Option<bool>) {
        match serde_json::from_str(message).expect("読めること") {
            ServerMessage::TranscriptAppend {
                card_id: got,
                nodes,
                snapshot,
                more,
            } => {
                assert_eq!(got, card_id);
                assert_eq!(snapshot, Some(true));
                (nodes, more)
            }
            other => panic!("追記ではない: {other:?}"),
        }
    }

    fn sized_node(id: &str, bytes: usize) -> TreeNode {
        let mut node = text_node(id);
        node.node = Node::AssistantText {
            text: "あ".repeat(bytes / 3),
            error: false,
        };
        node
    }

    #[test]
    fn 大きい写しは上限を超えない便へ並び順のまま分ける() {
        let card_id = CardId::new();
        let mut nodes: Vec<TreeNode> = (0..40)
            .map(|i| sized_node(&format!("n{i}"), 100 * 1024))
            .collect();
        // 1件で上限を超える行は、1件で1通になる
        nodes.insert(20, sized_node("huge", HISTORY_MESSAGE_BYTES * 2));
        let messages: Vec<String> = history_messages(card_id, nodes.clone()).collect();

        assert!(messages.len() > 5, "分かれていない: {}", messages.len());
        let mut joined = Vec::new();
        for (at, message) in messages.iter().enumerate() {
            let (part, more) = parse(card_id, message);
            assert!(
                message.len() <= HISTORY_MESSAGE_BYTES || part.len() == 1,
                "上限を超えた便に {} 件（{} バイト）",
                part.len(),
                message.len()
            );
            assert_eq!(more, (at + 1 < messages.len()).then_some(true), "{at} 通目");
            joined.extend(part);
        }
        assert_eq!(joined, nodes);
    }

    #[test]
    fn 小さい写しは1通で空の写しは送らない() {
        let card_id = CardId::new();
        let nodes = vec![text_node("a"), text_node("b")];
        let messages: Vec<String> = history_messages(card_id, nodes.clone()).collect();
        assert_eq!(messages.len(), 1);
        assert_eq!(parse(card_id, &messages[0]), (nodes, None));
        assert_eq!(history_messages(card_id, Vec::new()).count(), 0);
    }

    #[test]
    fn 窓に無い状態つきの相手の行は足さない() {
        let mut window = TranscriptWindow::new(3);
        let held = [text_node("a"), text_node("b"), text_node("c")];
        window.append(&held);
        window.append(&[agent_node("agent:x", true)]);
        assert_eq!(window.snapshot(), held);
    }

    #[test]
    fn 取り付けの行は足し_状態つきの行で上書きする() {
        let mut window = TranscriptWindow::new(3);
        window.append(&[agent_node("agent:x", false)]);
        window.append(&[agent_node("agent:x", true)]);
        assert_eq!(window.snapshot(), [agent_node("agent:x", true)]);
    }

    fn tool_node(id: &str, status: ToolStatus) -> TreeNode {
        TreeNode {
            id: NodeId(id.to_string()),
            parent: None,
            node: Node::ToolCall {
                name: "Bash".to_string(),
                input: serde_json::Value::Null,
                result: None,
                status,
                subagent: None,
            },
            ts: 0,
            branch: 0,
        }
    }

    #[test]
    fn 同じIDのノードは上書きされる() {
        // ツールコールは結果が届いた時点で同じIDで送り直される（upsert 契約）
        let mut window = TranscriptWindow::new(100);
        window.append(&[tool_node("t1", ToolStatus::Pending)]);
        window.append(&[tool_node("t1", ToolStatus::Ok)]);

        assert_eq!(window.len(), 1, "二重に積まれていない");
        match &window.snapshot()[0].node {
            Node::ToolCall { status, .. } => assert_eq!(*status, ToolStatus::Ok),
            other => panic!("ToolCall ではない: {other:?}"),
        }
    }

    #[test]
    fn 上限を超えたら古い方から捨てる() {
        let mut window = TranscriptWindow::new(3);
        for index in 0..5 {
            window.append(&[text_node(&format!("n{index}"))]);
        }
        let ids: Vec<String> = window
            .snapshot()
            .into_iter()
            .map(|node| node.id.0)
            .collect();
        assert_eq!(ids, ["n2", "n3", "n4"], "末尾が残る");
    }

    #[test]
    fn 復元しても上限は守られる() {
        // DB から詰め直すとき、窓より多い件数を渡されても膨らませない
        let mut window = TranscriptWindow::new(2);
        window.fill(vec![text_node("a"), text_node("b"), text_node("c")]);
        let ids: Vec<String> = window
            .snapshot()
            .into_iter()
            .map(|node| node.id.0)
            .collect();
        assert_eq!(ids, ["b", "c"]);
    }

    #[test]
    fn 巻き戻りで全部捨てられる() {
        let mut window = TranscriptWindow::new(100);
        window.append(&[text_node("n1")]);
        window.clear();
        assert!(window.is_empty());
    }
}
