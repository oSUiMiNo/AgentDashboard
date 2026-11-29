//! 権限モードの表と、端末フッタからの読み取り（設計§3・§5・§11）。
//!
//! # モードは3つの供給元から来る
//!
//! | 供給元 | いつ効くか |
//! |---|---|
//! | 起動引数（`--permission-mode`） | 起動した瞬間の初期値。**当てにはしない** |
//! | フックの `permission_mode` | 1ターン目以降。CLI 側の申告なので最も確か |
//! | 端末フッタ（`⏵⏵ accept edits on` 等） | 常時。起動直後と切替直後を埋める |
//!
//! フッタの読み取りが要るのは、実測で次の2つが分かったため（設計§11）。
//!
//! - **`SessionStart` フックは `permission_mode` を運ばない**ので、起動直後は分からない
//! - **モードを切り替えてもフックは1件も発火しない**ので、Shift+Tab の結果を確かめられない
//!
//! # 綴りが2つある
//!
//! 「毎回確認する」モードは、CLI の `--permission-mode` では `manual`、フックと設定では
//! `default`。**運ぶ値は正規値（`default`）へ寄せ、CLI へ渡すときだけ表で引き直す。**
//! 混ざると「起動したモードと違うモードへ変わった」ように見える。

use protocol::PermissionMode;
use std::process::Command;

/// 既知のモード1件。
///
/// **表に無い値でも動く**ことが前提なので、この表は「知っていれば便利なこと」だけを持つ。
/// 知らないモードは正規値をそのまま CLI へ渡し、フッタからは読み取れないだけで済む。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModeInfo {
    /// フックと設定ファイルが使う正規の綴り
    pub canonical: &'static str,
    /// CLI の `--permission-mode` へ渡す綴り
    pub cli: &'static str,
    /// 端末フッタに現れる語句。
    ///
    /// 記号（`⏸` / `⏵⏵`）を含めないのは、装飾として別々に色付けされうるため。
    /// 語句のほうが安定して拾える。
    pub footer: &'static str,
}

/// Claude Code のモード表（`claude --help` の choices と実測のフッタ。設計§11）。
///
/// **サービスごとの表**という形にしてある。codex 等を対象に足すときは同じ形の表を
/// もう1つ持てばよく、この表には手を入れない。
pub const CLAUDE_MODES: &[ModeInfo] = &[
    ModeInfo {
        canonical: "default",
        cli: "manual",
        footer: "manual mode on",
    },
    ModeInfo {
        canonical: "acceptEdits",
        cli: "acceptEdits",
        footer: "accept edits on",
    },
    ModeInfo {
        canonical: "plan",
        cli: "plan",
        footer: "plan mode on",
    },
    ModeInfo {
        canonical: "auto",
        cli: "auto",
        footer: "auto mode on",
    },
    ModeInfo {
        canonical: "dontAsk",
        cli: "dontAsk",
        footer: "don't ask on",
    },
    ModeInfo {
        canonical: "bypassPermissions",
        cli: "bypassPermissions",
        footer: "bypass permissions on",
    },
];

/// 正規値から表を引く。
pub fn info(mode: &PermissionMode) -> Option<&'static ModeInfo> {
    CLAUDE_MODES
        .iter()
        .find(|entry| entry.canonical == mode.as_str())
}

/// CLI の `--permission-mode` へ渡す綴りにする。
///
/// 表に無いモードはそのまま渡す。**知らないモードを弾かない**のは、CLI が先に新しい
/// モードを覚えた場合に、ダッシュボードを直さなくても使えるようにするため。
pub fn cli_argument(mode: &PermissionMode) -> String {
    match info(mode) {
        Some(entry) => entry.cli.to_string(),
        None => mode.as_str().to_string(),
    }
}

