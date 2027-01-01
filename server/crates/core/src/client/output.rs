//! 出力の整形（CLI設計§10）。**ここは全部、純関数**。
//!
//! 標準出力に書くのは呼び手（cli.rs）の仕事で、ここは文字列を組み立てるだけにする。
//! 印字とテストを分けるのは `transcript-parser` の `format_note` と同じ作法——
//! `println!` 自体はテストから捕まえられない。
//!
//! # 列揃えについて
//!
//! 表クレートは入れない（`logs.rs` の `{:<5}` と同じ流儀）。`format!` の幅指定は
//! 文字数で数えるので全角が混ざると少しずれるが、読めなくなるほどではなく、
//! 依存を増やす理由にならない。

use protocol::{PastSession, SessionMeta, SessionStatus, TreeNode};

/// `--json` のときはサーバの応答を**そのまま**出す（CLI設計§10-2）。
///
/// CLI 側で作り直さない——整形したものを出すと、サーバの型が変わったときに
/// CLI が黙って古い形を出し続ける。
pub fn pick<'a>(json: bool, raw: &'a str, human: &'a str) -> &'a str {
    if json { raw } else { human }
}

/// ホームディレクトリを `~` へ畳む（CLI設計§10-1）。
pub fn fold_home(path: &str, home: Option<&str>) -> String {
    match home {
        Some(home) if !home.is_empty() => {
            if path == home {
                "~".to_string()
            } else if let Some(rest) = path.strip_prefix(home) {
                if rest.starts_with('/') {
                    format!("~{rest}")
                } else {
                    // `/home/user2` を `/home/user` の続きと読まないため、
                    // 区切りで切れていないものは畳まない
                    path.to_string()
                }
            } else {
                path.to_string()
            }
        }
        _ => path.to_string(),
    }
}

/// カードIDの表示は先頭8文字（CLI設計§10-1）。UUID はハイフン区切りの先頭ブロックが
/// ちょうど8文字なので、見た目も引きやすさも揃う
pub fn short_id(id: &str) -> &str {
    if id.len() > 8 { &id[..8] } else { id }
}

/// 前方一致の解決（CLI設計§10-1）。
///
/// 一意なら通し、複数に当たったら**候補を並べて断る**——黙って1つ目を選ぶと、
/// 消すつもりのなかったカードを操作する経路になる。
///
/// **空文字は候補が1件でも断る。** 空の前方一致は全部に当たるので、候補がたまたま
/// 1件のときだけ「一意に決まった」ことになってしまう——`session rm "$CARD"` の
/// 変数が空だったときに、唯一のカードが消える経路になる。
pub fn resolve_prefix<'a>(input: &str, ids: &[&'a str]) -> Result<&'a str, PrefixError> {
    if input.is_empty() {
        return Err(PrefixError::Empty);
    }
    // 完全一致が1件あるなら、それが答え（別のIDの接頭辞と重なっていても迷わない）
    if let Some(exact) = ids.iter().find(|id| **id == input) {
        return Ok(exact);
    }
    let hits: Vec<&str> = ids
        .iter()
        .copied()
        .filter(|id| id.starts_with(input))
        .collect();
    match hits.len() {
        0 => Err(PrefixError::NotFound),
        1 => Ok(hits[0]),
        _ => Err(PrefixError::Ambiguous(
            hits.into_iter().map(str::to_string).collect(),
        )),
    }
}

/// 前方一致が解けなかった理由。
#[derive(Debug, PartialEq, Eq)]
pub enum PrefixError {
    /// 空の ID を渡された。**引数の誤り**であって「見つからない」ではない
    Empty,
    NotFound,
    /// 複数に当たった。中身は当たった ID の全部
    Ambiguous(Vec<String>),
}

/// 状態の日本語ラベル。README の一覧画面の表と同じ語を使う——CLI にだけ別の言い方が
/// あると、画面と突き合わせて読む人が同じものを別物と受け取る。
///
/// `Ended` が「スリープ」なのは画面と同じ理由（帯の設計§14-4）。**止まっているが
/// `session revive` で起こせる**——それがこの状態の意味そのものである。「スリープ」
/// ボタンは `Kill` を送るだけでカードを残すので、**止めたことと、もう一度動かせることが
/// 1つの言葉で言える**。`ok` の別は捨てていない——`session show` は終了コードを別に出す。
///
/// **`client/wait.rs` の「正常終了 ／ 異常終了」はこれとは別物**なので揃えない。
/// あちらは状態の**名前**ではなく、待っている本人への**出来事の報告**（`session kill` の
/// 結果や、待っている間に終わったという断り）である。
pub fn status_label(status: &SessionStatus) -> &'static str {
    match status {
        SessionStatus::Starting => "起動中",
        SessionStatus::Working => "作業中",
        SessionStatus::WaitingPermission => "権限確認待ち",
        SessionStatus::WaitingSubagents => "サブ待ち",
        SessionStatus::WaitingInput => "入力待ち",
        SessionStatus::Stalled => "停滞",
        SessionStatus::Ended { .. } => "スリープ",
        SessionStatus::Unknown => "不明",
    }
}

/// 「12秒前」の形（CLI設計§10-1）。一覧は現在との差しか使わないので、単位は粗くてよい。
pub fn format_ago(now_ms: i64, ts_ms: i64) -> String {
    let secs = (now_ms - ts_ms).max(0) / 1000;
    if secs < 60 {
        format!("{secs}秒前")
    } else if secs < 60 * 60 {
        format!("{}分前", secs / 60)
    } else if secs < 24 * 60 * 60 {
        format!("{}時間前", secs / 3600)
    } else {
        format!("{}日前", secs / 86_400)
    }
}

/// `session ls` の表。
pub fn render_sessions(sessions: &[SessionMeta], now_ms: i64, home: Option<&str>) -> String {
    if sessions.is_empty() {
        return "セッションはありません".to_string();
    }
    let mut out = String::new();
    out.push_str(&format!(
        "{:<9} {:<13} {:<9} {:<9} {:<7} {}\n",
        "CARD", "状態", "モデル", "最終活動", "PC", "PJT"
    ));
    for meta in sessions {
        let card = meta.card_id.to_string();
        let host = meta
            .agent_id
            .map(|id| short_id(&id.to_string()).to_string())
            .unwrap_or_else(|| "-".to_string());
        out.push_str(&format!(
            "{:<9} {:<13} {:<9} {:<9} {:<7} {}\n",
            short_id(&card),
            status_label(&meta.status),
            meta.model_label.as_deref().unwrap_or("-"),
            format_ago(now_ms, meta.last_activity_at),
            host,
            fold_home(&meta.project.0, home),
        ));
    }
    out.pop();
    out
}

