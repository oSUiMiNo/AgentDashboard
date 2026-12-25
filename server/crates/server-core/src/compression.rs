//! 応答の圧縮（確認の台と選択の台の作り直し 設計F）。
//!
//! つなぎ直しのたびに配る一覧と画面のプログラムは大きいので、縮めて返す。もう縮んでいる
//! 形式（画像・音声・動画・書庫）と、流し続ける応答（SSE）は素通しにする。WebSocket は
//! 本文を持たないので当たらない。

use axum::Router;
use tower_http::compression::{
    CompressionLayer, CompressionLevel,
    predicate::{NotForContentType, Predicate, SizeAbove},
};

/// これより小さい応答は縮めない（縮める手間のほうが高くつく）。
const MIN_BYTES: u64 = 1024;

/// ルータの応答を gzip で返せるようにする。速さ寄りの強さにする。
///
/// br は使わない。大きい応答でも1割しか小さくならず、時間は2倍かかる。`/` の候補集めの
/// ように小さいファイルを何百回も読む所では、縮まないまま遅くなる（2026-12-25 に実測）。
pub fn compressed(router: Router) -> Router {
    let worth_it = SizeAbove::new(MIN_BYTES)
        .and(NotForContentType::GRPC)
        .and(NotForContentType::IMAGES)
        .and(NotForContentType::SSE)
        .and(NotForContentType::const_new("video/"))
        .and(NotForContentType::const_new("audio/"))
        .and(NotForContentType::const_new("font/woff"))
        .and(NotForContentType::const_new("application/zip"))
        .and(NotForContentType::const_new("application/gzip"))
        .and(NotForContentType::const_new("application/pdf"));
    router.layer(
        CompressionLayer::new()
            .quality(CompressionLevel::Precise(4))
            .compress_when(worth_it),
    )
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;
    use axum::http::{Uri, header};
    use std::{
        io::{Read as _, Write as _},
        net::{SocketAddr, TcpStream},
    };

    fn ask(addr: SocketAddr, path: &str) -> String {
        let mut stream = TcpStream::connect(addr).expect("繋がること");
        write!(
            stream,
            "GET {path} HTTP/1.1\r\nHost: localhost\r\nAccept-Encoding: gzip\r\nConnection: close\r\n\r\n"
        )
        .expect("送れること");
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).expect("読めること");
        let text = String::from_utf8_lossy(&raw).into_owned();
        let head = text
            .split_once("\r\n\r\n")
            .map_or(text.as_str(), |(head, _)| head);
        head.to_ascii_lowercase()
    }

    #[tokio::test]
    async fn 縮めるのは大きくてまだ縮んでいない応答だけ() {
        let table = [
            ("/json", "application/json", 4096, true),
            ("/svg", "image/svg+xml", 4096, true),
            ("/small", "application/json", 1023, false),
            ("/png", "image/png", 4096, false),
            ("/video", "video/mp4", 4096, false),
            ("/audio", "audio/mpeg", 4096, false),
            ("/woff2", "font/woff2", 4096, false),
            ("/zip", "application/zip", 4096, false),
            ("/sse", "text/event-stream", 4096, false),
        ];
        let router = Router::new().fallback(move |uri: Uri| async move {
            let (_, kind, size, _) = table
                .into_iter()
                .find(|(path, ..)| *path == uri.path())
                .expect("表にある道");
            ([(header::CONTENT_TYPE, kind)], "a".repeat(size))
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("待ち受けられること");
        let addr = listener.local_addr().expect("アドレス");
        let app = compressed(router);
        tokio::spawn(async move {
            axum::serve(listener, app).await.expect("配れること");
        });
        for (path, _, _, expected) in table {
            let head = tokio::task::spawn_blocking(move || ask(addr, path))
                .await
                .expect("終わること");
            assert_eq!(
                head.contains("content-encoding: gzip"),
                expected,
                "{path}: {head}"
            );
        }
    }
}