/// 端末に出ている内容から、いまのモードを読む。
///
/// # 最後に現れたものが勝つ
///
/// フッタは画面が更新されるたびに書き直されるので、スクロールバックには古いフッタが
/// 何度も残っている。**いちばん後ろに現れた目印**が現在のモードにあたる。
///
/// # 空白は当てにしない
///
/// 読む対象は端末の**生のバイト列**であって、レンダリング後の画面ではない。本物の TUI は
/// フッタを語ごとに別々に書き、間をカーソル移動で埋めるので、生の並びは
/// `⏵⏵accepteditson` のように**語間の空白が消える**（実測。設計§11）。画面で見えている
/// 形のまま照合すると、いつまでも一致しない。
///
/// そこで**両側から空白を取り除いてから**探す。色の指定などの制御シーケンスも先に落とす。
pub fn parse_footer(text: &str) -> Option<PermissionMode> {
    let plain = squeeze(&strip_ansi(text));
    CLAUDE_MODES
        .iter()
        .filter_map(|entry| plain.rfind(&squeeze(entry.footer)).map(|at| (at, entry)))
        .max_by_key(|(at, _)| *at)
        .map(|(_, entry)| PermissionMode::new(entry.canonical))
}

/// 空白（改行を含む）を全部取り除く。
///
/// 端末の生バイト列と目印を突き合わせるときは、必ずここを通す。TUI は語ごとに別々の
/// 書き込みをして間をカーソル移動で埋めるので、生の並びでは語間の空白が消える
/// （設計§11 の実測）。折り返しで語が行をまたいで割れる件も同じ理屈で吸収できる。
pub fn squeeze(text: &str) -> String {
    text.chars().filter(|ch| !ch.is_whitespace()).collect()
}

/// 端末の制御シーケンスを落として、見えている文字だけを残す。
///
/// 完全な端末エミュレーションはしない（それが要るなら構造化ビューの側でやる話になる）。
/// ここで欲しいのは「フッタの語句が入っているか」だけなので、色や移動の指定を
/// 取り除ければ足りる。
pub fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '\u{1b}' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            // CSI … 英字で終わる
            Some('[') => {
                for next in chars.by_ref() {
                    if next.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            // OSC … BEL か ESC \ で終わる
            Some(']') => {
                while let Some(next) = chars.next() {
                    if next == '\u{7}' {
                        break;
                    }
                    if next == '\u{1b}' {
                        chars.next();
                        break;
                    }
                }
            }
            // ESC + 1文字の短いシーケンス。落とすのは続く1文字だけ
            Some(_) => {}
            None => break,
        }
    }
    out
}

/// 全承認をスキップで起動したときに出る、責任の受諾を尋ねる画面の目印。
///
/// 一度受け入れると以後は出ないため、実測（設計§11）では**出せなかった**。文言は
/// 公式ドキュメントの説明に基づく推定なので、**目印は複数持ち、どれか1つでも当たれば
/// その画面とみなす**。外れても害は無い（後述のとおり、選択肢が読めなければ何も送らない）。
pub const BYPASS_NOTICE_MARKERS: &[&str] = &[
    "bypass permissions mode",
    "bypassing permissions",
    "accept all responsibility",
    "responsibility for actions",
];

/// 責任の受諾を尋ねる画面から、「受け入れる」選択肢の番号キーを探す。
///
/// # 決め打ちで Enter を送らない
///
/// この画面の**既定の選択肢は「いいえ（終了する）」**とされている。確かめずに確定を
/// 送ると、起動したはずのセッションが黙って終了する。そこで画面に並んでいる選択肢を
/// 読み、「はい」と書かれた行の番号を見つけたときだけ、その数字を送る。
///
/// 見つからなければ `None`。**何も送らない**のが正しい（利用者がターミナルビューで
/// 答えられる）。初期実装フェーズ3で、画面を見ずに送ったキーが別の相手に吸われる
/// 事故を実測しているので、ここは保守的に倒す。
pub fn accept_option_key(screen: &str) -> Option<char> {
    for line in strip_ansi(screen).lines() {
        let trimmed = line.trim_start_matches([' ', '\t', '❯', '>', '*', '│']);
        let trimmed = trimmed.trim_start();
        let mut chars = trimmed.chars();
        let Some(digit) = chars.next().filter(char::is_ascii_digit) else {
            continue;
        };
        if chars.next() != Some('.') {
            continue;
        }
        let rest = chars.as_str().trim().to_lowercase();
        // 「No, exit」を「yes」と取り違えないよう、否定の側を先に弾く
        if rest.starts_with("no") {
            continue;
        }
        if rest.starts_with("yes") {
            return Some(digit);
        }
    }
    None
}

