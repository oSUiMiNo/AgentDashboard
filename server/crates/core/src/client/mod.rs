//! ダッシュボードを外から叩く側（CLI のクライアント層。CLI設計§1）。
//!
//! CLI は**ブラウザと同じ席に座る**——読むのは既にある REST、操作するのは既にある
//! WebSocket で、サーバ側に新しい口を1つも作らない（CLI設計§1-1）。このモジュールは
//! その「席」の実装で、接続先の解決（§4）・HTTP の1往復（§6）・出力の整形（§10）を持つ。
//!
//! # なぜサーバ側でも PC 側でもなくここか
//!
//! CLI はどちらでもなく、**外から叩く側**だから（CLI設計§2-1）。`settings_api.rs` と
//! `versions_api.rs` が同じ理屈でこの crate に居る。

pub mod answer;
pub mod http;
pub mod keys;
pub mod open_in;
pub mod output;
pub mod render;
pub mod wait;
pub mod ws;

use std::fmt;

/// 接続先の環境変数。`--server` と同じ意味で、引数が勝つ（CLI設計§4-1）。
///
/// **`AGENTDASHBOARD_` で始めない。** その接頭辞は `scripts/cargo` が丸ごと箱へ転送する
/// ので、開発者が手元で export した値がテストにも製品の経路にも混ざる（CLI設計§5-4 が
/// 札（`ADASH_TOKEN`）に対して名指ししている罠と同じ）。
pub const SERVER_ENV: &str = "ADASH_SERVER";

/// 札（ペアリングトークン）の環境変数。`--token` と同じ意味で、引数が勝つ（CLI設計§5-4）。
///
/// [`SERVER_ENV`] と同じ理由で **`AGENTDASHBOARD_` で始めない**。ファイルへは保存しない
/// ——秘密の置き場所を増やさないのが既定で、保存したい人は自分の rcfile に書く。
pub const TOKEN_ENV: &str = "ADASH_TOKEN";

/// 接続先（CLI設計§4）。
///
/// `resolve` で作る。WebSocket の URL は HTTP の URL から**導く**（§4-2）——別々に
/// 指定させると、片方だけ直したときに「読めるのに操作できない」という切り分けの
/// 難しい状態になる。
#[derive(Clone, PartialEq, Eq)]
pub struct Target {
    /// TLS で話すか（`https://` なら真）
    tls: bool,
    host: String,
    port: u16,
    /// 前段がパスの下へ載せている場合の接頭辞。無ければ空。末尾に `/` は持たない
    prefix: String,
    /// 札（CLI設計§5-4）。あれば HTTP と WS の両方が `Authorization: Bearer` を添える
    token: Option<String>,
}

/// `Debug` を手で書くのは**札の平文を写さない**ため。`{:?}` はエラーメッセージや
/// ログへそのまま流れうるので、derive のままだと秘密が紛れ込む経路になる。
impl fmt::Debug for Target {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Target")
            .field("tls", &self.tls)
            .field("host", &self.host)
            .field("port", &self.port)
            .field("prefix", &self.prefix)
            .field("token", &self.token.as_ref().map(|_| "＜伏せ字＞"))
            .finish()
    }
}

impl Target {
    /// 接続先を決める（CLI設計§4-1）。優先は **引数 > 環境変数 > config.toml の port**。
    ///
    /// `--server`（または環境変数）があるときは `load_port` を**呼ばない**——設定ファイルが
    /// 壊れていても外のサーバは叩けるべきなので、読みに行かないことが仕様になっている。
    pub fn resolve(
        arg: Option<&str>,
        env: Option<&str>,
        load_port: impl FnOnce() -> Result<u16, String>,
    ) -> Result<Self, ClientError> {
        match arg.or(env) {
            Some(url) => Self::from_url(url),
            None => {
                let port = load_port().map_err(ClientError::Config)?;
                Ok(Self {
                    tls: false,
                    host: "127.0.0.1".to_string(),
                    port,
                    prefix: String::new(),
                    token: None,
                })
            }
        }
    }

    /// ポートを省いたときの約束事（https は 443・http は 80）。
    fn default_port(tls: bool) -> u16 {
        if tls { 443 } else { 80 }
    }

    fn parse_port(text: &str) -> Result<u16, ClientError> {
        text.parse::<u16>()
            .map_err(|_| ClientError::BadUrl(format!("`{text}` をポート番号として読めません")))
    }

    /// `http://…` / `https://…` を読む。それ以外の形は引数の誤りとして断る。
    pub fn from_url(url: &str) -> Result<Self, ClientError> {
        let (tls, rest) = if let Some(rest) = url.strip_prefix("https://") {
            (true, rest)
        } else if let Some(rest) = url.strip_prefix("http://") {
            (false, rest)
        } else {
            return Err(ClientError::BadUrl(format!(
                "`{url}` を接続先として読めません。`http://…` か `https://…` で指定してください"
            )));
        };
        let (authority, path) = match rest.find('/') {
            Some(at) => (&rest[..at], &rest[at..]),
            None => (rest, ""),
        };
        if authority.is_empty() {
            return Err(ClientError::BadUrl(format!(
                "`{url}` にホスト名がありません"
            )));
        }
        // IPv6 の直書きは `[::1]:8787` の形で来る（**括弧の中にコロンが居る**）ので、
        // 括弧を先に剥がしてからポートを見る。素朴に最後のコロンで割ると
        // `http://::1` を「ホスト `::` のポート 1」と読んで、別の相手へ黙って繋ぎに行く
        let (host, port) = if let Some(rest) = authority.strip_prefix('[') {
            let (inside, after) = rest.split_once(']').ok_or_else(|| {
                ClientError::BadUrl(format!("`{authority}` の `[` が閉じていません"))
            })?;
            let port = match after {
                "" => Self::default_port(tls),
                rest => Self::parse_port(rest.strip_prefix(':').ok_or_else(|| {
                    ClientError::BadUrl(format!("`{authority}` の `]` の後ろを読めません"))
                })?)?,
            };
            (inside.to_string(), port)
        } else if authority.matches(':').count() > 1 {
            // 括弧の無い IPv6（`http://::1`）。**ポートの付けようが無い**ので、
            // 曖昧なまま繋がずに書き方を案内する
            return Err(ClientError::BadUrl(format!(
                "`{authority}` は IPv6 の書き方が足りません。`[::1]:8787` のように角括弧で囲んでください"
            )));
        } else {
            match authority.rsplit_once(':') {
                Some((host, port_text)) => (host.to_string(), Self::parse_port(port_text)?),
                // ポートを省いたら、その約束事のとおりへ（https は 443・http は 80）
                None => (authority.to_string(), Self::default_port(tls)),
            }
        };
        // 末尾の `/` は畳む。畳まないと `/ws` を足したときにパスが二重になる（§4-2）
        let prefix = path.trim_end_matches('/').to_string();
        Ok(Self {
            tls,
            host,
            port,
            prefix,
            token: None,
        })
    }

    /// 札を被せる（CLI設計§5-4）。接続先の決まり方（`resolve`）とは独立に、
    /// 引数 > 環境変数 の優先を呼び出し側で済ませてから渡す。
    pub fn with_token(mut self, token: Option<String>) -> Self {
        self.token = token;
        self
    }

    /// 持っている札。HTTP（[`http`]）と WS（[`ws`]）がヘッダに添えるときだけ読む
    pub fn token(&self) -> Option<&str> {
        self.token.as_deref()
    }

    pub fn tls(&self) -> bool {
        self.tls
    }

    pub fn host(&self) -> &str {
        &self.host
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// `Host` ヘッダに入れる形。既定のポート（443 / 80）は書かない。
    /// **IPv6 は角括弧で囲み直す**——`::1:8787` ではポートと区別が付かない
    pub fn authority(&self) -> String {
        let host = if self.host.contains(':') {
            format!("[{}]", self.host)
        } else {
            self.host.clone()
        };
        if self.port == Self::default_port(self.tls) {
            host
        } else {
            format!("{host}:{}", self.port)
        }
    }

    /// 表示用の HTTP の URL（エラーメッセージで「相手」を名指しするのに使う）
    pub fn http_url(&self) -> String {
        let scheme = if self.tls { "https" } else { "http" };
        format!("{scheme}://{}{}", self.authority(), self.prefix)
    }

    /// WebSocket の URL。HTTP の URL から導く（CLI設計§4-2）
    pub fn ws_url(&self) -> String {
        let scheme = if self.tls { "wss" } else { "ws" };
        format!("{scheme}://{}{}/ws", self.authority(), self.prefix)
    }

    /// リクエスト行に書くパス（前段の接頭辞を被せる）。`path` は `/` で始まること
    pub fn request_path(&self, path: &str) -> String {
        format!("{}{path}", self.prefix)
    }
}

/// クライアント層の失敗（CLI設計§6-4・§10-3）。
///
/// **1（断られた）と 3（時間切れ）を分けるのが要点**——同じにすると、エージェントが
/// 「確かめられなかっただけ」の操作を送り直してよいのか判断できず、二重に指示を送る
/// 経路ができる。
#[derive(Debug)]
pub enum ClientError {
    /// `--server` の形が読めない（引数の誤り。clap の 2 と同じ扱い）
    BadUrl(String),
    /// 設定ファイルを読めなかった（`--server` 無しのときだけ起きる）
    Config(String),
    /// サーバに断られた（見つからない・権限・不正な値）。**送り直しても同じ**
    Refused { status: u16, message: String },
    /// 時間切れ。**投げたが確かめられなかった**——送り直す前に状態を見ること
    ///
    /// `note` は時間切れの後に添える一言（例：裏ではまだ続いている可能性と、確かめ方）。
    Timeout {
        what: String,
        secs: u64,
        note: Option<String>,
    },
    /// 相手が居ない（繋げない）
    Unreachable { target: String, detail: String },
    /// サーバは動いているが記録（DB）が応じていない（503）
    Unavailable { message: String },
}

impl ClientError {
    /// 終了コードへの写像（CLI設計§10-3 の表そのもの）。
    pub fn exit_code(&self) -> i32 {
        match self {
            // 断られた＝中身を直す。送り直さない
            Self::Refused { .. } | Self::Config(_) => 1,
            // 引数の誤り。clap が自分で断るときの既定（2）に揃える
            Self::BadUrl(_) => 2,
            // 時間切れ＝確かめられなかった。送り直す前に状態を見る
            Self::Timeout { .. } => 3,
            // 繋げない・DB が応じない＝待って再試行
            Self::Unreachable { .. } | Self::Unavailable { .. } => 4,
        }
    }

    /// 状態コードを**次の一手が分かる言い方**へ直す（CLI設計§6-4）。
    ///
    /// 403 と 404 へ**こちらから言い添える言葉は1つ**——言い分けると、ID を総当たりして
    /// 「存在する」ことだけを調べられる。ただし**サーバが本文で理由を言っているなら
    /// そのまま通す**：総当たりへの防御はサーバ側の約束（他人のものと知らないものへ
    /// 同じ本文を返す）が担っており、こちらが上書きすると版や設定の 403 の
    /// 「なぜ駄目か」（例：127.0.0.1 からだけ変更できます）まで消えてしまう。
    pub fn from_status(status: u16, body: String) -> Self {
        match status {
            401 => Self::Refused {
                status,
                message: "札が要ります（`--token` か環境変数 ADASH_TOKEN）。渡しているのに断られるなら、失効しているかもしれません".to_string(),
            },
            403 | 404 => {
                let reason = body.trim();
                Self::Refused {
                    status,
                    message: if reason.is_empty() {
                        "見つかりません。ID やパスを確かめてください".to_string()
                    } else {
                        reason.to_string()
                    },
                }
            }
            503 => Self::Unavailable {
                message: "いま記録を読めません。サーバは動いていますが、記録の置き場所（DB）が応じていません。少し待ってからやり直してください".to_string(),
            },
            other => Self::Refused {
                status: other,
                message: if body.trim().is_empty() {
                    format!("ダッシュボードが {other} を返しました")
                } else {
                    format!("ダッシュボードが {other} を返しました：{}", body.trim())
                },
            },
        }
    }
}

impl fmt::Display for ClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BadUrl(message) | Self::Config(message) => write!(f, "{message}"),
            Self::Refused { message, .. } | Self::Unavailable { message } => {
                write!(f, "{message}")
            }
            Self::Timeout { what, secs, note } => {
                write!(f, "{what}が {secs} 秒以内に終わりませんでした")?;
                match note {
                    Some(note) => write!(f, "。{note}"),
                    None => Ok(()),
                }
            }
            Self::Unreachable { target, detail } => {
                write!(
                    f,
                    "相手が居ません（{target}）。ダッシュボードは起きていますか（{detail}）"
                )
            }
        }
    }
}

impl std::error::Error for ClientError {}

// ---------------------------------------------------------------------------
// 読む系の取得（CLI設計§3-2 の表の左側を、そのまま関数にしたもの）
//
// どれも「REST を1回叩いて、型と生の本文の両方を返す」だけ。生も返すのは
// `--json` がサーバの応答をそのまま出す約束（CLI設計§10-2）のため。
// 統合テスト（tests/cli_client.rs）はこの層を直に呼ぶ。
// ---------------------------------------------------------------------------

use protocol::SessionMeta;

/// `GET /api/sessions`（一覧）。
pub async fn sessions(target: &Target) -> Result<(Vec<SessionMeta>, String), ClientError> {
    http::fetch_as(target, "/api/sessions").await
}

/// 一覧から前方一致で1件に絞る（`session show`）。
///
/// 返す生の JSON は**配列の該当要素を生から切り出したもの**——`SessionMeta` を経由して
/// 作り直すと、サーバだけが知っているフィールドが黙って落ちる。
pub async fn session_show(
    target: &Target,
    prefix: &str,
) -> Result<(SessionMeta, String), ClientError> {
    let raw = http::fetch_ok(target, "/api/sessions").await?;
    // **要素は生のまま持つ**（`RawValue`）。`Value` を経由すると鍵が辞書順へ並び替わり、
    // 整形も変わるので、「サーバの応答をそのまま出す」（§10-2）が破れる
    let elements: Vec<Box<serde_json::value::RawValue>> =
        serde_json::from_str(&raw).map_err(|err| ClientError::Refused {
            status: 200,
            message: format!("一覧の形を読めません（{err}）"),
        })?;
    /// 一覧から目当ての1件を選ぶためだけの読み方（全部を解釈しない）。
    #[derive(serde::Deserialize)]
    struct 見出し {
        card_id: String,
    }
    let ids: Vec<String> = elements
        .iter()
        .map(|element| {
            serde_json::from_str::<見出し>(element.get())
                .map(|head| head.card_id)
                .unwrap_or_default()
        })
        .collect();
    let id = resolve_card(prefix, &ids)?;
    let at = ids
        .iter()
        .position(|candidate| candidate == &id)
        .expect("解決した ID は一覧から選んだものなので必ず居る");
    let element = elements[at].get();
    let meta: SessionMeta = serde_json::from_str(element).map_err(|err| ClientError::Refused {
        status: 200,
        message: format!("カードの形を読めません（{err}）"),
    })?;
    Ok((meta, element.to_string()))
}

/// `GET /api/sessions/{card}/transcript`（履歴。`--before` で遡る）。
pub async fn transcript(
    target: &Target,
    prefix: &str,
    before: Option<&str>,
    limit: Option<usize>,
) -> Result<(server_core::registry::TranscriptPage, String), ClientError> {
    // ID は前方一致で受けるので、まず一覧から解決する（1往復増えるが、
    // 打ち間違いへ「見つかりません」を返せる場所がここしか無い）
    let (list, _) = sessions(target).await?;
    let ids: Vec<String> = list.iter().map(|meta| meta.card_id.to_string()).collect();
    let id = resolve_card(prefix, &ids)?;
    let mut path = format!("/api/sessions/{id}/transcript");
    let mut query = Vec::new();
    if let Some(before) = before {
        query.push(format!("before={}", http::percent_encode(before)));
    }
    if let Some(limit) = limit {
        query.push(format!("limit={limit}"));
    }
    if !query.is_empty() {
        path = format!("{path}?{}", query.join("&"));
    }
    http::fetch_as(target, &path).await
}

pub async fn compactions(
    target: &Target,
    prefix: &str,
) -> Result<(session_host_core::compactions::CompactionCounts, String), ClientError> {
    let (list, _) = sessions(target).await?;
    let ids: Vec<String> = list.iter().map(|meta| meta.card_id.to_string()).collect();
    let id = resolve_card(prefix, &ids)?;
    http::fetch_as(target, &format!("/api/sessions/{id}/compactions")).await
}

/// `GET /api/projects`（PJT 枠の一覧）。
pub async fn projects(
    target: &Target,
) -> Result<(Vec<protocol::ws::ProjectView>, String), ClientError> {
    http::fetch_as(target, "/api/projects").await
}

