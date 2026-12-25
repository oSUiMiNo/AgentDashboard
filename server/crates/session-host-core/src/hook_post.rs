//! フックから起動される `hook-post` サブコマンド（設計§7）。
//!
//! セッションに注入する settings（[`crate::session::hooks_settings`]）は、フックの
//! `command` として **core バイナリ自身**のこのサブコマンドを指定する。専用のスクリプトを
//! 置かないので、配布物は単一バイナリのままで済む。
//!
//! # 守らなければならない2つの作法
//!
//! - **stdout に何も書かない**。UserPromptSubmit / SessionStart 系のフックは「終了コード 0 の
//!   ときの stdout を Claude へのコンテキストとして注入する」仕様のため、`{}` すら返しては
//!   いけない。観測だけが目的のフックは無言で終わるのが正しい
//! - **どんな失敗でも終了コード 0 で終わる**。ダッシュボードが落ちていることが、CLI 側の
//!   動作を妨げてはならない
//!
//! # 例外：`--reply`（答えを返すフック）
//!
//! 権限確認のフック（`PermissionRequest`）だけは、構造化ビューからの答えを Claude Code へ
//! 返すために、**応答を最大 [`REPLY_WAIT`] 待ち、HTTP 200 で本文があれば stdout へそのまま
//! 書く**（操作の強化 設計§2-5）。204・接続断・待ちの上限・読めない応答は、何も書かず終了
//! コード 0 で終わる——**ターミナルのダイアログが残るので、何も返さないのが安全側**である。
//! `--reply` の無い呼び方は、今までどおり stdout に何も書かない。
//!
//! HTTP クライアントは `std::net::TcpStream` の最小実装にしている。宛先は必ず
//! `127.0.0.1` のダッシュボード自身なので、外部クレートを足す理由がない。

use crate::session::hooks_settings::REPLY_HOOK_TIMEOUT_SECS;
use std::{
    io::{Read as _, Write as _},
    net::{TcpStream, ToSocketAddrs as _},
    time::Duration,
};

/// 接続・送信・受信それぞれに許す時間。
///
/// SessionEnd フックだけは Claude Code 側のタイムアウトが 1.5 秒なので、それより短くする。
const TIMEOUT: Duration = Duration::from_millis(1000);

/// `--reply` のとき、応答を待つ上限。フックの `timeout`（[`REPLY_HOOK_TIMEOUT_SECS`]）より
/// 短く、受け口の待ちより長くする。
const REPLY_WAIT: Duration = Duration::from_secs(REPLY_HOOK_TIMEOUT_SECS - 5);

/// stdin のJSONをそのまま POST する。失敗しても黙って戻る。
///
/// `reply` のときだけ、応答の本文があれば stdout へ書く（[`REPLY_WAIT`] まで待つ）。
pub fn run(url: &str, reply: bool) {
    let mut body = String::new();
    if std::io::stdin().read_to_string(&mut body).is_err() {
        return;
    }
    if reply {
        if let Some(text) = post_for_reply(url, &body, REPLY_WAIT) {
            let mut out = std::io::stdout().lock();
            let _ = out.write_all(text.as_bytes());
            let _ = out.flush();
        }
        return;
    }
    // 送れなくても CLI の邪魔をしないのが最優先。理由は握り潰す
    let _ = post(url, &body);
}

/// POST して、**応答の本文**を返す。200 で本文があるときだけ `Some`。
///
/// 204・200 でも本文が空・接続できない・待ちの上限・読めない応答は、どれも `None`
/// （呼び出し側は何も書かずに終わる）。
pub(crate) fn post_for_reply(url: &str, body: &str, wait: Duration) -> Option<String> {
    let response = exchange(url, body, wait).ok()?;
    parse_reply(&response)
}