/// 方向キーの下。
pub const KEY_DOWN: &[u8] = b"\x1b[B";
/// 方向キーの上。
pub const KEY_UP: &[u8] = b"\x1b[A";
/// 確定。
pub const KEY_ENTER: &[u8] = b"\r";

/// 確認の画面（選択肢を並べ、方向キーでカーソルを動かし、Enter で確定する形）の選択肢。
///
/// [`accept_option_key`] と違い、**番号を要らない**。claude 2.1.263 以降の信頼の確認と
/// 全承認スキップの確認は、番号が消えて並びも「終了」が先頭に入れ替わった。
/// **文言は1文字も変わっていないので、目印の照合だけでは並びの変化に気づけない。**
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfirmMenu {
    /// 上から順の選択肢。番号と印を除き、小文字にしてある
    pub labels: Vec<String>,
    /// カーソルがある選択肢の位置（`labels` の添字）
    pub selected: usize,
}

/// 描き終えた画面から、カーソルのある選択肢の並びを読む。
///
/// # 渡すのは描き終えた画面である
///
/// [`crate::session::activity::render`] を通した文字列を渡す。生のバイト列から ANSI を
/// 落としただけのものは、描き直しの途中の姿が積み重なっていて、**「いまカーソルがどこか」
/// を決められない**（カーソルを動かすたびに画面を消して書き直すため、古い `❯` が残る）。
///
/// # どこまでを選択肢とみなすか
///
/// 最後の `❯` の行を起点に、**字下げがカーソルの行の2つ右**に揃った連続する行（`❯ ` の幅の
/// ぶん）を選択肢とする。質問文や案内の行は字下げが違うか、空行で切れる。
pub fn read_confirm_menu(screen: &str) -> Option<ConfirmMenu> {
    let lines: Vec<&str> = screen.lines().collect();
    let cursor = lines
        .iter()
        .rposition(|line| line.trim_start().starts_with('❯'))?;
    let indent_of = |line: &str| line.chars().take_while(|ch| *ch == ' ').count();
    let option_indent = indent_of(lines[cursor]) + 2;
    let is_option = |line: &str| {
        let lowered = line.trim().to_lowercase();
        !lowered.is_empty()
            && indent_of(line) == option_indent
            && !lowered.starts_with("enter to")
            && !lowered.starts_with("esc to")
    };

    let mut first = cursor;
    while first > 0 && is_option(lines[first - 1]) {
        first -= 1;
    }
    let mut last = cursor;
    while last + 1 < lines.len() && is_option(lines[last + 1]) {
        last += 1;
    }
    Some(ConfirmMenu {
        labels: lines[first..=last]
            .iter()
            .map(|line| option_label(line))
            .collect(),
        selected: cursor - first,
    })
}

/// 選択肢の1行から、カーソルの印と番号（`1.`）を除いた小文字の文字列を取る。
fn option_label(line: &str) -> String {
    let text = line.trim().trim_start_matches('❯').trim_start();
    let digits = text.chars().take_while(char::is_ascii_digit).count();
    let text = match text[digits..].strip_prefix(['.', ')']) {
        Some(rest) if digits > 0 => rest,
        _ => text,
    };
    text.trim().to_lowercase()
}

/// 確認の画面を「受け入れる」側へ進めるための次の1手。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfirmStep {
    /// カーソルが「受け入れる」の上にある。**Enter を送ってよいのはこのときだけ。**
    Confirm { label: String },
    /// 「受け入れる」はカーソルの下にある。方向キーの下を1回送って、描き直しを読み直す
    MoveDown { selected: usize },
    /// 「受け入れる」はカーソルの上にある。方向キーの上を1回送って、描き直しを読み直す
    MoveUp { selected: usize },
    /// 読めない・決められない。**何も送らない。** 理由はログに残す
    Unreadable(&'static str),
}

