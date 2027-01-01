//! 枝分かれの段取り（ブランチ設計§3・§4。テスト計画フェーズ3）。
//!
//! **実際に待ち受けるサーバを起こし、ブラウザと同じ口を叩く。** 段取り役だけを
//! 単体で呼んでも、「受け口 → 段取り → 記録 → 配信」という継ぎ目は確かめられない。
//! 相手は擬似 claude なので課金しない。
//!
//! # ここで確かめる形
//!
//! ```text
//! 押す → /branch が飛ぶ → 席の CLI 側IDが張り替わる（＝枝）
//!      → 元の会話が別の席へ呼び戻る → 元がその場に残り、枝がその1つ右隣へ入る
//! ```
//!
//! **通しの1本では競合が出ない**ので、断る側（§3-4・§4-1）は行ごとに1本ずつ当てる。

// テスト名は日本語で書く。ID などの英大文字が snake_case 判定に引っかかるだけで
// 実害はないため、このファイルに限って許可する（`cli_ops.rs` と同じ扱い）
#![allow(non_snake_case)]

mod common;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use agentdashboard_core::client::{self, ws::Ws};
use common::TestServer;
use protocol::{CardId, ClaudeSessionId, SessionMeta, SessionStatus, ws::ClientMessage};

/// 記録からそのカードを引く。
fn 引く(server: &TestServer, card: &str) -> SessionMeta {
    server
        .registry
        .list(server_core::db::LOCAL_ACCOUNT_ID)
        .into_iter()
        .find(|meta| meta.card_id.to_string() == card)
        .expect("カードが記録に居ること")
}

/// 一時の作業ディレクトリ（セッションの cwd に使う）。
fn work_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "agentdashboard-branch-{name}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("作業ディレクトリを作れること");
    dir
}

fn target_of(server: &TestServer) -> client::Target {
    client::Target::from_url(&format!("http://{}", server.addr)).expect("接続先を読めること")
}

/// その枠へ1枚起こし、**増えたカード**のIDを返す。
///
/// **枚数を決め打ちしない。** 並びを確かめるテストは同じ枠へ複数枚起こすので、
/// 「1枚載るまで待って `[0]` を取る」形にすると2枚目以降で前の札を掴む。
async fn 席を1枚起こす(
    server: &TestServer,
    target: &client::Target,
    cwd: &std::path::Path,
) -> String {
    let 起こす前: std::collections::HashSet<String> = server
        .registry
        .list(server_core::db::LOCAL_ACCOUNT_ID)
        .into_iter()
        .map(|meta| meta.card_id.to_string())
        .collect();

    client::spawn(target, &cwd.to_string_lossy(), None, None)
        .await
        .expect("起こせること");

    // 記録に載るまで待つ（載る前に前方一致で引くと「見つかりません」になる）
    let 載った = server
        .wait_for_listed("カードが1枚増える", |list| {
            list.len() == 起こす前.len() + 1
        })
        .await;
    載った
        .iter()
        .map(|meta| meta.card_id.to_string())
        .find(|id| !起こす前.contains(id))
        .expect("増えた1枚が見つかること")
}

/// 枝分かれを頼める状態のカードを1枚作り、`(カードID, 元の会話)` を返す。
///
/// **`hook Stop` まで撃つ**。起こしただけでは `Starting` のままで、§3-4 の門に弾かれる。
async fn 入力待ちのカード(
    server: &TestServer,
    target: &client::Target,
    cwd: &std::path::Path,
) -> (String, ClaudeSessionId) {
    let card = 席を1枚起こす(server, target, cwd).await;

    // 擬似 claude にフックを撃たせて入力待ちへ倒す。
    //
    // **ターンの終わりを待たない。** `hook Stop` は1件のフックを撃つだけで、
    // 「作業中 → 終わり」の移り変わりを作らない——待つと必ず時間切れになる。
    // 代わりに、記録の側が入力待ちになるのを見る
    //
    // **`last_assistant_message` を載せる。** 本物の CLI は**まだ1ターンも会話していない
    // 席の `/branch` を断る**（`No conversation to branch`。2026-09-05 実測）ので、
    // 段取り役も送る前に断る（§3-4）。ここを省くと、土台が「会話の無い席」になる
    client::send_input(
        target,
        &card[..8],
        r#"hook Stop {"last_assistant_message":"はい"}"#,
        false,
        5,
    )
    .await
    .expect("指示を送れること");

    // **見るのは「そのカード」**。同じ枠に他の席が居ると、`any` では隣の席の準備が
    // 整っただけで通ってしまう
    let 目当て = card.clone();
    let 揃った = server
        .wait_for_listed(
            "入力待ちになり、CLI 側のIDと直前の応答が載る",
            move |list| {
                list.iter().any(|meta| {
                    meta.card_id.to_string() == 目当て
                        && meta.claude_session_id.is_some()
                        && meta.status == SessionStatus::WaitingInput
                        && meta.last_assistant_message.is_some()
                })
            },
        )
        .await;
    let 元の会話 = 揃った
        .iter()
        .find(|meta| meta.card_id.to_string() == card)
        .expect("そのカードが記録に居ること")
        .claude_session_id
        .expect("CLI 側のIDが載っていること");
    (card, 元の会話)
}

/// **待たずに1通だけ撃つ。**
///
/// 断られる場面で `client::branch` を使うと、来ないカードを上限まで待つことになる
/// （断りは配信で届くので、口そのものは成功して返る）。
async fn 枝分かれを頼む(target: &client::Target, card_id: CardId) {
    let mut ws = Ws::connect(target).await.expect("繋がること");
    ws.send(&ClientMessage::BranchSession { card_id })
        .await
        .expect("送れること");
    // **送った直後に閉じない。** サーバが受け取る前に切れると、頼みが処理されず
    // 断りも来ない（`make ci` のように他のテストと並ぶと起きやすい）
    tokio::time::sleep(Duration::from_millis(50)).await;
    ws.close().await;
}

/// その枠の並び（`position` 順のカードID）。
fn 並び(list: &[SessionMeta]) -> Vec<protocol::CardId> {
    let mut 枠: Vec<&SessionMeta> = list.iter().collect();
    枠.sort_by_key(|meta| meta.position);
    枠.iter().map(|meta| meta.card_id).collect()
}

// ---------------------------------------------------------------------------
// 通し（§3-2）
// ---------------------------------------------------------------------------

