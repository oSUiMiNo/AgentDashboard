//! テスト用のヘルパ群（テスト計画フェーズ1「テストヘルパ実装」）。
//!
//! 本番コードからは参照しない。提供するのは次の2つ。
//!
//! - [`MockHookServer`] … Claude Code のフックスクリプトが叩く先を模したHTTPサーバ。
//!   実機検証で使った受信サーバのテスト版にあたる。受け取った payload を蓄えておき、
//!   テストから「どのイベントが何回、どんな中身で届いたか」を検証できる
//! - `fake-claude` バイナリ … PTY 越しに決められた応答を返す擬似 CLI。本物の claude を
//!   起動せずに PTY のライフサイクル（起動→読み書き→終了）を検証するためのハーネス

pub mod fake_claude;

use axum::{
    Router,
    extract::{Path, State},
    routing::post,
};
use std::{
    io::{Read as _, Write as _},
    net::SocketAddr,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::{net::TcpListener, sync::oneshot, task::JoinHandle};

/// ワークスペースがビルドした実行ファイルの場所を、いま動いているテストバイナリから割り出す。
///
/// `CARGO_BIN_EXE_*` を使わないのには2つ理由がある。
///
/// - あの環境変数はバイナリを定義したパッケージの統合テストにしか渡らないため、
///   別クレートのテストからは使えない
/// - **コンパイル時のパスが焼き込まれる**。本PJTは cargo をコンテナで動かすので、
///   焼き込まれるのはコンテナ内の絶対パス。ホストでテストバイナリを実行する
///   （実CLI統合テスト）と、存在しないパスを指してしまう
///
/// cargo はテストバイナリを `target/<profile>/deps/` に、実行ファイルを
/// `target/<profile>/` に置く。実行時に自分の位置から辿れば、どちらの環境でも当たる。
pub fn binary_path(name: &str) -> PathBuf {
    let mut dir = std::env::current_exe().expect("テストバイナリの場所を取得できること");
    dir.pop(); // 実行ファイル名を落とす
    if dir.ends_with("deps") {
        dir.pop();
    }
    let binary = dir.join(name);
    assert!(
        binary.is_file(),
        "{name} が見つかりません: {}。ワークスペースをビルドしてから実行してください",
        binary.display()
    );
    binary
}

/// 乗り換え済みの印（`session_host_core::version::VERSION_HANDOVER_ENV` と同じ綴り）。
///
/// **testkit から session-host-core は参照しない。** あちらが testkit を dev 依存しているので、
/// 向きを増やしたくない。綴りが食い違わないことは session-host-core 側のテストが見張る
/// （片方を直すともう片方が落ちる）。
pub const VERSION_HANDOVER_ENV: &str = "AGENTDASHBOARD_VERSION_HANDED_OVER";

/// 版の切替が使える構成かの上書き（`session_host_core::version::VERSION_SUPPORTED_ENV` と同じ綴り）。
pub const VERSION_SUPPORTED_ENV: &str = "AGENTDASHBOARD_VERSION_SUPPORTED";

/// 外の道具（エクスプローラ・VSCode）で開く口の起こし口の選び方
/// （`session_host_core::open_in::OPEN_IN_ENV` と同じ綴り）。
pub const OPEN_IN_ENV: &str = "AGENTDASHBOARD_OPEN_IN";

/// ビルド済みの実行ファイルを起こす命令を、**版まわりを無害にした状態で**作る。
///
/// 素の [`std::process::Command`] で起こすと、版の切替がテストへ2つの形で漏れ込む。
///
/// | 漏れ | 何が起きるか |
/// |---|---|
/// | 開発者の実環境のポインタを読む | `state_dir` を書き忘れたテストが1本あれば、**別の版のバイナリが試される**。失敗の形が「テストが落ちる」ではなく「別物を試していた」になるので追えない |
/// | 入れる側が置いた版を保管庫へ控えにいく | 実行ファイル3本ぶん（数十MB）を、起こすたびに使い捨ての置き場所へコピーする |
/// | 外の道具を起こす口が本物のまま | テストが起こした実行ファイルが、押されたら開発者の画面にエクスプローラ・VSCode の窓を出す |
///
/// どれも「起こし方」の問題なので、**経路をここへ集約して既定で塞ぐ**。版の切替
/// そのものを試すテストは、返ってきた命令へ改めて環境変数を上書きする。
pub fn binary_command(name: &str) -> std::process::Command {
    let mut command = std::process::Command::new(binary_path(name));
    defuse(&mut command);
    command
}

/// 起こす命令を無害にする（[`binary_command`] の中身）。
///
/// **切り出してあるのは、塞がっていることをテストで見るため。** `binary_command` は実行ファイルが
/// 建っていないと `binary_path` の assert で落ちるので、そのままでは環境を確かめられない。
pub fn defuse(command: &mut std::process::Command) -> &mut std::process::Command {
    command
        .env(VERSION_HANDOVER_ENV, "1")
        .env(VERSION_SUPPORTED_ENV, "0")
        .env(OPEN_IN_ENV, "off")
}

/// モックサーバが受信した1件のフック。
#[derive(Debug, Clone, PartialEq)]
pub struct ReceivedHook {
    /// URL パスに含まれるセッション毎のトークン（設計§7 の認証）
    pub token: String,
    /// フックイベント名（PreToolUse / Stop など）
    pub event: String,
    /// フックが stdin から受け取ったJSONそのもの。パースできない場合は `Null`
    pub payload: serde_json::Value,
    /// パースできなかった場合に原文を確認するための生ボディ
    pub raw_body: String,
}

#[derive(Clone, Default)]
struct HookState {
    received: Arc<Mutex<Vec<ReceivedHook>>>,
}

/// `POST /hook/{token}/{event}` を受けて内容を記録するだけのテスト用サーバ。
///
/// 127.0.0.1 のポート0で待ち受ける（OSに空きポートを選ばせる）。設計§7 と同じく
/// ループバックにしかバインドしないので、テスト中に外部へ露出することはない。
pub struct MockHookServer {
    addr: SocketAddr,
    state: HookState,
    shutdown: Option<oneshot::Sender<()>>,
    handle: Option<JoinHandle<()>>,
}

impl MockHookServer {
    pub async fn start() -> anyhow::Result<Self> {
        let state = HookState::default();
        let app = Router::new()
            .route("/hook/{token}/{event}", post(receive_hook))
            .with_state(state.clone());

        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let addr = listener.local_addr()?;

        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(async {
                    let _ = shutdown_rx.await;
                })
                .await;
        });

        Ok(Self {
            addr,
            state,
            shutdown: Some(shutdown_tx),
            handle: Some(handle),
        })
    }

    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// セッションに注入する settings へ書き込む形の URL を組み立てる。
    pub fn hook_url(&self, token: &str, event: &str) -> String {
        format!("http://{}/hook/{token}/{event}", self.addr)
    }

    /// これまでに受信したフックを時系列で返す。
    pub fn received(&self) -> Vec<ReceivedHook> {
        self.state
            .received
            .lock()
            .expect("ロックが壊れていない")
            .clone()
    }

    pub fn received_count(&self) -> usize {
        self.state
            .received
            .lock()
            .expect("ロックが壊れていない")
            .len()
    }

    /// サーバを停止する。
    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.handle.take() {
            let _ = handle.await;
        }
    }
}