/// 応答の生バイト列から、200 の本文を取り出す。
pub(crate) fn parse_reply(raw: &[u8]) -> Option<String> {
    let split = raw.windows(4).position(|window| window == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..split]).ok()?;
    let mut lines = head.split("\r\n");
    let status_line = lines.next()?;
    let mut parts = status_line.split_whitespace();
    let _version = parts.next()?;
    if parts.next()? != "200" {
        return None;
    }
    let chunked = lines.any(|line| {
        line.split_once(':').is_some_and(|(name, value)| {
            name.trim().eq_ignore_ascii_case("transfer-encoding")
                && value.trim().eq_ignore_ascii_case("chunked")
        })
    });
    let payload = &raw[split + 4..];
    let bytes = if chunked {
        decode_chunked(payload)?
    } else {
        payload.to_vec()
    };
    let text = String::from_utf8(bytes).ok()?;
    (!text.trim().is_empty()).then_some(text)
}

fn decode_chunked(mut rest: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let line_end = rest.windows(2).position(|window| window == b"\r\n")?;
        let size_text = std::str::from_utf8(&rest[..line_end]).ok()?;
        let size = usize::from_str_radix(size_text.split(';').next()?.trim(), 16).ok()?;
        rest = &rest[line_end + 2..];
        if size == 0 {
            return Some(out);
        }
        if rest.len() < size + 2 {
            return None;
        }
        out.extend_from_slice(&rest[..size]);
        rest = &rest[size + 2..];
    }
}

/// 宛先URLを「接続先」と「パス」に分けたもの。
///
/// ログを引く口（[`crate::logs`]）も同じ形の URL を組むので、**割り方だけを借りる**。
/// [`post`] そのものは流用しない——あちらは「失敗しても黙る」ことと「応答を読み捨てる」
/// ことが契約なので、声を持つ処理を混ぜるとその契約が濁る
pub(crate) struct Target {
    pub(crate) authority: String,
    pub(crate) path: String,
}

pub(crate) fn parse_url(url: &str) -> anyhow::Result<Target> {
    let rest = url
        .strip_prefix("http://")
        .ok_or_else(|| anyhow::anyhow!("http:// で始まるURLのみ扱えます: {url}"))?;
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    if authority.is_empty() {
        anyhow::bail!("接続先がありません: {url}");
    }
    Ok(Target {
        authority: authority.to_string(),
        path: path.to_string(),
    })
}

/// 127.0.0.1 のダッシュボードへ1本 POST する。
///
/// [`crate::model_post`] も同じ宛先・同じ制約（失敗しても黙る）なので共用する。
pub(crate) fn post(url: &str, body: &str) -> anyhow::Result<()> {
    // 応答を読み切ってから終わる。読まずに抜けると、サーバが処理し終える前にこちらの
    // プロセスが消えることがあり、「フックを送ったのに状態が変わらない」という
    // 再現しにくい取りこぼしになる
    exchange(url, body, TIMEOUT)?;
    Ok(())
}

