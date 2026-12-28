//! スレッディング層 — レコードの列を、画面で掘れるツリーに組み立てる（設計§8 のパーサ中核）。
//!
//! # 表示のツリーは `parentUuid` の鎖そのものではない
//!
//! 設計§8-1 は「`uuid`/`parentUuid` でツリー連結」と書いているが、実データの `parentUuid` は
//! **会話の直線的な鎖**である（各レコードの親が直前のレコード）。これをそのまま表示の親子に
//! すると、レコード数ぶんの深さを持つ階段になり、数百レコードで完全に読めなくなる。
//! 要件が求めているのは「サブエージェント → ツールコール → 編集差分 と掘れる」表示であって、
//! 会話順の入れ子ではない。
//!
//! そこで表示の親子は**意味で決める**：
//!
//! ```text
//! 👤 ユーザのメッセージ            ← 根
//! 🤖 アシスタントの本文            ← 根（ここが「そのターンの見出し」になる）
//!   🔧 ツールコール                ← 直前のアシスタント本文の子
//!     🧩 サブエージェント          ← 起動したツールコールの子
//!       🔧 サブエージェント内のツールコール
//! ```
//!
//! `parentUuid` を捨てるわけではない。**未知種別のレコードを「どのあたりで起きたか」に
//! 置く**ために使う（[`SessionThreader::resolve`]）。ここで「表示しないが鎖には参加する」
//! 種別（`attachment` / `system`）を透過させないと、未知レコードの置き場所がずれる。
//!
//! # サブエージェントのマウントは2系統
//!
//! `subagents/` はフラットに並ぶだけで、木構造はファイル配置からは分からない。
//! `meta.json` のリンクだけが頼りで、しかも**深さによって鍵が違う**（実データで確認）。
//!
//! | 深さ | 鍵 |
//! |---|---|
//! | 1 | `toolUseId` → 親セッションの当該ツールコール |
//! | 2以上 | `parentAgentId` → 親エージェントのルートノード |
//!
//! どちらも解けないもの（`spawnDepth` すら無い meta も実在する）は**捨てずに根へ吊るす**。
//! 消すと「サブエージェントが走ったのに画面に何も出ない」という、いちばん困る形になる。

use crate::normalize::{self, Block};
use crate::parse::{Kind, Record, truncate_text};
use crate::stats::Stats;
use protocol::{
    ModelId, Node, NodeId, QueueEnd, SubagentOutcome, SubagentProgress, SubagentRef, ToolStatus,
    TreeNode,
};
use serde_json::Value;
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{Hash, Hasher};

/// `agent-*.meta.json` から読んだ、サブエージェントの素性。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentMeta {
    pub agent_id: String,
    pub agent_type: String,
    /// 深さ1のときの鍵。親セッションのツールコールIDを指す
    pub tool_use_id: Option<String>,
    /// 深さ2以上のときの鍵。親エージェントの識別子を指す
    pub parent_agent_id: Option<String>,
    /// 欠けている meta が実在するので `Option`
    pub spawn_depth: Option<u32>,
    pub transcript_path: String,
    pub finished: bool,
}

/// ツールコール1件の、結果が届くまでの状態。
#[derive(Debug, Clone)]
struct ToolCallState {
    node_id: NodeId,
    parent: Option<NodeId>,
    name: String,
    input: Value,
    result: Option<Value>,
    status: ToolStatus,
    subagent: Option<SubagentRef>,
    ts: i64,
    /// 発行した時点の会話の枝。サブエージェントはこれを引き継ぐ
    branch: u32,
    ending: Option<(i64, SubagentOutcome)>,
}

#[derive(Debug, Default)]
struct AgentRun {
    started_at: Option<i64>,
    last_at: Option<i64>,
    tools: HashSet<String>,
    stop: Option<(i64, SubagentOutcome)>,
    finished: bool,
    node: Option<TreeNode>,
    launched: bool,
    model: Option<ModelId>,
    effort: Option<String>,
    reported: Option<Reported>,
}

type Reported = (
    SubagentOutcome,
    u32,
    Option<i64>,
    Option<i64>,
    Option<ModelId>,
    Option<String>,
);

impl AgentRun {
    fn outcome(&self) -> SubagentOutcome {
        match self.stop {
            Some((at, outcome)) if self.last_at.is_none_or(|last| last <= at) => outcome,
            _ if self.finished => SubagentOutcome::Completed,
            _ => SubagentOutcome::Running,
        }
    }

    fn update(&mut self) -> Option<TreeNode> {
        let held = self.node.as_ref()?;
        let outcome = self.outcome();
        let tool_count = u32::try_from(self.tools.len()).unwrap_or(u32::MAX);
        let ended_at = self.last_at.filter(|_| outcome != SubagentOutcome::Running);
        let key = (
            outcome,
            tool_count,
            self.started_at,
            ended_at,
            self.model.clone(),
            self.effort.clone(),
        );
        if self.reported.as_ref() == Some(&key) {
            return None;
        }
        let mut node = held.clone();
        self.reported = Some(key);
        if !self.launched {
            node.ts = self.started_at.unwrap_or(node.ts);
        }
        if let Node::Subagent { progress, .. } = &mut node.node {
            *progress = Some(SubagentProgress {
                outcome,
                started_at: self.started_at.unwrap_or(node.ts),
                last_at: self.last_at.unwrap_or(node.ts),
                tool_count,
                model: self.model.clone(),
                effort: self.effort.clone(),
            });
        }
        Some(node)
    }
}

const NOTICE_OPEN: &str = "<task-notification>";
const NOTICE_CLOSE: &str = "</task-notification>";
const NOTICE_BODIES: [(&str, &str); 3] = [
    ("<summary>", "</summary>"),
    ("<result>", "</result>"),
    ("<event>", "</event>"),
];

fn task_notices(text: &str) -> Vec<(&str, SubagentOutcome)> {
    let mut found = Vec::new();
    let mut rest = text;
    while let Some(at) = rest.find(NOTICE_OPEN) {
        rest = &rest[at + NOTICE_OPEN.len()..];
        let head_end = NOTICE_BODIES
            .iter()
            .map(|(open, _)| *open)
            .chain([NOTICE_OPEN, NOTICE_CLOSE])
            .filter_map(|mark| rest.find(mark))
            .min()
            .unwrap_or(rest.len());
        let head = &rest[..head_end];
        if let Some(status) = tag_values(head, "status").first() {
            let outcome = match *status {
                "completed" => SubagentOutcome::Completed,
                "failed" => SubagentOutcome::Failed,
                "cancelled" => SubagentOutcome::Cancelled,
                "killed" | "stopped" => SubagentOutcome::Stopped,
                _ => SubagentOutcome::Unknown,
            };
            found.extend(
                tag_values(head, "task-id")
                    .into_iter()
                    .map(|id| (id, outcome)),
            );
        }
        rest = past_bodies(&rest[head_end..]);
    }
    found
}

fn past_bodies(mut rest: &str) -> &str {
    loop {
        let end = [NOTICE_OPEN, NOTICE_CLOSE]
            .iter()
            .filter_map(|mark| rest.find(mark))
            .min();
        let body = NOTICE_BODIES
            .iter()
            .filter_map(|(open, close)| rest.find(open).map(|at| (at + open.len(), *close)))
            .min_by_key(|(from, _)| *from)
            .filter(|(from, _)| end.is_none_or(|end| *from <= end));
        let Some((from, close)) = body else {
            return rest;
        };
        let Some(length) = rest[from..].find(close) else {
            return "";
        };
        rest = &rest[from + length + close.len()..];
    }
}

fn tag_values<'a>(text: &'a str, tag: &str) -> Vec<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    text.split(open.as_str())
        .skip(1)
        .filter_map(|part| part.split_once(close.as_str()))
        .map(|(value, _)| value.trim())
        .collect()
}

fn result_outcome(is_error: bool) -> SubagentOutcome {
    if is_error {
        SubagentOutcome::Failed
    } else {
        SubagentOutcome::Completed
    }
}

fn forked_agent(record: &Record) -> Option<String> {
    let result = record.tool_use_result()?;
    (result.get("status")?.as_str()? == "forked")
        .then(|| result.get("agentId")?.as_str().map(str::to_string))?
}

fn is_background_launch(record: &Record, content: &Value) -> bool {
    let marked = record
        .tool_use_result()
        .and_then(|value| value.get("isAsync"))
        .and_then(Value::as_bool)
        == Some(true);
    let text = content.as_str().or_else(|| {
        content
            .as_array()
            .and_then(|items| items.first())
            .and_then(|item| item.get("text"))
            .and_then(Value::as_str)
    });
    marked || text.is_some_and(|text| text.starts_with("Async agent launched"))
}

impl ToolCallState {
    fn to_tree_node(&self) -> TreeNode {
        TreeNode {
            id: self.node_id.clone(),
            parent: self.parent.clone(),
            node: Node::ToolCall {
                name: self.name.clone(),
                input: self.input.clone(),
                result: self.result.clone(),
                status: self.status,
                subagent: self.subagent.clone(),
            },
            ts: self.ts,
            branch: self.branch,
        }
    }
}

/// 1ファイル分の読み進み状態。
#[derive(Debug, Default)]
struct FileState {
    /// このファイルのノードがぶら下がる根。サブエージェントのファイルなら
    /// そのエージェントのルートノード、本体なら `None`（＝画面の最上位）
    root: Option<NodeId>,
    /// 直近のアシスタント本文。ツールコールはここにぶら下がる
    turn_anchor: Option<NodeId>,
    /// レコードの `uuid` → 実際に発行したノード。未知レコードの置き場所の解決に使う
    resolved: HashMap<String, Option<NodeId>>,
    /// このファイルのノードが属する会話の枝。
    ///
    /// 本体ファイルでは根が切り替わるたびに進み、サブエージェントのファイルでは
    /// 起動元のツールコールの枝で固定される。
    branch: u32,
    /// 本体ファイルで観測した「根になるユーザ発言」の数。2件目以降が巻き戻しの跡
    roots_seen: u32,
    /// **枝が親から引き継いだ履歴を伏せるか**（`枝分かれで差し替わったカードの履歴が、画面に古いまま残る`）。
    ///
    /// 枝分かれの子は親の会話を丸ごと引き継いで始まる。claude はそれを
    /// **`history-suppression` の `cause: fork_inherit`**（0行目）で「伏せろ」と伝え、
    /// **引き継いだ行だけが `forkedFrom` を持つ**。ターミナルは伏せているので、
    /// ここで伏せないと**同じカードの同じ瞬間に2つの画面が別の量の会話を見せる**。
    ///
    /// # 印が要る。`forkedFrom` だけで切ってはいけない
    ///
    /// **印を書かない版の claude がある**（実測：枝の子16件のうち6件に印が無く、
    /// `2.1.266` の3件はすべて印なし）。**印が無いときはターミナルも伏せない**ので、
    /// `forkedFrom` だけで切ると**逆向きの食い違い**——出ているものを消す——を作る。
    ///
    /// 印は「伏せろ」、`forkedFrom` は「どこまでが引き継ぎか」。役割が違う。
    suppress_inherited: bool,
    /// 画像を出したが**置き場所がまだ届いていない**ノード（画像添付 設計§21 読み替え1）。
    ///
    /// claude は本体レコード（`image` ブロック）を先に書き、置き場所は
    /// **相棒レコード**（`isMeta` ＋ `turnCompanion`）で後から書く。だから本体を
    /// 読んだ時点では絵の在り処が分からない。**同じ `promptId` の相棒が来たら、
    /// 並び順で結びつける**（`imagePasteIds` は通し番号なので鍵にしない）。
    ///
    /// # 表ではなく枠を1つだけ持つ
    ///
    /// **育たないことを型で言うため。** 表にすると、相棒が来なかったぶんの鍵とノードが
    /// [`SessionThreader`] の寿命ぶん居座る——相棒が来ない道は実在する
    /// （クリップボードから直に貼った画像）ので、放っておくと画像を含むプロンプトの数だけ
    /// 増え続ける。**このクレートは、差し替えたパーサが 8GB まで育って機械を落としかけた
    /// 歴史を持つ。**
    ///
    /// 1つで足りるのは、**レコードを1つのファイルから順に読む**ためである。claude は
    /// 本体 → 相棒 → 本体 → 相棒 と書くので、**同時に2つのプロンプトが待つ形にならない。**
    /// 新しい本体が来たら、前のぶんは相棒が来なかったものとして捨てる。
    ///
    /// **代償。** 本体（p1）→ 本体（p2）→ 相棒（p1）の順で来たら p1 は置き場所を持てない。
    /// 実測でこの順は起きないが、起きても**絵が出ないだけ**で落ちはしない
    /// （`path` が `None` の [`Node::Image`] は「手元に残っていません」と出る）。
    pending_images: Option<(String, std::collections::VecDeque<TreeNode>)>,
    /// スラッシュコマンドの本体を1つだけ覚えておく枠
    /// （`人が打っていないものを、人の発言として出さない` 設計§3-3）。
    ///
    /// `(本体レコードの uuid, 発行したノードそのもの)` を持つ。展開後の中身は
    /// **別のレコード**で来るので、届いたら**同じ ID のまま**送り直す。
    ///
    /// ノードを丸ごと覚えるのは、**名乗り・親・時刻を展開で上書きしないため**である
    /// （持ち主は本体のほうで、展開は中身を足すだけ）。
    ///
    /// # [`FileState::pending_images`] を汎用化しなかった理由
    ///
    /// **鍵が違う。** 画像は「同じ `promptId` の中での並び順」で対応を取るが、
    /// こちらは **`展開.parentUuid == 本体.uuid`** のレコード対レコードである。
    /// 1つの仕組みに載せて `promptId` を鍵にすると、**1つのプロンプトに2つコマンドを
    /// 打った形（実測131件）でフックの注入をコマンドの展開として吸い込む**（設計§3-2）。
    ///
    /// # 枠1つで足りる根拠は、画像より強い
    ///
    /// あちらは「実測でこの順序は起きない」という経験則だったが、こちらは**因果**である
    /// ——**存在しない `uuid` は参照できないので、展開が本体より先に来ることは原理的に無い。**
    /// `[本体1][展開1][本体2][展開2]` の並びも、枠1つで正しく捌ける。
    pending_command: Option<(String, TreeNode)>,
    /// 直前に出した**人の発言**（設計§15）。読まれる前に取り消されたときだけ使う。
    ///
    /// # なぜ覚えるのか
    ///
    /// 取り消しは**後から来る**（中断マーカー）。そのとき「どの発言が取り消されたか」は
    /// マーカーの `parentUuid` が指しているが、**発言のノードはもう発行済み**なので、
    /// 印を付け直すには手元に残っていないといけない。**同じ ID で送り直す**（ツールコールに
    /// 結果が付くのと同じ形）。
    ///
    /// # 枠1つで足りる
    ///
    /// 中断マーカーの `parentUuid` は**直前の発言**を指す（実測で全件が隣接）。
    /// [`FileState::pending_command`] と同じ理由で、**表にすると育つ**——取り消されない
    /// 発言のほうが圧倒的に多いので、貯めると発言の数だけ居座る。
    ///
    /// **人の発言だけ入れる。** 機械が入れた文は人が取り消す相手ではない。
    pending_human: Option<(String, TreeNode)>,
    human_children: HashMap<String, (String, NodeId)>,
    /// まだ読まれていない追加メッセージ（設計§4）。`(ノードID, 本文)` を入った順に持つ。
    ///
    /// # 育たないことを、型ではなく数で言う
    ///
    /// [`FileState::pending_images`] は枠を1つに絞ることで育たなさを型で言えたが、
    /// **こちらは行列そのものが対象**なので絞れない。代わりに [`MAX_QUEUED`] で頭打ちに
    /// する——実測の最大は8前後（アンダーフロー0件・ほぼ全セッションが深さ0で終わる）
    /// なので通常は効かず、**模型が破綻したときに画面が埋まるのを止める歯止め**である。
    ///
    /// **このクレートは、差し替えたパーサが 8GB まで育って機械を落としかけた歴史を持つ。**
    queued: std::collections::VecDeque<(NodeId, String)>,
    /// このファイルで何件目の `enqueue` か。ノードIDの通し番号（設計§3-2）。
    ///
    /// **[`SessionThreader::synthetic_id`] を使わない。** あちらは本体とサブエージェントの
    /// 全ファイルで1本の連番を共有するので、**サブエージェントのファイルが見つかる時機で
    /// 番号がずれる**。こちらはファイル内に閉じており、読む経路3つ（通常の追尾・再開時の
    /// `catch_up`・`read_range`）が**すべて先頭から食わせる**ので、読み直しても同じ ID になる。
    queue_seq: u64,
    lineage: Lineage,
    unread: Option<Unread>,
}

const NO_PROMPT: u32 = u32::MAX;

#[derive(Debug, Default)]
struct Lineage {
    said: Vec<NodeId>,
    nearest: HashMap<u128, u32>,
    live: Vec<u32>,
    marked: HashMap<u128, NodeId>,
}

#[derive(Debug, Clone, Copy)]
struct Placed {
    key: u128,
    above: u32,
    fresh: bool,
}

impl Lineage {
    fn place(&mut self, record: &Record) -> Option<Placed> {
        let key = record_key(record.uuid.as_deref()?);
        if let Some(&above) = self.nearest.get(&key) {
            return Some(Placed {
                key,
                above,
                fresh: false,
            });
        }
        let latest = self.live.last().copied().unwrap_or(NO_PROMPT);
        let parent = record.parent_uuid.as_deref().or_else(|| {
            is_compact_boundary(record)
                .then(|| record.raw.get("logicalParentUuid")?.as_str())
                .flatten()
        });
        let above = match parent {
            Some(parent) => self
                .nearest
                .get(&record_key(parent))
                .copied()
                .unwrap_or(latest),
            None if starts_over(record) => NO_PROMPT,
            None => latest,
        };
        self.nearest.insert(key, above);
        Some(Placed {
            key,
            above,
            fresh: true,
        })
    }

    fn lost_below(&self, above: u32) -> Option<NodeId> {
        let first = self
            .live
            .iter()
            .find(|&&index| above == NO_PROMPT || index > above)?;
        self.said.get(*first as usize).cloned()
    }

    fn mark(&mut self, placed: Placed) -> Option<NodeId> {
        if !placed.fresh {
            return self.marked.get(&placed.key).cloned();
        }
        let lost = self.lost_below(placed.above)?;
        self.marked.insert(placed.key, lost.clone());
        Some(lost)
    }

    fn settle(&mut self, placed: Placed, spoken: Option<NodeId>) {
        if !placed.fresh {
            return;
        }
        self.live
            .retain(|&index| placed.above != NO_PROMPT && index <= placed.above);
        let Some(node) = spoken else {
            return;
        };
        let Ok(index) = u32::try_from(self.said.len()) else {
            return;
        };
        self.said.push(node);
        self.live.push(index);
        self.nearest.insert(placed.key, index);
    }
}

#[derive(Debug)]
struct Unread {
    prompt: String,
    node: TreeNode,
    compacted: bool,
}

fn record_key(uuid: &str) -> u128 {
    let hex: String = uuid.chars().filter(|c| *c != '-').collect();
    if hex.len() == 32 {
        if let Ok(value) = u128::from_str_radix(&hex, 16) {
            return value;
        }
    }
    let mut hasher = DefaultHasher::new();
    uuid.hash(&mut hasher);
    u128::from(hasher.finish())
}

fn starts_over(record: &Record) -> bool {
    use protocol::MessageOrigin;
    record.record_type == "user"
        && !record.is_meta()
        && matches!(
            crate::origin::message_origin(record),
            MessageOrigin::Human | MessageOrigin::Unmarked | MessageOrigin::Sdk
        )
        && normalize::blocks(record)
            .iter()
            .any(|block| matches!(block, Block::UserText(_) | Block::SlashCommand { .. }))
}

fn is_compact_boundary(record: &Record) -> bool {
    record.record_type == "system"
        && record.raw.get("subtype").and_then(Value::as_str) == Some("compact_boundary")
}

#[derive(Debug, Default)]
struct HumanFork {
    key: Option<(String, String)>,
    supersedes: Option<NodeId>,
}

/// `history-suppression` のうち、**枝が親から引き継いだ履歴**を指す `cause`。
///
/// 同じ型は `migration` でも飛んでくるので、**この値だけを引き金にする**。
///
/// **公式ドキュメントにも Claude Code のナレッジにも載っていない未文書の記録型である。**
/// 仕様に頼れないので、切り方は実測に基づく——根拠は
/// `MyDocs/イシュー/枝分かれで差し替わったカードの履歴が、画面に古いまま残る/` に置いてある。
/// **形が変わったらフィクスチャの検査が落ちるようにしてある。**
const FORK_INHERIT: &str = "fork_inherit";