impl Drop for MockHookServer {
    fn drop(&mut self) {
        // shutdown() を呼ばずに落とされてもタスクを残さない
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.handle.take() {
            handle.abort();
        }
    }
}

async fn receive_hook(
    State(state): State<HookState>,
    Path((token, event)): Path<(String, String)>,
    body: String,
) -> &'static str {
    // テストダブルなので、壊れたJSONが来ても拒否せず記録する。
    // 「何が届いたか」を観測するのが役目で、検証するのはテスト側の責務。
    let payload = serde_json::from_str(&body).unwrap_or(serde_json::Value::Null);
    state
        .received
        .lock()
        .expect("ロックが壊れていない")
        .push(ReceivedHook {
            token,
            event,
            payload,
            raw_body: body,
        });
    ""
}

/// 依存を増やさずに JSON を POST するための最小HTTPクライアント。
///
/// テストからモックサーバや core の受信口を叩くためだけのもの。
pub fn post_json(addr: SocketAddr, path: &str, body: &str) -> anyhow::Result<u16> {
    Ok(request(addr, "POST", path, Some(body), None)?.status)
}

/// 同じく最小の PUT。設定の書き換え（`PUT /api/settings`）の確認に使う。
pub fn put_json(addr: SocketAddr, path: &str, body: &str) -> anyhow::Result<(u16, String)> {
    let response = request(addr, "PUT", path, Some(body), None)?;
    Ok((response.status, response.body))
}

