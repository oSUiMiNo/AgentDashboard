//! 画面と CLI の口の対応台帳の見張り（CLI設計§11）。
//!
//! 要件「以降の開発で画面に口を足したら CLI も追従する」を、文書ではなく**実コードと
//! 食い違うと落ちる台帳**として持つ。`swallowed.toml` と同じ手口である（文書だけでは
//! 腐る。§11-1）。ブラウザが叩ける口——WebSocket の `ClientMessage` と REST——を
//! ソースから数え上げ、`cli_surface.toml` の行と突き合わせる。
//!
//! # なぜ正規表現ではなく文字単位の走査か
//!
//! `.route("/api/projects", get(api_list).post(api_add))` のように**1つのパスに動詞が
//! 2つ**付く形があり、行単位の正規表現は片方を取りこぼす（§11-3）。`swallowed.rs` が
//! 同じ理由で文字単位の走査にしているので、括弧の対応を数える書き方に揃えた。
//! ただしコードは共有しない——あちらの `code_mask` は式の綴りが欲しくて**文字列を
//! 潰す**が、こちらはパスが文字列の中に居るので**文字列を残してコメントだけ潰す**。
//! 目的が逆である。

#![allow(non_snake_case)]

use std::collections::BTreeSet;

/// 台帳の本体。コンパイル時に埋め込む（実行時にパスを探して読み損ねる形を作らない）。
const LEDGER: &str = include_str!("cli_surface.toml");

/// 鍵の内側のルータを持つファイル（§11-3）。`require_identity` を通る口はこの5つの
/// 外には無い。
///
/// **「増えたら『口の数が設計から動いていない』が先に落ちて気づける」は、既に載って
/// いるファイルへ足したときだけ成り立つ。** 一覧に無い新しいファイルへルータを書くと
/// 走査対象にならないので、口の数も増えず**何も落ちない**。そちらは
/// `ルータを持つファイルが全部どれかの一覧に載っている` が捕まえる。
const 鍵の内側: &[&str] = &[
    "crates/server-core/src/lib.rs",
    "crates/core/src/settings_api.rs",
    "crates/core/src/versions_api.rs",
    "crates/core/src/compact_api.rs",
    "crates/core/src/open_api.rs",
    "crates/core/src/compactions_api.rs",
    "crates/server-core/src/account.rs",
];

/// 鍵の外側の口を持つファイル（§3-2）。**載せない判断ごと台帳に残す**ための対象。
/// `/agent/ws`（gateway）と `/hook/…`（hooks.rs）は PC 側の受け口であって
/// 画面の口ではないので、範囲外（§11-3）。
const 鍵の外側: &[&str] = &[
    "crates/server-core/src/auth.rs",
    "crates/server-core/src/client_logs.rs",
];

/// ルータを持つことを**承知のうえで**台帳の対象外にしているファイル。
///
/// ここに書いてあるものは「画面の口ではない」ので数えない。**一覧に書くこと自体が
/// 判断の記録**であり、`ルータを持つファイルが全部どれかの一覧に載っている` が
/// 「知らないうちに増えたファイル」と区別するために読む。
const 走査の対象外: &[&str] = &[
    // PC 側の受け口（§11-3）。ブラウザは叩かない
    "crates/server-core/src/gateway.rs",
    "crates/session-host-core/src/hooks.rs",
    // 試験用の擬似サーバ。製品には出ない
    "crates/testkit/src/lib.rs",
];

/// REST として数えない口。`/ws` は WebSocket の入口そのもので、そこを流れる操作は
/// kind = "ws" の13行が数える。
const REST以外: &[&str] = &["/ws"];

/// `ClientMessage` の置き場所。
const WS_SOURCE: &str = "crates/protocol/src/ws.rs";

/// `HostResources` の置き場所。**ブラウザ側の写しは `web/src/lib/reviveBudget.ts`。**
const RESOURCES_SOURCE: &str = "crates/protocol/src/lib.rs";

/// アカウント分離の総当たりの置き場所。
const TENANCY_SOURCE: &str = "crates/server-core/tests/tenancy.rs";

