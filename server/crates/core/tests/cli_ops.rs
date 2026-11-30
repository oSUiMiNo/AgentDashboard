//! CLI の操作系と待ちの作法の統合（テスト計画フェーズ3「操作系と待ちの作法」と
//! 「設定・版・アカウント」の設定と版）。
//!
//! `TestServer`（実際に待ち受けるローカルモードのサーバ）を起こし、CLI の
//! クライアント層（`client::spawn` など）を**直に呼ぶ**。実行ファイルは起こさない
//! （起こすと `dist` の入口を通ることになり、テストの本体から遠くなる）。
//! 相手は擬似 claude なので課金しない。
//!
//! Hello の順序と未知種別の2本だけは、**サーバの側を偽物にする**（本物のサーバは
//! 未知の種別を流さないし、Hello を遅らせもしないため）。tokio-tungstenite の
//! `accept_async` で受けるだけの小さなスタブで足りる。

// テスト名は日本語で書く。ID などの英大文字が snake_case 判定に引っかかるだけで
// 実害はないため、このファイルに限って許可する（`cli_client.rs` と同じ扱い）
#![allow(non_snake_case)]

mod common;

use std::path::{Path, PathBuf};
use std::time::Duration;

use agentdashboard_core::client::{self, wait, ws::Ws};
use agentdashboard_core::config::Config;
use common::TestServer;
use futures_util::{FutureExt as _, SinkExt as _, StreamExt as _};
use protocol::ws::{ClientMessage, ServerMessage};
use session_host_core::version::{self, VERSION_SUPPORTED_ENV};

/// 一時の作業ディレクトリ（セッションの cwd に使う）。
fn work_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "agentdashboard-cli-ops-{name}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("作業ディレクトリを作れること");
    dir
}

fn target_of(server: &TestServer) -> client::Target {
    client::Target::from_url(&format!("http://{}", server.addr)).expect("接続先を読めること")
}

/// セッションの実体が**記録層に載るまで**待って、カードIDを返す。
///
/// `start_session` は擬似 claude の起動（ready）までしか待たない。記録への反映は
/// 報告の経路を通る非同期なので、待たずに前方一致の解決へ進むと「見つかりません」になる
/// （CLI は一覧＝記録層から引くため）。
async fn listed_card(
    server: &TestServer,
    session: &std::sync::Arc<session_host_core::session::Session>,
) -> String {
    let card = session.meta().card_id.to_string();
    server
        .wait_for_listed("カードが載る", |listed| {
            listed.iter().any(|meta| meta.card_id.to_string() == card)
        })
        .await;
    card
}

// ---------------------------------------------------------------------------
// 操作系と待ちの作法
// ---------------------------------------------------------------------------

#[tokio::test]
async fn 起こすと新しいカードのフルIDが返る() {
    let server = TestServer::start().await;
    let target = target_of(&server);
    let cwd = work_dir("spawn-new");

    let outcome = client::spawn(&target, &cwd.to_string_lossy(), None, None)
        .await
        .expect("起こせること");

    // 返るのは前方一致で引ける**フルの ID**。一覧に実在することまで見る
    let (list, _) = client::sessions(&target).await.expect("一覧を引けること");
    assert!(
        list.iter()
            .any(|meta| meta.card_id.to_string() == outcome.human),
        "返った ID が一覧に居ない: {}",
        outcome.human
    );
    // `--json` は確定に使った知らせ（SessionUpsert）をそのまま
    assert!(
        outcome.raw.contains("session_upsert"),
        "確定に使った知らせが持ち帰りになっていない: {}",
        outcome.raw
    );
}

#[tokio::test]
async fn 同じフォルダに既にカードが在っても新しい方のIDが返る() {
    // `cwd` の一致で待つと、既に走っているカードの更新を「起きた」と読み違える
    // （設計§8-3）。集合の差で待っていることを、同じフォルダの2本目で確かめる
    let server = TestServer::start().await;
    let target = target_of(&server);
    let cwd = work_dir("spawn-same");

    let first = client::spawn(&target, &cwd.to_string_lossy(), None, None)
        .await
        .expect("1本目を起こせること");
    let second = client::spawn(&target, &cwd.to_string_lossy(), None, None)
        .await
        .expect("2本目を起こせること");

    assert_ne!(first.human, second.human, "既存のカードを掴んでいる");
    let (list, _) = client::sessions(&target).await.expect("一覧を引けること");
    assert_eq!(list.len(), 2, "2本とも一覧に居ること");
}

#[tokio::test]
async fn 送るだけの既定は確かめずにすぐ返る() {
    let server = TestServer::start().await;
    let (session, mut watcher) = common::start_session(&server.manager).await;
    let target = target_of(&server);
    let card = listed_card(&server, &session).await;

    let outcome = client::send_input(&target, &card[..8], "こんにちは", false, 5)
        .await
        .expect("送れること");

    // 受け取り証には「確かめていない」ことが載る（黙って成功と読ませない）
    assert!(
        outcome.raw.contains("\"confirmed\":false"),
        "確認していないことが受け取り証に無い: {}",
        outcome.raw
    );
    // 待たなかったことと届くことは別——届いたことは端末のエコーで別に確かめる
    watcher.wait_for("こんにちは").await;
}

#[tokio::test]
async fn waitを付けるとターンの終わりまで待つ() {
    let server = TestServer::start().await;
    let (session, mut watcher) = common::start_session(&server.manager).await;
    let target = target_of(&server);
    let card = listed_card(&server, &session).await;

    // 送る本文そのものに UserPromptSubmit を撃たせる（擬似 claude の `hook` 命令）。
    // CLI は接続してから送るので、この後の状態の動きは全部 CLI にも届く
    let send = tokio::spawn({
        let target = target.clone();
        let prefix = card.clone();
        async move { client::send_input(&target, &prefix, "hook UserPromptSubmit", true, 30).await }
    });

    // 擬似 claude がフックを撃ち終わり、作業中が記録に載るまで見届けてから
    watcher
        .wait_for(&format!(
            "{}UserPromptSubmit",
            testkit::fake_claude::HOOK_SENT_PREFIX
        ))
        .await;
    server
        .wait_for_listed("作業中", |listed| {
            listed
                .iter()
                .any(|meta| meta.status == protocol::SessionStatus::Working)
        })
        .await;
    // ターンを終える（Stop → 入力待ちへ戻る）
    common::fire_hook(&session, &mut watcher, "Stop", "").await;

    let outcome = send
        .await
        .expect("待ちのタスクが生きていること")
        .expect("ターンの終わりで満ちること");
    assert!(
        outcome.human.contains("入力待ち"),
        "何で満ちたのか分からない: {}",
        outcome.human
    );
}

#[tokio::test]
async fn 持ち主の門で断られた番号付きの終了はその場で落ちる() {
    // 寝ているカードばかりなのに、メモリ不足でセッションを起こせない 実装レビュー第6回 Astra 1。
    // CLI の終了は自分の番号を含む答えでしか決まらない。**持ち主の門（`target_card`）の断りに
    // 番号を添えないと**、解決した後に外されたカードへの終了が、その場で落ちずに上限（30 秒）まで
    // 待つ。CLI は送る前に一覧から引いて解決するので、ここでは記録に無いカードへ直に頼んで、
    // 解決と頼みの間に外された形を作る
    let server = TestServer::start().await;
    let target = target_of(&server);
    let card = protocol::CardId::new();
    let op = protocol::ws::OpId::new();
    let mut ws = Ws::connect(&target).await.expect("繋がること");
    ws.send(&ClientMessage::Kill {
        card_id: card,
        op: Some(op),
    })
    .await
    .expect("送れること");
    let 結果 = tokio::time::timeout(
        Duration::from_secs(10),
        wait::run(
            &mut ws,
            wait::Goal::Ended { card, op },
            "セッションの終了",
            wait::KILL_CAP,
        ),
    )
    .await
    .expect("★門の断りに終了の頼みの番号が無く、CLI が上限まで待ち続けている");
    match 結果 {
        Err(client::ClientError::Refused { message, .. }) => {
            assert!(message.contains("見つかりません"), "{message}")
        }
        other => panic!("★門で断られたのに、断りとして返していない: {other:?}"),
    }
    ws.close().await;
}

#[tokio::test]
async fn killは終了の知らせまで待つ() {
    let server = TestServer::start().await;
    let (session, _watcher) = common::start_session(&server.manager).await;
    let target = target_of(&server);
    let card = listed_card(&server, &session).await;

    let outcome = client::kill(&target, &card[..8]).await.expect("畳めること");

    assert!(
        outcome.human.contains("終了しました"),
        "終了の知らせで満ちていない: {}",
        outcome.human
    );
    let (list, _) = client::sessions(&target).await.expect("一覧を引けること");
    let meta = list
        .iter()
        .find(|meta| meta.card_id.to_string() == card)
        .expect("カードは残ること（外してはいない）");
    assert!(
        matches!(meta.status, protocol::SessionStatus::Ended { .. }),
        "一覧の状態も終了になっていること: {:?}",
        meta.status
    );
}