/// 同じく最小の GET。ステータスコードと本文を返す。
pub fn get(addr: SocketAddr, path: &str) -> anyhow::Result<(u16, String)> {
    let response = request(addr, "GET", path, None, None)?;
    Ok((response.status, response.body))
}

/// 1往復ぶんの応答。
pub struct Response {
    pub status: u16,
    pub body: String,
    /// `Set-Cookie` の**先頭の1つ**（`名前=値` の部分だけ）。
    ///
    /// 属性（`HttpOnly` 等）を落として値だけ持つのは、次のリクエストの `Cookie:`
    /// ヘッダへそのまま載せるため。ブラウザの Cookie 管理を真似るのが目的ではない。
    pub cookie: Option<String>,
}

/// 応答を**バイト列のまま**受け取る（`ファイル閲覧で画像とHTMLも表示する` 設計§12-1）。
///
/// # なぜ文字列版と分けるのか
///
/// 画像は UTF-8 として解けない。`read_to_string` はそこで**失敗する**ので、生で返す口を
/// 確かめるテストは1行も書けない。ヘッダを丸ごと返すのは、**付けたヘッダを字で照合する**
/// のがこの口の主眼だからである（CSP の中身が崩れても画面は普通に動く）。
pub struct RawResponse {
    pub status: u16,
    /// 状態行を含むヘッダ部分をそのまま。**小文字化しない**（照合する側が決める）
    pub headers: String,
    /// 本文。チャンク転送で返った応答は**解いたあと**の中身（チャンクの見出しを含まない）
    pub body: Vec<u8>,
    /// 本文が送り手の決めた終わりまで届いたか。
    ///
    /// チャンク転送なら長さ0の終わりの塊を受け取った、`Content-Length` なら長さが一致した、
    /// どちらも無ければ（接続を閉じて終わる形）`true`。流して返す口（`ファイル閲覧の上限を
    /// 設定から変え、大きいものは流し読みする` 設計§5-4）は、途中で打ち切ると終わりの塊を
    /// 送らずに接続を閉じる——**成功の顔をした途中までの本文**を見分けるのがこの欄である。
    pub complete: bool,
}

impl RawResponse {
    /// ヘッダを1つ引く。**名前は大文字小文字を区別しない**（HTTP の決まり）。
    pub fn header(&self, name: &str) -> Option<String> {
        let name = name.to_ascii_lowercase();
        self.headers.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            (key.trim().to_ascii_lowercase() == name).then(|| value.trim().to_string())
        })
    }
}

