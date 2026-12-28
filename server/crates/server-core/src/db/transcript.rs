//! 構造化履歴の読み書き（セルフホスト化設計§3-2・§3-3）。
//!
//! # 遡りはファイルではなく DB から作る
//!
//! これまでは、メモリの窓から落ちた範囲をパーサに JSONL を読み直してもらっていた
//! （初期実装§4 の `read_range`）。セルフホストでは**サーバに JSONL が存在しない**ので、
//! その手は使えない。DB を真実にすると、副産物としてパーサが縮退していても遡れる
//! ようになる——「これ以上遡れません（503）」が消える、という改善（§3-3）。
//!
//! # 同じIDは上書き
//!
//! ツールコールは結果が届いた時点で**同じIDで送り直される**（初期実装§4 の upsert 契約）。
//! 再送（§6-1）の重複もここで吸収される。主キー `(card_id, node_id)` があるので、
//! 「重複しないこと」は約束ではなく機構になっている。

use super::entity::transcript_nodes;
use protocol::{CardId, Node, NodeId, SubagentOutcome, SubagentProgress, TreeNode};
use sea_orm::sea_query::OnConflict;
use sea_orm::{
    ActiveValue::Set, ColumnTrait, ConnectionTrait, DbBackend, DbErr, EntityTrait, QueryFilter,
    QueryOrder, QuerySelect,
};
use std::collections::{HashMap, HashSet};

const AGENT_PREFIX: &str = "agent:";
const AGENT_PREFIX_END: &str = "agent;";
const SYNTHETIC_PREFIX: &str = "synthetic:";
const IDS_PER_QUERY: usize = 500;
const BLOCK_ROWS: usize = 2_000;
const READ_ROWS_MAX: usize = 100_000;
const IDLE_BLOCKS_WHEN_COMPLETE: usize = 2;
const IDLE_BLOCKS_WITHOUT_PROGRESS: usize = 5;

pub async fn subagents<C: ConnectionTrait>(
    db: &C,
    card_id: CardId,
) -> Result<Vec<TreeNode>, DbErr> {
    let agents =
        transcript_nodes::Entity::find().filter(transcript_nodes::Column::CardId.eq(card_id.0));
    let agents = if db.get_database_backend() == DbBackend::Sqlite {
        agents
            .filter(transcript_nodes::Column::NodeId.gte(AGENT_PREFIX))
            .filter(transcript_nodes::Column::NodeId.lt(AGENT_PREFIX_END))
    } else {
        agents.filter(transcript_nodes::Column::NodeId.starts_with(AGENT_PREFIX))
    };
    let mut rows = agents.all(db).await?;
    let held: HashSet<&str> = rows.iter().map(|row| row.node_id.as_str()).collect();
    let parents: HashSet<String> = rows
        .iter()
        .filter_map(|row| row.parent.clone())
        .filter(|parent| !held.contains(parent.as_str()))
        .collect();
    rows.extend(rows_of(db, card_id, parents.into_iter().collect()).await?);
    rows.sort_by_key(|row| row.seq);
    let mut nodes: Vec<TreeNode> = rows.into_iter().map(into_node).map(trim_launch).collect();
    climb_to_agents(db, card_id, &mut nodes).await?;
    Ok(nodes)
}