/// `GET /api/hosts/{host}/dir`（フォルダを覗く。path 省略＝ホーム）。
pub async fn host_dir(
    target: &Target,
    host: &str,
    path: Option<&str>,
) -> Result<(protocol::fs::DirListing, String), ClientError> {
    let mut url = format!("/api/hosts/{}/dir", http::percent_encode(host));
    if let Some(path) = path {
        url = format!("{url}?path={}", http::percent_encode(path));
    }
    http::fetch_as(target, &url).await
}

/// `GET /api/hosts/{host}/dir/search`（ホームの下のフォルダを名前で探す）。
pub async fn host_dir_search(
    target: &Target,
    host: &str,
    query: &str,
) -> Result<(protocol::fs::FolderSearchResult, String), ClientError> {
    let url = format!(
        "/api/hosts/{}/dir/search?q={}",
        http::percent_encode(host),
        http::percent_encode(query)
    );
    http::fetch_as(target, &url).await
}

/// `GET /api/hosts/{host}/resources`（その PC の資源と、いま何枚起こし直せるか）。
///
/// **「全て復旧」を押す前に画面が聞くのと同じ口**（起こし直し設計§18-4）。
pub async fn host_resources(
    target: &Target,
    host: &str,
) -> Result<(protocol::HostResources, String), ClientError> {
    let url = format!("/api/hosts/{}/resources", http::percent_encode(host));
    http::fetch_as(target, &url).await
}

/// `GET /api/hosts/{host}/compact`（縮小の様子）。
pub async fn compact_status(
    target: &Target,
    host: &str,
) -> Result<(serde_json::Value, String), ClientError> {
    let url = format!("/api/hosts/{}/compact", http::percent_encode(host));
    http::fetch_as(target, &url).await
}

/// `POST /api/hosts/{host}/compact`（いま縮める）。
///
/// **断り方は [`refuse_if_alive`] が持つ**（`version restart` と同じ文面）。ここで先に
/// 断るのは、サーバまで行かずに手元で止めるため——撃つ前に止まるほうが安全側である。
pub async fn compact_run(target: &Target, host: &str, force: bool) -> Result<String, ClientError> {
    refuse_if_alive(target, force).await?;
    let url = format!("/api/hosts/{}/compact", http::percent_encode(host));
    let body = serde_json::json!({ "force": force }).to_string();
    write_ok(target, "POST", &url, Some(http::Payload::json(body))).await
}

/// `POST /api/hosts/{host}/compact/pause`（自動を止める）。
pub async fn compact_pause(
    target: &Target,
    host: &str,
    until: &str,
) -> Result<String, ClientError> {
    let url = format!("/api/hosts/{}/compact/pause", http::percent_encode(host));
    let body = serde_json::json!({ "until": until }).to_string();
    write_ok(target, "POST", &url, Some(http::Payload::json(body))).await
}

/// `GET /api/hosts/{host}/file`（ファイルを読む）。
pub async fn host_file(
    target: &Target,
    host: &str,
    path: &str,
) -> Result<(protocol::fs::FileContent, String), ClientError> {
    let url = format!(
        "/api/hosts/{}/file?path={}",
        http::percent_encode(host),
        http::percent_encode(path)
    );
    http::fetch_as(target, &url).await
}

/// `GET /api/hosts/{host}/file?path=…&as=range&offset=…[&length=…][&align=line]`
/// （`ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§8-1）。
///
/// **画面の窓で読む面と同じ口**を叩く。長さの切り詰めと上限の判定はサーバ（と PC）の仕事で、
/// ここでは数を運ぶだけ。続きは答えの `end` から頼めば、継ぎ目に欠けも重なりも出ない。
pub async fn host_file_range(
    target: &Target,
    host: &str,
    path: &str,
    offset: u64,
    length: Option<u64>,
    line: bool,
) -> Result<(protocol::fs::FileChunk, String), ClientError> {
    let mut url = format!(
        "/api/hosts/{}/file?path={}&as=range&offset={offset}",
        http::percent_encode(host),
        http::percent_encode(path)
    );
    if let Some(length) = length {
        url.push_str(&format!("&length={length}"));
    }
    if line {
        url.push_str("&align=line");
    }
    http::fetch_as(target, &url).await
}

/// `PUT /api/hosts/{host}/file?path=…&stamp=…`
/// （`ファイルビュアにエディタ機能を追加` 設計§2-2）。
///
/// **印は問い合わせ引数で渡す。** 本文はファイルの中身そのものなので混ぜられない。
/// 印は `host file --json` の `stamp` をそのまま持ってくる。**空では断られる。**
pub async fn host_write(
    target: &Target,
    host: &str,
    path: &str,
    stamp: &str,
    text: Vec<u8>,
) -> Result<(protocol::fs::WrittenFile, String), ClientError> {
    let url = format!(
        "/api/hosts/{}/file?path={}&stamp={}",
        http::percent_encode(host),
        http::percent_encode(path),
        http::percent_encode(stamp)
    );
    let (status, body) = http::request(
        target,
        "PUT",
        &url,
        Some(http::Payload::bytes("text/plain; charset=utf-8", text)),
    )
    .await?;
    if !(200..300).contains(&status) {
        return Err(ClientError::from_status(status, body));
    }
    let typed = serde_json::from_str(&body).map_err(|err| ClientError::Refused {
        status,
        message: format!("応答の形を読めません（{err}）。相手は本当にダッシュボードですか"),
    })?;
    Ok((typed, body))
}

/// `GET /api/hosts/{host}/file?path=…&as=raw`（`ファイル閲覧で画像とHTMLも表示する` 設計§9）。
///
/// **画面が `<img>` と `<iframe>` の宛先にしているのと同じ口**を叩く。口を分けると、
/// 画面で見えているものと CLI が取るものが食い違いうる。
pub async fn host_file_raw(
    target: &Target,
    host: &str,
    path: &str,
) -> Result<Vec<u8>, ClientError> {
    let url = format!(
        "/api/hosts/{}/file?path={}&as=raw",
        http::percent_encode(host),
        http::percent_encode(path)
    );
    http::fetch_bytes(target, &url).await
}

/// `POST /api/hosts/{host}/attachments/sweep`（メモ設計§10-2）。
///
/// **画面の同意ダイアログと同じ口を叩く。** 台帳（`cli_surface.toml`）が、画面に
/// できることは CLI でもできることを求めている。
///
/// **既定は下見**（`apply = false`）。消すほうを既定にすると、確かめるつもりで
/// 叩いた口が消してしまう。
pub async fn sweep_attachments(
    target: &Target,
    host: &str,
    apply: bool,
) -> Result<(protocol::AttachmentSweep, String), ClientError> {
    let path = format!(
        "/api/hosts/{}/attachments/sweep?apply={apply}",
        http::percent_encode(host),
    );
    let raw = write_ok(target, "POST", &path, None).await?;
    let swept: protocol::AttachmentSweep =
        serde_json::from_str(&raw).map_err(|err| ClientError::BadUrl(err.to_string()))?;
    Ok((swept, raw))
}

/// `POST /api/hosts/{host}/attachments`（`メッセージに画像を添付できるようにする` 設計§3）。
///
/// **画面の「＋」と同じ口を叩く。** 台帳（`cli_surface.toml`）が、画面にできることは
/// CLI でもできることを求めている。
pub async fn attach(
    target: &Target,
    host: &str,
    prefix: &str,
    file: &std::path::Path,
) -> Result<Outcome, ClientError> {
    let card = resolve_card_id(target, prefix).await?;
    let shown = file.display().to_string();

    // **媒体型は拡張子から決める。** 中身から推測すると、外したときに嘘の拡張子で置く。
    //
    // **門は種別で見る**（`ファイルの中身に掛けた隔離を、script の1段だけ解く` 設計§5-2）。
    // `media_type_of` は表に無いものにも `text/plain` を返すようになったので、**あれを
    // 門にすると `.md` や `.txt` が添付として PC へ書き込めるようになる**——ここは読む口
    // ではなく**書く口**なので、素通しにすると被害の向きが変わる。
    //
    // 種別で見ると、断り文が名指ししている顔ぶれと実装が**初めて一致する**。以前は
    // `svg` が `media_type_of` を通ってしまい、文言と食い違っていた
    if protocol::fs::kind_of(&shown) != protocol::fs::FileKind::Image {
        return Err(ClientError::BadUrl(format!(
            "{shown} は添付として送れる種別ではありません（png / jpg / jpeg / gif / webp）"
        )));
    }
    let media_type = protocol::fs::media_type_of(&shown);

    let data = std::fs::read(file)
        .map_err(|err| ClientError::BadUrl(format!("{shown} を読めません: {err}")))?;

    let path = format!(
        "/api/hosts/{}/attachments?card={}",
        http::percent_encode(host),
        http::percent_encode(&card.0.to_string())
    );
    let raw = write_ok(
        target,
        "POST",
        &path,
        Some(http::Payload::bytes(media_type, data)),
    )
    .await?;
    let written: protocol::fs::WrittenBlob = serde_json::from_str(&raw)
        .map_err(|err| ClientError::BadUrl(format!("答えを読めません: {err}")))?;
    let human = format!("{} （{} バイト）", written.path, written.bytes);
    Ok(Outcome { raw, human })
}

/// `GET /api/settings`。**解釈しない**（CLI設計§12-1）ので生の本文だけを返す。
pub async fn settings_raw(target: &Target) -> Result<String, ClientError> {
    http::fetch_ok(target, "/api/settings").await
}

/// `GET /api/lan-address`（LAN の別端末から開ける番号。LANアドレス設計§6）。
pub async fn lan_address(
    target: &Target,
) -> Result<(server_core::lan_address::LanAddressView, String), ClientError> {
    http::fetch_as(target, "/api/lan-address").await
}

/// `GET /api/versions`（版の一覧）。
pub async fn versions(
    target: &Target,
) -> Result<(crate::versions_api::VersionsView, String), ClientError> {
    http::fetch_as(target, "/api/versions").await
}

// ---------------------------------------------------------------------------
// account 群（CLI設計§12-3。サーバモードにしか無い）
// ---------------------------------------------------------------------------

/// `GET /api/me` を内部で読む（CLI設計§3-4）。
///
/// コマンドとしては出さない（§3-2 の載せない理由）が、`account` 群がモードを
/// 見分けるのに使う——ブラウザが「何を出すべきか」を決めるのと同じ用途。
async fn auth_view(target: &Target) -> Result<server_core::auth::AuthView, ClientError> {
    let (view, _) = http::fetch_as::<server_core::auth::AuthView>(target, "/api/me").await?;
    Ok(view)
}

/// `account` 群の門（CLI設計§3-4）。サーバモード以外では言葉を添えて断る。
///
/// **404 と言い分けるのが要点**——ローカルモードに `account` の口は無いので、黙って
/// 叩くと SPA のフォールバック（HTML）が返ってくる。「口が無い」ことと「繋がって
/// いない・打ち間違えた」ことを、受け取る側が区別できる形にする。
async fn ensure_account_mode(target: &Target) -> Result<(), ClientError> {
    let view = auth_view(target).await?;
    if view.mode != server_core::auth::AuthMode::Account {
        return Err(ClientError::Refused {
            status: 400,
            message: "この構成にアカウントはありません（ローカルモード）。札や PC の一覧はサーバモードのダッシュボードにだけあります".to_string(),
        });
    }
    Ok(())
}

/// `GET /api/account/tokens`（札の一覧。平文は含まれない）。
pub async fn account_tokens(
    target: &Target,
) -> Result<(Vec<server_core::account::TokenView>, String), ClientError> {
    ensure_account_mode(target).await?;
    http::fetch_as(target, "/api/account/tokens").await
}

/// `POST /api/account/tokens`（札の発行）。返りは（平文, 生の応答）。
///
/// **平文が手に入るのはこの1回だけ**（DB にはハッシュしか置かれない。§12-3）。
pub async fn account_issue(
    target: &Target,
    label: &str,
    kind: &str,
) -> Result<(String, String), ClientError> {
    ensure_account_mode(target).await?;
    let body = serde_json::json!({ "label": label, "kind": kind }).to_string();
    let raw = write_ok(
        target,
        "POST",
        "/api/account/tokens",
        Some(http::Payload::json(body)),
    )
    .await?;
    let value: serde_json::Value =
        serde_json::from_str(&raw).map_err(|err| ClientError::Refused {
            status: 200,
            message: format!("発行の応答を読めません（{err}）"),
        })?;
    let token = value["token"].as_str().unwrap_or_default().to_string();
    if token.is_empty() {
        return Err(ClientError::Refused {
            status: 200,
            message: "発行の応答に平文が入っていません".to_string(),
        });
    }
    Ok((token, raw))
}

/// `DELETE /api/account/tokens/{id}`（失効。繋がっている接続はその場で切れる）。
pub async fn account_revoke(target: &Target, prefix: &str) -> Result<String, ClientError> {
    ensure_account_mode(target).await?;
    let (tokens, _) =
        http::fetch_as::<Vec<server_core::account::TokenView>>(target, "/api/account/tokens")
            .await?;
    let ids: Vec<String> = tokens.iter().map(|view| view.id.to_string()).collect();
    let id = resolve_token_prefix(prefix, &ids)?;
    write_ok(target, "DELETE", &format!("/api/account/tokens/{id}"), None).await
}

/// `GET /api/account/agents`（登録済みの PC の一覧）。
pub async fn account_hosts(
    target: &Target,
) -> Result<(Vec<server_core::account::SessionHostView>, String), ClientError> {
    ensure_account_mode(target).await?;
    http::fetch_as(target, "/api/account/agents").await
}

/// 札の前方一致の解決（`resolve_card` と同じ作法。断りの言葉だけ札向け）。
/// 空の ID を渡されたときの断り。**引数の誤り（exit 2）**として扱う——「見つからない」
/// （exit 1）と言い分けないと、変数の展開に失敗した呼び出し側が
/// 「そのIDは無いのか」と読んで総当たりを始める。
fn 空の識別子(何の: &str) -> ClientError {
    ClientError::BadUrl(format!(
        "{何の}の ID が空です。省略はできません（変数の展開に失敗していませんか）"
    ))
}

fn resolve_token_prefix(prefix: &str, ids: &[String]) -> Result<String, ClientError> {
    let borrowed: Vec<&str> = ids.iter().map(String::as_str).collect();
    match output::resolve_prefix(prefix, &borrowed) {
        Ok(id) => Ok(id.to_string()),
        Err(output::PrefixError::Empty) => Err(空の識別子("札")),
        Err(output::PrefixError::NotFound) => Err(ClientError::Refused {
            status: 404,
            message: format!(
                "`{prefix}` に当たる札は見つかりません。一覧は `agentdashboard account tokens`"
            ),
        }),
        Err(output::PrefixError::Ambiguous(hits)) => Err(ClientError::Refused {
            status: 409,
            message: format!(
                "`{prefix}` は複数の札に当たります。どれかまで打ってください：\n  {}",
                hits.join("\n  ")
            ),
        }),
    }
}

// ---------------------------------------------------------------------------
// 操作系（CLI設計§3-2 の表の右側。フェーズ2）
//
// WebSocket で `ClientMessage` を1本送り、「何をもって届いたとするか」（wait::Goal）が
// 満ちるまで観測する。REST だけで済むもの（PJT 枠・設定・版）はそのまま REST。
// ---------------------------------------------------------------------------

use protocol::ws::{ClientMessage, ServerMessage};
use protocol::{CardId, ModelId, PermissionMode};
use std::collections::HashSet;
use std::time::Duration;
use wait::{Goal, Outcome};

/// 書く動詞の1往復。2xx 以外は断りの言葉へ写す。
async fn write_ok(
    target: &Target,
    method: &str,
    path: &str,
    body: Option<http::Payload>,
) -> Result<String, ClientError> {
    let (status, text) = http::request(target, method, path, body).await?;
    if (200..300).contains(&status) {
        Ok(text)
    } else {
        Err(ClientError::from_status(status, text))
    }
}

/// 前方一致を解決して `CardId` の型に包む。
async fn resolve_card_id(target: &Target, prefix: &str) -> Result<CardId, ClientError> {
    let (list, _) = sessions(target).await?;
    let ids: Vec<String> = list.iter().map(|meta| meta.card_id.to_string()).collect();
    let id = resolve_card(prefix, &ids)?;
    Ok(serde_json::from_value(serde_json::Value::String(id))
        .expect("一覧から取った ID は必ず CardId へ読める"))
}