#[tokio::test]
async fn 押すと元はその場に残り枝が右隣へ入る() {
    let server = TestServer::start().await;
    let target = target_of(&server);
    let cwd = work_dir("seed");

    // **枠に2枚居る状態で確かめる。**
    //
    // 1枚しか無いと、**どこへ置いても2枚が隣り合う**ので位置のずれが露出しない。
    // 実際、この形で緑のまま出したものが実機で外れた（2026-09-06）——呼び戻した席は
    // 新しいカードなので枠の端に付き、そこを基準に並べていたため**2枚とも端へ
    // 移動し、しかも左右が逆**になっていた。
    //
    // **枝分かれする席を先頭以外へ置く。** 先頭に置くと「いつも先頭へ寄せる」実装でも
    // 通ってしまい、席を基準にしていることを確かめられない。
    //
    // **起こす順が「先客のほうが後」なのは、新しいカードが先頭へ入るから**（項目13）。
    // 枝分かれする席を先に起こしておくと、あとから起こした先客がその左へ入る
    let (card, 元の会話) = 入力待ちのカード(&server, &target, &cwd).await;
    let 先客 = 席を1枚起こす(&server, &target, &cwd).await;

    client::branch(&target, &card[..8])
        .await
        .expect("枝分かれできること");

    // **枚数だけで待たない。**
    //
    // `client::branch` は「新しいカードが立った」時点で返る（`Goal::NewCard`）ので、
    // **⑧の並べ替えはまだ走っていない**。枚数だけを見て並びを読むと、いつも
    // 「並べ替える前の並び」を掴む——**それでも1枚構成では期待した並びと一致してしまう**
    // ので、この土台では並びを1度も確かめていないのと同じだった（2026-09-06 に判明）。
    let 先客文字 = 先客.clone();
    let 押した文字 = card.clone();
    let list = server
        .wait_for_listed(
            "並べ替えまで済み、先客 → 元 → 枝 になる",
            move |list| {
                if list.len() != 3 {
                    return false;
                }
                let 並 = 並び(list);
                並[0].to_string() == 先客文字 && 並[2].to_string() == 押した文字
            },
        )
        .await;

    let 押した席 = list
        .iter()
        .find(|meta| meta.card_id.to_string() == card)
        .expect("押した席が残っていること");
    let 戻った席 = list
        .iter()
        .find(|meta| meta.card_id.to_string() != card && meta.card_id.to_string() != 先客)
        .expect("呼び戻した席が増えていること");

    // 押した席は**枝になった**（IDが張り替わった）
    assert!(
        押した席.claude_session_id.is_some_and(|id| id != 元の会話),
        "押した席が枝になっていない（{:?}）",
        押した席.claude_session_id
    );
    // **元の会話は席を持って戻っている**
    assert_eq!(
        戻った席.claude_session_id,
        Some(元の会話),
        "呼び戻した席が元の会話を名乗っていない"
    );
    // **どちらが枝かが印で分かる**（§5-1）
    assert_eq!(
        押した席.branched_from,
        Some(元の会話),
        "枝の側に印が付いていない"
    );
    assert_eq!(
        戻った席.branched_from, None,
        "元の側に印が付いてしまっている"
    );

    // **元がその場に残り、枝がその1つ右隣**（§3-3）。
    //
    // 先客は動かない——**枝を1枚差し込んだぶんだけ右へずれる**が、順番は変わらない
    let 先客のID = list
        .iter()
        .find(|meta| meta.card_id.to_string() == 先客)
        .expect("先客が残っていること")
        .card_id;
    assert_eq!(
        並び(&list),
        vec![先客のID, 戻った席.card_id, 押した席.card_id],
        "元がその場に残って枝が右隣、という並びになっていない"
    );
}

/// 呼び戻した席を、**直前の応答を載せずに**入力待ちへ倒す。
///
/// **`last_assistant_message` を載せてはいけない。** 載せると、判定が席を見ていても
/// 通ってしまい、**壊れ方を捕まえられない試験**になる（回避策そのものを試験にしない）。
///
/// これで実機と同じ条件が揃う——**席は空（履歴の窓も直前の応答も無い）だが、会話には
/// 中身がある**。
async fn 応答を載せずに入力待ちへ(
    server: &TestServer,
    target: &client::Target,
    card: &str,
) {
    client::send_input(target, &card[..8], "hook Stop", false, 5)
        .await
        .expect("フックを撃てること");
    let 目当て = card.to_string();
    server
        .wait_for_listed("呼び戻した席が入力待ちになる", move |list| {
            list.iter().any(|meta| {
                meta.card_id.to_string() == 目当て && meta.status == SessionStatus::WaitingInput
            })
        })
        .await;
}

#[tokio::test]
async fn 同じ親から続けて枝を作れる() {
    // **利用者が最初に挙げた使い方がこれである**——親を1つ用意して枝を何本も生やし、
    // それぞれに別の仕事をさせる。**2本目が作れないと、機能の値打ちがほぼ消える。**
    //
    // 2026-09-08 に実運用で踏んだ。**枝分かれのたびに元の会話は新しい席へ移る**ので、
    // 判定を席で行うと**移った先はいつも「まだ1ターンも会話していない」**に見える。
    let server = TestServer::start().await;
    let target = target_of(&server);
    let cwd = work_dir("multi");

    let (親, 元の会話) = 入力待ちのカード(&server, &target, &cwd).await;

    client::branch(&target, &親[..8])
        .await
        .expect("1本目が作れること");

    // 元の会話が移った先の席を掴む。**ここが2本目の親になる**
    let 親文字 = 親.clone();
    let list = server
        .wait_for_listed("元の会話が新しい席へ移る", move |list| {
            list.iter().any(|meta| {
                meta.claude_session_id == Some(元の会話) && meta.card_id.to_string() != 親文字
            })
        })
        .await;
    let 二本目の親 = list
        .iter()
        .find(|meta| meta.claude_session_id == Some(元の会話) && meta.card_id.to_string() != 親)
        .expect("元の会話を持つ席があること")
        .card_id
        .to_string();

    // **間に1ターンも喋らせない。** 撃つのは状態を倒すフックだけで、直前の応答は
    // 載せない——**席は空のまま、会話には中身がある**という実機と同じ形にする
    応答を載せずに入力待ちへ(&server, &target, &二本目の親).await;

    client::branch(&target, &二本目の親[..8])
        .await
        .expect("2本目が作れること");

    // 3本目も同じ形で作れる——**移り先が変わっても成り立つ**ことを見る
    let 二本目の親文字 = 二本目の親.clone();
    let 親文字2 = 親.clone();
    let list = server
        .wait_for_listed(
            "元の会話がさらに新しい席へ移る",
            move |list| {
                list.iter().any(|meta| {
                    meta.claude_session_id == Some(元の会話)
                        && meta.card_id.to_string() != 親文字2
                        && meta.card_id.to_string() != 二本目の親文字
                })
            },
        )
        .await;
    let 三本目の親 = list
        .iter()
        .find(|meta| {
            meta.claude_session_id == Some(元の会話)
                && meta.card_id.to_string() != 親
                && meta.card_id.to_string() != 二本目の親
        })
        .expect("元の会話を持つ席があること")
        .card_id
        .to_string();

    応答を載せずに入力待ちへ(&server, &target, &三本目の親).await;

    client::branch(&target, &三本目の親[..8])
        .await
        .expect("3本目が作れること");

    // **枝が3本、元が1席**。元の会話を持つ席は常に1つだけである
    let list = server
        .wait_for_listed("枝が3本になる", |list| list.len() == 4)
        .await;
    let 枝の数 = list
        .iter()
        .filter(|meta| meta.branched_from == Some(元の会話))
        .count();
    assert_eq!(枝の数, 3, "同じ親から3本の枝が生えていない");
    let 元を持つ席 = list
        .iter()
        .filter(|meta| meta.claude_session_id == Some(元の会話))
        .count();
    assert_eq!(元を持つ席, 1, "元の会話を持つ席が1つでない（{元を持つ席}）");
}

#[tokio::test]
async fn 枝の印は乗り換えても消えない() {
    // 印が付くのは**カードではなく会話**（§5-1）。記録を読み直しても残る
    let server = TestServer::start().await;
    let target = target_of(&server);
    let (card, 元の会話) = 入力待ちのカード(&server, &target, &work_dir("seed")).await;

    client::branch(&target, &card[..8])
        .await
        .expect("枝分かれできること");
    let list = server
        .wait_for_listed("カードが2枚になる", |list| list.len() == 2)
        .await;
    let 枝の会話 = list
        .iter()
        .find(|meta| meta.card_id.to_string() == card)
        .and_then(|meta| meta.claude_session_id)
        .expect("枝の会話が決まっていること");
    assert_ne!(枝の会話, 元の会話);

    // 記録層を丸ごと読み直す（連絡係が戻ったときに通る道）
    server
        .registry
        .reload_account(server_core::db::LOCAL_ACCOUNT_ID)
        .await
        .expect("読み直せること");

    let 読み直した = server.registry.list(server_core::db::LOCAL_ACCOUNT_ID);
    let 枝 = 読み直した
        .iter()
        .find(|meta| meta.claude_session_id == Some(枝の会話))
        .expect("枝の席があること");
    assert_eq!(
        枝.branched_from,
        Some(元の会話),
        "読み直しで札が消えた（`reload_account` で引き直していない）"
    );
}

// ---------------------------------------------------------------------------
// 断る側（§3-4・§4-1）
// ---------------------------------------------------------------------------