async fn climb_to_agents<C: ConnectionTrait>(
    db: &C,
    card_id: CardId,
    nodes: &mut [TreeNode],
) -> Result<(), DbErr> {
    let mut links: HashMap<String, Option<String>> = HashMap::new();
    let mut level: HashSet<String> = nodes
        .iter()
        .filter(|node| !node.id.0.starts_with(AGENT_PREFIX))
        .filter_map(|node| node.parent.as_ref().map(|parent| parent.0.clone()))
        .collect();
    while !level.is_empty() {
        let wanted: Vec<String> = level
            .drain()
            .filter(|id| !id.starts_with(AGENT_PREFIX) && !links.contains_key(id))
            .collect();
        for ids in wanted.chunks(IDS_PER_QUERY) {
            let found: Vec<(String, Option<String>)> = transcript_nodes::Entity::find()
                .select_only()
                .column(transcript_nodes::Column::NodeId)
                .column(transcript_nodes::Column::Parent)
                .filter(transcript_nodes::Column::CardId.eq(card_id.0))
                .filter(transcript_nodes::Column::NodeId.is_in(ids.iter().cloned()))
                .into_tuple()
                .all(db)
                .await?;
            for (id, parent) in found {
                level.extend(parent.clone());
                links.insert(id, parent);
            }
        }
    }
    for node in nodes
        .iter_mut()
        .filter(|node| !node.id.0.starts_with(AGENT_PREFIX))
    {
        let mut seen = HashSet::new();
        let mut at = node.parent.take();
        node.parent = loop {
            match at {
                Some(id) if id.0.starts_with(AGENT_PREFIX) => break Some(id),
                Some(id) if seen.insert(id.0.clone()) => {
                    at = links.get(&id.0).cloned().flatten().map(NodeId);
                }
                _ => break None,
            }
        };
    }
    Ok(())
}

pub async fn subagent_tree<C: ConnectionTrait>(
    db: &C,
    card_id: CardId,
    node_id: &NodeId,
    limit: usize,
) -> Result<Option<(Vec<TreeNode>, bool)>, DbErr> {
    if !node_id.0.starts_with(AGENT_PREFIX) {
        return Ok(None);
    }
    let Some(agent) = transcript_nodes::Entity::find_by_id((card_id.0, node_id.0.clone()))
        .one(db)
        .await?
    else {
        return Ok(None);
    };
    let launch = match &agent.parent {
        Some(parent) => transcript_nodes::Entity::find_by_id((card_id.0, parent.clone()))
            .one(db)
            .await?
            .filter(|row| !row.node_id.starts_with(AGENT_PREFIX)),
        None => None,
    };

    let mut after = launch
        .as_ref()
        .map_or(agent.seq, |launch| launch.seq.min(agent.seq))
        - 1;
    let agent = (agent.seq, into_node(agent));
    let mut walk = Walk::new(&agent.1);
    let mut body: Vec<(i64, TreeNode)> = Vec::new();
    let cut = loop {
        let block: Vec<(String, Option<String>, i64)> = transcript_nodes::Entity::find()
            .filter(transcript_nodes::Column::CardId.eq(card_id.0))
            .filter(transcript_nodes::Column::Seq.gt(after))
            .select_only()
            .column(transcript_nodes::Column::NodeId)
            .column(transcript_nodes::Column::Parent)
            .column(transcript_nodes::Column::Seq)
            .order_by_asc(transcript_nodes::Column::Seq)
            .limit(BLOCK_ROWS as u64)
            .into_tuple()
            .all(db)
            .await?;
        if let Some((_, _, last)) = block.last() {
            after = *last;
        }
        let joined = walk.join(
            block
                .iter()
                .map(|(id, parent, _)| (id.as_str(), parent.as_deref())),
        );
        let count = joined.len();
        for row in rows_of(db, card_id, joined).await? {
            let seq = row.seq;
            let node = into_node(row);
            walk.learn(&node);
            body.push((seq, node));
        }
        if let Step::Stop { cut } = walk.judge(block.len(), count) {
            break cut;
        }
    };

    let head: Vec<(i64, TreeNode)> = launch
        .map(|launch| (launch.seq, into_node(launch)))
        .into_iter()
        .chain([agent])
        .collect();
    body.sort_by_key(|(seq, _)| *seq);
    let (mut rows, over) = fit(body, limit.saturating_sub(head.len()));
    rows.extend(head);
    rows.sort_by_key(|(seq, _)| *seq);
    Ok(Some((
        rows.into_iter().map(|(_, node)| node).collect(),
        cut || over,
    )))
}

#[derive(Debug, PartialEq, Eq)]
enum Step {
    Continue,
    Stop { cut: bool },
}