/// `session past` の一覧（名前付け設計§11-1）。
///
/// **「確かめていない」を「無い」と混同させない。** PC が繋がっていないものは
/// 一覧に残り、その旨が印で出る（設計§8-5）。
pub fn render_past_sessions(past: &[PastSession], now_ms: i64, home: Option<&str>) -> String {
    if past.is_empty() {
        return "過去のセッションはありません".to_string();
    }
    let mut out = String::new();
    out.push_str(&format!(
        "{:<9} {:<7} {:<9} {:<7} {:<24} {}\n",
        "SESSION", "実在", "最終活動", "PC", "名前", "PJT"
    ));
    for row in past {
        let host = row
            .agent_id
            .map(|id| short_id(&id.to_string()).to_string())
            .unwrap_or_else(|| "-".to_string());
        // 利用者の名前があればそれ、無ければ CLI の名前。**どちらも無ければ空**
        let name = row
            .nickname
            .as_deref()
            .or(row.session_title.as_deref())
            .unwrap_or("-");
        out.push_str(&format!(
            "{:<9} {:<7} {:<9} {:<7} {:<24} {}\n",
            short_id(&row.claude_session_id.to_string()),
            match row.exists {
                Some(true) => "あり",
                // **2026-09-10 から、確かめて無かったものも一覧に載る。** 黙って
                // 落とすと見失ったのと区別が付かないため。呼び戻しはサーバが断る
                Some(false) => "なし",
                None => "未確認",
            },
            format_ago(now_ms, row.last_activity_at),
            host,
            name,
            fold_home(&row.project.0, home),
        ));
    }
    out.pop();
    out
}

/// `session show` の1件表示。表ではなく「欄: 値」の縦並び（欄が多いので）。
pub fn render_session_detail(meta: &SessionMeta, now_ms: i64, home: Option<&str>) -> String {
    let mut status = status_label(&meta.status).to_string();
    if let Some(from) = &meta.stopped_from {
        status = format!("{status}（{}のまま止まりました）", status_label(from));
    }
    let mut lines = vec![
        format!("カードID     : {}", meta.card_id),
        format!("PJT          : {}", fold_home(&meta.project.0, home)),
        format!("状態         : {status}"),
        format!(
            "権限モード   : {}",
            meta.permission_mode
                .as_ref()
                .map(|mode| mode.0.as_str())
                .unwrap_or("-")
        ),
        format!(
            "モデル       : {}",
            meta.model_label.as_deref().unwrap_or("-")
        ),
        format!(
            "最終活動     : {}",
            format_ago(now_ms, meta.last_activity_at)
        ),
        format!("サブエージェント稼働: {}", meta.subagent_active),
        format!(
            "PC           : {}",
            meta.agent_id
                .map(|id| id.to_string())
                .unwrap_or_else(|| "-（この機械）".to_string())
        ),
    ];
    // **名前が無ければ行ごと出さない**（カード設計§12）。名前は最初のターンのあとに
    // 付くので、起こした直後は必ず無い——`-` を並べても「まだ付いていない」以上のことは
    // 伝わらないし、人が読む答えに空欄が増えるだけになる
    if let Some(title) = &meta.session_title {
        lines.push(format!("名前         : {title}"));
    }
    if let Some(message) = &meta.last_assistant_message {
        lines.push(format!("直前の応答   : {}", first_line(message, 120)));
    }
    lines.join("\n")
}

/// `session transcript` の1ノード1行。
pub fn render_transcript(nodes: &[TreeNode], has_more: bool) -> String {
    use protocol::Node;
    let mut out = String::new();
    if has_more {
        out.push_str("（この前にも履歴があります。--before <先頭のID> で遡れます）\n");
    }
    for node in nodes {
        let line = match &node.node {
            Node::UserMessage { text, .. } => format!("👤 {}", first_line(text, 100)),
            Node::AssistantText { text, .. } => format!("🤖 {}", first_line(text, 100)),
            Node::Thinking { text } => format!("💭 {}", first_line(text, 100)),
            Node::ToolCall { name, status, .. } => {
                format!("🔧 {name} [{status:?}]")
            }
            Node::Subagent { agent_type, .. } => format!("🧑‍🔧 サブエージェント: {agent_type}"),
            // 名前が無いこともある（クリップボードから直に貼った画像）
            Node::Image { file_name, .. } => {
                format!("🖼 画像: {}", file_name.as_deref().unwrap_or("（名前なし）"))
            }
            // **畳んだものも出す。** 画面は行にしないが、こちらは「何が待っていて、
            // それがいつ読まれたか」を追う道具なので、消える側の記録にも値がある
            Node::QueuedMessage { text, taken, .. } => {
                let 印 = if *taken { "済" } else { "待" };
                format!("⏳ {印} {}", first_line(text, 100))
            }
            Node::Unknown { record_type, .. } => format!("？ 不明なイベント（{record_type}）"),
        };
        out.push_str(&format!("{}  {line}\n", node.id.0));
    }
    if out.is_empty() {
        return "履歴はまだありません".to_string();
    }
    out.pop();
    out
}

/// `project ls` の表。
pub fn render_projects(projects: &[protocol::ws::ProjectView], home: Option<&str>) -> String {
    if projects.is_empty() {
        return "PJT 枠はありません".to_string();
    }
    let mut out = String::new();
    out.push_str(&format!("{:<9} {:<7} 種類     {}\n", "ID", "PC", "パス"));
    for view in projects {
        let id = view.id.to_string();
        let kind = match view.kind {
            protocol::ws::ProjectKind::Project => "PJT     ",
            protocol::ws::ProjectKind::Harness => "ハーネス",
        };
        out.push_str(&format!(
            "{:<9} {:<7} {kind} {}\n",
            short_id(&id),
            view.host,
            fold_home(&view.path, home),
        ));
    }
    out.pop();
    out
}