#[tokio::test]
async fn rmは外れたの知らせまで待つ() {
    let server = TestServer::start().await;
    let (session, _watcher) = common::start_session(&server.manager).await;
    let target = target_of(&server);
    let card = listed_card(&server, &session).await;

    let outcome = client::archive(&target, &card[..8])
        .await
        .expect("外せること");

    assert!(
        outcome.human.contains("外しました"),
        "外れたの知らせで満ちていない: {}",
        outcome.human
    );
    let (list, _) = client::sessions(&target).await.expect("一覧を引けること");
    assert!(
        !list.iter().any(|meta| meta.card_id.to_string() == card),
        "外したカードが一覧に残っている"
    );
}

#[tokio::test]
async fn rmは解決した後に外されていたら持ち主の門の断りでその場で落ちる() {
    // 実装レビュー第2回 Astra 4。ID を解決した後に別の画面でカードが外されると、外す頼みは
    // 持ち主の門で `NotFound` を返される。**外す待ちがそれまで聞き流すと、もう届かない
    // 外れた知らせを上限まで待ち、「確かめられなかった」（3）で終わる**
    let server = TestServer::start().await;
    let (session, _watcher) = common::start_session(&server.manager).await;
    let target = target_of(&server);
    let card = listed_card(&server, &session).await;
    let card_id = session.meta().card_id;
    // 別の画面が先に外す
    client::archive(&target, &card[..8])
        .await
        .expect("外せること");

    // 解決済みの ID で外す頼みを直に送る。`client::archive` は一覧から ID を引き直すので、
    // 解決の段で断られて門まで届かない
    let mut ws = Ws::connect(&target).await.expect("繋がること");
    ws.send(&ClientMessage::Archive { card_id })
        .await
        .expect("送れること");
    let err = wait::run(
        &mut ws,
        wait::Goal::Removed { card: card_id },
        "カードの取り外し",
        Duration::from_secs(10),
    )
    .await
    .expect_err("断られること");
    assert_eq!(
        err.exit_code(),
        1,
        "★持ち主の門の断りを聞き流し、時間切れまで待っている: {err}"
    );
    assert!(err.to_string().contains("見つかりません"), "{err}");
}

/// モデル切替のテストで使う擬似のグローバル設定（`model.rs` と同じ形）。
const GLOBAL: &str = r#"{
  "permissions": { "defaultMode": "auto" },
  "model": "claude-fable-5[1m]"
}
"#;

#[tokio::test]
async fn モデル切替は確定の知らせまで待つ() {
    // statusLine の再実行間隔を最小へ（切替の確定はこの周期で決まる）
    let config = Config {
        status_line_refresh_secs: 1,
        ..Config::default()
    };
    let (_path, server) = common::server_with_fake_global("cli-ops-model", GLOBAL, config).await;
    let (session, _watcher) = common::start_session(&server.manager).await;
    common::wait_for_model(&session, "claude-fable-5[1m]").await;
    let target = target_of(&server);
    let card = listed_card(&server, &session).await;

    let outcome = client::set_model(&target, &card[..8], "opus")
        .await
        .expect("切り替わること");

    // 送るのは別名（opus）、確定するのはフルID。持ち帰りは表示名まで解決されている
    assert!(
        outcome.human.contains("Opus 5"),
        "確定したモデルが持ち帰りに無い: {}",
        outcome.human
    );
}

#[tokio::test]
async fn 権限モード切替は反映の知らせまで待つ() {
    let server = TestServer::start().await;
    let (session, _watcher) = common::start_session(&server.manager).await;
    // フッタからいまのモードを読ませておく（切替はいまの位置からの巡回なので）
    server.manager.sweep_once();
    let target = target_of(&server);
    let card = listed_card(&server, &session).await;

    let outcome = client::set_mode(&target, &card[..8], "plan")
        .await
        .expect("着けること");

    assert!(
        outcome.human.contains("plan"),
        "反映されたモードが持ち帰りに無い: {}",
        outcome.human
    );
    assert_eq!(
        session.meta().permission_mode,
        Some(protocol::PermissionMode::new("plan")),
        "実体の側にも着いていること"
    );
}

#[tokio::test]
async fn 対象カードへのエラーは時間切れを待たずに落ちる() {
    let server = TestServer::start().await;
    let (session, _watcher) = common::start_session(&server.manager).await;
    server.manager.sweep_once();
    let target = target_of(&server);
    let card = listed_card(&server, &session).await;

    // dontAsk は起動時にしか選べない（設計§11）ので、切替は理由つきで断られる。
    // その断り（ServerMessage::Error）が届いた瞬間に落ちること——時間切れ（60秒）まで
    // 待っていたら、このテスト自体がそれより早く終わらない
    let started = std::time::Instant::now();
    let err = client::set_mode(&target, &card[..8], "dontAsk")
        .await
        .expect_err("断られること");

    assert_eq!(err.exit_code(), 1, "断られたのだから 1（送り直さない）");
    assert!(
        started.elapsed() < Duration::from_secs(20),
        "エラーが来ているのに時間切れまで待っている（{:?}）",
        started.elapsed()
    );
    assert!(
        err.to_string().contains("dontAsk"),
        "サーバの理由がそのまま伝わること: {err}"
    );
}

#[tokio::test]
async fn 満ちない待ちは時間切れの三で終わる() {
    let server = TestServer::start().await;
    let target = target_of(&server);

    let mut ws = Ws::connect(&target).await.expect("繋がること");
    // 誰も外さないカードの取り外しを待つ＝満ちようがない
    let goal = wait::Goal::Removed {
        card: protocol::CardId::new(),
    };
    let err = wait::run(&mut ws, goal, "来ない知らせ", Duration::from_secs(1))
        .await
        .expect_err("時間切れになること");

    // **1（断られた）と 3（確かめられなかった）は別**（設計§8-4）。同じにすると、
    // エージェントが二重に指示を送る経路ができる
    assert_eq!(err.exit_code(), 3);
}

/// 抜け殻のカードを1枚作る（呼び戻し先つき・接続断）。
///
/// ローカルモードでは実体が居るあいだ必ず `agent_connected` が立つので、記録へ直に
/// 1枚置いて倒す。**サーバを畳んで起こし直す形は `restart.rs` が持っている**ので、
/// ここでは「CLI が何をするか」だけに絞る。
///
/// **渡したセッションはここで落ちる。** 抜け殻とは「実体が居ないカード」なので、
/// 実体を生かしたまま `agent_connected = false` だけ偽ると、本物の報告とのあいだで
/// 競りになる（下記）。呼び出し側が後片付けでもう一度 `kill()` しても害は無い。
async fn 抜け殻を1枚(
    server: &TestServer,
    session: &std::sync::Arc<session_host_core::session::Session>,
) -> protocol::CardId {
    let card = listed_card(server, session).await;
    let listed = server
        .wait_for_listed("1枚出る", |listed| !listed.is_empty())
        .await;
    let card_id = listed
        .into_iter()
        .find(|meta| meta.card_id.to_string() == card)
        .expect("いま起こしたカードが居ること")
        .card_id;

    // **偽の状態を置く前に、本物を黙らせる。**
    //
    // 実体が生きているあいだは本物の報告が流れ続けるので、`claude_session_id` を
    // 置いた直後に `None` で上書きされる。**`revivable()` が一瞬しか真にならない**ので、
    // 並列度が上がると呼び戻しが間に合わない——2026-09-14 に実際に落ちた。
    // `--test-threads 1` では隠れるので、**直列で通ることを確認材料にしない**こと。
    //
    // 先に落として `Ended` を見てから置けば、上書きする側がもう居ない。
    session.kill();
    let listed = server
        .wait_for_listed("実体が終わる", |listed| {
            listed.iter().any(|meta| {
                meta.card_id == card_id
                    && matches!(meta.status, protocol::SessionStatus::Ended { .. })
            })
        })
        .await;

    let mut 抜け殻 = listed
        .into_iter()
        .find(|meta| meta.card_id == card_id)
        .expect("落としたカードが居ること");
    抜け殻.claude_session_id = Some(protocol::ClaudeSessionId::new());
    抜け殻.agent_connected = false;
    server
        .registry
        .apply(
            &server_core::registry::ReportOrigin::local(),
            ServerMessage::SessionUpsert {
                session: Box::new(抜け殻),
            },
        )
        .await;
    server
        .wait_for_listed("接続断になる", |listed| {
            listed
                .iter()
                .any(|meta| meta.card_id == card_id && meta.revivable())
        })
        .await;
    card_id
}

