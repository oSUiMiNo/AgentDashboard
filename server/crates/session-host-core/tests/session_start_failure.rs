//! `--resume` で起こした CLI が起動しきる前に落ちたとき、カードが正常終了に見えないこと
//! （`復旧に失敗したカードが正常終了に見える`）。
//!
//! 呼び戻し先の会話が消えていると、CLI は失敗の理由を出し、`SessionEnd` を撃ってから終了
//! コード 1 で落ちる。名乗りを無条件に「利用者が終わらせた」と読むと、この落ち方が灰の
//! 「スリープ ✓」になる。擬似 claude に「`SessionEnd` を名乗らせてから非ゼロで落とす」ことで
//! 同じ形を作る（本物の CLI は起こさない）。
//!
//! 既存の保証（`稼働中のセッションが終了扱いになっていた` の `/exit` の回帰）を弱めない
//! ことも、同じ場所で固定する。見分ける材料は2つ——`--resume` で起こしたか、`SessionEnd`
//! 以外のフックが1件でも届いたか。

#![allow(non_snake_case)]

mod common;

use protocol::{CardId, ClaudeSessionId, SessionStatus};
use session_host_core::{
    session::{Session, SessionManager},
    state::{HookEvent, HookInput},
};
use std::sync::Arc;
use testkit::fake_claude::{CRASH_MARKER, READY_MARKER};

async fn 復旧で起こす(manager: &Arc<SessionManager>) -> Arc<Session> {
    let card_id = CardId::new();
    let in_flight = manager.begin_revive(card_id, None).expect("印が立つこと");
    manager
        .revive(in_flight, &common::work_dir(), None, ClaudeSessionId::new())
        .await
        .expect("起こし直せること")
}

fn 呼び戻しで起こす(manager: &Arc<SessionManager>) -> Arc<Session> {
    manager
        .recall(&common::work_dir(), None, ClaudeSessionId::new())
        .expect("起こせること")
}

fn 新規に起こす(manager: &Arc<SessionManager>) -> Arc<Session> {
    manager.spawn(&common::work_dir()).expect("起こせること")
}

async fn 立ち上がりを待つ(session: &Arc<Session>) -> common::Watcher {
    let mut watcher = common::Watcher::attach(session);
    watcher.wait_for(READY_MARKER).await;
    watcher
}

fn 終わりを名乗らせる(manager: &Arc<SessionManager>, session: &Arc<Session>) {
    manager.handle_hook(
        session,
        &HookInput::new(
            HookEvent::SessionEnd,
            serde_json::json!({ "reason": "other" }),
        ),
    );
}

fn 立ち上がりきらせる(manager: &Arc<SessionManager>, session: &Arc<Session>) {
    manager.handle_hook(
        session,
        &HookInput::new(HookEvent::SessionStart, serde_json::json!({})),
    );
}

async fn 名乗らせてから非ゼロで落とす(
    session: &Arc<Session>,
    watcher: &mut common::Watcher,
) {
    common::send_line(session, "crash 9");
    watcher.wait_for(CRASH_MARKER).await;
}

#[tokio::test]
async fn 復旧で起こした先が立ち上がる前に名乗って落ちたら異常終了で出る() {
    let manager = common::manager();
    let session = 復旧で起こす(&manager).await;
    let mut watcher = 立ち上がりを待つ(&session).await;

    終わりを名乗らせる(&manager, &session);
    名乗らせてから非ゼロで落とす(&session, &mut watcher).await;

    common::wait_for_status(&session, SessionStatus::Ended { ok: false }).await;
}

#[tokio::test]
async fn 呼び戻しで起こした先が立ち上がる前に名乗って落ちても異常終了で出る() {
    let manager = common::manager();
    let session = 呼び戻しで起こす(&manager);
    let mut watcher = 立ち上がりを待つ(&session).await;

    終わりを名乗らせる(&manager, &session);
    名乗らせてから非ゼロで落とす(&session, &mut watcher).await;

    common::wait_for_status(&session, SessionStatus::Ended { ok: false }).await;
}

#[tokio::test]
async fn 復旧で起こした先が立ち上がったあとなら名乗って落ちても正常終了のまま() {
    let manager = common::manager();
    let session = 復旧で起こす(&manager).await;
    let mut watcher = 立ち上がりを待つ(&session).await;

    立ち上がりきらせる(&manager, &session);
    終わりを名乗らせる(&manager, &session);
    名乗らせてから非ゼロで落とす(&session, &mut watcher).await;

    common::wait_for_status(&session, SessionStatus::Ended { ok: true }).await;
}

#[tokio::test]
async fn 復旧で起こした先が立ち上がる前でもダッシュボードから終わらせたなら正常終了() {
    let manager = common::manager();
    let session = 復旧で起こす(&manager).await;
    let _watcher = 立ち上がりを待つ(&session).await;

    終わりを名乗らせる(&manager, &session);
    session.kill();

    common::wait_for_status(&session, SessionStatus::Ended { ok: true }).await;
}

#[tokio::test]
async fn 復旧で起こした先が立ち上がる前でも終了コード0なら正常終了() {
    let manager = common::manager();
    let session = 復旧で起こす(&manager).await;
    let _watcher = 立ち上がりを待つ(&session).await;

    終わりを名乗らせる(&manager, &session);
    common::send_line(&session, "exit");

    common::wait_for_status(&session, SessionStatus::Ended { ok: true }).await;
}

#[tokio::test]
async fn 新規に起こした先は立ち上がる前に名乗って落ちても正常終了のまま() {
    // `--resume` を使わない起動は対象にしない。`/exit` の回帰（`core/tests/hooks_state.rs` の
    // `申告の直後に終わったら正常終了のまま`）が土台の都合で `SessionStart` を撃たずに
    // 同じ形を作っているので、ここを広げるとあちらが落ちる
    let manager = common::manager();
    let session = 新規に起こす(&manager);
    let mut watcher = 立ち上がりを待つ(&session).await;

    終わりを名乗らせる(&manager, &session);
    名乗らせてから非ゼロで落とす(&session, &mut watcher).await;

    common::wait_for_status(&session, SessionStatus::Ended { ok: true }).await;
}

#[tokio::test]
async fn 復旧で起こした先が何も名乗らずに落ちたら今までどおり異常終了() {
    // 名乗りが無ければ、もともと異常終了だった（`/bin/false` での既存の確かめと同じ形）
    let manager = common::manager();
    let session = 復旧で起こす(&manager).await;
    let mut watcher = 立ち上がりを待つ(&session).await;

    名乗らせてから非ゼロで落とす(&session, &mut watcher).await;

    common::wait_for_status(&session, SessionStatus::Ended { ok: false }).await;
}