#[tokio::test]
async fn 起動直後は会話が無いので断る() {
    // §3-4-2。**断る理由が 2026-09-08 に変わった。**
    //
    // かつては `Starting`（まだ指示を受け付けられない）で断っていたが、**起動中は
    // 待てば入力待ちになる**ので、状態そのものは断る理由でなくなった。**それでも
    // 起動直後は断られる**——1ターンも会話しておらず、`branchable` が弾くためである。
    //
    // **順序が効いている。** 会話の有無は**起こす段より前**に見る（§3-6）。後ろに置くと、
    // 起こして寝かせ直すだけの往復が起きる
    let server = TestServer::start().await;
    let target = target_of(&server);
    let cwd = work_dir("starting");
    client::spawn(&target, &cwd.to_string_lossy(), None, None)
        .await
        .expect("起こせること");
    let 載った = server
        .wait_for_listed("カードが1枚載る", |list| list.len() == 1)
        .await;
    let _card = 載った[0].card_id.to_string();

    // **断りは配信で届く**ので、口そのものは成功して返る。カードが増えないことで見る
    枝分かれを頼む(&target, 載った[0].card_id).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let list = server.registry.list(server_core::db::LOCAL_ACCOUNT_ID);
    assert_eq!(list.len(), 1, "断ったのにカードが増えている");
}

#[tokio::test]
async fn 会話が無い席は断る() {
    // §3-4。**状態では見分けられない**——起こした直後の席も「入力待ち」になりうる。
    // ここを通すと、CLI 側が `No conversation to branch` と断って待ちが空振りする
    let server = TestServer::start().await;
    let target = target_of(&server);
    let cwd = work_dir("no-conversation");
    client::spawn(&target, &cwd.to_string_lossy(), None, None)
        .await
        .expect("起こせること");
    let 載った = server
        .wait_for_listed("カードが1枚載る", |list| list.len() == 1)
        .await;
    let card = 載った[0].card_id.to_string();

    // **応答を載せずに**入力待ちへ倒す（＝1ターンも会話していない席）
    client::send_input(&target, &card[..8], "hook Stop", false, 5)
        .await
        .expect("指示を送れること");
    server
        .wait_for_listed("入力待ちになる", |list| {
            list.iter()
                .any(|meta| meta.status == SessionStatus::WaitingInput)
        })
        .await;

    枝分かれを頼む(&target, 載った[0].card_id).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let list = server.registry.list(server_core::db::LOCAL_ACCOUNT_ID);
    assert_eq!(list.len(), 1, "会話が無い席で枝分かれが走ってしまった");
}

#[tokio::test]
async fn 二度押しは断る() {
    // §4-1。1本目が走っている間に2本目を通すと、枝が2つできる
    let server = TestServer::start().await;
    let target = target_of(&server);
    let (card, _) = 入力待ちのカード(&server, &target, &work_dir("seed")).await;

    let 押した = 引く(&server, &card).card_id;
    枝分かれを頼む(&target, 押した).await;
    // 走り出してから重ねる（1本目が終わる前に2本目を通す）
    tokio::time::sleep(Duration::from_millis(30)).await;
    枝分かれを頼む(&target, 押した).await;

    let list = server
        .wait_for_listed("呼び戻しが1枚だけ増える", |list| list.len() == 2)
        .await;
    tokio::time::sleep(Duration::from_millis(800)).await;
    let _ = list;

    let list = server.registry.list(server_core::db::LOCAL_ACCOUNT_ID);
    assert_eq!(
        list.len(),
        2,
        "二度押しで席が増えすぎている（1枚押して増えるのは1枚だけ）"
    );
}

// ---------------------------------------------------------------------------
// 席を失ったときの戻り道（§4-3）
// ---------------------------------------------------------------------------

#[tokio::test]
async fn 席を失った元の会話も枝の印から呼び戻せる() {
    // **枝がカードを乗っ取ると、元の会話は `sessions` から消える**（枝のIDで上書き
    // されるため）。呼び戻しが済んでいれば新しい席の行が残るが、**そこが失敗すると
    // 元のIDを持つ行が1つも無くなる**——2026-09-07 に実機で踏んだ形である。
    //
    // そのとき断りの「もう一度呼び戻す」も `session recall` も「見つかりません」で
    // 終わっていた。**印は「どの会話から分かれたか」を覚えている**ので、そこから
    // 枝を辿って枠を借りれば、元の会話は呼び戻せる。
    let server = TestServer::start().await;
    let target = target_of(&server);
    let cwd = work_dir("recover");
    let (card, 枝の会話) = 入力待ちのカード(&server, &target, &cwd).await;
    let 枠 = 引く(&server, &card).project;

    // **呼び戻しに失敗した状態を作る。** 席が持っているのは枝の会話だけで、
    // 元の会話（この場では架空）を持つ行はどこにも無い
    let 元の会話 = ClaudeSessionId::new();
    server
        .registry
        .mark_branch(server_core::db::LOCAL_ACCOUNT_ID, 枝の会話, 元の会話)
        .await
        .expect("枝の印を残せること");

    let past = server
        .registry
        .past_session_of(server_core::db::LOCAL_ACCOUNT_ID, 元の会話)
        .await
        .expect("記録を引けること")
        .expect("印から辿れること（辿れないと席を失った利用者に戻る道が無い）");

    assert_eq!(
        past.claude_session_id, 元の会話,
        "呼び戻す先が元の会話になっていない"
    );
    assert_eq!(
        past.project, 枠,
        "枠を借りられていない（枝は必ず元と同じ枠に居る）"
    );
}

#[tokio::test]
async fn 作業中に押すとターンが終わってから枝になる() {
    // §3-4（2026-09-07 に覆した）。**割り込んで走っている作業を中止させない。**
    //
    // かつては作業中を「押せない」で避けていたが、それでは**「いまの作業が終わったら
    // 枝を作る」ができない**。いまは押せて、撃つのをターンの終わりまで遅らせる。
    //
    // **ここが本体は「撃っていないこと」の確認である。** 枝になったかだけを見ると、
    // 割り込んで撃っていても最後には枝になるので通ってしまう
    let server = TestServer::start().await;
    let target = target_of(&server);
    let (card, 元の会話) = 入力待ちのカード(&server, &target, &work_dir("turn")).await;

    // 作業中へ倒す（人が指示を打った、という合図）
    client::send_input(&target, &card[..8], "hook UserPromptSubmit", false, 5)
        .await
        .expect("指示を送れること");
    let 目当て = card.clone();
    server
        .wait_for_listed("作業中になる", move |list| {
            list.iter().any(|meta| {
                meta.card_id.to_string() == 目当て && meta.status == SessionStatus::Working
            })
        })
        .await;

    枝分かれを頼む(&target, 引く(&server, &card).card_id).await;

    // **撃たれていないことを確かめる。** 撃たれていれば擬似 claude が名乗るIDを
    // 張り替えるので、ここで元の会話のままなら「待っている」と言える
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let 待機中 = server.registry.list(server_core::db::LOCAL_ACCOUNT_ID);
    let 押した席 = 待機中
        .iter()
        .find(|meta| meta.card_id.to_string() == card)
        .expect("押した席が残っていること");
    assert_eq!(
        押した席.claude_session_id,
        Some(元の会話),
        "作業中なのに `/branch` が撃たれている（走っている作業を中止させる）"
    );
    assert_eq!(待機中.len(), 1, "作業中なのに呼び戻しまで進んでいる");

    // ターンを終える。ここから段取りが動き出す
    client::send_input(
        &target,
        &card[..8],
        r#"hook Stop {"last_assistant_message":"終わりました"}"#,
        false,
        5,
    )
    .await
    .expect("指示を送れること");

    let 揃った = server
        .wait_for_listed("枝と元の2枚になる", |list| list.len() == 2)
        .await;
    let 押した席 = 揃った
        .iter()
        .find(|meta| meta.card_id.to_string() == card)
        .expect("押した席が残っていること");
    assert!(
        押した席.claude_session_id.is_some_and(|id| id != 元の会話),
        "ターンが終わっても枝になっていない"
    );
    assert!(
        揃った
            .iter()
            .any(|meta| meta.claude_session_id == Some(元の会話)),
        "元の会話が席を持って戻っていない"
    );
}