/// 画面を読んで、「受け入れる」選択肢へカーソルを運ぶ次の1手を決める。
///
/// `affirmative` は「受け入れる」選択肢の文言の前方一致（小文字。例：`yes, i trust`）。
/// **「yes で始まる行」のような広い指定にしない**——直後に出る別の確認（例：全承認
/// スキップの `Yes, I accept`）にまで答えてしまう。
///
/// # 決め打ちで Enter を送らない
///
/// この種の確認は既定が「終了」のことがある。並びが入れ替わっても、**カーソルが
/// 「受け入れる」の上にあると画面から読めたときだけ**確定する。**1手ごとに画面を読み直す**
/// ので、描き直しが遅れても、別の選択肢を確定することは無い。
pub fn next_confirm_step(screen: &str, affirmative: &[&str]) -> ConfirmStep {
    let Some(menu) = read_confirm_menu(screen) else {
        return ConfirmStep::Unreadable("カーソルのある選択肢を読み取れません");
    };
    let mut targets = menu.labels.iter().enumerate().filter(|(_, label)| {
        affirmative
            .iter()
            .any(|prefix| label.starts_with(&prefix.to_lowercase()))
    });
    let Some((target, label)) = targets.next() else {
        return ConfirmStep::Unreadable("「受け入れる」の選択肢が並びに見当たりません");
    };
    if targets.next().is_some() {
        return ConfirmStep::Unreadable("「受け入れる」に当たる選択肢が2つ以上あります");
    }
    match target.cmp(&menu.selected) {
        std::cmp::Ordering::Equal => ConfirmStep::Confirm {
            label: label.clone(),
        },
        std::cmp::Ordering::Greater => ConfirmStep::MoveDown {
            selected: menu.selected,
        },
        std::cmp::Ordering::Less => ConfirmStep::MoveUp {
            selected: menu.selected,
        },
    }
}

/// `claude --help` の出力から `--permission-mode` の選択肢を取り出す。
///
/// 出力は端末幅で折り返されるので、`(choices: …)` は複数行にまたがる。閉じ括弧までを
/// ひとまとまりとして読み、引用符で囲まれた語を拾う。
///
/// **解析できなければ空を返す。** 呼び出し側は静的な表へ落ちる（設計§3）。ここが
/// 壊れても「いま何のモードか」の表示は死なない。
pub fn parse_help_choices(help: &str) -> Vec<PermissionMode> {
    let Some(at) = help.find("--permission-mode") else {
        return Vec::new();
    };
    let rest = &help[at..];
    let Some(start) = rest.find("(choices:") else {
        return Vec::new();
    };
    let tail = &rest[start..];
    let Some(end) = tail.find(')') else {
        return Vec::new();
    };

    let mut modes = Vec::new();
    let mut inside = false;
    let mut current = String::new();
    for ch in tail[..end].chars() {
        if ch == '"' {
            if inside {
                // 綴りが違うだけの別名（manual）も、運ぶ値は正規値へ寄せる
                let mode = PermissionMode::new(std::mem::take(&mut current));
                if !modes.contains(&mode) {
                    modes.push(mode);
                }
            }
            inside = !inside;
            continue;
        }
        if inside {
            current.push(ch);
        }
    }
    modes
}

/// その CLI が受け付けるモードを求める。
///
/// `--help` を1回だけ起動して読む。**読めなければ静的な表**（[`CLAUDE_MODES`]）へ落ちる。
/// `--help` はモデルへ問い合わせないので、クォータは消費しない。
pub fn supported_modes(program: &str) -> Vec<PermissionMode> {
    let parsed = Command::new(program)
        .arg("--help")
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| {
            let text = String::from_utf8_lossy(&output.stdout).into_owned();
            parse_help_choices(&text)
        })
        .unwrap_or_default();

    if parsed.is_empty() {
        tracing::info!("--help から権限モードを読めませんでした。既知の表を使います");
        return fallback_modes();
    }
    parsed
}