/// `project group list` の一覧。グループごとに中の枠を並べ、残りは「グループなし」、
/// 設定フォルダは固定の「ハーネス」。
pub fn render_project_groups(
    groups: &[protocol::ws::ProjectGroupView],
    projects: &[protocol::ws::ProjectView],
    home: Option<&str>,
) -> String {
    let members = |kind: protocol::ws::ProjectKind, group: Option<uuid::Uuid>| -> Vec<String> {
        projects
            .iter()
            .filter(|view| view.kind == kind && view.group_id == group)
            .map(|view| {
                format!(
                    "  {:<9} {}",
                    short_id(&view.id.to_string()),
                    fold_home(&view.path, home)
                )
            })
            .collect()
    };
    let harness = members(protocol::ws::ProjectKind::Harness, None);
    if groups.is_empty() && harness.is_empty() {
        return "グループはありません".to_string();
    }
    let mut lines = Vec::new();
    for group in groups {
        let inside = members(protocol::ws::ProjectKind::Project, Some(group.id));
        lines.push(format!(
            "{} {}（{}）",
            short_id(&group.id.to_string()),
            group.name,
            inside.len()
        ));
        lines.extend(inside);
    }
    for (name, rest) in [
        (
            server_core::project_groups::UNGROUPED_NAME,
            members(protocol::ws::ProjectKind::Project, None),
        ),
        (server_core::project_groups::HARNESS_GROUP_NAME, harness),
    ] {
        if !rest.is_empty() {
            lines.push(format!("{name}（{}）", rest.len()));
            lines.extend(rest);
        }
    }
    lines.join("\n")
}

/// `notice ls` の一覧（トーストとベル設計§7）。
///
/// **未読に印を付ける。** 画面のバッジに当たるものが CLI には無いので、
/// 行の頭で見分けられるようにしてある。
///
/// 時刻は**そのまま epoch ミリ秒では出さない**——読む相手は人である。日付が今日なら
/// 時刻だけ、違う日なら日付も出す、といった作り分けはしない（`--json` があるので、
/// 機械が読むならそちらを使えばよい）。
pub fn render_notices(page: &server_core::notices::NoticePage) -> String {
    if page.notices.is_empty() {
        return "知らせはありません".to_string();
    }
    let mut out = String::new();
    if page.unread_count > 0 {
        out.push_str(&format!("未読 {} 件\n", page.unread_count));
    }
    for view in &page.notices {
        let id = view.id.to_string();
        // 未読は `*`、既読は空白。**記号を1つだけにする**——印を増やすと、
        // 何が未読なのかを読む前に凡例を探すことになる
        let mark = if view.read_at.is_none() { "*" } else { " " };
        out.push_str(&format!(
            "{mark} {:<9} {}  {}\n",
            short_id(&id),
            format_epoch_ms(view.created_at),
            view.message,
        ));
    }
    if page.has_more {
        out.push_str("（さらに古いものがあります）\n");
    }
    out.pop();
    out
}

/// `memo ls` の一覧（メモ設計§7-1）。
///
/// **並べ直さない。** 受け取った順がそのまま画面と同じ順である（上段＝チェック済みを
/// チェックした時刻順、下段＝未チェックをメモの時刻順）——ここで並べ替えると、
/// **並びを決める場所が画面と CLI の2つに割れる。**
///
/// チェック済みには印を付ける。**印は1つだけ**にする（`render_notices` と同じ理由——
/// 記号を増やすと、読む前に凡例を探すことになる）。
pub fn render_memos(memos: &[protocol::ws::MemoView]) -> String {
    if memos.is_empty() {
        return "メモはありません".to_string();
    }
    let mut out = String::new();
    for memo in memos {
        let id = memo.id.to_string();
        // 片付け済みは `x`、まだのものは空白
        let mark = if memo.checked_at.is_some() { "x" } else { " " };
        // **本文の形は画面側が決める**（ブロックエディタの中身）。CLI はそこへ
        // 踏み込まず、素直な文字列だけを取り出して、それ以外は JSON のまま出す——
        // 読めない形を勝手に畳むと、**何が入っているのか分からなくなる**
        let body = match memo.body.get("text").and_then(serde_json::Value::as_str) {
            Some(text) => text.replace('\n', " "),
            None => memo.body.to_string(),
        };
        out.push_str(&format!(
            "{mark} {:<9} {}  {}\n",
            short_id(&id),
            format_epoch_ms(memo.noted_at),
            body,
        ));
    }
    out.pop();
    out
}

/// epoch ミリ秒を、人が読める日時へ。
///
/// **依存を増やさないために自前で割っている。** 秒までで足り、`chrono` を入れる
/// ほどの用ではない。うるう秒は無視する（知らせの一覧で1秒がずれても困らない）。
fn format_epoch_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02}",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// 1970-01-01 からの日数を年月日へ（Howard Hinnant の `civil_from_days`）。
///
/// **UTC のまま出す。** 手元の時差へ寄せると、CLI と画面で違う時刻が出る——
/// 画面はブラウザの時差で描くので、揃えようとすると必ずどちらかが嘘になる。
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// `host dir` の一覧。フォルダが先・ファイルが後という並べ替えはしない——
/// サーバが返した順（読み比べる相手はブラウザの画面）をそのまま出す。
pub fn render_dir(listing: &protocol::fs::DirListing) -> String {
    use protocol::fs::EntryKind;
    let mut out = format!("{}\n", listing.path);
    for entry in &listing.entries {
        let kind = match entry.kind {
            EntryKind::Dir => "d",
            EntryKind::File => "-",
            EntryKind::Symlink => "l",
        };
        let mark = if entry.is_project { "  [PJT]" } else { "" };
        out.push_str(&format!("{kind} {}{mark}\n", entry.name));
    }
    if listing.truncated {
        out.push_str("（多すぎるので途中まで）\n");
    }
    out.pop();
    out
}

/// `host dir-search` の一覧。PC が決めた並び（当たりの良い順）をそのまま出す。
pub fn render_dir_search(result: &protocol::fs::FolderSearchResult) -> String {
    let mut out = String::new();
    for hit in &result.hits {
        let mark = if hit.is_project { "  [PJT]" } else { "" };
        out.push_str(&format!("{}{mark}\n", hit.path));
    }
    if result.truncated {
        out.push_str("（探す範囲が広すぎたので途中まで）\n");
    }
    out.pop();
    out
}