/// 口の数の固定（設計§1-1「新しい口を1つも作らない」）。CLI はブラウザの席に
/// 座るだけなので、この作業列で口は1つも増えない。**口を増やす設計判断をしたとき
/// だけ**、意識してこの数字を上げる。
// 2026-09-05：枝分かれで1口増やした（ブランチ設計§2-1）。**段取りはサーバが持つ**ので、
// ブラウザと CLI は同じ1通を送るだけで済む
// 2026-12-18：エフォートの切替（`SetEffort`）で1口増やした。**モデルの切替（`SetModel`）と
// 同じ形の口**で、鍵の内側・持ち主の門（`target_card`）を通る。CLI は `session effort`
// 2026-12-20：構造化ビューから確認（質問・権限確認・プラン承認）に答える口（`AnswerPrompt`）で
// 1口増やした（操作の強化 設計§2-3）。**鍵の内側・持ち主の門（`target_card`）を通る**。
// CLI は `session answer`（いまの確認を読むのは `session prompt`。既存の `GET /api/sessions`
// の応答の1欄を読むだけで、口は増えない）
// 2026-12-20：構造化ビューの rewind（`Rewind`）で1口増やした（操作の強化 設計§4-4）。
// **鍵の内側・持ち主の門（`target_card`）を通る**。結果は `RewindOutcome` の知らせで返る。
// CLI は `session rewind`
// 2026-12-21：画面の中継の台から押すキー（`RelayKey`）で1口増やした（レビュー対応 A2）。
// 押した中継がまだ出ているかを向こう側が確かめてから送る。**鍵の内側・持ち主の門
// （`target_card`）を通る**。CLI は端末へ直接送る `session key` があるので載せない
const WS_VARIANTS: usize = 25;
// 2026-09-05：知らせ（ベル）で4口増やした（トーストとベル設計§6-1・§10-3）。
// 一覧・既読・1件消し・全消し。**消す道の2口は §10-3 が要求している**——
// ベルに溜めたものを消せないと、上限で流れるまで消えない
// 2026-09-05：LAN の別端末から開ける番号で1口増やした（LANアドレス設計§5）。
// **鍵の内側**——機械のアドレスは、外から誰でも読めてよいものではない
// 2026-09-13：メモの画像の掃除で1口増やした（メモ設計§10-2）。**鍵の内側**——
// 他人の機械のファイルを消せる口なので、帰属を必ず通す（tenancy に総当たりを1本足した）
// 2026-09-13：全体メモの画像で3口増やした（置く・読む・掃く。メモ設計§10-1 の【決着】）。
// **鍵の内側**——アカウントに属するものなので、記録の側でも account で絞る
// 2026-09-13：ファイルを書き戻す口を1つ増やした（`ファイルビュアにエディタ機能を追加`
// 設計§2-1）。**鍵の内側**——利用者の機械へ書く口なので、帰属を必ず通す。読む口
// （`GET /api/hosts/{host}/file`）と同じパスに動詞を足した形で、資源は同じ・向きが逆
// 2026-11-23：エクスプローラ・VSCode で開く口で2口増やした（`サイドバーにエクスプローラで
// 開くボタンが欲しい` 設計§4）。**鍵の内側**——親PC の画面に窓を出す口なので、鍵を通った
// 相手にだけ許す
// 2026-12-01：フォルダとファイルの作成・名前変更で2口増やした
// （`フォルダとファイルを追加できるようにしてほしい` 設計§5-1）。**鍵の内側**——
// 利用者の機械の中身を変える口なので、素通しにしてよい理由が無い
// 2026-12-18：PJT 追加シートの「フォルダを探す」が PC 全体のフォルダを探せるようにする口
// （`GET /api/hosts/{host}/dir/search`）で1口増やした。**鍵の内側**——利用者の機械の
// フォルダ名を返す口なので、素通しにしてよい理由が無い
// 2026-12-28：PJT のグループで5口増やした（一覧・作る・名前を変える・消す・並びの丸ごと
// 差し替え）。**鍵の内側**——アカウントに属するもので、記録の側でも account で絞る
const INSIDE_DOORS: usize = 55;
const OUTSIDE_DOORS: usize = 5;

/// tenancy.rs の総当たりの本数。口が増えないなら総当たりも増えない（§1-1）。
/// enforcement を足したときだけ意識して上げる。
///
/// 32 本目（2026-10-01）：番号付きの頼みの控え（寝ているカードばかりなのに、メモリ不足で
/// セッションを起こせない 実装レビュー第7回 Astra 3・4）。口は増えていない——控えを持ち主の門を
/// 通した頼みにだけ作り、答えを他のアカウントへ引かせない、という確かめを1本足した
///
/// 33 本目（2026-10-01）：外した印をアカウントごとに持つ（同 実装レビュー第9回 Astra 1）。口は
/// 増えていない——他人のカードを外したと報告しても、記録にも外した印にも触らない確かめを1本足した
///
/// 34 本目（2026-11-23）：ファイルの窓読み（ファイル閲覧の上限を設定から変え、大きいものは
/// 流し読みする 設計§12-2）。口は増えていない（`GET /api/hosts/{host}/file` の `as=range`）——
/// 他人の PC への窓読みが 404 で、自分の PC へはサーバが決めた上限が運ばれる確かめを1本足した
///
/// 35 本目（2026-11-30）：PC の在否の便（`AgentPresence`）。口は増えていない——他のアカウントの
/// PC の繋がった・切れたことが、自分のブラウザへ配られない確かめを1本足した
///
/// 36 本目（2026-11-30）：眠っているカードへの操作の断り。口は増えていない——自分の眠っている
/// カードへは理由つきで断り、他人のカードには「眠っている」と言い分けない確かめを1本足した
///
/// 37・38 本目（2026-12-01）：ファイルの作成・改名（`フォルダとファイルを追加できるように
/// してほしい` 設計§5-2）。**口を2つ増やしたので総当たりも増える**——他人の PC 宛ては 404 で、
/// 自分の PC 宛ては根が運ばれて通り、作る口を名乗らない PC は 409 で問いを投げない、の2本
///
/// 39 本目（2026-12-28）：PJT のグループ。**口を5つ増やしたので総当たりも増える**——他人の
/// グループと枠への操作は、知らないものと同じ 404 で、相手の記録が動かない
const TENANCY_TESTS: usize = 39;

/// `command` に書ける群の先頭語。誤記（存在しない群）を機械で捕まえる。
const 群: &[&str] = &[
    "session", "project", "notice", "host", "settings", "version", "account", "logs",
    // メモは**セッションの下に置かない**（メモ設計§12-2）。`session memo` にすると
    // 全体メモがセッションの下に来てしまう——宛先が引数であるという形を、
    // コマンド名の側でも通す
    "memo",
    // 群を持たない単発のコマンド（LANアドレス設計§6）。**先頭語がそのままコマンド名**
    "address",
];

