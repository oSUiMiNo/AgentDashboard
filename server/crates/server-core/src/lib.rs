//! ダッシュボードサーバ側のロジック（セルフホスト化設計§2-1）。
//!
//! ブラウザとの WebSocket・REST・web アセットの配信を持つ。**PTY には触らない**のが
//! このクレートの存在理由で、PC 側へは境界 trait（[`session_host::SessionHost`]）越しにしか
//! 触れない。境界が守られていることは `crates/core/tests/dependencies.rs` が機械で検査する。
//!
//! ローカルモードでは [`session_host_core`] と同じプロセスに同居し、境界はプロセス内の直結に
//! なる。セルフホストモードでは同じ境界の向こうが A2S 越しのセッションホストに変わる
//! （設計§2-3）。**どちらのモードでもブラウザから見た口は変わらない。**
//!
//! [`session_host_core`]: https://docs.rs/session-host-core

pub mod account;
pub mod auth;
pub mod body_limit;
pub mod branch;
pub mod bus;
pub mod client_logs;
pub mod cluster;
pub mod compression;
pub mod config;
pub mod db;
pub mod embed;
pub mod file_view;
pub mod gateway;
pub mod hosts;
pub mod image_pixels;
pub mod image_upload;
pub mod lan_address;
pub mod lane;
pub mod memo_blobs;
pub mod notices;
pub mod portable;
pub mod project_groups;
pub mod projects;
pub mod refusal;
pub mod registry;
pub mod session_host;
pub mod transcript;
pub mod ws;