struct Walk {
    root: String,
    members: HashSet<String>,
    waiting: HashMap<String, Vec<String>>,
    agents: HashMap<String, Option<SubagentProgress>>,
    tool_calls: u64,
    latest_ts: i64,
    rows_read: usize,
    idle_blocks: usize,
}

impl Walk {
    fn new(root: &TreeNode) -> Self {
        let mut walk = Self {
            root: root.id.0.clone(),
            members: HashSet::from([root.id.0.clone()]),
            waiting: HashMap::new(),
            agents: HashMap::new(),
            tool_calls: 0,
            latest_ts: i64::MIN,
            rows_read: 0,
            idle_blocks: 0,
        };
        walk.learn(root);
        walk
    }

    fn join<'a>(
        &mut self,
        block: impl IntoIterator<Item = (&'a str, Option<&'a str>)>,
    ) -> Vec<String> {
        let mut joined = Vec::new();
        for (id, parent) in block {
            let Some(parent) = parent else {
                continue;
            };
            if !self.members.contains(parent) {
                self.waiting
                    .entry(parent.to_string())
                    .or_default()
                    .push(id.to_string());
                continue;
            }
            let mut queue = vec![id.to_string()];
            while let Some(next) = queue.pop() {
                if !self.members.insert(next.clone()) {
                    continue;
                }
                queue.extend(self.waiting.remove(&next).unwrap_or_default());
                if !next.starts_with(SYNTHETIC_PREFIX) {
                    joined.push(next);
                }
            }
        }
        joined
    }

    fn learn(&mut self, node: &TreeNode) {
        self.latest_ts = self.latest_ts.max(node.ts);
        match &node.node {
            Node::Subagent { progress, .. } => {
                self.agents.insert(node.id.0.clone(), progress.clone());
            }
            Node::ToolCall { .. } => self.tool_calls += 1,
            _ => {}
        }
    }

    fn judge(&mut self, read: usize, joined: usize) -> Step {
        self.rows_read += read;
        self.idle_blocks = if joined == 0 { self.idle_blocks + 1 } else { 0 };
        let finished = self
            .agents
            .get(&self.root)
            .and_then(Option::as_ref)
            .is_some_and(|progress| {
                progress.outcome != SubagentOutcome::Running && self.latest_ts >= progress.last_at
            });
        let complete = self.complete();
        let old = self.agents.values().any(Option::is_none);
        if complete && (finished || self.idle_blocks >= IDLE_BLOCKS_WHEN_COMPLETE)
            || old && self.idle_blocks >= IDLE_BLOCKS_WITHOUT_PROGRESS
            || read < BLOCK_ROWS
        {
            Step::Stop { cut: false }
        } else if self.rows_read >= READ_ROWS_MAX {
            Step::Stop { cut: true }
        } else {
            Step::Continue
        }
    }

    fn complete(&self) -> bool {
        let mut expected = 0;
        for progress in self.agents.values() {
            let Some(progress) = progress else {
                return false;
            };
            expected += u64::from(progress.tool_count);
        }
        self.tool_calls >= expected
    }
}

fn fit(mut rows: Vec<(i64, TreeNode)>, room: usize) -> (Vec<(i64, TreeNode)>, bool) {
    let mut over = rows.len().saturating_sub(room);
    rows.retain(|(_, node)| {
        let dropped = over > 0 && matches!(node.node, Node::Unknown { .. });
        if dropped {
            over -= 1;
        }
        !dropped
    });
    rows.drain(..over);
    (rows, over > 0)
}

async fn rows_of<C: ConnectionTrait>(
    db: &C,
    card_id: CardId,
    ids: Vec<String>,
) -> Result<Vec<transcript_nodes::Model>, DbErr> {
    let mut rows = Vec::with_capacity(ids.len());
    for chunk in ids.chunks(IDS_PER_QUERY) {
        rows.extend(
            transcript_nodes::Entity::find()
                .filter(transcript_nodes::Column::CardId.eq(card_id.0))
                .filter(transcript_nodes::Column::NodeId.is_in(chunk.iter().cloned()))
                .all(db)
                .await?,
        );
    }
    Ok(rows)
}