/// `session spawn`（CLI設計§8-3）。**送る前に控えた集合に無い**カードを新規と見なす。
///
/// `cwd` の一致で待たないのは、同じフォルダで既に走っているカードの更新を
/// 「起きた」と読み違えないため。控えと接続の間に他所から起きた1本を掴む余地は
/// 残る（設計が承知で選んだ形）。
pub async fn spawn(
    target: &Target,
    cwd: &str,
    mode: Option<&str>,
    host: Option<&str>,
) -> Result<Outcome, ClientError> {
    let (list, _) = sessions(target).await?;
    let known: HashSet<String> = list.iter().map(|meta| meta.card_id.to_string()).collect();
    let agent_id = match host {
        Some(text) => Some(
            serde_json::from_value(serde_json::Value::String(text.to_string())).map_err(|_| {
                ClientError::BadUrl(format!(
                    "`{text}` を PC の ID として読めません（`agentdashboard settings show` の agents に載っている ID を渡してください）"
                ))
            })?,
        ),
        None => None,
    };
    let mut ws = ws::Ws::connect(target).await?;
    ws.send(&ClientMessage::Spawn {
        cwd: cwd.to_string(),
        permission_mode: mode.map(PermissionMode::new),
        agent_id,
    })
    .await?;
    let outcome = wait::run(
        &mut ws,
        Goal::NewCard {
            known,
            origin: None,
        },
        "セッションの起動",
        wait::SPAWN_CAP,
    )
    .await;
    ws.close().await;
    outcome
}

/// `session send`。既定は投げて終わり、`--wait` でターンの終わりまで観測する（§8-2）。
pub async fn send_input(
    target: &Target,
    prefix: &str,
    text: &str,
    wait_turn: bool,
    timeout_secs: u64,
) -> Result<Outcome, ClientError> {
    let card = resolve_card_id(target, prefix).await?;
    let mut ws = ws::Ws::connect(target).await?;
    ws.send(&ClientMessage::SendInput {
        card_id: card,
        text: text.to_string(),
        // CLI から添付を付ける道はまだ無い（画像添付 設計§17「やらないこと」——
        // 添付付き送信の CLI 一括実行はスコープ外）。置くのは `session attach` が担う
        attachments: Vec::new(),
        attachments_at: Vec::new(),
    })
    .await?;
    let outcome = if wait_turn {
        wait::run(
            &mut ws,
            Goal::TurnEnded {
                card,
                seen_busy: false,
            },
            "ターンの終わり",
            Duration::from_secs(timeout_secs),
        )
        .await
    } else {
        // 投げっぱなしにはサーバの応答が無い。確認していないことを受け取り証に明記する
        // （黙って「成功」と読ませない。確かめたければ --wait）
        Ok(receipt("send_input", card))
    };
    ws.close().await;
    outcome
}

/// `session kill`。頼みに番号を振り、その番号が付いた答えまで待つ（寝ているカードばかりなのに、
/// メモリ不足でセッションを起こせない 実装レビュー第6回 Astra 1。待ち方は [`Goal::Ended`]）。
pub async fn kill(target: &Target, prefix: &str) -> Result<Outcome, ClientError> {
    let card = resolve_card_id(target, prefix).await?;
    let op = protocol::ws::OpId::new();
    let mut ws = ws::Ws::connect(target).await?;
    ws.send(&ClientMessage::Kill {
        card_id: card,
        op: Some(op),
    })
    .await?;
    let outcome = wait::run(
        &mut ws,
        Goal::Ended { card, op },
        "セッションの終了",
        wait::KILL_CAP,
    )
    .await
    .map_err(wait::note_kill_timeout);
    ws.close().await;
    outcome
}

/// `session branch`。会話を枝分かれさせ、元の会話を隣の席へ呼び戻す
/// （ブランチ設計§8-1）。
///
/// # 待ち方は `recall` と同じ
///
/// **新しいカードが1枚増えるまで**待つ。枝は押した席がそのままなり替わるので
/// カードは増えず、**増えるのは呼び戻した元のほう**である。送る前に既存のIDを
/// 控えるのも同じ理由（同じフォルダで走っている別のカードの更新を掴まないため）。
///
/// # 段取りはサーバが持っている
///
/// ここが送るのは1通だけ。撃つ・待つ・呼び戻す・並べ替えるはサーバ側で完結する
/// （設計§2-2）——ブラウザと CLI で同じ手順を二重に持たないため。
pub async fn branch(target: &Target, prefix: &str) -> Result<Outcome, ClientError> {
    let card = resolve_card_id(target, prefix).await?;
    let (before, _) = sessions(target).await?;
    let known = before
        .iter()
        .map(|meta| meta.card_id.to_string())
        .collect::<std::collections::HashSet<_>>();

    let mut ws = ws::Ws::connect(target).await?;
    ws.send(&ClientMessage::BranchSession { card_id: card })
        .await?;
    let outcome = wait::run(
        &mut ws,
        // **押した席を渡す**（ブランチ設計§8-4）。渡さないと、その席宛ての断りが
        // 「別のカードの知らせ」として流され、**時間切れの1行しか表に出ない**
        Goal::NewCard {
            known,
            origin: Some(card),
        },
        "枝分かれ",
        // **寝ている元の起こし直しを含めた枠**（実装レビュー第2回 Astra 3）。時間切れは
        // 取り消しではないので、裏で続いていることを添える（`revive` と同じ）
        wait::BRANCH_CAP,
    )
    .await
    .map_err(wait::note_revive_timeout);
    ws.close().await;
    outcome
}

/// `session past`。過去のセッションを並べる（名前付け設計§11-1）。
///
/// **`--host` を取らない。** 記録はサーバが持っており、PC ごとに分かれていない——
/// ただし**どの PC のものかは出力に出る**。
pub async fn past_sessions(
    target: &Target,
    frame: Option<(&str, &str)>,
) -> Result<(Vec<protocol::PastSession>, String), ClientError> {
    // **枠は組でしか意味を持たない。** パスだけで絞ると、同じパスの PJT を持つ
    // 別の機械のセッションが混ざる（設計§16）。だから型の上でも組にしてある
    let path = match frame {
        Some((host, project)) => format!(
            "/api/sessions/past?host={}&project={}",
            http::percent_encode(host),
            http::percent_encode(project)
        ),
        None => "/api/sessions/past".to_string(),
    };
    http::fetch_as(target, &path).await
}

/// `session recall`。過去の CLI セッションを指定して、新しいカードで起こす
/// （名前付け設計§11-1・§11-2）。
///
/// # 待ち方は `spawn` と同じ
///
/// **新しいカードが1枚増えるまで**待つ。「状態が `Starting` になること」で待つと、
/// 接続直後に流れてくる写しがそのまま条件を満たし、**サーバが断っているのに
/// 「起こしました」と言ってしまう**（復旧が同じ罠を踏んでいる）。
pub async fn recall(
    target: &Target,
    claude_session_id: protocol::ClaudeSessionId,
    permission_mode: Option<PermissionMode>,
    agent_id: Option<protocol::AgentId>,
) -> Result<Outcome, ClientError> {
    // 送る前に既存のIDを控える。`cwd` の一致で待つと、同じフォルダで既に走っている
    // カードの更新を掴む（`spawn` と同じ理由）
    let (before, _) = sessions(target).await?;
    let known = before
        .iter()
        .map(|meta| meta.card_id.to_string())
        .collect::<std::collections::HashSet<_>>();

    let mut ws = ws::Ws::connect(target).await?;
    ws.send(&ClientMessage::RecallSession {
        claude_session_id,
        permission_mode,
        agent_id,
    })
    .await?;
    let outcome = wait::run(
        &mut ws,
        Goal::NewCard {
            known,
            origin: None,
        },
        "過去のセッションの起動",
        wait::SPAWN_CAP,
    )
    .await;
    ws.close().await;
    outcome
}

/// `session nickname`。カードに付いている CLI セッションへ利用者の名前を付ける
/// （名前付け設計§11-1）。
///
/// **宛先の CLI セッションは送らない。** カードIDだけを渡し、サーバが記録から引く——
/// ここで持たせると、手元の古い写しで別のセッションへ書く経路ができる（設計§5-1）。
///
/// `nickname` が `None` なら消す。
pub async fn set_nickname(
    target: &Target,
    prefix: &str,
    nickname: Option<String>,
) -> Result<Outcome, ClientError> {
    let card = resolve_card_id(target, prefix).await?;
    let mut ws = ws::Ws::connect(target).await?;
    ws.send(&ClientMessage::SetNickname {
        card_id: card,
        nickname: nickname.clone(),
    })
    .await?;
    let outcome = wait::run(
        &mut ws,
        Goal::NicknameSet {
            card,
            expected: nickname,
        },
        "名前の反映",
        wait::NICKNAME_CAP,
    )
    .await;
    ws.close().await;
    outcome
}

// ── メモ（メモ設計§12-2）───────────────────────────────
//
// **宛先は引数であって、別の口ではない。** 5つとも同じ形で宛先を受ける——
// 全体用とセッション用を分けると、要件9（利用者の指定）が破れる。

/// 宛先を組み立てる。**省略時は全体メモ。**
fn memo_target(session: Option<&str>) -> Result<protocol::AnnotationTarget, ClientError> {
    match session {
        None => Ok(protocol::AnnotationTarget::Global),
        Some(raw) => {
            // **`uuid` を依存に足さない**（`agentdashboard-core` は持っていない）。
            // ID の組み立ては、一覧から取った値を serde で読み戻す既存の作法に倣う
            let claude_session_id = serde_json::from_value(serde_json::Value::String(
                raw.to_string(),
            ))
            .map_err(|_| ClientError::Refused {
                status: 400,
                message: format!("セッションIDとして読めません：{raw}"),
            })?;
            Ok(protocol::AnnotationTarget::Session { claude_session_id })
        }
    }
}

/// 宛先ぶんを引く。一覧そのものと、`--json` 用の生の1通を返す。
pub async fn memos(
    target: &Target,
    session: Option<&str>,
) -> Result<(Vec<protocol::ws::MemoView>, String), ClientError> {
    let annotation = memo_target(session)?;
    let mut ws = ws::Ws::connect(target).await?;
    ws.send(&ClientMessage::MemoList {
        target: annotation.clone(),
    })
    .await?;
    let outcome = wait::run(
        &mut ws,
        Goal::MemosSeen {
            target: Some(annotation),
        },
        "メモの一覧",
        wait::MEMO_CAP,
    )
    .await;
    ws.close().await;
    let outcome = outcome?;
    let parsed: protocol::ws::ServerMessage =
        serde_json::from_str(&outcome.raw).map_err(|err| ClientError::Refused {
            status: 500,
            message: format!("一覧を読めませんでした：{err}"),
        })?;
    let protocol::ws::ServerMessage::Memos { memos, .. } = parsed else {
        return Err(ClientError::Refused {
            status: 500,
            message: "一覧が返りませんでした".to_string(),
        });
    };
    Ok((memos, outcome.raw))
}

/// 先頭の数文字から1件を選ぶ。**宛先ぶんの中だけで探す。**
///
/// メモのIDは口に載せる前に確定していなければならない（編集・チェック・削除は
/// 宛先を運ばず、IDだけで1件を指す）。**ここで曖昧なら、送る前に断る**——
/// 送ってから断られると、どれを指したつもりだったのかが分からなくなる。
async fn resolve_memo_id(
    target: &Target,
    session: Option<&str>,
    prefix: &str,
) -> Result<protocol::MemoId, ClientError> {
    let (memos, _) = memos(target, session).await?;
    let hits: Vec<_> = memos
        .iter()
        .filter(|memo| memo.id.to_string().starts_with(prefix))
        .collect();
    match hits.as_slice() {
        [only] => Ok(only.id),
        [] => Err(ClientError::Refused {
            status: 404,
            message: format!("そのメモは見つかりません：{prefix}"),
        }),
        many => Err(ClientError::Refused {
            status: 400,
            message: format!(
                "{prefix} で始まるメモが {} 件あります。もう少し長く指定してください",
                many.len()
            ),
        }),
    }
}

/// 書いたあとに配られる一覧を待つ。**5つの口すべてがこの形で確定する。**
async fn memo_apply(
    target: &Target,
    message: ClientMessage,
    what: &str,
) -> Result<Outcome, ClientError> {
    let mut ws = ws::Ws::connect(target).await?;
    ws.send(&message).await?;
    // 宛先は指定しない——編集・チェック・削除は**サーバが行から引く**ので、
    // こちらは何が返るか知らない
    let outcome = wait::run(
        &mut ws,
        Goal::MemosSeen { target: None },
        what,
        wait::MEMO_CAP,
    )
    .await;
    ws.close().await;
    outcome
}

/// `memo add`。
/// `memo attach`（メモ設計§10-1 の【決着】）。
///
/// **全体メモの画像はアカウントに属する**ので、PC を指名しない——`session attach`
/// （PC のディスクへ置く）とは別の口である。
pub async fn memo_attach(target: &Target, file: &std::path::Path) -> Result<Outcome, ClientError> {
    let shown = file.display().to_string();
    // **門は種別で見る。** `media_type_of` は表に無いものにも `text/plain` を返すので、
    // あれを門にすると `.md` や `.txt` が置ける（`attach` と同じ判断）
    if protocol::fs::kind_of(&shown) != protocol::fs::FileKind::Image {
        return Err(ClientError::BadUrl(format!(
            "{shown} は添付として送れる種別ではありません（png / jpg / jpeg / gif / webp）"
        )));
    }
    let media_type = protocol::fs::media_type_of(&shown);
    let data = std::fs::read(file)
        .map_err(|err| ClientError::BadUrl(format!("{shown} を読めません: {err}")))?;

    let raw = write_ok(
        target,
        "POST",
        "/api/memo-blobs",
        Some(http::Payload::bytes(media_type, data)),
    )
    .await?;
    let written: serde_json::Value =
        serde_json::from_str(&raw).map_err(|err| ClientError::BadUrl(err.to_string()))?;
    let url = written["url"].as_str().unwrap_or_default().to_string();
    Ok(Outcome {
        human: format!("画像を置きました：{url}"),
        raw,
    })
}

/// `memo blob`。**置いた画像をそのまま取り出す**（バイト列）。
pub async fn memo_blob(target: &Target, id: &str) -> Result<Vec<u8>, ClientError> {
    http::fetch_bytes(
        target,
        &format!("/api/memo-blobs/{}", http::percent_encode(id)),
    )
    .await
}

/// `memo sweep`（メモ設計§10-2）。**既定は下見**（`sweep_attachments` と同じ理由）。
pub async fn memo_sweep(
    target: &Target,
    apply: bool,
) -> Result<(protocol::AttachmentSweep, String), ClientError> {
    let raw = write_ok(
        target,
        "POST",
        &format!("/api/memo-blobs/sweep?apply={apply}"),
        None,
    )
    .await?;
    let swept: protocol::AttachmentSweep =
        serde_json::from_str(&raw).map_err(|err| ClientError::BadUrl(err.to_string()))?;
    Ok((swept, raw))
}

pub async fn memo_add(
    target: &Target,
    session: Option<&str>,
    text: String,
) -> Result<Outcome, ClientError> {
    let annotation = memo_target(session)?;
    memo_apply(
        target,
        ClientMessage::MemoAdd {
            target: annotation,
            body: serde_json::json!({ "text": text }),
        },
        "メモの追加",
    )
    .await
}

/// `memo edit`。
pub async fn memo_edit(
    target: &Target,
    session: Option<&str>,
    prefix: &str,
    text: String,
) -> Result<Outcome, ClientError> {
    let id = resolve_memo_id(target, session, prefix).await?;
    memo_apply(
        target,
        ClientMessage::MemoEdit {
            id,
            body: serde_json::json!({ "text": text }),
        },
        "メモの書き換え",
    )
    .await
}

/// `memo check`。
pub async fn memo_check(
    target: &Target,
    session: Option<&str>,
    prefix: &str,
    checked: bool,
) -> Result<Outcome, ClientError> {
    let id = resolve_memo_id(target, session, prefix).await?;
    memo_apply(
        target,
        ClientMessage::MemoCheck { id, checked },
        "メモのチェック",
    )
    .await
}

/// `memo rm`。
pub async fn memo_remove(
    target: &Target,
    session: Option<&str>,
    prefix: &str,
) -> Result<Outcome, ClientError> {
    let id = resolve_memo_id(target, session, prefix).await?;
    memo_apply(target, ClientMessage::MemoRemove { id }, "メモの削除").await
}

/// `session revive`。抜け殻のカードを元の CLI セッションで起こし直し、起動を待つ
/// （接続断のカードを復旧ボタンで戻す 設計§10-1）。
pub async fn revive(target: &Target, prefix: &str) -> Result<Outcome, ClientError> {
    let card = resolve_card_id(target, prefix).await?;
    revive_one(target, card).await
}