/// `host file --offset` で窓を読んだときに標準エラーへ出す1行
/// （`ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§8-1）。
///
/// **本文と混ぜない**（CLI設計§10-4）。数は生のバイト数で出す——次の `--offset` へ
/// そのまま写せる数が要るため。続きがあるなら次の位置を具体の数で添える。
pub fn render_range_note(chunk: &protocol::fs::FileChunk) -> String {
    let tail = if chunk.end >= chunk.bytes {
        "末尾まで".to_string()
    } else {
        format!("続きは --offset {}", chunk.end)
    };
    format!(
        "（{}〜{} バイト目／全体 {} バイト。{tail}）",
        chunk.start, chunk.end, chunk.bytes
    )
}

/// `--offset` なしで途中までの答え（`truncated`）が来たときの注記（設計§8-1）。
///
/// **続きの位置は `text` の UTF-8 のバイト数そのもの。** 先頭の窓は 0 から始まるので、
/// 字の数ではなくバイト数を出す（多バイト字で食い違う）。
pub fn render_truncated_note(content: &protocol::fs::FileContent) -> String {
    format!(
        "（大きいので途中まで。全体は {} バイトあります。続きは --offset {} で読めます）",
        content.bytes,
        content.text.len()
    )
}

/// `host resources` の1枚（起こし直し設計§18-4）。
///
/// **番兵を数として出さない**（コードレビュー対応2）。`fits_now` が `None` なのは
/// 「歯止めを外している」ことなので、そう書く——以前はここが
/// 「いま 4294967295 枚まで起こし直せます」と出していた。
///
/// **人向けの出力に Markdown を混ぜない**（同 対応11）。`**` は端末では字のまま出る。
///
/// **WSL のときは1行目を「WSL の中の空き」と呼び分ける**（寝ているカードばかりなのに、
/// メモリ不足でセッションを起こせない 設計§6-4）。`MemAvailable` は判定に使う空き
/// そのものではないので、単に「空き」と呼ぶと「空いているのに断られた」に見える。
pub fn render_resources(resources: &protocol::HostResources) -> String {
    let 枚数 = match resources.fits_now {
        Some(fits) => format!("いま {fits} 枚まで起こし直せます"),
        None => "数えません（revive_estimate_mb = 0 で歯止めを外しています）".to_string(),
    };
    // 確かめられていない数で決めないことを添える（設計§6-3）。**起こすときの判定は
    // 取り直してから数える**ので、ここに出る枚数は案内である
    let 確かめ直す = match resources.host_free_state {
        Some(
            protocol::HostFreeState::Stale
            | protocol::HostFreeState::Checking
            | protocol::HostFreeState::Failed
            | protocol::HostFreeState::Unknown,
        ) if resources.fits_now.is_some() => "（起こすときは確かめ直してから決めます）",
        _ => "",
    };
    let 中の空き = if resources.counted_mb.is_some() {
        "WSL の中の空き"
    } else {
        "空き"
    };
    format!(
        "{中の空き} {} MB ／ 積んでいる {} MB ／ スワップの空き {} MB{}\n\
         1枚あたり {} MB ＋ 残す余白 {} MB → {}{確かめ直す}",
        resources.available_mb,
        resources.total_mb,
        resources.swap_free_mb,
        render_outside(resources),
        resources.estimate_mb,
        resources.headroom_mb,
        枚数,
    )
}

/// 秒を、読みやすい単位へ繰り上げる（`3 秒`・`4 分`・`2 時間`）。
fn render_age(seconds: u64) -> String {
    match seconds {
        0..60 => format!("{seconds} 秒"),
        60..3_600 => format!("{} 分", seconds / 60),
        _ => format!("{} 時間", seconds / 3_600),
    }
}

/// WSL の外側（Windows）について1行。**WSL でなければ何も足さない**（予約が制約のとき
/// だけ、そのことを1行足す）。
///
/// # なぜ書くのか
///
/// **数字だけ直すと、説明のつかない答えになる。** 「空き 18,983 MB」と出ているのに
/// 「0 枚」では、**壊れているのと見分けが付かない。** 何で抑えたのか・その値が
/// いつのものか・確かめられているかを言う（設計§6-4 の4状態）。
///
/// **使える空き（`effective_mb`）も出す。** 起こしている途中のぶんが制約なら、
/// そう添える——外側の値だけを見ると「まだ入る」と読めてしまう。
fn render_outside(resources: &protocol::HostResources) -> String {
    let base = resources.counted_mb.unwrap_or(resources.available_mb);
    let effective = resources.effective_mb.unwrap_or(base);
    let 使える = if effective < base {
        format!("使える空き {effective} MB（起こしている途中のぶんを差し引いた値）")
    } else {
        format!("使える空き {effective} MB")
    };
    let age = |seconds: Option<u64>| seconds.map(render_age);
    match (resources.host_free_state, resources.counted_mb) {
        // WSL でない。**いまと同じ見た目**。予約が制約のときだけ1行足す
        (None, None) if effective < base => format!("\n→ {使える}"),
        (None, None) => String::new(),
        (Some(protocol::HostFreeState::Fresh), _) => {
            let host_free = resources.host_free_mb.unwrap_or(base);
            let when = age(resources.host_free_age_sec)
                .map(|age| format!("（{age}前に確認）"))
                .unwrap_or_default();
            // 括弧の直後は空けない（Stale の行と揃える）
            let arrow = if when.is_empty() { " → " } else { "→ " };
            format!("\nWindows 側の空き {host_free} MB{when}{arrow}{使える}")
        }
        (Some(protocol::HostFreeState::Stale), _) => {
            let host_free = resources.host_free_mb.unwrap_or(base);
            let when = age(resources.host_free_age_sec)
                .map(|age| format!("{age}前の値・"))
                .unwrap_or_default();
            format!("\nWindows 側の空き {host_free} MB（{when}確かめ直しています）→ {使える}")
        }
        (Some(protocol::HostFreeState::Checking), _) => format!(
            "\nWindows 側の空きを確かめています → いまは WSL の中のキャッシュを除いた空きで\
             数えています（{使える}）"
        ),
        // **知らない状態は「確かめられていない」側で言う**（実装レビュー Fable 2）。新しい PC が
        // 足した状態の意味はこちらには分からないので、確かめられたとは言えない
        (Some(protocol::HostFreeState::Failed | protocol::HostFreeState::Unknown), _) => {
            let reason = resources
                .host_free_error
                .as_deref()
                .map(|reason| format!("（理由：{reason}）"))
                .unwrap_or_default();
            let last = match (resources.host_free_mb, resources.host_free_age_sec) {
                (Some(mb), Some(seconds)) => {
                    format!("。最後に聞けたのは {mb} MB（{}前）", render_age(seconds))
                }
                _ => String::new(),
            };
            format!(
                "\nWindows 側の空きを確かめられませんでした{reason}{last} → いまは WSL の中の\
                 キャッシュを除いた空きで数えています（{使える}）"
            )
        }
        // **状態の欄を送ってこない古い PC。** 以前の読み分け（2欄の組）で答える
        (None, Some(counted)) => match resources.host_free_mb {
            Some(host_free) => {
                format!("\nWindows 側の空き {host_free} MB → 数えたのは {counted} MB")
            }
            None => format!(
                "\nWindows 側の空きをまだ聞けていません（古い版の PC です）→ 数えたのは {counted} MB"
            ),
        },
    }
}