use axum::{
    Router,
    extract::DefaultBodyLimit,
    http::{StatusCode, Uri, header},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use std::sync::Arc;

/// ブラウザ向けのルート一式。
///
/// 口は2種類だけ。`/ws` が WebSocket、`/api/*` がスナップショットと履歴の遡り。
/// 残りはすべて同梱した web アセットの配信にまわる。
///
/// フックの受信（`/hook/*`・`/model/*`）は**ここには入らない**。宛先はどちらのモードでも
/// セッションホストの 127.0.0.1 で、セルフホストモードでは別プロセスの別ポートになる
/// （セルフホスト化設計§5-3）。合成するのは両者を束ねる側の仕事。
///
/// # 鍵がかかるのは中身のある口だけ
///
/// web アセット（[`static_handler`]）と認証の口（[`auth::routes`]）は素通しにしてある。
/// 画面そのものを 401 にすると「ログイン画面を出す」手段が無くなるし、認証の要否を
/// 知るのに認証が要るという循環もできる。**中身は返さないが、扉は開ける。**
pub fn routes(state: ws::AppState, auth: Arc<auth::AuthContext>) -> Router {
    // ブラウザで起きたことの受け口（設計§12-3）。**鍵の外側**——内側だと
    // ログイン画面とセットアップ画面のエラーが1件も届かない。材料は先に取り出す
    // （下の `with_state` が `state` を食べるため）
    let client_logs = client_logs::routes(
        Arc::clone(&auth),
        Arc::clone(&state.registry),
        state.client_logs.clone(),
    );
    let image_body_limit = crate::image_upload::cap(&state.file_view) as usize;

    let protected = Router::new()
        .route("/ws", get(ws::ws_handler))
        .route("/api/sessions", get(ws::api_sessions))
        .route("/api/sessions/past", get(ws::api_sessions_past))
        // 並べ替えの保存（並べ替え設計§9-1）。**丸ごと受け取って 0 から詰め直す**
        .route("/api/sessions/order", put(ws::api_sessions_reorder))
        .route(
            "/api/sessions/{card_id}/transcript",
            get(ws::api_transcript),
        )
        .route("/api/sessions/{card_id}/subagents", get(ws::api_subagents))
        .route(
            "/api/sessions/{card_id}/subagents/{node_id}",
            get(ws::api_subagent),
        )
        // 利用者の PC のフォルダとファイル（イシューグループ_2026_0805_0514 設計§10）。
        // **鍵の内側**に置く——中身のある口なので、素通しにしてよい理由が無い
        // 本文の上限は口ごとに書く（`body_limit`）。全体には書かない
        .route(
            "/api/memo-blobs",
            post(memo_blobs::api_put).layer(DefaultBodyLimit::max(image_body_limit)),
        )
        .route("/api/memo-blobs/sweep", post(memo_blobs::api_sweep))
        .route("/api/memo-blobs/{id}", get(memo_blobs::api_get))
        // 本文の上限は口ごとに書く（`body_limit`）。全体には書かない
        .route(
            "/api/hosts/{host}/attachments",
            post(hosts::api_attachment).layer(DefaultBodyLimit::max(image_body_limit)),
        )
        .route(
            "/api/hosts/{host}/attachments/sweep",
            post(hosts::api_attachment_sweep),
        )
        .route("/api/hosts/{host}/dir", get(hosts::api_dir))
        .route("/api/hosts/{host}/dir/search", get(hosts::api_dir_search))
        // サイドバーからの作成・改名・削除（`フォルダとファイルを追加できるようにしてほしい`
        // 設計§5-1・追記 2026-12-01）。**鍵の内側**——中身を変える口なので、
        // 素通しにしてよい理由が無い。**作ると消すは同じ綴り**（方法で分ける）
        .route(
            "/api/hosts/{host}/entry",
            post(hosts::api_create_entry).delete(hosts::api_delete_entry),
        )
        .route(
            "/api/hosts/{host}/entry/rename",
            post(hosts::api_rename_entry),
        )
        .route("/api/hosts/{host}/entry/move", post(hosts::api_move_entry))
        // 本文の上限は口ごとに書く（`body_limit`）。全体には書かない
        .route(
            "/api/hosts/{host}/file",
            get(hosts::api_file)
                .put(hosts::api_write_file)
                .layer(DefaultBodyLimit::max(body_limit::WRITE_BODY_LIMIT)),
        )
        .route("/api/hosts/{host}/logs", get(hosts::api_logs))
        .route("/api/hosts/{host}/resources", get(hosts::api_resources))
        // 追加した PJT 枠（イシューグループ_2026_0805_0514 設計§10）。
        // フォルダの口と同じく**鍵の内側**
        .route(
            "/api/projects",
            get(projects::api_list).post(projects::api_add),
        )
        .route("/api/projects/order", put(projects::api_reorder))
        .route("/api/projects/{id}", delete(projects::api_remove))
        // PJT のグループ。枠と同じく**鍵の内側**
        .route("/api/projects/layout", put(project_groups::api_layout))
        .route(
            "/api/project-groups",
            get(project_groups::api_list).post(project_groups::api_create),
        )
        .route(
            "/api/project-groups/{id}",
            put(project_groups::api_rename).delete(project_groups::api_remove),
        )
        // LAN の別端末から開ける番号（LANアドレス設計§5）。**鍵の内側**——
        // 機械のアドレスは、外から誰でも読めてよいものではない
        .route("/api/lan-address", get(lan_address::api_lan_address))
        // アプリ全体の知らせ（トーストとベル設計§6-1）。**鍵の内側**——
        // 誰の知らせかで中身が変わるので、素通しにしてよい理由が無い
        .route(
            "/api/notices",
            get(notices::api_list).delete(notices::api_clear),
        )
        .route("/api/notices/read", post(notices::api_read))
        .route("/api/notices/{id}", delete(notices::api_remove))
        .with_state(state);

    guard(protected, Arc::clone(&auth))
        .merge(auth::routes(auth))
        .merge(client_logs)
        .fallback(get(static_handler))
}

/// 鍵をかける（設計§8-6）。
///
/// enforcement の要求は「漏れなく総当たり」なので、**通す口を1つの関数の向こうへ集める**。
/// ルータごとに middleware を書き並べると、新しい口を足したときに付け忘れる。
pub fn guard(router: Router, auth: Arc<auth::AuthContext>) -> Router {
    router.layer(axum::middleware::from_fn_with_state(
        auth,
        auth::require_identity,
    ))
}

/// 同梱した web アセットを配信する。
///
/// 見つからないパスのうち、画面の部品の置き場（`assets/` の下と、根の直下のファイル）に
/// 当たるものは本当に無いので 404 にする（欠けた JS の代わりに HTML を返すと、原因の分からない
/// 実行時エラーになる）。それ以外は SPA のルーティング（`/s/<id>` ・`/p/<host>/<符号化したパス>` など）
/// とみなして `index.html` を返す。PJT のパスは丸ごと1つの区切りに入るので、`.claude` のように
/// 点を含んでいても画面の道である。
pub async fn static_handler(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };

    if let Some(data) = embed::get(path) {
        return (
            [
                (header::CONTENT_TYPE, embed::content_type(path)),
                (header::CACHE_CONTROL, cache_control(path)),
            ],
            data,
        )
            .into_response();
    }

    if !is_asset_request(path)
        && let Some(data) = embed::get("index.html")
    {
        return (
            [
                (header::CONTENT_TYPE, embed::content_type("index.html")),
                (header::CACHE_CONTROL, cache_control("index.html")),
            ],
            data,
        )
            .into_response();
    }

    (StatusCode::NOT_FOUND, format!("見つかりません: /{path}")).into_response()
}