/// 1枚を起こし直して待つ。`--all` と単数で共有する。
///
/// 頼みに番号を振り、その番号が付いた答えまで待つ（寝ているカードばかりなのに、メモリ不足で
/// セッションを起こせない 実装レビュー第6回。待ち方は [`Goal::Revived`]）。
async fn revive_one(target: &Target, card: CardId) -> Result<Outcome, ClientError> {
    let op = protocol::ws::OpId::new();
    let mut ws = ws::Ws::connect(target).await?;
    ws.send(&ClientMessage::ReviveSession {
        card_id: card,
        op: Some(op),
    })
    .await?;
    let outcome = wait::run(
        &mut ws,
        Goal::Revived { card, op },
        "セッションの起こし直し",
        wait::REVIVE_CAP,
    )
    .await
    .map_err(wait::note_revive_answer_timeout);
    ws.close().await;
    outcome
}

/// `session revive --all`（設計§10-1）。戻せるカードを**順に1枚ずつ**。
///
/// # なぜ順に回すのか
///
/// 待ち方の仕掛け（[`wait::run`]）は1件ずつしか見られず、複数を同時に待つ道が無い。
/// そして PC 側も同時に2本ずつしか進めない（設計§8-4）ので、**順に回しても遅くならない**。
/// 「どこまで戻ったか」が明確になる利点のほうが大きい。
///
/// # 飛ばしたものは黙って落とさない
///
/// 戻せないカード（動いている・呼び戻す先が無い）は理由つきで標準エラーへ出す。
/// **0枚のときは0枚と言う**——沈黙させると、押したのに何も起きなかったのか、
/// 対象が無かったのかを利用者が区別できない。
pub async fn revive_all(target: &Target) -> Result<Outcome, ClientError> {
    let (list, _) = sessions(target).await?;
    let (戻せる, 飛ばす): (Vec<_>, Vec<_>) =
        list.into_iter().partition(protocol::SessionMeta::revivable);
    for meta in &飛ばす {
        eprintln!(
            "飛ばしました（{}）：{}",
            if meta.claude_session_id.is_none() {
                "呼び戻す先が記録されていません"
            } else {
                "このセッションは動いています"
            },
            output::short_id(&meta.card_id.to_string())
        );
    }
    if 戻せる.is_empty() {
        return Ok(Outcome {
            human: "起こし直せるカードはありません（0枚）".to_string(),
            raw: serde_json::json!({ "revived": [], "failed": [] }).to_string(),
        });
    }

    let mut 戻した = Vec::new();
    let mut 戻せなかった = Vec::new();
    for meta in &戻せる {
        let id = meta.card_id.to_string();
        // **1枚が駄目でも残りを続ける。** 「全て復旧」は数枚をまとめて頼む操作なので、
        // 途中で止めると人が拾い直すことになる
        match revive_one(target, meta.card_id).await {
            Ok(_) => 戻した.push(id),
            Err(err) => {
                eprintln!("戻せませんでした：{} … {err}", output::short_id(&id));
                戻せなかった.push(id);
            }
        }
    }
    let human = format!(
        "{} 枚を起こし直しました（戻せなかったもの {} 枚／対象外 {} 枚）",
        戻した.len(),
        戻せなかった.len(),
        飛ばす.len()
    );
    let raw = serde_json::json!({ "revived": 戻した, "failed": 戻せなかった }).to_string();
    // **1枚も戻せなかったら失敗として返す。** 全部落ちたのに終了コード0だと、
    // 呼んだエージェントは戻ったものとして次へ進む
    if 戻した.is_empty() {
        return Err(ClientError::Refused {
            status: 400,
            message: human,
        });
    }
    Ok(Outcome { human, raw })
}

/// `session rm`。`SessionRemoved` まで待つ。
pub async fn archive(target: &Target, prefix: &str) -> Result<Outcome, ClientError> {
    let card = resolve_card_id(target, prefix).await?;
    let mut ws = ws::Ws::connect(target).await?;
    ws.send(&ClientMessage::Archive { card_id: card }).await?;
    let outcome = wait::run(
        &mut ws,
        Goal::Removed { card },
        "カードの取り外し",
        wait::REMOVE_CAP,
    )
    .await;
    ws.close().await;
    outcome
}

/// `session model`。切替要求の印が立ってから消えるまで待つ。
pub async fn set_model(target: &Target, prefix: &str, model: &str) -> Result<Outcome, ClientError> {
    let card = resolve_card_id(target, prefix).await?;
    let mut ws = ws::Ws::connect(target).await?;
    ws.send(&ClientMessage::SetModel {
        card_id: card,
        model: ModelId::new(model),
    })
    .await?;
    let outcome = wait::run(
        &mut ws,
        Goal::ModelApplied {
            card,
            seen_requested: false,
        },
        "モデルの切り替え",
        wait::MODEL_CAP,
    )
    .await;
    ws.close().await;
    outcome
}

/// `session effort`。`statusLine` が頼んだ段階を告げるまで待つ。
pub async fn set_effort(
    target: &Target,
    prefix: &str,
    level: &str,
) -> Result<Outcome, ClientError> {
    let card = resolve_card_id(target, prefix).await?;
    let mut ws = ws::Ws::connect(target).await?;
    ws.send(&ClientMessage::SetEffort {
        card_id: card,
        level: level.to_string(),
    })
    .await?;
    let outcome = wait::run(
        &mut ws,
        Goal::EffortApplied {
            card,
            level: level.to_string(),
        },
        "エフォートの切り替え",
        wait::EFFORT_CAP,
    )
    .await
    .map_err(wait::note_effort_timeout);
    ws.close().await;
    outcome
}

/// `session prompt`。いま答えを待っている確認（無ければ `None`）。
///
/// 返す生の JSON は**確認の部分だけ**（無ければ `null`）。`SessionMeta` の他の欄は混ぜない。
pub async fn prompt_show(
    target: &Target,
    prefix: &str,
) -> Result<(Option<protocol::PendingPrompt>, String), ClientError> {
    let (meta, _) = session_show(target, prefix).await?;
    let raw = serde_json::to_string_pretty(&meta.pending_prompt).expect("確認は必ず JSON へ戻せる");
    Ok((meta.pending_prompt, raw))
}

/// `session answer`。確認に答えて、確認が消えた知らせまで待つ。
///
/// **答える前にいまの確認を読み直す。** `request_id` を渡したときは、**いまの確認がそれと
/// 違えば送らずに断る**（古い確認への答えを別の確認へ当てない。サーバ側にも同じ照合がある）。
/// **許可とプランの承認は `request_id` が必須**（読んだのと別の確認を通さないため）。拒否・
/// 質問の答え・修正の依頼は省ける（省くと、答える時点の確認に当てる）。
pub async fn answer_prompt(
    target: &Target,
    prefix: &str,
    request_id: Option<&str>,
    spec: &answer::AnswerSpec,
) -> Result<Outcome, ClientError> {
    let answer = answer::build_answer(spec).map_err(|message| ClientError::Refused {
        status: 400,
        message,
    })?;
    if request_id.is_none()
        && matches!(
            answer,
            protocol::PromptAnswer::Allow { .. } | protocol::PromptAnswer::PlanApprove { .. }
        )
    {
        return Err(ClientError::Refused {
            status: 400,
            message: "許可とプランの承認には、読んだ確認の要求 ID（--request-id）が要ります。`session prompt` で要求 ID を読んでから指定してください".to_string(),
        });
    }
    let (meta, _) = session_show(target, prefix).await?;
    let Some(prompt) = meta.pending_prompt else {
        return Err(ClientError::Refused {
            status: 409,
            message: "答えを待っている確認はありません（ターミナルで答えられたか、時間切れです）"
                .to_string(),
        });
    };
    if let Some(wanted) = request_id
        && wanted != prompt.request_id
    {
        return Err(ClientError::Refused {
            status: 409,
            message: format!(
                "指定した確認（{wanted}）はもう古くなっています。いまの確認は {} です",
                prompt.request_id
            ),
        });
    }
    let answer = answer::resolve_question_numbers(answer, &prompt).map_err(|message| {
        ClientError::Refused {
            status: 400,
            message,
        }
    })?;
    let mut ws = ws::Ws::connect(target).await?;
    let op = protocol::ws::OpId::new();
    ws.send(&ClientMessage::AnswerPrompt {
        card_id: meta.card_id,
        request_id: prompt.request_id.clone(),
        answer,
        op: Some(op),
    })
    .await?;
    let outcome = wait::run(
        &mut ws,
        Goal::PromptAnswered {
            card: meta.card_id,
            op,
        },
        "確認への答え",
        wait::PROMPT_CAP,
    )
    .await
    .map_err(note_answer_unconfirmed);
    ws.close().await;
    outcome
}

/// 答えを送ったあと、結果（`PromptResult`）が届かないまま接続が切れたときの言い方。
///
/// 切れた時点では、答えが受け口へ渡ったかを知らない。「繋げない」とだけ言うと、送り直して
/// 二重に答えてしまう（確認がもう無ければ断られるだけだが、次の確認に答えてしまうことはない
/// ——要求 ID が合わないため）ので、まず `session prompt` で確かめてもらう。
fn note_answer_unconfirmed(error: ClientError) -> ClientError {
    match error {
        ClientError::Unreachable { target, .. } => ClientError::Unreachable {
            target,
            detail: "答えが届いたかは確かめられませんでした（結果が届く前に接続が切れました）。\
                `session prompt` で、まだ待っている確認があるかを読んでから、必要なら答え直してください"
                .to_string(),
        },
        other => other,
    }
}

/// `session rewind`。巻き戻しの結果（`RewindOutcome`）が返るまで待つ。
///
/// **断り（応答中・発言が一覧に無い・本文が合わない）は終了コード1**で、止めたときの画面を
/// 添える。時間切れ（終了コード3）は「結果を確かめられなかった」で、**巻き戻しが済んでいる
/// かもしれない**——送り直す前に `session screen` で確かめること。
pub async fn rewind(
    target: &Target,
    prefix: &str,
    nth_from_latest: u32,
    text_head: &str,
    same_text_after: Option<u32>,
    action: protocol::RewindAction,
) -> Result<Outcome, ClientError> {
    let card = resolve_card_id(target, prefix).await?;
    let mut ws = ws::Ws::connect(target).await?;
    let op = protocol::ws::OpId::new();
    ws.send(&ClientMessage::Rewind {
        card_id: card,
        target: protocol::RewindTarget {
            nth_from_latest,
            text_head: text_head.to_string(),
            same_text_after,
        },
        action,
        op: Some(op),
    })
    .await?;
    let outcome = wait::run(
        &mut ws,
        Goal::Rewound { card, op },
        "巻き戻し",
        wait::REWIND_CAP,
    )
    .await;
    ws.close().await;
    outcome
}

/// `session mode`。`permission_mode` が要求した値になるまで待つ。
pub async fn set_mode(target: &Target, prefix: &str, mode: &str) -> Result<Outcome, ClientError> {
    let card = resolve_card_id(target, prefix).await?;
    let requested = PermissionMode::new(mode);
    let mut ws = ws::Ws::connect(target).await?;
    ws.send(&ClientMessage::SetPermissionMode {
        card_id: card,
        mode: requested.clone(),
    })
    .await?;
    let outcome = wait::run(
        &mut ws,
        Goal::ModeApplied {
            card,
            mode: requested,
        },
        "権限モードの切り替え",
        wait::MODE_CAP,
    )
    .await;
    ws.close().await;
    outcome
}

/// `session resize`。待たない（§8-2 の表どおり）。
pub async fn resize(
    target: &Target,
    prefix: &str,
    cols: u16,
    rows: u16,
) -> Result<Outcome, ClientError> {
    let card = resolve_card_id(target, prefix).await?;
    let mut ws = ws::Ws::connect(target).await?;
    ws.send(&ClientMessage::Resize {
        card_id: card,
        cols,
        rows,
    })
    .await?;
    ws.close().await;
    Ok(receipt("resize", card))
}

/// 投げっぱなしの操作の受け取り証。**サーバの応答ではない**——確認していないことが
/// そのまま中身になる（`confirmed: false`）。
fn receipt(operation: &str, card: CardId) -> Outcome {
    Outcome {
        human: format!(
            "送りました（届いたかは確かめていません）：{}",
            output::short_id(&card.to_string())
        ),
        raw: serde_json::json!({
            "sent": operation,
            "card_id": card.to_string(),
            "confirmed": false,
        })
        .to_string(),
    }
}

// ---------------------------------------------------------------------------
// 端末系（CLI設計§9。フェーズ3）
//
// 画面を1枚受け取る・キーを1つ送る、の2つで「画面でしか到達できない操作」を無くす。
// 対話 attach は作らない（方針で決定。1回ごとに終わる形がエージェントには扱いやすい）。
// ---------------------------------------------------------------------------

/// `session screen` の待ちの上限（CLI設計§8-2 の表）。
pub const SCREEN_CAP: Duration = Duration::from_secs(15);

/// `session screen` の持ち帰り。`payload` は届いたままのエスケープ列（`--raw` 用）。
pub struct Screenshot {
    pub card: CardId,
    pub cols: u16,
    pub rows: u16,
    pub payload: Vec<u8>,
}

/// `session screen`（CLI設計§9-1）。いまの画面を1枚だけ受け取る。
///
/// **最初の `0x03`（スナップショット）が届くまで、`0x01`（増分）は読み飛ばす**（§15-3）。
/// 購読し直しのとき、前の購読の増分が新しいスナップショットより先に届くことがある
/// （フェーズ0 で実測）。増分は「画面をリセットしてから書け」の前提を持たないので、
/// 先頭に混ぜると壊れた画面を描く。
///
/// なお `SubPty` は購読と同時に PTY をその大きさへリサイズする（§9-2）。**同じセッションを
/// ブラウザで開いている人の表示幅も変わる**——この副作用は隠さず、`--help` にも書いてある。
pub async fn screen(
    target: &Target,
    prefix: &str,
    cols: u16,
    rows: u16,
) -> Result<Screenshot, ClientError> {
    let card = resolve_card_id(target, prefix).await?;
    let mut ws = ws::Ws::connect(target).await?;
    ws.send(&ClientMessage::SubPty {
        card_id: card,
        cols,
        rows,
    })
    .await?;
    let waited = tokio::time::timeout(SCREEN_CAP, snapshot_after(&mut ws, card))
        .await
        .unwrap_or_else(|_| {
            Err(ClientError::Timeout {
                what: "画面のスナップショット".to_string(),
                secs: SCREEN_CAP.as_secs(),
                note: None,
            })
        });
    ws.close().await;
    let payload = waited?;
    Ok(Screenshot {
        card,
        cols,
        rows,
        payload,
    })
}

/// リモートのカードで「空のリセット」の後に全画面を待つ猶予（CLI設計§20-1）。
///
/// PC は購読を受けてから全画面を出し直すので、丸1往復＋描画のぶんだけ遅れて届く。
/// 本当に空の画面（起きた直後で何も描いていない）はこの猶予を待ち切ってから空を返す。
pub const REMOTE_REDRAW_GRACE: Duration = Duration::from_secs(3);

/// 自カード宛ての**最初のスナップショット（`0x03`）**が届くまで待つ（CLI設計§15-3）。
///
/// それまでの増分（`0x01`）は読み飛ばす——購読し直しのとき、前の購読の増分が新しい
/// スナップショットより先に届くことがある（フェーズ0 で実測）。増分は「画面をリセット
/// してから書け」の前提を持たないので、先頭に混ぜると壊れた画面を描く。
///
/// **最初の `0x03` が空だったら、それは答えではなく前触れである**（CLI設計§20-1）。
/// リモートのカードは「空のリセット→PC が出し直した全画面」の順で届く（サーバは
/// 古い全画面を持たない設計。gateway の `subscribe_pty`）。空でない `0x03` が来たら
/// それが画面。来ないまま猶予が切れたら、リセット後に届いた増分を重ねたもの
/// （何も届いていなければ空）が本当の画面。
///
/// `screen` の中身だが、**この順序（増分が先に届く形・空のリセットが先に来る形）は
/// 本物のサーバでは決定的に作れない**ので、スタブを相手にするテストが直に呼べるよう
/// 口を分けてある。
pub async fn snapshot_after(ws: &mut ws::Ws, card: CardId) -> Result<Vec<u8>, ClientError> {
    let first = first_snapshot(ws, card).await?;
    if !first.is_empty() {
        return Ok(first);
    }
    // 空のリセットだった。猶予の間だけ、出し直しの全画面（空でない 0x03）を待つ
    let grace = tokio::time::sleep(REMOTE_REDRAW_GRACE);
    tokio::pin!(grace);
    let mut accumulated: Vec<u8> = Vec::new();
    loop {
        tokio::select! {
            _ = &mut grace => return Ok(accumulated),
            frame = ws.next_frame() => match frame? {
                ws::WsEvent::Frame { kind, card_id, payload } if card_id == card => {
                    match kind {
                        protocol::frame::FrameKind::PtySnapshot if !payload.is_empty() => {
                            return Ok(payload);
                        }
                        // 空のリセットがまた来たら、重ねた増分も無かったことになる
                        protocol::frame::FrameKind::PtySnapshot => accumulated.clear(),
                        protocol::frame::FrameKind::PtyOutput => {
                            accumulated.extend_from_slice(&payload);
                        }
                        _ => {}
                    }
                }
                ws::WsEvent::Frame { .. } => {}
                ws::WsEvent::Message(ServerMessage::Error { card_id, message, .. })
                    if card_id.is_none() || card_id == Some(card) =>
                {
                    return Err(ClientError::Refused { status: 400, message });
                }
                ws::WsEvent::Message(_) => {}
            }
        }
    }
}