// ---------------------------------------------------------------------------
// 寝ている元から枝を作る（§3-4-2）
// ---------------------------------------------------------------------------

/// 記録に載っている `CardId` を、前方一致ではなく完全一致で引く。
fn 載っているカードID(server: &TestServer, card: &str) -> CardId {
    server
        .registry
        .list(server_core::db::LOCAL_ACCOUNT_ID)
        .into_iter()
        .find(|meta| meta.card_id.to_string() == card)
        .expect("そのカードが記録に居ること")
        .card_id
}

/// そのカードが寝るまで待つ。
async fn 寝るまで待つ(server: &TestServer, card: &str) {
    let 目当て = card.to_string();
    server
        .wait_for_listed("そのカードが寝る", move |list| {
            list.iter().any(|meta| {
                meta.card_id.to_string() == 目当て
                    && matches!(meta.status, SessionStatus::Ended { .. })
            })
        })
        .await;
}

#[tokio::test]
async fn 寝ている元から枝を作ると元は寝たまま枝だけ起きる() {
    // §3-4-2。**利用者が求めた最終形はこれ**——「元セッションは寝たままの状態で、
    // ブランチ側のみ起きている」（2026-09-08 の指定）。
    //
    // **枝になるのは押した席**なので、寝かせ直す相手は**呼び戻した新しい席**である。
    // ここを取り違えると、枝を寝かせて元を起こしたままにしてしまう
    let server = TestServer::start().await;
    let target = target_of(&server);
    let cwd = work_dir("asleep-branch");
    let (card, 元の会話) = 入力待ちのカード(&server, &target, &cwd).await;

    client::kill(&target, &card[..8])
        .await
        .expect("寝かせられること");
    寝るまで待つ(&server, &card).await;

    // **寝ていても押せる。** かつてはここで「止まっているセッションからは枝分かれ
    // できません」と断っていた。
    //
    // **待たずに撃つ。** 段取り役が「起こして、整うのを待つ」段に入るので、その間に
    // 擬似 claude を入力待ちへ倒してやる必要がある——`client::branch` で待つと、
    // 倒す前に上限へ達する
    枝分かれを頼む(&target, 載っているカードID(&server, &card)).await;

    // **擬似 claude は起こしても自分では入力待ちにならない。**
    // 本物は起動が済むと `SessionStart` フックを撃ち、それが入力待ちへ倒す
    // （`state.rs`）。擬似はフックを自分から撃たないので、ここで代わりに撃つ。
    // **これは土台の都合であって、製品の段取りに手を入れているわけではない**
    let 目当て = card.clone();
    server
        .wait_for_listed("寝ていた席が起きてくる", move |list| {
            list.iter().any(|meta| {
                meta.card_id.to_string() == 目当て
                    && !matches!(meta.status, SessionStatus::Ended { .. })
            })
        })
        .await;
    client::send_input(
        &target,
        &card[..8],
        r#"hook Stop {"last_assistant_message":"はい"}"#,
        false,
        5,
    )
    .await
    .expect("起きた席へ指示を送れること");

    let list = server
        .wait_for_listed("カードが2枚になる", |list| list.len() == 2)
        .await;

    let 押した席 = list
        .iter()
        .find(|meta| meta.card_id.to_string() == card)
        .expect("押した席が残っていること");
    let 戻った席 = list
        .iter()
        .find(|meta| meta.card_id.to_string() != card)
        .expect("呼び戻した席が増えていること");

    // 押した席は**枝**になり、**起きている**
    assert_eq!(
        押した席.branched_from,
        Some(元の会話),
        "押した席が枝になっていない"
    );
    assert!(
        !matches!(押した席.status, SessionStatus::Ended { .. }),
        "枝まで寝かせてしまっている（利用者が見たいのは枝である）"
    );

    // 呼び戻した席は**元の会話**を持ち、**寝ている**
    assert_eq!(
        戻った席.claude_session_id,
        Some(元の会話),
        "呼び戻した席が元の会話を名乗っていない"
    );
    寝るまで待つ(&server, &戻った席.card_id.to_string()).await;

    // 並びは変わらない——**元がその場、枝が1つ右隣**（§3-3）
    assert_eq!(
        並び(&server.registry.list(server_core::db::LOCAL_ACCOUNT_ID)),
        vec![戻った席.card_id, 押した席.card_id],
        "元がその場に戻り、枝がその右隣に来ていない"
    );
}

#[tokio::test]
async fn 入力待ちのまま止まったカードは起こしてから枝になる() {
    // ダッシュボードを起こし直した後のカード。実体は無いので、そのまま `/branch` を
    // 撃つと届かない
    let dir = work_dir("stopped-state");
    let config = agentdashboard_core::config::Config {
        state_dir: Some(dir.clone()),
        claude_settings_path: Some(dir.join("claude-settings.json")),
        database_url: Some(format!("sqlite://{}", dir.join("dashboard.db").display())),
        ..agentdashboard_core::config::Config::default()
    };
    let cwd = work_dir("stopped-branch");

    let (card, 元の会話, 同じ会話のカード, 控え) = {
        let server = TestServer::start_with(config.clone()).await;
        let target = target_of(&server);
        let (card, 元の会話) = 入力待ちのカード(&server, &target, &cwd).await;
        let 控え = server
            .manager
            .get(載っているカードID(&server, &card))
            .expect("実体があること");
        // 同じ会話を持つカードがもう1枚残っている形。これも一緒に止まる
        let 同じ会話のカード = CardId::new();
        let mut 写し = 引く(&server, &card);
        写し.card_id = 同じ会話のカード;
        assert!(
            server
                .registry
                .apply(
                    &server_core::registry::ReportOrigin::local(),
                    protocol::ws::ServerMessage::SessionUpsert {
                        session: Box::new(写し),
                    },
                )
                .await
        );
        (card, 元の会話, 同じ会話のカード, 控え)
    };
    tokio::time::sleep(Duration::from_millis(200)).await;

    let server = TestServer::start_with(config).await;
    let target = target_of(&server);
    assert_eq!(
        引く(&server, &card).stopped_from,
        Some(SessionStatus::WaitingInput),
        "止まったカードとして戻っていない"
    );

    枝分かれを頼む(&target, 載っているカードID(&server, &card)).await;
    let 目当て = card.clone();
    server
        .wait_for_listed("止まっていた席が起きてくる", move |list| {
            list.iter()
                .any(|meta| meta.card_id.to_string() == 目当て && meta.alive())
        })
        .await;
    client::send_input(
        &target,
        &card[..8],
        r#"hook Stop {"last_assistant_message":"はい"}"#,
        false,
        5,
    )
    .await
    .expect("起きた席へ指示を送れること");

    let list = server
        .wait_for_listed("呼び戻した席が増える", |list| list.len() == 3)
        .await;
    let 戻った席 = list
        .iter()
        .find(|meta| meta.card_id.to_string() != card && meta.card_id != 同じ会話のカード)
        .expect("呼び戻した席が増えていること")
        .card_id;
    寝るまで待つ(&server, &戻った席.to_string()).await;
    assert_eq!(引く(&server, &card).branched_from, Some(元の会話));

    // 元の場所へ戻るのは、止まっていた写しではなく呼び戻した席
    let 押した席 = 載っているカードID(&server, &card);
    let 隣り合う = |list: &[SessionMeta]| {
        並び(list)
            .windows(2)
            .any(|pair| pair == [戻った席, 押した席])
    };
    server
        .wait_for_listed("呼び戻した席の右隣に枝が並ぶ", move |list| {
            隣り合う(list)
        })
        .await;

    控え.kill();
}