#[tokio::test]
async fn 全部復旧は戻せるものだけを順に回す() {
    // **飛ばしたものを黙って落とさない**のが要点（設計§10-1）。戻せる1枚と、
    // 動いている1枚を並べて、戻ったのが1枚だけであることを見る
    let server = TestServer::start().await;
    let (抜け殻の元, _w1) = common::start_session(&server.manager).await;
    let (動いている, _w2) = common::start_session(&server.manager).await;
    let card_id = 抜け殻を1枚(&server, &抜け殻の元).await;
    let 動いているid = listed_card(&server, &動いている).await;
    let target = target_of(&server);

    let outcome = client::revive_all(&target).await.expect("回れること");

    assert!(
        outcome.human.starts_with("1 枚を起こし直しました"),
        "戻した枚数が読めない: {}",
        outcome.human
    );
    assert!(
        outcome.human.contains("対象外 1 枚"),
        "飛ばした枚数が読めない: {}",
        outcome.human
    );
    assert!(
        outcome.raw.contains(&card_id.to_string()),
        "戻したカードが持ち帰りに入っていない: {}",
        outcome.raw
    );
    assert!(
        !outcome.raw.contains(&動いているid),
        "動いているカードまで戻している: {}",
        outcome.raw
    );

    for session in [抜け殻の元, 動いている] {
        session.kill();
    }
    if let Some(live) = server.manager.get(card_id) {
        live.kill();
    }
}

#[tokio::test]
async fn 全部復旧は対象が無ければ零枚と言う() {
    // **沈黙させない。** 押したのに何も起きなかったのか、対象が無かったのかを
    // 利用者が区別できなくなる
    let server = TestServer::start().await;
    let target = target_of(&server);

    let outcome = client::revive_all(&target)
        .await
        .expect("0枚でも落ちないこと");
    assert!(
        outcome.human.contains("0枚"),
        "0枚だと言っていない: {}",
        outcome.human
    );
}

#[tokio::test]
async fn 起こし直しの断りは時間切れを待たずに一で落ちる() {
    // 動いているカードは断られる（設計§3-5）。**1（断られた）で落ちること**——
    // 3（確かめられなかった）と同じにすると、送り直して二重に効かせる経路ができる
    let server = TestServer::start().await;
    let (session, _watcher) = common::start_session(&server.manager).await;
    let target = target_of(&server);
    let card = listed_card(&server, &session).await;

    let started = std::time::Instant::now();
    let err = client::revive(&target, &card[..8])
        .await
        .expect_err("断られること");

    assert_eq!(err.exit_code(), 1, "断られたのだから 1（送り直さない）");
    assert!(
        started.elapsed() < Duration::from_secs(20),
        "断りが来ているのに時間切れまで待っている（{:?}）",
        started.elapsed()
    );
    session.kill();
}

// ---------------------------------------------------------------------------
// サーバの側を偽物にする2本（Hello の順序・未知種別）
// ---------------------------------------------------------------------------

fn text_of(message: &ServerMessage) -> tokio_tungstenite::tungstenite::Message {
    tokio_tungstenite::tungstenite::Message::text(
        serde_json::to_string(message).expect("組み立てられること"),
    )
}

#[tokio::test]
async fn 知らない種別の知らせが混ざっても落ちない() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("待ち受けられること");
    let addr = listener.local_addr().expect("番号を読めること");
    let card = protocol::CardId::new();

    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.expect("受けられること");
        let mut socket = tokio_tungstenite::accept_async(stream)
            .await
            .expect("upgrade できること");
        socket
            .send(text_of(&ServerMessage::Hello {
                flow_high: 1,
                flow_low: 1,
            }))
            .await
            .expect("送れること");
        // サーバに種別が1つ増えた未来のふり。ここで CLI が落ちると、
        // 種別の追加のたびに古い CLI が全部止まることになる（設計§7-3）
        socket
            .send(tokio_tungstenite::tungstenite::Message::text(
                r#"{"t":"future_thing","payload":{"x":1}}"#,
            ))
            .await
            .expect("送れること");
        socket
            .send(text_of(&ServerMessage::SessionRemoved { card_id: card }))
            .await
            .expect("送れること");
        // クライアントが片付けを済ませて切るまで居る
        while let Some(Ok(_)) = socket.next().await {}
    });

    let target = client::Target::from_url(&format!("http://{addr}")).expect("接続先を読めること");
    let mut ws = Ws::connect(&target).await.expect("繋がること");
    let outcome = wait::run(
        &mut ws,
        wait::Goal::Removed { card },
        "取り外し",
        Duration::from_secs(5),
    )
    .await
    .expect("未知の種別を読み飛ばして満ちること");
    assert!(outcome.human.contains("外しました"));
}

#[tokio::test]
async fn helloを受け取ってから送る() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("待ち受けられること");
    let addr = listener.local_addr().expect("番号を読めること");
    let (report_tx, report_rx) = tokio::sync::oneshot::channel::<(bool, String)>();

    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.expect("受けられること");
        let mut socket = tokio_tungstenite::accept_async(stream)
            .await
            .expect("upgrade できること");
        // Hello を**わざと遅らせる**。時間で待つ実装なら、この間に送ってしまう
        tokio::time::sleep(Duration::from_millis(300)).await;
        // Hello より前に届いているものが無いかを覗く（あれば時間で待っている証拠）
        let premature = socket.next().now_or_never().is_some();
        socket
            .send(text_of(&ServerMessage::Hello {
                flow_high: 1,
                flow_low: 1,
            }))
            .await
            .expect("送れること");
        // Hello の後に届いた最初のフレーム＝クライアントの送信
        let first = match socket.next().await {
            Some(Ok(tokio_tungstenite::tungstenite::Message::Text(text))) => text.to_string(),
            other => format!("テキストではない: {other:?}"),
        };
        let _ = report_tx.send((premature, first));
    });

    let target = client::Target::from_url(&format!("http://{addr}")).expect("接続先を読めること");
    let mut ws = Ws::connect(&target)
        .await
        .expect("Hello まで待って繋がること");
    ws.send(&ClientMessage::Kill {
        card_id: protocol::CardId::new(),
        op: None,
    })
    .await
    .expect("送れること");

    // 上限つきで受ける。Hello を待たない壊れ方だと、スタブの覗き見がクライアントの
    // 送信を食ってしまい**報告が永久に来ない**（壊し検証で実際に固まった）——
    // 固まるテストは何も教えてくれないので、時間で落として理由を言わせる
    let (premature, first) = tokio::time::timeout(Duration::from_secs(10), report_rx)
        .await
        .expect("スタブが10秒以内に報告すること（来ないなら Hello の待ち方が壊れている）")
        .expect("スタブが報告を落とさないこと");
    assert!(
        !premature,
        "Hello より前に何かを送っている（時間ではなく合図で待つ。設計§7-2）"
    );
    assert!(
        first.contains("\"kill\""),
        "Hello の後に送ったものが届いていること: {first}"
    );
}

// ---------------------------------------------------------------------------
// 設定と版
// ---------------------------------------------------------------------------

#[tokio::test]
async fn 設定の変更は触った項目だけが変わる() {
    let dir = work_dir("settings-set");
    let fake_global = dir.join("claude-settings.json");
    std::fs::write(&fake_global, "{}").expect("偽のグローバル設定を書けること");
    let server = TestServer::start_with_settings(Config::default(), fake_global).await;
    let target = target_of(&server);

    let body = client::settings_update_body("project_autostart_session", "true")
        .expect("本文を組めること");
    let raw = client::settings_set(&target, body)
        .await
        .expect("変えられること");

    let view: serde_json::Value = serde_json::from_str(&raw).expect("応答を読めること");
    assert_eq!(view["project_autostart_session"], true, "触った項目: {raw}");
    assert_eq!(
        view["always_bypass_permissions"], false,
        "触っていない項目が動いている: {raw}"
    );

    // 数の項目も同じ道を通る。**画面の選択肢に足した 0.3秒 が CLI からも入る**ことを見る
    // ——検査は1か所に集めてあるので、入口によって通ったり通らなかったりしてはいけない
    let body = client::settings_update_body("screen_interval_ms", "300").expect("本文を組めること");
    let raw = client::settings_set(&target, body)
        .await
        .expect("変えられること");

    let view: serde_json::Value = serde_json::from_str(&raw).expect("応答を読めること");
    assert_eq!(
        view["intervals"]["screen_interval_ms"], 300,
        "触った項目: {raw}"
    );
    assert_eq!(
        view["project_autostart_session"], true,
        "さっき変えた値が巻き戻っている: {raw}"
    );
}