/// 1往復ぶんを組み立てて送り、**バイト列で**受け取る。
pub fn request_raw(
    addr: SocketAddr,
    method: &str,
    path: &str,
    body: Option<&str>,
    headers: &[(&str, &str)],
) -> anyhow::Result<RawResponse> {
    let mut head = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n");
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    let request = match body {
        Some(body) => format!(
            "{head}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        ),
        None => format!("{head}\r\n"),
    };

    let mut stream = std::net::TcpStream::connect(addr)?;
    stream.write_all(request.as_bytes())?;
    stream.flush()?;

    let mut response: Vec<u8> = Vec::new();
    if let Err(err) = stream.read_to_end(&mut response) {
        // 流して返す口が途中で打ち切ると、送り手は終わりの塊を送らずに接続を閉じる。
        // そのとき読み手には `ConnectionReset` 等で届くことがある。**それまでに受け取った
        // バイトがあれば**そこで読み終えたことにする（途中で切れたかは `complete` が言う）
        let cut = matches!(
            err.kind(),
            std::io::ErrorKind::ConnectionReset
                | std::io::ErrorKind::ConnectionAborted
                | std::io::ErrorKind::BrokenPipe
        );
        if !(cut && !response.is_empty()) {
            return Err(err.into());
        }
    }
    parse_raw_response(&response)
}

/// 本文を**バイト列で**送り、バイト列で受け取る（`入力欄から2MBを超える画像を送れず、英語のエラーが出る`）。
///
/// 画像の口は本文が UTF-8 とは限らず、媒体型も `application/json` ではない。
/// **送り終わる前に答えが返る**（本文の上限で断る）ことがあるので、本文は別のスレッドで
/// 書き、こちらは答えを読む。書く側が `BrokenPipe`・`ConnectionReset` で止まっても失敗にしない。
pub fn request_bytes(
    addr: SocketAddr,
    method: &str,
    path: &str,
    content_type: &str,
    body: &[u8],
    headers: &[(&str, &str)],
) -> anyhow::Result<RawResponse> {
    let mut head = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n");
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str(&format!(
        "Content-Type: {content_type}\r\nContent-Length: {}\r\n\r\n",
        body.len()
    ));

    let mut stream = std::net::TcpStream::connect(addr)?;
    stream.set_read_timeout(Some(std::time::Duration::from_secs(60)))?;
    stream.write_all(head.as_bytes())?;

    let mut writer = stream.try_clone()?;
    let body = body.to_vec();
    let sender = std::thread::spawn(move || -> std::io::Result<()> {
        writer.write_all(&body)?;
        writer.flush()
    });

    let mut response: Vec<u8> = Vec::new();
    if let Err(err) = stream.read_to_end(&mut response) {
        let cut = matches!(
            err.kind(),
            std::io::ErrorKind::ConnectionReset
                | std::io::ErrorKind::ConnectionAborted
                | std::io::ErrorKind::BrokenPipe
        );
        if !(cut && !response.is_empty()) {
            return Err(err.into());
        }
    }

    match sender.join() {
        Err(_) => anyhow::bail!("本文を書くスレッドが落ちました"),
        Ok(Err(err))
            if !matches!(
                err.kind(),
                std::io::ErrorKind::BrokenPipe
                    | std::io::ErrorKind::ConnectionReset
                    | std::io::ErrorKind::ConnectionAborted
            ) =>
        {
            return Err(err.into());
        }
        Ok(_) => {}
    }
    parse_raw_response(&response)
}

/// 受信の箱（`SO_RCVBUF`）を小さく決めてから繋ぎ、読み書きできる素のソケットを返す。
///
/// # なぜ要るのか
///
/// 受け手がわざと読むのを止めている間に、送り手が先へ進める量は「送り手の送信の箱＋受け手の
/// 受信の箱」で決まる。受信の箱は既定では自分で育つ（`tcp_rmem` の最大まで。この PC で
/// 6 MiB）ので、止めている間に送り手がどこまで進むかが機械しだいで大きく揺れる。**接続の
/// 前に**箱の大きさを決めると、その接続では育たなくなり、進める量を「送り手の箱＋この小さい
/// 箱」に抑えられる（接続の後に決めても、窓の大きさは最初の握手で決まっているので効かない）。
/// 流して返す口の打ち切りの試験（`ファイル閲覧の上限を設定から変え、大きいものは流し
/// 読みする` 設計§5-4）が、書き換えた後の窓を送り手に必ず読ませるために使う。
///
/// 返す2つ目は OS が実際に取った箱の大きさ（Linux は頼んだ値の2倍を取り、`rmem_max` で
/// 頭を抑える）。進める量の見積もりには、頼んだ値ではなくこちらを使うこと。
pub async fn connect_with_recv_buffer(
    addr: SocketAddr,
    recv_buffer: u32,
) -> anyhow::Result<(std::net::TcpStream, u32)> {
    let socket = if addr.is_ipv4() {
        tokio::net::TcpSocket::new_v4()?
    } else {
        tokio::net::TcpSocket::new_v6()?
    };
    socket.set_recv_buffer_size(recv_buffer)?;
    let actual = socket.recv_buffer_size()?;
    let stream = socket.connect(addr).await?.into_std()?;
    stream.set_nonblocking(false)?;
    Ok((stream, actual))
}

/// 受け取ったバイト列を、状態・ヘッダ・本文に分ける。
///
/// **チャンク転送を解く**。流して返す口（`ファイル閲覧の上限を設定から変え、大きいものは
/// 流し読みする` 設計§5-4）は `Content-Length` を持たず、チャンク転送で返るためである。
/// 解かずに返すと、本文にチャンクの見出し（16進の長さ＋CRLF）が混ざり、本文の一致を見る
/// 検査が1つも書けない。自分でソケットを開いて途中で止まる試験も、読み終えたバイト列を
/// ここへ通す。
pub fn parse_raw_response(response: &[u8]) -> anyhow::Result<RawResponse> {
    // ヘッダと本文の境目は空行
    let split = response
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or_else(|| anyhow::anyhow!("ヘッダの終わりが見つかりません"))?;
    let headers = String::from_utf8_lossy(&response[..split]).into_owned();
    let rest = &response[split + 4..];

    let status = headers
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| anyhow::anyhow!("HTTPステータス行を読めません: {headers:?}"))?;

    let mut raw = RawResponse {
        status,
        headers,
        body: Vec::new(),
        complete: true,
    };
    let chunked = raw
        .header("transfer-encoding")
        .is_some_and(|value| value.to_ascii_lowercase().contains("chunked"));
    if chunked {
        let (body, complete) = dechunk(rest);
        raw.body = body;
        raw.complete = complete;
    } else {
        raw.body = rest.to_vec();
        if let Some(length) = raw
            .header("content-length")
            .and_then(|value| value.parse::<usize>().ok())
        {
            raw.complete = raw.body.len() == length;
        }
    }
    Ok(raw)
}