/// 自カード宛ての `0x03` が最初に届くまで読み飛ばす（§15-3 の素の形）。
async fn first_snapshot(ws: &mut ws::Ws, card: CardId) -> Result<Vec<u8>, ClientError> {
    loop {
        match ws.next_frame().await? {
            ws::WsEvent::Frame {
                kind,
                card_id,
                payload,
            } => {
                if card_id == card && kind == protocol::frame::FrameKind::PtySnapshot {
                    return Ok(payload);
                }
                // 自カードの 0x01（前の購読の増分）も、他カードのフレームも読み飛ばす
            }
            ws::WsEvent::Message(ServerMessage::Error {
                card_id, message, ..
            }) if card_id.is_none() || card_id == Some(card) => {
                // 開けないカード（リモートの生バイト経路が無い等）はサーバが理由を言う
                return Err(ClientError::Refused {
                    status: 400,
                    message,
                });
            }
            ws::WsEvent::Message(_) => {}
        }
    }
}

/// `session key`（CLI設計§9-3）。名前を並べた順に `0x02` フレームで送る。待たない（§8-2）
/// ので、返るのは受け取り証——効いたかは `session screen` で見る。
pub async fn send_keys(
    target: &Target,
    prefix: &str,
    names: &[String],
) -> Result<Outcome, ClientError> {
    // 1つでも知らない名前があれば、カードの解決より前に（＝何も送らずに）断る
    let sequence = keys::encode_all(names)?;
    let card = resolve_card_id(target, prefix).await?;
    let mut ws = ws::Ws::connect(target).await?;
    for (index, bytes) in sequence.iter().enumerate() {
        if index > 0 {
            // 2つの書き込みが1回の読み取りにまとまると TUI の受け取り方が変わる（§9-3）
            tokio::time::sleep(keys::KEY_GAP).await;
        }
        ws.send_binary(protocol::frame::encode(
            protocol::frame::FrameKind::PtyInput,
            card,
            bytes,
        ))
        .await?;
    }
    ws.close().await;
    Ok(Outcome {
        human: format!(
            "キーを送りました（届いたかは確かめていません）：{} → {}",
            names.join(" "),
            output::short_id(&card.to_string())
        ),
        raw: serde_json::json!({
            "sent": "key",
            "card_id": card.to_string(),
            "keys": names,
            "confirmed": false,
        })
        .to_string(),
    })
}

/// `transcript --follow` の流れ（CLI設計§3-2）。`next` で追記を1つずつ受け取る。
pub struct Follow {
    ws: ws::Ws,
    card: CardId,
    /// 分けて届いている写しの、まだ出していないぶん
    partial: Vec<protocol::TreeNode>,
}

/// 追いかけている間に届くもの。
pub enum FollowEvent {
    /// 追記。`raw` は届いた知らせそのまま（`--json` 用。CLI設計§10-2）
    Append {
        nodes: Vec<protocol::TreeNode>,
        raw: String,
    },
    /// 履歴の作り直し。購読開始時にも先頭で1回来る（再購読の冪等化）
    Reset,
}

/// 履歴の購読を開く。閉じるのは [`Follow::close`]（unsub を送ってから切る）。
pub async fn follow(target: &Target, prefix: &str) -> Result<Follow, ClientError> {
    let card = resolve_card_id(target, prefix).await?;
    let mut ws = ws::Ws::connect(target).await?;
    ws.send(&ClientMessage::SubTranscript { card_id: card })
        .await?;
    Ok(Follow {
        ws,
        card,
        partial: Vec::new(),
    })
}

impl Follow {
    /// 次の追記か作り直しを待つ。**上限は置かない**——開きっぱなしが仕様で、
    /// 止めるのは利用者の Ctrl+C（cli.rs 側が受ける）。
    pub async fn next(&mut self) -> Result<FollowEvent, ClientError> {
        loop {
            let message = self.ws.next_event().await?;
            if let Some(event) = follow_event(&mut self.partial, self.card, message) {
                return event;
            }
        }
    }

    pub async fn close(self) {
        self.ws.close().await;
    }
}

/// 届いた便1つを、追いかけている側の出来事へ写す。出すものがまだ無ければ `None`。
///
/// **分けて届く写し（`more`）は溜めて、1つの追記にする。** 出力（とくに `--json` の
/// 「1追記＝1行」）が、サーバの分け方で変わらないようにする。
fn follow_event(
    partial: &mut Vec<protocol::TreeNode>,
    card: CardId,
    message: ServerMessage,
) -> Option<Result<FollowEvent, ClientError>> {
    match message {
        ServerMessage::TranscriptAppend {
            card_id,
            nodes,
            snapshot,
            more,
        } if card_id == card => {
            partial.extend(nodes);
            if more == Some(true) {
                return None;
            }
            let nodes = std::mem::take(partial);
            let raw = serde_json::to_string(&ServerMessage::TranscriptAppend {
                card_id,
                nodes: nodes.clone(),
                snapshot,
                more: None,
            })
            .expect("受け取れた知らせは必ず JSON へ戻せる");
            Some(Ok(FollowEvent::Append { nodes, raw }))
        }
        ServerMessage::TranscriptReset { card_id, .. } if card_id == card => {
            partial.clear();
            Some(Ok(FollowEvent::Reset))
        }
        ServerMessage::Error {
            card_id, message, ..
        } if card_id.is_none() || card_id == Some(card) => Some(Err(ClientError::Refused {
            status: 400,
            message,
        })),
        _ => None,
    }
}

/// `project add`（`POST /api/projects`）。
pub async fn project_add(
    target: &Target,
    host: &str,
    path: &str,
    kind: protocol::ws::ProjectKind,
) -> Result<(server_core::projects::AddResponse, String), ClientError> {
    let mut body = serde_json::json!({ "host": host, "path": path });
    if kind == protocol::ws::ProjectKind::Harness {
        body["kind"] = serde_json::json!(kind.as_str());
    }
    let body = body.to_string();
    let raw = write_ok(
        target,
        "POST",
        "/api/projects",
        Some(http::Payload::json(body)),
    )
    .await?;
    let parsed = serde_json::from_str(&raw).map_err(|err| ClientError::Refused {
        status: 200,
        message: format!("追加の応答を読めません（{err}）"),
    })?;
    Ok((parsed, raw))
}

/// `project rm`（`DELETE /api/projects/{id}`）。ID は枠の一覧から前方一致で解決する。
pub async fn project_remove(target: &Target, prefix: &str) -> Result<String, ClientError> {
    let (list, _) = projects(target).await?;
    let ids: Vec<String> = list.iter().map(|view| view.id.to_string()).collect();
    let borrowed: Vec<&str> = ids.iter().map(String::as_str).collect();
    let id = match output::resolve_prefix(prefix, &borrowed) {
        Ok(id) => id.to_string(),
        Err(output::PrefixError::Empty) => return Err(空の識別子("PJT 枠")),
        Err(output::PrefixError::NotFound) => {
            return Err(ClientError::Refused {
                status: 404,
                message: format!(
                    "`{prefix}` に当たる PJT 枠は見つかりません。一覧は `agentdashboard project ls`"
                ),
            });
        }
        Err(output::PrefixError::Ambiguous(hits)) => {
            return Err(ClientError::Refused {
                status: 409,
                message: format!(
                    "`{prefix}` は複数の枠に当たります。どれかまで打ってください：\n  {}",
                    hits.join("\n  ")
                ),
            });
        }
    };
    write_ok(target, "DELETE", &format!("/api/projects/{id}"), None).await?;
    Ok(id)
}

/// `notice ls`（`GET /api/notices`）。
///
/// **画面のベルと同じものを読む**（トーストとベル設計§7）。7秒で消えるトーストを
/// 見逃しても、ここから拾える。
pub async fn notices(
    target: &Target,
    limit: Option<u64>,
) -> Result<(server_core::notices::NoticePage, String), ClientError> {
    let url = match limit {
        Some(limit) => format!("/api/notices?limit={limit}"),
        None => "/api/notices".to_string(),
    };
    http::fetch_as(target, &url).await
}

/// `notice read`（`POST /api/notices/read`）。**未読をまとめて既読にする。**
pub async fn notice_read(
    target: &Target,
) -> Result<(server_core::notices::ReadResponse, String), ClientError> {
    let raw = write_ok(target, "POST", "/api/notices/read", None).await?;
    let parsed = serde_json::from_str(&raw)
        .map_err(|err| ClientError::BadUrl(format!("応答を読めません: {err}")))?;
    Ok((parsed, raw))
}

/// `notice rm <id>`（`DELETE /api/notices/{id}`）。ID は前方一致で解決する。
pub async fn notice_remove(target: &Target, prefix: &str) -> Result<String, ClientError> {
    let (page, _) = notices(target, Some(server_core::db::notices::MAX_PAGE_LIMIT)).await?;
    let ids: Vec<String> = page.notices.iter().map(|v| v.id.to_string()).collect();
    let borrowed: Vec<&str> = ids.iter().map(String::as_str).collect();
    let id = match output::resolve_prefix(prefix, &borrowed) {
        Ok(id) => id.to_string(),
        Err(output::PrefixError::Empty) => return Err(空の識別子("知らせ")),
        Err(output::PrefixError::NotFound) => {
            return Err(ClientError::Refused {
                status: 404,
                message: format!(
                    "`{prefix}` に当たる知らせは見つかりません。一覧は `agentdashboard notice ls`"
                ),
            });
        }
        Err(output::PrefixError::Ambiguous(hits)) => {
            return Err(ClientError::Refused {
                status: 409,
                message: format!(
                    "`{prefix}` は複数の知らせに当たります。どれかまで打ってください：\n  {}",
                    hits.join("\n  ")
                ),
            });
        }
    };
    write_ok(target, "DELETE", &format!("/api/notices/{id}"), None).await?;
    Ok(id)
}

/// `notice rm`（引数なし＝`DELETE /api/notices`）。**全部消す。**
pub async fn notice_clear(target: &Target) -> Result<(), ClientError> {
    write_ok(target, "DELETE", "/api/notices", None).await?;
    Ok(())
}

/// `project reorder`（`PUT /api/projects/order`）。**並びを丸ごと送る。**
///
/// 差分ではなく確定した並び全部を送るのは、送り手と受け手で番号の解釈が食い違った
/// ときにずれが溜まらないようにするため（並べ替え設計§9-1）。ID は枠の一覧から
/// 前方一致で解決するので、`project ls` に出る先頭数文字で足りる。
pub async fn project_reorder(
    target: &Target,
    prefixes: &[String],
) -> Result<Vec<String>, ClientError> {
    let (list, _) = projects(target).await?;
    let ids: Vec<String> = list.iter().map(|view| view.id.to_string()).collect();
    let borrowed: Vec<&str> = ids.iter().map(String::as_str).collect();

    let mut resolved = Vec::with_capacity(prefixes.len());
    for prefix in prefixes {
        match output::resolve_prefix(prefix, &borrowed) {
            Ok(id) => resolved.push(id.to_string()),
            Err(output::PrefixError::Empty) => return Err(空の識別子("PJT 枠")),
            Err(output::PrefixError::NotFound) => {
                return Err(ClientError::Refused {
                    status: 404,
                    message: format!(
                        "`{prefix}` に当たる PJT 枠は見つかりません。一覧は `agentdashboard project ls`"
                    ),
                });
            }
            Err(output::PrefixError::Ambiguous(hits)) => {
                return Err(ClientError::Refused {
                    status: 409,
                    message: format!("`{prefix}` に当たる PJT 枠が {} 件あります", hits.len()),
                });
            }
        }
    }

    let body = serde_json::json!({ "ids": resolved }).to_string();
    write_ok(
        target,
        "PUT",
        "/api/projects/order",
        Some(http::Payload::json(body)),
    )
    .await?;
    Ok(resolved)
}

/// `project group list`（`GET /api/project-groups`）。
pub async fn project_groups(
    target: &Target,
) -> Result<(Vec<protocol::ws::ProjectGroupView>, String), ClientError> {
    http::fetch_as(target, "/api/project-groups").await
}

/// `project group add`（`POST /api/project-groups`）。
pub async fn project_group_add(
    target: &Target,
    name: &str,
    projects_to_add: &[String],
) -> Result<(protocol::ws::ProjectGroupView, String), ClientError> {
    let mut ids = Vec::with_capacity(projects_to_add.len());
    if !projects_to_add.is_empty() {
        let (list, _) = projects(target).await?;
        for prefix in projects_to_add {
            ids.push(resolve_grouped_project(&list, prefix)?.id);
        }
    }
    let body = serde_json::json!({ "name": name, "project_ids": ids }).to_string();
    let raw = write_ok(
        target,
        "POST",
        "/api/project-groups",
        Some(http::Payload::json(body)),
    )
    .await?;
    let parsed = serde_json::from_str(&raw).map_err(|err| ClientError::Refused {
        status: 200,
        message: format!("追加の応答を読めません（{err}）"),
    })?;
    Ok((parsed, raw))
}

/// `project group rename`（`PUT /api/project-groups/{id}`）。
pub async fn project_group_rename(
    target: &Target,
    group: &str,
    name: &str,
) -> Result<uuid::Uuid, ClientError> {
    let (groups, _) = project_groups(target).await?;
    let id = resolve_group(&groups, group)?.id;
    let body = serde_json::json!({ "name": name }).to_string();
    write_ok(
        target,
        "PUT",
        &format!("/api/project-groups/{id}"),
        Some(http::Payload::json(body)),
    )
    .await?;
    Ok(id)
}

/// `project group remove`（`DELETE /api/project-groups/{id}`）。中の PJT は残る。
pub async fn project_group_remove(
    target: &Target,
    group: &str,
) -> Result<protocol::ws::ProjectGroupView, ClientError> {
    let (groups, _) = project_groups(target).await?;
    let found = resolve_group(&groups, group)?.clone();
    write_ok(
        target,
        "DELETE",
        &format!("/api/project-groups/{}", found.id),
        None,
    )
    .await?;
    Ok(found)
}

/// `project group set`（`PUT /api/projects/layout`）。PJT 1つを移し先の末尾へ置く。
///
/// `group` が `none` ならグループから外す。戻り値は移した枠の ID と移し先。
pub async fn project_group_set(
    target: &Target,
    project: &str,
    group: &str,
) -> Result<(uuid::Uuid, Option<protocol::ws::ProjectGroupView>), ClientError> {
    let (list, _) = projects(target).await?;
    let (groups, _) = project_groups(target).await?;
    let id = resolve_grouped_project(&list, project)?.id;
    let destination = if group == "none" {
        None
    } else {
        Some(resolve_group(&groups, group)?.clone())
    };
    let layout = moved_layout(
        &list,
        &groups,
        id,
        destination.as_ref().map(|found| found.id),
    );
    let body = serde_json::to_string(&layout).expect("並びは必ず JSON にできる");
    write_ok(
        target,
        "PUT",
        "/api/projects/layout",
        Some(http::Payload::json(body)),
    )
    .await?;
    Ok((id, destination))
}

/// いまの並びから、`project` を `destination` の末尾へ移した丸ごとの並びを組む。
fn moved_layout(
    list: &[protocol::ws::ProjectView],
    groups: &[protocol::ws::ProjectGroupView],
    project: uuid::Uuid,
    destination: Option<uuid::Uuid>,
) -> server_core::project_groups::Layout {
    let members = |group: Option<uuid::Uuid>| -> Vec<uuid::Uuid> {
        let mut ids: Vec<uuid::Uuid> = list
            .iter()
            .filter(|view| view.kind == protocol::ws::ProjectKind::Project)
            .filter(|view| view.id != project)
            // 一覧に無いグループを指す枠は、グループなしとして扱う
            .filter(|view| {
                view.group_id
                    .filter(|id| groups.iter().any(|known| known.id == *id))
                    == group
            })
            .map(|view| view.id)
            .collect();
        if group == destination {
            ids.push(project);
        }
        ids
    };
    server_core::project_groups::Layout {
        groups: groups
            .iter()
            .map(|group| server_core::project_groups::LayoutGroup {
                id: group.id,
                project_ids: members(Some(group.id)),
            })
            .collect(),
        ungrouped: members(None),
    }
}