#[tokio::test]
async fn 起きていた元は枝を作っても寝かされない() {
    // §3-4-2。**寝かせ直すのは、押した時点で寝ていたときだけ。** 判断を段取りの途中の
    // 状態で行うと、**自分で起こした結果を「起きていた」と読む**——その裏返しとして、
    // ここを間違えると**起きていた親を勝手に寝かせる**
    let server = TestServer::start().await;
    let target = target_of(&server);
    let cwd = work_dir("awake-branch");
    let (card, 元の会話) = 入力待ちのカード(&server, &target, &cwd).await;

    client::branch(&target, &card[..8])
        .await
        .expect("枝を作れること");

    let list = server
        .wait_for_listed("カードが2枚になる", |list| list.len() == 2)
        .await;
    let 戻った席 = list
        .iter()
        .find(|meta| meta.card_id.to_string() != card)
        .expect("呼び戻した席が増えていること");
    assert_eq!(戻った席.claude_session_id, Some(元の会話));

    // **寝かせ直しは走らないので、しばらく置いても起きたまま**である
    tokio::time::sleep(Duration::from_millis(800)).await;
    let 引き直し = server.registry.list(server_core::db::LOCAL_ACCOUNT_ID);
    let 元 = 引き直し
        .iter()
        .find(|meta| meta.card_id == 戻った席.card_id)
        .expect("呼び戻した席が残っていること");
    assert!(
        !matches!(元.status, SessionStatus::Ended { .. }),
        "起きていた元を勝手に寝かせている"
    );
}

// ---------------------------------------------------------------------------
// 寝ている元の起こし直しが断られたとき（寝ているカードばかりなのに、メモリ不足で
// セッションを起こせない 設計§7・§8-4）
// ---------------------------------------------------------------------------

/// 空きが足りない機械（起こし直しの床を切らせて、本物の断りを出させるため）。
#[derive(Debug)]
struct 足りないメモリ;

impl session_host_core::resources::Probe for 足りないメモリ {
    fn read(&self) -> Option<session_host_core::resources::Memory> {
        Some(session_host_core::resources::Memory {
            total_mb: 16_000,
            available_mb: 1_000,
            swap_free_mb: 0,
            free_mb: 1_000,
        })
    }
}

/// Windows 側を見ない設定で立てる。
///
/// **docker の中でもカーネル名から WSL と判定されうる。** そのとき `powershell.exe` が
/// 無いので、メモリ不足ではなく「確かめられなかった」の断りに化け、文面の検査がぶれる
fn 外側を見ない設定() -> agentdashboard_core::config::Config {
    agentdashboard_core::config::Config {
        revive_host_free_ttl_sec: 0,
        ..agentdashboard_core::config::Config::default()
    }
}

/// そのカード宛ての、指定した種別の断りが届くまで待つ。上限を過ぎたら `None`。
async fn 断りを待つ(
    events: &mut tokio::sync::broadcast::Receiver<server_core::registry::AccountEvent>,
    card_id: CardId,
    kind: protocol::ws::ErrorKind,
    限度: Duration,
) -> Option<String> {
    let 期限 = tokio::time::Instant::now() + 限度;
    loop {
        let 残り = 期限.saturating_duration_since(tokio::time::Instant::now());
        let 受け取った = tokio::time::timeout(残り, events.recv()).await.ok()?;
        let Ok(event) = 受け取った else {
            continue;
        };
        if let protocol::ws::ServerMessage::Error {
            card_id: Some(id),
            message,
            kind: 来た種別,
            ..
        } = event.message
            && id == card_id
            && 来た種別 == kind
        {
            return Some(message);
        }
    }
}

#[tokio::test]
async fn 寝ている元の起こし直しが断られたら待たずにその理由で枝分かれを断る() {
    // §7-1。**断りを拾えないと、180 秒待ってから「起きてきませんでした」と事実と違う
    // 理由で終わる。** ここでは本物の起こし直しの断り（メモリ不足）を出させる
    let server = TestServer::start_with(外側を見ない設定()).await;
    let target = target_of(&server);
    let (card, _) = 入力待ちのカード(&server, &target, &work_dir("refused-wake")).await;
    client::kill(&target, &card[..8])
        .await
        .expect("寝かせられること");
    寝るまで待つ(&server, &card).await;
    let card_id = 載っているカードID(&server, &card);

    server
        .manager
        .set_memory_probe(std::sync::Arc::new(足りないメモリ));
    let mut events = server.registry.subscribe_events();
    枝分かれを頼む(&target, card_id).await;

    // (a) 起こし直しの断りが実際に配られている（ここが無いと、時間切れで落ちても
    //     狙った壊れ方の再現にならない）
    let 起こし直しの断り = 断りを待つ(
        &mut events,
        card_id,
        protocol::ws::ErrorKind::Revive,
        Duration::from_secs(20),
    )
    .await
    .expect("起こし直しの断りが配られること");
    assert!(
        起こし直しの断り.contains("メモリが足りない"),
        "{起こし直しの断り}"
    );

    // (b) 枝分かれは上限（180 秒）を待たずに、その理由で断る
    let 枝分かれの断り = 断りを待つ(
        &mut events,
        card_id,
        protocol::ws::ErrorKind::Branch,
        Duration::from_secs(30),
    )
    .await
    .expect("★起こし直しが断られたのに、枝分かれが断りを拾わずに待ち続けている");
    assert!(
        枝分かれの断り.contains("メモリが足りない"),
        "起こし直しの文面が添えられていない：{枝分かれの断り}"
    );
    assert!(
        !枝分かれの断り.contains("起きてきませんでした"),
        "事実と違う理由で断っている：{枝分かれの断り}"
    );
    assert!(
        matches!(引く(&server, &card).status, SessionStatus::Ended { .. }),
        "断られたのに寝ていない"
    );
}

/// 差し込む知らせに、どの頼みの番号を添えるか（実装レビュー第6回 Astra 3）。
#[derive(Clone, Copy)]
enum 番号 {
    /// 段取りが元を起こすときに振った番号（＝段取り自身の頼みへの答え）
    枝分かれの頼み,
    /// 別の頼みの番号（先に押した人の起こし直しの断りが遅れて届いた形）
    別の頼み,
    /// 番号無し（古い PC）
    無し,
}

/// 起こし直しの知らせを、PC 側から配られたのと同じ口で差し込む。
fn 起こし直しの知らせを配る(
    server: &TestServer,
    card_id: CardId,
    busy: Option<bool>,
    ops: Vec<protocol::ws::OpId>,
) {
    server
        .manager
        .broadcast(protocol::ws::ServerMessage::Error {
            card_id: Some(card_id),
            message: "差し込んだ起こし直しの知らせ".to_string(),
            kind: protocol::ws::ErrorKind::Revive,
            busy,
            withdrawn: None,
            ops,
        });
}

/// 起こし直しの知らせを配り、**続けて配信の溜まりを溢れさせる**（実装レビュー Astra 4）。
///
/// 待っている段取りに `Lagged` を踏ませるには、知らせと溢れを**一度も譲らずに**流す
/// 必要がある。[`起こし直しの知らせを配る`] は取り込みのタスクを挟むので、途中で段取りが
/// 読みに来て溢れ方が決まらない。ここでは記録層の配り口（`announce`）を同期で叩く——
/// 配るのに通る関数（`publish_local`）は本物の知らせと同じである。
async fn 溢れさせて配る(
    server: &TestServer,
    card_id: CardId,
    busy: Option<bool>,
    ops: Vec<protocol::ws::OpId>,
) {
    // `announce` はブラウザが繋がっているアカウントにだけ配る
    server
        .registry
        .attach_browser(server_core::db::LOCAL_ACCOUNT_ID)
        .await;
    server
        .registry
        .announce(protocol::ws::ServerMessage::Error {
            card_id: Some(card_id),
            message: "差し込んだ起こし直しの知らせ".to_string(),
            kind: protocol::ws::ErrorKind::Revive,
            busy,
            withdrawn: None,
            ops,
        });
    // 溜まりは 256 件。それを超えれば、先頭の知らせは必ず押し出される
    for _ in 0..400 {
        server
            .registry
            .announce(protocol::ws::ServerMessage::Error {
                card_id: Some(CardId::new()),
                message: "溢れさせるための便".to_string(),
                kind: protocol::ws::ErrorKind::Other,
                busy: None,
                withdrawn: None,
                ops: Vec::new(),
            });
    }
}