/// **その行が「親から引き継いだぶん」か**（`forkedFrom` を持つか）。
///
/// # 中身の型を仮定しない
///
/// 実物は **`{"sessionId": …, "messageUuid": …}` のオブジェクト**である（分岐元の会話と、
/// どの発言から分かれたかを名指しする）。**`as_str()` で取り出す書き方にしてはいけない**
/// ——オブジェクトでは `None` になり、**伏せる処理ごと黙って効かなくなる**。
///
/// # `null` は「持っていない」と読む
///
/// 鍵の有無だけで見ると、`"forkedFrom": null` を引き継ぎと判定してしまう。同じ JSONL は
/// `"parentUuid": null` を明示的に書く形式なので、**`forkedFrom` を `null` で書く版が
/// 現れたら、枝分かれ後の会話が丸ごと消える**——この直しが防ごうとしている食い違いの、
/// ちょうど逆向きになる。
fn is_forked(record: &Record) -> bool {
    matches!(record.raw.get("forkedFrom"), Some(value) if !value.is_null())
}

/// 待ち行列に同時に並べる上限（設計§4-2）。
const MAX_QUEUED: usize = 64;

/// 待ち行列の本文の上限（設計§4-2）。
///
/// 実データの `enqueue` には `<task-notification>` を丸ごと抱えたものがある
/// （フィクスチャにも実在）。畳まれるまでのあいだ抱え続けるので、ここで切る。
const MAX_QUEUED_TEXT: usize = 64 * 1024;

/// 1セッション（本体＋サブエージェント群）ぶんのスレッディング。
///
/// ツールコールとエージェントの索引は**ファイルをまたぐ**ので、ここが持つ。
/// ファイルごとに分けると、深さ1のマウント（子ファイルの meta が親ファイルの
/// ツールコールを指す）が成立しない。
#[derive(Debug, Default)]
pub struct SessionThreader {
    files: HashMap<String, FileState>,
    /// tool_use_id → ツールコールの状態
    tool_calls: HashMap<String, ToolCallState>,
    /// agentId → そのエージェントを起動したツールコールの tool_use_id
    ///
    /// 親の `toolUseResult.agentId` から作る。meta に `toolUseId` が無い場合の代替経路
    agent_to_tool_use: HashMap<String, String>,
    /// agentId → そのエージェントのルートノード
    agent_roots: HashMap<String, NodeId>,
    /// agentId → そのエージェントが属する会話の枝（深さ2以上の引き継ぎに使う）
    agent_branches: HashMap<String, u32>,
    /// マウント先がまだ決まらない meta。新しい索引が増えるたびに再挑戦する
    pending_metas: Vec<AgentMeta>,
    runs: BTreeMap<String, AgentRun>,
    launches: HashMap<String, String>,
    active_agents: HashSet<String>,
    /// `uuid` を持たない未知レコードに振る通し番号
    synthetic_seq: u64,
    /// タイムスタンプが読めなかったときの代わり（0 にすると全部がエポックへ飛ぶ）
    last_ts: i64,
    /// CLI が付けたセッションの名前（本体ファイルの `ai-title` から。設計§2-2）。
    ///
    /// **最後に読んだものが勝つ。** 同じ題は履歴に何度も書かれる（実測で1ファイルに2件）。
    session_title: Option<String>,
    /// 上の題を、前回渡してから読み直したか。
    ///
    /// **これが無いと、読むたびに報告が出る。** 報告1件はカード1枚の配り直しになり、
    /// 記録層と全ブラウザまで波及するので、変わっていないものは流さない。
    title_unreported: bool,
    stats: Stats,
}

impl SessionThreader {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn stats(&self) -> &Stats {
        &self.stats
    }

    /// そのサブエージェントのマウント先が確定しているか。
    ///
    /// 確定する前に子ファイルを読むと、中身が根へ散らばったまま固定されてしまう
    /// （親が後から決まっても、発行済みノードの親は変えられない）。読み手はこれを見て
    /// 「まだ読まない」と判断する。
    pub fn has_agent_root(&self, agent_id: &str) -> bool {
        self.agent_roots.contains_key(agent_id)
    }

    /// 前回渡してから変わったセッションの名前を取り出す。**取り出したら印が下りる。**
    ///
    /// 変わっていなければ `None`。読み手はこれを1巡に1回だけ見て、`Some` のときだけ
    /// 報告を1件出す（設計§2-2）。
    pub fn take_session_title(&mut self) -> Option<String> {
        if !self.title_unreported {
            return None;
        }
        self.title_unreported = false;
        self.session_title.clone()
    }

    /// レコード1件を取り込み、発行・更新されたノードを返す。
    ///
    /// 同じ [`NodeId`] のノードが再び返ることがある（ツールコールに結果が付いたとき）。
    /// 受け手は**上書き（upsert）**として扱うこと。
    pub fn feed_record(
        &mut self,
        source: &str,
        agent_id: Option<&str>,
        record: &Record,
    ) -> Vec<TreeNode> {
        self.stats.record();
        if record.broken {
            self.stats.parse_error();
        }
        if let Some(version) = &record.version {
            self.stats.version(version);
        }
        let ts = record.ts.unwrap_or(self.last_ts);
        self.last_ts = ts;

        let placed = (agent_id.is_none() && !record.is_sidechain)
            .then(|| self.file(source).lineage.place(record))
            .flatten();

        // **引き継ぎを伏せる指示**（0行目に来る）。ノードは作らない——会話ではなく印である
        if record.record_type == "history-suppression" {
            // **`cause` を見る。** 同じ型は `migration` でも飛んでくる（実測で1ファイル68件
            // のうち67件がそちら）。全部を引き金にすると、引き継ぎでない履歴まで消える
            if record.raw.get("cause").and_then(Value::as_str) == Some(FORK_INHERIT) {
                self.file(source).suppress_inherited = true;
            }
            // **鎖は繋いでおく**（`Kind::Transparent` と同じ）。ここで切ると、この行を
            // 親に指す後続レコードが親を見失って根へ散る
            self.keep_chain(source, record);
            return Vec::new();
        }
        // **伏せる範囲は `forkedFrom` を持つ行**。先頭から連続した塊になっている
        // （実測：印のある10件すべてで、0行目から途切れずに続く）ので、先読みは要らない。
        //
        // **読み直しが引き継ぎの塊の途中から始まると、印を見ないまま出してしまう。**
        // 塊を過ぎた位置から再開する場合は出す行が無いので実害は無く、
        // 内側から再開した場合も次の全読み直しで消える。ここでは塞がない
        if self.file(source).suppress_inherited && is_forked(record) {
            self.stats.inherited_suppressed();
            // 伏せた行も鎖には残す。**引き継ぎの最後を親に指す「枝分かれ後の最初の行」**が
            // 孤児にならないため——数えられて自己修復の判定材料を汚す
            self.keep_chain(source, record);
            return Vec::new();
        }

        // サブエージェントのファイルは、そのエージェントのルートの下に生える。
        // 一度 None で覚えてしまわないよう、根が判明した時点で必ず書き直す
        let own_file = agent_id;
        let agent_id = agent_id.or(record.agent_id.as_deref());
        if let Some(agent_id) = agent_id {
            if let Some(root) = self.agent_roots.get(agent_id).cloned() {
                self.files.entry(source.to_string()).or_default().root = Some(root);
            }
        }

        match record.kind() {
            Kind::Message => {
                self.touch_agent(own_file, record.ts);
                self.note_model(own_file, record);
                if own_file.is_none() && !record.is_sidechain && record.record_type == "assistant" {
                    self.file(source).unread = None;
                }
                self.feed_message(source, own_file, record, ts, placed)
            }
            Kind::Transparent => {
                if let Some(prompt) = record.absorbed_prompt() {
                    self.touch_agent(own_file, record.ts);
                    return self.feed_message(source, own_file, &prompt, ts, None);
                }
                if is_compact_boundary(record) {
                    if let Some(unread) = &mut self.file(source).unread {
                        unread.compacted = true;
                    }
                }
                // 表示はしないが、鎖は繋いでおく。ここで切ると、後続の未知レコードが
                // 「どのあたりで起きたか」を見失って根に散らばる
                let parent = self.resolve(source, record.parent_uuid.as_deref());
                if let Some(uuid) = &record.uuid {
                    self.file(source).resolved.insert(uuid.clone(), parent);
                }
                Vec::new()
            }
            Kind::Attribute => {
                // ツリーへの影響は Noise と同じ。違うのは**値を控えること**だけ。
                //
                // **本体のファイルだけから拾う。** 判定に使うのは引数ではなく
                // 上で合成したほう——行そのものが `agentId` を名乗ることがあるので、
                // 本体のファイルに子の行が混ざっていても弾ける（設計§2-2）
                if agent_id.is_none() {
                    if let Some(title) = record.ai_title() {
                        if self.session_title.as_deref() != Some(title) {
                            self.session_title = Some(title.to_string());
                            self.title_unreported = true;
                        }
                    }
                }
                Vec::new()
            }
            Kind::Queue => self.feed_queue(source, record, ts),
            Kind::Noise => Vec::new(),
            Kind::Unknown => self.feed_unknown(source, record, ts),
        }
    }

    pub fn take_subagent_updates(&mut self) -> Vec<TreeNode> {
        self.runs
            .values_mut()
            .filter_map(AgentRun::update)
            .collect()
    }

    pub fn set_agent_finished(&mut self, agent_id: &str, finished: bool) {
        self.run(agent_id).finished = finished;
    }

    pub fn is_agent_running(&self, agent_id: &str) -> bool {
        self.runs
            .get(agent_id)
            .is_none_or(|run| run.outcome() == SubagentOutcome::Running)
    }

    pub fn take_active_agents(&mut self) -> HashSet<String> {
        std::mem::take(&mut self.active_agents)
    }

    /// `agent-*.meta.json` を1件取り込む。
    pub fn feed_meta(&mut self, meta: AgentMeta) -> Vec<TreeNode> {
        let mut emitted = Vec::new();
        self.set_agent_finished(&meta.agent_id, meta.finished);
        self.mount_agent(&meta, &mut emitted);
        emitted
    }

    // --- 内部 ---------------------------------------------------------------

    fn file(&mut self, source: &str) -> &mut FileState {
        self.files.entry(source.to_string()).or_default()
    }

    fn run(&mut self, agent_id: &str) -> &mut AgentRun {
        self.runs.entry(agent_id.to_string()).or_default()
    }

    fn touch_agent(&mut self, agent_id: Option<&str>, ts: Option<i64>) {
        let Some(agent_id) = agent_id else {
            return;
        };
        self.active_agents.insert(agent_id.to_string());
        let run = self.run(agent_id);
        let Some(ts) = ts else {
            return;
        };
        run.started_at = Some(run.started_at.map_or(ts, |held| held.min(ts)));
        run.last_at = Some(run.last_at.map_or(ts, |held| held.max(ts)));
    }

    fn note_model(&mut self, agent_id: Option<&str>, record: &Record) {
        let Some(agent_id) = agent_id.filter(|_| record.record_type == "assistant") else {
            return;
        };
        let Some(model) = record
            .message()
            .and_then(|message| message.get("model"))
            .and_then(Value::as_str)
            .filter(|model| !model.is_empty() && !model.starts_with('<'))
        else {
            return;
        };
        let effort = record.raw.get("effort").and_then(Value::as_str);
        let run = self.run(agent_id);
        run.model = Some(ModelId::new(model));
        run.effort = effort.map(ToString::to_string);
    }

    fn stop_agent(&mut self, agent_id: &str, at: i64, outcome: SubagentOutcome) {
        let run = self.run(agent_id);
        if run.stop.is_none_or(|(held, _)| at >= held) {
            run.stop = Some((at, outcome));
        }
    }

    fn settle_launch(&mut self, tool_use_id: &str) {
        let Some(agent_id) = self.launches.get(tool_use_id).cloned() else {
            return;
        };
        if let Some((at, outcome)) = self
            .tool_calls
            .get(tool_use_id)
            .and_then(|state| state.ending)
        {
            self.stop_agent(&agent_id, at, outcome);
        }
    }

    /// **ノードは作らないが、鎖は繋いでおく**（`Kind::Transparent` と同じ手当て）。
    ///
    /// 出さない行を鎖から外すと、**その行を親に指す後続レコードが親を見失って根へ散る**。
    ///
    /// # いまの実データでは差が出ない
    ///
    /// 実物（3,597行・引き継ぎ2,162行）で**付けても外しても孤児は0件**だった。根になる
    /// レコードは親を解決しないので、伏せた行を親に指す形が現れなかったためである。
    /// **したがってこれは守りであって、いま何かを直しているわけではない。**
    ///
    /// それでも置くのは、`Kind::Transparent` が同じ理由で同じことをしており、
    /// **「出さない行は鎖に残す」を例外なく守るほうが、次に形が変わったときに強いから**である。
    /// **壊しても落ちる検査は無い**——実データに現れない以上、作れない。
    fn keep_chain(&mut self, source: &str, record: &Record) {
        let parent = self.resolve(source, record.parent_uuid.as_deref());
        if let Some(uuid) = &record.uuid {
            self.file(source).resolved.insert(uuid.clone(), parent);
        }
    }

    /// そのファイルのノードが属する会話の枝。
    fn branch_of(&self, source: &str) -> u32 {
        self.files.get(source).map_or(0, |file| file.branch)
    }

    /// レコードの `parentUuid` から、実際に発行済みのノードを引く。
    ///
    /// 透過種別を挟んでいても [`Self::feed_record`] が解決済みの値を入れているので、
    /// ここで鎖を辿る必要はない。辿らないので循環で固まる余地も無い。
    fn resolve(&mut self, source: &str, parent_uuid: Option<&str>) -> Option<NodeId> {
        let root = self.files.get(source).and_then(|file| file.root.clone());
        let Some(parent_uuid) = parent_uuid else {
            return root;
        };
        match self
            .files
            .get(source)
            .and_then(|f| f.resolved.get(parent_uuid))
        {
            Some(resolved) => resolved.clone(),
            None => {
                // 親を指しているのに親を知らない。捨てずに根へ置き、数えておく
                self.stats.orphan();
                root
            }
        }
    }

    /// スラッシュコマンドの展開後の中身なら、本体の吹き出しへ入れて送り直す
    /// （`人が打っていないものを、人の発言として出さない` 設計§3-1）。
    ///
    /// 見分ける鍵は **`展開.parentUuid == 本体.uuid`** ただ1つ。`promptId` は使わない
    /// ——1つのプロンプトにコマンドを2つ打てるので**一対多**になり、どちらの展開が
    /// どちらの本体のものか決まらない（設計§3-1）。
    ///
    /// **返したノードは、呼ぶ側が `last_emitted` に据えること。** そうすると
    /// [`Self::feed_message`] 末尾の解決で**展開の `uuid` が本体のノードを指す**ので、
    /// 展開にぶら下がる子（`attachment` など）が置き場所を見失わない（設計§5-1）。
    fn absorb_expansion(&mut self, source: &str, record: &Record, text: &str) -> Option<TreeNode> {
        // 画像の相棒はここへ来ない（あちらは `ImageSource` になる）が、念のため外す
        if !record.is_meta() || record.is_turn_companion() {
            return None;
        }
        let parent = record.parent_uuid.clone()?;
        let file = self.file(source);
        let (uuid, node) = file.pending_command.as_ref()?;
        if *uuid != parent {
            return None;
        }
        let mut node = node.clone();
        if let Node::UserMessage {
            command: Some(command),
            ..
        } = &mut node.node
        {
            command.expansion = Some(text.to_string());
        }
        // 展開は本体1つにつき1回。**受け取ったら手放す**
        file.pending_command = None;
        Some(node)
    }

    /// 読まれる前に取り消された発言へ、印を付けて**同じ ID で送り直す**（設計§15）。
    ///
    /// # 合図は3つ揃ったときだけ
    ///
    /// 1. **中断マーカーであること**（[`protocol::MessageOrigin::Interrupted`]）
    /// 2. **`interruptedMessageId` を持たないこと**——持っていれば、それは
    ///    **アシスタントが返し始めていた**ID である＝「読まれる前」ではない
    /// 3. **その `parentUuid` が、直前に出した人の発言を指していること**
    ///
    /// # 時間では判定しない
    ///
    /// 実測では分離している（持たない側は人の発言から中央値2.2秒・最大9.8、持つ側は
    /// 中央値15.9秒・最小10.4）が、**機械の速さに依存する境目を判定に使わない**——
    /// 遅い日には逆転する。**記録が名乗っているものを使う**（§1 と同じ）。
    fn mark_cancelled(
        &mut self,
        source: &str,
        record: &Record,
        origin: &protocol::MessageOrigin,
    ) -> Option<TreeNode> {
        if *origin != protocol::MessageOrigin::Interrupted {
            return None;
        }
        if record.interrupted_message_id().is_some() {
            return None;
        }
        let parent = record.parent_uuid.clone()?;
        let file = self.file(source);
        let (uuid, node) = file.pending_human.as_ref()?;
        if *uuid != parent {
            return None;
        }
        let mut node = node.clone();
        if let Node::UserMessage { cancelled, .. } = &mut node.node {
            *cancelled = true;
        }
        // 取り消しは発言1つにつき1回。**受け取ったら手放す**
        file.pending_human = None;
        Some(node)
    }

    fn withdraw_unread(
        &mut self,
        source: &str,
        record: &Record,
        origin: &protocol::MessageOrigin,
    ) -> Option<TreeNode> {
        if !matches!(
            origin,
            protocol::MessageOrigin::Human
                | protocol::MessageOrigin::Peer { .. }
                | protocol::MessageOrigin::TaskNotification
        ) {
            return None;
        }
        let prompt = record.prompt_id()?;
        let file = self.file(source);
        let unread = file.unread.as_ref()?;
        if !unread.compacted || unread.prompt == prompt {
            return None;
        }
        let mut node = file.unread.take()?.node;
        if let Node::UserMessage { cancelled, .. } = &mut node.node {
            *cancelled = true;
        }
        Some(node)
    }