/// `assets/` の下は名前に中身の印が付くので長く控えてよい。それ以外（画面の本体など）は
/// 版が変わると中身が変わるので、使う前に毎回確かめさせる。
fn cache_control(path: &str) -> &'static str {
    if path.starts_with("assets/") {
        "private, max-age=31536000, immutable"
    } else {
        "no-cache"
    }
}

fn is_asset_request(path: &str) -> bool {
    path.starts_with("assets/") || (!path.contains('/') && path.contains('.'))
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    #[test]
    fn 画面の部品の置き場だけがファイルの取り寄せになる() {
        let 表: &[(&str, bool)] = &[
            ("assets/index-abc.js", true),
            ("assets/x.js", true),
            ("assets/sub/dir/font.woff2", true),
            ("favicon.svg", true),
            ("index.html", true),
            ("p/local/%2Fhome%2Fx%2F.claude", false),
            ("p/local/%2Fhome%2Fx%2Fmy.site%2Fapp", false),
            ("p/local/.claude", false),
            ("harness", false),
            ("s/abc", false),
            ("s/a.b", false),
            ("settings", false),
            ("", false),
        ];
        for (path, expected) in 表 {
            assert_eq!(is_asset_request(path), *expected, "path = {path:?}");
        }
    }

    #[tokio::test]
    async fn 中身の印が付いた部品は長く控え画面の本体は毎回確かめる() {
        for path in embed::list() {
            let response = static_handler(format!("/{path}").parse().unwrap()).await;
            let expected = if path.starts_with("assets/") {
                "private, max-age=31536000, immutable"
            } else {
                "no-cache"
            };
            assert_eq!(
                response.headers().get(header::CACHE_CONTROL).unwrap(),
                expected,
                "{path}"
            );
        }
        if embed::get("index.html").is_some() {
            let response = static_handler("/s/abc".parse().unwrap()).await;
            assert_eq!(
                response.headers().get(header::CACHE_CONTROL).unwrap(),
                "no-cache"
            );
        }
        let missing = static_handler("/assets/no-such-file.js".parse().unwrap()).await;
        assert!(missing.headers().get(header::CACHE_CONTROL).is_none());
    }

    #[tokio::test]
    async fn 点を含む画面の道は画面の本体になる() {
        let response = static_handler("/p/local/%2Fhome%2Fx%2F.claude".parse().unwrap()).await;
        let embedded = embed::get("index.html").is_some();
        assert_eq!(response.status() == StatusCode::OK, embedded);
        if embedded {
            let content_type = response.headers().get(header::CONTENT_TYPE).unwrap();
            assert_eq!(content_type, embed::content_type("index.html"));
        }
    }

    #[tokio::test]
    async fn 同梱に無い画面の部品は見つかりませんになる() {
        let response = static_handler("/assets/no-such-file.js".parse().unwrap()).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let response = static_handler("/no-such-file.js".parse().unwrap()).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
}