/// 枝分かれの断りを見張る。段取りが済んだ後に [`見張りを閉じる`] で中身を引く。
fn 枝分かれの断りを見張る(
    server: &TestServer,
    card_id: CardId,
) -> tokio::task::JoinHandle<Option<String>> {
    let mut events = server.registry.subscribe_events();
    tokio::spawn(async move {
        断りを待つ(
            &mut events,
            card_id,
            protocol::ws::ErrorKind::Branch,
            Duration::from_secs(120),
        )
        .await
    })
}

/// 見張りを閉じ、その間に枝分かれの断りが来ていたら返す。
async fn 見張りを閉じる(
    見張り: tokio::task::JoinHandle<Option<String>>
) -> Option<String> {
    if 見張り.is_finished() {
        return 見張り.await.expect("見張りが落ちていないこと");
    }
    見張り.abort();
    None
}

/// 寝かせた元から枝分かれを頼み、起きてくる途中（起きる待ちの段）で知らせを
/// 差し込む。差し込んだ後に入力待ちへ倒し、**段取りが最後まで進んだか**を返す。
///
/// `他のカード宛て` が真なら、元ではない（記録に居ない）カード宛ての知らせにする。
///
/// `溢れさせる` が真なら、知らせの直後に配信の溜まり（256件）を超える便を**一度も譲らずに**
/// 流し、段取りの購読に知らせを取りこぼさせる（`Lagged`。実装レビュー Astra 4）。
///
/// `番号` は知らせに添える頼みの番号（実装レビュー第6回 Astra 3）。段取りは自分の番号の断り
/// だけを拾うので、拾わせたいときは段取りが振った番号を、元を起こす直前に控えて添える。
async fn 起きる待ちの段で差し込む(
    label: &str,
    busy: Option<bool>,
    他のカード宛て: bool,
    溢れさせる: bool,
    番号: 番号,
) -> (bool, Option<String>) {
    let server = TestServer::start().await;
    let target = target_of(&server);
    let (card, _) = 入力待ちのカード(&server, &target, &work_dir(label)).await;
    client::kill(&target, &card[..8])
        .await
        .expect("寝かせられること");
    寝るまで待つ(&server, &card).await;
    let card_id = 載っているカードID(&server, &card);

    // 段取りが振った番号を、元を起こす直前（札が必ず表に居る間）に控える
    let 控え: Arc<std::sync::Mutex<Vec<protocol::ws::OpId>>> = Arc::default();
    {
        let manager = Arc::downgrade(&server.manager);
        let 控え = Arc::clone(&控え);
        server.manager.起こす直前に差し込む(Arc::new(move || {
            if let Some(manager) = manager.upgrade() {
                *控え.lock().expect("ロックが壊れていない") =
                    manager.起こし直しの頼みの番号(card_id);
            }
        }));
    }
    let 見張り = 枝分かれの断りを見張る(&server, card_id);
    枝分かれを頼む(&target, card_id).await;

    // **起きてきた後・入力待ちに倒す前**＝段取りは起きる待ちの段に居る
    let 目当て = card.clone();
    server
        .wait_for_listed("寝ていた席が起きてくる", move |list| {
            list.iter().any(|meta| {
                meta.card_id.to_string() == 目当て
                    && !matches!(meta.status, SessionStatus::Ended { .. })
            })
        })
        .await;
    let 宛先 = if 他のカード宛て {
        CardId::new()
    } else {
        card_id
    };
    let 段取りの番号 = 控え.lock().expect("ロックが壊れていない").clone();
    assert_eq!(
        段取りの番号.len(),
        1,
        "段取りが番号を振って元を起こしたこと"
    );
    let ops = match 番号 {
        番号::枝分かれの頼み => 段取りの番号,
        番号::別の頼み => vec![protocol::ws::OpId::new()],
        番号::無し => Vec::new(),
    };
    if 溢れさせる {
        溢れさせて配る(&server, 宛先, busy, ops).await;
    } else {
        起こし直しの知らせを配る(&server, 宛先, busy, ops);
    }
    // 段取りが知らせを読むだけの間を置く（失敗するなら、ここで既に失敗している）
    tokio::time::sleep(Duration::from_millis(800)).await;

    client::send_input(
        &target,
        &card[..8],
        r#"hook Stop {"last_assistant_message":"はい"}"#,
        false,
        5,
    )
    .await
    .expect("起きた席へ指示を送れること");

    let 済んだ = 二枚になるまで待つ(&server).await;
    (済んだ, 見張りを閉じる(見張り).await)
}

#[tokio::test]
async fn 起きる待ちで元の終わった断りを受けたら枝分かれを断る() {
    // 下の「断らない」3本の対照（設計§8-4）。**差し込みが段取りまで届いていることの
    // 確かめ**であり、これが通らないと「断らない」側は何も確かめずに緑になる
    let (済んだ, 断り) = 起きる待ちの段で差し込む(
        "inject-refused",
        Some(false),
        false,
        false,
        番号::枝分かれの頼み,
    )
    .await;
    let 断り = 断り.expect("★元宛ての終わった断りを拾っていない");
    assert!(断り.contains("差し込んだ起こし直しの知らせ"), "{断り}");
    assert!(!済んだ, "断ったのに段取りが先へ進んでいる");
}

#[tokio::test]
async fn 起きる待ちで元の断りを取りこぼしても記録から引いてその理由で枝分かれを断る() {
    // 実装レビュー Astra 4。**配信の溜まりを溢れさせて、段取りに断りを取りこぼさせる。**
    // 報せだけを見ていると断りを失い、上限（180 秒）まで待ってから事実と違う理由で終わる
    // ——ここでは入力待ちへ倒すので、断られたはずの段取りが先へ進んで枝を作ってしまう
    let (済んだ, 断り) = 起きる待ちの段で差し込む(
        "inject-lagged",
        Some(false),
        false,
        true,
        番号::枝分かれの頼み,
    )
    .await;
    let 断り = 断り.expect("★取りこぼした断りを記録から引き直していない");
    assert!(断り.contains("差し込んだ起こし直しの知らせ"), "{断り}");
    assert!(!済んだ, "断ったのに段取りが先へ進んでいる");
}

#[tokio::test]
async fn 起きる待ちの間に元が一覧から外されたら上限を待たずに枝分かれを断る() {
    // 外したカードは記録ごと消えるので、断りも残らない。**PC が外したことを知らずに
    // 起こし直しを続けている**（古い PC・知らせが届かない）と、断りも起きた知らせも来ず、
    // 上限（180 秒）まで黙って待っていた
    let server = TestServer::start().await;
    let target = target_of(&server);
    let (card, _) = 入力待ちのカード(&server, &target, &work_dir("wake-archived")).await;
    client::kill(&target, &card[..8])
        .await
        .expect("寝かせられること");
    寝るまで待つ(&server, &card).await;
    let card_id = 載っているカードID(&server, &card);

    // 起こし直しを Windows 側の確かめで止める（＝段取りは起きる待ちに居続ける）
    let (外, _host_free, _門) = common::確かめで止める(&server.manager);
    let mut events = server.registry.subscribe_events();
    枝分かれを頼む(&target, card_id).await;
    外.聞かれるまで待つ(0).await;

    // **PC には知らせず、記録だけを外す**（起こし直しは取り下げられず、断りは来ない）
    server
        .registry
        .archive_owned(server_core::db::LOCAL_ACCOUNT_ID, card_id)
        .await
        .expect("記録を外せること");

    let 断り = 断りを待つ(
        &mut events,
        card_id,
        protocol::ws::ErrorKind::Branch,
        Duration::from_secs(20),
    )
    .await
    .expect("★元が外されたのに、枝分かれが上限まで待ち続けている");
    assert!(断り.contains("一覧から外されました"), "{断り}");

    // 後片付け：止めておいた起こし直しを取り下げてから門を開ける
    server.manager.forget(card_id);
}