/// グループへ入れる・外す枠を、ID の前方一致で引く。設定フォルダの枠は断る。
fn resolve_grouped_project<'a>(
    list: &'a [protocol::ws::ProjectView],
    prefix: &str,
) -> Result<&'a protocol::ws::ProjectView, ClientError> {
    let ids: Vec<String> = list.iter().map(|view| view.id.to_string()).collect();
    let found = &list[pick_by_prefix(prefix, &ids, "PJT 枠", "project ls")?];
    if found.kind == protocol::ws::ProjectKind::Harness {
        return Err(ClientError::Refused {
            status: 400,
            message: "設定フォルダはグループに入れられません".to_string(),
        });
    }
    Ok(found)
}

/// グループを、名前の完全一致か ID の前方一致で引く。
fn resolve_group<'a>(
    groups: &'a [protocol::ws::ProjectGroupView],
    spec: &str,
) -> Result<&'a protocol::ws::ProjectGroupView, ClientError> {
    let fixed = server_core::project_groups::HARNESS_GROUP_NAME;
    if spec == fixed {
        return Err(ClientError::Refused {
            status: 400,
            message: format!(
                "「{fixed}」は固定のグループです。入る枠は種類で決まり、名前を変える・消す・\
                 入れる・外すはできません"
            ),
        });
    }
    if let Some(found) = groups.iter().find(|group| group.name == spec) {
        return Ok(found);
    }
    let ids: Vec<String> = groups.iter().map(|group| group.id.to_string()).collect();
    pick_by_prefix(spec, &ids, "グループ", "project group list").map(|at| &groups[at])
}

fn pick_by_prefix(
    prefix: &str,
    ids: &[String],
    what: &str,
    list_command: &str,
) -> Result<usize, ClientError> {
    let borrowed: Vec<&str> = ids.iter().map(String::as_str).collect();
    match output::resolve_prefix(prefix, &borrowed) {
        Ok(id) => Ok(borrowed
            .iter()
            .position(|each| *each == id)
            .expect("解けた ID は一覧にある")),
        Err(output::PrefixError::Empty) => Err(空の識別子(what)),
        Err(output::PrefixError::NotFound) => Err(ClientError::Refused {
            status: 404,
            message: format!(
                "`{prefix}` に当たる{what}は見つかりません。一覧は `agentdashboard {list_command}`"
            ),
        }),
        Err(output::PrefixError::Ambiguous(hits)) => Err(ClientError::Refused {
            status: 409,
            message: format!("`{prefix}` に当たる{what}が {} 件あります", hits.len()),
        }),
    }
}

/// `session reorder`（`PUT /api/sessions/order`）。**1つの枠の中だけ**を丸ごと送る。
///
/// 枠を名指すのは、**枠をまたいだ移動をやらない**ため（要件の「やらないこと」）。
/// 宛先を要求に書いておけば、その枠に居ないカードは受け手が断れる。
pub async fn session_reorder(
    target: &Target,
    host: &str,
    path: &str,
    prefixes: &[String],
) -> Result<Vec<String>, ClientError> {
    let (list, _) = sessions(target).await?;
    let ids: Vec<String> = list.iter().map(|meta| meta.card_id.to_string()).collect();

    let mut resolved = Vec::with_capacity(prefixes.len());
    for prefix in prefixes {
        resolved.push(resolve_card(prefix, &ids)?);
    }

    let body = serde_json::json!({ "host": host, "path": path, "card_ids": resolved }).to_string();
    write_ok(
        target,
        "PUT",
        "/api/sessions/order",
        Some(http::Payload::json(body)),
    )
    .await?;
    Ok(resolved)
}

/// `file_modes` の値（`md=editor,html=editor` の並び）を写像へ読む。
///
/// **丸ごと置き換える形にしてある。** サーバは値ごと差し替えるので、1組だけ渡すと
/// **残りが黙って消える**——「足す」に見えて「置き換える」のがいちばん危ない形なので、
/// **並びで全部を書かせる**。空文字は「1つも無い」＝全部消す。
///
/// # なぜここで断るのか
///
/// **綴りの検査をサーバまで往復させない**（`motion_quiet` と同じ理由）。引数の誤りは
/// exit 2 の族に収まり、通信の失敗（1）と見分けが付く。
///
/// そして**ビュアーを持たない拡張子に「見る」を選ばれたら断る**。画面側は
/// **選べないものを出さない**形にしてあるので（`web/src/lib/fileMode.ts`）、
/// **CLI だけが黙って受けると食い違う**——受け取った利用者は「設定したのに効かない」
/// としか見えない。
fn file_modes_map(value: &str) -> Result<serde_json::Map<String, serde_json::Value>, String> {
    let mut 対応 = serde_json::Map::new();
    for 組 in value.split(',').map(str::trim).filter(|組| !組.is_empty()) {
        let (拡張子, 見せ方) = 組.split_once('=').ok_or_else(|| {
            format!("`file_modes` は 拡張子=見せ方 の並びです（`{組}` は読めません）")
        })?;
        let 拡張子 = 拡張子.trim();
        let 見せ方 = 見せ方.trim();
        if 拡張子.is_empty() {
            return Err("`file_modes` に空の拡張子は指定できません".to_string());
        }
        if 拡張子.starts_with('.') {
            return Err(format!(
                "`file_modes` の拡張子に先頭の . は付けないでください（`{拡張子}` が入っています）"
            ));
        }
        if 拡張子.chars().any(|c| c.is_ascii_uppercase()) {
            return Err(format!(
                "`file_modes` の拡張子は小文字で指定してください（`{拡張子}` が入っています）"
            ));
        }
        if !server_core::db::settings::FILE_MODE_CHOICES.contains(&見せ方) {
            return Err(format!(
                "`file_modes` の見せ方は {} のどちらかです（`{拡張子}` に `{見せ方}` が入っています）",
                server_core::db::settings::FILE_MODE_CHOICES.join(" / ")
            ));
        }
        if 見せ方 == "viewer" && !ビュアーがある(拡張子) {
            return Err(format!(
                "`{拡張子}` にビュアーはありません（`viewer` を選んでも編集の面で開きます）。\
                 ビュアーを持つのは md / markdown / html / htm / svg です"
            ));
        }
        対応.insert(
            拡張子.to_string(),
            serde_json::Value::String(見せ方.to_string()),
        );
    }
    Ok(対応)
}

/// `writable_roots` の値（絶対パスの並び）を読む。
///
/// **持ち出し（`ACCOUNT_KEYS`）に入っていないことと、CLI から触れないことは別の軸である。**
/// 持ち出しから外したのは**別の機械で同じ文字列が別の場所を指す**からであって、
/// **この機械で変えられないという話ではない**。画面（`WritableRootsCard`）から変えられる
/// ものが CLI から変えられないと、「画面でできることは CLI でもできる」が崩れる。
///
/// `file_modes` と同じく**丸ごと置き換える**（サーバが値ごと差し替える）。空文字は全部消す。
fn writable_roots_list(value: &str) -> Result<Vec<serde_json::Value>, String> {
    let mut 一覧 = Vec::new();
    for 場所 in value
        .split(',')
        .map(str::trim)
        .filter(|場所| !場所.is_empty())
    {
        if !場所.starts_with('/') {
            return Err(format!(
                "`writable_roots` には絶対パスを指定してください（`{場所}` が入っています）"
            ));
        }
        一覧.push(serde_json::Value::String(場所.to_string()));
    }
    Ok(一覧)
}

/// その拡張子がビュアーを持つか。**表は [`protocol::fs`] に1つだけ**あるので、
/// ここでは綴りを持たずに種別で見分ける。
fn ビュアーがある(拡張子: &str) -> bool {
    matches!(
        protocol::fs::kind_of(&format!("x.{拡張子}")),
        protocol::fs::FileKind::Markdown
            | protocol::fs::FileKind::Html
            | protocol::fs::FileKind::Svg
    )
}

/// `settings set` の本文を組み立てる（CLI設計§12-1）。**触った1項目だけ**を持つ JSON。
///
/// 純関数にしてあるのは「1項目だけが載っている」ことを机の上で確かめるため。
/// 知らないキー・読めない値は、受け付ける形の一覧を添えて断る（引数の誤り＝exit 2 の族）。
pub fn settings_update_body(key: &str, value: &str) -> Result<String, String> {
    const BOOL_KEYS: [&str; 3] = [
        "always_bypass_permissions",
        "project_autostart_session",
        server_core::db::settings::LIGHT_SESSIONS,
    ];
    // **メモの2つは綴りを直書きせず定数で指す。** 上の3つは古くからの直書きだが、
    // ここを増やすたびに綴りが2箇所へ散る——`ACCOUNT_KEYS` 側と食い違っても
    // コンパイルは通ってしまう
    const NUMBER_KEYS: [&str; 5] = [
        "sync_interval_secs",
        "screen_interval_ms",
        "scrollback_lines",
        server_core::db::settings::MEMO_RETENTION_DAYS,
        server_core::db::settings::MEMO_MAX_BYTES,
    ];
    let listing = "受け付けるキー：always_bypass_permissions / project_autostart_session / light_sessions（true・false）、sync_interval_secs / screen_interval_ms / scrollback_lines / memo_retention_days / memo_max_bytes（数値）、motion_quiet（lively・calm・still）、lan_password（文字列）、file_modes（md=editor,html=editor の並び）、writable_roots（絶対パスの並び）、file_view_max_bytes（3MB・5GB のような書き方かバイト数。default で既定へ）、image_upload_max_bytes（10MB・100MB のような書き方かバイト数。default で既定へ）";
    let json_value = if BOOL_KEYS.contains(&key) {
        match value {
            "true" => serde_json::Value::Bool(true),
            "false" => serde_json::Value::Bool(false),
            other => {
                return Err(format!(
                    "`{key}` の値は true か false です（`{other}` は読めません）"
                ));
            }
        }
    } else if NUMBER_KEYS.contains(&key) {
        let number: u64 = value
            .parse()
            .map_err(|_| format!("`{key}` の値は数値です（`{value}` は読めません）"))?;
        serde_json::Value::Number(number.into())
    } else if key == server_core::db::settings::MOTION_QUIET {
        // **綴りの検査はサーバに任せない。** ここで断れば「引数の誤り＝exit 2」の族に
        // 収まる（サーバまで往復すると 400 になり、通信の失敗と見分けが付かない）
        if !server_core::db::settings::MOTION_QUIET_CHOICES.contains(&value) {
            return Err(format!(
                "`{key}` の値は {} のどれかです（`{value}` は読めません）",
                server_core::db::settings::MOTION_QUIET_CHOICES.join(" / ")
            ));
        }
        serde_json::Value::String(value.to_string())
    } else if key == server_core::db::settings::FILE_VIEW_MAX_BYTES {
        file_view_limit_value(value)?
    } else if key == server_core::db::settings::IMAGE_UPLOAD_MAX_BYTES {
        image_upload_limit_value(value)?
    } else if key == server_core::db::settings::FILE_MODES {
        serde_json::Value::Object(file_modes_map(value)?)
    } else if key == server_core::db::settings::WRITABLE_ROOTS {
        serde_json::Value::Array(writable_roots_list(value)?)
    } else if key == "lan_password" {
        serde_json::Value::String(value.to_string())
    } else {
        return Err(format!("`{key}` というキーは知りません。{listing}"));
    };
    Ok(serde_json::json!({ key: json_value }).to_string())
}

/// `settings set file_view_max_bytes <値>` の値を読む
/// （`ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§8-2）。
///
/// 受けるのは「`3MB`・`5GB` のような書き方（**2進**で読む。大小文字と空白は問わない）」
/// 「バイト数」「`default`（既定へ戻す）」。**選択肢に無い値はここで断る**——`motion_quiet` と
/// 同じく、サーバまで往復すると 400 になり通信の失敗と見分けが付かない（exit 2 の族に収める）。
/// 選択肢の綴りは `FILE_VIEW_LIMIT_CHOICES` と `limit_label` から組む（直書きしない）。
fn file_view_limit_value(value: &str) -> Result<serde_json::Value, String> {
    use protocol::fs::{FILE_VIEW_LIMIT_CHOICES, limit_label};
    let key = server_core::db::settings::FILE_VIEW_MAX_BYTES;
    let squeezed: String = value
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_ascii_lowercase();
    if squeezed == "default" {
        return Ok(serde_json::Value::String("default".to_string()));
    }
    let scaled = |digits: &str, unit: u64| digits.parse::<u64>().ok()?.checked_mul(unit);
    let bytes = if let Some(digits) = squeezed.strip_suffix("gb") {
        scaled(digits, 1024 * 1024 * 1024)
    } else if let Some(digits) = squeezed.strip_suffix("mb") {
        scaled(digits, 1024 * 1024)
    } else {
        scaled(&squeezed, 1)
    };
    match bytes {
        Some(bytes) if FILE_VIEW_LIMIT_CHOICES.contains(&bytes) => {
            Ok(serde_json::Value::Number(bytes.into()))
        }
        _ => {
            let choices = FILE_VIEW_LIMIT_CHOICES
                .iter()
                .map(|bytes| format!("{}（{bytes}）", limit_label(*bytes)))
                .collect::<Vec<_>>()
                .join(" / ");
            Err(format!(
                "`{key}` の値は次のどれかです：{choices}、または default（既定へ戻す）。\
                 3MB・5GB のような書き方かバイト数で指定します（`{value}` は読めません）"
            ))
        }
    }
}

/// `settings set image_upload_max_bytes <値>` の値を読む（追加要件）。
///
/// [`file_view_limit_value`] と同じ作り（`20MB`・`100MB` のような書き方・バイト数・`default`）。
/// 選択肢は `IMAGE_UPLOAD_LIMIT_CHOICES` の5つ。**選択肢に無い値はここで断る**。`gb` の読みは
/// 残してある（`1GB` は選択肢に無いので断られる）。
fn image_upload_limit_value(value: &str) -> Result<serde_json::Value, String> {
    use protocol::fs::{IMAGE_UPLOAD_LIMIT_CHOICES, limit_label};
    let key = server_core::db::settings::IMAGE_UPLOAD_MAX_BYTES;
    let squeezed: String = value
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_ascii_lowercase();
    if squeezed == "default" {
        return Ok(serde_json::Value::String("default".to_string()));
    }
    let scaled = |digits: &str, unit: u64| digits.parse::<u64>().ok()?.checked_mul(unit);
    let bytes = if let Some(digits) = squeezed.strip_suffix("gb") {
        scaled(digits, 1024 * 1024 * 1024)
    } else if let Some(digits) = squeezed.strip_suffix("mb") {
        scaled(digits, 1024 * 1024)
    } else {
        scaled(&squeezed, 1)
    };
    match bytes {
        Some(bytes) if IMAGE_UPLOAD_LIMIT_CHOICES.contains(&bytes) => {
            Ok(serde_json::Value::Number(bytes.into()))
        }
        _ => {
            let choices = IMAGE_UPLOAD_LIMIT_CHOICES
                .iter()
                .map(|bytes| format!("{}（{bytes}）", limit_label(*bytes)))
                .collect::<Vec<_>>()
                .join(" / ");
            Err(format!(
                "`{key}` の値は次のどれかです：{choices}、または default（既定へ戻す）。\
                 20MB・100MB のような書き方かバイト数で指定します（`{value}` は読めません）"
            ))
        }
    }
}

/// `settings set image_upload_max_bytes` の前に、接続先がこの設定を持っているかを1回読む。
///
/// **答えに `image_upload` が無ければ送らずに断る。** 古いサーバは知らない欄を黙って捨てて
/// 200 を返すので、確かめずに送ると「変えました」と嘘をつく（[`file_view_limit_before`] と同じ）。
pub async fn image_upload_limit_before(target: &Target) -> Result<(), ClientError> {
    let raw = settings_raw(target).await?;
    let view: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|err| ClientError::BadUrl(format!("答えを読めません: {err}")))?;
    if view["image_upload"]["max_bytes"].as_u64().is_some() {
        return Ok(());
    }
    Err(ClientError::Refused {
        status: 200,
        message: "接続先のダッシュボードは版が古く、入力欄から送る画像の上限を持っていません。\
                  サーバを新しくしてください"
            .to_string(),
    })
}