/// 理由として認めない逃げ文句（`swallowed.rs` と同じ一覧）。
const 逃げ文句: &[&str] = &[
    "不要",
    "問題ない",
    "問題なし",
    "TODO",
    "とくに無し",
    "特に無し",
];

/// 理由の最低の長さ（文字）。1語で済ませられないようにする。
const REASON_MIN_CHARS: usize = 12;

/// ルータの動詞。`axum::routing::delete(..)` の完全修飾は最後の語で見る
/// （account.rs が実際にこの綴りで書いている）。
const 動詞: &[&str] = &["get", "post", "put", "delete", "patch", "head"];

// ---------------------------------------------------------------------------
// 走査
// ---------------------------------------------------------------------------

/// コメントを空白へ潰す。**文字列リテラルは残す**——route のパスは文字列の中に居る。
/// 文字列の中の `//` をコメントと読まないために、状態を持って歩く。
fn strip_comments(source: &str) -> String {
    let chars: Vec<char> = source.chars().collect();
    let mut out = String::with_capacity(source.len());
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '/' && chars.get(i + 1) == Some(&'/') {
            while i < chars.len() && chars[i] != '\n' {
                out.push(' ');
                i += 1;
            }
        } else if c == '/' && chars.get(i + 1) == Some(&'*') {
            let mut depth = 1;
            out.push_str("  ");
            i += 2;
            while i < chars.len() && depth > 0 {
                if chars[i] == '/' && chars.get(i + 1) == Some(&'*') {
                    depth += 1;
                    out.push_str("  ");
                    i += 2;
                } else if chars[i] == '*' && chars.get(i + 1) == Some(&'/') {
                    depth -= 1;
                    out.push_str("  ");
                    i += 2;
                } else {
                    out.push(if chars[i] == '\n' { '\n' } else { ' ' });
                    i += 1;
                }
            }
        } else if c == '"' {
            out.push(c);
            i += 1;
            while i < chars.len() {
                if chars[i] == '\\' {
                    out.push('\\');
                    if let Some(&escaped) = chars.get(i + 1) {
                        out.push(escaped);
                    }
                    i += 2;
                    continue;
                }
                out.push(chars[i]);
                if chars[i] == '"' {
                    i += 1;
                    break;
                }
                i += 1;
            }
        } else if c == '\'' {
            // 文字リテラルだけ消費し、ライフタイムの ' はそのまま流す
            let next = chars.get(i + 1).copied();
            if next == Some('\\') {
                out.push(c);
                i += 1;
                while i < chars.len() {
                    if chars[i] == '\\' {
                        out.push('\\');
                        if let Some(&escaped) = chars.get(i + 1) {
                            out.push(escaped);
                        }
                        i += 2;
                        continue;
                    }
                    out.push(chars[i]);
                    if chars[i] == '\'' {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
            } else if chars.get(i + 2) == Some(&'\'') {
                out.push(c);
                out.push(next.unwrap_or(' '));
                out.push('\'');
                i += 3;
            } else {
                out.push(c);
                i += 1;
            }
        } else {
            out.push(c);
            i += 1;
        }
    }
    out
}

/// 最初の `#[cfg(test)]` から下を切り捨てる（`swallowed.rs` と同じ作法）。
fn 製品側(clean: &str) -> &str {
    match clean.find("#[cfg(test)]") {
        Some(pos) => &clean[..pos],
        None => clean,
    }
}

/// `from` 以降で `needle` が最初に現れる位置。
fn find_from(hay: &[char], from: usize, needle: &str) -> Option<usize> {
    let needle: Vec<char> = needle.chars().collect();
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    (from..=hay.len() - needle.len()).find(|&i| hay[i..i + needle.len()] == needle[..])
}

/// `at` の開き `"` から文字列を読み、（中身, 閉じの次の位置）を返す。
fn 文字列(chars: &[char], at: usize) -> (String, usize) {
    let mut out = String::new();
    let mut i = at + 1;
    while i < chars.len() {
        match chars[i] {
            '\\' => {
                if let Some(&escaped) = chars.get(i + 1) {
                    out.push(escaped);
                }
                i += 2;
            }
            '"' => return (out, i + 1),
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    panic!("閉じられていない文字列（走査器が読めない書き方が入った）");
}

/// `at` の開き括弧から対応する閉じまで飛ばし、閉じの次の位置を返す。
fn 対応を飛ばす(chars: &[char], at: usize, open: char, close: char) -> usize {
    assert_eq!(
        chars.get(at),
        Some(&open),
        "開き {open:?} の位置から呼ぶこと"
    );
    let mut depth = 0usize;
    let mut i = at;
    while i < chars.len() {
        let c = chars[i];
        if c == '"' {
            i = 文字列(chars, i).1;
            continue;
        }
        if c == open {
            depth += 1;
        } else if c == close {
            depth -= 1;
            if depth == 0 {
                return i + 1;
            }
        }
        i += 1;
    }
    panic!("対応する {close:?} が見つからない（走査器が読めない書き方が入った）");
}

/// `.route(...)` から（動詞, パス）の組を全部拾う。
///
/// 呼び出しの括弧を深さで辿り、**深さ1**に現れた `get(`／`post(`／… だけを動詞と
/// 数える——`get(a).post(b)` の2動詞1パスを取りこぼさず、ハンドラ名の中の `get` は
/// 深さ2に居るので数えない。パスは深さ1の最初の文字列リテラル。
fn scan_routes(source: &str) -> Vec<(String, String)> {
    let clean = strip_comments(source);
    let clean = 製品側(&clean);
    let chars: Vec<char> = clean.chars().collect();
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(pos) = find_from(&chars, from, ".route(") {
        let mut i = pos + ".route(".len();
        from = i;
        let mut depth = 1usize;
        let mut path: Option<String> = None;
        let mut ident = String::new();
        let mut methods: Vec<String> = Vec::new();
        while i < chars.len() && depth > 0 {
            let c = chars[i];
            match c {
                '"' => {
                    let (text, next) = 文字列(&chars, i);
                    if depth == 1 && path.is_none() {
                        path = Some(text);
                    }
                    ident.clear();
                    i = next;
                    continue;
                }
                '(' => {
                    let last = ident.rsplit("::").next().unwrap_or("");
                    if depth == 1 && 動詞.contains(&last) {
                        methods.push(last.to_uppercase());
                    }
                    depth += 1;
                    ident.clear();
                }
                ')' => {
                    depth -= 1;
                    ident.clear();
                }
                c if c.is_alphanumeric() || c == '_' || c == ':' => ident.push(c),
                _ => ident.clear(),
            }
            i += 1;
        }
        let Some(path) = path else {
            panic!(
                ".route の第1引数に文字列のパスが見つからない（走査器が読めない書き方が入った）"
            );
        };
        for method in methods {
            out.push((method, path.clone()));
        }
    }
    out
}

/// `pub enum ClientMessage { … }` の variant 名を拾う。doc コメントは
/// `strip_comments` が消し、属性と variant の本文は括弧の対応で飛ばす。
fn scan_variants(source: &str) -> Vec<String> {
    let clean = strip_comments(source);
    let clean = 製品側(&clean);
    let chars: Vec<char> = clean.chars().collect();
    let start =
        find_from(&chars, 0, "pub enum ClientMessage").expect("pub enum ClientMessage が居ること");
    let mut i = start;
    while chars.get(i) != Some(&'{') {
        i += 1;
    }
    i += 1;
    let mut out = Vec::new();
    while i < chars.len() {
        while i < chars.len() && chars[i].is_whitespace() {
            i += 1;
        }
        match chars.get(i) {
            Some('}') | None => break,
            Some(',') => i += 1,
            Some('#') => {
                let mut j = i + 1;
                while chars.get(j) != Some(&'[') {
                    j += 1;
                }
                i = 対応を飛ばす(&chars, j, '[', ']');
            }
            Some(&c) if c.is_alphanumeric() || c == '_' => {
                let mut name = String::new();
                while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_') {
                    name.push(chars[i]);
                    i += 1;
                }
                out.push(name);
                while i < chars.len() && chars[i].is_whitespace() {
                    i += 1;
                }
                match chars.get(i) {
                    Some('{') => i = 対応を飛ばす(&chars, i, '{', '}'),
                    Some('(') => i = 対応を飛ばす(&chars, i, '(', ')'),
                    _ => {}
                }
            }
            Some(&other) => {
                panic!("variant の並びに知らない字 {other:?}（走査器が読めない書き方が入った）")
            }
        }
    }
    out
}

/// variant 名を serde の札（snake_case）にする。`rename_all = "snake_case"` の写し。
fn snake_case(name: &str) -> String {
    let mut out = String::new();
    for (i, c) in name.chars().enumerate() {
        if c.is_uppercase() {
            if i > 0 {
                out.push('_');
            }
            out.extend(c.to_lowercase());
        } else {
            out.push(c);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// ファイルの集め方
// ---------------------------------------------------------------------------

/// cargo workspace の根（`server/`）。`crates/core` から2つ上（`swallowed.rs` と同じ）。
fn server_root() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .expect("server の下")
        .to_path_buf()
}

/// リポジトリの根。`web/` はワークスペースの外に居る。
fn repo_root() -> std::path::PathBuf {
    server_root()
        .parent()
        .expect("リポジトリの根")
        .to_path_buf()
}

fn 読む(rel: &str) -> String {
    let path = server_root().join(rel);
    std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("{} を読めること: {e}", path.display()))
}

/// 鍵の内側の（動詞, パス）。ローカルとサーバで同じ口を二重に定義している箇所
/// （settings_api の `routes` と `server_routes`）は、集合にして1口へ畳む——台帳が
/// 数えるのは**口**であって、定義の箇所ではない。
fn 内側の口() -> BTreeSet<(String, String)> {
    let mut out = BTreeSet::new();
    for file in 鍵の内側 {
        for (method, path) in scan_routes(&読む(file)) {
            if REST以外.contains(&path.as_str()) {
                continue;
            }
            out.insert((method, path));
        }
    }
    out
}

/// 鍵の外側の（動詞, パス）。
fn 外側の口() -> BTreeSet<(String, String)> {
    let mut out = BTreeSet::new();
    for file in 鍵の外側 {
        for pair in scan_routes(&読む(file)) {
            out.insert(pair);
        }
    }
    out
}

/// 画面（ブラウザ）が叩ける口の全体。台帳と突き合わせる（kind, target）の形。
fn 画面の口() -> BTreeSet<(String, String)> {
    let mut out = BTreeSet::new();
    for variant in scan_variants(&読む(WS_SOURCE)) {
        out.insert(("ws".to_string(), format!("ClientMessage::{variant}")));
    }
    for (method, path) in 内側の口().into_iter().chain(外側の口()) {
        out.insert(("rest".to_string(), format!("{method} {path}")));
    }
    out
}

// ---------------------------------------------------------------------------
// 台帳
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct Entry {
    kind: String,
    target: String,
    command: Option<String>,
    skip: bool,
    reason: Option<String>,
}

fn 台帳(text: &str) -> Vec<Entry> {
    let table: toml::Table = text
        .parse()
        .expect("cli_surface.toml が TOML として読めること");
    assert_eq!(
        table.len(),
        1,
        "台帳のトップレベルは [[entry]] だけにする（見つかったキー: {:?}）",
        table.keys().collect::<Vec<_>>()
    );
    let list = table
        .get("entry")
        .and_then(toml::Value::as_array)
        .expect("[[entry]] の並びであること");
    list.iter()
        .map(|value| {
            let item = value.as_table().expect("entry はテーブルであること");
            for key in item.keys() {
                assert!(
                    ["kind", "target", "command", "skip", "reason"].contains(&key.as_str()),
                    "知らないキー {key:?}。台帳の形は cli_surface.toml の頭のコメントを見る"
                );
            }
            Entry {
                kind: item
                    .get("kind")
                    .and_then(toml::Value::as_str)
                    .expect("kind は文字列であること")
                    .to_string(),
                target: item
                    .get("target")
                    .and_then(toml::Value::as_str)
                    .expect("target は文字列であること")
                    .to_string(),
                command: item
                    .get("command")
                    .and_then(toml::Value::as_str)
                    .map(str::to_string),
                skip: item
                    .get("skip")
                    .and_then(toml::Value::as_bool)
                    .unwrap_or(false),
                reason: item
                    .get("reason")
                    .and_then(toml::Value::as_str)
                    .map(str::to_string),
            }
        })
        .collect()
}

/// 台帳の約束（§11-4）を破っている行の一覧。空なら約束どおり。
fn 約束破り(entries: &[Entry]) -> Vec<String> {
    let mut out = Vec::new();
    for entry in entries {
        let 誰 = format!("{} {}", entry.kind, entry.target);
        if !["ws", "rest"].contains(&entry.kind.as_str()) {
            out.push(format!("{誰}: kind は ws か rest のどちらか"));
        }
        match (&entry.command, entry.skip) {
            (Some(_), true) => out.push(format!(
                "{誰}: command と skip は排他。CLI へ写したなら command、載せない判断なら skip"
            )),
            (None, false) => out.push(format!(
                "{誰}: command も skip も無い。写したか、載せない判断をしたか、どちらかを書く"
            )),
            (Some(command), false) => {
                if entry.reason.is_some() {
                    out.push(format!(
                        "{誰}: command の行に reason は書かない。説明が要るのは載せない判断のほうだけ"
                    ));
                }
                for piece in command.split(" / ") {
                    let head = piece.split_whitespace().next().unwrap_or("");
                    if !群.contains(&head) {
                        out.push(format!(
                            "{誰}: command の先頭語 {head:?} は実在の群ではない（{群:?}）"
                        ));
                    }
                }
            }
            (None, true) => match &entry.reason {
                None => out.push(format!(
                    "{誰}: skip には reason が要る。書けないなら、載せない判断を考え直す"
                )),
                Some(reason) => {
                    if reason.chars().count() < REASON_MIN_CHARS {
                        out.push(format!(
                            "{誰}: reason が短すぎる（{REASON_MIN_CHARS}文字以上で、なぜ載せないのかを書く）"
                        ));
                    }
                    if let Some(hit) = 逃げ文句.iter().find(|word| reason.contains(*(*word))) {
                        out.push(format!(
                            "{誰}: reason に逃げ文句 {hit:?} が居る。なぜ載せないのかを書く"
                        ));
                    }
                }
            },
        }
    }
    for pair in entries.windows(2) {
        let a = (&pair[0].kind, &pair[0].target);
        let b = (&pair[1].kind, &pair[1].target);
        if a >= b {
            out.push(format!(
                "並び順: {} {} の次に {} {} が来ている。kind → target の昇順に並べ直す（swallowed.toml と同じ約束）",
                a.0, a.1, b.0, b.1
            ));
        }
    }
    out
}

/// 失敗の出力に貼れる形（`swallowed.rs` と同じ作法）。**command は空**にして出す——
/// 空のままでは約束の検査で落ちるので、書き手が判断を書き込むまで緑にならない。
fn 貼れる形(kind: &str, target: &str) -> String {
    format!(
        "\n[[entry]]\nkind = \"{kind}\"\ntarget = \"{target}\"\ncommand = \"\"   # CLI での叩き方。載せない判断なら command を消して skip = true と reason を書く\n"
    )
}

// ---------------------------------------------------------------------------
// 検査
// ---------------------------------------------------------------------------

#[test]
fn 台帳と画面の口が一致する() {
    let entries = 台帳(LEDGER);
    let mut 台帳側 = BTreeSet::new();
    for entry in &entries {
        assert!(
            台帳側.insert((entry.kind.clone(), entry.target.clone())),
            "台帳に {} {} が2回居る",
            entry.kind,
            entry.target
        );
    }
    let 実物 = 画面の口();
    let 台帳に無い: Vec<_> = 実物.difference(&台帳側).collect();
    let 実物に無い: Vec<_> = 台帳側.difference(&実物).collect();
    if !台帳に無い.is_empty() {
        let 骨組み: String = 台帳に無い
            .iter()
            .map(|(kind, target)| 貼れる形(kind, target))
            .collect();
        panic!(
            "画面の口が {} 件、台帳に載っていない。CLI で叩けるようにして command を書くか、\
             載せない判断なら skip = true と reason を書いて \
             server/crates/core/tests/cli_surface.toml へ足すこと:\n{骨組み}",
            台帳に無い.len()
        );
    }
    assert!(
        実物に無い.is_empty(),
        "台帳に載っているが実物に見つからない口: {実物に無い:?}。口を消したのなら台帳からも消す\
         ——「載せない判断」とは違い、無い口は書かない。口は在るのに見つからないなら走査器が壊れている"
    );
}

#[test]
fn 台帳のすべての行が約束を守っている() {
    let broken = 約束破り(&台帳(LEDGER));
    assert!(
        broken.is_empty(),
        "台帳が約束（設計§11-4）を破っている:\n{}",
        broken.join("\n")
    );
}

#[test]
fn 口の数が設計から動いていない() {
    let variants = scan_variants(&読む(WS_SOURCE));
    assert_eq!(
        variants.len(),
        WS_VARIANTS,
        "ClientMessage が {WS_VARIANTS} 種から動いている。口を増やす設計判断をしたのなら、\
         この数字・台帳・4箇所同期（ガイドライン）をまとめて動かすこと。いまの顔ぶれ: {variants:?}"
    );
    let inside = 内側の口();
    assert_eq!(
        inside.len(),
        INSIDE_DOORS,
        "鍵の内側の REST が {INSIDE_DOORS} 口から動いている。口を増やす設計判断をしたのなら、\
         この数字と台帳をまとめて動かすこと。いまの顔ぶれ: {inside:?}"
    );
    let outside = 外側の口();
    assert_eq!(
        outside.len(),
        OUTSIDE_DOORS,
        "鍵の外側の口が {OUTSIDE_DOORS} から動いている。素通しの口は増やさないのが原則\
         （サーバ設計§8-2）。いまの顔ぶれ: {outside:?}"
    );
    let tenancy = strip_comments(&読む(TENANCY_SOURCE));
    let count = tenancy.matches("#[tokio::test]").count();
    assert_eq!(
        count, TENANCY_TESTS,
        "tenancy.rs の総当たりが {TENANCY_TESTS} 本から動いている。CLI はブラウザと同じ席に\
         座るので、CLI の作業でこの数が増える理由は無い（設計§1-1）。enforcement を足した\
         のなら、この数字を意識して上げること"
    );
}

/// ルータを持つファイルが、`鍵の内側` / `鍵の外側` / `走査の対象外` のどれかに載っているか。
///
/// # なぜこれが要るのか
///
/// **`鍵の内側` はハードコードの一覧なので、一覧に無いファイルへルータを書くと、
/// この台帳は何も言わない。** `内側の口()` は一覧に載ったファイルしか走査しないので、
/// **口の数（`INSIDE_DOORS`）も増えず、緑のまま通る。**
///
/// 一覧の doc コメントは「増えたら『口の数が設計から動いていない』が先に落ちて気づける」
/// と書いているが、**それは既に載っているファイルへ足したときだけ成り立つ。**
/// 新しいファイルを作った場合は、**そのファイル自体が走査対象外なので何も起きない。**
///
/// 実際に踏んで確かめた：`crates/core/src/compact_api.rs` に REST を3本足した状態で
/// この検査が無いと、**16本すべて緑で通った**（縮小イシューの実行レポート・フェーズ2）。
#[test]
fn ルータを持つファイルが全部どれかの一覧に載っている() {
    let mut 野良 = Vec::new();
    for crate_dir in std::fs::read_dir(server_root().join("crates"))
        .expect("crates を読めること")
        .flatten()
    {
        let src = crate_dir.path().join("src");
        if !src.is_dir() {
            continue;
        }
        探す(&src, &mut 野良);
    }
    野良.sort();
    assert!(
        野良.is_empty(),
        "ルータ（`.route(`）を持つのに、どの一覧にも載っていないファイルがある：{野良:?}\n\
         **載せないと、その口は台帳に1行も出ないまま本番へ出る。** 画面の口なら\n\
         `鍵の内側`（帰属を通す）か `鍵の外側`（素通し）へ、画面の口でないなら\n\
         `走査の対象外` へ理由つきで足すこと"
    );
}

/// `.route(` を持つファイルを集める（コメントの中は数えない）。
fn 探す(dir: &std::path::Path, out: &mut Vec<String>) {
    for entry in std::fs::read_dir(dir).expect("src を読めること").flatten() {
        let path = entry.path();
        if path.is_dir() {
            探す(&path, out);
            continue;
        }
        if path.extension().is_none_or(|ext| ext != "rs") {
            continue;
        }
        let source = std::fs::read_to_string(&path).unwrap_or_default();
        // **コメントを落としてから探す。** 落とさないと、この検査の説明文そのものが
        // 引っかかる（`コメントの中のrouteは拾わない` と同じ流儀）
        if !strip_comments(&source).contains(".route(") {
            continue;
        }
        let rel = path
            .strip_prefix(server_root())
            .expect("server の下")
            .to_string_lossy()
            .replace('\\', "/");
        let 既知 = 鍵の内側.contains(&rel.as_str())
            || 鍵の外側.contains(&rel.as_str())
            || 走査の対象外.contains(&rel.as_str());
        if !既知 {
            out.push(rel);
        }
    }
}

/// 落とす操作の断り文面が、製品コードに1つしか無い（縮小設計§3-1・テスト 2-2）。
///
/// `version restart` と `host compact run` は**どちらも走っている claude を道連れに
/// する**ので、同じ文面で断る（`client::refuse_if_alive`）。**2箇所に書くと、片方を
/// 直したときに静かに食い違う**——利用者から見ると「同じ操作なのに言うことが違う」。
///
/// 切り出しの消し残しもここで捕まる。元の `version_restart` の中に `if !force { … }` が
/// 残っていると、この数が2になる。
#[test]
fn 道連れを断る文面は製品コードに1つしか無い() {
    let clean = strip_comments(&読む("crates/core/src/client/mod.rs"));
    let count = 製品側(&clean).matches("生きたセッションが").count();
    assert_eq!(
        count, 1,
        "断り文面が {count} 箇所にある。**1箇所へ集めること**（切り出した後に元の\
         かたまりが残っていると2になる）"
    );
}

#[test]
fn wsの22種はブラウザ側の型にも全部ある() {
    let path = repo_root().join("web/src/lib/protocol.ts");
    let ts = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("{} を読めること: {e}", path.display()));
    for variant in scan_variants(&読む(WS_SOURCE)) {
        let tag = format!("t: '{}'", snake_case(&variant));
        assert!(
            ts.contains(&tag),
            "ClientMessage::{variant} の札 {tag:?} が web/src/lib/protocol.ts に見当たらない。\
             Rust 側だけ増やすと4箇所同期（ガイドライン「サーバ⇔ブラウザのメッセージを\
             増減するとき」）が破れる"
        );
    }
}

/// `protocol::HostResources` の欄が、ブラウザ側の型にも全部あること。
///
/// # なぜ要るのか
///
/// **Rust と TypeScript の手書きの二重定義で、いま見張りが1つも無い。**
/// `protocol.test.ts` は JSON の一致を見ているが**固定値で組み立てている**ので、
/// Rust 側に欄が増えたことを捕まえられない——そもそも `HostResources` は
/// そちらの守備範囲に入っていない。
///
/// つまり**Rust 側だけ欄を増やしても `make ci` が緑のまま通る。** TypeScript は
/// 余分な JSON の欄を黙って捨てるので、**画面に出ないことにも誰も気づかない。**
///
/// 形は [`wsの22種はブラウザ側の型にも全部ある`] からそのまま借りている。
#[test]
fn 資源の欄はブラウザ側の型にも全部ある() {
    let path = repo_root().join("web/src/lib/reviveBudget.ts");
    let ts = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("{} を読めること: {e}", path.display()));
    let fields = scan_struct_fields(&読む(RESOURCES_SOURCE), "pub struct HostResources");
    assert!(
        fields.len() >= 6,
        "HostResources の欄を1つも拾えていない。走査器が壊れている: {fields:?}"
    );
    for field in fields {
        assert!(
            ts.contains(&field),
            "protocol::HostResources の欄 {field:?} が web/src/lib/reviveBudget.ts に\
             見当たらない。**Rust 側だけ増やすと二重定義が破れる**——TypeScript は\
             余分な JSON の欄を黙って捨てるので、画面に出ないことにも気づけない"
        );
    }
}

/// ブラウザの聞き直しの上限（`RECHECK_LIMIT_MS`）が、PC 側の判定の確かめの上限
/// （`CONFIRM_WAIT`）と同じ長さであること（実装レビュー第2回 Fable 6）。
///
/// 片方だけ直すと、ブラウザが PC の判定より先に諦めてダイアログを出す（短くずれた場合）か、
/// 判定がとうに断った後も聞き直し続ける（長くずれた場合）。CLI の待ち（`REVIVE_CAP`）は
/// 定数を参照しているが、TypeScript は Rust の定数を読めないので、本文の綴りで見張る。
#[test]
fn ブラウザの聞き直しの上限は判定の確かめの上限と同じ長さ() {
    let path = repo_root().join("web/src/lib/reviveBudget.ts");
    let ts = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("{} を読めること: {e}", path.display()));
    const 綴り: &str = "export const RECHECK_LIMIT_MS = ";
    let rest = &ts[ts
        .find(綴り)
        .unwrap_or_else(|| panic!("{} に `{綴り}` が見当たらない", path.display()))
        + 綴り.len()..];
    let 数: String = rest
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '_')
        .filter(|c| *c != '_')
        .collect();
    let ms: u128 = 数
        .parse()
        .unwrap_or_else(|e| panic!("RECHECK_LIMIT_MS を数として読めること（{数:?}）: {e}"));
    assert_eq!(
        ms,
        session_host_core::resources::CONFIRM_WAIT.as_millis(),
        "★web/src/lib/reviveBudget.ts の RECHECK_LIMIT_MS が、PC 側の判定の確かめの上限\
         （session_host_core::resources::CONFIRM_WAIT）とずれている"
    );
}