/// 静的な表から作る、既知のモード一覧。
pub fn fallback_modes() -> Vec<PermissionMode> {
    CLAUDE_MODES
        .iter()
        .map(|entry| PermissionMode::new(entry.canonical))
        .collect()
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    #[test]
    fn 正規値から表を引ける() {
        let manual = PermissionMode::new("manual");
        assert_eq!(manual.as_str(), "default", "先に正規値へ寄る");
        assert_eq!(
            info(&manual).unwrap().cli,
            "manual",
            "CLI へは manual で渡す"
        );
        assert_eq!(
            cli_argument(&PermissionMode::new("bypassPermissions")),
            "bypassPermissions"
        );
    }

    #[test]
    fn 表に無いモードもそのままCLIへ渡す() {
        // CLI が先に新しいモードを覚えた場合に、ダッシュボードを直さなくても使えること
        let unknown = PermissionMode::new("まだ知らないモード");
        assert!(info(&unknown).is_none());
        assert_eq!(cli_argument(&unknown), "まだ知らないモード");
    }

    #[test]
    fn フッタから全モードを読める() {
        // 実測した文字列そのまま（設計§11）
        let table = [
            ("  ⏸ manual mode on · ? for shortcuts", "default"),
            ("  ⏵⏵ accept edits on (shift+tab to cycle)", "acceptEdits"),
            ("  ⏸ plan mode on (shift+tab to cycle)", "plan"),
            ("  ⏵⏵ auto mode on · ← for agents", "auto"),
            ("  ⏵⏵ don't ask on (shift+tab to cycle)", "dontAsk"),
            (
                "  ⏵⏵ bypass permissions on · ← for agents",
                "bypassPermissions",
            ),
        ];
        for (line, expected) in table {
            assert_eq!(
                parse_footer(line),
                Some(PermissionMode::new(expected)),
                "{line}"
            );
        }
    }

    #[test]
    fn フッタは最後に現れたものが勝つ() {
        // 画面が更新されるたびにフッタは書き直される。古いものがスクロールバックに
        // 残っているので、いちばん後ろを見ないと切替が反映されない
        let scrollback = "⏸ manual mode on\n出力\n⏵⏵ accept edits on\n出力\n⏸ plan mode on\n";
        assert_eq!(parse_footer(scrollback), Some(PermissionMode::new("plan")));
    }

    #[test]
    fn 生のバイト列のように空白が消えていても読める() {
        // 本物の TUI はフッタを語ごとに別々に書き、間はカーソル移動で埋める。
        // 生の並びには空白が入らない（実測。設計§11）。画面で見えている形しか
        // 照合できないと、実物では永久に読めない
        let raw = "⏵⏵accepteditson (shift+tabtocycle)·←foragents";
        assert_eq!(parse_footer(raw), Some(PermissionMode::new("acceptEdits")));

        let raw = "⏸manualmodeon·?forshortcuts";
        assert_eq!(parse_footer(raw), Some(PermissionMode::new("default")));

        // 語が行をまたいで割れていても読める（折り返しで改行が入る）
        let raw = "⏵⏵bypass\npermissions\non";
        assert_eq!(
            parse_footer(raw),
            Some(PermissionMode::new("bypassPermissions"))
        );
    }

    #[test]
    fn 色の指定が語句に挟まっても読める() {
        // 生のバイト列には色の指定が混ざる。見えている文字が同じなら読めること
        let colored = "\u{1b}[2m⏵⏵ \u{1b}[0maccept\u{1b}[1m edits on\u{1b}[0m";
        assert_eq!(
            parse_footer(colored),
            Some(PermissionMode::new("acceptEdits"))
        );
    }

    #[test]
    fn フッタが無ければ読めない() {
        assert_eq!(parse_footer("ただの出力\n"), None);
        assert_eq!(parse_footer(""), None);
    }

    #[test]
    fn 受諾の選択肢だけを見つけて番号を返す() {
        // 既定の選択肢は「いいえ（終了する）」とされている。決め打ちで確定を送ると
        // 起動したはずのセッションが黙って終わるので、番号を読んでから送る
        let screen = "\
 WARNING: Claude Code running in Bypass Permissions mode
 By proceeding, you accept all responsibility for actions taken
 ❯ 1. No, exit
   2. Yes, I accept
";
        assert!(
            BYPASS_NOTICE_MARKERS
                .iter()
                .any(|marker| strip_ansi(screen).to_lowercase().contains(marker))
        );
        assert_eq!(accept_option_key(screen), Some('2'));
    }

    #[test]
    fn 選択肢が読めなければ何も送らない() {
        // 分からないときに送らないのが正しい。利用者がターミナルで答えられる
        assert_eq!(accept_option_key("ただの画面"), None);
        assert_eq!(accept_option_key(" 1. No, exit\n 2. Nope"), None);
        assert_eq!(accept_option_key(""), None);
    }

    #[test]
    fn helpの選択肢を折り返しをまたいで読める() {
        // 実際の `claude --help` は端末幅で折り返す
        let help = "\
  --permission-mode <mode>              Permission mode to use for the session
                                        (choices: \"acceptEdits\", \"auto\",
                                        \"bypassPermissions\", \"manual\",
                                        \"dontAsk\", \"plan\")
  --plugin-dir <path>                   Load a plugin
";
        let modes: Vec<String> = parse_help_choices(help)
            .into_iter()
            .map(|mode| mode.as_str().to_string())
            .collect();
        assert_eq!(
            modes,
            [
                "acceptEdits",
                "auto",
                "bypassPermissions",
                // manual は正規値へ寄る
                "default",
                "dontAsk",
                "plan"
            ]
        );
    }

    #[test]
    fn 解析できない出力では空を返して静的な表へ落ちる() {
        // ここが壊れても機能は死なない（表示は解析結果に依存しない）
        assert!(parse_help_choices("").is_empty());
        assert!(parse_help_choices("--permission-mode <mode>  説明だけ").is_empty());
        assert!(parse_help_choices("--permission-mode (choices: 閉じ括弧が無い").is_empty());
        assert_eq!(fallback_modes().len(), CLAUDE_MODES.len());
    }
    /// 確認の画面の見本。**番号が無く、「終了」が先頭でカーソルもそこにある**（2.1.263 以降）。
    ///
    /// 手書きの再構成で、実物ではない（`fixtures/README.md` の `synthetic/screens/`）。
    const 信頼_終了が先頭: &str =
        include_str!("../../../../../fixtures/synthetic/screens/trust-no-first.txt");
    const 全承認スキップ_終了が先頭: &str =
        include_str!("../../../../../fixtures/synthetic/screens/bypass-notice-no-first.txt");
    /// 前の版（2.1.228）の実物。**番号つきで「信頼する」が先頭**。
    const 信頼_前の版: &str = include_str!("../../../../../fixtures/v2.1.228/screens/trust.txt");
    const 権限確認: &str = include_str!("../../../../../fixtures/v2.1.228/screens/permission.txt");

    const 信頼する: &[&str] = &["yes, i trust"];
    const 受け入れる: &[&str] = &["yes, i accept"];

    #[test]
    fn 終了が先頭の画面では信頼する側へ下げてから確定する() {
        assert_eq!(
            read_confirm_menu(信頼_終了が先頭),
            Some(ConfirmMenu {
                labels: vec![
                    "no, exit".to_string(),
                    "yes, i trust this folder".to_string()
                ],
                selected: 0,
            })
        );
        // **素の Enter はここで「終了」を確定する。** 送ってはいけない
        assert_eq!(
            next_confirm_step(信頼_終了が先頭, 信頼する),
            ConfirmStep::MoveDown { selected: 0 }
        );

        // 1回下げて描き直された画面では、確定してよい
        let 下げた後 = 信頼_終了が先頭
            .replace("❯ No, exit", "  No, exit")
            .replace("  Yes, I trust this folder", "❯ Yes, I trust this folder");
        assert_eq!(
            next_confirm_step(&下げた後, 信頼する),
            ConfirmStep::Confirm {
                label: "yes, i trust this folder".to_string()
            }
        );
    }

    #[test]
    fn 前の版のようにカーソルが信頼するにあれば確定する() {
        assert_eq!(
            next_confirm_step(信頼_前の版, 信頼する),
            ConfirmStep::Confirm {
                label: "yes, i trust this folder".to_string()
            }
        );
    }

    #[test]
    fn 信頼するが上にあってカーソルが終了にあれば上げる() {
        let 画面 = "\
Quick safety check
 
  1. Yes, I trust this folder
❯ 2. No, exit

Enter to confirm";
        assert_eq!(
            next_confirm_step(画面, 信頼する),
            ConfirmStep::MoveUp { selected: 1 }
        );
    }

    #[test]
    fn 全承認スキップの確認も同じ部品で読める() {
        assert_eq!(
            next_confirm_step(全承認スキップ_終了が先頭, 受け入れる),
            ConfirmStep::MoveDown { selected: 0 }
        );
        // **信頼の確認の文言では、この画面に答えない**（直後に出る別の確認へ答えてしまう
        // 広い指定にしない）
        assert!(matches!(
            next_confirm_step(全承認スキップ_終了が先頭, 信頼する),
            ConfirmStep::Unreadable(_)
        ));
    }

    #[test]
    fn 別の確認の画面には答えない() {
        // 権限確認は「Yes」「Yes, allow all edits」「No」の3つ。信頼の文言には当たらない
        assert!(matches!(
            next_confirm_step(権限確認, 信頼する),
            ConfirmStep::Unreadable(_)
        ));
        // 入力欄の `❯`（選択肢ではない）
        assert!(matches!(
            next_confirm_step("❯ report.txt というファイルを作って", 信頼する),
            ConfirmStep::Unreadable(_)
        ));
        assert!(matches!(
            next_confirm_step("", 信頼する),
            ConfirmStep::Unreadable(_)
        ));
    }

    #[test]
    fn 受け入れる選択肢が2つあれば決められない() {
        let 画面 = "\
❯ Yes, I trust this folder
  Yes, I trust this folder too
  No, exit";
        assert!(matches!(
            next_confirm_step(画面, 信頼する),
            ConfirmStep::Unreadable(_)
        ));
    }

    #[test]
    fn 描き直された端末は描き終えた画面で読む() {
        // カーソルを動かすたびに、本物は選択肢の行を消して書き直す
        let 描いた = "Security guide\r\n\r\n\x1b[36m❯\x1b[39m No, exit\r\n  Yes,\x1b[1CI\x1b[1Ctrust\x1b[1Cthis\x1b[1Cfolder\r\n";
        let 描き直し = "\x1b[2A\x1b[2K  No, exit\r\n\x1b[2K\x1b[36m❯\x1b[39m Yes,\x1b[1CI\x1b[1Ctrust\x1b[1Cthis\x1b[1Cfolder\r\n";
        let 流れ = format!("{描いた}{描き直し}");

        let 画面 = crate::session::activity::render(流れ.as_bytes(), 80, 24);
        let menu = read_confirm_menu(&画面).expect("描き終えた画面なら読める");
        assert_eq!(menu.selected, 1, "描き終えた画面:\n{画面}");
        assert_eq!(
            next_confirm_step(&画面, 信頼する),
            ConfirmStep::Confirm {
                label: "yes, i trust this folder".to_string()
            }
        );
    }

    #[test]
    fn 書く順と画面の並びが違っても描き終えた画面の並びで決める() {
        // 画面の4行目に「終了」、5行目に「信頼する」を、**5行目から先に**書く。
        // 書いた順に並べた文字列では「信頼する → 終了」に見えるが、**画面の並びは逆**
        // （「終了」が上でカーソルもそこ）
        let 流れ =
            "\x1b[2J\x1b[3;1HSecurity guide\x1b[5;1H  Yes, I trust this folder\x1b[4;1H❯ No, exit";

        let 画面 = crate::session::activity::render(流れ.as_bytes(), 80, 24);
        assert_eq!(
            next_confirm_step(&画面, 信頼する),
            ConfirmStep::MoveDown { selected: 0 },
            "描き終えた画面:\n{画面}"
        );
        // 同じ流れから ANSI だけを落とした文字列では、行の並びが崩れて正しく読めない
        // （改行ではなくカーソルの移動で行を分けているので、1行に潰れる）
        assert_ne!(
            next_confirm_step(&strip_ansi(流れ), 信頼する),
            ConfirmStep::MoveDown { selected: 0 }
        );
    }
}