#[tokio::test]
async fn 起きる待ちで取りこぼしても競合の知らせでは待ち続けて枝を作る() {
    // 上の対照。**記録から引き直すのは終わった断りだけ**——競合まで拾うと、人が先に
    // 起こしていただけで枝分かれが失敗する
    let (済んだ, 断り) = 起きる待ちの段で差し込む(
        "inject-lagged-busy",
        Some(true),
        false,
        true,
        番号::枝分かれの頼み,
    )
    .await;
    assert_eq!(断り, None, "★取りこぼした競合で枝分かれを断っている");
    assert!(済んだ, "競合の後に起きてきたのに枝を作っていない");
}

#[tokio::test]
async fn 起きる待ちで競合の知らせを受けても待ち続けて枝を作る() {
    // 設計§7-2。**人が先に起こしていたら、待てば起きる**——失敗させてはいけない
    let (済んだ, 断り) = 起きる待ちの段で差し込む(
        "inject-busy",
        Some(true),
        false,
        false,
        番号::枝分かれの頼み,
    )
    .await;
    assert_eq!(断り, None, "★競合で枝分かれを断っている");
    assert!(済んだ, "競合の後に起きてきたのに枝を作っていない");
}

#[tokio::test]
async fn 起きる待ちで判別できない知らせを受けても待ち続けて枝を作る() {
    // 設計§7-3。**古い PC は `busy` を名乗らない。** 欠けを断りと読むと、古い PC の
    // 競合で枝分かれを止める
    let (済んだ, 断り) = 起きる待ちの段で差し込む(
        "inject-unknown",
        None,
        false,
        false,
        番号::枝分かれの頼み,
    )
    .await;
    assert_eq!(断り, None, "★判別できない知らせで枝分かれを断っている");
    assert!(済んだ, "起きてきたのに枝を作っていない");
}

#[tokio::test]
async fn 起きる待ちで他のカードの断りを受けても待ち続けて枝を作る() {
    let (済んだ, 断り) = 起きる待ちの段で差し込む(
        "inject-other",
        Some(false),
        true,
        false,
        番号::枝分かれの頼み,
    )
    .await;
    assert_eq!(断り, None, "★他のカードの断りで枝分かれを断っている");
    assert!(済んだ, "起きてきたのに枝を作っていない");
}

#[tokio::test]
async fn 起きる待ちで別の頼みへの終わった断りを受けても待ち続けて枝を作る() {
    // 実装レビュー第6回 Astra 3。先に押した人の起こし直しの断りが、段取りの起こし直しを受け付けた
    // **後に**届いた形。以前は取り込んだ時点の通し番号で拾っていたので、古い断りを自分の結果と
    // 取り違えて枝分かれを止めた。番号の無い断り（古い PC）も、誰への答えとも言えないので拾わない
    for (label, 何の番号) in [
        ("inject-other-op", 番号::別の頼み),
        ("inject-no-op", 番号::無し),
    ] {
        let (済んだ, 断り) =
            起きる待ちの段で差し込む(label, Some(false), false, false, 何の番号).await;
        assert_eq!(
            断り, None,
            "★[{label}] 段取り自身の頼みへの答えではない断りで、枝分かれを断っている"
        );
        assert!(済んだ, "[{label}] 起きてきたのに枝を作っていない");
    }
}

#[tokio::test]
async fn ターンの終わりを待つ段では元の起こし直しの断りを拾わない() {
    // 設計§7-3。**断りを拾うのは起きる待ちの段だけ。** ここで拾うと、無関係な
    // 起こし直しの断り（別の頼みの残り）で段取りを止める
    let server = TestServer::start().await;
    let target = target_of(&server);
    let (card, 元の会話) = 入力待ちのカード(&server, &target, &work_dir("inject-turn")).await;
    client::send_input(&target, &card[..8], "hook UserPromptSubmit", false, 5)
        .await
        .expect("指示を送れること");
    let 目当て = card.clone();
    server
        .wait_for_listed("作業中になる", move |list| {
            list.iter().any(|meta| {
                meta.card_id.to_string() == 目当て && meta.status == SessionStatus::Working
            })
        })
        .await;
    let card_id = 引く(&server, &card).card_id;

    let 見張り = 枝分かれの断りを見張る(&server, card_id);
    枝分かれを頼む(&target, card_id).await;
    // 段取りがターンの終わりを待つ段へ入るまで置く（`作業中に押すと…` と同じ間）
    tokio::time::sleep(Duration::from_millis(1500)).await;
    // 寝ていないので段取りは元を起こしておらず、番号も振っていない。どの番号を添えても拾わない
    起こし直しの知らせを配る(
        &server,
        card_id,
        Some(false),
        vec![protocol::ws::OpId::new()],
    );
    tokio::time::sleep(Duration::from_millis(800)).await;

    client::send_input(
        &target,
        &card[..8],
        r#"hook Stop {"last_assistant_message":"終わりました"}"#,
        false,
        5,
    )
    .await
    .expect("指示を送れること");
    // **断りの有無を先に見る。** 2枚になるのを先に待つと、拾ってしまったときに
    // 「2枚にならない」で落ち、何が起きたのかが読めない
    let 済んだ = 二枚になるまで待つ(&server).await;
    assert_eq!(
        見張りを閉じる(見張り).await,
        None,
        "★ターン待ちの段で起こし直しの断りを拾っている"
    );
    assert!(済んだ, "ターンが終わっても枝を作っていない");
    assert!(
        server
            .registry
            .list(server_core::db::LOCAL_ACCOUNT_ID)
            .iter()
            .any(|meta| meta.claude_session_id == Some(元の会話)),
        "元の会話が席を持って戻っていない"
    );
}

/// カードが2枚になるまで待つ（枝分かれが済んだ印）。断られていれば2枚にならないので、
/// 短めに見切って偽を返す。
async fn 二枚になるまで待つ(server: &TestServer) -> bool {
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            if server
                .registry
                .list(server_core::db::LOCAL_ACCOUNT_ID)
                .len()
                == 2
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .is_ok()
}

#[tokio::test]
async fn cliの枝分かれは元の起こし直しの競合の知らせで落ちず段取りの完了まで待つ() {
    // 実装レビュー第2回 Astra 2。寝ている元はサーバの段取りが起こすので、起こし直しの知らせ
    // （種別 `revive`）が元の席宛てに届く。競合（人が先に起こしていた）は待てば起きる——
    // **CLI がこれを失敗と読むと、失敗を返した後も裏で枝分かれが進む**。段取りは正しく待つので、
    // 記録だけを見る上の試験には映らない。ここでは CLI の `branch` の返り値を見る
    let server = TestServer::start().await;
    let target = target_of(&server);
    let (card, _) = 入力待ちのカード(&server, &target, &work_dir("cli-revive-busy")).await;
    client::kill(&target, &card[..8])
        .await
        .expect("寝かせられること");
    寝るまで待つ(&server, &card).await;
    let card_id = 載っているカードID(&server, &card);

    let 枝分かれ = tokio::spawn({
        let target = target.clone();
        let card = card.clone();
        async move { client::branch(&target, &card[..8]).await }
    });
    let 目当て = card.clone();
    server
        .wait_for_listed("寝ていた席が起きてくる", move |list| {
            list.iter().any(|meta| {
                meta.card_id.to_string() == 目当て
                    && !matches!(meta.status, SessionStatus::Ended { .. })
            })
        })
        .await;
    起こし直しの知らせを配る(&server, card_id, Some(true), Vec::new());
    // CLI が知らせを読むだけの間を置く（落ちるなら、ここで既に落ちている）
    tokio::time::sleep(Duration::from_millis(800)).await;
    client::send_input(
        &target,
        &card[..8],
        r#"hook Stop {"last_assistant_message":"はい"}"#,
        false,
        5,
    )
    .await
    .expect("起きた席へ指示を送れること");

    let 結果 = tokio::time::timeout(Duration::from_secs(30), 枝分かれ)
        .await
        .expect("CLI の待ちが終わること")
        .expect("落ちないこと");
    結果.expect("★元の起こし直しの競合の知らせで、CLI の枝分かれが失敗している");
    assert!(二枚になるまで待つ(&server).await, "枝が作られていること");
}