fn trim_launch(mut node: TreeNode) -> TreeNode {
    if let Node::ToolCall { input, result, .. } = &mut node.node {
        *input = kept(input, &["name", "description"]).unwrap_or_else(|| serde_json::json!({}));
        *result = result
            .as_ref()
            .and_then(|result| kept(result, &["isAsync", "agentId", "status"]));
    }
    node
}

fn kept(value: &serde_json::Value, keys: &[&str]) -> Option<serde_json::Value> {
    let object = value.as_object()?;
    Some(serde_json::Value::Object(
        keys.iter()
            .filter_map(|key| {
                object
                    .get(*key)
                    .map(|value| ((*key).to_string(), value.clone()))
            })
            .collect(),
    ))
}

/// このカードで次に振る番号を求める。
///
/// 起動直後や再接続後に、**続きから振る**ために要る。0 から振り直すと、既にある行と
/// 番号がぶつかって並びが壊れる。
pub async fn next_seq<C: ConnectionTrait>(db: &C, card_id: CardId) -> Result<i64, DbErr> {
    let highest: Option<i64> = transcript_nodes::Entity::find()
        .filter(transcript_nodes::Column::CardId.eq(card_id.0))
        .select_only()
        .column_as(transcript_nodes::Column::Seq.max(), "seq")
        .into_tuple()
        .one(db)
        .await?
        .flatten();
    Ok(highest.map_or(0, |seq| seq + 1))
}

/// ノードを書き込む。`seq` は `next` から順に振り、**上書きのときは触らない**。
///
/// 番号を振り直すと、結果が届いただけのツールコールが列の末尾へ飛び、画面の並びが動く。
pub async fn append<C: ConnectionTrait>(
    db: &C,
    card_id: CardId,
    nodes: &[TreeNode],
    next: &mut i64,
) -> Result<(), DbErr> {
    if nodes.is_empty() {
        return Ok(());
    }

    let rows: Vec<transcript_nodes::ActiveModel> = nodes
        .iter()
        .map(|node| {
            let seq = *next;
            *next += 1;
            transcript_nodes::ActiveModel {
                card_id: Set(card_id.0),
                node_id: Set(node.id.0.clone()),
                parent: Set(node.parent.as_ref().map(|parent| parent.0.clone())),
                ts: Set(node.ts),
                branch: Set(node.branch as i32),
                seq: Set(seq),
                payload: Set(serde_json::to_value(&node.node).unwrap_or(serde_json::Value::Null)),
            }
        })
        .collect();

    transcript_nodes::Entity::insert_many(rows)
        .on_conflict(
            OnConflict::columns([
                transcript_nodes::Column::CardId,
                transcript_nodes::Column::NodeId,
            ])
            .update_columns([
                transcript_nodes::Column::Parent,
                transcript_nodes::Column::Ts,
                transcript_nodes::Column::Branch,
                transcript_nodes::Column::Payload,
            ])
            .to_owned(),
        )
        .exec(db)
        .await?;
    Ok(())
}

/// 巻き戻り（`/rewind`）を受けて、このカードの履歴を捨てる。
pub async fn reset<C: ConnectionTrait>(db: &C, card_id: CardId) -> Result<(), DbErr> {
    transcript_nodes::Entity::delete_many()
        .filter(transcript_nodes::Column::CardId.eq(card_id.0))
        .exec(db)
        .await?;
    Ok(())
}