#[tokio::test]
async fn 軽いモードはコマンドラインから変えられ_起動の側へ届く() {
    let dir = work_dir("settings-light");
    let fake_global = dir.join("claude-settings.json");
    std::fs::write(&fake_global, "{}").expect("偽のグローバル設定を書けること");
    let server = TestServer::start_with_settings(Config::default(), fake_global).await;
    let target = target_of(&server);
    assert!(!server.manager.light_sessions());

    let body = client::settings_update_body("light_sessions", "true").expect("本文を組めること");
    let raw = client::settings_set(&target, body)
        .await
        .expect("変えられること");
    let view: serde_json::Value = serde_json::from_str(&raw).expect("応答を読めること");
    assert_eq!(view["light_sessions"], true, "触った項目: {raw}");
    assert_eq!(
        view["project_autostart_session"], false,
        "触っていない項目が動いている: {raw}"
    );
    assert!(
        server.manager.light_sessions(),
        "CLI から変えたのに SessionManager へ届いていない"
    );

    // 真偽以外は送る前に断る（引数の誤り）
    let err = client::settings_update_body("light_sessions", "yes").expect_err("真偽以外は断る");
    assert!(err.contains("light_sessions"), "{err}");
}

#[tokio::test]
async fn ファイル閲覧の上限は_CLI_から変えられ_ローカルでは警告が出ず_選択肢外は送らない() {
    // `ファイル閲覧の上限を設定から変え、大きいものは流し読みする` テスト計画フェーズ5。
    // 設定の口は `start_with_settings` でだけ生える（`start` の器には無い）
    let dir = work_dir("settings-file-view");
    let fake_global = dir.join("claude-settings.json");
    std::fs::write(&fake_global, "{}").expect("偽のグローバル設定を書けること");
    let server = TestServer::start_with_settings(Config::default(), fake_global).await;
    let target = target_of(&server);

    let before = client::file_view_limit_before(&target)
        .await
        .expect("いまの上限を読めること");
    assert_eq!(before, 5 * 1024 * 1024 * 1024, "ローカルの既定は 5 GB");

    let body = client::settings_update_body("file_view_max_bytes", "1MB").expect("組めること");
    let raw = client::settings_set(&target, body)
        .await
        .expect("変えられること");
    let view: serde_json::Value = serde_json::from_str(&raw).expect("応答を読めること");
    assert_eq!(view["file_view"]["max_bytes"], 1_048_576, "{raw}");
    assert_eq!(view["file_view"]["configured"], true, "{raw}");
    assert!(
        client::file_view_warning_lines(before, &raw).is_empty(),
        "ローカル・クラウド無し・下げるときは警告が出ないこと"
    );

    let body = client::settings_update_body("file_view_max_bytes", "default").expect("組めること");
    let raw = client::settings_set(&target, body)
        .await
        .expect("既定へ戻せること");
    let view: serde_json::Value = serde_json::from_str(&raw).expect("応答を読めること");
    assert_eq!(view["file_view"]["configured"], false, "{raw}");
    assert_eq!(view["file_view"]["max_bytes"], 5_368_709_120u64, "{raw}");

    // 選択肢外は送る前に断る（サーバの値は動かない）
    client::settings_update_body("file_view_max_bytes", "2MB").expect_err("選択肢外は断ること");
    let raw = client::settings_raw(&target).await.expect("読めること");
    let view: serde_json::Value = serde_json::from_str(&raw).expect("応答を読めること");
    assert_eq!(view["file_view"]["max_bytes"], 5_368_709_120u64, "{raw}");
}

#[tokio::test]
async fn 画像の上限は_CLI_から変えられ_選択肢外は送らない() {
    // 追加要件（入力欄から送る画像の上限を設定画面から変えられるようにする）。
    // 画面の操作は全部 CLI から叩ける（PJT の決まり）
    let body = client::settings_update_body("image_upload_max_bytes", "20MB").expect("組めること");
    assert_eq!(body, r#"{"image_upload_max_bytes":20971520}"#);
    let body =
        client::settings_update_body("image_upload_max_bytes", "default").expect("組めること");
    assert_eq!(body, r#"{"image_upload_max_bytes":"default"}"#);
    let err = client::settings_update_body("image_upload_max_bytes", "15MB")
        .expect_err("選択肢外は断ること");
    assert!(err.contains("image_upload_max_bytes"), "{err}");

    let dir = work_dir("settings-image-upload");
    let fake_global = dir.join("claude-settings.json");
    std::fs::write(&fake_global, "{}").expect("偽のグローバル設定を書けること");
    let server = TestServer::start_with_settings(Config::default(), fake_global).await;
    let target = target_of(&server);

    client::image_upload_limit_before(&target)
        .await
        .expect("この版のサーバは上限を持っていること");
    let body = client::settings_update_body("image_upload_max_bytes", "20MB").expect("組めること");
    let raw = client::settings_set(&target, body)
        .await
        .expect("変えられること");
    let view: serde_json::Value = serde_json::from_str(&raw).expect("応答を読めること");
    assert_eq!(view["image_upload"]["max_bytes"], 20_971_520, "{raw}");
    assert_eq!(view["image_upload"]["configured"], true, "{raw}");

    let body =
        client::settings_update_body("image_upload_max_bytes", "default").expect("組めること");
    let raw = client::settings_set(&target, body)
        .await
        .expect("既定へ戻せること");
    let view: serde_json::Value = serde_json::from_str(&raw).expect("応答を読めること");
    assert_eq!(view["image_upload"]["configured"], false, "{raw}");
    assert_eq!(view["image_upload"]["max_bytes"], 10_485_760, "{raw}");
}

#[tokio::test]
async fn 受けられない設定はサーバの断りがそのまま伝わる() {
    // LAN のパスワードは **127.0.0.1 からだけ**変えられる（設計§8-3）。LAN の向こうの
    // ふりで叩き、断りの理由（次の一手）が CLI の言葉に残ることを見る
    let dir = work_dir("settings-refuse");
    let fake_global = dir.join("claude-settings.json");
    std::fs::write(&fake_global, "{}").expect("偽のグローバル設定を書けること");
    let peer: std::net::SocketAddr = "192.168.7.9:40000".parse().expect("読めること");
    let server = TestServer::start_with_settings_from(Config::default(), fake_global, peer).await;
    let target = target_of(&server);

    let body = client::settings_update_body("lan_password", "ひみつ").expect("本文を組めること");
    let err = client::settings_set(&target, body)
        .await
        .expect_err("断られること");

    assert_eq!(err.exit_code(), 1);
    assert!(
        err.to_string().contains("127.0.0.1"),
        "サーバの理由（どこから叩けば通るか）が消えている: {err}"
    );
}

/// 保管庫に「名乗るだけの版」を置く（`versions.rs` から写した最小限。あちらは
/// このテストからは参照できない——テストバイナリどうしは import できない）。
fn write_stored_version(state_dir: &Path, version_name: &str) {
    let dir = version::versions_dir(state_dir).join(version_name);
    std::fs::create_dir_all(&dir).expect("保管庫を作れること");
    for name in version::BINARIES {
        let path = dir.join(name);
        // パーサだけは IPC の hello で版を名乗る（門がそこへ聞きに来る）
        let body = if name == "transcript-parser" {
            format!(
                "#!/bin/sh\nprintf '{{\"ev\":\"hello\",\"parser_version\":\"{version_name}\"}}\\n'\n"
            )
        } else {
            format!("#!/bin/sh\necho '{name} {version_name}'\n")
        };
        std::fs::write(&path, body).expect("書けること");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))
                .expect("実行できる形にできること");
        }
    }
}

/// 門の問いに答えられる一式を保管庫へ置く（`versions.rs` の `write_gate_ready_version` と同型）。
fn write_gate_ready_version(state_dir: &Path, version_name: &str) {
    write_stored_version(state_dir, version_name);
    let names = server_core::db::migration_names()
        .into_iter()
        .map(|name| format!("    echo '{name}'"))
        .collect::<Vec<_>>()
        .join("\n");
    let marker = agentdashboard_core::cli::SCHEMA_NAMES_MARKER;
    let path = version::versions_dir(state_dir)
        .join(version_name)
        .join("agentdashboard");
    std::fs::write(
        &path,
        format!(
            "#!/bin/sh\n\
             case \"$1\" in\n\
             \x20 --version) echo 'agentdashboard {version_name}' ;;\n\
             \x20 migrations)\n\
             \x20   echo '{marker}'\n{names} ;;\n\
             \x20 *) exit 0 ;;\n\
             esac\n"
        ),
    )
    .expect("書けること");
}

/// 使える構成のふりをする。nextest はテストごとに別プロセスなので他へは漏れない。
fn pretend_supported() {
    unsafe { std::env::set_var(VERSION_SUPPORTED_ENV, "1") };
}

