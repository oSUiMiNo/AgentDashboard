//! 端末に出ている許可の窓を読む（確認の台と選択の台の作り直し 設計 A-5・A-7）。
//!
//! 親の会話の確認は、端末にも同じ窓が並んで出る。窓の種類の行と中身が確認の `tool_input` と
//! 合うものだけを結び付けて、理由と自動で拒否されるまでの秒数を読む。

use super::relay::window_head;
use protocol::{PendingPrompt, PromptNotice, Timestamp};
use serde_json::Value;

const COUNTDOWN: &str = "automatically block this request in ";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WindowKind {
    Bash,
    PowerShell,
    Edit,
    Write,
    Fetch,
}

const TITLES: [(&str, WindowKind); 6] = [
    ("Bash command", WindowKind::Bash),
    ("PowerShell command", WindowKind::PowerShell),
    ("Edit file", WindowKind::Edit),
    ("Create file", WindowKind::Write),
    ("Overwrite file", WindowKind::Write),
    ("Fetch", WindowKind::Fetch),
];

/// 読み取れた窓1つ。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptWindow {
    kind: WindowKind,
    target: String,
    cut: bool,
    reason: Vec<String>,
    auto_deny_secs: Option<i64>,
}

pub fn binds_tool(tool_name: &str) -> bool {
    matches!(
        tool_name,
        "Bash" | "PowerShell" | "Edit" | "MultiEdit" | "Write" | "WebFetch"
    )
}

impl PromptWindow {
    pub fn matches(&self, prompt: &PendingPrompt) -> bool {
        let text = |key: &str| prompt.tool_input.get(key).and_then(Value::as_str);
        match (self.kind, prompt.tool_name.as_str()) {
            (WindowKind::Bash, "Bash") | (WindowKind::PowerShell, "PowerShell") => {
                text("command").is_some_and(|command| self.holds(&squeeze(command)))
            }
            (WindowKind::Edit, "Edit" | "MultiEdit") | (WindowKind::Write, "Write") => {
                text("file_path").is_some_and(|path| shows_path(&squeeze(path), &self.target))
            }
            (WindowKind::Fetch, "WebFetch") => text("url")
                .is_some_and(|url| self.holds(&squeeze(url)) || host_of(url) == self.target),
            _ => false,
        }
    }

    fn holds(&self, full: &str) -> bool {
        !self.target.is_empty()
            && (full == self.target || (self.cut && full.starts_with(&self.target)))
    }

    /// まだ読めていない欄だけを足す。**足したら `true`。**
    pub fn fill(&self, notice: &mut Option<PromptNotice>, now: Timestamp) -> bool {
        let mut next = notice.clone().unwrap_or_default();
        if next.reason.is_empty() {
            next.reason = self.reason.clone();
        }
        if next.auto_deny_at.is_none() {
            next.auto_deny_at = self.auto_deny_secs.map(|secs| now + secs * 1000);
        }
        if next == PromptNotice::default() || notice.as_ref() == Some(&next) {
            return false;
        }
        *notice = Some(next);
        true
    }
}

fn squeeze(text: &str) -> String {
    text.chars().filter(|ch| !ch.is_whitespace()).collect()
}

fn host_of(url: &str) -> String {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    rest.split(['/', '?', '#'])
        .next()
        .unwrap_or_default()
        .to_string()
}

fn shows_path(full: &str, shown: &str) -> bool {
    let mut shown = shown;
    while let Some(rest) = ["../", "./", "~/"]
        .iter()
        .find_map(|prefix| shown.strip_prefix(prefix))
    {
        shown = rest;
    }
    !shown.is_empty() && (full == shown || full.ends_with(&format!("/{shown}")))
}

fn title_of(line: &str) -> Option<WindowKind> {
    let line = line.trim();
    TITLES.iter().find_map(|(title, kind)| {
        let rest = line.strip_prefix(title)?;
        let bare = rest.is_empty() || rest.starts_with("  ") || rest.starts_with(" ·");
        (bare && !rest.contains("from the ")).then_some(*kind)
    })
}

fn is_dashed_rule(line: &str) -> bool {
    let line = line.trim();
    !line.is_empty() && line.chars().all(|ch| ch == '╌')
}

fn unframe(line: &str) -> &str {
    let line = line.trim_start();
    line.strip_prefix('│').unwrap_or(line).trim()
}