    fn feed_message(
        &mut self,
        source: &str,
        agent_id: Option<&str>,
        record: &Record,
        ts: i64,
        placed: Option<Placed>,
    ) -> Vec<TreeNode> {
        let root = self.files.get(source).and_then(|file| file.root.clone());
        let blocks = normalize::blocks(record);
        // 誰が入れたか（`人が打っていないものを、人の発言として出さない` 設計§1）。
        // **レコードにつき1回だけ決める**——1レコードの中の複数ブロックは同じ出どころ
        let origin = crate::origin::message_origin(record);
        // API のエラーとして書かれたか（設計§14）。**こちらもレコードにつき1回**
        // ——印はレコードに付くので、中のブロックが何本あっても答えは同じ
        let api_error = record.is_api_error();
        let absorbed = record.is_absorbed_prompt();
        let mut image_paths = record.image_paths().into_iter();
        let image_count = blocks
            .iter()
            .filter(|block| matches!(block, Block::Image { .. }))
            .count();
        let mut image_numbers = record
            .image_numbers(image_count)
            .unwrap_or_default()
            .into_iter();
        let uuid = record.uuid.clone().unwrap_or_else(|| self.synthetic_id());
        let mut emitted = Vec::new();
        let mut last_emitted: Option<NodeId> = None;

        // 本体ファイルに `parentUuid` を持たないユーザ発言が現れたら、そこが会話の根。
        // 2件目以降は、打った発言だけを `/rewind` で分岐した跡と数えて枝の番号を進める
        // （設計§16）。機械が入れた親の無い行は、前の続きと扱う。
        // サブエージェントのファイル（root あり）と sidechain は会話の根ではない
        if root.is_none()
            && record.parent_uuid.is_none()
            && !record.is_sidechain
            && !absorbed
            && blocks
                .iter()
                // **スラッシュコマンドも会話の根になる。** セッションの1通目が
                // `/pjt_read` のような形は普通に起きるので、ここを外すと
                // `/rewind` の枝が数えられなくなる
                .any(|block| matches!(block, Block::UserText(_) | Block::SlashCommand { .. }))
            && (self.file(source).roots_seen == 0 || starts_over(record))
        {
            let file = self.file(source);
            file.roots_seen += 1;
            file.branch = file.roots_seen.saturating_sub(1);
            file.lineage.live.clear();
        }
        let branch = self.branch_of(source);
        let fork = self.human_fork_of(source, record, &origin, &blocks, root.is_none());
        let speaks = blocks
            .iter()
            .any(|block| matches!(block, Block::UserText(_) | Block::SlashCommand { .. }))
            && !blocks
                .iter()
                .any(|block| matches!(block, Block::ToolResult { .. }))
            && !matches!(
                origin,
                protocol::MessageOrigin::Injected
                    | protocol::MessageOrigin::CompactSummary
                    | protocol::MessageOrigin::Interrupted
                    | protocol::MessageOrigin::SubagentPrompt
            )
            && (origin == protocol::MessageOrigin::Human || record.prompt_id().is_some());
        let placed = placed.filter(|_| speaks && !absorbed);
        let mut lost = match placed {
            Some(placed) if fork.supersedes.is_none() => self.file(source).lineage.mark(placed),
            _ => None,
        };

        for (index, block) in blocks.into_iter().enumerate() {
            // 区切りに `#` を使わない。ノードIDは履歴の遡り（`?before=<id>`）で URL に
            // 載るため、`#` だとフラグメント扱いになって値が途中で切れる
            let node_id = NodeId(format!("{uuid}.{index}"));
            match block {
                // スラッシュコマンド。**打った形をそのまま出し、展開を待つ枠を張る**
                Block::SlashCommand { typed } => {
                    self.file(source).turn_anchor = None;
                    let retired = self.retire_matching(source, &typed, root.clone(), ts, branch);
                    emitted.extend(retired);
                    let node = TreeNode {
                        id: node_id.clone(),
                        parent: root.clone(),
                        node: Node::UserMessage {
                            text: typed.clone(),
                            origin: origin.clone(),
                            command: Some(protocol::SlashCommand {
                                typed,
                                expansion: None,
                            }),
                            cancelled: false,
                            supersedes: fork.supersedes.clone().or_else(|| lost.take()),
                        },
                        ts,
                        branch,
                    };
                    // 前の本体が展開を持たなかったぶんは、ここで手放す。**抱えたままにしない**
                    // ——展開が来ないほうが多数派である（実測で34%にしか展開が無い。設計§3-4）
                    self.file(source).pending_command =
                        record.uuid.clone().map(|uuid| (uuid, node.clone()));
                    emitted.push(node);
                    last_emitted = Some(node_id);
                }
                Block::UserText(text) => {
                    if origin == protocol::MessageOrigin::TaskNotification {
                        for (agent, outcome) in task_notices(&text) {
                            self.stop_agent(agent, ts, outcome);
                        }
                    }
                    // 展開後の中身なら、**新しい行にせず本体の吹き出しへ入れる**（設計§3-1）
                    if let Some(node) = self.absorb_expansion(source, record, &text) {
                        last_emitted = Some(node.id.clone());
                        emitted.push(node);
                        continue;
                    }
                    // 読まれる前に取り消されたなら、**取り消された発言に印を付けて
                    // 送り直す**（設計§15）。マーカー自身はこのあと普通に出す
                    // ——**記録は捨てない**（ガイドライン「「表示しない」と「捨てる」は別」）
                    if let Some(node) = self.mark_cancelled(source, record, &origin) {
                        emitted.push(node);
                    }
                    if agent_id.is_none() && !record.is_sidechain && !absorbed {
                        if origin == protocol::MessageOrigin::Interrupted {
                            self.file(source).unread = None;
                        }
                        if let Some(node) = self.withdraw_unread(source, record, &origin) {
                            emitted.push(node);
                        }
                    }
                    // 新しい指示が来たらターンが変わる。以後のツールコールは
                    // 次のアシスタント本文にぶら下がる
                    self.file(source).turn_anchor = None;
                    // **合図(a)**：待っていた同じ本文を畳む（設計§4-1）。**行列の出入り
                    // だけを見ていると足りない**——本物の `user` レコードが `dequeue` より
                    // 先に書かれる場面があり、その間ずっと同じ本文が2つ並ぶ
                    if !absorbed {
                        let retired = self.retire_matching(source, &text, root.clone(), ts, branch);
                        emitted.extend(retired);
                    }
                    let node = TreeNode {
                        id: node_id.clone(),
                        parent: root.clone(),
                        node: Node::UserMessage {
                            text,
                            origin: origin.clone(),
                            command: None,
                            cancelled: false,
                            supersedes: fork.supersedes.clone().or_else(|| lost.take()),
                        },
                        ts,
                        branch,
                    };
                    // **人が打った発言だけを1枠覚える**（設計§15）。読まれる前に止められた
                    // ときに、この枠から取り出して**同じ ID で送り直す**
                    if origin == protocol::MessageOrigin::Human {
                        self.file(source).pending_human =
                            record.uuid.clone().map(|uuid| (uuid, node.clone()));
                        if agent_id.is_none() && !record.is_sidechain && !absorbed {
                            self.file(source).unread = record.prompt_id().map(|prompt| Unread {
                                prompt: prompt.to_string(),
                                node: node.clone(),
                                compacted: false,
                            });
                        }
                    }
                    emitted.push(node);
                    last_emitted = Some(node_id);
                }
                Block::AssistantText(text) => {
                    self.file(source).turn_anchor = Some(node_id.clone());
                    emitted.push(TreeNode {
                        id: node_id.clone(),
                        parent: root.clone(),
                        node: Node::AssistantText {
                            text,
                            error: api_error,
                        },
                        ts,
                        branch,
                    });
                    last_emitted = Some(node_id);
                }
                // 送った画像。**この時点では置き場所が分からない**——相棒レコードが
                // 後から運んでくる（§21 読み替え1）。先に出しておいて、届いたら
                // 同じ ID で送り直す（ツールコールに結果が付くのと同じ形）
                Block::Image { media_type } => {
                    let node = TreeNode {
                        id: node_id.clone(),
                        parent: root.clone(),
                        node: Node::Image {
                            path: image_paths
                                .next()
                                .filter(|path| !path.is_empty())
                                .map(str::to_string),
                            media_type,
                            file_name: None,
                            number: image_numbers.next(),
                        },
                        ts,
                        branch,
                    };
                    if let Some(prompt) = record.prompt_id() {
                        let waiting = &mut self.file(source).pending_images;
                        // 別のプロンプトが待っていたなら、それは相棒が来なかったぶん。捨てる
                        match waiting {
                            Some((holding, queue)) if holding == prompt => {
                                queue.push_back(node.clone())
                            }
                            _ => {
                                let mut queue = std::collections::VecDeque::new();
                                queue.push_back(node.clone());
                                *waiting = Some((prompt.to_string(), queue));
                            }
                        }
                    }
                    emitted.push(node);
                    last_emitted = Some(node_id);
                }
                // 相棒が運んできた置き場所。**それ自体はノードにならない**——
                // 待っている画像へ合流させ、同じ ID で送り直す
                Block::ImageSource { path } => {
                    let waiting = record.prompt_id().and_then(|prompt| {
                        let slot = &mut self.file(source).pending_images;
                        // 枠が別のプロンプトを抱えていれば、この相棒の相手は居ない
                        let (_, queue) = slot.as_mut().filter(|(held, _)| held == prompt)?;
                        let node = queue.pop_front();
                        // 出し切ったら枠ごと空ける。**抱えたままにしない**
                        if queue.is_empty() {
                            *slot = None;
                        }
                        node
                    });
                    if let Some(mut node) = waiting {
                        if let Node::Image { path: slot, .. } = &mut node.node {
                            *slot = Some(path);
                        }
                        emitted.push(node);
                    }
                    // 待っている画像が無ければ**黙って捨てる**。相棒だけが届く形
                    // （本体を読み飛ばした・順序が入れ替わった）で、出せる絵は無い
                }
                Block::Thinking(text) => {
                    emitted.push(TreeNode {
                        id: node_id.clone(),
                        parent: root.clone(),
                        node: Node::Thinking { text },
                        ts,
                        branch,
                    });
                    last_emitted = Some(node_id);
                }
                Block::ToolUse { id, name, input } => {
                    let parent = self
                        .files
                        .get(source)
                        .and_then(|file| file.turn_anchor.clone())
                        .or_else(|| root.clone());
                    let state = ToolCallState {
                        node_id: node_id.clone(),
                        parent,
                        name,
                        input,
                        result: None,
                        status: ToolStatus::Pending,
                        subagent: None,
                        ts,
                        branch,
                        ending: None,
                    };
                    if let Some(agent_id) = agent_id {
                        let key = if id.is_empty() {
                            state.node_id.0.clone()
                        } else {
                            id.clone()
                        };
                        self.run(agent_id).tools.insert(key);
                    }
                    emitted.push(state.to_tree_node());
                    if !id.is_empty() {
                        self.tool_calls.insert(id, state);
                        // 新しいツールコールが増えたので、待たせている meta を再挑戦
                        self.retry_pending(&mut emitted);
                    }
                    last_emitted = Some(node_id);
                }
                Block::ToolResult {
                    tool_use_id,
                    content,
                    is_error,
                } => {
                    // 結果は自分ではノードにならず、対応するツールコールへ合流する。
                    // 同じIDのノードを結果入りで送り直す（upsert 契約）
                    if let Some(state) = self.tool_calls.get_mut(&tool_use_id) {
                        if !is_background_launch(record, &content) {
                            state.ending = Some((ts, result_outcome(is_error)));
                        }
                        // top-level の toolUseResult があればそちらを使う。Edit の
                        // structuredPatch のような差分表示に必要な情報はこちらにしかない
                        state.result = Some(match record.tool_use_result() {
                            Some(value) => normalize::truncate_value(value),
                            None => content,
                        });
                        state.status = if is_error {
                            ToolStatus::Error
                        } else {
                            ToolStatus::Ok
                        };
                        emitted.push(state.to_tree_node());
                    }
                    self.index_agent_from_result(record, &tool_use_id, &mut emitted);
                    self.settle_launch(&tool_use_id);
                    if let Some(agent_id) = forked_agent(record) {
                        self.stop_agent(&agent_id, ts, result_outcome(is_error));
                    }
                }
            }
        }

        if let Some(placed) = placed {
            let spoken = matches!(
                origin,
                protocol::MessageOrigin::Human | protocol::MessageOrigin::Unmarked
            )
            .then(|| {
                let prefix = format!("{uuid}.");
                emitted
                    .iter()
                    .find(|node| node.id.0.starts_with(&prefix))
                    .map(|node| node.id.clone())
            })
            .flatten();
            self.file(source).lineage.settle(placed, spoken);
        }

        if let Some(uuid) = &record.uuid {
            let resolved = last_emitted.or(root);
            self.file(source).resolved.insert(uuid.clone(), resolved);
        }
        self.remember_human_child(source, &fork, &emitted);
        emitted
    }

    fn human_fork_of(
        &mut self,
        source: &str,
        record: &Record,
        origin: &protocol::MessageOrigin,
        blocks: &[Block],
        main_file: bool,
    ) -> HumanFork {
        let prompt = blocks
            .iter()
            .any(|block| matches!(block, Block::UserText(_) | Block::SlashCommand { .. }));
        if !main_file || record.is_sidechain || !prompt || *origin != protocol::MessageOrigin::Human
        {
            return HumanFork::default();
        }
        let (Some(parent), Some(uuid)) = (record.parent_uuid.clone(), record.uuid.clone()) else {
            return HumanFork::default();
        };
        let known = self.file(source).human_children.get(&parent);
        let supersedes = match known {
            Some((first, node)) if *first != uuid && !record.is_absorbed_prompt() => {
                Some(node.clone())
            }
            _ => None,
        };
        HumanFork {
            key: Some((parent, uuid)),
            supersedes,
        }
    }

    fn remember_human_child(&mut self, source: &str, fork: &HumanFork, emitted: &[TreeNode]) {
        let Some((parent, uuid)) = &fork.key else {
            return;
        };
        if self.file(source).human_children.contains_key(parent) {
            return;
        }
        let prefix = format!("{uuid}.");
        let Some(first) = emitted.iter().find(|node| node.id.0.starts_with(&prefix)) else {
            return;
        };
        let first = first.id.clone();
        self.file(source)
            .human_children
            .insert(parent.clone(), (uuid.clone(), first));
    }

    fn feed_unknown(&mut self, source: &str, record: &Record, ts: i64) -> Vec<TreeNode> {
        let record_type = if record.record_type.is_empty() {
            "<壊れた行>"
        } else {
            &record.record_type
        };
        self.stats.unknown_type(record_type);

        let branch = self.branch_of(source);
        let parent = self.resolve(source, record.parent_uuid.as_deref());
        let node_id = match &record.uuid {
            Some(uuid) => NodeId(uuid.clone()),
            None => NodeId(self.synthetic_id()),
        };
        if let Some(uuid) = &record.uuid {
            self.file(source)
                .resolved
                .insert(uuid.clone(), Some(node_id.clone()));
        }
        vec![TreeNode {
            id: node_id,
            parent,
            node: Node::Unknown {
                record_type: record_type.to_string(),
                raw: record.raw.clone(),
            },
            ts,
            branch,
        }]
    }

    /// 待ち行列の出入りを行にする（設計§4・§10）。
    ///
    /// **`enqueue` だけがノードを作る。** 他は既にあるノードを `taken: true` で送り直す
    /// ——単一ノードを消す経路が経路上のどこにも無いので、消す代わりに「行にしない」で畳む。
    ///
    /// # 出しているのは「送った」ではない
    ///
    /// **`enqueue` の行が実際に JSONL へ書かれ、パーサがそれを読んだ**ことである。
    /// **送信が失敗すればこの行は書かれないので、画面が嘘をつく余地が無い。**
    ///
    /// 姉妹イシュー `送信した指示が構造化ビューにすぐ出ない` は**楽観表示**（押した瞬間に、
    /// まだ書かれていないものを出す）を「送ったと届いたは別だから」と名指しで不採用に
    /// している。**こちらはその楽観表示ではない**（設計§8）。
    fn feed_queue(&mut self, source: &str, record: &Record, ts: i64) -> Vec<TreeNode> {
        let branch = self.branch_of(source);
        let root = self.files.get(source).and_then(|file| file.root.clone());

        match record.queue_operation().unwrap_or_default() {
            "enqueue" => {
                let Some(content) = record.queue_content() else {
                    return Vec::new();
                };
                let text = truncate_text(content, MAX_QUEUED_TEXT);
                let session = record.session_id().unwrap_or_default().to_string();
                let file = self.file(source);
                let ordinal = file.queue_seq;
                file.queue_seq += 1;
                // 区切りに `#` を使わない。ノードIDは履歴の遡り（`?before=<id>`）で
                // URL に載るため、`#` だとフラグメント扱いになって値が途中で切れる
                let node_id = NodeId(format!("queue:{session}:{ordinal}"));
                file.queued.push_back((node_id.clone(), text.clone()));
                // 溢れたぶんは畳んで手放す。**抱えたままにしない**
                let mut overflow = Vec::new();
                while file.queued.len() > MAX_QUEUED {
                    if let Some(old) = file.queued.pop_front() {
                        overflow.push(old);
                    }
                }
                let mut emitted: Vec<TreeNode> = overflow
                    .into_iter()
                    .map(|(id, held)| taken_node(id, held, None, root.clone(), ts, branch))
                    .collect();
                emitted.push(TreeNode {
                    id: node_id,
                    parent: root,
                    node: Node::QueuedMessage {
                        text,
                        taken: false,
                        images: Vec::new(),
                        ended: None,
                    },
                    ts,
                    branch,
                });
                emitted
            }
            // 本文を持たないので**位置で決める**。実データでアンダーフローは0件だった
            "dequeue" => self.retire_front(source, Some(QueueEnd::Read), root, ts, branch),
            // 本文の一致で抜く（**先頭とは限らない**）。一致が無ければ最も古いものを落とす
            "remove" => {
                let ended = record
                    .raw
                    .get("reason")
                    .and_then(Value::as_str)
                    .filter(|reason| *reason == "absorbed_mid_turn")
                    .map(|_| QueueEnd::Read);
                match record.queue_content() {
                    Some(content) => self.retire_text(source, content, ended, root, ts, branch),
                    None => self.retire_front(source, ended, root, ts, branch),
                }
            }
            "popAll" => {
                let drained: Vec<_> = self.file(source).queued.drain(..).collect();
                drained
                    .into_iter()
                    .map(|(id, held)| {
                        let ended = Some(QueueEnd::Withdrawn);
                        taken_node(id, held, ended, root.clone(), ts, branch)
                    })
                    .collect()
            }
            // 知らない値は**何もしない**（設計§10）。`popAll` は分類表にもコメントにも
            // 設計文書にも無いまま実在していた（実測36件）ので、**5つ目は必ず来る**。
            // 来たときに壊れるより、無視して合図(a) に拾わせるほうがよい
            _ => Vec::new(),
        }
    }

    /// 行列の先頭を1つ畳む。
    fn retire_front(
        &mut self,
        source: &str,
        ended: Option<QueueEnd>,
        root: Option<NodeId>,
        ts: i64,
        branch: u32,
    ) -> Vec<TreeNode> {
        match self.file(source).queued.pop_front() {
            Some((id, held)) => vec![taken_node(id, held, ended, root, ts, branch)],
            None => Vec::new(),
        }
    }

    /// 本文の一致で1つ畳む。一致が無ければ先頭を落とす。
    fn retire_text(
        &mut self,
        source: &str,
        content: &str,
        ended: Option<QueueEnd>,
        root: Option<NodeId>,
        ts: i64,
        branch: u32,
    ) -> Vec<TreeNode> {
        let needle = truncate_text(content, MAX_QUEUED_TEXT);
        let hit = {
            let queued = &mut self.file(source).queued;
            queued
                .iter()
                .position(|(_, held)| *held == needle)
                .and_then(|at| queued.remove(at))
        };
        match hit {
            Some((id, held)) => vec![taken_node(id, held, ended, root, ts, branch)],
            None => self.retire_front(source, ended, root, ts, branch),
        }
    }

    /// **合図(a)**：同じ本文の発言が出たので、待っている行を畳む（設計§4-1）。
    ///
    /// **これが「二重に並ばない」の主保証である。** 本物の `user` レコードが
    /// `dequeue` より先に書かれる場面があるので、行列の出入りだけを見ていると
    /// **その間ずっと同じ本文が2つ並ぶ**。
    ///
    /// 本文の一致に頼るが、それでよい——**一致するのは「画面に出したら見分けが
    /// 付かない2つ」だけ**なので、どちらを畳んでも読む人には同じものが1つ残る。
    fn retire_matching(
        &mut self,
        source: &str,
        text: &str,
        root: Option<NodeId>,
        ts: i64,
        branch: u32,
    ) -> Vec<TreeNode> {
        let needle = truncate_text(text, MAX_QUEUED_TEXT);
        let hit = {
            let queued = &mut self.file(source).queued;
            queued
                .iter()
                .position(|(_, held)| *held == needle)
                .and_then(|at| queued.remove(at))
        };
        match hit {
            Some((id, held)) => {
                let ended = Some(QueueEnd::Read);
                vec![taken_node(id, held, ended, root, ts, branch)]
            }
            None => Vec::new(),
        }
    }

    fn synthetic_id(&mut self) -> String {
        self.synthetic_seq += 1;
        format!("synthetic:{}", self.synthetic_seq)
    }

    /// 親のツール結果に載っている `agentId` から、エージェント→ツールコールの索引を作る。
    ///
    /// meta.json に `toolUseId` が無い場合の代替経路になる。
    fn index_agent_from_result(
        &mut self,
        record: &Record,
        tool_use_id: &str,
        emitted: &mut Vec<TreeNode>,
    ) {
        let Some(agent_id) = record
            .tool_use_result()
            .and_then(|value| value.get("agentId"))
            .and_then(Value::as_str)
        else {
            return;
        };
        self.agent_to_tool_use
            .insert(agent_id.to_string(), tool_use_id.to_string());
        self.retry_pending(emitted);
    }

    /// マウント待ちの meta を、増えた索引で再挑戦する。
    ///
    /// meta.json と本体 JSONL の書き込み順は保証されないので、片方向だけの解決だと
    /// 「meta が先に来た」ケースで永久に根へ取り残される。
    fn retry_pending(&mut self, emitted: &mut Vec<TreeNode>) {
        if self.pending_metas.is_empty() {
            return;
        }
        let pending = std::mem::take(&mut self.pending_metas);
        for meta in pending {
            self.mount_agent(&meta, emitted);
        }
    }

    fn mount_agent(&mut self, meta: &AgentMeta, emitted: &mut Vec<TreeNode>) {
        let node_id = NodeId(format!("agent:{}", meta.agent_id));

        // 経路1: meta の toolUseId（深さ1）／経路2: 親の結果に載っていた agentId
        let tool_use_id = meta
            .tool_use_id
            .clone()
            .or_else(|| self.agent_to_tool_use.get(&meta.agent_id).cloned());

        // 枝は起動元から引き継ぐ。サブエージェントのファイルはあとから読まれることが
        // あり、そのときの本体の枝（巻き戻し後かもしれない）を拾うと嘘になる
        let (parent, depth_hint, branch) = if let Some(tool_use_id) = tool_use_id.as_ref() {
            match self.tool_calls.get(tool_use_id) {
                Some(state) => (Some(state.node_id.clone()), Some(1), state.branch),
                None => {
                    // ツールコールがまだ読めていない。捨てずに待たせる
                    self.pending_metas.push(meta.clone());
                    return;
                }
            }
        } else if let Some(parent_agent_id) = &meta.parent_agent_id {
            // 経路3: 深さ2以上。親エージェントのルートへぶら下げる
            match self.agent_roots.get(parent_agent_id).cloned() {
                Some(parent) => (
                    Some(parent),
                    None,
                    self.agent_branches
                        .get(parent_agent_id)
                        .copied()
                        .unwrap_or_default(),
                ),
                None => {
                    self.pending_metas.push(meta.clone());
                    return;
                }
            }
        } else {
            // 手掛かりが何も無い。根へ吊るす（消さないことが大事）
            (None, None, 0)
        };

        let spawn_depth = meta.spawn_depth.or(depth_hint).unwrap_or(1);
        self.agent_roots
            .insert(meta.agent_id.clone(), node_id.clone());
        self.agent_branches.insert(meta.agent_id.clone(), branch);

        let launched_at = tool_use_id
            .as_ref()
            .and_then(|id| self.tool_calls.get(id))
            .map(|state| state.ts);
        let node = TreeNode {
            id: node_id.clone(),
            parent: parent.clone(),
            node: Node::Subagent {
                agent_type: meta.agent_type.clone(),
                spawn_depth,
                progress: None,
            },
            ts: launched_at.unwrap_or(self.last_ts),
            branch,
        };
        emitted.push(node.clone());
        let run = self.run(&meta.agent_id);
        run.node = Some(node);
        run.launched = launched_at.is_some();
        if let Some(tool_use_id) = tool_use_id.as_ref() {
            self.launches
                .insert(tool_use_id.clone(), meta.agent_id.clone());
            self.settle_launch(tool_use_id);
        }

        // 親のツールコールに「ここに子ツリーがある」ことを書き戻す（upsert）
        if let Some(tool_use_id) = tool_use_id {
            if let Some(state) = self.tool_calls.get_mut(&tool_use_id) {
                state.subagent = Some(SubagentRef {
                    agent_type: meta.agent_type.clone(),
                    transcript_path: meta.transcript_path.clone(),
                    spawn_depth,
                });
                emitted.push(state.to_tree_node());
            }
        }

        // 既に読み込み済みのサブエージェントのファイルへ、根と枝を教え直す
        let file = self.files.entry(meta.transcript_path.clone()).or_default();
        file.root = Some(node_id);
        file.branch = branch;
    }
}