/// `version ls` の要約と表。
pub fn render_versions(view: &crate::versions_api::VersionsView) -> String {
    if !view.supported {
        return "この構成では版の保管庫を持てません（箱の中で動いている等。版は取ってきた側で決まります）"
            .to_string();
    }
    let mut out = String::new();
    out.push_str(&format!("稼働中の版 : {}\n", view.running.0));
    match &view.selected {
        Some(version) => out.push_str(&format!(
            "予約       : {}（次に起こしたときから効く）\n",
            version.0
        )),
        None => out.push_str("予約       : なし\n"),
    }
    if let Some(latest) = &view.latest {
        out.push_str(&format!("知っている最新: {}\n", latest.version.0));
    }
    // **0体のときは行ごと出さない**（ゾンビ設計§5-3）。平時に増える行ではない。
    // 読めない機械（`None`）でも出さない——0 と書くと嘘になる
    if let Some(zombie_children) = view.zombie_children
        && zombie_children > 0
    {
        out.push_str(&format!(
            "引き取れていない子: {zombie_children}（過去の入れ替えの置き土産。実害はありません）\n"
        ));
    }
    if view.entries.is_empty() {
        out.push_str("手元に置いてある版はありません");
        return out;
    }
    out.push('\n');
    out.push_str(&format!(
        "{:<10} {:<6} {:<8} {:>8} {}\n",
        "VERSION", "印", "出どころ", "大きさ", "備考"
    ));
    for entry in &view.entries {
        let mark = if entry.running {
            "稼働中"
        } else if entry.selected {
            "予約"
        } else {
            ""
        };
        let origin = match entry.origin {
            protocol::VersionOrigin::Installed => "導入時",
            protocol::VersionOrigin::Stored => "保管庫",
        };
        let size = format!("{:.1}MB", entry.size_bytes as f64 / 1_048_576.0);
        let note = entry.reason.as_deref().unwrap_or("");
        out.push_str(&format!(
            "{:<10} {:<6} {:<8} {:>8} {}\n",
            entry.version.0, mark, origin, size, note
        ));
    }
    out.pop();
    out
}

/// 札の用途の日本語ラベル（CLI設計§5-3）。画面と同じ言い分けを使う。
pub fn kind_label(kind: &str) -> &str {
    match kind {
        "agent" => "PC",
        "cli" => "CLI",
        // 知らない用途は綴りのまま出す（将来の値を隠さない）
        other => other,
    }
}

/// `account tokens` の表。
pub fn render_tokens(tokens: &[server_core::account::TokenView], now_ms: i64) -> String {
    if tokens.is_empty() {
        return "札はありません".to_string();
    }
    let mut out = String::new();
    out.push_str(&format!(
        "{:<9} {:<5} {:<7} {:<12} {}\n",
        "TOKEN", "用途", "状態", "最終使用", "札"
    ));
    for view in tokens {
        let id = view.id.to_string();
        let state = if view.revoked_at.is_some() {
            "失効"
        } else {
            "有効"
        };
        let last_used = match view.last_used_at {
            Some(ts) => format_ago(now_ms, ts),
            None => "まだ".to_string(),
        };
        out.push_str(&format!(
            "{:<9} {:<5} {:<7} {:<12} {}\n",
            short_id(&id),
            kind_label(&view.kind),
            state,
            last_used,
            view.label,
        ));
    }
    out.pop();
    out
}

/// `account hosts` の表。
pub fn render_hosts(hosts: &[server_core::account::SessionHostView], now_ms: i64) -> String {
    if hosts.is_empty() {
        return "登録済みの PC はありません".to_string();
    }
    let mut out = String::new();
    out.push_str(&format!(
        "{:<9} {:<7} {:<12} {:<10} {}\n",
        "HOST", "接続", "最終確認", "版", "名前"
    ));
    for view in hosts {
        let id = view.id.to_string();
        let connected = if view.connected {
            "接続中"
        } else {
            "切断"
        };
        let last_seen = match view.last_seen_at {
            Some(ts) => format_ago(now_ms, ts),
            None => "-".to_string(),
        };
        out.push_str(&format!(
            "{:<9} {:<7} {:<12} {:<10} {}\n",
            short_id(&id),
            connected,
            last_seen,
            view.version.as_deref().unwrap_or("-"),
            view.name,
        ));
    }
    out.pop();
    out
}

pub fn render_compactions(counts: &session_host_core::compactions::CompactionCounts) -> String {
    format!(
        "圧縮の回数：自動 {} 回・手動 {} 回・その他 {} 回",
        counts.auto, counts.manual, counts.other
    )
}