fn cells(text: &str) -> usize {
    text.chars()
        .map(|ch| match ch {
            '\u{1100}'..='\u{115f}'
            | '\u{2e80}'..='\u{a4cf}'
            | '\u{ac00}'..='\u{d7a3}'
            | '\u{f900}'..='\u{faff}'
            | '\u{fe30}'..='\u{fe4f}'
            | '\u{ff00}'..='\u{ff60}'
            | '\u{ffe0}'..='\u{ffe6}'
            | '\u{1f300}'..='\u{1f64f}'
            | '\u{20000}'..='\u{3fffd}' => 2,
            _ => 1,
        })
        .sum()
}

fn reason_lines(lines: &[String], width: usize) -> Vec<String> {
    let mut reason: Vec<String> = Vec::new();
    let mut previous: Option<&str> = None;
    for line in lines {
        let text = line
            .trim_start()
            .starts_with('│')
            .then(|| unframe(line))
            .filter(|text| !text.is_empty());
        let Some(text) = text else {
            previous = None;
            continue;
        };
        let wrapped = previous.is_some_and(|before| {
            let word = text.split_whitespace().next().unwrap_or_default();
            cells(before.trim_end()) + 1 + cells(word) >= width
        });
        match reason.last_mut() {
            Some(last) if wrapped => {
                last.push(' ');
                last.push_str(text);
            }
            _ => reason.push(text.to_string()),
        }
        previous = Some(line);
    }
    reason
}

fn countdown_secs(lines: &[String]) -> Option<i64> {
    let joined = lines
        .iter()
        .flat_map(|line| line.split_whitespace())
        .collect::<Vec<_>>()
        .join(" ");
    let after = &joined[joined.find(COUNTDOWN)? + COUNTDOWN.len()..];
    let (minutes, rest) = after.split_once(':')?;
    let seconds: String = rest.chars().take_while(char::is_ascii_digit).collect();
    Some(minutes.parse::<i64>().ok()? * 60 + seconds.parse::<i64>().ok()?)
}