#[tokio::test]
async fn 版の予約はその場では何も起こさない() {
    pretend_supported();
    let server = TestServer::start().await;
    let state_dir = server.config.agent().resolved_state_dir();
    write_gate_ready_version(&state_dir, "0.1.1");
    let target = target_of(&server);

    let raw = client::version_select(&target, "0.1.1", false)
        .await
        .expect("予約できること");

    let view: serde_json::Value = serde_json::from_str(&raw).expect("応答を読めること");
    assert_eq!(view["selected"], "0.1.1", "予約になっていない: {raw}");
    // **選んだ瞬間には何も起きない**（CICD設計）。落とす指示が飛んでいないことまで見る
    assert!(
        !server.stopped.load(std::sync::atomic::Ordering::SeqCst),
        "選んだだけで落とそうとしている"
    );
}

#[tokio::test]
async fn 確かめられない版は同意の付け方を添えて断られる() {
    pretend_supported();
    let server = TestServer::start().await;
    let state_dir = server.config.agent().resolved_state_dir();
    // 名乗るだけの版＝記録の形を答えられない（この機能より前の版と同じ）
    write_stored_version(&state_dir, "0.1.0");
    let target = target_of(&server);

    let err = client::version_select(&target, "0.1.0", false)
        .await
        .expect_err("同意なしでは断られること");
    assert_eq!(err.exit_code(), 1);
    assert!(
        err.to_string().contains("--confirm-unverified"),
        "進め方の案内が無い: {err}"
    );

    client::version_select(&target, "0.1.0", true)
        .await
        .expect("同意すれば通ること");
}