/// `settings set file_view_max_bytes` の前に、いま効いている上限を1回読む（設計§8-2）。
///
/// **答えに `file_view` が無ければ送らずに断る。** 古いサーバは知らない欄を黙って捨てて
/// 200 を返すので、確かめずに送ると「変えました」と嘘をつく。
pub async fn file_view_limit_before(target: &Target) -> Result<u64, ClientError> {
    let raw = settings_raw(target).await?;
    let view: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|err| ClientError::BadUrl(format!("答えを読めません: {err}")))?;
    view["file_view"]["max_bytes"]
        .as_u64()
        .ok_or_else(|| ClientError::Refused {
            status: 200,
            message: "接続先のダッシュボードは版が古く、ファイル閲覧の上限を持っていません。\
                      サーバを新しくしてください"
                .to_string(),
        })
}

/// 上限を変えた後に標準エラーへ出す警告の行（設計§8-2。**保存の後**に出す）。
///
/// 新しい値は PUT の答え（`after_raw`）の `file_view.max_bytes` から取る——`default` で
/// 戻したときも、実際に効いた値で判定できる。規則は `server_core::file_view::warnings_for`
/// （画面と同じ1か所）。答えの欄が読めなければ何も出さない。
pub fn file_view_warning_lines(before: u64, after_raw: &str) -> Vec<String> {
    use server_core::file_view::{WARN_FROM_BYTES, Warning, warnings_for};
    let Ok(view) = serde_json::from_str::<serde_json::Value>(after_raw) else {
        return Vec::new();
    };
    let file_view = &view["file_view"];
    let Some(after) = file_view["max_bytes"].as_u64() else {
        return Vec::new();
    };
    let via_server = file_view["via_server"].as_bool().unwrap_or(false);
    let cloud = file_view["cloud"].as_object();
    warnings_for(after, before, via_server, cloud.is_some())
        .into_iter()
        .map(|warning| match warning {
            Warning::ViaServer => format!(
                "警告：サーバを介す構成で上限を {} 以上にしました。開いたファイルの転送量が増えます。\
                 モバイル回線で見るときは通信量に注意してください",
                protocol::fs::limit_label(WARN_FROM_BYTES)
            ),
            Warning::MeteredCloud => {
                let name = cloud
                    .and_then(|cloud| cloud.get("name"))
                    .and_then(|name| name.as_str())
                    .unwrap_or("クラウド");
                let source = match cloud
                    .and_then(|cloud| cloud.get("source"))
                    .and_then(|source| source.as_str())
                {
                    Some("dmi") => "DMI",
                    Some("config") => "設定ファイル",
                    Some(other) => other,
                    None => "判定",
                };
                format!(
                    "警告：このサーバは {name} の上で動いていると判定しています（{source}）。\
                     従量課金の契約なら、転送量が請求に乗ります"
                )
            }
        })
        .collect()
}

/// `settings set`（`PUT /api/settings`）。応答は更新後の設定（解釈せずそのまま返す）。
pub async fn settings_set(target: &Target, body: String) -> Result<String, ClientError> {
    write_ok(
        target,
        "PUT",
        "/api/settings",
        Some(http::Payload::json(body)),
    )
    .await
}

/// `settings export`。サーバが作った持ち出しファイルの中身をそのまま返す。
pub async fn settings_export(target: &Target) -> Result<String, ClientError> {
    http::fetch_ok(target, "/api/settings/export").await
}

/// `settings import`（`POST /api/settings/import`）。本文は生のまま渡す——検査も
/// 「全部通るか、1つも入れないか」もサーバの仕事（持ち出し設計）。
pub async fn settings_import(target: &Target, body: String) -> Result<String, ClientError> {
    write_ok(
        target,
        "POST",
        "/api/settings/import",
        Some(http::Payload::json(body)),
    )
    .await
}

/// `version select`（`PUT /api/versions/selected`）。**予約であって、その瞬間には
/// 何も起きない**（CICD設計）。428 は「確かめられないが、明示すれば進める」の合図なので、
/// 進め方（`--confirm-unverified`）を添えて断る。
pub async fn version_select(
    target: &Target,
    version: &str,
    confirm_unverified: bool,
) -> Result<String, ClientError> {
    let body = serde_json::json!({
        "version": version,
        "confirm_unverified": confirm_unverified,
    })
    .to_string();
    let (status, text) = http::request(
        target,
        "PUT",
        "/api/versions/selected",
        Some(http::Payload::json(body)),
    )
    .await?;
    if status == 428 {
        return Err(ClientError::Refused {
            status,
            message: format!(
                "{}\n進めてよければ `--confirm-unverified` を付けてください",
                text.trim()
            ),
        });
    }
    if (200..300).contains(&status) {
        Ok(text)
    } else {
        Err(ClientError::from_status(status, text))
    }
}

/// `version unselect`（`DELETE /api/versions/selected`）。
pub async fn version_unselect(target: &Target) -> Result<String, ClientError> {
    write_ok(target, "DELETE", "/api/versions/selected", None).await
}

/// `version install`（`POST /api/versions/{版}/install`）。202＝背景で走る。
pub async fn version_install(target: &Target, version: &str) -> Result<String, ClientError> {
    let path = format!("/api/versions/{}/install", http::percent_encode(version));
    write_ok(target, "POST", &path, None).await
}

/// `version rm`（`DELETE /api/versions/{版}`）。
pub async fn version_remove(target: &Target, version: &str) -> Result<String, ClientError> {
    let path = format!("/api/versions/{}", http::percent_encode(version));
    write_ok(target, "DELETE", &path, None).await
}

/// `version restart` の門：**生きたカード（終了していないもの）の数**。
///
/// 画面が出している `stranded_cards` を使わないのは、あちらが「接続中のカード」を
/// 数えるため——ローカルモードでは**終了済みの抜け殻まで**入ってしまい、守る相手が
/// 居ないのに止まる道具になる。落とすと道連れになるのは走っている claude だけなので、
/// `積み残し_運用` 項目11 の言葉どおり「生きたカード」で数える。
pub async fn alive_cards(target: &Target) -> Result<Vec<String>, ClientError> {
    let (list, _) = sessions(target).await?;
    Ok(list
        .iter()
        .filter(|meta| !matches!(meta.status, protocol::SessionStatus::Ended { .. }))
        .map(|meta| meta.card_id.to_string())
        .collect())
}

/// 生きたカードが1枚でもあれば、件数を言って断る。
///
/// **`version restart` と `host compact run` が共用する。** どちらも「落とすと走っている
/// claude が道連れになる」操作で、**文面を2つ持つと片方を直したとき静かに食い違う**。
/// [`version_restart`] の doc が言う「判定の実装をここ1箇所に集める」の延長である。
///
/// **数えた結果で実際に止まる**（PJTガイドライン「現物の状態を数えるとき」）。
/// `force` のときだけ、生きたまま落とすことを承知で素通しする。
pub async fn refuse_if_alive(target: &Target, force: bool) -> Result<(), ClientError> {
    if force {
        return Ok(());
    }
    let alive = alive_cards(target).await?;
    if alive.is_empty() {
        return Ok(());
    }
    let ids: Vec<&str> = alive
        .iter()
        .map(|id| output::short_id(id.as_str()))
        .collect();
    Err(ClientError::Refused {
        status: 409,
        message: format!(
            "生きたセッションが {} 本あります（{}）。落とすと道連れになります。それでも落とすなら --force",
            alive.len(),
            ids.join(", ")
        ),
    })
}

/// `version restart`（`POST /api/versions/restart`）。
///
/// 断り方は [`refuse_if_alive`] が持つ（`host compact run` と同じ文面を使うため）。
pub async fn version_restart(target: &Target, force: bool) -> Result<String, ClientError> {
    refuse_if_alive(target, force).await?;
    write_ok(target, "POST", "/api/versions/restart", None).await
}