/// 画面の行（上から下まで）と画面の幅から、許可の窓を読む。窓が無ければ `None`。
pub fn read_window(lines: &[String], width: usize) -> Option<PromptWindow> {
    let head = window_head(lines, width)?;
    let body = &lines[head + 1..];
    let title = body.iter().position(|line| !line.trim().is_empty())?;
    let kind = title_of(&body[title])?;
    let body = &body[title + 1..];
    let rules: Vec<usize> = (0..body.len())
        .filter(|row| is_dashed_rule(&body[*row]))
        .collect();
    let first = *rules.first()?;
    let second = rules.get(1).copied();
    let inside = &body[first + 1..second.unwrap_or(body.len())];
    let mut cut = false;
    let target = match kind {
        WindowKind::Bash | WindowKind::PowerShell => {
            let mut block = String::new();
            for line in inside {
                let text = unframe(line);
                if text.starts_with("Do you want") {
                    break;
                }
                if let Some(head) = text.strip_suffix('…') {
                    block.push_str(&squeeze(head));
                    cut = true;
                    break;
                }
                block.push_str(&squeeze(text));
            }
            block
        }
        WindowKind::Edit | WindowKind::Write => {
            body[..first].iter().map(|line| squeeze(line)).collect()
        }
        WindowKind::Fetch => {
            let url: String = inside
                .iter()
                .map(|line| unframe(line))
                .skip_while(|line| !line.starts_with("url:"))
                .take_while(|line| !line.starts_with("prompt:"))
                .map(squeeze)
                .collect();
            match url.strip_prefix("url:") {
                Some(url) => url.to_string(),
                None => body[..first]
                    .iter()
                    .find_map(|line| line.split_once("fetch content from "))
                    .map(|(_, host)| host.trim().to_string())?,
            }
        }
    };
    let below = &body[rules.last().map_or(first, |last| *last) + 1..];
    Some(PromptWindow {
        kind,
        target,
        cut,
        reason: if second.is_some() {
            reason_lines(below, width)
        } else {
            Vec::new()
        },
        auto_deny_secs: countdown_secs(below),
    })
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;
    use serde_json::json;

    macro_rules! 写し {
        ($name:literal) => {
            include_str!(concat!("../../../../../fixtures/v2.1.358/screens/", $name))
        };
    }

    fn 読む(screen: &str) -> Option<PromptWindow> {
        let lines: Vec<String> = screen.lines().map(|l| l.trim_end().to_string()).collect();
        let width = lines
            .iter()
            .filter(|line| !line.is_empty() && line.trim().chars().all(|ch| ch == '─'))
            .map(|line| line.chars().count())
            .max()
            .unwrap_or(0);
        read_window(&lines, width)
    }

    fn 確認(tool: &str, input: Value) -> PendingPrompt {
        crate::session::prompt::pending_from_payload(
            &json!({"tool_name": tool, "tool_input": input}),
        )
        .expect("作れること")
    }

    const 長い命令: &str = "cat > note.md <<-'E'\n\t`$$(` という書き方の説明。長い行は端末の幅で折り返す。これは表示の確かめのための、何も消さない文です。\n\tE\necho \"$$(date)\" ; grep -n '^' note.md | cut -c1-200";

    #[test]
    fn 理由の行と残り秒数を読む() {
        let window = 読む(写し!("permission-bash-safety.txt")).expect("窓があること");
        assert_eq!(window.auto_deny_secs, Some(117));
        let text = window.reason.join("\n");
        assert!(
            text.contains("so it can't rule out a dangerous removal."),
            "{text}"
        );
        assert!(
            text.contains("Read the command, and don't go ahead if you can't tell what it does."),
            "{text}"
        );
        assert!(!text.contains('│'), "{text}");
        assert!(!text.contains("note.md"), "命令の行は理由ではない: {text}");
        assert!(window.matches(&確認("Bash", json!({"command": 長い命令}))));
    }

    #[test]
    fn 理由の無い窓は理由も残り秒数も空() {
        for screen in [
            写し!("permission-bash-short.txt"),
            写し!("permission-edit.txt"),
            写し!("permission-write.txt"),
            写し!("permission-webfetch.txt"),
        ] {
            let window = 読む(screen).expect("窓があること");
            assert!(window.reason.is_empty(), "{window:?}");
            assert_eq!(window.auto_deny_secs, None);
        }
    }

    #[test]
    fn 窓は種類の行と中身が合う確認にだけ結び付く() {
        let 一覧 = [
            (
                写し!("permission-bash-short.txt"),
                確認("Bash", json!({"command": "bash cmd.txt"})),
            ),
            (
                写し!("permission-edit.txt"),
                確認("Edit", json!({"file_path": "/home/user/project/table.md"})),
            ),
            (
                写し!("permission-write.txt"),
                確認("Write", json!({"file_path": "/home/user/project/list.md"})),
            ),
            (
                写し!("permission-webfetch.txt"),
                確認(
                    "WebFetch",
                    json!({"url": "https://example.com/", "prompt": "題"}),
                ),
            ),
        ];
        for (at, (screen, _)) in 一覧.iter().enumerate() {
            let window = 読む(screen).expect("窓があること");
            for (other, (_, prompt)) in 一覧.iter().enumerate() {
                assert_eq!(window.matches(prompt), at == other, "窓{at} と確認{other}");
            }
        }
        let window = 読む(写し!("permission-bash-short.txt")).expect("窓があること");
        for command in ["bash cmd.txt --force", "bash cmd", "ls"] {
            assert!(
                !window.matches(&確認("Bash", json!({"command": command}))),
                "{command}"
            );
        }
        let window = 読む(写し!("permission-edit.txt")).expect("窓があること");
        assert!(!window.matches(&確認(
            "Edit",
            json!({"file_path": "/home/user/project/other-table.md"})
        )));
    }

    #[test]
    fn 作業役の窓と許可でない窓は読まない() {
        for screen in [
            写し!("permission-bash-subagent.txt"),
            写し!("teach-auto-mode.txt"),
            写し!("trust-folder.txt"),
            写し!("bypass-notice.txt"),
            "❯ 合計を出して\n",
            "",
        ] {
            assert_eq!(読む(screen), None, "{screen}");
        }
    }

    #[test]
    fn 狭い画面で折られた理由は1つの文につなぐ() {
        let rule = "─".repeat(40);
        let dashed = "╌".repeat(40);
        let screen = format!(
            "{rule}\n Bash command\n 説明\n{dashed}\n rm -rf build\n{dashed}\n\n │ Claude Code can't rule out a\n │ dangerous removal.\n ⚠ Claude Code will automatically block\n this request in 0:45, to avoid\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n"
        );
        let window = 読む(&screen).expect("窓があること");
        assert_eq!(
            window.reason,
            ["Claude Code can't rule out a dangerous removal."]
        );
        assert_eq!(window.auto_deny_secs, Some(45));
    }

    #[test]
    fn 読めた欄だけを足して読み直しでは動かさない() {
        let window = 読む(写し!("permission-bash-safety.txt")).expect("窓があること");
        let mut notice = None;
        assert!(window.fill(&mut notice, 1_000));
        let first = notice.clone().expect("入ること");
        assert_eq!(first.auto_deny_at, Some(118_000));
        assert!(!window.fill(&mut notice, 2_000), "2回目は動かさない");
        assert_eq!(notice, Some(first));
        let plain = 読む(写し!("permission-bash-short.txt")).expect("窓があること");
        let mut none = None;
        assert!(!plain.fill(&mut none, 1_000));
        assert_eq!(none, None);
    }
}