/// 履歴を1ページ分読む（`?before=&limit=`。設計§3-3）。
///
/// 返すのは**古い順**。`before` を省くと手元の最新ぶんになる。第2の戻り値は
/// 「さらに前があるかもしれない」。
pub async fn page<C: ConnectionTrait>(
    db: &C,
    card_id: CardId,
    before: Option<&NodeId>,
    limit: usize,
) -> Result<(Vec<TreeNode>, bool), DbErr> {
    let boundary = match before {
        Some(before) => {
            let found = transcript_nodes::Entity::find_by_id((card_id.0, before.0.clone()))
                .one(db)
                .await?;
            match found {
                Some(row) => Some(row.seq),
                // 起点が見つからない＝そのノードを知らない。遡る先も無い
                None => return Ok((Vec::new(), false)),
            }
        }
        None => None,
    };

    let mut query =
        transcript_nodes::Entity::find().filter(transcript_nodes::Column::CardId.eq(card_id.0));
    if let Some(boundary) = boundary {
        query = query.filter(transcript_nodes::Column::Seq.lt(boundary));
    }
    // 新しい側から limit+1 件取ると、「さらに前があるか」を追加の問い合わせ無しで判定できる
    let mut rows = query
        .order_by_desc(transcript_nodes::Column::Seq)
        .limit(limit as u64 + 1)
        .all(db)
        .await?;

    let has_more = rows.len() > limit;
    if has_more {
        rows.truncate(limit);
    }
    rows.reverse();
    Ok((rows.into_iter().map(into_node).collect(), has_more))
}

/// そのノードが記録にあるか。
pub async fn holds<C: ConnectionTrait>(
    db: &C,
    card_id: CardId,
    node_id: &NodeId,
) -> Result<bool, DbErr> {
    Ok(
        transcript_nodes::Entity::find_by_id((card_id.0, node_id.0.clone()))
            .one(db)
            .await?
            .is_some(),
    )
}

/// 手元にある最新ぶん（購読を始めたクライアントへ最初に送る内容）。
pub async fn latest<C: ConnectionTrait>(
    db: &C,
    card_id: CardId,
    limit: usize,
) -> Result<Vec<TreeNode>, DbErr> {
    Ok(page(db, card_id, None, limit).await?.0)
}