/// チャンク転送の本文を解く。返すのは（中身, 終わりの塊まで届いたか）。
///
/// 途中で尽きたら、そこまでの中身と `false` を返す（途中で切れた応答を読むため）。
/// チャンク拡張（`5;name=value`）は読み飛ばす。
fn dechunk(mut rest: &[u8]) -> (Vec<u8>, bool) {
    let mut body = Vec::new();
    loop {
        let Some(line_end) = rest.windows(2).position(|window| window == b"\r\n") else {
            return (body, false);
        };
        let line = String::from_utf8_lossy(&rest[..line_end]);
        let size_text = line.split(';').next().unwrap_or("").trim();
        let Ok(size) = usize::from_str_radix(size_text, 16) else {
            return (body, false);
        };
        rest = &rest[line_end + 2..];
        if size == 0 {
            return (body, true);
        }
        if rest.len() < size {
            body.extend_from_slice(rest);
            return (body, false);
        }
        body.extend_from_slice(&rest[..size]);
        rest = &rest[size..];
        // 中身の後ろの CRLF
        if rest.len() < 2 {
            return (body, false);
        }
        rest = &rest[2..];
    }
}

/// 1往復ぶんを組み立てて送る。**Cookie を運べる**のがこれまでとの違い。
///
/// 認証が入って以降、テストは「ログインして、その入館証で叩く」形になる。
/// ここが Cookie を運べないと、ブラウザの役をするテストが**認証の入った経路を
/// 一度も踏めない**（＝実装を消しても緑になる）。
pub fn request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    body: Option<&str>,
    cookie: Option<&str>,
) -> anyhow::Result<Response> {
    let headers: Vec<(&str, &str)> = cookie.map(|value| ("Cookie", value)).into_iter().collect();
    request_with(addr, method, path, body, &headers)
}