/// POST して、応答を**閉じるまで**読んだ生バイト列を返す。
///
/// `read_wait` は受信1回あたりの待ち。**読み取りの失敗（待ちの上限を含む）は `Err`**
/// ——途中までの応答を本文として採ってはいけない（答えを返すフックが、切れた JSON を
/// Claude Code へ渡さないため）。
fn exchange(url: &str, body: &str, read_wait: Duration) -> anyhow::Result<Vec<u8>> {
    let target = parse_url(url)?;
    let address = target
        .authority
        .to_socket_addrs()?
        .next()
        .ok_or_else(|| anyhow::anyhow!("接続先を解決できません: {}", target.authority))?;

    let mut stream = TcpStream::connect_timeout(&address, TIMEOUT)?;
    stream.set_write_timeout(Some(TIMEOUT))?;
    stream.set_read_timeout(Some(read_wait))?;

    let request = format!(
        "POST {} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        target.path,
        target.authority,
        body.len(),
        body,
    );
    stream.write_all(request.as_bytes())?;
    stream.flush()?;

    let mut response = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => return Ok(response),
            Ok(read) => response.extend_from_slice(&chunk[..read]),
            Err(err) => anyhow::bail!("応答を最後まで読めませんでした: {err}"),
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    #[test]
    fn urlは接続先とパスに分かれる() {
        let target = parse_url("http://127.0.0.1:8787/hook/abc123/PreToolUse").unwrap();
        assert_eq!(target.authority, "127.0.0.1:8787");
        assert_eq!(target.path, "/hook/abc123/PreToolUse");
    }

    #[test]
    fn パスが無いurlはルート扱いになる() {
        let target = parse_url("http://127.0.0.1:8787").unwrap();
        assert_eq!(target.path, "/");
    }

    #[test]
    fn httpsや不正な形式は拒否する() {
        assert!(parse_url("https://127.0.0.1:8787/hook").is_err());
        assert!(parse_url("http:///hook").is_err());
        assert!(parse_url("127.0.0.1:8787/hook").is_err());
    }

    fn 応答(status: &str, headers: &str, body: &str) -> Vec<u8> {
        format!("HTTP/1.1 {status}\r\n{headers}\r\n{body}").into_bytes()
    }

    #[test]
    fn 本文のある200だけが応答として採られる() {
        let body = r#"{"hookSpecificOutput":{"hookEventName":"PermissionRequest"}}"#;
        let raw = 応答(
            "200 OK",
            &format!(
                "content-type: application/json\r\ncontent-length: {}\r\n",
                body.len()
            ),
            body,
        );
        assert_eq!(parse_reply(&raw).as_deref(), Some(body));
    }

    #[test]
    fn 日本語の本文もそのまま取り出す() {
        let body = r#"{"message":"やめて"}"#;
        let raw = 応答(
            "200 OK",
            &format!("Content-Length: {}\r\n", body.len()),
            body,
        );
        assert_eq!(parse_reply(&raw).as_deref(), Some(body));
    }

    #[test]
    fn 本文の無い応答と読めない形は何も採らない() {
        assert_eq!(parse_reply(&応答("204 No Content", "", "")), None);
        assert_eq!(
            parse_reply(&応答("200 OK", "content-length: 0\r\n", "")),
            None
        );
        assert_eq!(parse_reply(&応答("404 Not Found", "", "{}")), None);
        assert_eq!(parse_reply(b"HTTP/1.1 200 OK\r\ncontent-length: 2"), None);
        assert_eq!(parse_reply(b""), None);
    }

    #[test]
    fn チャンク転送の本文も取り出せる() {
        let raw = 応答(
            "200 OK",
            "transfer-encoding: chunked\r\n",
            "5\r\n{\"a\":\r\n3\r\n1}x\r\n0\r\n\r\n",
        );
        assert_eq!(parse_reply(&raw).as_deref(), Some("{\"a\":1}x"));
    }

    fn 一度だけ答える(response: Option<Vec<u8>>) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buffer = [0u8; 8192];
            let _ = stream.read(&mut buffer);
            if let Some(response) = response {
                let _ = stream.write_all(&response);
            }
        });
        format!("http://127.0.0.1:{port}/hook/t/PermissionRequest")
    }

    #[test]
    fn 待って本文を受け取れる() {
        let body = r#"{"ok":true}"#;
        let url = 一度だけ答える(Some(応答(
            "200 OK",
            &format!("content-length: {}\r\n", body.len()),
            body,
        )));
        assert_eq!(
            post_for_reply(&url, "{}", Duration::from_secs(5)).as_deref(),
            Some(body)
        );
    }

    #[test]
    fn 応答を返さずに切られたら何も採らない() {
        let url = 一度だけ答える(None);
        assert_eq!(post_for_reply(&url, "{}", Duration::from_secs(5)), None);
    }

    #[test]
    fn 待ちの上限を過ぎたら何も採らない() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let _keep = std::thread::spawn(move || {
            let (_stream, _) = listener.accept().unwrap();
            std::thread::sleep(Duration::from_secs(2));
        });
        let url = format!("http://127.0.0.1:{port}/x");
        let started = std::time::Instant::now();
        assert_eq!(post_for_reply(&url, "{}", Duration::from_millis(200)), None);
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn 誰も居ない宛先は何も採らない() {
        assert_eq!(
            post_for_reply("http://127.0.0.1:9/x", "{}", Duration::from_millis(200)),
            None
        );
    }
}