// ---------------------------------------------------------------------------
// 枝分かれは、自分が出した起こし直しの頼みの結果で進む（寝ているカードばかりなのに、メモリ
// 不足でセッションを起こせない 実装レビュー第11回 Astra 2）
// ---------------------------------------------------------------------------

/// 寝ている元を作り、**先の起こし直し**（人が CLI で押した形）を Windows 側の確かめで止める。
/// 返すのは元のカード・CLI の接続先・確かめの門・先の起こし直しの作業。
async fn 先の起こし直しを確かめで止める(
    server: &TestServer,
    label: &str,
) -> (
    String,
    CardId,
    client::Target,
    Arc<common::止める外側>,
    common::門を開けて去る,
    tokio::task::JoinHandle<Result<client::wait::Outcome, client::ClientError>>,
) {
    let target = target_of(server);
    let (card, _) = 入力待ちのカード(server, &target, &work_dir(label)).await;
    client::kill(&target, &card[..8])
        .await
        .expect("寝かせられること");
    寝るまで待つ(server, &card).await;
    let card_id = 載っているカードID(server, &card);
    let (外, _host_free, 門) = common::確かめで止める(&server.manager);
    let 先の起こし直し = tokio::spawn({
        let target = target.clone();
        let card = card.clone();
        async move { client::revive(&target, &card[..8]).await }
    });
    外.聞かれるまで待つ(0).await;
    (card, card_id, target, 外, 門, 先の起こし直し)
}

/// 起きた元を入力待ちへ倒す（段取りが撃てる状態にする）。
async fn 起きた元を入力待ちへ(server: &TestServer, target: &client::Target, card: &str) {
    let 目当て = card.to_string();
    server
        .wait_for_listed(
            "先の起こし直しで元が起きてくる",
            move |list| {
                list.iter().any(|meta| {
                    meta.card_id.to_string() == 目当て
                        && !matches!(meta.status, SessionStatus::Ended { .. })
                })
            },
        )
        .await;
    client::send_input(
        target,
        &card[..8],
        r#"hook Stop {"last_assistant_message":"はい"}"#,
        false,
        5,
    )
    .await
    .expect("起きた席へ指示を送れること");
}

#[tokio::test]
async fn 先の起こし直しへ束ねられた枝分かれはその成功で進む() {
    // 人が先に起こしている間に枝分かれを押すと、枝分かれの起こし直しの頼みは競合で先の札へ束ね
    // られる。**先の起こし直しの結果がこの頼みの結果**になる。以前は束ねた頼みには成功を答えず、
    // 枝分かれはカードの状態から推し量っていた。いまは自分の頼みの結果を受けるまで状態だけでは
    // 進まないので、PC は束ねた頼みにも成功を答える
    let server = TestServer::start_with(外側を見ない設定()).await;
    let (card, card_id, target, 外, _門, 先の起こし直し) =
        先の起こし直しを確かめで止める(&server, "bundled-wake").await;
    let 見張り = 枝分かれの断りを見張る(&server, card_id);
    枝分かれを頼む(&target, card_id).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while server.manager.起こし直しの頼みの番号(card_id).len() < 2 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "枝分かれの頼みが先の札へ束ねられない（形を作れていない）"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    外.開ける();
    起きた元を入力待ちへ(&server, &target, &card).await;
    assert!(
        二枚になるまで待つ(&server).await,
        "★先の起こし直しへ束ねられた枝分かれが、その成功を受け取れずに進まない: {:?}",
        見張りを閉じる(見張り).await
    );
    先の起こし直し
        .await
        .expect("先の起こし直しの作業が落ちていないこと")
        .expect("先の起こし直しは通ること");
}

#[tokio::test]
async fn 束が満ちた後の枝分かれは先の起こし直しが成功しても断る() {
    // 設計§22・実装レビュー第11回 Astra 2。束の上限を超えた頼みには、その番号への終わった断りが
    // 返る。先の起こし直しがその後成功してカードが起きても、枝分かれはその断りで終わる
    use session_host_core::session::ReviveContention;
    let server = TestServer::start_with(外側を見ない設定()).await;
    let (card, card_id, target, 外, _門, 先の起こし直し) =
        先の起こし直しを確かめで止める(&server, "overflow-wake").await;
    // 束を満たす（番号付きで、先の札へ束ねられるだけ頼む）
    while server
        .manager
        .begin_revive_or_refuse(card_id, Some(protocol::ws::OpId::new()))
        .err()
        != Some(ReviveContention::Overflow)
    {}
    let 見張り = 枝分かれの断りを見張る(&server, card_id);
    枝分かれを頼む(&target, card_id).await;

    外.開ける();
    起きた元を入力待ちへ(&server, &target, &card).await;
    先の起こし直し
        .await
        .expect("先の起こし直しの作業が落ちていないこと")
        .expect("先の起こし直しは通ること");
    let 断り = tokio::time::timeout(Duration::from_secs(30), 見張り)
        .await
        .expect("枝分かれの断りの見張りが終わること")
        .expect("見張りが落ちていないこと")
        .expect("★束が満ちた後の枝分かれが、先の起こし直しの成功で進んでいる（断らない）");
    assert!(断り.contains("多すぎます"), "{断り}");
    assert_eq!(
        server
            .registry
            .list(server_core::db::LOCAL_ACCOUNT_ID)
            .len(),
        1,
        "枝が作られている"
    );
}

#[tokio::test]
async fn 起動中の元からの枝分かれは起こす頼みを出さないので状態だけで進む() {
    // 実装レビュー第11回 Astra 2。自分の起こし直しの頼みの結果を待つのは、**起こした段だけ**。
    // 起動中（`Starting`）の元は起こさずに整うのを待つので、答える頼みが無い——結果を待つと上限
    // （180 秒）まで黙る
    let server = TestServer::start_with(外側を見ない設定()).await;
    let (card, _card_id, target, 外, _門, 先の起こし直し) =
        先の起こし直しを確かめで止める(&server, "starting-branch").await;
    外.開ける();
    let 目当て = card.clone();
    server
        .wait_for_listed(
            "先の起こし直しで元が起きてくる",
            move |list| {
                list.iter().any(|meta| {
                    meta.card_id.to_string() == 目当て
                        && !matches!(meta.status, SessionStatus::Ended { .. })
                })
            },
        )
        .await;
    先の起こし直し
        .await
        .expect("先の起こし直しの作業が落ちていないこと")
        .expect("先の起こし直しは通ること");
    assert_eq!(
        引く(&server, &card).status,
        SessionStatus::Starting,
        "元が起動中であること（形を作れていない）"
    );
    // 起こし直した直後の席は直前の応答が空なので、会話に中身があることを履歴で示す（本物の
    // claude なら履歴の行が残っている。擬似 claude は履歴を書かない）
    server
        .registry
        .apply(
            &server_core::registry::ReportOrigin::local(),
            protocol::ws::ServerMessage::TranscriptAppend {
                card_id: 載っているカードID(&server, &card),
                nodes: vec![protocol::TreeNode {
                    id: protocol::NodeId("n1".to_string()),
                    parent: None,
                    node: protocol::Node::AssistantText {
                        text: "はい".to_string(),
                        error: false,
                    },
                    ts: 1,
                    branch: 0,
                }],
                snapshot: None,
                more: None,
            },
        )
        .await;
    let 見張り = 枝分かれの断りを見張る(&server, 載っているカードID(&server, &card));
    枝分かれを頼む(&target, 載っているカードID(&server, &card)).await;
    client::send_input(
        &target,
        &card[..8],
        r#"hook Stop {"last_assistant_message":"はい"}"#,
        false,
        5,
    )
    .await
    .expect("起きた席へ指示を送れること");
    assert!(
        二枚になるまで待つ(&server).await,
        "★起こしていない（起動中の）元からの枝分かれが、来ない頼みの結果を待って進まない: {:?}",
        見張りを閉じる(見張り).await
    );
}