#[tokio::test]
async fn 入れ替えは生きたカードを数えて止まりforceでだけ落ちる() {
    pretend_supported();
    let server = TestServer::start().await;
    let (session, _watcher) = common::start_session(&server.manager).await;
    // 門は一覧（記録層）から数えるので、カードが載るまで待ってから叩く
    let _card = listed_card(&server, &session).await;
    let target = target_of(&server);

    // 生きたカードが1本 → 件数を言って止まる。**落とす指示そのものを送らない**
    let err = client::version_restart(&target, false)
        .await
        .expect_err("止まること");
    assert_eq!(err.exit_code(), 1);
    assert!(
        err.to_string().contains("1 本"),
        "何本道連れになるかが無い: {err}"
    );
    assert!(
        !server.stopped.load(std::sync::atomic::Ordering::SeqCst),
        "止まると言いながら落とす指示を送っている"
    );

    // --force のときだけ、生きたまま落とす。**落ちるのは応答を返した後**（CICD設計§24
    // 「返してから落とす」）なので、旗は即時ではなく少し待って見る
    client::version_restart(&target, true)
        .await
        .expect("force なら落とせること");
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while !server.stopped.load(std::sync::atomic::Ordering::SeqCst) {
        assert!(
            std::time::Instant::now() < deadline,
            "落とす指示が届いていない"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

// ---------------------------------------------------------------------------
// 生で取る（`ファイル閲覧で画像とHTMLも表示する` 設計§9。テスト計画フェーズ3「CLI」）
// ---------------------------------------------------------------------------

/// 1x1 の GIF89a。**43バイトの実物。**
const 小さなGIF: &[u8] = &[
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00,
    0xff, 0xff, 0xff, 0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x01, 0x44, 0x00, 0x3b,
];

#[tokio::test]
async fn 画像はバイト列のまま取れる() {
    // **文字列を経由しない**ことの裏取り。途中で `String` にすると置き換え文字が混ざり、
    // 書き出したファイルが壊れる（設計§9）
    let dir = work_dir("host-file-raw");
    let path = dir.join("撮った.gif");
    std::fs::write(&path, 小さなGIF).expect("置けること");
    let server = TestServer::start().await;

    let bytes = client::host_file_raw(&target_of(&server), "local", &path.display().to_string())
        .await
        .expect("取れること");

    assert_eq!(bytes, 小さなGIF, "1バイトも化けていないこと");
}

#[tokio::test]
async fn 表の外も生の口から字で取れる() {
    // **415 を見せない**（`ファイルの中身に掛けた隔離を、script の1段だけ解く` 設計§5-1）。
    // 画面の「ブラウザで開く」と同じ口なので、**CLI と画面で結果が食い違わないこと**が要る
    let dir = work_dir("host-file-raw-text");
    let path = dir.join("計画.md");
    std::fs::write(&path, "# 計画\n").expect("置けること");
    let server = TestServer::start().await;

    let body = client::host_file_raw(&target_of(&server), "local", &path.display().to_string())
        .await
        .expect("字で取れること");

    assert_eq!(String::from_utf8_lossy(&body), "# 計画\n");
}

#[tokio::test]
async fn 読めない相手は理由ごと断られる() {
    // **口を広げても、読めないものは読めない**（設計§5-4）。「生で返せる種別では
    // ありません」は消えたが、**「読めなかった理由」を言う断りは残る**——押した人に
    // 必要なのは後者である
    let dir = work_dir("host-file-raw-refused");
    let path = dir.join("書類.pdf");
    std::fs::write(&path, [0x25, 0x50, 0x44, 0x46, 0x00, 0x01]).expect("置けること");
    let server = TestServer::start().await;

    let err = client::host_file_raw(&target_of(&server), "local", &path.display().to_string())
        .await
        .expect_err("断ること");

    // **断り文をそのまま持ち上げる**（状態コードごとの言い換えをしない）
    assert!(
        format!("{err}").contains("テキストではありません"),
        "理由が読めること: {err}"
    );
}

#[tokio::test]
async fn 従来の呼び方は一文字も変わっていない() {
    // **壊していないこと**（設計§13）。`--raw` を足しても既定の道は同じ
    let dir = work_dir("host-file-plain");
    let path = dir.join("計画.md");
    std::fs::write(&path, "# 計画\n- [x] 済み\n").expect("置けること");
    let server = TestServer::start().await;

    let (content, raw) =
        client::host_file(&target_of(&server), "local", &path.display().to_string())
            .await
            .expect("取れること");

    assert!(content.text.contains("- [x] 済み"));
    assert!(raw.contains("\"truncated\""), "生の本文もそのまま返ること");
}

/// 一括で読む線（3 MiB）を超える字のファイル。**疎にしない**——NUL が混ざると窓が 415 で断られる。
/// 多バイト字を全部の行に混ぜ、窓の境目が字の途中に来るようにする。
fn 大きい字のファイル(path: &Path) -> Vec<u8> {
    let mut body = String::new();
    let mut n = 0u64;
    while body.len() < 3 * 1024 * 1024 + 512 * 1024 {
        body.push_str(&format!("{n:07} 窓で読む あいうえお abc\n"));
        n += 1;
    }
    std::fs::write(path, &body).expect("置けること");
    body.into_bytes()
}

#[tokio::test]
async fn host_file_の窓読みは途中までの続きから継げて行頭へも寄せられる() {
    // `ファイル閲覧の上限を設定から変え、大きいものは流し読みする` テスト計画フェーズ5
    // 「`host file --offset`」。ローカルの既定は 5 GiB なので 3.5 MiB は先頭の窓で返る
    let dir = work_dir("host-file-range");
    let path = dir.join("大きい.log");
    let whole = 大きい字のファイル(&path);
    let bytes = whole.len() as u64;
    let path_text = path.display().to_string();
    let server = TestServer::start().await;
    let target = target_of(&server);

    // ① `--offset` なしは先頭の窓だけ。続きの位置は `text` のバイト数
    let (content, _) = client::host_file(&target, "local", &path_text)
        .await
        .expect("取れること");
    assert!(content.truncated, "一括で読む線を超えたら途中まで");
    assert!(
        content.text.len() as u64 <= protocol::fs::WINDOW_BYTES,
        "先頭の窓だけを運ぶこと: {}",
        content.text.len()
    );
    assert_eq!(content.bytes, bytes);
    let note = agentdashboard_core::client::output::render_truncated_note(&content);
    assert!(
        note.contains(&format!("続きは --offset {}", content.text.len())),
        "注記の続きの位置がバイト数: {note}"
    );

    // ② 続きを `text.len()` から頼むと、隙間なく継がる
    let first_end = content.text.len() as u64;
    let (next, raw) = client::host_file_range(&target, "local", &path_text, first_end, None, false)
        .await
        .expect("続きを読めること");
    assert!(
        raw.contains("\"at_line_start\""),
        "生の答えもそのまま返ること"
    );
    assert_eq!(next.start, first_end, "続きの頭は頼んだ位置");
    assert!(next.end > next.start, "中身があること");
    let joined = format!("{}{}", content.text, next.text);
    assert_eq!(
        joined.as_bytes(),
        &whole[..next.end as usize],
        "先頭から継ぐと元と一致すること"
    );

    // ③ 末尾の手前から行頭へ寄せる
    let (tail, _) = client::host_file_range(&target, "local", &path_text, bytes - 1000, None, true)
        .await
        .expect("末尾の窓を読めること");
    assert!(tail.at_line_start, "行頭へ寄せられること");
    assert_eq!(
        whole[tail.start as usize - 1],
        b'\n',
        "改行の直後から始まること"
    );
    assert_eq!(tail.end, bytes, "末尾まで読めること");

    // ④ 長さ1を頼んでも字の境目へ寄って壊れない（窓は正しい UTF-8・空か前へ進む）
    let (tiny, _) = client::host_file_range(&target, "local", &path_text, 9, Some(1), false)
        .await
        .expect("長さ1でも断られないこと");
    assert!(tiny.end >= tiny.start);
    assert_eq!(
        tiny.text.as_bytes(),
        &whole[tiny.start as usize..tiny.end as usize],
        "返った字が元の同じ範囲と一致すること"
    );

    // ⑤ 末尾の先は空の窓（断らない）
    let (past, _) = client::host_file_range(&target, "local", &path_text, bytes + 10, None, false)
        .await
        .expect("末尾の先は空の窓で返ること");
    assert_eq!((past.start, past.end), (bytes, bytes));
    assert!(past.text.is_empty());

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn 過去の一覧は_CLI_からも枠で絞れる() {
    // **画面の口は CLI からも同じようにできること**（設計§11）。画面は枠の「＋」
    // から自分の枠だけを引くので、CLI にも同じ絞り込みが要る。
    //
    // 枠は**組でしか意味を持たない**——パスだけで絞ると、同じパスの PJT を持つ
    // 別の機械のセッションが混ざる（設計§16）。
    let server = TestServer::start().await;
    let target = target_of(&server);
    let ここ = work_dir("past-here");
    let よそ = work_dir("past-there");

    // **走査元を偽装する。** 実在を確かめる側は履歴のあるものしか残さないので、
    // 塞がないと一覧が必ず空になる（設計§8-5）
    let home = work_dir("past-home");
    let 履歴置き場 = home.join(".claude").join("projects").join("どこでもよい");
    std::fs::create_dir_all(&履歴置き場).expect("作れること");
    unsafe { std::env::set_var(session_host_core::claude_home::CLAUDE_HOME_ENV, &home) };

    // 2つの枠に1本ずつ起こし、履歴を置いてから終わらせて外す
    let mut 外した = Vec::new();
    for cwd in [&ここ, &よそ] {
        let outcome = client::spawn(&target, &cwd.to_string_lossy(), None, None)
            .await
            .expect("起こせること");
        外した.push(outcome.human.clone());
    }
    let (一覧, _) = client::sessions(&target).await.expect("一覧を引けること");
    for card in &外した {
        let meta = 一覧
            .iter()
            .find(|meta| meta.card_id.to_string() == *card)
            .expect("いま起こしたカード");
        let session = meta.claude_session_id.expect("起動時に採番されていること");
        std::fs::write(履歴置き場.join(format!("{session}.jsonl")), "{}\n").expect("置けること");
    }
    // **終わらせてから外す。** 実体があるカードが指しているセッションは過去に
    // 出さない決まりなので（設計§6-4）、生かしたまま外すと一覧に出てこない
    for card in &外した {
        client::kill(&target, card).await.expect("終われること");
        client::archive(&target, card).await.expect("外せること");
    }

    let (絞った, _) = client::past_sessions(&target, Some(("local", &ここ.to_string_lossy())))
        .await
        .expect("引けること");
    assert_eq!(
        絞った.len(),
        1,
        "頼んだ枠のぶんが1本だけ返っていない: {:?}",
        絞った
            .iter()
            .map(|r| r.project.0.clone())
            .collect::<Vec<_>>()
    );
    assert_eq!(
        絞った[0].project.0,
        ここ.to_string_lossy(),
        "頼んでいない枠のものが返っている"
    );

    // 枠を渡さなければ、両方の枠のものが見える（CLI から眺める道を塞がない）
    let (全部, _) = client::past_sessions(&target, None)
        .await
        .expect("引けること");
    assert!(
        全部
            .iter()
            .any(|row| row.project.0 == よそ.to_string_lossy()),
        "枠なしなのに、別の枠のものが出てこない: {:?}",
        全部.iter().map(|r| r.project.0.clone()).collect::<Vec<_>>()
    );
}

/// `host compact status` が様子を JSON で返す（縮小設計§9・テスト 2-11）。
///
/// **1-7 がここへ移ってきたもの。** 口はフェーズ2でまとめて作ったので、判定だけが
/// 在ったフェーズ1では確かめようがなかった。
#[tokio::test]
async fn 縮小の様子は生きたカードを数えて返る() {
    let server = TestServer::start().await;
    let (session, _watcher) = common::start_session(&server.manager).await;
    let _card = listed_card(&server, &session).await;
    let target = target_of(&server);

    let (view, raw) = client::compact_status(&target, "local")
        .await
        .expect("様子が返ること");

    assert_eq!(
        view.get("alive_cards").and_then(|v| v.as_u64()),
        Some(1),
        "生きたカードを数えていない: {raw}"
    );
    // **仮想ディスクのパスは既定で未指定**なので、空洞は読めない側に倒れる
    assert!(
        view.get("slack_bytes").is_some_and(|v| v.is_null()),
        "パスが無いのに空洞が出ている: {raw}"
    );
    // **既定は `auto = false`。** 自分を殺す操作の既定を on にしない（設計§7）
    assert_eq!(
        view.get("auto_enabled").and_then(|v| v.as_bool()),
        Some(false),
        "自動の既定が on になっている: {raw}"
    );
    assert!(
        view.get("manual_blocker")
            .and_then(|v| v.as_str())
            .is_some_and(|s| s.contains("生きたセッション")),
        "生きたカードが1枚あるのに、手で打てない理由が出ていない: {raw}"
    );
}

/// 縮小は `local` にだけ効き、ほかの宛先は 501 で断る（縮小設計§9・テスト 2-7）。
///
/// **remote を作らないという判断そのものを、口の側にも残す。** 台帳にも行が在る。
#[tokio::test]
async fn 縮小はlocal以外の宛先を断る() {
    let server = TestServer::start().await;
    let target = target_of(&server);

    let err = client::compact_status(&target, "よその機械")
        .await
        .expect_err("断ること");
    assert!(
        err.to_string().contains("local"),
        "どの宛先なら効くのかが断りに無い: {err}"
    );
}

/// `host compact run` は、生きたカードがあれば撃たずに止まる（縮小設計§3・テスト 2-3）。
///
/// **`version restart` と同じ文面で断る**（`refuse_if_alive` を共用しているため）。
#[tokio::test]
async fn 縮小は生きたカードを数えて撃たずに止まる() {
    let server = TestServer::start().await;
    let (session, _watcher) = common::start_session(&server.manager).await;
    let _card = listed_card(&server, &session).await;
    let target = target_of(&server);

    let err = client::compact_run(&target, "local", false)
        .await
        .expect_err("止まること");
    assert_eq!(err.exit_code(), 1);
    assert!(
        err.to_string().contains("1 本"),
        "何本道連れになるかが無い: {err}"
    );
    // **印が書かれていないこと。** 撃っていないのに印が残ると、次の起動が
    // 「前回は縮小を撃った」と読んでしまう
    let 印 = session_host_core::compact::attempt_path(&server.config.agent().resolved_state_dir());
    assert!(
        !印.is_file(),
        "撃っていないのに印が残っている: {}",
        印.display()
    );
}

/// 起き直りの拾い上げが**両方のモードから呼ばれている**こと（縮小設計§4-1・テスト 3-7）。
///
/// # なぜサーバを起こさずに本文を読むのか
///
/// 確かめたいのは「**片方だけ実装していないか**」である。サーバモードを実際に起こして
/// 印の消え方を見る形にすると、**ローカルモードだけ実装しても緑になる**——サーバモードの
/// 経路を通らないからである。**呼び出しが2箇所あること自体**を見るしかない。
///
/// # 片方だけだと何が素通りするか
///
/// **サーバモードで起動したとき、印が永久に残る。** 次にローカルモードで起きたときに
/// その古い印を拾い、**前回の結果を今回のものとして読む**。`結果が印より古ければ…` が
/// 退けるので嘘の成功にはならないが、**毎回 `compact_failed` が出続ける**形になる。
#[test]
fn 起き直りの拾い上げは両方のモードから呼ばれる() {
    let lib = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/lib.rs");
    let text = std::fs::read_to_string(&lib).expect("lib.rs が読めること");
    let 回数 = text.matches("compact::settle_compact(").count();
    assert_eq!(
        回数, 2,
        "サーバモード（serve_server）とローカルモード（serve）の両方から呼ぶこと（設計§4-1）。\
         いまの呼び出し回数: {回数}"
    );
}

// ---------------------------------------------------------------------------
// 静かなときの自動（縮小設計§7・テスト計画フェーズ4）

use agentdashboard_core::compact_api::{CompactApiState, 一回り, 見回りの結果};
use session_host_core::compact::{CompactConfig, QuietProbe, Slack, SlackProbe, TaskLauncher};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::SystemTime;

const GIB: u64 = 1024 * 1024 * 1024;

/// 好きな静けさを名乗るだけの口。
#[derive(Debug)]
struct 名乗る静けさ {
    claude: usize,
    shells: usize,
    分: Option<u16>,
}

impl QuietProbe for 名乗る静けさ {
    fn claude_procs(&self) -> Option<usize> {
        Some(self.claude)
    }
    fn interactive_shells(&self) -> Option<usize> {
        Some(self.shells)
    }
    fn local_minutes(&self) -> Option<u16> {
        self.分
    }
}

/// 好きな空洞を名乗るだけの口。
#[derive(Debug)]
struct 名乗る空洞(u64);

impl SlackProbe for 名乗る空洞 {
    fn read(&self, _ext4: Option<&Path>, _docker: Option<&Path>) -> Option<Slack> {
        Some(Slack {
            ext4_bytes: self.0,
            docker_bytes: 0,
            used_bytes: 0,
        })
    }
}

/// 撃たれた回数を数えるだけの口。**本物は絶対に呼ばない。**
///
/// # なぜ回数を持たせるのか
///
/// 「**撃たない**」ことを見るテスト（4-1・4-5・4-6）は、**返り値だけでは何も
/// 確かめられない**——`見送った` を返しながら裏で撃っていても緑になる。
/// **呼ばれた回数が0であることを見るのが唯一効く形。**
#[derive(Debug, Default)]
struct 数える起動役 {
    回数: AtomicUsize,
}

impl TaskLauncher for 数える起動役 {
    fn run(&self, _task_name: &str) -> bool {
        self.回数.fetch_add(1, Ordering::SeqCst);
        true
    }
}

/// 一時の `state_dir`。
fn 縮小の置き場(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "agentdashboard-compact-auto-{name}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("置き場所を作れること");
    dir
}

/// 全部そろって打てる設定（ここから1つずつ崩す）。
fn 打てる設定() -> CompactConfig {
    CompactConfig {
        auto: true,
        quiet_minutes: 30,
        threshold_gb: 50,
        window: "00:00-23:59".to_string(),
        min_interval_hours: 24,
        script_task: "テスト用".to_string(),
        result_path: None,
        // **空洞を測れる形にしておく**（`None` だと見回りが降りてしまう）
        ext4_vhdx: Some(PathBuf::from("/dev/null")),
        docker_vhdx: None,
    }
}

/// 打てる状態の見回り一式。`registry` は `None`（＝生きたカード0枚）。
fn 打てる見回り(
    dir: &Path,
    cfg: CompactConfig,
) -> (CompactApiState, Arc<数える起動役>) {
    let 起動役 = Arc::new(数える起動役::default());
    let state = CompactApiState {
        state_dir: dir.to_path_buf(),
        cfg,
        quiet: Arc::new(名乗る静けさ {
            claude: 0,
            shells: 0,
            分: Some(3 * 60),
        }),
        slack: Arc::new(名乗る空洞(100 * GIB)),
        launcher: Arc::clone(&起動役) as Arc<dyn TaskLauncher>,
        registry: None,
    };
    (state, 起動役)
}

/// 静かさが積み上がった状態にする（`quiet_minutes` を満たす）。
fn 静かにしておく(dir: &Path, now: SystemTime) {
    let mut state = session_host_core::compact::load_state(dir);
    state.quiet_since = Some(now - Duration::from_secs(3600));
    session_host_core::compact::save_state(dir, &state);
}

/// **自動の既定は「何もしない」**（縮小設計§7・テスト 4-1）。
///
/// # 返り値だけでは足りない
///
/// `見送った` を返しながら裏で撃っていても、返り値を見るだけなら緑になる。
/// **起動役が1度も呼ばれていないこと**まで見て初めて「撃っていない」と言える。
#[test]
fn 自動は既定で何もしない() {
    let dir = 縮小の置き場("既定");
    let now = SystemTime::now();
    静かにしておく(&dir, now);
    // **既定の設定をそのまま使う**（`auto` は `false` のはず）。空洞だけは測れる形に
    // しておく——`ext4_vhdx` が `None` だと、`auto` を見る前に降りてしまう
    let cfg = CompactConfig {
        ext4_vhdx: Some(PathBuf::from("/dev/null")),
        ..CompactConfig::default()
    };
    let (state, 起動役) = 打てる見回り(&dir, cfg);

    let 結果 = 一回り(&state, now);

    assert!(
        matches!(
            結果,
            見回りの結果::見送った {
                理由: session_host_core::compact::Blocker::AutoDisabled,
                ..
            }
        ),
        "既定で見送っていない: {結果:?}"
    );
    assert_eq!(
        起動役.回数.load(Ordering::SeqCst),
        0,
        "既定なのに撃っている。**自分を殺す操作の既定を on にしてはいけない**"
    );
}

/// 静かなら見回りのたびに静かさが進む（縮小設計§7・テスト 4-2）。
///
/// # これが無いと機能が黙って死ぬ
///
/// `quiet_since` を書く場所は**見回りの中にしかない**。落とすと値は永久に `None` の
/// ままで、`blocker()` が必ず `NotQuietLongEnough` を返し、**自動は一度も走らない**。
/// しかも落ちも警告も出ないので、「設定を on にしたのに何も起きない」という形でしか
/// 気づけない。
#[test]
fn 静かなら見回りのたびに静かさが進む() {
    let dir = 縮小の置き場("静かさ");
    let now = SystemTime::now();
    let (state, _) = 打てる見回り(&dir, 打てる設定());

    assert_eq!(
        session_host_core::compact::load_state(&dir).quiet_since,
        None,
        "まだ誰も静かさを書いていないはず"
    );

    一回り(&state, now);

    assert_eq!(
        session_host_core::compact::load_state(&dir).quiet_since,
        Some(now),
        "見回りが静かさを進めていない。**これが無いと自動は永久に走らない**"
    );

    // 続けて静かなら**上書きしない**（数え直すと永久に30分が経たない）
    一回り(&state, now + Duration::from_secs(600));
    assert_eq!(
        session_host_core::compact::load_state(&dir).quiet_since,
        Some(now),
        "静かなままなのに時刻が進んでいる"
    );
}

/// うるさくなれば静かさは消える（縮小設計§7・テスト 4-3）。
#[test]
fn うるさくなれば静かさは消える() {
    let dir = 縮小の置き場("うるさい");
    let now = SystemTime::now();
    let (静か, _) = 打てる見回り(&dir, 打てる設定());
    一回り(&静か, now);
    assert!(
        session_host_core::compact::load_state(&dir)
            .quiet_since
            .is_some(),
        "前提が崩れている"
    );

    // claude が1本立った
    let 起動役 = Arc::new(数える起動役::default());
    let うるさい = CompactApiState {
        quiet: Arc::new(名乗る静けさ {
            claude: 1,
            shells: 0,
            分: Some(3 * 60),
        }),
        launcher: Arc::clone(&起動役) as Arc<dyn TaskLauncher>,
        ..静か.clone()
    };

    let 結果 = 一回り(&うるさい, now + Duration::from_secs(60));

    assert_eq!(
        session_host_core::compact::load_state(&dir).quiet_since,
        None,
        "うるさくなったのに静かさが消えていない"
    );
    assert!(
        matches!(結果, 見回りの結果::見送った { .. }),
        "うるさいのに見送っていない: {結果:?}"
    );
    assert_eq!(
        起動役.回数.load(Ordering::SeqCst),
        0,
        "うるさいのに撃っている"
    );
}

/// 夜が来て静かなら自動で撃つ（縮小設計§7・テスト 4-4）。
#[test]
fn 夜が来て静かなら自動で撃つ() {
    let dir = 縮小の置き場("撃つ");
    let now = SystemTime::now();
    静かにしておく(&dir, now);
    let (state, 起動役) = 打てる見回り(&dir, 打てる設定());

    let 結果 = 一回り(&state, now);

    assert_eq!(結果, 見回りの結果::撃った, "そろっているのに撃っていない");
    assert_eq!(
        起動役.回数.load(Ordering::SeqCst),
        1,
        "撃ったと言いながら起動役を呼んでいない"
    );
    // **打った時刻を控えていないと、間隔の判定が永久に効かない**
    assert!(
        session_host_core::compact::load_state(&dir)
            .last_compact
            .is_some(),
        "撃ったのに「最後に打った時刻」を控えていない"
    );
}

/// 夜でも一枚生きていれば撃たない（縮小設計§7・テスト 4-5）。
///
/// **ここだけは本物の記録（registry）を使う。** 生きたカードの枚数は registry が
/// 数えるので、`None` のままでは0枚にしかならず、この条件を確かめられない。
#[tokio::test]
async fn 夜でも一枚生きていれば撃たない() {
    let server = TestServer::start().await;
    let (session, _watcher) = common::start_session(&server.manager).await;
    let _card = listed_card(&server, &session).await;

    let dir = 縮小の置き場("生きている");
    let now = SystemTime::now();
    静かにしておく(&dir, now);
    let 起動役 = Arc::new(数える起動役::default());
    let state = CompactApiState {
        state_dir: dir.clone(),
        cfg: 打てる設定(),
        quiet: Arc::new(名乗る静けさ {
            claude: 0,
            shells: 0,
            分: Some(3 * 60),
        }),
        slack: Arc::new(名乗る空洞(100 * GIB)),
        launcher: Arc::clone(&起動役) as Arc<dyn TaskLauncher>,
        registry: Some(Arc::clone(&server.registry)),
    };

    let 結果 = 一回り(&state, now);

    assert!(
        matches!(
            結果,
            見回りの結果::見送った {
                理由: session_host_core::compact::Blocker::AliveCards(1),
                ..
            }
        ),
        "生きたカードが1枚あるのに見送っていない: {結果:?}"
    );
    assert_eq!(
        起動役.回数.load(Ordering::SeqCst),
        0,
        "生きたカードがあるのに撃っている。**道連れになる**"
    );

    session.kill();
}

/// 切ってあれば夜が来ても撃たない（縮小設計§7・テスト 4-6）。
#[test]
fn 切ってあれば夜が来ても撃たない() {
    let dir = 縮小の置き場("切ってある");
    let now = SystemTime::now();
    静かにしておく(&dir, now);
    let mut cfg = 打てる設定();
    cfg.auto = false; // ← ここだけ崩す
    let (state, 起動役) = 打てる見回り(&dir, cfg);

    let 結果 = 一回り(&state, now);

    assert!(
        matches!(
            結果,
            見回りの結果::見送った {
                理由: session_host_core::compact::Blocker::AutoDisabled,
                ..
            }
        ),
        "切ってあるのに見送っていない: {結果:?}"
    );
    assert_eq!(
        起動役.回数.load(Ordering::SeqCst),
        0,
        "切ってあるのに撃っている"
    );
}

/// 一時停止の期限内は自動も撃たない（縮小設計§7・テスト 4-7）。
#[test]
fn 一時停止の期限内は自動も撃たない() {
    let dir = 縮小の置き場("停止中");
    let now = SystemTime::now();
    静かにしておく(&dir, now);
    let mut 記憶 = session_host_core::compact::load_state(&dir);
    記憶.paused_until = Some(now + Duration::from_secs(3600));
    session_host_core::compact::save_state(&dir, &記憶);
    let (state, 起動役) = 打てる見回り(&dir, 打てる設定());

    let 結果 = 一回り(&state, now);

    assert!(
        matches!(
            結果,
            見回りの結果::見送った {
                理由: session_host_core::compact::Blocker::Paused { .. },
                ..
            }
        ),
        "一時停止中なのに見送っていない: {結果:?}"
    );
    assert_eq!(
        起動役.回数.load(Ordering::SeqCst),
        0,
        "一時停止中なのに撃っている"
    );
}

/// 期限を過ぎれば一時停止は自然に解ける（縮小設計§7・テスト 4-8）。
#[test]
fn 期限を過ぎれば一時停止は自然に解ける() {
    let dir = 縮小の置き場("停止解除");
    let now = SystemTime::now();
    静かにしておく(&dir, now);
    let mut 記憶 = session_host_core::compact::load_state(&dir);
    記憶.paused_until = Some(now - Duration::from_secs(1)); // 1秒前に切れた
    session_host_core::compact::save_state(&dir, &記憶);
    let (state, 起動役) = 打てる見回り(&dir, 打てる設定());

    let 結果 = 一回り(&state, now);

    assert_eq!(
        結果,
        見回りの結果::撃った,
        "期限が切れているのに止まったまま: {結果:?}"
    );
    assert_eq!(
        起動役.回数.load(Ordering::SeqCst),
        1,
        "解けたのに撃っていない"
    );
}

/// 同じ理由の見送りは一日に一度しか残らない（縮小設計§7-3・テスト 4-9）。
///
/// **5分ごとに見回るので、そのまま書くと1日 288 行になる。**
#[test]
fn 同じ理由の見送りは一日に一度しか記録に残らない() {
    let dir = 縮小の置き場("間引き");
    let now = SystemTime::now();
    静かにしておく(&dir, now);
    let mut cfg = 打てる設定();
    cfg.auto = false;
    let (state, _) = 打てる見回り(&dir, cfg);

    let 一度目 = 一回り(&state, now);
    assert!(
        matches!(
            一度目,
            見回りの結果::見送った {
                記録した: true, ..
            }
        ),
        "初めての見送りが記録されていない: {一度目:?}"
    );

    // 5分後・1時間後は同じ理由なので残さない
    for 秒 in [300, 3600] {
        let 次 = 一回り(&state, now + Duration::from_secs(秒));
        assert!(
            matches!(
                次,
                見回りの結果::見送った {
                    記録した: false,
                    ..
                }
            ),
            "{秒} 秒後に同じ理由が記録されてしまった: {次:?}"
        );
    }

    // 1日経てば残す
    let 翌日 = 一回り(&state, now + Duration::from_secs(24 * 3600));
    assert!(
        matches!(
            翌日,
            見回りの結果::見送った {
                記録した: true, ..
            }
        ),
        "1日経っても記録されない: {翌日:?}"
    );
}

/// 理由が変わればその場で見送りが残る（縮小設計§7-3・テスト 4-10）。
#[test]
fn 理由が変わればその場で見送りが記録に残る() {
    let dir = 縮小の置き場("理由が変わる");
    let now = SystemTime::now();
    静かにしておく(&dir, now);
    let mut 切ってある = 打てる設定();
    切ってある.auto = false;
    let (state, _) = 打てる見回り(&dir, 切ってある);
    一回り(&state, now);
    assert_eq!(
        session_host_core::compact::load_state(&dir)
            .last_skip
            .map(|s| s.reason),
        // **控えるのは札（`理由の名前`）であって言い分ではない。** 言い分には枚数が
        // 入るので、鍵にすると枚数が変わるたび「理由が変わった」になって間引けない
        Some("auto_disabled".to_string()),
        "最初の理由が控えられていない"
    );

    // 自動は入れたが、今度は claude が1本立っている
    let 起動役 = Arc::new(数える起動役::default());
    let うるさい = CompactApiState {
        cfg: 打てる設定(),
        quiet: Arc::new(名乗る静けさ {
            claude: 1,
            shells: 0,
            分: Some(3 * 60),
        }),
        launcher: Arc::clone(&起動役) as Arc<dyn TaskLauncher>,
        ..state.clone()
    };

    let 次 = 一回り(&うるさい, now + Duration::from_secs(300));

    assert!(
        matches!(
            次,
            見回りの結果::見送った {
                記録した: true, ..
            }
        ),
        "理由が変わったのに記録されていない（5分しか経っていなくても残すこと）: {次:?}"
    );
    assert_eq!(
        起動役.回数.load(Ordering::SeqCst),
        0,
        "見送ったのに撃っている"
    );
}

/// 見回りは**ローカルモードにだけ**生えている（縮小設計§7-1）。
///
/// # なぜ本文を読むのか
///
/// 口（`compact_api::routes`）は**両モードに在る**（断る道を台帳へ載せるため）。
/// そのすぐ隣に見回りを足すと、**「口が両方だから見回りも両方」と読んで**サーバモードへ
/// 生やしてしまう。サーバは機械を持たないので、縮める相手が無いまま5分ごとに回り続ける。
#[test]
fn 見回りはローカルモードにだけ生えている() {
    let lib = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/lib.rs");
    let text = std::fs::read_to_string(&lib).expect("lib.rs が読めること");
    let 回数 = text.matches("watch_compact(").count();
    assert_eq!(
        回数, 1,
        "見回りはローカルモードの1箇所だけから生やすこと（設計§7-1）。\
         いまの呼び出し回数: {回数}"
    );
}