/// 前方一致の解決を、CLI の断り方（終了コード1・候補つき）へ写す。
fn resolve_card(prefix: &str, ids: &[String]) -> Result<String, ClientError> {
    let borrowed: Vec<&str> = ids.iter().map(String::as_str).collect();
    match output::resolve_prefix(prefix, &borrowed) {
        Ok(id) => Ok(id.to_string()),
        Err(output::PrefixError::Empty) => Err(空の識別子("カード")),
        Err(output::PrefixError::NotFound) => Err(ClientError::Refused {
            status: 404,
            message: format!(
                "`{prefix}` に当たるカードは見つかりません。一覧は `agentdashboard session ls`"
            ),
        }),
        Err(output::PrefixError::Ambiguous(hits)) => Err(ClientError::Refused {
            status: 409,
            message: format!(
                "`{prefix}` は複数のカードに当たります。どれかまで打ってください：\n  {}",
                hits.join("\n  ")
            ),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 分けて届いた写しは1つの追記にまとまる() {
        let card = CardId::new();
        let node = |id: &str| protocol::TreeNode {
            id: protocol::NodeId(id.to_string()),
            parent: None,
            node: protocol::Node::AssistantText {
                text: id.to_string(),
                error: false,
            },
            ts: 1,
            branch: 0,
        };
        let part = |ids: &[&str], more: Option<bool>| ServerMessage::TranscriptAppend {
            card_id: card,
            nodes: ids.iter().map(|id| node(id)).collect(),
            snapshot: Some(true),
            more,
        };
        let mut partial = Vec::new();

        // 作り直しは、溜めかけを捨てる
        assert!(follow_event(&mut partial, card, part(&["古い"], Some(true))).is_none());
        let reset = ServerMessage::TranscriptReset {
            card_id: card,
            history_through_ms: None,
        };
        assert!(matches!(
            follow_event(&mut partial, card, reset),
            Some(Ok(FollowEvent::Reset))
        ));

        assert!(follow_event(&mut partial, card, part(&["a", "b"], Some(true))).is_none());
        let Some(Ok(FollowEvent::Append { nodes, raw })) =
            follow_event(&mut partial, card, part(&["c"], None))
        else {
            panic!("最後の便で追記が出ること");
        };
        assert_eq!(nodes, [node("a"), node("b"), node("c")]);
        assert_eq!(
            serde_json::from_str::<ServerMessage>(&raw).unwrap(),
            part(&["a", "b", "c"], None),
            "--json の1行は、分けずに届いたときと同じ形"
        );
    }

    // --- 接続先の解決（テスト計画F2「接続先の解決」） ---

    #[test]
    fn ipv6の直書きは角括弧のまま分解される() {
        // 素朴に最後のコロンで割ると `::1` を「ホスト `::`・ポート 1」と読み、
        // 別の相手へ黙って繋ぎに行く（コードレビュー対応7）
        let target = Target::from_url("http://[::1]:8787").expect("読めること");
        assert_eq!(target.host(), "::1");
        assert_eq!(target.port(), 8787);
        assert_eq!(target.authority(), "[::1]:8787", "組み直しでも囲み直すこと");

        // ポートを省いたら約束事のとおり（http は 80・https は 443）
        let bare = Target::from_url("http://[::1]").expect("読めること");
        assert_eq!((bare.host(), bare.port()), ("::1", 80));
        assert_eq!(bare.authority(), "[::1]", "既定のポートは書かない");

        let tls = Target::from_url("https://[::1]").expect("読めること");
        assert_eq!((tls.host(), tls.port()), ("::1", 443));
        assert_eq!(tls.ws_url(), "wss://[::1]/ws");

        // 角括弧の無い IPv6 は、繋ぎ先を推測せずに書き方を案内して断る
        let err = Target::from_url("http://::1").expect_err("断ること");
        assert_eq!(err.exit_code(), 2, "引数の誤りとして扱う");
        assert!(
            format!("{err}").contains("[::1]"),
            "書き方を示すこと: {err}"
        );
    }

    #[test]
    fn 札と接続先の環境変数は箱へ転送される接頭辞を避けている() {
        // `scripts/cargo` は `AGENTDASHBOARD_*` を丸ごとビルドの箱へ転送する（CLI設計§5-4）。
        // その名前にすると、開発者が手元で export した札がテストにも製品の経路にも混ざる。
        // 定数を変えた人がこの罠に気づけるよう、名前そのものを機械で見張る
        assert!(
            !SERVER_ENV.starts_with("AGENTDASHBOARD"),
            "実際: {SERVER_ENV}"
        );
        assert!(
            !TOKEN_ENV.starts_with("AGENTDASHBOARD"),
            "実際: {TOKEN_ENV}"
        );
    }

    #[test]
    fn 札は接続先のデバッグ表示に写らない() {
        // `{:?}` はエラーメッセージやログへそのまま流れうる。札の平文が紛れ込む
        // 経路を作らない（CLI設計§5-4「ファイルへは保存しない」と同じ守り）
        let target = Target::from_url("http://127.0.0.1:8787")
            .expect("読めること")
            .with_token(Some("adp_himitsu".to_string()));
        let debug = format!("{target:?}");
        assert!(!debug.contains("adp_himitsu"), "実際: {debug}");
    }

    #[test]
    fn 平文の接続先からは素のwebsocketが導かれる() {
        let target = Target::from_url("http://127.0.0.1:8787").expect("読めること");
        assert_eq!(target.ws_url(), "ws://127.0.0.1:8787/ws");
        assert!(!target.tls());
    }

    #[test]
    fn 暗号化の接続先からは暗号化のwebsocketが導かれる() {
        let target = Target::from_url("https://dash.example.com").expect("読めること");
        assert_eq!(target.ws_url(), "wss://dash.example.com/ws");
        assert!(target.tls());
    }

    #[test]
    fn 末尾の区切りが付いていてもパスは二重にならない() {
        let target = Target::from_url("https://dash.example.com/").expect("読めること");
        assert_eq!(target.ws_url(), "wss://dash.example.com/ws");
        assert_eq!(target.request_path("/api/sessions"), "/api/sessions");
    }

    #[test]
    fn ポートを省いた暗号化の接続先は既定の四四三として扱われる() {
        let target = Target::from_url("https://dash.example.com").expect("読めること");
        assert_eq!(target.port(), 443);
        // 既定のポートは Host ヘッダにも URL にも書かない
        assert_eq!(target.authority(), "dash.example.com");
    }

    #[test]
    fn 接続先を指定したときは設定ファイルを読みに行かない() {
        // 設定が壊れていても外のサーバは叩ける、が仕様（CLI設計§4-1）。
        // 読みに行ったらここで落ちる閉包を渡して、呼ばれないことを確かめる
        let target = Target::resolve(Some("http://10.0.0.5:9000"), None, || {
            panic!("設定ファイルを読みに行ってはいけない")
        })
        .expect("解決できること");
        assert_eq!(target.http_url(), "http://10.0.0.5:9000");
    }

    #[test]
    fn 引数と環境変数の両方があるときは引数が勝つ() {
        let target = Target::resolve(
            Some("http://from-arg:1111"),
            Some("http://from-env:2222"),
            || panic!("設定ファイルを読みに行ってはいけない"),
        )
        .expect("解決できること");
        assert_eq!(target.host(), "from-arg");
        assert_eq!(target.port(), 1111);
    }

    #[test]
    fn 指定が無ければ設定のポートでループバックへ向かう() {
        let target = Target::resolve(None, None, || Ok(8787)).expect("解決できること");
        assert_eq!(target.http_url(), "http://127.0.0.1:8787");
    }

    #[test]
    fn 知らない形の接続先は引数の誤りとして断られる() {
        let err = Target::from_url("ftp://example.com").expect_err("断られること");
        assert_eq!(err.exit_code(), 2);
    }

    // --- 終了コード（テスト計画F2「終了コード」） ---

    #[test]
    fn 断られたときの終了コードは一になる() {
        let err = ClientError::from_status(400, "駄目".to_string());
        assert_eq!(err.exit_code(), 1);
    }

    #[test]
    fn 引数の誤りの終了コードは二になる() {
        // clap が自分で断るときの既定も 2。こちらで作る引数エラーをそれに揃える
        assert_eq!(ClientError::BadUrl("駄目".to_string()).exit_code(), 2);
    }

    #[test]
    fn 時間切れの終了コードは三になり断られたと区別される() {
        let timeout = ClientError::Timeout {
            what: "応答の待ち".to_string(),
            secs: 30,
            note: None,
        };
        let refused = ClientError::from_status(404, String::new());
        assert_eq!(timeout.exit_code(), 3);
        // **1 と 3 が別**であることがこの表の要点（CLI設計§10-3）。同じにすると
        // 「確かめられなかっただけ」の操作をエージェントが送り直す経路ができる
        assert_ne!(timeout.exit_code(), refused.exit_code());
    }

    #[test]
    fn 繋げないときの終了コードは四になる() {
        let unreachable = ClientError::Unreachable {
            target: "http://127.0.0.1:8787".to_string(),
            detail: "connection refused".to_string(),
        };
        assert_eq!(unreachable.exit_code(), 4);
        // DB が応じない（503）も「待って再試行」の族なので同じ 4
        assert_eq!(ClientError::from_status(503, String::new()).exit_code(), 4);
    }

    // --- 状態コードから言葉へ（テスト計画F2「状態コードから言葉へ」） ---

    #[test]
    fn 認証切れは札が要ると案内される() {
        let err = ClientError::from_status(401, String::new());
        let text = err.to_string();
        assert!(text.contains("札"), "札の案内が無い: {text}");
        assert!(text.contains("ADASH_TOKEN"), "渡し方の案内が無い: {text}");
    }

    #[test]
    fn 権限なしと存在なしは同じ言葉になる() {
        // 言い分けると ID の総当たりで「存在する」ことだけを調べられる（CLI設計§6-4）。
        // **こちらから言い添える言葉が1つ**であることを見る——本文が空なら同じ言葉になる
        let forbidden = ClientError::from_status(403, String::new()).to_string();
        let missing = ClientError::from_status(404, String::new()).to_string();
        assert_eq!(forbidden, missing);
        // サーバが同じ本文を返す組（保護された資源への総当たり）は、通しても同じ言葉のまま
        let with_body_a = ClientError::from_status(403, "見つかりません".to_string()).to_string();
        let with_body_b = ClientError::from_status(404, "見つかりません".to_string()).to_string();
        assert_eq!(with_body_a, with_body_b);
    }

    #[test]
    fn サーバが理由を言っている断りはそのまま通る() {
        // 版や設定の 403 は「なぜ駄目か」を本文で言う（例：127.0.0.1 からだけ）。
        // こちらの一言で上書きすると、次の一手が分からなくなる（フェーズ2 の精緻化）
        let text = ClientError::from_status(
            403,
            "版の切り替えは管理者のアカウントだけができます".to_string(),
        )
        .to_string();
        assert!(
            text.contains("管理者のアカウント"),
            "理由が消えている: {text}"
        );
    }

    #[test]
    fn 記録が応じないときはその旨が言葉になる() {
        let text = ClientError::from_status(503, String::new()).to_string();
        assert!(text.contains("いま記録を読めません"), "言葉が違う: {text}");
    }

    // --- settings set の本文（テスト計画F3「設定・版・アカウント」の単体側） ---

    #[test]
    fn 設定の本文は触った一項目だけを持つ() {
        // **触っていない項目が混ざると、別のタブで変えた値を巻き戻す**（設計§12-1）。
        // 1項目だけであることを、キーの数そのもので確かめる
        let body = settings_update_body("sync_interval_secs", "60").expect("組めること");
        let value: serde_json::Value = serde_json::from_str(&body).expect("JSON であること");
        let object = value.as_object().expect("オブジェクトであること");
        assert_eq!(object.len(), 1, "触っていない項目が混ざっている: {body}");
        assert_eq!(object["sync_interval_secs"], 60);
    }

    #[test]
    fn 知らない設定キーは受け付ける一覧を添えて断られる() {
        let err = settings_update_body("そんなキー", "1").expect_err("断られること");
        assert!(err.contains("受け付けるキー"), "一覧が無い: {err}");
    }

    #[test]
    fn トグルの値が読めなければ直し方つきで断られる() {
        let err =
            settings_update_body("always_bypass_permissions", "yes").expect_err("断られること");
        assert!(err.contains("true か false"), "直し方が無い: {err}");
    }

    /// **アカウントの設定は、全件が CLI からも触れること**（カード設計§12-1）。
    ///
    /// ここには `ACCOUNT_KEYS` とは別に、この関数だけが持つキーの表がある。設計は
    /// 「アカウントの設定に載せれば `settings set` へ自動で乗る」と書いていたが、
    /// **乗らない**——表を直し忘れると、画面からは変えられるのに CLI だけが
    /// 「そのキーは知りません」と断る形になり、**それを数えている場所が1つも無かった**。
    ///
    /// このテストがその見張りにあたる。キーを足した人は、ここで落ちて気づく。
    ///
    /// 名前に `CLI` と書けないのは、日本語のテスト名に ASCII 大文字を混ぜると
    /// `non_snake_case` が落とすため（PJTガイドライン）。
    #[test]
    fn アカウントの設定は全件がコマンドラインからも触れる() {
        use server_core::db::settings;
        // 検査を通る値を、キーの型ごとに1つずつ用意する。**値そのものは何でもよく、
        // 見たいのは「キーを知っているか」だけ**
        let 通る値 = |key: &str| -> &'static str {
            match key {
                settings::ALWAYS_BYPASS_PERMISSIONS
                | settings::PROJECT_AUTOSTART_SESSION
                | settings::LIGHT_SESSIONS => "true",
                settings::MOTION_QUIET => settings::DEFAULT_MOTION_QUIET,
                // 容量は下限が 1MiB なので "20" では通らない。**桁の違う値が要る**
                settings::MEMO_MAX_BYTES => "1073741824",
                // 写像なので「拡張子=見せ方」の並び。**ビュアーを持つ拡張子を
                // エディタで開く**のが、唯一選ぶ余地のある組み合わせ
                settings::FILE_MODES => "md=editor",
                _ => "20",
            }
        };
        for key in settings::ACCOUNT_KEYS {
            let body = settings_update_body(key, 通る値(key))
                .unwrap_or_else(|err| panic!("`{key}` を CLI が知らない: {err}"));
            let value: serde_json::Value = serde_json::from_str(&body).expect("JSON であること");
            let object = value.as_object().expect("オブジェクトであること");
            assert_eq!(object.len(), 1, "触っていない項目が混ざっている: {body}");
            assert!(object.contains_key(key), "キーが違う: {body}");
        }
    }

    // --- ファイル閲覧の上限（`ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§8-2） ---

    fn 上限の本文(value: &str) -> Result<serde_json::Value, String> {
        let body = settings_update_body("file_view_max_bytes", value)?;
        let value: serde_json::Value = serde_json::from_str(&body).expect("JSON であること");
        let object = value.as_object().expect("オブジェクトであること");
        assert_eq!(object.len(), 1, "触っていない項目が混ざっている: {body}");
        Ok(object["file_view_max_bytes"].clone())
    }

    #[test]
    fn 上限は2進の書き方とバイト数とdefaultを受ける() {
        assert_eq!(上限の本文("3MB").unwrap(), 3_145_728u64);
        assert_eq!(上限の本文("5gb").unwrap(), 5_368_709_120u64);
        assert_eq!(上限の本文(" 1 GB ").unwrap(), 1_073_741_824u64);
        assert_eq!(上限の本文("3145728").unwrap(), 3_145_728u64);
        assert_eq!(上限の本文("default").unwrap(), "default");
        // 16個は全部、バイト数でも選択肢の名前（"20 GB"）でも通る
        for bytes in protocol::fs::FILE_VIEW_LIMIT_CHOICES {
            assert_eq!(上限の本文(&bytes.to_string()).unwrap(), bytes);
            let label = protocol::fs::limit_label(bytes);
            assert_eq!(
                上限の本文(&label).unwrap(),
                bytes,
                "選択肢の名前 {label} を読めること"
            );
        }
    }

    #[test]
    fn 上限は選択肢に無い値を送る前に断る() {
        for bad in ["2MB", "21GB", "0", "3.5MB", "3KB", "abc", ""] {
            let err = 上限の本文(bad).expect_err(&format!("`{bad}` は断ること"));
            assert!(
                err.contains("`file_view_max_bytes` の値は次のどれか"),
                "理由が読めない: {err}"
            );
            assert!(
                err.contains("20 GB（21474836480）"),
                "選択肢の一覧が無い: {err}"
            );
        }
        // 知らないキーの断り文の一覧にも載る
        let err = settings_update_body("no_such_key", "1").expect_err("知らないキーは断る");
        assert!(err.contains("file_view_max_bytes"), "一覧に無い: {err}");
    }

    // --- 入力欄から送る画像の上限（追加要件） ---

    fn 画像の上限の本文(value: &str) -> Result<serde_json::Value, String> {
        let body = settings_update_body("image_upload_max_bytes", value)?;
        let value: serde_json::Value = serde_json::from_str(&body).expect("JSON であること");
        let object = value.as_object().expect("オブジェクトであること");
        assert_eq!(object.len(), 1, "触っていない項目が混ざっている: {body}");
        Ok(object["image_upload_max_bytes"].clone())
    }

    #[test]
    fn 画像の上限は2進の書き方とバイト数とdefaultを受ける() {
        assert_eq!(画像の上限の本文("20MB").unwrap(), 20_971_520u64);
        assert_eq!(画像の上限の本文(" 100 mb ").unwrap(), 104_857_600u64);
        assert_eq!(画像の上限の本文("10485760").unwrap(), 10_485_760u64);
        assert_eq!(画像の上限の本文("default").unwrap(), "default");
        for bytes in protocol::fs::IMAGE_UPLOAD_LIMIT_CHOICES {
            assert_eq!(画像の上限の本文(&bytes.to_string()).unwrap(), bytes);
            let label = protocol::fs::limit_label(bytes);
            assert_eq!(
                画像の上限の本文(&label).unwrap(),
                bytes,
                "選択肢の名前 {label} を読めること"
            );
        }
    }

    #[test]
    fn 画像の上限は選択肢に無い値を送る前に断る() {
        for bad in ["2MB", "15MB", "1GB", "0", "3.5MB", "abc", ""] {
            let err = 画像の上限の本文(bad).expect_err(&format!("`{bad}` は断ること"));
            assert!(
                err.contains("`image_upload_max_bytes` の値は次のどれか"),
                "理由が読めない: {err}"
            );
            assert!(
                err.contains("100 MB（104857600）"),
                "選択肢の一覧が無い: {err}"
            );
        }
        let err = settings_update_body("no_such_key", "1").expect_err("知らないキーは断る");
        assert!(err.contains("image_upload_max_bytes"), "一覧に無い: {err}");
    }

    #[test]
    fn 画像の上限は持ち出しの対象のキーに入らない() {
        // ACCOUNT_KEYS を全部通す試験（`ACCOUNT_KEYS` の全キーを CLI が知っていること）とは別。
        // こちらは `settings set` が知っていて、持ち出しには乗らないことを見る
        assert!(
            settings_update_body("image_upload_max_bytes", "20MB").is_ok(),
            "CLI が知らない"
        );
        assert!(
            !server_core::db::settings::ACCOUNT_KEYS
                .contains(&server_core::db::settings::IMAGE_UPLOAD_MAX_BYTES)
        );
    }

    fn 上限の答え(max_bytes: u64, via_server: bool, cloud: serde_json::Value) -> String {
        serde_json::json!({
            "file_view": { "max_bytes": max_bytes, "via_server": via_server, "cloud": cloud }
        })
        .to_string()
    }

    #[test]
    fn 上限の警告は上げるときだけ_サーバからクラウドの順に出る() {
        const MB: u64 = 1024 * 1024;
        let none = serde_json::Value::Null;
        let ec2 = serde_json::json!({ "name": "Amazon EC2", "source": "dmi" });
        let config = serde_json::json!({ "name": "設定で指定", "source": "config" });

        // ① サーバ・クラウド無し・3 MB → 10 MB で1行
        let lines = file_view_warning_lines(3 * MB, &上限の答え(10 * MB, true, none.clone()));
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert!(lines[0].contains("サーバを介す"), "{lines:?}");
        assert!(lines[0].contains("5 MB 以上"), "{lines:?}");
        // ② サーバ・クラウドあり（DMI）で2行、順はサーバ→クラウド
        let lines = file_view_warning_lines(3 * MB, &上限の答え(10 * MB, true, ec2));
        assert_eq!(lines.len(), 2, "{lines:?}");
        assert!(lines[0].contains("サーバを介す"), "{lines:?}");
        assert!(
            lines[1].contains("Amazon EC2") && lines[1].contains("（DMI）"),
            "{lines:?}"
        );
        // ③ ローカル・クラウドあり（設定ファイル）でクラウドの1行だけ
        let lines = file_view_warning_lines(3 * MB, &上限の答え(10 * MB, false, config.clone()));
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert!(lines[0].contains("（設定ファイル）"), "{lines:?}");
        // ④ ローカル・クラウド無しは出ない
        assert!(
            file_view_warning_lines(3 * MB, &上限の答え(10 * MB, false, none.clone())).is_empty()
        );
        // ⑤ 下げるときは出ない
        assert!(file_view_warning_lines(10 * MB, &上限の答え(5 * MB, true, config)).is_empty());
        // ⑥ 5 MB 未満へ上げるときは出ない
        assert!(file_view_warning_lines(MB, &上限の答え(3 * MB, true, none)).is_empty());
        // ⑦ `file_view` の無い答え（古いサーバ）でも落ちない
        assert!(file_view_warning_lines(MB, "{}").is_empty());
        assert!(file_view_warning_lines(MB, "読めない").is_empty());
    }

    #[test]
    fn 見せ方の並びは丸ごと置き換える形で読まれる() {
        let body =
            settings_update_body("file_modes", "md=editor, html=editor").expect("組めること");
        let value: serde_json::Value = serde_json::from_str(&body).expect("JSON であること");
        let 対応 = value["file_modes"].as_object().expect("写像であること");
        assert_eq!(対応.len(), 2, "並びが全部載っていない: {body}");
        assert_eq!(対応["md"], "editor");
        assert_eq!(対応["html"], "editor");
    }

    #[test]
    fn 見せ方を空にすると全部消える() {
        let body = settings_update_body("file_modes", "").expect("組めること");
        let value: serde_json::Value = serde_json::from_str(&body).expect("JSON であること");
        assert_eq!(
            value["file_modes"]
                .as_object()
                .expect("写像であること")
                .len(),
            0,
            "空にならない: {body}"
        );
    }

    /// **ビュアーを持たない拡張子に「見る」を選ばれたら断る。** 画面は選べないものを
    /// 出さない形なので、**CLI だけ黙って受けると食い違う**（受けた側は「設定したのに
    /// 効かない」としか見えない）。
    #[test]
    fn ビュアーの無い拡張子に見るを選ぶと断られる() {
        let err = settings_update_body("file_modes", "rs=viewer").expect_err("断られること");
        assert!(err.contains("ビュアーはありません"), "理由が無い: {err}");
        assert!(err.contains("md"), "どれなら選べるかが無い: {err}");
        // **エディタなら通る**——断る検査しか無いと、全部断るよう壊れていても緑になる
        settings_update_body("file_modes", "rs=editor").expect("エディタは通ること");
        settings_update_body("file_modes", "md=viewer").expect("ビュアーを持つ側は通ること");
    }

    #[test]
    fn 見せ方の綴りと拡張子の形は直し方つきで断られる() {
        for (値, 手掛かり) in [
            ("md", "拡張子=見せ方"),
            ("md=みる", "viewer"),
            (".md=editor", "先頭の ."),
            ("MD=editor", "小文字"),
            ("=editor", "空の拡張子"),
        ] {
            let err = settings_update_body("file_modes", 値).expect_err("断られること");
            assert!(err.contains(手掛かり), "{値}: 直し方が無い: {err}");
        }
    }

    /// **持ち出しに入っていないことと、CLI から触れないことは別である。**
    /// 画面（`WritableRootsCard`）から変えられる以上、CLI からも変えられる必要がある。
    #[test]
    fn 書ける場所は絶対パスの並びで受ける() {
        let body =
            settings_update_body("writable_roots", "/home/u/notes, /dev/app").expect("組めること");
        let value: serde_json::Value = serde_json::from_str(&body).expect("JSON であること");
        let 一覧 = value["writable_roots"].as_array().expect("並びであること");
        assert_eq!(一覧.len(), 2, "並びが全部載っていない: {body}");
        assert_eq!(一覧[0], "/home/u/notes");

        let body = settings_update_body("writable_roots", "").expect("組めること");
        let value: serde_json::Value = serde_json::from_str(&body).expect("JSON であること");
        assert_eq!(value["writable_roots"].as_array().expect("並び").len(), 0);

        // 相対パスはサーバまで往復させずに断る（引数の誤り＝exit 2 の族）
        let err = settings_update_body("writable_roots", "notes").expect_err("断られること");
        assert!(err.contains("絶対パス"), "直し方が無い: {err}");
    }

    #[test]
    fn 静けさの段は3値以外を断る() {
        // サーバまで往復させない。**引数の誤りは exit 2 の族**で、通信の失敗（1）とは
        // 区別が付く形にしておく
        let err = settings_update_body("motion_quiet", "quiet").expect_err("断られること");
        assert!(err.contains("lively"), "直し方が無い: {err}");
        for 段 in server_core::db::settings::MOTION_QUIET_CHOICES {
            settings_update_body("motion_quiet", 段).unwrap_or_else(|err| panic!("{段}: {err}"));
        }
    }
}
