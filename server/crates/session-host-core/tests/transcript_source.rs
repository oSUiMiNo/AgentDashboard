//! 履歴の報告の門（`SessionManager::report_transcript`）が、いまのファイルのものだけを通すこと
//! （`リセットの直後に、離れたファイルの追記が積まれる`）。
//!
//! 乗り換え（`/resume`・`/clear`）を見つけたフックは、木を捨ててからパーサへ新しい
//! ファイルを頼む。頼みは非同期なので、その間に届く古いファイルのノードが捨てた後の木へ
//! 積まれうる。**窓は狭くて本物では踏めない**ので、門だけを直に叩く。
//!
//! 見分けるのは `source`（ノードが読まれたファイル）。引数の `transcript_path` は取りまとめ役が
//! 「監視を頼んだ先」を控えた値で、頼みを出した時点で新しいパスに変わるため、**パーサがまだ
//! 古いファイルを読んでいても新しいパスの名札で届く**。この名札だけを見る門は素通しになる。
//! そこで各テストは、名札を新しいパスにして `source` だけを古いパスにした形で叩く。

mod common;

use protocol::{Node, NodeId, TreeNode, ipc::ParsedNode, ws::ServerMessage};
use session_host_core::{
    session::{Session, SessionManager},
    state::{HookEvent, HookInput},
};
use std::sync::Arc;
use tokio::sync::broadcast;

const 古い: &str = "/p/9115e772.jsonl";
const 新しい: &str = "/p/b2c4d6f8.jsonl";