/// `pub struct <名前> { … }` の塊から `pub <欄名>:` を拾う。
///
/// コメントを潰してから走査する——**説明文の中の `pub` を拾わない**ため。
fn scan_struct_fields(source: &str, header: &str) -> Vec<String> {
    let clean = strip_comments(source);
    let chars: Vec<char> = clean.chars().collect();
    let start = find_from(&chars, 0, header).unwrap_or_else(|| panic!("{header} が居ること"));
    let mut i = start;
    while chars.get(i) != Some(&'{') {
        i += 1;
    }
    i += 1;
    let mut depth = 1;
    let mut body = String::new();
    while i < chars.len() && depth > 0 {
        match chars[i] {
            '{' => depth += 1,
            '}' => depth -= 1,
            _ => {}
        }
        if depth > 0 {
            body.push(chars[i]);
        }
        i += 1;
    }
    body.split(',')
        .filter_map(|piece| {
            let piece = piece.trim();
            let rest = piece.strip_prefix("pub ")?;
            let name = rest.split(':').next()?.trim();
            (!name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
                .then(|| name.to_string())
        })
        .collect()
}

// ---------------------------------------------------------------------------
// 番人（走査器と約束の検査そのものの単体）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 一つのパスに動詞が2つ付いても両方数える() {
        let src = r#"fn r() { Router::new().route("/x", get(a).post(b)); }"#;
        assert_eq!(
            scan_routes(src),
            vec![
                ("GET".to_string(), "/x".to_string()),
                ("POST".to_string(), "/x".to_string())
            ]
        );
    }

    #[test]
    fn コメントの中のrouteは拾わない() {
        let src = r#"
            // .route("/y", get(c))
            /* .route("/z", post(d)) */
            fn r() { Router::new().route("/x", get(a)); }
        "#;
        assert_eq!(
            scan_routes(src),
            vec![("GET".to_string(), "/x".to_string())]
        );
    }

    #[test]
    fn テストモジュールの中のrouteは数えない() {
        let src = "fn r() { Router::new().route(\"/x\", get(a)); }\n\
                   #[cfg(test)]\nmod tests { fn f() { Router::new().route(\"/y\", get(b)); } }";
        assert_eq!(
            scan_routes(src),
            vec![("GET".to_string(), "/x".to_string())]
        );
    }

    #[test]
    fn 完全修飾の動詞も最後の語で見る() {
        let src = r#"fn r() { Router::new().route("/y", axum::routing::delete(f)); }"#;
        assert_eq!(
            scan_routes(src),
            vec![("DELETE".to_string(), "/y".to_string())]
        );
    }

    #[test]
    fn ハンドラ名に動詞が入っていても深さで弾く() {
        let src = r#"fn r() { Router::new().route("/x", post(get_all)); }"#;
        assert_eq!(
            scan_routes(src),
            vec![("POST".to_string(), "/x".to_string())]
        );
    }

    #[test]
    fn variantは属性と本文を飛ばして名前だけ拾う() {
        let src = r#"
            /// 説明
            pub enum ClientMessage {
                /// doc コメントは消える
                Alpha { x: u32 },
                #[serde(default, skip_serializing_if = "Option::is_none")]
                Beta,
                Gamma(String),
            }
        "#;
        assert_eq!(scan_variants(src), vec!["Alpha", "Beta", "Gamma"]);
    }

    #[test]
    fn 名前はスネークケースの札になる() {
        assert_eq!(snake_case("SubPty"), "sub_pty");
        assert_eq!(snake_case("SetPermissionMode"), "set_permission_mode");
        assert_eq!(snake_case("Kill"), "kill");
    }

    fn 行(
        kind: &str,
        target: &str,
        command: Option<&str>,
        skip: bool,
        reason: Option<&str>,
    ) -> Entry {
        Entry {
            kind: kind.to_string(),
            target: target.to_string(),
            command: command.map(str::to_string),
            skip,
            reason: reason.map(str::to_string),
        }
    }

    #[test]
    fn 約束_commandとskipは排他() {
        let 両方 = 行(
            "ws",
            "ClientMessage::A",
            Some("session ls"),
            true,
            Some("十二文字以上ある理由の文章がここに居る"),
        );
        let どちらも無い = 行("ws", "ClientMessage::B", None, false, None);
        assert_eq!(約束破り(&[両方]).len(), 1);
        assert_eq!(約束破り(&[どちらも無い]).len(), 1);
    }

    #[test]
    fn 約束_skipのreasonは長さと逃げ文句を見る() {
        let 短い = 行("ws", "ClientMessage::A", None, true, Some("短い"));
        let 逃げ = 行(
            "ws",
            "ClientMessage::B",
            None,
            true,
            Some("この口はとくに無しでよいはずだから"),
        );
        let 無い = 行("ws", "ClientMessage::C", None, true, None);
        let 良い = 行(
            "ws",
            "ClientMessage::D",
            None,
            true,
            Some("CLI は1回の呼び出しで切断して終わるので、切断がそのまま解除になる"),
        );
        assert_eq!(約束破り(&[短い]).len(), 1);
        assert_eq!(約束破り(&[逃げ]).len(), 1);
        assert_eq!(約束破り(&[無い]).len(), 1);
        assert!(約束破り(&[良い]).is_empty());
    }

    #[test]
    fn 約束_並びはkindからtargetの辞書順() {
        let a = 行("rest", "GET /api/sessions", Some("session ls"), false, None);
        let b = 行(
            "ws",
            "ClientMessage::Kill",
            Some("session kill"),
            false,
            None,
        );
        assert!(約束破り(&[a.clone(), b.clone()]).is_empty());
        assert_eq!(約束破り(&[b, a]).len(), 1);
    }

    #[test]
    fn 約束_知らない群の誤記を捕まえる() {
        let 誤記 = 行(
            "rest",
            "GET /api/sessions",
            Some("sessions ls"),
            false,
            None,
        );
        assert_eq!(約束破り(&[誤記]).len(), 1);
    }
}