fn into_node(row: transcript_nodes::Model) -> TreeNode {
    TreeNode {
        id: NodeId(row.node_id),
        parent: row.parent.map(NodeId),
        // 読めない payload は捨てずに `Unknown` へ落とす。寛容パース（初期実装§3）と
        // 同じ扱いで、**表示しないことと捨てることは別**（PJTガイドライン）
        node: serde_json::from_value(row.payload.clone()).unwrap_or(Node::Unknown {
            record_type: "db-decode-failed".to_string(),
            raw: row.payload,
        }),
        ts: row.ts,
        branch: row.branch as u32,
    }
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;
    use protocol::ToolStatus;

    fn row(id: &str, ts: i64, node: Node) -> TreeNode {
        TreeNode {
            id: NodeId(id.to_string()),
            parent: None,
            node,
            ts,
            branch: 0,
        }
    }

    fn agent(id: &str, progress: Option<(SubagentOutcome, u32, i64)>) -> TreeNode {
        row(
            id,
            1,
            Node::Subagent {
                agent_type: "Explore".to_string(),
                spawn_depth: 1,
                progress: progress.map(|(outcome, tool_count, last_at)| SubagentProgress {
                    outcome,
                    started_at: 1,
                    last_at,
                    tool_count,
                    model: None,
                    effort: None,
                }),
            },
        )
    }

    fn text(id: &str, ts: i64) -> TreeNode {
        row(
            id,
            ts,
            Node::AssistantText {
                text: id.to_string(),
                error: false,
            },
        )
    }

    fn tool(id: &str) -> TreeNode {
        row(
            id,
            2,
            Node::ToolCall {
                name: "Bash".to_string(),
                input: serde_json::Value::Null,
                result: None,
                status: ToolStatus::Ok,
                subagent: None,
            },
        )
    }

    fn unknown(id: &str) -> TreeNode {
        row(
            id,
            2,
            Node::Unknown {
                record_type: "attachment".to_string(),
                raw: serde_json::Value::Null,
            },
        )
    }

    fn idle_until_stop(walk: &mut Walk) -> (usize, Step) {
        let mut blocks = 0;
        loop {
            blocks += 1;
            let step = walk.judge(BLOCK_ROWS, 0);
            if step != Step::Continue {
                return (blocks, step);
            }
        }
    }

    #[test]
    fn 合成の行は鎖には入るが中身を取らず_探しに先まで読まない() {
        let mut walk = Walk::new(&agent("agent:a", Some((SubagentOutcome::Running, 0, 9))));
        let joined = walk.join([("synthetic:1", Some("agent:a")), ("t", Some("synthetic:1"))]);
        assert_eq!(joined, ["t"]);
        assert_eq!(walk.judge(BLOCK_ROWS, joined.len()), Step::Continue);

        let far = walk.join([("synthetic:2", Some("agent:a"))]);
        assert!(far.is_empty());
        assert_eq!(walk.judge(BLOCK_ROWS, far.len()), Step::Continue);
        assert_eq!(
            idle_until_stop(&mut walk),
            (IDLE_BLOCKS_WHEN_COMPLETE - 1, Step::Stop { cut: false })
        );
    }

    #[test]
    fn 親より先に出た行は親が入った時に下まで入る() {
        let mut walk = Walk::new(&agent("agent:a", None));
        assert!(
            walk.join([("deep", Some("agent:b")), ("deeper", Some("deep"))])
                .is_empty()
        );
        let mut joined = walk.join([("agent:b", Some("call")), ("call", Some("agent:a"))]);
        joined.sort();
        assert_eq!(joined, ["agent:b", "call", "deep", "deeper"]);
    }

    #[test]
    fn 終わった相手は最後の時刻まで揃ったら止める() {
        let mut walk = Walk::new(&agent("agent:a", Some((SubagentOutcome::Completed, 1, 7))));
        walk.learn(&tool("c"));
        assert_eq!(walk.judge(BLOCK_ROWS, 1), Step::Continue);
        walk.learn(&text("t", 7));
        assert_eq!(walk.judge(BLOCK_ROWS, 1), Step::Stop { cut: false });
    }

    #[test]
    fn ツールの数が足りない間は新しい行が無くても読み進め_上限で打ち切る() {
        let mut walk = Walk::new(&agent("agent:a", Some((SubagentOutcome::Completed, 1, 1))));
        assert_eq!(
            idle_until_stop(&mut walk),
            (READ_ROWS_MAX / BLOCK_ROWS, Step::Stop { cut: true })
        );
    }

    #[test]
    fn 状態の無い古い記録は新しい行が無い区切りが続いたら止める() {
        let mut walk = Walk::new(&agent("agent:a", None));
        assert_eq!(
            idle_until_stop(&mut walk),
            (IDLE_BLOCKS_WITHOUT_PROGRESS, Step::Stop { cut: false })
        );
    }

    #[test]
    fn カードの終わりで止める() {
        let mut walk = Walk::new(&agent("agent:a", Some((SubagentOutcome::Running, 3, 1))));
        assert_eq!(walk.judge(BLOCK_ROWS - 1, 0), Step::Stop { cut: false });
    }

    #[test]
    fn 上限を超えたら知らない行から古い順に落とす() {
        let rows = || {
            vec![
                (1, text("a", 1)),
                (2, unknown("u1")),
                (3, text("b", 1)),
                (4, unknown("u2")),
            ]
        };
        let ids = |rows: &[(i64, TreeNode)]| -> Vec<String> {
            rows.iter().map(|(_, node)| node.id.0.clone()).collect()
        };
        let (kept, cut) = fit(rows(), 3);
        assert_eq!(
            (ids(&kept), cut),
            (vec!["a".into(), "b".into(), "u2".into()], false)
        );
        let (kept, cut) = fit(rows(), 2);
        assert_eq!((ids(&kept), cut), (vec!["a".into(), "b".into()], false));
        let (kept, cut) = fit(rows(), 1);
        assert_eq!((ids(&kept), cut), (vec!["b".into()], true));
    }
}
