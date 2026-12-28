mod common;

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use agentdashboard_core::client::{self, ws::Ws};
use common::TestServer;
use protocol::{
    CardId,
    ws::{ClientMessage, OpId, ServerMessage},
};
use testkit::fake_claude::{INPUT_BOX_LOG_FILE, INPUT_BOX_MARKER_FILE};

fn box_dir(name: &str, spec: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("send-queue-{}-{name}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("作業ディレクトリを作れること");
    std::fs::write(dir.join(INPUT_BOX_MARKER_FILE), spec).expect("指定を書けること");
    dir
}

fn log_of(dir: &Path) -> String {
    std::fs::read_to_string(dir.join(INPUT_BOX_LOG_FILE)).unwrap_or_default()
}

fn received(log: &str) -> Vec<&str> {
    log.lines()
        .filter_map(|line| line.strip_prefix("[fake-claude] received: "))
        .collect()
}

async fn until(what: &str, done: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !done() {
        assert!(Instant::now() < deadline, "{what} にならない");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn send(card_id: CardId, text: &str) -> ClientMessage {
    ClientMessage::SendInput {
        card_id,
        text: text.to_string(),
        attachments: Vec::new(),
        attachments_at: Vec::new(),
        op: None,
    }
}

#[tokio::test]
async fn 起動を待つ間も別のカードの指示は通り_同じカードの指示は順に届く() {
    let server = TestServer::start().await;
    let target =
        client::Target::from_url(&format!("http://{}", server.addr)).expect("接続先を読めること");
    let slow = box_dir("slow", "boot=4000");
    let ready = box_dir("ready", "boot=0");
    let slow_card = server
        .manager
        .spawn(&slow.to_string_lossy())
        .expect("起動できること")
        .card_id;
    let ready_card = server
        .manager
        .spawn(&ready.to_string_lossy())
        .expect("起動できること")
        .card_id;
    server
        .wait_for_listed("2枚が載る", |list| list.len() == 2)
        .await;
    until("両方が起きる", || {
        !log_of(&slow).is_empty() && !log_of(&ready).is_empty()
    })
    .await;

    let mut ws = Ws::connect(&target).await.expect("繋がること");
    for message in [
        send(slow_card, "一つ目の指示"),
        send(slow_card, "二つ目の指示"),
        send(ready_card, "別のカードの指示"),
    ] {
        ws.send(&message).await.expect("送れること");
    }

    until("別のカードへ届く", || {
        received(&log_of(&ready)) == ["別のカードの指示"]
    })
    .await;
    assert!(
        received(&log_of(&slow)).is_empty(),
        "起動の遅いカードを待ってから、別のカードへ送っている"
    );
    ws.close().await;

    until("順に届く", || received(&log_of(&slow)).len() >= 2).await;
    assert_eq!(received(&log_of(&slow)), ["一つ目の指示", "二つ目の指示"]);
    assert!(
        !log_of(&slow).contains("enter-dropped"),
        "欄が出る前に確定を書いた"
    );

    for (card, dir) in [(slow_card, slow), (ready_card, ready)] {
        server.manager.kill(card).expect("終わらせられること");
        std::fs::remove_dir_all(dir).expect("自分で作った作業ディレクトリを消せること");
    }
}

fn send_with(card_id: CardId, text: &str, op: OpId) -> ClientMessage {
    ClientMessage::SendInput {
        card_id,
        text: text.to_string(),
        attachments: Vec::new(),
        attachments_at: Vec::new(),
        op: Some(op),
    }
}

async fn answer_for(ws: &mut Ws, op: OpId) -> ServerMessage {
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let message = ws.next_event().await.expect("便が読めること");
            match &message {
                ServerMessage::InputSent { op: sent, .. } if *sent == op => return message,
                ServerMessage::Error { ops, .. } if ops.contains(&op) => return message,
                _ => {}
            }
        }
    })
    .await
    .expect("番号つきの返事が来ること")
}

#[tokio::test]
async fn 番号を付けた送信は頼んだ接続にだけ結果が番号つきで返り_起動を待つ間の取り消しは書かない() {
    let server = TestServer::start().await;
    let target =
        client::Target::from_url(&format!("http://{}", server.addr)).expect("接続先を読めること");
    let ready = box_dir("op-ready", "boot=0 then=dialog");
    let slow = box_dir("op-slow", "boot=3000");
    let ready_card = server
        .manager
        .spawn(&ready.to_string_lossy())
        .expect("起動できること")
        .card_id;
    let slow_card = server
        .manager
        .spawn(&slow.to_string_lossy())
        .expect("起動できること")
        .card_id;
    server
        .wait_for_listed("2枚が載る", |list| list.len() == 2)
        .await;
    until("両方が起きる", || {
        !log_of(&ready).is_empty() && !log_of(&slow).is_empty()
    })
    .await;
    let mut ws = Ws::connect(&target).await.expect("繋がること");
    let mut other = Ws::connect(&target).await.expect("繋がること");

    let (cancelled, sent, refused) = (OpId::new(), OpId::new(), OpId::new());
    ws.send(&send_with(slow_card, "取り消す指示", cancelled))
        .await
        .expect("送れること");
    ws.send(&ClientMessage::CancelInput {
        card_id: slow_card,
        op: cancelled,
    })
    .await
    .expect("送れること");
    ws.send(&send_with(ready_card, "届く指示", sent))
        .await
        .expect("送れること");
    assert!(
        matches!(answer_for(&mut ws, sent).await, ServerMessage::InputSent { card_id, .. } if card_id == ready_card),
        "送れた返事が番号つきで返っていない"
    );
    ws.send(&send_with(
        ready_card,
        "確認の画面へは書かない指示",
        refused,
    ))
    .await
    .expect("送れること");
    assert!(
        matches!(answer_for(&mut ws, refused).await, ServerMessage::Error { message, .. } if message.contains("入力欄が出ていない")),
        "断りが番号つきで返っていない"
    );

    ws.send(&send_with(slow_card, "取り消さない指示", OpId::new()))
        .await
        .expect("送れること");
    until("遅いカードへ次の指示が届く", || {
        !received(&log_of(&slow)).is_empty()
    })
    .await;
    assert_eq!(
        received(&log_of(&slow)),
        ["取り消さない指示"],
        "取り消した指示が書かれた"
    );
    assert_eq!(received(&log_of(&ready)), ["届く指示"]);
    assert!(!log_of(&ready).contains("in-dialog"), "確認の画面へ書いた");

    let leaked = tokio::time::timeout(Duration::from_millis(500), async {
        loop {
            if let Ok(ServerMessage::InputSent { .. }) = other.next_event().await {
                return;
            }
        }
    })
    .await;
    assert!(leaked.is_err(), "頼んでいない接続へ結果が配られた");

    ws.close().await;
    other.close().await;
    for (card, dir) in [(ready_card, ready), (slow_card, slow)] {
        server.manager.kill(card).expect("終わらせられること");
        std::fs::remove_dir_all(dir).expect("自分で作った作業ディレクトリを消せること");
    }
}