/// 本文の1行目だけを、長すぎない形で。
fn first_line(text: &str, max_chars: usize) -> String {
    let line = text.lines().next().unwrap_or("");
    let mut taken: String = line.chars().take(max_chars).collect();
    if line.chars().count() > max_chars || text.lines().count() > 1 {
        taken.push('…');
    }
    taken
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 圧縮の回数は3つの数を1行で出す() {
        let line = render_compactions(&session_host_core::compactions::CompactionCounts {
            auto: 3,
            manual: 1,
            other: 0,
        });
        assert_eq!(line, "圧縮の回数：自動 3 回・手動 1 回・その他 0 回");
    }

    #[test]
    fn 枠の表に種類の列が出てハーネスと見分けられる() {
        let view = |path: &str, kind| protocol::ws::ProjectView {
            id: uuid::Uuid::from_u128(1),
            host: "local".to_string(),
            path: path.to_string(),
            created_at: 0,
            position: 0,
            kind,
            group_id: None,
        };
        let table = render_projects(
            &[
                view("/dev/app", protocol::ws::ProjectKind::Project),
                view("/home/x/.claude", protocol::ws::ProjectKind::Harness),
            ],
            None,
        );
        let lines: Vec<&str> = table.lines().collect();
        assert_eq!(lines.len(), 3, "{table}");
        assert!(lines[0].contains("種類"), "{table}");
        assert!(
            lines[1].contains("PJT") && lines[1].ends_with("/dev/app"),
            "{table}"
        );
        assert!(
            lines[2].contains("ハーネス") && lines[2].ends_with("/home/x/.claude"),
            "{table}"
        );
    }

    // --- 状態のラベル（帯の設計§6・テスト計画フェーズ2） ---

    #[test]
    fn 終わったセッションはスリープと出る() {
        // 画面（`web/src/lib/protocol.ts` の `statusLabel`）と同じ語を使う。
        // **ここがずれると「スリープのカードはどれか」を CLI から引けなくなる**
        assert_eq!(status_label(&SessionStatus::Ended { ok: true }), "スリープ");
        assert_eq!(
            status_label(&SessionStatus::Ended { ok: false }),
            "スリープ"
        );
    }

    #[test]
    fn 不明はスリープに巻き込まれていない() {
        // 2つは別物。`Unknown` は「状態を判断できない（生きているかもしれない）」で、
        // `Ended` は「もう終わっている」
        assert_eq!(status_label(&SessionStatus::Unknown), "不明");
        assert_ne!(status_label(&SessionStatus::Unknown), "スリープ");
    }

    #[test]
    fn 終わっていない状態の言い方は変えていない() {
        // 畳んだのは `Ended` の2つだけ。**他まで動いていないこと**を見る
        assert_eq!(status_label(&SessionStatus::Starting), "起動中");
        assert_eq!(status_label(&SessionStatus::Working), "作業中");
        assert_eq!(
            status_label(&SessionStatus::WaitingPermission),
            "権限確認待ち"
        );
        assert_eq!(status_label(&SessionStatus::WaitingInput), "入力待ち");
        // 画面（`web/src/lib/protocol.ts` の `statusLabel`）と同じ語であること
        assert_eq!(status_label(&SessionStatus::WaitingSubagents), "サブ待ち");
        assert_eq!(status_label(&SessionStatus::Stalled), "停滞");
    }

    // --- 出力の整形（テスト計画F2「出力の整形」） ---

    #[test]
    fn ホームディレクトリは波印へ畳まれる() {
        assert_eq!(
            fold_home("/home/user/Dev/App", Some("/home/user")),
            "~/Dev/App"
        );
        assert_eq!(fold_home("/home/user", Some("/home/user")), "~");
        // 区切りで切れていないものは別人のホームなので畳まない
        assert_eq!(
            fold_home("/home/user2/Dev", Some("/home/user")),
            "/home/user2/Dev"
        );
        assert_eq!(fold_home("/tmp/x", None), "/tmp/x");
    }

    #[test]
    fn カードの表示は先頭八文字になる() {
        assert_eq!(short_id("0198c0de-1111-2222-3333-444455556666"), "0198c0de");
        assert_eq!(short_id("abc"), "abc");
    }

    #[test]
    fn 前方一致が一意なら短い指定でも引ける() {
        let ids = ["0198c0de-1111", "77aa1122-2222"];
        assert_eq!(resolve_prefix("0198", &ids), Ok("0198c0de-1111"));
        assert_eq!(resolve_prefix("77aa1122-2222", &ids), Ok("77aa1122-2222"));
        assert_eq!(resolve_prefix("ffff", &ids), Err(PrefixError::NotFound));
    }

    #[test]
    fn 空の識別子は候補が1件でも断られる() {
        // 空の前方一致は全部に当たるので、候補が1件のときだけ「一意に決まった」形に
        // なってしまう——`session rm "$CARD"` の変数が空だと唯一のカードが消える
        let ids = ["0198c0de-1111"];
        assert_eq!(resolve_prefix("", &ids), Err(PrefixError::Empty));
        // 候補が複数でも「曖昧」ではなく「空」として断る（直し方が違う）
        let ids = ["0198c0de-1111", "77aa1122-2222"];
        assert_eq!(resolve_prefix("", &ids), Err(PrefixError::Empty));
    }

    #[test]
    fn 前方一致が複数に当たるときは候補を並べて断る() {
        // 黙って1つ目を選ぶと、消すつもりのなかったカードを操作する経路になる
        let ids = ["0198c0de-1111", "0198ffff-2222"];
        match resolve_prefix("0198", &ids) {
            Err(PrefixError::Ambiguous(hits)) => {
                assert_eq!(hits.len(), 2, "当たった全員が候補に載ること");
            }
            other => panic!("複数一致は断られるべき: {other:?}"),
        }
    }

    #[test]
    fn 機械向けの出力はサーバの応答そのままになる() {
        // CLI 側で作り直さない（CLI設計§10-2）。1バイトも変えないことが約束
        let raw = r#"[{"card_id":"x","unknown_field":1}]"#;
        assert_eq!(pick(true, raw, "整形済み"), raw);
        assert_eq!(pick(false, raw, "整形済み"), "整形済み");
    }

    fn 資源(fits_now: Option<u32>) -> protocol::HostResources {
        資源で外側が(fits_now, None, None)
    }

    /// WSL の外側まで指定して作る。**両方 `None` なら WSL でない機械。** 状態の欄は
    /// 送ってこない（古い PC の形）。
    fn 資源で外側が(
        fits_now: Option<u32>,
        host_free_mb: Option<u64>,
        counted_mb: Option<u64>,
    ) -> protocol::HostResources {
        protocol::HostResources {
            total_mb: 15_696,
            available_mb: 12_000,
            swap_free_mb: 4_096,
            estimate_mb: 780,
            headroom_mb: 2_048,
            fits_now,
            host_free_mb,
            counted_mb,
            host_free_age_sec: None,
            host_free_state: None,
            host_free_error: None,
            effective_mb: None,
            host_free_fresh_for_sec: None,
        }
    }

    /// 4状態のどれかを作る（寝ているカードばかりなのに、メモリ不足でセッションを起こせない
    /// 設計§6-4）。`WSL の中の空き` 19,072・Windows 側 5,408。
    fn 資源の状態(
        state: protocol::HostFreeState,
        host_free_mb: Option<u64>,
        age: Option<u64>,
        counted_mb: u64,
        effective_mb: u64,
        fits_now: u32,
    ) -> protocol::HostResources {
        protocol::HostResources {
            total_mb: 24_000,
            available_mb: 19_072,
            swap_free_mb: 6_144,
            estimate_mb: 780,
            headroom_mb: 2_048,
            fits_now: Some(fits_now),
            host_free_mb,
            counted_mb: Some(counted_mb),
            host_free_age_sec: age,
            host_free_state: Some(state),
            host_free_error: (state == protocol::HostFreeState::Failed)
                .then(|| "起動できません: No such file or directory".to_string()),
            effective_mb: Some(effective_mb),
            host_free_fresh_for_sec: None,
        }
    }

    #[test]
    fn wslでない機械では外側の行を出さない() {
        // **いまと同じ見た目。** 行が増えると、WSL でない利用者に無関係な話が出る
        let out = render_resources(&資源(Some(12)));
        assert!(!out.contains("WSL"), "{out}");
        assert!(!out.contains("Windows"), "{out}");
        assert!(out.starts_with("空き 12000 MB"), "{out}");
    }

    #[test]
    fn 新しい値で数えたときはいつ確かめたかを書く() {
        let out = render_resources(&資源の状態(
            protocol::HostFreeState::Fresh,
            Some(5_408),
            Some(12),
            5_408,
            5_408,
            4,
        ));
        assert!(out.starts_with("WSL の中の空き 19072 MB"), "{out}");
        assert!(
            out.contains("Windows 側の空き 5408 MB（12 秒前に確認）→ 使える空き 5408 MB"),
            "{out}"
        );
        assert!(
            !out.contains("確かめ直して"),
            "新しい値なら確かめ直すと言わない: {out}"
        );
    }

    #[test]
    fn 古い値で数えたときは古さと確かめ直していることを書く() {
        let out = render_resources(&資源の状態(
            protocol::HostFreeState::Stale,
            Some(5_408),
            Some(240),
            5_408,
            5_408,
            4,
        ));
        assert_eq!(
            out,
            "WSL の中の空き 19072 MB ／ 積んでいる 24000 MB ／ スワップの空き 6144 MB\n\
             Windows 側の空き 5408 MB（4 分前の値・確かめ直しています）→ 使える空き 5408 MB\n\
             1枚あたり 780 MB ＋ 残す余白 2048 MB → いま 4 枚まで起こし直せます\
             （起こすときは確かめ直してから決めます）"
        );
    }

    #[test]
    fn 確かめている途中は床で数えていることを書く() {
        let out = render_resources(&資源の状態(
            protocol::HostFreeState::Checking,
            None,
            None,
            400,
            400,
            0,
        ));
        assert!(out.contains("Windows 側の空きを確かめています"), "{out}");
        assert!(out.contains("使える空き 400 MB"), "{out}");
        assert!(
            out.contains("起こすときは確かめ直してから決めます"),
            "{out}"
        );
    }

    #[test]
    fn 確かめられなかったときは理由を書く() {
        let out = render_resources(&資源の状態(
            protocol::HostFreeState::Failed,
            Some(5_408),
            Some(600),
            400,
            400,
            0,
        ));
        assert!(
            out.contains("Windows 側の空きを確かめられませんでした"),
            "{out}"
        );
        assert!(out.contains("理由：起動できません"), "{out}");
        assert!(out.contains("最後に聞けたのは 5408 MB（10 分前）"), "{out}");
    }

    #[test]
    fn 知らない状態は確かめられていない側で言う() {
        // 実装レビュー Fable 2。新しい PC が足した状態の意味はこちらには分からない。
        // **確かめた値として「Windows 側の空き N MB」と言い切らない**
        let out = render_resources(&資源の状態(
            protocol::HostFreeState::Unknown,
            Some(5_408),
            Some(3),
            400,
            400,
            0,
        ));
        assert!(
            out.contains("Windows 側の空きを確かめられませんでした"),
            "★知らない状態を確かめられたと言っている: {out}"
        );
        assert!(
            out.contains("起こすときは確かめ直してから決めます"),
            "{out}"
        );
    }

    #[test]
    fn 予約が制約なら差し引いた値だと書く() {
        let out = render_resources(&資源の状態(
            protocol::HostFreeState::Fresh,
            Some(5_408),
            Some(3),
            5_408,
            3_848,
            2,
        ));
        assert!(
            out.contains("使える空き 3848 MB（起こしている途中のぶんを差し引いた値）"),
            "{out}"
        );
    }

    #[test]
    fn 外側で抑えたときは何で抑えたのかを書く() {
        // **古い PC（状態の欄なし）。** 空き 12,000 MB と出ているのに 0 枚では、
        // 壊れているのと見分けが付かない
        let out = render_resources(&資源で外側が(Some(0), Some(1_792), Some(1_792)));
        assert!(out.contains("Windows 側の空き 1792 MB"), "{out}");
        assert!(out.contains("数えたのは 1792 MB"), "{out}");
    }

    #[test]
    fn 外側をまだ聞けていないときは次にどうすればよいか書く() {
        // **古い PC（状態の欄なし）。** 外側を聞けていないことを言う
        let out = render_resources(&資源で外側が(Some(1), None, Some(3_000)));
        assert!(out.contains("まだ聞けていません"), "{out}");
        assert!(out.contains("数えたのは 3000 MB"), "{out}");
    }

    #[test]
    fn 数えたときは枚数をそのまま出す() {
        let out = render_resources(&資源(Some(12)));
        assert!(out.contains("いま 12 枚まで起こし直せます"), "{out}");
    }

    /// 番兵を数として出さない（コードレビュー対応2）。
    ///
    /// **壊し方**：`None` の腕を `Some(u32::MAX)` と同じ形（数を出す）へ戻すと、
    /// この1本が落ちる。
    #[test]
    fn 数えないときは巨大な数を出さない() {
        let out = render_resources(&資源(None));
        assert!(
            out.contains("数えません"),
            "歯止めを外していることを言うこと: {out}"
        );
        assert!(
            !out.contains(&u32::MAX.to_string()),
            "番兵を数として出さないこと: {out}"
        );
        assert!(
            !out.contains("枚まで起こし直せます"),
            "数えていないのに枚数を言わないこと: {out}"
        );
    }

    /// 人向けの出力に Markdown を混ぜない（同 対応11）。端末では字のまま出る。
    #[test]
    fn 人向けの出力に強調の記号を混ぜない() {
        for fits in [Some(3), None] {
            let out = render_resources(&資源(fits));
            assert!(!out.contains("**"), "Markdown が混ざっている: {out}");
        }
    }

    #[test]
    fn 経過時間は単位を繰り上げて出る() {
        let now = 1_000_000_000;
        assert_eq!(format_ago(now, now - 12_000), "12秒前");
        assert_eq!(format_ago(now, now - 3 * 60_000), "3分前");
        assert_eq!(format_ago(now, now - 2 * 3_600_000), "2時間前");
        assert_eq!(format_ago(now, now - 30 * 86_400_000), "30日前");
        // 時計が僅かに前後しても負の値は出さない
        assert_eq!(format_ago(now, now + 5_000), "0秒前");
    }

    // --- セッションの名前（カード設計§12） ---

    /// 名前だけを差し替えられる素の `SessionMeta`。
    fn meta(session_title: Option<&str>) -> SessionMeta {
        SessionMeta {
            card_id: protocol::CardId::new(),
            project: protocol::ProjectId("/tmp/project".to_string()),
            claude_session_id: None,
            resumed_from: None,
            permission_mode: None,
            model: None,
            model_label: None,
            model_requested: None,
            status: protocol::SessionStatus::Working,
            stopped_from: None,
            subagent_active: 0,
            last_activity_at: 0,
            last_assistant_message: None,
            created_at: 0,
            hooks_seen: false,
            agent_id: None,
            agent_connected: true,
            account: None,
            toml_account: None,
            session_title: session_title.map(str::to_string),
            position: 0,
            nickname: None,
            branched_from: None,
            context_usage: None,
            effort: None,
            pending_prompt: None,
            screen_relay: None,
            rate_limits: None,
            cost: None,
        }
    }

    #[test]
    fn 止まったカードは詳細に何をしていたかを添え一覧はスリープのまま() {
        let mut 止まった = meta(None);
        止まった.agent_connected = false;
        止まった.status = protocol::SessionStatus::Ended { ok: true };
        止まった.stopped_from = Some(protocol::SessionStatus::Working);

        let detail = render_session_detail(&止まった, 0, None);
        assert!(
            detail.contains("スリープ（作業中のまま止まりました）"),
            "{detail}"
        );
        let table = render_sessions(std::slice::from_ref(&止まった), 0, None);
        assert!(table.contains("スリープ"), "{table}");
        assert!(!table.contains("作業中"), "{table}");
    }

    #[test]
    fn 詳細には名前が一行で出る() {
        let text = render_session_detail(&meta(Some("TODOを完了に変更する")), 0, None);
        assert!(text.contains("名前"), "名前の行が無い: {text}");
        assert!(
            text.contains("TODOを完了に変更する"),
            "名前が出ていない: {text}"
        );
    }

    /// **名前が無ければ行ごと出さない。** `-` を並べても「まだ付いていない」以上のことは
    /// 伝わらず、人が読む答えに空欄が増えるだけになる。
    #[test]
    fn 名前が無ければその行は出ない() {
        let text = render_session_detail(&meta(None), 0, None);
        assert!(!text.contains("名前"), "空欄の行が出ている: {text}");
    }

    /// 一覧のほうには**足さない**（カード設計§12）。1行に詰める形なので、列を増やすと
    /// 幅が破綻する。名前を読みたいときは `session show` を使う。
    #[test]
    fn 一覧には名前を出さない() {
        let text = render_sessions(&[meta(Some("TODOを完了に変更する"))], 0, None);
        assert!(
            !text.contains("TODOを完了に変更する"),
            "一覧に名前が出ている: {text}"
        );
    }
    // --- 窓で読む注記（`ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§8-1） ---

    fn chunk(start: u64, end: u64, bytes: u64) -> protocol::fs::FileChunk {
        protocol::fs::FileChunk {
            path: "/x".to_string(),
            start,
            end,
            bytes,
            text: String::new(),
            stamp: "s".to_string(),
            at_line_start: false,
        }
    }

    #[test]
    fn 窓の注記は続きの位置を具体の数で添える() {
        let text = render_range_note(&chunk(0, 262144, 6442450944));
        assert_eq!(
            text,
            "（0〜262144 バイト目／全体 6442450944 バイト。続きは --offset 262144）"
        );
        assert!(
            !text.contains("末尾まで"),
            "途中なのに末尾と言っている: {text}"
        );
    }

    #[test]
    fn 窓が末尾に届いたら続きを言わない() {
        let text = render_range_note(&chunk(6442188800, 6442450944, 6442450944));
        assert!(text.contains("末尾まで"), "末尾と言っていない: {text}");
        assert!(
            !text.contains("--offset"),
            "末尾なのに続きを言っている: {text}"
        );
        // 末尾の先を頼んだ空の窓も「末尾まで」
        let empty = render_range_note(&chunk(100, 100, 100));
        assert_eq!(empty, "（100〜100 バイト目／全体 100 バイト。末尾まで）");
    }

    #[test]
    fn 途中までの注記の続きの位置は字の数ではなくバイト数() {
        let content = protocol::fs::FileContent {
            path: "/x".to_string(),
            text: "あい".to_string(),
            truncated: true,
            bytes: 10_000_000,
            stamp: "s".to_string(),
            writable: false,
        };
        let text = render_truncated_note(&content);
        assert!(
            text.contains("続きは --offset 6 で読めます"),
            "多バイト字のバイト数（6）を出していない: {text}"
        );
        assert!(
            text.contains("10000000 バイト"),
            "全体の大きさが無い: {text}"
        );
    }
}