/// 1往復ぶんを組み立てて送る。**任意のヘッダ行を運べる**版。
///
/// 札（`Authorization: Bearer`）と入館証（`Cookie`）を**同時に**載せる検査
/// （CLI設計§5-2「札が通らなければ Cookie へ落ちない」）は、どちらか片方しか
/// 運べない口では踏めない——ヘッダの組み合わせは呼び出し側が決める。
pub fn request_with(
    addr: SocketAddr,
    method: &str,
    path: &str,
    body: Option<&str>,
    headers: &[(&str, &str)],
) -> anyhow::Result<Response> {
    let raw = request_raw(addr, method, path, body, headers)?;
    let RawResponse {
        status,
        headers,
        body,
        ..
    } = raw;
    let body = String::from_utf8_lossy(&body).into_owned();

    let cookie = headers
        .lines()
        .find_map(|line| {
            line.strip_prefix("set-cookie: ")
                .or(line.strip_prefix("Set-Cookie: "))
        })
        .and_then(|value| value.split(';').next())
        .map(str::to_string);

    Ok(Response {
        status,
        body,
        cookie,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_lengthの応答はいまどおり解ける() {
        let raw = parse_raw_response(
            b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Type: text/plain\r\n\r\nhello",
        )
        .unwrap();
        assert_eq!(raw.status, 200);
        assert_eq!(raw.body, b"hello");
        assert!(raw.complete);
        assert_eq!(raw.header("content-type").as_deref(), Some("text/plain"));
    }

    #[test]
    fn content_lengthより短ければ途中で切れたと言う() {
        let raw =
            parse_raw_response(b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhello").unwrap();
        assert_eq!(raw.body, b"hello");
        assert!(!raw.complete);
    }

    #[test]
    fn チャンク転送を解くと中身が継がる() {
        let raw = parse_raw_response(
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n7\r\n, world\r\n0\r\n\r\n",
        )
        .unwrap();
        assert_eq!(raw.body, b"hello, world");
        assert!(raw.complete);
    }

    #[test]
    fn 終わりの塊が無ければ途中までの中身で切れたと言う() {
        let raw = parse_raw_response(
            b"HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n7\r\n, wo",
        )
        .unwrap();
        assert_eq!(raw.body, b"hello, wo");
        assert!(!raw.complete);

        let raw = parse_raw_response(
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n",
        )
        .unwrap();
        assert_eq!(raw.body, b"hello");
        assert!(!raw.complete, "長さ0の塊が来ていない");
    }

    #[test]
    fn チャンク拡張は読み飛ばす() {
        let raw = parse_raw_response(
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5;x=y\r\nhello\r\n0\r\n\r\n",
        )
        .unwrap();
        assert_eq!(raw.body, b"hello");
        assert!(raw.complete);
    }

    #[test]
    fn defuseすると外の道具を起こす口が塞がる() {
        let mut command = std::process::Command::new("x");
        defuse(&mut command);
        let envs: Vec<_> = command.get_envs().collect();
        assert!(
            envs.contains(&(
                std::ffi::OsStr::new(OPEN_IN_ENV),
                Some(std::ffi::OsStr::new("off"))
            )),
            "{envs:?}"
        );
        assert!(envs.contains(&(
            std::ffi::OsStr::new(VERSION_HANDOVER_ENV),
            Some(std::ffi::OsStr::new("1"))
        )));
        assert!(envs.contains(&(
            std::ffi::OsStr::new(VERSION_SUPPORTED_ENV),
            Some(std::ffi::OsStr::new("0"))
        )));
    }
}