#[derive(Clone, Default)]
struct 行の溜め(Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for 行の溜め {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0
            .lock()
            .expect("ロックが壊れていない")
            .extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for 行の溜め {
    type Writer = Self;

    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}

fn ログを集める<T>(body: impl FnOnce() -> T) -> (T, String) {
    let 溜め = 行の溜め::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(溜め.clone())
        .with_ansi(false)
        .with_max_level(tracing::Level::INFO)
        .finish();
    let out = tracing::subscriber::with_default(subscriber, body);
    let text = String::from_utf8_lossy(&溜め.0.lock().expect("ロックが壊れていない")).into_owned();
    (out, text)
}

fn ノード(id: &str) -> Vec<ParsedNode> {
    vec![ParsedNode {
        node: TreeNode {
            id: NodeId(id.to_string()),
            parent: None,
            node: Node::AssistantText {
                text: id.to_string(),
                error: false,
            },
            ts: 1,
            branch: 0,
        },
        offset: 0,
    }]
}

fn 名乗らせる(manager: &Arc<SessionManager>, session: &Arc<Session>, path: &str) {
    manager.handle_hook(
        session,
        &HookInput::new(
            HookEvent::SessionStart,
            serde_json::json!({ "transcript_path": path }),
        ),
    );
}

/// これまでに届いた履歴の追記のノード番号を、届いた順に取り出す。
fn 積まれたもの(events: &mut broadcast::Receiver<ServerMessage>) -> Vec<String> {
    let mut ids = Vec::new();
    while let Ok(message) = events.try_recv() {
        if let ServerMessage::TranscriptAppend { nodes, .. } = message {
            ids.extend(nodes.into_iter().map(|node| node.id.0));
        }
    }
    ids
}

/// 乗り換え済みのカード（古い → 新しい）と、その後の報告を受ける口。
async fn 乗り換えたカード() -> (
    Arc<SessionManager>,
    Arc<Session>,
    broadcast::Receiver<ServerMessage>,
) {
    let manager = common::manager();
    let session = manager.spawn(&common::work_dir()).expect("起動できること");
    名乗らせる(&manager, &session, 古い);
    名乗らせる(&manager, &session, 新しい);
    assert_eq!(session.transcript_path().as_deref(), Some(新しい));
    let events = manager.subscribe_events();
    (manager, session, events)
}

#[tokio::test]
async fn 乗り換えの後に届いた古いファイルの追記は名札が新しくても捨てる() {
    let (manager, session, mut events) = 乗り換えたカード().await;

    // 名札（第2引数）は新しいパス、出どころ（第3引数）は古いパス
    manager.report_transcript(
        session.card_id,
        新しい,
        古い,
        100,
        &ノード("古いファイルのノード"),
    );

    assert_eq!(
        積まれたもの(&mut events),
        Vec::<String>::new(),
        "★古いファイルの追記が、捨てた後の木へ積まれた"
    );
}

#[tokio::test]
async fn 乗り換えの後でも新しいファイルの追記は通る() {
    let (manager, session, mut events) = 乗り換えたカード().await;

    manager.report_transcript(
        session.card_id,
        新しい,
        新しい,
        100,
        &ノード("新しいファイルのノード"),
    );

    assert_eq!(
        積まれたもの(&mut events),
        vec!["新しいファイルのノード".to_string()],
        "門が広すぎて、正しいファイルの追記まで落としている"
    );
}

#[tokio::test]
async fn いまのファイルのサブエージェントの追記は通り古いほうのは捨てる() {
    let (manager, session, mut events) = 乗り換えたカード().await;

    manager.report_transcript(
        session.card_id,
        新しい,
        "/p/b2c4d6f8/subagents/agent-a7b850ae4.jsonl",
        100,
        &ノード("いまのサブエージェント"),
    );
    manager.report_transcript(
        session.card_id,
        新しい,
        "/p/9115e772/subagents/agent-a7b850ae4.jsonl",
        200,
        &ノード("古いサブエージェント"),
    );

    assert_eq!(
        積まれたもの(&mut events),
        vec!["いまのサブエージェント".to_string()],
        "サブエージェントの履歴は、いまのファイルのものだけが通ること"
    );
}

#[tokio::test]
async fn まだファイルを名乗っていないカードの追記は通す() {
    // 起こし直した実体は、最初のフックが届くまで名乗りを持たない。そのあいだ前の実体の
    // 監視が続いている形で、判断材料が無いものまで落とすと履歴が欠ける
    let manager = common::manager();
    let session = manager.spawn(&common::work_dir()).expect("起動できること");
    assert!(session.transcript_path().is_none());
    let mut events = manager.subscribe_events();

    manager.report_transcript(
        session.card_id,
        古い,
        古い,
        100,
        &ノード("名乗る前のノード"),
    );

    assert_eq!(
        積まれたもの(&mut events),
        vec!["名乗る前のノード".to_string()]
    );
}

#[tokio::test]
async fn 捨てたことは出どころごとに最初の1回だけログに残る() {
    let (manager, session, _events) = 乗り換えたカード().await;
    let card_id = session.card_id;

    let (_, 最初) = ログを集める(|| {
        manager.report_transcript(card_id, 新しい, 古い, 100, &ノード("a"));
    });
    assert!(
        最初.contains("INFO")
            && 最初.contains("追記を捨てました")
            && 最初.contains(古い)
            && 最初.contains(新しい)
            && 最初.contains(&card_id.to_string()),
        "★捨てたのにログへ残っていない（出どころ・いまのファイル・カードが要る）: {最初}"
    );

    let (_, 同じ出どころ) = ログを集める(|| {
        manager.report_transcript(card_id, 新しい, 古い, 200, &ノード("b"));
    });
    assert!(
        !同じ出どころ.contains("追記を捨てました"),
        "同じ出どころの2回目で行を出している（バッチごとに回る場所なので1回で足りる）: {同じ出どころ}"
    );

    let (_, 別の出どころ) = ログを集める(|| {
        manager.report_transcript(card_id, 新しい, "/p/00000000.jsonl", 300, &ノード("c"));
    });
    assert!(
        別の出どころ.contains("追記を捨てました") && 別の出どころ.contains("/p/00000000.jsonl"),
        "別の出どころは新しく残ること: {別の出どころ}"
    );

    let (_, 通ったとき) = ログを集める(|| {
        manager.report_transcript(card_id, 新しい, 新しい, 400, &ノード("d"));
    });
    assert!(
        !通ったとき.contains("追記を捨てました"),
        "通した報告で捨てた行を出している: {通ったとき}"
    );
}