/// 畳んだ待ちの行。**同じ ID で送り直す**ので、受け手は upsert で置き換える。
///
/// 本文を残したまま `taken` だけを立てるのは、**行にしない判断を画面側が持つ**ため
/// （設計§4）。ここで本文を空にすると、落とす条件を「本文が空か」で書けなくなる。
fn taken_node(
    id: NodeId,
    text: String,
    ended: Option<QueueEnd>,
    parent: Option<NodeId>,
    ts: i64,
    branch: u32,
) -> TreeNode {
    TreeNode {
        id,
        parent,
        node: Node::QueuedMessage {
            text,
            taken: true,
            images: Vec::new(),
            ended,
        },
        ts,
        branch,
    }
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;
    use crate::parse::parse_line;

    const MAIN: &str = "/p/s.jsonl";

    fn feed(threader: &mut SessionThreader, line: &str) -> Vec<TreeNode> {
        let record = parse_line(line);
        threader.feed_record(MAIN, None, &record)
    }

    fn kinds(nodes: &[TreeNode]) -> Vec<&'static str> {
        nodes
            .iter()
            .map(|node| match node.node {
                Node::UserMessage { .. } => "user",
                Node::AssistantText { .. } => "assistant",
                Node::Thinking { .. } => "thinking",
                Node::ToolCall { .. } => "tool",
                Node::Subagent { .. } => "subagent",
                Node::Image { .. } => "image",
                Node::QueuedMessage { taken, .. } => {
                    if taken {
                        "queued-taken"
                    } else {
                        "queued"
                    }
                }
                Node::Unknown { .. } => "unknown",
            })
            .collect()
    }

    /// 引き継ぎの行（`forkedFrom` を持つ）を1本作る。
    fn 引き継ぎ(uuid: &str, text: &str) -> String {
        format!(
            r#"{{"type":"user","uuid":"{uuid}","message":{{"content":"{text}"}},"forkedFrom":"00000000-0000-4000-8000-0000000000ff"}}"#
        )
    }

    /// 枝分かれ後の行（`forkedFrom` を持たない）を1本作る。
    fn 枝の後(uuid: &str, text: &str) -> String {
        format!(r#"{{"type":"user","uuid":"{uuid}","message":{{"content":"{text}"}}}}"#)
    }

    const 伏せる印: &str =
        r#"{"type":"history-suppression","cause":"fork_inherit","ts":"2026-09-08T11:04:08.162Z"}"#;

    #[test]
    fn 印があれば引き継いだ履歴を伏せる() {
        // 枝の子は親の会話を丸ごと引き継いで始まる。ターミナルは印に従って伏せるので、
        // ここで伏せないと**同じカードの同じ瞬間に2つの画面が別の量の会話を見せる**
        let mut threader = SessionThreader::new();
        feed(&mut threader, 伏せる印);
        let 引き継ぎ分 = feed(&mut threader, &引き継ぎ("u1", "枝分かれ前のやりとり"));
        let 新しい分 = feed(&mut threader, &枝の後("u2", "枝分かれ後のやりとり"));

        assert!(引き継ぎ分.is_empty(), "引き継いだ行はノードにしない");
        assert_eq!(kinds(&新しい分), ["user"], "枝分かれ後はそのまま出す");
        assert_eq!(threader.stats().inherited_suppressed, 1, "伏せた数を数える");
    }

    #[test]
    fn 印が無ければ引き継いだ履歴も出す() {
        // **印を書かない版の claude がある**（実測：枝の子16件のうち6件、`2.1.266` は3件とも）。
        // そのときはターミナルも伏せないので、ここで消すと**逆向きの食い違い**になる。
        // `forkedFrom` だけを見て切る実装に退化したら、この検査が落ちる
        let mut threader = SessionThreader::new();
        let 引き継ぎ分 = feed(&mut threader, &引き継ぎ("u1", "枝分かれ前のやりとり"));

        assert_eq!(kinds(&引き継ぎ分), ["user"], "印が無いなら出す");
        assert_eq!(threader.stats().inherited_suppressed, 0);
    }

    #[test]
    fn 引き継ぎ以外の履歴抑制では伏せない() {
        // 同じ型は `migration` でも飛んでくる（実測で1ファイル68件のうち67件がそちら）。
        // `cause` を見ずに引き金にすると、引き継ぎでない履歴まで消える
        let mut threader = SessionThreader::new();
        feed(
            &mut threader,
            r#"{"type":"history-suppression","cause":"migration","ts":"2026-09-08T11:04:08.162Z"}"#,
        );
        let 引き継ぎ分 = feed(&mut threader, &引き継ぎ("u1", "消してはいけない"));

        assert_eq!(kinds(&引き継ぎ分), ["user"], "migration では伏せない");
    }

    #[test]
    fn 履歴抑制の印そのものはノードにしない() {
        // 会話ではなく印なので、画面に「未知のレコード」として出さない
        let mut threader = SessionThreader::new();
        assert!(feed(&mut threader, 伏せる印).is_empty());
        assert!(
            !threader
                .stats()
                .unknown_types
                .contains_key("history-suppression"),
            "未知の種別として数えない"
        );
    }

    #[test]
    fn 伏せるのは印を見たファイルだけ() {
        // 1つの `SessionThreader` が複数のファイルを見る（本体とサブエージェント）。
        // 印はファイルごとに持たないと、隣のファイルの履歴まで巻き添えで消える
        let mut threader = SessionThreader::new();
        let record = parse_line(伏せる印);
        threader.feed_record(MAIN, None, &record);

        let 別のファイル = parse_line(&引き継ぎ("u1", "別ファイルの引き継ぎ"));
        let 出た = threader.feed_record("/p/other.jsonl", None, &別のファイル);

        assert_eq!(kinds(&出た), ["user"], "印を見ていないファイルは伏せない");
    }

    #[test]
    fn ツールコールは直前のアシスタント本文にぶら下がる() {
        // 会話の鎖をそのまま親子にすると階段になるので、意味で親を決めている
        let mut threader = SessionThreader::new();
        feed(
            &mut threader,
            r#"{"type":"user","uuid":"u1","message":{"content":"テストを直して"}}"#,
        );
        let assistant = feed(
            &mut threader,
            r#"{"type":"assistant","uuid":"u2","parentUuid":"u1","message":{"content":[
                {"type":"text","text":"確認します"}]}}"#,
        );
        let tool = feed(
            &mut threader,
            r#"{"type":"assistant","uuid":"u3","parentUuid":"u2","message":{"content":[
                {"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"ls"}}]}}"#,
        );

        assert_eq!(tool[0].parent.as_ref(), Some(&assistant[0].id));
        // ユーザとアシスタントは根に並ぶ（深さが会話の長さに比例しない）
        assert!(assistant[0].parent.is_none());
    }

    #[test]
    fn 巻き戻しで2つ目の根が生えると枝の番号が進む() {
        // `/rewind` は JSONL を物理的に巻き戻さず、同じファイルの末尾に
        // `parentUuid: null` のユーザ発言を追記する（設計§16 の実測）
        let mut threader = SessionThreader::new();
        let first = feed(
            &mut threader,
            r#"{"type":"user","uuid":"u1","message":{"content":"最初の指示"}}"#,
        );
        let reply = feed(
            &mut threader,
            r#"{"type":"assistant","uuid":"u2","parentUuid":"u1","message":{"content":[
                {"type":"text","text":"やりました"}]}}"#,
        );
        assert_eq!(first[0].branch, 0);
        assert_eq!(reply[0].branch, 0, "同じ枝の続きは番号が変わらない");

        // 巻き戻して言い直した
        let second = feed(
            &mut threader,
            r#"{"type":"user","uuid":"u3","message":{"content":"やり直しの指示"}}"#,
        );
        let after = feed(
            &mut threader,
            r#"{"type":"assistant","uuid":"u4","parentUuid":"u3","message":{"content":[
                {"type":"text","text":"了解"}]}}"#,
        );
        assert_eq!(second[0].branch, 1, "2つ目の根から新しい枝");
        assert_eq!(after[0].branch, 1);
    }

    #[test]
    fn サブエージェントは起動元の枝を引き継ぐ() {
        // 子ファイルは後から読まれる。そのときの本体の枝（巻き戻し後かもしれない）を
        // 拾うと、古い枝の作業が最新の枝に属していることになってしまう
        let mut threader = SessionThreader::new();
        feed(
            &mut threader,
            r#"{"type":"user","uuid":"u1","message":{"content":"最初の指示"}}"#,
        );
        let call = feed(
            &mut threader,
            r#"{"type":"assistant","uuid":"u2","parentUuid":"u1","message":{"content":[
                {"type":"tool_use","id":"toolu_1","name":"Agent","input":{}}]}}"#,
        );
        assert_eq!(call[0].branch, 0);

        // 巻き戻して枝が進んだあとに、古い枝のサブエージェントを読み込む
        feed(
            &mut threader,
            r#"{"type":"user","uuid":"u3","message":{"content":"やり直しの指示"}}"#,
        );
        let mounted = threader.feed_meta(AgentMeta {
            agent_id: "agent-1".to_string(),
            agent_type: "Explore".to_string(),
            tool_use_id: Some("toolu_1".to_string()),
            parent_agent_id: None,
            spawn_depth: Some(1),
            transcript_path: "/p/s/subagents/agent-1.jsonl".to_string(),
            finished: false,
        });
        let subagent = mounted
            .iter()
            .find(|node| matches!(node.node, Node::Subagent { .. }))
            .expect("サブエージェントのノードが出ること");
        assert_eq!(subagent.branch, 0, "起動元の枝のまま");

        // 子ファイルの中身も同じ枝になる
        let inside = threader.feed_record(
            "/p/s/subagents/agent-1.jsonl",
            Some("agent-1"),
            &parse_line(
                r#"{"type":"assistant","uuid":"a1","message":{"content":[
                {"type":"text","text":"調べました"}]}}"#,
            ),
        );
        assert_eq!(inside[0].branch, 0);
    }

    #[test]
    fn ツール結果は同じIDのノードを更新して届く() {
        let mut threader = SessionThreader::new();
        let call = feed(
            &mut threader,
            r#"{"type":"assistant","uuid":"u1","message":{"content":[
                {"type":"tool_use","id":"toolu_1","name":"Bash","input":{}}]}}"#,
        );
        assert!(matches!(
            call[0].node,
            Node::ToolCall {
                status: ToolStatus::Pending,
                ..
            }
        ));

        let result = feed(
            &mut threader,
            r#"{"type":"user","uuid":"u2","parentUuid":"u1","toolUseResult":{"stdout":"ok"},
                "message":{"content":[{"tool_use_id":"toolu_1","type":"tool_result","content":"ok"}]}}"#,
        );
        assert_eq!(result[0].id, call[0].id, "同じノードIDで送り直される");
        match &result[0].node {
            Node::ToolCall { status, result, .. } => {
                assert_eq!(*status, ToolStatus::Ok);
                // 差分表示に要る情報は top-level の toolUseResult 側にしかない
                assert_eq!(result.as_ref().unwrap().get("stdout").unwrap(), "ok");
            }
            other => panic!("ToolCall ではない: {other:?}"),
        }
    }

    #[test]
    fn 拒否された結果は文字列でも落ちずにエラーになる() {
        let mut threader = SessionThreader::new();
        feed(
            &mut threader,
            r#"{"type":"assistant","uuid":"u1","message":{"content":[
                {"type":"tool_use","id":"toolu_1","name":"Skill","input":{}}]}}"#,
        );
        let result = feed(
            &mut threader,
            r#"{"type":"user","uuid":"u2","toolUseResult":"Error: rejected","message":{"content":[
                {"tool_use_id":"toolu_1","type":"tool_result","content":"Error","is_error":true}]}}"#,
        );
        match &result[0].node {
            Node::ToolCall { status, .. } => assert_eq!(*status, ToolStatus::Error),
            other => panic!("ToolCall ではない: {other:?}"),
        }
    }

    #[test]
    fn 並列ツールコールは1レコードから別々のノードになる() {
        let mut threader = SessionThreader::new();
        let nodes = feed(
            &mut threader,
            r#"{"type":"assistant","uuid":"u1","message":{"content":[
                {"type":"tool_use","id":"a","name":"Read","input":{}},
                {"type":"tool_use","id":"b","name":"Read","input":{}}]}}"#,
        );
        assert_eq!(kinds(&nodes), vec!["tool", "tool"]);
        assert_ne!(nodes[0].id, nodes[1].id, "1レコードでもIDが衝突しない");
    }

    #[test]
    fn 透過種別を挟んでも未知レコードの置き場所が繋がる() {
        // attachment を素通しで捨てると、その先の未知レコードが根へ散らばる
        let mut threader = SessionThreader::new();
        let assistant = feed(
            &mut threader,
            r#"{"type":"assistant","uuid":"u1","message":{"content":[{"type":"text","text":"本文"}]}}"#,
        );
        feed(
            &mut threader,
            r#"{"type":"attachment","uuid":"u2","parentUuid":"u1"}"#,
        );
        let unknown = feed(
            &mut threader,
            r#"{"type":"brand-new","uuid":"u3","parentUuid":"u2"}"#,
        );
        assert_eq!(kinds(&unknown), vec!["unknown"]);
        assert_eq!(unknown[0].parent.as_ref(), Some(&assistant[0].id));
    }

    #[test]
    fn ノイズ種別はノードにならない() {
        let mut threader = SessionThreader::new();
        // `queue-operation` はここから外した。**捨てる側から行を作る側へ移した**ので、
        // 残しておくと通ったまま意味が反対になる（設計§2-1）
        assert!(feed(&mut threader, r#"{"type":"last-prompt","prompt":"x"}"#).is_empty());
        assert!(feed(&mut threader, r#"{"type":"mode","mode":"default"}"#).is_empty());
        assert!(feed(&mut threader, r#"{"type":"ai-title","aiTitle":"題"}"#).is_empty());
    }

    /// 待ち行列の1件を組み立てる。`content` を省くと本文を持たない形になる。
    fn queue(operation: &str, content: Option<&str>) -> String {
        let body = match content {
            Some(text) => format!(
                r#","content":{}"#,
                serde_json::Value::String(text.to_string())
            ),
            None => String::new(),
        };
        format!(r#"{{"type":"queue-operation","operation":"{operation}","sessionId":"s1"{body}}}"#)
    }

    fn 発言(text: &str) -> String {
        format!(
            r#"{{"type":"user","uuid":"u1","message":{{"content":{}}}}}"#,
            serde_json::Value::String(text.to_string())
        )
    }

    #[test]
    fn 待ち行列に入った指示が行になる() {
        let mut threader = SessionThreader::new();
        let nodes = feed(&mut threader, &queue("enqueue", Some("あとで直して")));
        assert_eq!(kinds(&nodes), ["queued"]);
        assert_eq!(nodes[0].id, NodeId("queue:s1:0".into()));
        // 根へ置く。読まれた本物も根へ出るので、待ちも根が正しい位置（設計§5-1）
        assert!(nodes[0].parent.is_none());
    }

    fn 途中で読まれた(uuid: &str, prompt: &str, extra: &str) -> String {
        format!(
            r#"{{"type":"attachment","uuid":"{uuid}","parentUuid":"a1","attachment":{{"type":"queued_command","prompt":{prompt},"commandMode":"prompt"{extra}}}}}"#
        )
    }

    #[test]
    fn 作業の途中に読まれた待ちは_消えずに本人の発言として残る() {
        let mut threader = SessionThreader::new();
        feed(&mut threader, &queue("enqueue", Some("あとで直して")));
        let gone = feed(&mut threader, &queue("remove", Some("あとで直して")));
        assert_eq!(kinds(&gone), ["queued-taken"]);
        let nodes = feed(
            &mut threader,
            &途中で読まれた(
                "q1",
                r#""あとで直して""#,
                r#","origin":{"kind":"human"},"humanTurn":true"#,
            ),
        );
        assert_eq!(nodes.len(), 1, "★読まれた追加の指示が履歴から消えた");
        assert_eq!(nodes[0].id, NodeId("q1.0".into()));
        let Node::UserMessage {
            text,
            origin,
            supersedes,
            ..
        } = &nodes[0].node
        else {
            panic!("発言になること: {:?}", nodes[0].node);
        };
        assert_eq!(text, "あとで直して");
        assert_eq!(*origin, protocol::MessageOrigin::Human);
        assert!(supersedes.is_none());
    }

    #[test]
    fn 作業の途中に読まれた画像つきの指示は_文と画像の置き場所を持つ() {
        let mut threader = SessionThreader::new();
        let nodes = feed(
            &mut threader,
            &途中で読まれた(
                "q1",
                r#"[{"type":"text","text":"[Image #1] [Image #2]"},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"AA"}},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"BB"}}]"#,
                r#","origin":{"kind":"human"},"imagePasteIds":[1,2],"inlinedImagePaths":["/tmp/a.png","/tmp/b.png"]"#,
            ),
        );
        let paths: Vec<_> = nodes
            .iter()
            .filter_map(|node| match &node.node {
                Node::Image { path, .. } => Some(path.as_deref()),
                _ => None,
            })
            .collect();
        assert_eq!(nodes.len(), 3);
        assert_eq!(paths, [Some("/tmp/a.png"), Some("/tmp/b.png")]);
        assert_eq!(番号(&nodes), [Some(1), Some(2)]);
    }

    #[test]
    fn 作業の途中に届いた連絡と報告は_機械の名乗りを持つ() {
        let mut threader = SessionThreader::new();
        for (uuid, kind, expected) in [
            (
                "q1",
                r#"{"kind":"peer","name":"別の会話"}"#,
                protocol::MessageOrigin::Peer {
                    name: Some("別の会話".into()),
                },
            ),
            (
                "q2",
                r#"{"kind":"task-notification"}"#,
                protocol::MessageOrigin::TaskNotification,
            ),
        ] {
            let nodes = feed(
                &mut threader,
                &途中で読まれた(
                    uuid,
                    r#""本文""#,
                    &format!(r#","isMeta":true,"origin":{kind}"#),
                ),
            );
            let Some(Node::UserMessage { origin, .. }) = nodes.first().map(|node| &node.node)
            else {
                panic!("行になること");
            };
            assert_eq!(*origin, expected);
        }
    }

    #[test]
    fn 同じ文を2つ待たせて1つだけ途中で読まれても_残りは待ちのまま() {
        let mut threader = SessionThreader::new();
        feed(&mut threader, &queue("enqueue", Some("続けて")));
        feed(&mut threader, &queue("enqueue", Some("続けて")));
        feed(&mut threader, &queue("remove", Some("続けて")));
        let nodes = feed(
            &mut threader,
            &途中で読まれた("q1", r#""続けて""#, r#","origin":{"kind":"human"}"#),
        );
        assert_eq!(kinds(&nodes).len(), 1, "2つ目の待ちを巻き添えで畳まない");
        let rest = feed(&mut threader, &queue("dequeue", None));
        assert_eq!(rest[0].id, NodeId("queue:s1:1".into()));
    }

    #[test]
    fn 途中で読まれた指示に親が無くても_会話の始まりと数えず枝を増やさない() {
        let mut threader = SessionThreader::new();
        feed(
            &mut threader,
            r#"{"type":"user","uuid":"u1","parentUuid":null,"message":{"role":"user","content":"お願い"}}"#,
        );
        let line = 途中で読まれた("q1", r#""足して""#, r#","origin":{"kind":"human"}"#)
            .replace(r#""parentUuid":"a1""#, r#""parentUuid":null"#);
        let nodes = feed(&mut threader, &line);
        assert_eq!(
            nodes[0].branch, 0,
            "★それまでの会話を巻き戻し前の枝にしてしまう"
        );
    }

    #[test]
    fn 同じ親から続けて読まれた指示を_巻き戻しと数えない() {
        let mut threader = SessionThreader::new();
        for uuid in ["q1", "q2"] {
            let nodes = feed(
                &mut threader,
                &途中で読まれた(uuid, r#""足して""#, r#","origin":{"kind":"human"}"#),
            );
            let Node::UserMessage { supersedes, .. } = &nodes[0].node else {
                panic!("発言になること");
            };
            assert!(supersedes.is_none(), "★前の指示を古い枝として畳んでしまう");
        }
    }

    #[test]
    fn 指示でない添付は_今までどおり行にしない() {
        let mut threader = SessionThreader::new();
        for line in [
            r#"{"type":"attachment","uuid":"x1","attachment":{"type":"deferred_tools_record"}}"#,
            r#"{"type":"attachment","uuid":"x2","attachment":{"type":"queued_command"}}"#,
            r#"{"type":"attachment","uuid":"x3"}"#,
        ] {
            assert!(feed(&mut threader, line).is_empty(), "{line}");
        }
    }

    #[test]
    fn 読まれた待ちは同じIDで畳まれる() {
        let mut threader = SessionThreader::new();
        feed(&mut threader, &queue("enqueue", Some("あとで直して")));
        let nodes = feed(&mut threader, &queue("dequeue", None));
        // **行は増えない。** 同じ ID を `taken` で送り直す（upsert 契約）
        assert_eq!(kinds(&nodes), ["queued-taken"]);
        assert_eq!(nodes[0].id, NodeId("queue:s1:0".into()));
    }

    #[test]
    fn removeは本文の一致で抜く_先頭とは限らない() {
        let mut threader = SessionThreader::new();
        feed(&mut threader, &queue("enqueue", Some("A")));
        feed(&mut threader, &queue("enqueue", Some("B")));
        let nodes = feed(&mut threader, &queue("remove", Some("B")));
        assert_eq!(nodes.len(), 1);
        // B を抜く。先頭固定だと A が消えてしまう
        assert_eq!(nodes[0].id, NodeId("queue:s1:1".into()));
    }

    #[test]
    fn 待ちから出た行は_読まれたのか引き戻されたのかを名乗る() {
        let ended = |nodes: &[TreeNode]| match &nodes[0].node {
            Node::QueuedMessage { ended, .. } => *ended,
            other => panic!("待ちの行であること: {other:?}"),
        };
        let absorbed = r#"{"type":"queue-operation","operation":"remove","timestamp":"2026-07-28T11:19:27.359Z","sessionId":"s1","content":"A","reason":"absorbed_mid_turn"}"#;
        for (line, expected) in [
            (queue("dequeue", None), Some(QueueEnd::Read)),
            (absorbed.to_string(), Some(QueueEnd::Read)),
            (発言("A"), Some(QueueEnd::Read)),
            (queue("popAll", None), Some(QueueEnd::Withdrawn)),
            (queue("remove", Some("A")), None),
        ] {
            let mut threader = SessionThreader::new();
            assert_eq!(
                ended(&feed(&mut threader, &queue("enqueue", Some("A")))),
                None
            );
            assert_eq!(ended(&feed(&mut threader, &line)), expected, "{line}");
        }
    }

    #[test]
    fn popAllは全部畳む() {
        let mut threader = SessionThreader::new();
        feed(&mut threader, &queue("enqueue", Some("A")));
        feed(&mut threader, &queue("enqueue", Some("B")));
        let nodes = feed(&mut threader, &queue("popAll", None));
        assert_eq!(kinds(&nodes), ["queued-taken", "queued-taken"]);
    }

    #[test]
    fn 同じ本文の発言が先に来ても畳まれる() {
        // **合図(a)**（設計§4-1）。本物が `dequeue` より先に書かれる場面があるので、
        // ここが無いとその間ずっと同じ本文が2つ並ぶ
        let mut threader = SessionThreader::new();
        feed(&mut threader, &queue("enqueue", Some("あとで直して")));
        let nodes = feed(&mut threader, &発言("あとで直して"));
        assert_eq!(kinds(&nodes), ["queued-taken", "user"]);
    }

    #[test]
    fn 空の行列から取り出しても壊れない() {
        let mut threader = SessionThreader::new();
        assert!(feed(&mut threader, &queue("dequeue", None)).is_empty());
        assert!(feed(&mut threader, &queue("popAll", None)).is_empty());
    }

    #[test]
    fn 知らない出入りは何もしない() {
        // `popAll` が分類表にも設計文書にも無いまま実在していた。**5つ目は必ず来る**
        let mut threader = SessionThreader::new();
        feed(&mut threader, &queue("enqueue", Some("A")));
        assert!(feed(&mut threader, &queue("shuffle", None)).is_empty());
        // 行列は触られていないので、あとから畳める
        let nodes = feed(&mut threader, &queue("dequeue", None));
        assert_eq!(kinds(&nodes), ["queued-taken"]);
    }

    #[test]
    fn 待ち行列は上限で頭打ちになる() {
        // **育たないことを数で言う**（設計§4-2）。差し替えたパーサが 8GB まで育った
        // 歴史があるので、模型が破綻しても画面が埋まらないことを確かめる
        let mut threader = SessionThreader::new();
        for n in 0..(MAX_QUEUED + 2) {
            feed(&mut threader, &queue("enqueue", Some(&format!("指示{n}"))));
        }
        let file = threader.files.get(MAIN).expect("ファイルの状態がある");
        assert_eq!(file.queued.len(), MAX_QUEUED);
    }

    #[test]
    fn 長すぎる本文は切られる() {
        let mut threader = SessionThreader::new();
        let 長文 = "あ".repeat(MAX_QUEUED_TEXT);
        let nodes = feed(&mut threader, &queue("enqueue", Some(&長文)));
        let Node::QueuedMessage { text, .. } = &nodes[0].node else {
            panic!("待ちの行であること");
        };
        assert!(text.len() <= MAX_QUEUED_TEXT + 64, "切られていること");
        assert!(text.contains("省略"));
    }

    #[test]
    fn 同じファイルを2回読むと同じIDになる() {
        // ID が内容から決まること。**`synthetic_id` はファイルをまたぐ連番なので使えない**
        let ids = |()| {
            let mut threader = SessionThreader::new();
            let mut out = Vec::new();
            out.extend(feed(&mut threader, &queue("enqueue", Some("A"))));
            out.extend(feed(&mut threader, &queue("enqueue", Some("B"))));
            out.into_iter().map(|node| node.id).collect::<Vec<_>>()
        };
        assert_eq!(ids(()), ids(()));
    }

    #[test]
    fn 属性種別はノードにも鎖にもならない() {
        // ノードを作らないのは上のテストが見ている。こちらは**鎖に参加しない**ほう——
        // 属性の行を挟んでも、後続のレコードの親が動かないこと
        let mut threader = SessionThreader::new();
        let assistant = feed(
            &mut threader,
            r#"{"type":"assistant","uuid":"u1","message":{"content":[{"type":"text","text":"本文"}]}}"#,
        );
        feed(
            &mut threader,
            r#"{"type":"ai-title","uuid":"u2","parentUuid":"u1","aiTitle":"題"}"#,
        );
        let unknown = feed(
            &mut threader,
            r#"{"type":"brand-new","uuid":"u3","parentUuid":"u2"}"#,
        );
        // 鎖に参加していれば u1 へ繋がるが、属性は参加しないので親を解決できない
        assert_eq!(kinds(&unknown), vec!["unknown"]);
        assert_ne!(unknown[0].parent.as_ref(), Some(&assistant[0].id));
    }

    #[test]
    fn 本体の題を拾い取り出したら印が下りる() {
        let mut threader = SessionThreader::new();
        assert_eq!(threader.take_session_title(), None, "読む前は何も無い");

        feed(&mut threader, r#"{"type":"ai-title","aiTitle":"最初の題"}"#);
        assert_eq!(threader.take_session_title().as_deref(), Some("最初の題"));
        // **取り出したら印が下りる。** 次の巡回でまた出てきてはいけない
        assert_eq!(threader.take_session_title(), None);
    }

    #[test]
    fn 同じ題を何度読んでも報告は1回だけで最後の題が勝つ() {
        // 実測では1ファイルに同じ題が2件書かれている。読むたびに報告すると、
        // カード1枚の配り直しが記録層と全ブラウザまで波及し続ける
        let mut threader = SessionThreader::new();
        feed(&mut threader, r#"{"type":"ai-title","aiTitle":"同じ題"}"#);
        feed(&mut threader, r#"{"type":"ai-title","aiTitle":"同じ題"}"#);
        assert_eq!(threader.take_session_title().as_deref(), Some("同じ題"));
        assert_eq!(threader.take_session_title(), None);

        // 変わったら、また出る（最後に読んだものが勝つ）
        feed(&mut threader, r#"{"type":"ai-title","aiTitle":"後の題"}"#);
        assert_eq!(threader.take_session_title().as_deref(), Some("後の題"));
    }

    #[test]
    fn 中身の無い題は控えている名前を消さない() {
        let mut threader = SessionThreader::new();
        feed(&mut threader, r#"{"type":"ai-title","aiTitle":"題"}"#);
        assert_eq!(threader.take_session_title().as_deref(), Some("題"));

        feed(&mut threader, r#"{"type":"ai-title","aiTitle":""}"#);
        feed(&mut threader, r#"{"type":"ai-title"}"#);
        assert_eq!(
            threader.take_session_title(),
            None,
            "中身の無い題で報告が起きている"
        );
    }

    #[test]
    fn サブエージェントのファイルからは題を拾わない() {
        // 実測ではサブエージェントのファイルに `ai-title` は無いが、**無いことに
        // 頼らない**（設計§2-2）。判定は引数ではなく、行の `agentId` を合成した後で行う
        let mut threader = SessionThreader::new();
        let record = parse_line(r#"{"type":"ai-title","aiTitle":"子の題"}"#);
        threader.feed_record("/p/s/subagents/agent-a1.jsonl", Some("a1"), &record);
        assert_eq!(
            threader.take_session_title(),
            None,
            "引数で子だと分かる場合"
        );

        // 本体のファイルに、行そのものが子だと名乗るものが混ざった場合
        let 名乗る行 = parse_line(r#"{"type":"ai-title","aiTitle":"子の題","agentId":"a1"}"#);
        threader.feed_record(MAIN, None, &名乗る行);
        assert_eq!(
            threader.take_session_title(),
            None,
            "行が子だと名乗っているのに拾っている"
        );

        // 本体の行は拾う
        feed(&mut threader, r#"{"type":"ai-title","aiTitle":"親の題"}"#);
        assert_eq!(threader.take_session_title().as_deref(), Some("親の題"));
    }

    #[test]
    fn 壊れた行は未知ノードとして残り数えられる() {
        let mut threader = SessionThreader::new();
        let nodes = feed(&mut threader, "{壊れている");
        assert_eq!(kinds(&nodes), vec!["unknown"]);
        assert_eq!(threader.stats().parse_errors, 1);
    }

    #[test]
    fn 親が見つからないレコードは根に置いて数える() {
        let mut threader = SessionThreader::new();
        let nodes = feed(
            &mut threader,
            r#"{"type":"brand-new","uuid":"u9","parentUuid":"居ない"}"#,
        );
        assert!(nodes[0].parent.is_none());
        assert_eq!(threader.stats().orphans, 1);
    }

    #[test]
    fn 深さ1のサブエージェントはtool_use_idでマウントされる() {
        let mut threader = SessionThreader::new();
        let call = feed(
            &mut threader,
            r#"{"type":"assistant","uuid":"u1","message":{"content":[
                {"type":"tool_use","id":"toolu_1","name":"Agent","input":{"prompt":"調べて"}}]}}"#,
        );
        let mounted = threader.feed_meta(AgentMeta {
            agent_id: "a1".to_string(),
            agent_type: "Explore".to_string(),
            tool_use_id: Some("toolu_1".to_string()),
            parent_agent_id: None,
            spawn_depth: Some(1),
            transcript_path: "/p/s/subagents/agent-a1.jsonl".to_string(),
            finished: false,
        });

        assert_eq!(kinds(&mounted), vec!["subagent", "tool"]);
        assert_eq!(mounted[0].parent.as_ref(), Some(&call[0].id));
        // 親のツールコールにも子ツリーの在処が書き戻される
        match &mounted[1].node {
            Node::ToolCall { subagent, .. } => {
                assert_eq!(subagent.as_ref().unwrap().agent_type, "Explore");
            }
            other => panic!("ToolCall ではない: {other:?}"),
        }
    }

    #[test]
    fn 深さ2のサブエージェントはparentAgentIdでマウントされる() {
        // 実データでは深さ2以上の meta は toolUseId を持たない
        let mut threader = SessionThreader::new();
        feed(
            &mut threader,
            r#"{"type":"assistant","uuid":"u1","message":{"content":[
                {"type":"tool_use","id":"toolu_1","name":"Agent","input":{}}]}}"#,
        );
        let parent = threader.feed_meta(AgentMeta {
            agent_id: "a1".to_string(),
            agent_type: "general-purpose".to_string(),
            tool_use_id: Some("toolu_1".to_string()),
            parent_agent_id: None,
            spawn_depth: Some(1),
            transcript_path: "/p/s/subagents/agent-a1.jsonl".to_string(),
            finished: false,
        });
        let child = threader.feed_meta(AgentMeta {
            agent_id: "a2".to_string(),
            agent_type: "general-purpose".to_string(),
            tool_use_id: None,
            parent_agent_id: Some("a1".to_string()),
            spawn_depth: Some(2),
            transcript_path: "/p/s/subagents/agent-a2.jsonl".to_string(),
            finished: false,
        });

        assert_eq!(child[0].parent.as_ref(), Some(&parent[0].id));
        match &child[0].node {
            Node::Subagent { spawn_depth, .. } => assert_eq!(*spawn_depth, 2),
            other => panic!("Subagent ではない: {other:?}"),
        }
    }

    #[test]
    fn metaが先に来ても後からマウントされる() {
        // meta.json と本体 JSONL の書き込み順は保証されない
        let mut threader = SessionThreader::new();
        let early = threader.feed_meta(AgentMeta {
            agent_id: "a1".to_string(),
            agent_type: "Explore".to_string(),
            tool_use_id: Some("toolu_1".to_string()),
            parent_agent_id: None,
            spawn_depth: Some(1),
            transcript_path: "/p/s/subagents/agent-a1.jsonl".to_string(),
            finished: false,
        });
        assert!(early.is_empty(), "まだマウント先が無いので発行しない");

        let late = feed(
            &mut threader,
            r#"{"type":"assistant","uuid":"u1","message":{"content":[
                {"type":"tool_use","id":"toolu_1","name":"Agent","input":{}}]}}"#,
        );
        assert_eq!(kinds(&late), vec!["tool", "subagent", "tool"]);
    }

    #[test]
    fn 手掛かりの無いmetaも捨てずに根へ吊るす() {
        // spawnDepth も toolUseId も無い meta が実在する
        let mut threader = SessionThreader::new();
        let mounted = threader.feed_meta(AgentMeta {
            agent_id: "a1".to_string(),
            agent_type: "Explore".to_string(),
            tool_use_id: None,
            parent_agent_id: None,
            spawn_depth: None,
            transcript_path: "/p/s/subagents/agent-a1.jsonl".to_string(),
            finished: false,
        });
        assert_eq!(kinds(&mounted), vec!["subagent"]);
        assert!(mounted[0].parent.is_none());
    }

    #[test]
    fn サブエージェントのファイルはそのルートの下に生える() {
        let mut threader = SessionThreader::new();
        feed(
            &mut threader,
            r#"{"type":"assistant","uuid":"u1","message":{"content":[
                {"type":"tool_use","id":"toolu_1","name":"Agent","input":{}}]}}"#,
        );
        let mounted = threader.feed_meta(AgentMeta {
            agent_id: "a1".to_string(),
            agent_type: "Explore".to_string(),
            tool_use_id: Some("toolu_1".to_string()),
            parent_agent_id: None,
            spawn_depth: Some(1),
            transcript_path: "/p/s/subagents/agent-a1.jsonl".to_string(),
            finished: false,
        });

        let record = parse_line(
            r#"{"type":"assistant","uuid":"c1","isSidechain":true,"agentId":"a1",
                "message":{"content":[{"type":"text","text":"子の応答"}]}}"#,
        );
        let child = threader.feed_record("/p/s/subagents/agent-a1.jsonl", Some("a1"), &record);
        assert_eq!(child[0].parent.as_ref(), Some(&mounted[0].id));
    }

    #[test]
    fn バージョンは行ごとに集めて集合になる() {
        let mut threader = SessionThreader::new();
        feed(
            &mut threader,
            r#"{"type":"user","uuid":"u1","version":"2.1.196"}"#,
        );
        feed(
            &mut threader,
            r#"{"type":"user","uuid":"u2","version":"2.1.220"}"#,
        );
        assert_eq!(threader.stats().versions.len(), 2);
    }

    /// 本体レコードの中身（画像1枚）。**置き場所は入っていない**。
    fn 本体(prompt: &str, 枚数: usize) -> String {
        let images: Vec<String> = (0..枚数)
            .map(|_| {
                r#"{"type":"image","source":{"type":"base64","media_type":"image/png","data":"AAAA"}}"#
                    .to_string()
            })
            .collect();
        let ids: Vec<String> = (1..=枚数).map(|n| n.to_string()).collect();
        format!(
            r#"{{"type":"user","uuid":"b-{prompt}","promptId":"{prompt}","imagePasteIds":[{}],
               "message":{{"content":[{{"type":"text","text":"これを見て"}},{}]}}}}"#,
            ids.join(","),
            images.join(",")
        )
    }

    /// 相棒レコード。**置き場所だけ**を1枚につき1ブロックで運ぶ。
    fn 相棒(prompt: &str, paths: &[&str]) -> String {
        let blocks: Vec<String> = paths
            .iter()
            .map(|path| format!(r#"{{"type":"text","text":"[Image: source: {path}]"}}"#))
            .collect();
        format!(
            r#"{{"type":"user","uuid":"c-{prompt}","promptId":"{prompt}","isMeta":true,
               "turnCompanion":true,"message":{{"content":[{}]}}}}"#,
            blocks.join(",")
        )
    }

    fn 置き場所(node: &TreeNode) -> Option<&str> {
        match &node.node {
            Node::Image { path, .. } => path.as_deref(),
            _ => None,
        }
    }

    #[test]
    fn 画像は相棒レコードの置き場所と結びつく() {
        // claude は本体（`image` ブロック）を先に書き、置き場所は相棒
        // （`isMeta` ＋ `turnCompanion`）で後から書く（設計§21 読み替え1）
        let mut threader = SessionThreader::new();
        let body = feed(&mut threader, &本体("p1", 1));
        assert_eq!(kinds(&body), ["user", "image"]);
        // この時点では在り処が分からない
        assert_eq!(置き場所(&body[1]), None);

        let companion = feed(&mut threader, &相棒("p1", &["/state/a.png"]));
        // **相棒そのものは発言にならない。** 出るのは画像の送り直し1件だけ
        assert_eq!(kinds(&companion), ["image"]);
        assert_eq!(置き場所(&companion[0]), Some("/state/a.png"));
        // **同じ ID で送り直す**（ツールコールに結果が付くのと同じ形）
        assert_eq!(companion[0].id, body[1].id);
    }

    #[test]
    fn 複数枚は並びで対応を取る() {
        // **`imagePasteIds` を鍵にしない。** あれはセッションを跨いで続く通し番号で、
        // 1枚目が `#8` から始まることがある。対応は並びで取る
        let mut threader = SessionThreader::new();
        let body = feed(&mut threader, &本体("p2", 3));
        assert_eq!(kinds(&body), ["user", "image", "image", "image"]);

        let companion = feed(
            &mut threader,
            &相棒("p2", &["/state/a.png", "/state/b.png", "/state/c.png"]),
        );
        let paths: Vec<Option<&str>> = companion.iter().map(置き場所).collect();
        assert_eq!(
            paths,
            [
                Some("/state/a.png"),
                Some("/state/b.png"),
                Some("/state/c.png")
            ]
        );
        // 送り直しの ID が、本体で出した画像の並びと一致すること
        let 本体のID: Vec<&NodeId> = body[1..].iter().map(|n| &n.id).collect();
        let 相棒のID: Vec<&NodeId> = companion.iter().map(|n| &n.id).collect();
        assert_eq!(本体のID, 相棒のID);
    }

    fn 番号(nodes: &[TreeNode]) -> Vec<Option<u32>> {
        nodes
            .iter()
            .filter_map(|node| match &node.node {
                Node::Image { number, .. } => Some(*number),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn 画像の番号は記録のimagePasteIdsから順に取り_置き場所が届いても残る() {
        let mut threader = SessionThreader::new();
        let body = feed(
            &mut threader,
            &本体("p4", 2).replace(r#""imagePasteIds":[1,2]"#, r#""imagePasteIds":[44,45]"#),
        );
        assert_eq!(番号(&body), [Some(44), Some(45)]);
        let companion = feed(
            &mut threader,
            &相棒("p4", &["/state/a.png", "/state/b.png"]),
        );
        assert_eq!(番号(&companion), [Some(44), Some(45)]);
    }

    #[test]
    fn 画像の番号は_数が画像と合わなければ付けない() {
        let mut threader = SessionThreader::new();
        let body = feed(
            &mut threader,
            &本体("p5", 2).replace(r#""imagePasteIds":[1,2]"#, r#""imagePasteIds":[7]"#),
        );
        assert_eq!(番号(&body), [None, None]);
    }

    #[test]
    fn 相棒が来なければ置き場所は無いまま残る() {
        // クリップボードから直に貼った画像には置き場所が無い（§21 読み替え1）。
        // **絵は出せないが「画像があった」ことは出せる**
        let mut threader = SessionThreader::new();
        let body = feed(&mut threader, &本体("p3", 1));
        assert_eq!(置き場所(&body[1]), None);
        // 別の promptId の相棒が来ても、こちらは埋まらない
        let 他人 = feed(&mut threader, &相棒("p9", &["/state/z.png"]));
        assert!(他人.is_empty(), "覚えのない相棒から画像が生えた: {他人:?}");
    }

    #[test]
    fn 文字列で来た相棒も発言として出ない() {
        // 実測では相棒は配列で来るが、**本体が文字列で来る形が現に在る**（最初の
        // プロンプト）ので、相棒だけは必ず配列だと決めてかかれない
        let mut threader = SessionThreader::new();
        let body = feed(&mut threader, &本体("p6", 1));
        let companion = feed(
            &mut threader,
            r#"{"type":"user","uuid":"c-p6","promptId":"p6","isMeta":true,
               "turnCompanion":true,"message":{"content":"[Image: source: /state/s.png]"}}"#,
        );
        assert_eq!(kinds(&companion), ["image"], "相棒が発言として出ている");
        assert_eq!(置き場所(&companion[0]), Some("/state/s.png"));
        assert_eq!(companion[0].id, body[1].id, "同じ ID で送り直していない");
    }

    #[test]
    fn 相棒でない文字列は従来どおり発言になる() {
        // 最初のプロンプトはこの形で来る。**相棒の見分けを広げすぎて、ここを
        // 巻き込まないこと**
        let mut threader = SessionThreader::new();
        let 発言 = feed(
            &mut threader,
            r#"{"type":"user","uuid":"u1","message":{"content":"テストを直して"}}"#,
        );
        assert_eq!(kinds(&発言), ["user"]);
    }

    #[test]
    fn 相棒の文は発言として履歴に出ない() {
        // そのまま通すと `[Image: source: …]` が発言に見える。あれは claude の
        // 内部の覚え書きであって、利用者が書いた文ではない
        let mut threader = SessionThreader::new();
        feed(&mut threader, &本体("p4", 1));
        let companion = feed(&mut threader, &相棒("p4", &["/state/a.png"]));
        assert!(
            !kinds(&companion).contains(&"user"),
            "相棒が発言として出ている: {:?}",
            kinds(&companion)
        );
    }

    /// その源のファイルが抱えている、置き場所待ちの画像の数。
    fn 待っている数(threader: &SessionThreader) -> usize {
        threader
            .files
            .get(MAIN)
            .and_then(|file| file.pending_images.as_ref())
            .map_or(0, |(_, queue)| queue.len())
    }

    #[test]
    fn 相棒が揃ったら待ちの枠が空く() {
        // **抱えたままにしない。** このクレートは、差し替えたパーサが 8GB まで育って
        // 機械を落としかけた歴史を持つ——際限が無いことそのものを残さない
        let mut threader = SessionThreader::new();
        feed(&mut threader, &本体("p6", 2));
        assert_eq!(待っている数(&threader), 2, "本体を読んだら待ちに入ること");

        feed(
            &mut threader,
            &相棒("p6", &["/state/a.png", "/state/b.png"]),
        );
        assert_eq!(待っている数(&threader), 0, "揃ったのに枠が残っている");
        assert!(
            threader.files[MAIN].pending_images.is_none(),
            "中身は出たのに枠だけ残っている"
        );
    }

    #[test]
    fn 相棒が来ないまま次の本体が来たら前のぶんは捨てる() {
        // 相棒が来ない道は実在する（クリップボードから直に貼った画像）。放っておくと
        // **画像を含むプロンプトの数だけ増え続ける**
        let mut threader = SessionThreader::new();
        feed(&mut threader, &本体("p7", 3));
        assert_eq!(待っている数(&threader), 3);

        // 相棒を挟まずに次の本体。前の3枚は置き場所を持てないまま捨てられる
        feed(&mut threader, &本体("p8", 1));
        assert_eq!(
            待っている数(&threader),
            1,
            "前のプロンプトのぶんが残っている"
        );

        // 新しいほうの相棒はちゃんと結びつく
        let companion = feed(&mut threader, &相棒("p8", &["/state/z.png"]));
        assert_eq!(置き場所(&companion[0]), Some("/state/z.png"));
        assert_eq!(待っている数(&threader), 0);
    }

    #[test]
    fn 画像のbase64は運ばない() {
        // 20枚のターン1本が 854,952 バイトになった実測がある（§19 前提2）。
        // **載せるのは置き場所と媒体型だけ**
        let mut threader = SessionThreader::new();
        let body = feed(&mut threader, &本体("p5", 1));
        let 中身 = serde_json::to_string(&body[1].node).expect("書けること");
        assert!(!中身.contains("AAAA"), "base64 が載っている: {中身}");
        assert!(中身.contains("image/png"), "媒体型が落ちている: {中身}");
    }
}

/// スラッシュコマンドの解析と結合
/// （`人が打っていないものを、人の発言として出さない` 設計§3・§4・§5）。
#[cfg(test)]
mod スラッシュコマンド {
    #![allow(non_snake_case)]

    use super::*;
    use crate::normalize::slash_command;
    use crate::parse::parse_line;

    const MAIN: &str = "/p/s.jsonl";

    fn feed(threader: &mut SessionThreader, line: &str) -> Vec<TreeNode> {
        threader.feed_record(MAIN, None, &parse_line(line))
    }

    /// 本体レコード（`origin.kind == "human"`。`promptSource` は持たない）
    fn 本体(uuid: &str, tags: &str) -> String {
        format!(
            r#"{{"type":"user","uuid":"{uuid}","parentUuid":null,"origin":{{"kind":"human"}},"message":{{"role":"user","content":{}}}}}"#,
            serde_json::to_string(tags).unwrap()
        )
    }

    /// 展開レコード（`isMeta` ＋ `parentUuid` が本体を指す）
    fn 展開(uuid: &str, parent: &str, body: &str) -> String {
        format!(
            r#"{{"type":"user","uuid":"{uuid}","parentUuid":"{parent}","isMeta":true,"message":{{"role":"user","content":{}}}}}"#,
            serde_json::to_string(body).unwrap()
        )
    }

    fn 発言(node: &TreeNode) -> (&str, Option<&protocol::SlashCommand>) {
        match &node.node {
            Node::UserMessage { text, command, .. } => (text.as_str(), command.as_ref()),
            other => panic!("user_message ではない: {other:?}"),
        }
    }

    #[test]
    fn 引数の無いコマンドは名前だけになる() {
        let typed = slash_command(
            "<command-message>pjt_read</command-message>\n<command-name>/pjt_read</command-name>",
        );
        assert_eq!(typed.as_deref(), Some("/pjt_read"));
    }

    #[test]
    fn 引数があれば名前の後ろに付く() {
        // `<command-args>` は要件に無かったが実在する（設計§0-2）
        let typed = slash_command(
            "<command-message>issue_doc_design</command-message>\n<command-name>/issue_doc_design</command-name>\n<command-args>設計を書いて</command-args>",
        );
        assert_eq!(typed.as_deref(), Some("/issue_doc_design 設計を書いて"));
    }

    #[test]
    fn タグ以外の字が混ざっていたら触らない() {
        // 当たらなければ生のテキストのまま出る。**壊れるのではなく元に戻る**（設計§4）
        assert_eq!(
            slash_command("これを見て <command-name>/pjt_read</command-name>"),
            None
        );
        assert_eq!(
            slash_command("<command-name>pjt_read</command-name>"),
            None,
            "/ が無い"
        );
        assert_eq!(slash_command("ただの発言"), None);
    }

    #[test]
    fn 展開は同じ吹き出しの中身になる() {
        let mut threader = SessionThreader::new();
        let out = feed(
            &mut threader,
            &本体(
                "u1",
                "<command-message>x</command-message>\n<command-name>/x</command-name>",
            ),
        );
        assert_eq!(out.len(), 1);
        let (text, command) = 発言(&out[0]);
        assert_eq!(text, "/x", "**生のタグが1文字も残らない**");
        assert_eq!(command.unwrap().expansion, None, "この時点では展開が無い");
        let 本体のid = out[0].id.clone();

        let out = feed(&mut threader, &展開("u2", "u1", "コマンドの中身"));
        assert_eq!(out.len(), 1);
        assert_eq!(
            out[0].id, 本体のid,
            "**同じ ID で送り直す**（新しい行にしない）"
        );
        let (text, command) = 発言(&out[0]);
        assert_eq!(text, "/x", "打った形は変わらない");
        assert_eq!(
            command.unwrap().expansion.as_deref(),
            Some("コマンドの中身")
        );
    }

    #[test]
    fn 展開が無い本体はそのまま出る() {
        // **展開が無いほうが多数派である**（実測でコマンド本体の34%にしか展開が無い）
        let mut threader = SessionThreader::new();
        let out = feed(
            &mut threader,
            &本体(
                "u1",
                "<command-message>clear</command-message>\n<command-name>/clear</command-name>",
            ),
        );
        let (text, command) = 発言(&out[0]);
        assert_eq!(text, "/clear");
        assert_eq!(command.unwrap().expansion, None, "トグルを出さないための印");
    }

    #[test]
    fn 二つ打ったコマンドはそれぞれの展開を持つ() {
        // `[本体1][展開1][本体2][展開2]` の並び。**枠1つで捌ける**（設計§3-3）
        let mut threader = SessionThreader::new();
        let a = feed(
            &mut threader,
            &本体(
                "u1",
                "<command-message>a</command-message>\n<command-name>/a</command-name>",
            ),
        );
        let ea = feed(&mut threader, &展開("u2", "u1", "Aの中身"));
        let b = feed(
            &mut threader,
            &本体(
                "u3",
                "<command-message>b</command-message>\n<command-name>/b</command-name>",
            ),
        );
        let eb = feed(&mut threader, &展開("u4", "u3", "Bの中身"));

        assert_eq!(ea[0].id, a[0].id);
        assert_eq!(eb[0].id, b[0].id);
        assert_ne!(a[0].id, b[0].id);
        assert_eq!(
            発言(&ea[0]).1.unwrap().expansion.as_deref(),
            Some("Aの中身")
        );
        assert_eq!(
            発言(&eb[0]).1.unwrap().expansion.as_deref(),
            Some("Bの中身")
        );
    }

    #[test]
    fn 展開を待たずに次の本体が来たら枠を手放す() {
        // **展開が来ない本体のほうが多数派である**（実測66%）。抱えたままにすると、
        // 次のコマンドの展開が前の本体を指していないせいで**行として溢れる**（設計§3-4）
        let mut threader = SessionThreader::new();
        feed(
            &mut threader,
            &本体(
                "u1",
                "<command-message>clear</command-message>\n<command-name>/clear</command-name>",
            ),
        );
        let 次 = feed(
            &mut threader,
            &本体(
                "u3",
                "<command-message>b</command-message>\n<command-name>/b</command-name>",
            ),
        );
        let 展 = feed(&mut threader, &展開("u4", "u3", "Bの中身"));

        assert_eq!(展.len(), 1);
        assert_eq!(展[0].id, 次[0].id, "**新しいほうの本体が展開を受け取る**");
        assert_eq!(
            発言(&展[0]).1.unwrap().expansion.as_deref(),
            Some("Bの中身")
        );
    }

    #[test]
    fn 親が違う差し込みは吸い込まれない() {
        // **フックの注入をコマンドの展開として吸わない。** `promptId` を鍵にすると
        // ここが壊れる（設計§3-2）
        let mut threader = SessionThreader::new();
        let 本 = feed(
            &mut threader,
            &本体(
                "u1",
                "<command-message>x</command-message>\n<command-name>/x</command-name>",
            ),
        );
        let 注入 = feed(
            &mut threader,
            &展開("u9", "別のレコード", "フックが差し込んだ文"),
        );

        assert_eq!(注入.len(), 1, "独立した行として出る");
        assert_ne!(注入[0].id, 本[0].id, "本体へ吸い込まれていない");
        assert_eq!(発言(&本[0]).1.unwrap().expansion, None, "本体は空のまま");
        assert!(
            matches!(
                &注入[0].node,
                Node::UserMessage {
                    origin: protocol::MessageOrigin::Injected,
                    ..
                }
            ),
            "差し込まれた文として名乗る"
        );
    }

    #[test]
    fn 展開にぶら下がる子は吹き出しへ繋がる() {
        // 吸収してノードを出さないと、**展開の uuid が根へ解決される**（設計§5-1）。
        // その先の未知レコードが置き場所を見失うことを、ここで止める
        let mut threader = SessionThreader::new();
        let 本 = feed(
            &mut threader,
            &本体(
                "u1",
                "<command-message>x</command-message>\n<command-name>/x</command-name>",
            ),
        );
        feed(&mut threader, &展開("u2", "u1", "中身"));
        // 置き場所の解決を実際に使うのは未知レコードのほう（`feed_unknown`）
        let 子 = feed(
            &mut threader,
            r#"{"type":"知らない種別","uuid":"u3","parentUuid":"u2"}"#,
        );
        assert_eq!(
            子[0].parent.as_ref(),
            Some(&本[0].id),
            "展開の子が、本体の吹き出しにぶら下がる"
        );
    }

    #[test]
    fn 生のタグはノードに残らない() {
        let mut threader = SessionThreader::new();
        let out = feed(
            &mut threader,
            &本体(
                "u1",
                "<command-message>x</command-message>\n<command-name>/x</command-name>\n<command-args>引数</command-args>",
            ),
        );
        let text = serde_json::to_string(&out[0].node).unwrap();
        assert!(
            !text.contains("command-name"),
            "生のタグが残っている: {text}"
        );
        assert!(
            !text.contains("command-message"),
            "生のタグが残っている: {text}"
        );
        assert!(
            !text.contains("command-args"),
            "生のタグが残っている: {text}"
        );
    }
}

#[cfg(test)]
mod コマンドが根になる場合 {
    #![allow(non_snake_case)]
    use super::*;
    use crate::parse::parse_line;

    #[test]
    fn 一通目がスラッシュコマンドでも会話の根になる() {
        // ここを外すと `/rewind` の枝が数えられなくなる（巻き戻しが検知されない）
        let mut threader = SessionThreader::new();
        let line = r#"{"type":"user","uuid":"u1","parentUuid":null,"origin":{"kind":"human"},"message":{"role":"user","content":"<command-message>x</command-message>\n<command-name>/x</command-name>"}}"#;
        threader.feed_record("/p/s.jsonl", None, &parse_line(line));
        assert_eq!(
            threader.files["/p/s.jsonl"].roots_seen, 1,
            "コマンドも根として数える"
        );
    }
}

#[cfg(test)]
mod エラーの名乗り {
    #![allow(non_snake_case)]
    use super::*;
    use crate::parse::parse_line;

    /// アシスタントの本文を1行つくる。`extra` はトップレベルへ足す欄。
    fn 本文(extra: &str, text: &str) -> String {
        let head = if extra.is_empty() {
            String::new()
        } else {
            format!("{extra},")
        };
        format!(
            r#"{{"type":"assistant","uuid":"a1",{head}"message":{{"role":"assistant","content":[{{"type":"text","text":{}}}]}}}}"#,
            serde_json::to_string(text).unwrap()
        )
    }

    fn 出た(line: &str) -> Node {
        let mut threader = SessionThreader::new();
        let nodes = threader.feed_record("/p/s.jsonl", None, &parse_line(line));
        nodes
            .into_iter()
            .map(|n| n.node)
            .find(|n| matches!(n, Node::AssistantText { .. }))
            .expect("アシスタントの本文が1つ出ること")
    }

    #[test]
    fn 記録が名乗ったエラーは印が立つ() {
        let node = 出た(&本文(r#""isApiErrorMessage":true"#, "Request timed out"));
        assert_eq!(
            node,
            Node::AssistantText {
                text: "Request timed out".to_string(),
                error: true,
            }
        );
    }

    /// **これは落とせない。** `No response requested.` は印を持たない**ただの短い返事**で、
    /// `Request timed out` と画面上まったく同じ姿で並ぶ。字面で見分けると必ず巻き込む。
    #[test]
    fn 印を持たない短い返事はエラーにしない() {
        let node = 出た(&本文(
            r#""isApiErrorMessage":false"#,
            "No response requested.",
        ));
        assert_eq!(
            node,
            Node::AssistantText {
                text: "No response requested.".to_string(),
                error: false,
            }
        );
    }

    #[test]
    fn 欄ごと無い古い記録はエラーにしない() {
        let node = 出た(&本文("", "Request timed out"));
        assert!(
            matches!(node, Node::AssistantText { error: false, .. }),
            "印が無ければエラーでない側へ倒れること（安全側）"
        );
    }

    /// 本文が「エラーらしく」見えても、**印が無ければエラーにしない**。
    /// 利用者が同じ字を引用しただけのものを赤くしないための門である（設計§1-4 と同じ形）。
    #[test]
    fn エラーらしい字でも印が無ければ赤くしない() {
        let node = 出た(&本文("", "API Error: 529 Overloaded"));
        assert!(matches!(node, Node::AssistantText { error: false, .. }));
    }
}

#[cfg(test)]
mod 読まれる前の取り消し {
    #![allow(non_snake_case)]
    use super::*;
    use crate::parse::parse_line;

    fn 人(uuid: &str, text: &str) -> String {
        format!(
            r#"{{"type":"user","uuid":"{uuid}","parentUuid":null,"origin":{{"kind":"human"}},"message":{{"role":"user","content":{}}}}}"#,
            serde_json::to_string(text).unwrap()
        )
    }

    /// 中断マーカー。`id` を渡すと `interruptedMessageId` を持つ（＝返し始めていた）。
    fn 中断(uuid: &str, parent: &str, id: Option<&str>) -> String {
        let 欄 = id
            .map(|v| format!(r#","interruptedMessageId":"{v}""#))
            .unwrap_or_default();
        format!(
            r#"{{"type":"user","uuid":"{uuid}","parentUuid":"{parent}"{欄},"message":{{"role":"user","content":"[Request interrupted by user]"}}}}"#
        )
    }

    fn 流す(lines: &[String]) -> Vec<TreeNode> {
        let mut threader = SessionThreader::new();
        let mut out = Vec::new();
        for line in lines {
            out.extend(threader.feed_record("/p/s.jsonl", None, &parse_line(line)));
        }
        out
    }

    fn 取り消された(nodes: &[TreeNode], text: &str) -> bool {
        nodes.iter().any(|n| {
            matches!(
                &n.node,
                Node::UserMessage { text: t, cancelled: true, .. } if t == text
            )
        })
    }

    #[test]
    fn 返し始める前に止めたら発言に印が立つ() {
        let out = 流す(&[人("u1", "やっぱりやめる"), 中断("i1", "u1", None)]);
        assert!(
            取り消された(&out, "やっぱりやめる"),
            "同じ ID で送り直され、印が立つこと"
        );
    }

    /// **これは落とせない。** `interruptedMessageId` はアシスタントのメッセージ ID なので、
    /// **持っていれば返し始めていた**＝「読まれる前」ではない。
    #[test]
    fn 返し始めたあとに止めても印は立たない() {
        let out = 流す(&[人("u1", "やって"), 中断("i1", "u1", Some("msg_01"))]);
        assert!(
            !取り消された(&out, "やって"),
            "読まれた後は取り消しにしない"
        );
    }

    #[test]
    fn 別の発言を指す中断では印が立たない() {
        let out = 流す(&[
            人("u1", "ひとつ目"),
            人("u2", "ふたつ目"),
            中断("i1", "u1", None),
        ]);
        // 枠は1つなので、直前（u2）しか覚えていない。**取り違えて u2 へ印を付けない**
        assert!(!取り消された(&out, "ひとつ目"));
        assert!(!取り消された(&out, "ふたつ目"));
    }

    #[test]
    fn 機械が入れた文は取り消しの相手にならない() {
        let 機械 = r#"{"type":"user","uuid":"m1","parentUuid":null,"origin":{"kind":"task-notification"},"message":{"role":"user","content":"報告"}}"#;
        let out = 流す(&[機械.to_string(), 中断("i1", "m1", None)]);
        assert!(!取り消された(&out, "報告"), "人の発言だけを枠に入れる");
    }

    /// **記録は捨てない**（ガイドライン「「表示しない」と「捨てる」は別」）。
    /// 中断マーカー自身もノードとして出る——`uuid` を持ち、子がぶら下がりうる。
    #[test]
    fn 中断マーカー自身も残る() {
        let out = 流す(&[人("u1", "やめる"), 中断("i1", "u1", None)]);
        assert!(
            out.iter().any(|n| matches!(
                &n.node,
                Node::UserMessage {
                    origin: protocol::MessageOrigin::Interrupted,
                    ..
                }
            )),
            "中断の印そのものも出ること"
        );
    }
}

#[cfg(test)]
mod 巻き戻しの分かれ目 {
    #![allow(non_snake_case)]
    use super::*;
    use crate::parse::parse_line;

    fn feed(threader: &mut SessionThreader, line: &str) -> Vec<TreeNode> {
        threader.feed_record("/p/s.jsonl", None, &parse_line(line))
    }

    fn 流す(lines: &[String]) -> Vec<TreeNode> {
        let mut threader = SessionThreader::new();
        let mut out = Vec::new();
        for line in lines {
            out.extend(feed(&mut threader, line));
        }
        out
    }

    fn 中断(uuid: &str, parent: &str, id: Option<&str>) -> String {
        let 欄 = id
            .map(|v| format!(r#","interruptedMessageId":"{v}""#))
            .unwrap_or_default();
        format!(
            r#"{{"type":"user","uuid":"{uuid}","parentUuid":"{parent}"{欄},"message":{{"role":"user","content":"[Request interrupted by user]"}}}}"#
        )
    }

    fn 発言(uuid: &str, parent: &str, text: &str) -> String {
        format!(
            r#"{{"type":"user","uuid":"{uuid}","parentUuid":"{parent}","origin":{{"kind":"human"}},"message":{{"role":"user","content":{}}}}}"#,
            serde_json::to_string(text).unwrap()
        )
    }

    fn 根の発言(uuid: &str, text: &str) -> String {
        format!(
            r#"{{"type":"user","uuid":"{uuid}","parentUuid":null,"origin":{{"kind":"human"}},"message":{{"role":"user","content":{}}}}}"#,
            serde_json::to_string(text).unwrap()
        )
    }

    fn 返答(uuid: &str, parent: &str) -> String {
        format!(
            r#"{{"type":"assistant","uuid":"{uuid}","parentUuid":"{parent}","message":{{"role":"assistant","content":[{{"type":"text","text":"返答 {uuid}"}}]}}}}"#
        )
    }

    fn ターン終わり(uuid: &str, parent: &str) -> String {
        format!(
            r#"{{"type":"system","subtype":"turn_duration","uuid":"{uuid}","parentUuid":"{parent}"}}"#
        )
    }

    fn 印の行き先(nodes: &[TreeNode], uuid: &str) -> Option<String> {
        let id = format!("{uuid}.0");
        let node = nodes.iter().find(|node| node.id.0 == id)?;
        match &node.node {
            Node::UserMessage { supersedes, .. } => {
                supersedes.as_ref().map(|target| target.0.clone())
            }
            _ => None,
        }
    }

    fn 全部の印(nodes: &[TreeNode]) -> Vec<(String, String)> {
        nodes
            .iter()
            .filter_map(|node| match &node.node {
                Node::UserMessage {
                    supersedes: Some(target),
                    ..
                } => Some((node.id.0.clone(), target.0.clone())),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn 同じ親の2つ目の人の発言に最初の子の先頭ノードを書く() {
        let out = 流す(&[
            根の発言("u1", "最初"),
            返答("a1", "u1"),
            ターン終わり("t1", "a1"),
            発言("u2", "t1", "古い言い方"),
            返答("a2", "u2"),
            発言("u3", "t1", "言い直し"),
            返答("a3", "u3"),
        ]);
        assert_eq!(印の行き先(&out, "u1"), None, "根は巻き戻しではない");
        assert_eq!(印の行き先(&out, "u2"), None, "最初の子は印を持たない");
        assert_eq!(
            印の行き先(&out, "u3"),
            Some("u2.0".to_string()),
            "2つ目の子は、最初の子の先頭を指す"
        );
        assert!(
            out.iter().all(|node| node.branch == 0),
            "番号は動かさない：分かれ目の前も後も同じ枝"
        );
    }

    #[test]
    fn 子が三つ以上でもどれも最初の子を指す() {
        let out = 流す(&[
            根の発言("u1", "最初"),
            返答("a1", "u1"),
            ターン終わり("t1", "a1"),
            発言("u2", "t1", "1つ目"),
            返答("a2", "u2"),
            発言("u3", "t1", "2つ目"),
            返答("a3", "u3"),
            発言("u4", "t1", "3つ目"),
        ]);
        assert_eq!(
            全部の印(&out),
            vec![
                ("u3.0".to_string(), "u2.0".to_string()),
                ("u4.0".to_string(), "u2.0".to_string()),
            ],
            "2つ目も3つ目も先頭は最初の子（間の兄弟ごと畳める）"
        );
    }

    #[test]
    fn 分かれ目の中の分かれ目も別々に印を持つ() {
        let out = 流す(&[
            根の発言("u0", "前置き"),
            返答("a0", "u0"),
            ターン終わり("p", "a0"),
            発言("c1", "p", "外の古い枝"),
            返答("a1", "c1"),
            ターン終わり("q", "a1"),
            発言("d1", "q", "内の古い枝"),
            発言("d2", "q", "内の言い直し"),
            返答("a2", "d2"),
            発言("c2", "p", "外の言い直し"),
            返答("a3", "c2"),
        ]);
        assert_eq!(
            全部の印(&out),
            vec![
                ("d2.0".to_string(), "d1.0".to_string()),
                ("c2.0".to_string(), "c1.0".to_string()),
            ]
        );
    }

    #[test]
    fn 同じ記録をもう一度読んでも自分自身を巻き戻したことにしない() {
        let mut threader = SessionThreader::new();
        let line = 発言("u2", "t1", "同じ記録");
        feed(&mut threader, &根の発言("u1", "最初"));
        feed(&mut threader, &ターン終わり("t1", "u1"));
        let first = feed(&mut threader, &line);
        let again = feed(&mut threader, &line);
        assert_eq!(印の行き先(&first, "u2"), None);
        assert_eq!(印の行き先(&again, "u2"), None);
    }

    #[test]
    fn 会話の途中の親の無い記録を巻き戻しと数えない() {
        let 親無し = [
            (
                "知らせの行",
                r#"{"type":"system","subtype":"turn_duration","uuid":"x1","parentUuid":null}"#,
            ),
            (
                "機械が入れた文",
                r#"{"type":"user","uuid":"x1","parentUuid":null,"isMeta":true,"message":{"role":"user","content":"<system-reminder>x</system-reminder>"}}"#,
            ),
            (
                "裏の作業の知らせ",
                r#"{"type":"user","uuid":"x1","parentUuid":null,"origin":{"kind":"task-notification"},"message":{"role":"user","content":"終わった"}}"#,
            ),
        ];
        for (名前, 行) in 親無し {
            let out = 流す(&[
                根の発言("u1", "最初"),
                返答("a1", "u1"),
                ターン終わり("t1", "a1"),
                行.to_string(),
                発言("u2", "x1", "続き"),
            ]);
            assert_eq!(全部の印(&out), vec![], "{名前}の下の発言で、会話を畳まない");
            assert!(
                out.iter().all(|node| node.branch == 0),
                "{名前}で枝の番号を進めない"
            );
        }
    }

    #[test]
    fn 人の発言でない子は巻き戻しに数えない() {
        let 他人の行 = [
            (
                "ツールの結果だけの行",
                r#"{"type":"user","uuid":"x2","parentUuid":"t1","origin":{"kind":"external"},"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_x","content":"ok"}]}}"#,
            ),
            (
                "フックなどが入れた文",
                r#"{"type":"user","uuid":"x2","parentUuid":"t1","isMeta":true,"message":{"role":"user","content":"<system-reminder>x</system-reminder>"}}"#,
            ),
            (
                "中断の印",
                r#"{"type":"user","uuid":"x2","parentUuid":"t1","message":{"role":"user","content":"[Request interrupted by user]"}}"#,
            ),
            (
                "サブエージェントの行",
                r#"{"type":"user","uuid":"x2","parentUuid":"t1","isSidechain":true,"origin":{"kind":"human"},"message":{"role":"user","content":"子への指示"}}"#,
            ),
            (
                "名乗りの無い発言",
                r#"{"type":"user","uuid":"x2","parentUuid":"t1","message":{"role":"user","content":"印なし"}}"#,
            ),
            (
                "他セッションからの連絡",
                r#"{"type":"user","uuid":"x2","parentUuid":"t1","origin":{"kind":"peer","name":"p"},"message":{"role":"user","content":"連絡"}}"#,
            ),
        ];
        for (名前, 行) in 他人の行 {
            let out = 流す(&[
                根の発言("u1", "最初"),
                ターン終わり("t1", "u1"),
                発言("u2", "t1", "人の発言"),
                行.to_string(),
            ]);
            assert_eq!(全部の印(&out), vec![], "{名前}は巻き戻しに数えない");
        }
    }

    #[test]
    fn 人でない子が先にあっても人の2つ目から印を付ける() {
        let out = 流す(&[
            根の発言("u1", "最初"),
            ターン終わり("t1", "u1"),
            r#"{"type":"user","uuid":"m1","parentUuid":"t1","isMeta":true,"message":{"role":"user","content":"機械の文"}}"#.to_string(),
            発言("u2", "t1", "1つ目"),
            発言("u3", "t1", "2つ目"),
        ]);
        assert_eq!(
            全部の印(&out),
            vec![("u3.0".to_string(), "u2.0".to_string())]
        );
    }

    #[test]
    fn 要約の根の枝分かれと混ざっても番号と印が矛盾しない() {
        let out = 流す(&[
            根の発言("r1", "1つ目の根"),
            返答("a1", "r1"),
            根の発言("r2", "2つ目の根"),
            返答("b1", "r2"),
            ターン終わり("t2", "b1"),
            発言("c1", "t2", "古い言い方"),
            返答("b2", "c1"),
            発言("c2", "t2", "言い直し"),
        ]);
        let 番号 = |id: &str| out.iter().find(|n| n.id.0 == id).map(|n| n.branch);
        assert_eq!(番号("r1.0"), Some(0));
        assert_eq!(番号("r2.0"), Some(1), "根の枝分かれは従来どおり番号が進む");
        assert_eq!(番号("c1.0"), Some(1));
        assert_eq!(番号("c2.0"), Some(1), "巻き戻しでは番号を進めない");
        assert_eq!(
            全部の印(&out),
            vec![("c2.0".to_string(), "c1.0".to_string())]
        );
    }

    #[test]
    fn スラッシュコマンドの言い直しにも印が付く() {
        let コマンド = r#"{"type":"user","uuid":"u3","parentUuid":"t1","origin":{"kind":"human"},"message":{"role":"user","content":"<command-message>compact</command-message>\n<command-name>/compact</command-name>"}}"#;
        let out = 流す(&[
            根の発言("u1", "最初"),
            ターン終わり("t1", "u1"),
            発言("u2", "t1", "古い言い方"),
            コマンド.to_string(),
        ]);
        assert_eq!(印の行き先(&out, "u3"), Some("u2.0".to_string()));
    }

    #[test]
    fn 画像が先に出る発言も先頭のノードから畳む() {
        let 画像つき = r#"{"type":"user","uuid":"u2","parentUuid":"t1","origin":{"kind":"human"},"message":{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"x"}},{"type":"text","text":"これを見て"}]}}"#;
        let out = 流す(&[
            根の発言("u1", "最初"),
            ターン終わり("t1", "u1"),
            画像つき.to_string(),
            発言("u3", "t1", "言い直し"),
        ]);
        assert_eq!(
            印の行き先(&out, "u3"),
            Some("u2.0".to_string()),
            "先頭は本文ではなく、その記録が最初に出したノード（画像）"
        );
    }

    #[test]
    fn 途中から読み直しても同じ印になる() {
        let lines = [
            根の発言("u1", "最初"),
            ターン終わり("t1", "u1"),
            発言("u2", "t1", "古い言い方"),
            返答("a2", "u2"),
            発言("u3", "t1", "言い直し"),
        ];
        let mut threader = SessionThreader::new();
        for line in &lines[..4] {
            let _ = feed(&mut threader, line);
        }
        let last = feed(&mut threader, &lines[4]);
        assert_eq!(印の行き先(&last, "u3"), Some("u2.0".to_string()));
    }

    #[test]
    fn 印を持つ発言はツールの結果などで送り直されても印を保つ() {
        let out = 流す(&[
            根の発言("u1", "最初"),
            ターン終わり("t1", "u1"),
            発言("u2", "t1", "古い言い方"),
            発言("u3", "t1", "言い直し"),
            中断("i1", "u3", None),
        ]);
        let u3: Vec<_> = out.iter().filter(|n| n.id.0 == "u3.0").collect();
        assert_eq!(u3.len(), 2, "取り消しで送り直される");
        for node in u3 {
            assert!(
                matches!(
                    &node.node,
                    Node::UserMessage {
                        supersedes: Some(_),
                        ..
                    }
                ),
                "送り直しでも印が残る"
            );
        }
    }
}

#[cfg(test)]
mod サブエージェントの状態 {
    #![allow(non_snake_case)]
    use super::*;
    use crate::parse::parse_line;
    use protocol::{SubagentOutcome, SubagentProgress};
    use serde_json::json;
    use std::collections::BTreeMap;

    const MAIN: &str = "/p/s.jsonl";

    fn 時刻(秒: u32) -> String {
        format!("2026-01-01T00:{:02}:{:02}.000Z", 秒 / 60, 秒 % 60)
    }

    fn ミリ秒(秒: u32) -> i64 {
        parse_line(&json!({"type":"user","timestamp": 時刻(秒)}).to_string())
            .ts
            .expect("時刻が読める")
    }

    fn 呼び出し(uuid: &str, 秒: u32, tool_use_id: &str) -> String {
        json!({"type":"assistant","uuid":uuid,"timestamp":時刻(秒),"message":{"content":[
            {"type":"tool_use","id":tool_use_id,"name":"Agent","input":{"description":"調べる"}}]}})
        .to_string()
    }

    fn 道具(uuid: &str, 秒: u32, tool_use_id: &str) -> String {
        json!({"type":"assistant","uuid":uuid,"timestamp":時刻(秒),"message":{"content":[
            {"type":"tool_use","id":tool_use_id,"name":"Read","input":{}}]}})
        .to_string()
    }

    fn 本文(uuid: &str, 秒: u32) -> String {
        json!({"type":"assistant","uuid":uuid,"timestamp":時刻(秒),
            "message":{"content":[{"type":"text","text":"途中の本文"}]}})
        .to_string()
    }

    fn 結果(uuid: &str, 秒: u32, tool_use_id: &str, text: &str, extra: Value) -> String {
        let mut line = json!({"type":"user","uuid":uuid,"timestamp":時刻(秒),"message":{"content":[
            {"type":"tool_result","tool_use_id":tool_use_id,
             "content":[{"type":"text","text":text}]}]}});
        if let (Some(line), Some(extra)) = (line.as_object_mut(), extra.as_object()) {
            line.extend(extra.clone());
        }
        line.to_string()
    }

    fn 背景の結果(uuid: &str, 秒: u32, tool_use_id: &str, agent: &str) -> String {
        結果(
            uuid,
            秒,
            tool_use_id,
            "Async agent launched successfully.",
            json!({"toolUseResult":{"isAsync":true,"status":"async_launched","agentId":agent}}),
        )
    }

    fn 知らせ(uuid: &str, 秒: u32, text: &str) -> String {
        json!({"type":"user","uuid":uuid,"timestamp":時刻(秒),
            "origin":{"kind":"task-notification"},"message":{"content":text}})
        .to_string()
    }

    fn 知らせの文(ids: &[&str], status: &str) -> String {
        let ids: String = ids
            .iter()
            .map(|id| format!("<task-id>{id}</task-id>\n"))
            .collect();
        format!(
            "<task-notification>\n{ids}<status>{status}</status>\n<summary>終わり</summary>\n</task-notification>"
        )
    }

    fn file_of(agent: &str) -> String {
        format!("/p/s/subagents/agent-{agent}.jsonl")
    }

    fn meta(agent: &str, tool_use_id: Option<&str>, parent: Option<&str>) -> AgentMeta {
        AgentMeta {
            agent_id: agent.to_string(),
            agent_type: "Explore".to_string(),
            tool_use_id: tool_use_id.map(str::to_string),
            parent_agent_id: parent.map(str::to_string),
            spawn_depth: None,
            transcript_path: file_of(agent),
            finished: false,
        }
    }

    struct 台 {
        threader: SessionThreader,
        rows: BTreeMap<String, TreeNode>,
    }

    impl 台 {
        fn new() -> Self {
            Self {
                threader: SessionThreader::new(),
                rows: BTreeMap::new(),
            }
        }

        fn 本体(&mut self, line: &str) -> &mut Self {
            self.threader.feed_record(MAIN, None, &parse_line(line));
            self
        }

        fn 相手(&mut self, agent: &str, line: &str) -> &mut Self {
            self.threader
                .feed_record(&file_of(agent), Some(agent), &parse_line(line));
            self
        }

        fn meta(&mut self, meta: AgentMeta) -> &mut Self {
            self.threader.feed_meta(meta);
            self
        }

        fn 起こす(&mut self, agent: &str, 秒: u32) -> &mut Self {
            let call = format!("toolu_{agent}");
            self.meta(meta(agent, Some(&call), None));
            self.本体(&呼び出し(&format!("call-{agent}"), 秒, &call))
        }

        fn 背景で起こす(&mut self, agent: &str, 秒: u32) -> &mut Self {
            self.起こす(agent, 秒);
            self.本体(&背景の結果(
                &format!("launched-{agent}"),
                秒 + 1,
                &format!("toolu_{agent}"),
                agent,
            ))
        }

        fn 締める(&mut self) -> usize {
            let updates = self.threader.take_subagent_updates();
            let count = updates.len();
            for node in updates {
                self.rows.insert(node.id.0.clone(), node);
            }
            count
        }

        fn 状態(&mut self, agent: &str) -> SubagentProgress {
            self.締める();
            match &self
                .rows
                .get(&format!("agent:{agent}"))
                .expect("行がある")
                .node
            {
                Node::Subagent {
                    progress: Some(progress),
                    ..
                } => progress.clone(),
                other => panic!("状態の無い行: {other:?}"),
            }
        }

        fn 結末(&mut self, agent: &str) -> SubagentOutcome {
            self.状態(agent).outcome
        }
    }

    #[test]
    fn 一通の知らせの複数の番号は全員を止める() {
        let mut 台 = 台::new();
        台.背景で起こす("a1", 1).背景で起こす("a2", 3);
        assert_eq!(台.結末("a1"), SubagentOutcome::Running);
        台.本体(&知らせ("n1", 10, &知らせの文(&["a1", "a2"], "stopped")));
        assert_eq!(台.結末("a1"), SubagentOutcome::Stopped);
        assert_eq!(台.結末("a2"), SubagentOutcome::Stopped);
    }

    #[test]
    fn 一つの文に並んだ知らせは一つずつ読む() {
        let mut 台 = 台::new();
        台.背景で起こす("a1", 1).背景で起こす("a2", 3);
        let text = format!(
            "[SYSTEM NOTIFICATION - NOT USER INPUT]\n{}\n{}",
            知らせの文(&["a1"], "completed"),
            知らせの文(&["a2"], "failed")
        );
        台.本体(&知らせ("n1", 10, &text));
        assert_eq!(台.結末("a1"), SubagentOutcome::Completed);
        assert_eq!(台.結末("a2"), SubagentOutcome::Failed);
    }

    #[test]
    fn 知らせの結末を読み替える() {
        for (status, outcome) in [
            ("completed", SubagentOutcome::Completed),
            ("failed", SubagentOutcome::Failed),
            ("cancelled", SubagentOutcome::Cancelled),
            ("killed", SubagentOutcome::Stopped),
            ("stopped", SubagentOutcome::Stopped),
            ("paused", SubagentOutcome::Unknown),
        ] {
            let mut 台 = 台::new();
            台.背景で起こす("a1", 1);
            台.本体(&知らせ("n1", 10, &知らせの文(&["a1"], status)));
            assert_eq!(台.結末("a1"), outcome, "{status}");
        }
    }

    #[test]
    fn statusの無い知らせでは終わらない() {
        let mut 台 = 台::new();
        台.背景で起こす("a1", 1);
        台.本体(&知らせ(
            "n1",
            10,
            "<task-notification>\n<task-id>a1</task-id>\n<summary>途中</summary>\n<event><status>completed</status></event>\n</task-notification>",
        ));
        assert_eq!(台.結末("a1"), SubagentOutcome::Running);
    }

    #[test]
    fn 本文の中の番号と結末は拾わない() {
        let mut 台 = 台::new();
        台.背景で起こす("a1", 1)
            .背景で起こす("a2", 3)
            .背景で起こす("a3", 5);
        let text = format!(
            "<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<summary><task-id>a2</task-id></summary>\n<result>引用：{}\n<task-id>a3</task-id><status>failed</status></result>\n</task-notification>",
            知らせの文(&["a2"], "failed")
        );
        台.本体(&知らせ("n1", 10, &text));
        assert_eq!(台.結末("a1"), SubagentOutcome::Completed);
        assert_eq!(台.結末("a2"), SubagentOutcome::Running);
        assert_eq!(台.結末("a3"), SubagentOutcome::Running);
    }

    #[test]
    fn 人が引用した知らせでは終わらない() {
        let mut 台 = 台::new();
        台.背景で起こす("a1", 1);
        台.本体(
            &json!({"type":"user","uuid":"h1","timestamp":時刻(10),"origin":{"kind":"human"},
                "message":{"content":知らせの文(&["a1"], "completed")}})
            .to_string(),
        );
        assert_eq!(台.結末("a1"), SubagentOutcome::Running);
    }

    #[test]
    fn 作業の途中に届いた知らせでも終わる() {
        let mut 台 = 台::new();
        台.背景で起こす("a1", 1);
        台.本体(
            &json!({"type":"attachment","uuid":"q1","timestamp":時刻(10),"attachment":{
                "type":"queued_command","commandMode":"task-notification",
                "origin":{"kind":"task-notification"},
                "prompt":知らせの文(&["a1"], "completed")}})
            .to_string(),
        );
        assert_eq!(台.結末("a1"), SubagentOutcome::Completed);
    }

    #[test]
    fn 相手のファイルに届いた知らせで入れ子が終わる() {
        let mut 台 = 台::new();
        台.背景で起こす("a1", 1);
        台.meta(meta("b1", Some("toolu_b1"), Some("a1")));
        台.相手("a1", &呼び出し("c1", 3, "toolu_b1"));
        台.相手(
            "a1",
            &結果(
                "r1",
                4,
                "toolu_b1",
                "Async agent launched successfully. (internal)",
                json!({}),
            ),
        );
        assert_eq!(
            台.結末("b1"),
            SubagentOutcome::Running,
            "背景の起動は終わりではない"
        );
        台.相手("b1", &本文("t1", 5));
        assert_eq!(台.結末("b1"), SubagentOutcome::Running);

        台.相手("a1", &知らせ("n1", 9, &知らせの文(&["b1"], "completed")));
        assert_eq!(台.結末("b1"), SubagentOutcome::Completed);
        assert_eq!(台.結末("a1"), SubagentOutcome::Running);
    }

    #[test]
    fn 前景の相手はツールの結果で終わる() {
        let mut 台 = 台::new();
        台.起こす("a1", 1).起こす("a2", 2);
        台.本体(&結果(
            "r1",
            8,
            "toolu_a1",
            "報告",
            json!({"toolUseResult":{"status":"completed","agentId":"a1"}}),
        ));
        let mut 失敗 = 結果("r2", 9, "toolu_a2", "boom", json!({}));
        失敗 = 失敗.replace(
            r#""type":"tool_result""#,
            r#""type":"tool_result","is_error":true"#,
        );
        台.本体(&失敗);
        assert_eq!(台.結末("a1"), SubagentOutcome::Completed);
        assert_eq!(台.結末("a2"), SubagentOutcome::Failed);
    }

    #[test]
    fn スキルから分かれた相手は起こした印が無くてもスキルの結果で終わる() {
        let 分かれた = |agent: &str| json!({"toolUseResult":{"status":"forked","commandName":"review","agentId":agent}});
        let mut 台 = 台::new();
        台.meta(meta("a1", None, None));
        台.相手("a1", &本文("t1", 3));
        台.本体(&呼び出し("c1", 1, "toolu_s1"));
        assert_eq!(台.結末("a1"), SubagentOutcome::Running);
        台.本体(&結果("r1", 8, "toolu_s1", "済み", 分かれた("a1")));
        assert_eq!(台.結末("a1"), SubagentOutcome::Completed);

        台.meta(meta("a2", None, Some("a1")));
        台.相手("a1", &呼び出し("c2", 10, "toolu_s2"));
        台.相手("a2", &本文("t2", 12));
        台.相手("a1", &結果("r2", 14, "toolu_s2", "済み", 分かれた("a2")));
        assert_eq!(台.結末("a2"), SubagentOutcome::Completed);
    }

    #[test]
    fn metaより先に読んだ結果でも終わる() {
        let mut 台 = 台::new();
        台.本体(&呼び出し("c1", 1, "toolu_a1"));
        台.本体(&結果("r1", 8, "toolu_a1", "報告", json!({})));
        台.meta(meta("a1", Some("toolu_a1"), None));
        assert_eq!(台.結末("a1"), SubagentOutcome::Completed);
    }

    #[test]
    fn 終わった後に続きが動いたら実行中に戻り次の知らせで終わる() {
        let mut 台 = 台::new();
        台.背景で起こす("a1", 1);
        台.相手("a1", &本文("t1", 3));
        台.本体(&知らせ("n1", 5, &知らせの文(&["a1"], "completed")));
        assert_eq!(台.結末("a1"), SubagentOutcome::Completed);

        台.相手("a1", &本文("t2", 20));
        assert_eq!(台.結末("a1"), SubagentOutcome::Running);

        台.本体(&知らせ("n2", 25, &知らせの文(&["a1"], "killed")));
        assert_eq!(台.結末("a1"), SubagentOutcome::Stopped);
    }

    #[test]
    fn 届く順が時刻の順と違っても結果は同じ() {
        let 本体の行 = [
            知らせ("n1", 30, &知らせの文(&["a1"], "failed")),
            知らせ("n0", 10, &知らせの文(&["a1"], "completed")),
        ];
        let 相手の行 = [本文("t1", 3), 道具("t2", 25, "toolu_x")];
        let mut 本体が先 = 台::new();
        本体が先.背景で起こす("a1", 1);
        for line in &本体の行 {
            本体が先.本体(line);
        }
        for line in &相手の行 {
            本体が先.相手("a1", line);
        }
        let mut 相手が先 = 台::new();
        相手が先.背景で起こす("a1", 1);
        for line in &相手の行 {
            相手が先.相手("a1", line);
        }
        for line in 本体の行.iter().rev() {
            相手が先.本体(line);
        }
        let expected = SubagentProgress {
            outcome: SubagentOutcome::Failed,
            started_at: ミリ秒(3),
            last_at: ミリ秒(25),
            tool_count: 1,
            model: None,
            effort: None,
        };
        assert_eq!(本体が先.状態("a1"), expected);
        assert_eq!(相手が先.状態("a1"), expected);
    }

    #[test]
    fn ツールは自分の分だけを一度ずつ数える() {
        let mut 台 = 台::new();
        台.背景で起こす("a1", 1);
        台.meta(meta("b1", Some("toolu_b1"), Some("a1")));
        台.相手("a1", &道具("t1", 3, "toolu_1"));
        台.相手("a1", &道具("t1", 3, "toolu_1"));
        台.相手("a1", &呼び出し("c1", 4, "toolu_b1"));
        台.相手("b1", &道具("u1", 5, "toolu_2"));
        台.相手("b1", &道具("u2", 6, "toolu_3"));
        台.相手("b1", &道具("u3", 7, "toolu_4"));
        assert_eq!(台.状態("a1").tool_count, 2);
        assert_eq!(台.状態("b1").tool_count, 3);
    }

    fn 名乗る(uuid: &str, 秒: u32, model: &str, effort: Option<&str>) -> String {
        let mut 行: Value = serde_json::from_str(&本文(uuid, 秒)).expect("JSON");
        行["message"]["model"] = json!(model);
        if let Some(effort) = effort {
            行["effort"] = json!(effort);
        }
        行.to_string()
    }

    #[test]
    fn 動いているモデルは相手の最後の返答から取り_本体のモデルや内部の印は混ぜない() {
        let mut 台 = 台::new();
        台.背景で起こす("a1", 1);
        台.本体(&名乗る("m1", 2, "claude-opus-5-6", Some("high")));
        台.相手("a1", &本文("t0", 3));
        assert_eq!((台.状態("a1").model, 台.状態("a1").effort), (None, None));

        台.相手("a1", &名乗る("t1", 4, "claude-haiku-5-5", Some("xhigh")));
        let 状態 = 台.状態("a1");
        assert_eq!(状態.model, Some(ModelId::new("claude-haiku-5-5")));
        assert_eq!(状態.effort.as_deref(), Some("xhigh"));

        台.相手("a1", &名乗る("t2", 5, "<synthetic>", None));
        assert_eq!(台.状態("a1").model, Some(ModelId::new("claude-haiku-5-5")));

        台.相手("a1", &名乗る("t3", 6, "claude-sonnet-5-6", None));
        let 状態 = 台.状態("a1");
        assert_eq!(状態.model, Some(ModelId::new("claude-sonnet-5-6")));
        assert_eq!(状態.effort, None);
    }

    #[test]
    fn finishedが付けば終わる() {
        let mut 台 = 台::new();
        台.meta(AgentMeta {
            finished: true,
            ..meta("a1", None, None)
        });
        台.相手("a1", &本文("t1", 3));
        assert_eq!(台.結末("a1"), SubagentOutcome::Completed);
    }

    #[test]
    fn finishedの相手は知らせが最後の発言より後ならその結果() {
        let mut 台 = 台::new();
        台.背景で起こす("a1", 1);
        台.threader.set_agent_finished("a1", true);
        台.相手("a1", &本文("t1", 3));
        台.本体(&知らせ("n1", 5, &知らせの文(&["a1"], "failed")));
        assert_eq!(台.結末("a1"), SubagentOutcome::Failed);
        台.相手("a1", &本文("t2", 9));
        assert_eq!(台.結末("a1"), SubagentOutcome::Completed);
        台.threader.set_agent_finished("a1", false);
        assert_eq!(台.結末("a1"), SubagentOutcome::Running);
    }

    #[test]
    fn 行の時刻は起こした呼び出しの時刻() {
        let mut 台 = 台::new();
        台.本体(&呼び出し("c1", 2, "toolu_a1"));
        台.本体(&本文("x", 50));
        台.meta(meta("a1", Some("toolu_a1"), None));
        台.meta(meta("s1", None, None));
        台.相手("s1", &本文("t1", 33));
        台.締める();
        assert_eq!(台.rows["agent:a1"].ts, ミリ秒(2));
        assert_eq!(台.rows["agent:s1"].ts, ミリ秒(33));
    }

    #[test]
    fn 変わった相手だけを出し直す() {
        let mut 台 = 台::new();
        台.背景で起こす("a1", 1).背景で起こす("a2", 3);
        assert_eq!(台.締める(), 2);
        assert_eq!(台.締める(), 0);
        台.相手("a1", &本文("t1", 5));
        assert_eq!(台.締める(), 1, "最初の発言で始まりの時刻が決まる");
        台.相手("a1", &本文("t2", 6));
        assert_eq!(
            台.締める(),
            0,
            "実行中の相手は時刻が進むだけでは出し直さない"
        );
        台.相手("a1", &道具("t3", 7, "toolu_1"));
        assert_eq!(台.締める(), 1);
    }
}

#[cfg(test)]
mod 取り消した発言 {
    #![allow(non_snake_case)]
    use super::*;
    use crate::parse::parse_line;
    use serde_json::json;

    fn 流す(lines: &[String]) -> Vec<TreeNode> {
        let mut threader = SessionThreader::new();
        let mut out = Vec::new();
        for line in lines {
            out.extend(threader.feed_record("/p/s.jsonl", None, &parse_line(line)));
        }
        out
    }

    fn 根(uuid: &str) -> String {
        json!({"type":"system","subtype":"turn_duration","uuid":uuid,"parentUuid":null}).to_string()
    }

    fn 人(uuid: &str, parent: &str, prompt: &str) -> String {
        json!({"type":"user","uuid":uuid,"parentUuid":parent,"promptId":prompt,"origin":{"kind":"human"},
            "message":{"role":"user","content":format!("発言 {uuid}")}})
        .to_string()
    }

    fn 相棒(uuid: &str, parent: &str) -> String {
        json!({"type":"user","uuid":uuid,"parentUuid":parent,"isMeta":true,"turnCompanion":true,
            "message":{"role":"user","content":[{"type":"text","text":"[Image: source: /tmp/a.png]"}]}})
        .to_string()
    }

    fn 連絡(uuid: &str, parent: &str, prompt: &str) -> String {
        json!({"type":"user","uuid":uuid,"parentUuid":parent,"promptId":prompt,"isMeta":true,
            "origin":{"kind":"peer","name":"peer-x"},"message":{"role":"user","content":"連絡"}})
        .to_string()
    }

    fn 返答(uuid: &str, parent: &str) -> String {
        json!({"type":"assistant","uuid":uuid,"parentUuid":parent,
            "message":{"role":"assistant","content":[{"type":"text","text":format!("返答 {uuid}")}]}})
        .to_string()
    }

    fn 道具(uuid: &str, parent: &str, id: &str) -> String {
        json!({"type":"assistant","uuid":uuid,"parentUuid":parent,
            "message":{"role":"assistant","content":[{"type":"tool_use","id":id,"name":"Read","input":{}}]}})
        .to_string()
    }

    fn 結果(uuid: &str, parent: &str, id: &str) -> String {
        json!({"type":"user","uuid":uuid,"parentUuid":parent,
            "message":{"role":"user","content":[{"type":"tool_result","tool_use_id":id,"content":"ok"}]}})
        .to_string()
    }

    fn 添付(uuid: &str, parent: &str) -> String {
        json!({"type":"attachment","uuid":uuid,"parentUuid":parent,"attachment":{"type":"model"}})
            .to_string()
    }

    fn 圧縮(uuid: &str, logical: &str) -> String {
        json!({"type":"system","subtype":"compact_boundary","uuid":uuid,"parentUuid":null,
            "logicalParentUuid":logical,"content":"Conversation compacted"})
        .to_string()
    }

    fn 要約(uuid: &str, parent: &str, prompt: &str) -> String {
        json!({"type":"user","uuid":uuid,"parentUuid":parent,"promptId":prompt,"isCompactSummary":true,
            "message":{"role":"user","content":"This session is being continued"}})
        .to_string()
    }

    fn 覚え書き(uuid: &str, parent: &str) -> String {
        json!({"type":"user","uuid":uuid,"parentUuid":parent,"isMeta":true,
            "message":{"role":"user","content":"<local-command-caveat>Caveat: x</local-command-caveat>"}})
        .to_string()
    }

    fn 命令(uuid: &str, parent: &str, name: &str) -> String {
        json!({"type":"user","uuid":uuid,"parentUuid":parent,"promptId":format!("cmd-{uuid}"),
            "message":{"role":"user","content":format!("<command-name>/{name}</command-name>\n<command-message>{name}</command-message>")}})
        .to_string()
    }

    fn 印(nodes: &[TreeNode]) -> Vec<(String, String)> {
        nodes
            .iter()
            .filter_map(|node| match &node.node {
                Node::UserMessage {
                    supersedes: Some(target),
                    ..
                } => Some((node.id.0.clone(), target.0.clone())),
                _ => None,
            })
            .collect()
    }

    fn 取り消し(nodes: &[TreeNode]) -> Vec<String> {
        nodes
            .iter()
            .filter(|node| {
                matches!(
                    &node.node,
                    Node::UserMessage {
                        cancelled: true,
                        ..
                    }
                )
            })
            .map(|node| node.id.0.clone())
            .collect()
    }

    fn 対(a: &str, b: &str) -> (String, String) {
        (a.to_string(), b.to_string())
    }

    #[test]
    fn 取り消した後に他セッションの連絡が同じ親で始まったら連絡に印を付ける() {
        let out = 流す(&[
            根("t0"),
            人("h1", "t0", "p1"),
            返答("a1", "h1"),
            根("t9"),
            添付("t", "a1"),
            人("h2", "t", "p2"),
            相棒("m0", "h2"),
            連絡("m1", "t", "p3"),
            返答("a2", "m1"),
        ]);
        assert_eq!(印(&out), vec![対("m1.0", "h2.0")]);
        assert!(取り消し(&out).is_empty());
    }

    #[test]
    fn 同じ記録をもう一度読んでも自分を消したことにしない() {
        let line = 連絡("m1", "t", "p3");
        let out = 流す(&[根("t"), 人("h1", "t", "p1"), line.clone(), line]);
        assert_eq!(印(&out), vec![対("m1.0", "h1.0"), 対("m1.0", "h1.0")]);
    }

    #[test]
    fn 取り消した後の手元の命令には覚え書きでなく命令に印を付ける() {
        let out = 流す(&[
            根("x"),
            人("h1", "x", "p1"),
            覚え書き("c1", "x"),
            命令("n1", "c1", "model"),
        ]);
        assert_eq!(印(&out), vec![対("n1.0", "h1.0")]);
    }

    #[test]
    fn 要約をまたいで返事の無いまま次の発言が来たら前の発言は取り消された物() {
        let out = 流す(&[
            根("p0"),
            人("h", "p0", "p1"),
            添付("a1", "h"),
            圧縮("b", "a1"),
            添付("a2", "b"),
            要約("s", "a2", "p1"),
            人("n", "s", "p2"),
        ]);
        assert_eq!(取り消し(&out), vec!["h.0".to_string()]);
        assert_eq!(
            印(&out),
            Vec::<(String, String)>::new(),
            "間の要約まで畳まない"
        );
        let resent: Vec<_> = out.iter().filter(|node| node.id.0 == "h.0").collect();
        assert_eq!(resent.len(), 2, "同じ ID で送り直す");
    }

    #[test]
    fn 要約の途中の発言が返事を得ていたら取り消しにしない() {
        let out = 流す(&[
            根("p0"),
            人("h", "p0", "p1"),
            圧縮("b", "h"),
            要約("s", "b", "p1"),
            返答("r", "s"),
            人("n", "r", "p2"),
        ]);
        assert!(取り消し(&out).is_empty());
        assert!(印(&out).is_empty());
    }

    #[test]
    fn 返事の後の普通の要約と次の発言には何も起きない() {
        let out = 流す(&[
            根("p0"),
            人("h", "p0", "p1"),
            返答("r", "h"),
            圧縮("b", "r"),
            要約("s", "b", "p1"),
            人("n", "s", "p2"),
            返答("r2", "n"),
        ]);
        assert!(取り消し(&out).is_empty());
        assert!(印(&out).is_empty());
    }

    #[test]
    fn 手で打ったcompactには何も起きない() {
        let out = 流す(&[
            根("p0"),
            人("h", "p0", "p1"),
            返答("r", "h"),
            根("t9"),
            添付("td", "r"),
            圧縮("b", "td"),
            要約("s", "b", "p2"),
            覚え書き("c", "s"),
            命令("m", "c", "compact"),
            人("n", "m", "p3"),
        ]);
        assert!(取り消し(&out).is_empty());
        assert!(印(&out).is_empty());
    }

    #[test]
    fn 途中で吸収された追加の発言は何も消さない() {
        let 吸収 = json!({"type":"attachment","uuid":"q","parentUuid":"res",
            "attachment":{"type":"queued_command","prompt":"追加","origin":{"kind":"human"}}})
        .to_string();
        let out = 流す(&[
            根("p0"),
            人("h", "p0", "p1"),
            道具("u1", "h", "toolu_1"),
            結果("res", "u1", "toolu_1"),
            吸収,
            返答("r", "q"),
            人("n", "r", "p2"),
        ]);
        assert!(取り消し(&out).is_empty());
        assert!(印(&out).is_empty());
    }

    #[test]
    fn 道具の結果が並列に分かれても同じ発言に当たる() {
        let out = 流す(&[
            根("p0"),
            人("h", "p0", "p1"),
            道具("u1", "h", "toolu_1"),
            道具("u2", "u1", "toolu_2"),
            結果("r1", "u1", "toolu_1"),
            結果("r2", "u2", "toolu_2"),
            連絡("m", "r1", "p2"),
            返答("a", "r2"),
            人("n", "a", "p3"),
        ]);
        assert!(印(&out).is_empty());
        assert!(取り消し(&out).is_empty());
    }

    #[test]
    fn 親が一覧に無い発言は何も消さない() {
        let out = 流す(&[
            根("p0"),
            人("h", "p0", "p1"),
            返答("a", "h"),
            人("n", "知らない", "p2"),
        ]);
        assert!(印(&out).is_empty());
    }

    #[test]
    fn 根から始め直したら一覧は空にする() {
        let out = 流す(&[
            根("p0"),
            人("h", "p0", "p1"),
            json!({"type":"user","uuid":"r2","parentUuid":null,"origin":{"kind":"human"},
                "message":{"role":"user","content":"始め直し"}})
            .to_string(),
            人("n", "r2", "p2"),
        ]);
        assert!(印(&out).is_empty());
    }

    #[test]
    fn 消えた発言を指す先は消えた物のうち最初の物() {
        let out = 流す(&[
            根("p0"),
            人("h1", "p0", "p1"),
            返答("a1", "h1"),
            添付("t", "a1"),
            人("h2", "t", "p2"),
            人("h3", "h2", "p3"),
            連絡("m", "t", "p4"),
        ]);
        assert_eq!(印(&out), vec![対("m.0", "h2.0")]);
    }
}
