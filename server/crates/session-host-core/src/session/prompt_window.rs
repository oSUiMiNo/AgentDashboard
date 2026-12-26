//! 端末に出ている許可の窓を読む（確認の台と選択の台の作り直し 設計 A-5・A-7）。
//!
//! 親の会話の確認は、端末にも同じ窓が並んで出る。窓の種類の行と中身が確認の `tool_input` と
//! 合うものだけを結び付けて、理由と自動で拒否されるまでの秒数を読む。

use super::relay::window_head;
use protocol::{PendingPrompt, PromptNotice, Timestamp};
use serde_json::Value;

const COUNTDOWN: &str = "automatically block this request in ";
const SKILL_TITLE: &str = "Use skill \"";
const TOOL_TITLE: &str = "Tool use";
const MCP_ABOUT: &str = "About the ";
const SEARCH_DESCRIPTION: &str = "Claudewantstosearchtheweb";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WindowKind {
    Bash,
    PowerShell,
    Edit,
    Write,
    Fetch,
    Mcp,
    Search,
    Read,
    Skill,
}

const TITLES: [(&str, WindowKind); 7] = [
    ("Bash command", WindowKind::Bash),
    ("PowerShell command", WindowKind::PowerShell),
    ("Edit file", WindowKind::Edit),
    ("Create file", WindowKind::Write),
    ("Overwrite file", WindowKind::Write),
    ("Fetch", WindowKind::Fetch),
    ("Read file", WindowKind::Read),
];

/// 読み取れた窓1つ。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptWindow {
    kind: WindowKind,
    target: String,
    cut: bool,
    values: Vec<ShownValue>,
    reason: Vec<String>,
    auto_deny_secs: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ShownValue {
    name: String,
    text: String,
    framed: bool,
}

pub fn binds_tool(tool_name: &str) -> bool {
    tool_name.starts_with("mcp__")
        || matches!(
            tool_name,
            "Bash"
                | "PowerShell"
                | "Edit"
                | "MultiEdit"
                | "Write"
                | "WebFetch"
                | "WebSearch"
                | "Read"
                | "Skill"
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
            (WindowKind::Mcp, name) => self.shows_call(name, &prompt.tool_input),
            (WindowKind::Search, "WebSearch") => self.shows_search(&prompt.tool_input),
            (WindowKind::Read, "Read") => shows_read(&prompt.tool_input, &self.target),
            (WindowKind::Skill, "Skill") => text("skill")
                .is_some_and(|skill| squeeze(skill.trim_start_matches('/')) == self.target),
            _ => false,
        }
    }

    fn shows_call(&self, tool_name: &str, input: &Value) -> bool {
        let Some((server, _)) = tool_name
            .strip_prefix("mcp__")
            .and_then(|rest| rest.split_once("__"))
        else {
            return false;
        };
        let server = plain_name(server);
        if server.is_empty() || server != self.target {
            return false;
        }
        let Some(input) = input.as_object() else {
            return input.is_null() && self.values.is_empty();
        };
        input.len() == self.values.len()
            && input.iter().all(|(name, actual)| {
                self.values
                    .iter()
                    .any(|shown| shown.name == *name && shows_value(shown, actual))
            })
    }

    fn shows_search(&self, input: &Value) -> bool {
        let Some(query) = input.get("query").and_then(Value::as_str) else {
            return false;
        };
        let query: String = query
            .chars()
            .map(|ch| if ch.is_control() { '\u{fffd}' } else { ch })
            .collect();
        if self.cut {
            return self.holds(&squeeze(&query));
        }
        let mut call = format!("Web Search(\"{query}\"");
        for (key, label) in [
            ("allowed_domains", "only allowing domains"),
            ("blocked_domains", "blocking domains"),
        ] {
            let domains: Vec<&str> = input
                .get(key)
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            if !domains.is_empty() {
                call.push_str(&format!(", {label}: {}", domains.join(", ")));
            }
        }
        call.push(')');
        squeeze(&call) == self.target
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

fn plain_name(name: &str) -> String {
    if name.contains('…') {
        return String::new();
    }
    name.chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|ch| ch.to_ascii_lowercase())
        .collect()
}

fn withheld_length(shown: &str) -> Option<usize> {
    let (count, rest) = shown.trim().strip_prefix("(value of ")?.split_once(' ')?;
    rest.starts_with("characters cannot be shown in full")
        .then(|| count.replace(',', "").parse().ok())
        .flatten()
}

fn shows_value(shown: &ShownValue, actual: &Value) -> bool {
    let Value::String(actual) = actual else {
        return parse_literal(&shown.text).is_some_and(|value| same_value(&value, actual));
    };
    let full = squeeze(actual);
    let seen = squeeze(&shown.text);
    if shown.framed && seen == full {
        return true;
    }
    if !shown.framed && shown.text.starts_with('"') {
        return serde_json::from_str::<String>(&shown.text)
            .is_ok_and(|text| squeeze(&text) == full);
    }
    if let Some(length) = withheld_length(&shown.text) {
        return length == actual.encode_utf16().count();
    }
    seen.strip_suffix('…')
        .is_some_and(|head| !head.is_empty() && full.starts_with(head))
}

fn parse_literal(shown: &str) -> Option<Value> {
    let mut json = String::new();
    let mut chars = shown.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '"' {
            json.push(ch);
            while let Some(inner) = chars.next() {
                json.push(inner);
                match inner {
                    '\\' => json.push(chars.next()?),
                    '"' => break,
                    _ => {}
                }
            }
        } else if ch.is_alphabetic() || ch == '_' || ch == '$' {
            let mut word = String::from(ch);
            while let Some(next) =
                chars.next_if(|next| next.is_alphanumeric() || matches!(next, '_' | '$'))
            {
                word.push(next);
            }
            while chars.next_if(|next| next.is_whitespace()).is_some() {}
            if chars.peek() == Some(&':') {
                json.push('"');
                json.push_str(&word);
                json.push('"');
            } else {
                json.push_str(&word);
            }
        } else {
            json.push(ch);
        }
    }
    serde_json::from_str(&json).ok()
}

fn same_value(shown: &Value, actual: &Value) -> bool {
    match (shown, actual) {
        (Value::String(shown), Value::String(actual)) => squeeze(shown) == squeeze(actual),
        (Value::Number(shown), Value::Number(actual)) => shown.as_f64() == actual.as_f64(),
        (Value::Array(shown), Value::Array(actual)) => {
            shown.len() == actual.len() && shown.iter().zip(actual).all(|(a, b)| same_value(a, b))
        }
        (Value::Object(shown), Value::Object(actual)) => {
            shown.len() == actual.len()
                && shown.iter().all(|(key, value)| {
                    actual
                        .get(key)
                        .is_some_and(|other| same_value(value, other))
                })
        }
        _ => shown == actual,
    }
}

fn shows_read(input: &Value, shown: &str) -> bool {
    let Some(path) = input.get("file_path").and_then(Value::as_str) else {
        return false;
    };
    let number = |key: &str| {
        input
            .get(key)
            .and_then(|value| value.as_i64().or_else(|| value.as_str()?.parse().ok()))
    };
    let pages = input.get("pages").and_then(Value::as_str);
    if shown.starts_with("Read(file_path:") {
        let mut call = format!("Read(file_path: {}", Value::from(path));
        for key in ["offset", "limit"] {
            if let Some(value) = number(key) {
                call.push_str(&format!(", {key}: {value}"));
            }
        }
        if let Some(pages) = pages {
            call.push_str(&format!(", pages: {}", Value::from(pages)));
        }
        call.push(')');
        return squeeze(&call) == shown;
    }
    let Some(inner) = shown
        .strip_prefix("Read(")
        .and_then(|rest| rest.strip_suffix(')'))
    else {
        return false;
    };
    let offset = number("offset").unwrap_or(0);
    let range = match (pages, number("limit")) {
        (Some(pages), None) if offset == 0 => format!("· pages {pages}"),
        (Some(_), _) => return false,
        (None, Some(limit)) => {
            let first = offset.max(1);
            format!("· lines {first}-{}", first.saturating_add(limit) - 1)
        }
        (None, None) if offset > 0 => format!("· from line {offset}"),
        (None, None) => String::new(),
    };
    let shown_path = if range.is_empty() {
        (!inner.contains('·')).then_some(inner)
    } else {
        inner.strip_suffix(&squeeze(&range))
    };
    shown_path.is_some_and(|shown| shows_path(&squeeze(path), shown))
}

fn titled<'a>(line: &'a str, title: &str) -> Option<&'a str> {
    let rest = line.trim().strip_prefix(title)?;
    let bare = rest.is_empty() || rest.starts_with("  ") || rest.starts_with(" ·");
    (bare && !rest.contains("from the ")).then_some(rest)
}

fn title_of(line: &str) -> Option<WindowKind> {
    TITLES
        .iter()
        .find_map(|(title, kind)| titled(line, title).map(|_| *kind))
}

fn is_dashed_rule(line: &str) -> bool {
    let line = line.trim();
    !line.is_empty() && line.chars().all(|ch| ch == '╌')
}

fn is_framed(line: &str) -> bool {
    line.trim_start().starts_with('│')
}

fn unframe(line: &str) -> &str {
    let line = line.trim_start();
    line.strip_prefix('│').unwrap_or(line).trim()
}

fn dashed_rules(lines: &[String]) -> Vec<usize> {
    (0..lines.len())
        .filter(|row| is_dashed_rule(&lines[*row]))
        .collect()
}

fn squeeze_lines(lines: &[String]) -> String {
    lines.iter().map(|line| squeeze(unframe(line))).collect()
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
        let text = is_framed(line)
            .then(|| unframe(line))
            .filter(|text| !text.is_empty() && !text.starts_with("This tool:"));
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

fn notice(kind: WindowKind, target: String, notes: &[&[String]], width: usize) -> PromptWindow {
    let lines: Vec<String> = notes.join(&String::new());
    PromptWindow {
        kind,
        target,
        cut: false,
        values: Vec::new(),
        reason: reason_lines(&lines, width),
        auto_deny_secs: countdown_secs(&lines),
    }
}

fn mcp_values(lines: &[String]) -> Option<Vec<ShownValue>> {
    let mut values: Vec<ShownValue> = Vec::new();
    for line in lines {
        if is_framed(line) {
            let value = values.last_mut()?;
            if !value.framed && !value.text.is_empty() {
                return None;
            }
            value.framed = true;
            value.text.push_str(unframe(line));
            continue;
        }
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let (name, rest) = if line.starts_with('"') {
            let mut names = serde_json::Deserializer::from_str(line).into_iter::<String>();
            let name = names.next()?.ok()?;
            (name, line[names.byte_offset()..].strip_prefix(':')?)
        } else {
            let (name, rest) = line.split_once(':')?;
            (name.to_string(), rest)
        };
        values.push(ShownValue {
            name,
            text: rest.trim().to_string(),
            framed: false,
        });
    }
    Some(values)
}

fn mcp_window(body: &[String], heading: usize, width: usize) -> Option<PromptWindow> {
    let (server, _) = body[heading].trim().split_once(" — ")?;
    let rest = &body[heading + 1..];
    let next = rest.iter().position(|line| !line.trim().is_empty())?;
    let (values, below) = if is_dashed_rule(&rest[next]) {
        let end = next
            + 1
            + rest[next + 1..]
                .iter()
                .position(|line| is_dashed_rule(line))?;
        (mcp_values(&rest[next + 1..end])?, &rest[end + 1..])
    } else {
        let after = rest[next].trim_start();
        if !(after.starts_with(MCP_ABOUT) || is_framed(after) || after.starts_with("Do you want")) {
            return None;
        }
        (Vec::new(), rest)
    };
    let about = below
        .iter()
        .position(|line| line.trim_start().starts_with(MCP_ABOUT))
        .map_or(0, |at| {
            let start = at
                + below[at..]
                    .iter()
                    .take_while(|line| !is_framed(line))
                    .count();
            start
                + below[start..]
                    .iter()
                    .take_while(|line| is_framed(line))
                    .count()
        });
    let mut window = notice(
        WindowKind::Mcp,
        plain_name(server),
        &[&below[about..]],
        width,
    );
    window.values = values;
    Some(window)
}

fn search_window(body: &[String], width: usize) -> Option<PromptWindow> {
    let rules = dashed_rules(body);
    let (first, second) = (*rules.first()?, *rules.get(1)?);
    let call = squeeze_lines(&body[first + 1..second]);
    let (target, cut) = if call.starts_with("WebSearch(\"") {
        (call, false)
    } else if call.starts_with("WebSearch((valuecannotbeshown") {
        let description = squeeze_lines(
            &body[..first]
                .iter()
                .filter(|line| is_framed(line))
                .cloned()
                .collect::<Vec<_>>(),
        );
        let (_, query) = description.split_once("searchthewebfor:")?;
        (query.strip_suffix('…')?.to_string(), true)
    } else {
        return None;
    };
    let mut window = notice(WindowKind::Search, target, &[&body[second + 1..]], width);
    window.cut = cut;
    Some(window)
}

fn tool_window(body: &[String], width: usize) -> Option<PromptWindow> {
    let first = body.iter().position(|line| !line.trim().is_empty())?;
    if body[first].trim_end().ends_with("(MCP)") {
        return mcp_window(body, first, width);
    }
    let description = squeeze_lines(
        &body[first..]
            .iter()
            .take_while(|line| is_framed(line))
            .cloned()
            .collect::<Vec<_>>(),
    );
    description
        .starts_with(SEARCH_DESCRIPTION)
        .then(|| search_window(body, width))
        .flatten()
}

fn skill_window(body: &[String], width: usize) -> Option<PromptWindow> {
    let mut title = String::new();
    let mut used = 0;
    for line in body.iter().take_while(|line| !line.trim().is_empty()) {
        title.push_str(line.trim());
        used += 1;
        if title.contains("\"?") {
            break;
        }
    }
    let (name, rest) = title.strip_prefix(SKILL_TITLE)?.split_once("\"?")?;
    if rest.contains("from the ") {
        return None;
    }
    let after = &body[used..];
    let rules = dashed_rules(after);
    let above = &after[..rules.first().copied().unwrap_or(after.len())];
    let below = rules
        .last()
        .map_or(&after[after.len()..], |last| &after[last + 1..]);
    Some(notice(
        WindowKind::Skill,
        squeeze(name),
        &[above, below],
        width,
    ))
}

/// 画面の行（上から下まで）と画面の幅から、許可の窓を読む。窓が無ければ `None`。
pub fn read_window(lines: &[String], width: usize) -> Option<PromptWindow> {
    let head = window_head(lines, width)?;
    let body = &lines[head + 1..];
    let title = body.iter().position(|line| !line.trim().is_empty())?;
    if body[title].trim_start().starts_with(SKILL_TITLE) {
        return skill_window(&body[title..], width);
    }
    if titled(&body[title], TOOL_TITLE).is_some() {
        return tool_window(&body[title + 1..], width);
    }
    let kind = title_of(&body[title])?;
    let body = &body[title + 1..];
    let rules = dashed_rules(body);
    let first = *rules.first()?;
    let second = rules.get(1).copied();
    let inside = &body[first + 1..second.unwrap_or(body.len())];
    let above = &body[..first];
    let below = &body[rules.last().map_or(first, |last| *last) + 1..];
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
            let end = above
                .iter()
                .rposition(|line| !line.trim().is_empty())
                .map_or(0, |row| row + 1);
            let start = above[..end]
                .iter()
                .rposition(|line| line.trim().is_empty())
                .map_or(0, |row| row + 1);
            above[start..end].iter().map(|line| squeeze(line)).collect()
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
                None => above
                    .iter()
                    .find_map(|line| line.split_once("fetch content from "))
                    .map(|(_, host)| host.trim().to_string())?,
            }
        }
        WindowKind::Read => squeeze_lines(second.map(|_| inside)?),
        WindowKind::Mcp | WindowKind::Search | WindowKind::Skill => return None,
    };
    let notes: &[&[String]] = match kind {
        WindowKind::Edit | WindowKind::Write | WindowKind::Read => &[above, below],
        _ => &[below],
    };
    let mut window = notice(kind, target, notes, width);
    if second.is_none() {
        window.reason.clear();
    }
    window.cut = cut;
    Some(window)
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

    const 長い本文の1文: &str = "進み具合の報告と、来週の予定の確認をする。";

    fn mcpの一覧() -> [(&'static str, PendingPrompt); 5] {
        let 作る = |input: Value| 確認("mcp__notes__create_page", input);
        [
            (
                写し!("permission-mcp.txt"),
                作る(
                    json!({"title": "週次の打ち合わせ", "body": "議題は3つ。\\n1. 進み具合\\n2. 予定\\n3. 困りごと", "tags": ["会議", "週次"]}),
                ),
            ),
            (
                写し!("permission-mcp-long.txt"),
                作る(
                    json!({"title": "週次", "body": 長い本文の1文.repeat(12), "tags": ["会議"]}),
                ),
            ),
            (
                写し!("permission-mcp-multiline.txt"),
                作る(
                    json!({"title": "weekly sync", "body": "# Agenda\n\n- progress\n- plan for next week\n- blockers"}),
                ),
            ),
            (
                写し!("permission-mcp-nested.txt"),
                作る(
                    json!({"title": "x", "parent": {"type": "page", "id": "p-1"}, "count": 3, "draft": true}),
                ),
            ),
            (
                写し!("permission-mcp-empty.txt"),
                確認("mcp__notes__list_pages", json!({})),
            ),
        ]
    }

    fn 自分の確認にだけ結び付く(一覧: &[(&str, PendingPrompt)]) {
        for (at, (screen, _)) in 一覧.iter().enumerate() {
            let window = 読む(screen).unwrap_or_else(|| panic!("窓{at}があること"));
            for (other, (_, prompt)) in 一覧.iter().enumerate() {
                assert_eq!(window.matches(prompt), at == other, "窓{at} と確認{other}");
            }
        }
    }

    fn どれにも結び付かない(screen: &str, tool: &str, inputs: &[Value]) {
        let window = 読む(screen).expect("窓があること");
        for input in inputs {
            assert!(
                !window.matches(&確認(tool, input.clone())),
                "{tool} {input}"
            );
        }
    }

    const 点線: &str = "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌";

    fn 画面(body: &str) -> String {
        let rule = "─".repeat(120);
        let body = body.replace("----", 点線);
        format!(
            "❯ お願いします\n\n{rule}\n{body}\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n"
        )
    }

    fn 値の窓(params: &str) -> String {
        画面(&format!(
            " Tool use\n notes — Create Page Tool: (MCP)\n----\n{params}\n----\n About the notes — Create Page Tool:\n │ Create a page in the notes app."
        ))
    }

    #[test]
    fn 足した4つの種類の道具は窓と照らす() {
        for tool in ["mcp__notes__create_page", "WebSearch", "Read", "Skill"] {
            assert!(binds_tool(tool), "{tool}");
        }
        assert!(!binds_tool("Grep"));
    }

    #[test]
    fn mcpの窓はサーバと渡す値の全部が合う確認にだけ結び付く() {
        自分の確認にだけ結び付く(&mcpの一覧());
        let 値 = json!({"title": "x", "parent": {"type": "page", "id": "p-1"}, "count": 3, "draft": true});
        let 変えた = |key: &str, value: Value| {
            let mut next = 値.clone();
            next[key] = value;
            next
        };
        let mut 欠けた = 値.clone();
        欠けた.as_object_mut().expect("組").remove("draft");
        let nested = 写し!("permission-mcp-nested.txt");
        どれにも結び付かない(
            nested,
            "mcp__notes__create_page",
            &[
                変えた("title", json!("y")),
                変えた("parent", json!({"type": "page", "id": "p-2"})),
                変えた("parent", json!({"type": "page"})),
                変えた("count", json!(4)),
                変えた("count", json!("3")),
                変えた("draft", json!(false)),
                変えた("more", json!(null)),
                欠けた,
                json!({}),
            ],
        );
        どれにも結び付かない(
            nested,
            "mcp__other__create_page",
            std::slice::from_ref(&値),
        );
        どれにも結び付かない(
            写し!("permission-mcp-empty.txt"),
            "mcp__notes__list_pages",
            &[json!({"limit": 1})],
        );
        どれにも結び付かない(
            写し!("permission-mcp-empty.txt"),
            "mcp__notebook__list_pages",
            &[json!({})],
        );
        let gmail = 画面(
            " Tool use\n claude.ai Gmail — Search Tool: (MCP)\n\n About the claude.ai Gmail — Search Tool:\n │ Search mail.",
        );
        let window = 読む(&gmail).expect("窓があること");
        assert!(window.matches(&確認("mcp__claude_ai_Gmail__search", json!({}))));
        assert!(!window.matches(&確認("mcp__claude_ai_Drive__search", json!({}))));
    }

    #[test]
    fn mcpの値は端末の書き方を戻して比べる() {
        let params = " title: \"a \\\"quoted\\\" \\\\ back\"\n body: \"\"\n count: -1.5\n draft: false\n parent: null\n tags: []\n meta: {}\n big: 12345678901234567000\n f: 1\n e: 1e+21\n \"my key\": { \"1\": 2, \"a-b\": 1, __x: 4, \"a.b\": \"c: {d}\", true: true }\n items:\n   │ [\n   │   { type: \"page\", text: \"line1\\nline2 \\\"q\\\"\", n: [1, 2, { a: null }] }\n   │ ]";
        let input = json!({
            "title": "a \"quoted\" \\ back", "body": "", "count": -1.5, "draft": false, "parent": null,
            "tags": [], "meta": {}, "big": 12345678901234567890_u64, "f": 1.0, "e": 1e21,
            "my key": {"a-b": 1, "1": 2, "__x": 4, "a.b": "c: {d}", "true": true},
            "items": [{"type": "page", "text": "line1\nline2 \"q\"", "n": [1, 2, {"a": null}]}],
        });
        let window = 読む(&値の窓(params)).expect("窓があること");
        assert!(window.matches(&確認("mcp__notes__create_page", input.clone())));
        let mut other = input;
        other["items"][0]["n"][2]["a"] = json!(0);
        assert!(!window.matches(&確認("mcp__notes__create_page", other)));
    }

    #[test]
    fn 切れた値と見せきれない値は見えている所と長さで照らす() {
        let 合う = |params: &str, body: &str| {
            読む(&値の窓(params))
                .expect("窓があること")
                .matches(&確認("mcp__notes__create_page", json!({"body": body})))
        };
        let withheld =
            " body: (value of 7,500 characters cannot be shown in full — deny unless expected)";
        assert!(合う(withheld, &"word ".repeat(1500)));
        assert!(!合う(withheld, &"word ".repeat(1499)));
        let emoji =
            " body: (value of 9,000 characters cannot be shown in full — deny unless expected)";
        assert!(合う(emoji, &"a😀".repeat(3000)), "長さは UTF-16 の数");
        let formatted = " body:\n   │ (value of 5,014 formatted characters cannot be shown in full — deny unless expected)";
        assert!(!合う(formatted, &"a".repeat(5014)));
        let cut = " body:\n   │ 先頭から見えている所…";
        assert!(合う(cut, "先頭から見えている所の続き"));
        assert!(!合う(cut, "別の本文"));
        assert!(合う(" body: \"end …\"", "end …"));
        assert!(!合う(" body: \"end …\"", "end …の続き"));
    }

    #[test]
    fn web検索の窓はqueryと絞り込みの範囲が合う確認にだけ結び付く() {
        let 長い = "how to handle tokio broadcast channel lagged receivers in axum websocket handlers without losing state updates";
        let 一覧 = [
            (
                写し!("permission-websearch.txt"),
                確認(
                    "WebSearch",
                    json!({"query": "Rust axum WebSocket broadcast lagged"}),
                ),
            ),
            (
                写し!("permission-websearch-long.txt"),
                確認(
                    "WebSearch",
                    json!({"query": 長い, "allowed_domains": ["docs.rs", "tokio.rs"]}),
                ),
            ),
        ];
        自分の確認にだけ結び付く(&一覧);
        どれにも結び付かない(
            写し!("permission-websearch.txt"),
            "WebSearch",
            &[
                json!({"query": "Rust axum WebSocket broadcast"}),
                json!({"query": "Rust axum WebSocket broadcast lagged receivers"}),
                json!({"query": "Rust axum WebSocket broadcast lagged", "allowed_domains": ["docs.rs"]}),
            ],
        );
        どれにも結び付かない(
            写し!("permission-websearch-long.txt"),
            "WebSearch",
            &[
                json!({"query": 長い}),
                json!({"query": 長い, "allowed_domains": ["docs.rs"]}),
                json!({"query": 長い, "blocked_domains": ["docs.rs", "tokio.rs"]}),
            ],
        );
        let blocked = 画面(
            " Tool use\n │ Claude wants to search the web for: say \"hello\"\n----\n Web Search(\"say \"hello\" to (parens), now\", blocking domains: example.com)\n----",
        );
        assert!(読む(&blocked).expect("窓").matches(&確認(
            "WebSearch",
            json!({"query": "say \"hello\" to (parens), now", "blocked_domains": ["example.com"]})
        )));
        let newline = 画面(
            " Tool use\n │ Claude wants to search the web for: first line\n │ second line\n----\n Web Search(\"first line\u{fffd}second line\")\n----",
        );
        assert!(読む(&newline).expect("窓").matches(&確認(
            "WebSearch",
            json!({"query": "first line\nsecond line"})
        )));
        let withheld = 画面(
            " Tool use\n │ Claude wants to search the web for: とても長い検索の言葉。とても長い…\n (ctrl+o to expand description)\n----\n │ Web Search((value cannot be shown in full — approval withheld; one-time options only))\n----",
        );
        let window = 読む(&withheld).expect("窓があること");
        assert!(window.matches(&確認(
            "WebSearch",
            json!({"query": "とても長い検索の言葉。".repeat(200)})
        )));
        assert!(!window.matches(&確認(
            "WebSearch",
            json!({"query": "別の検索の言葉。".repeat(200)})
        )));
    }

    #[test]
    fn 読み取りの窓はパスと行の範囲が合う確認にだけ結び付く() {
        let fixture = 写し!("permission-read.txt");
        assert!(
            読む(fixture)
                .expect("窓")
                .matches(&確認("Read", json!({"file_path": "/etc/hostname"})))
        );
        どれにも結び付かない(
            fixture,
            "Read",
            &[
                json!({"file_path": "/etc/hosts"}),
                json!({"file_path": "/srv/etc/hostname.bak"}),
                json!({"file_path": "/etc/hostname", "offset": 3}),
                json!({"file_path": "/etc/hostname", "limit": 5}),
            ],
        );
        let 読み = |shown: &str| 画面(&format!(" Read file\n\n----\n{shown}\n----"));
        let path = "/var/lib/a dir/file.txt";
        let quoted = "/var/lib/a dir/very long \"quoted\" name · of a file that wraps around.txt";
        for (shown, input) in [
            (" Read(/var/lib/a dir/file.txt · lines 3-7)".to_string(), json!({"file_path": path, "offset": 3, "limit": 5})),
            (" Read(/var/lib/a dir/file.txt · lines 1-5)".to_string(), json!({"file_path": path, "limit": 5})),
            (" Read(/var/lib/a dir/file.txt · lines 1-5)".to_string(), json!({"file_path": path, "offset": 0, "limit": 5})),
            (" Read(/var/lib/a dir/file.txt · lines 3-3)".to_string(), json!({"file_path": path, "offset": 3, "limit": 1})),
            (" Read(/var/lib/a dir/file.txt · from line 3)".to_string(), json!({"file_path": path, "offset": 3})),
            (" Read(/var/lib/a dir/file.txt)".to_string(), json!({"file_path": path, "offset": 0})),
            (" Read(/var/lib/a dir/file.txt · pages 1-5)".to_string(), json!({"file_path": path, "pages": "1-5"})),
            (" Read(file_path: \"/var/lib/a/file (1) · x.txt\", offset: 3, limit: 5)".to_string(), json!({"file_path": "/var/lib/a/file (1) · x.txt", "offset": 3, "limit": 5})),
            (" │ Read(file_path: \"/var/lib/a dir/very long\n │ \\\"quoted\\\" name · of a file that wraps\n │ around.txt\")".to_string(), json!({"file_path": quoted})),
            (" Read(/var/lib/abcdefghij/abcdefghij/abcdef\n ghij/file.txt)".to_string(), json!({"file_path": "/var/lib/abcdefghij/abcdefghij/abcdefghij/file.txt"})),
        ] {
            let window = 読む(&読み(&shown)).expect("窓があること");
            assert!(window.matches(&確認("Read", input.clone())), "{shown} {input}");
            let mut other = input.clone();
            other["offset"] = json!(9);
            assert!(!window.matches(&確認("Read", other)), "{shown}");
        }
    }

    #[test]
    fn スキルの窓は名前が合う確認にだけ結び付く() {
        let fixture = 写し!("permission-skill.txt");
        let window = 読む(fixture).expect("窓があること");
        assert!(window.matches(&確認("Skill", json!({"skill": "risky"}))));
        assert!(window.matches(&確認(
            "Skill",
            json!({"skill": "/risky", "args": "今週のぶん"})
        )));
        どれにも結び付かない(
            fixture,
            "Skill",
            &[
                json!({"skill": "risk"}),
                json!({"skill": "risky-2"}),
                json!({}),
            ],
        );
        let wrapped = 画面(
            " Use skill \"a-skill-with-a-very-long-name-that-wr\n aps-in-a-narrow-terminal\"?\n Claude may use instructions, code, or files from\n this Skill.",
        );
        assert!(読む(&wrapped).expect("窓").matches(&確認(
            "Skill",
            json!({"skill": "a-skill-with-a-very-long-name-that-wraps-in-a-narrow-terminal"})
        )));
        let sub = 画面(" Use skill \"risky\"? · from the general-purpose agent");
        assert_eq!(読む(&sub), None);
        let sub = 画面(
            " Tool use · from the general-purpose agent\n notes — List Pages Tool: (MCP)\n\n About the notes — List Pages Tool:\n │ List.",
        );
        assert_eq!(読む(&sub), None);
    }

    #[test]
    fn 足した種類の窓の理由は道具の説明を含めない() {
        for screen in [
            写し!("permission-mcp.txt"),
            写し!("permission-mcp-long.txt"),
            写し!("permission-mcp-multiline.txt"),
            写し!("permission-mcp-nested.txt"),
            写し!("permission-mcp-empty.txt"),
            写し!("permission-websearch.txt"),
            写し!("permission-websearch-long.txt"),
            写し!("permission-read.txt"),
            写し!("permission-skill.txt"),
        ] {
            let window = 読む(screen).expect("窓があること");
            assert!(window.reason.is_empty(), "{:?}", window.reason);
            assert_eq!(window.auto_deny_secs, None);
        }
        let hook = " │ Hook PreToolUse:x requires confirmation for this tool:\n │ 理由の試し。 [settings]\n settings.json to update hooks";
        let 理由 = |body: String| 読む(&画面(&body)).expect("窓があること").reason.join("\n");
        let expected =
            "Hook PreToolUse:x requires confirmation for this tool:\n理由の試し。 [settings]";
        for body in [
            format!(
                " Tool use\n notes — Create Page Tool: (MCP)\n----\n title: \"t\"\n----\n About the notes — Create Page Tool:\n │ Create a page in the notes app.\n │ Second para.\n\n{hook}\n\n │ This tool: notes — Create Page"
            ),
            format!(
                " Tool use\n notes — List Pages Tool: (MCP)\n\n About the notes — List Pages Tool:\n │ List pages in the notes app.\n (ctrl+o to expand description)\n\n{hook}"
            ),
            format!(" Tool use\n notes — Nodesc Tool: (MCP)\n\n{hook}"),
            format!(
                " Tool use\n │ Claude wants to search the web for: rust axum\n----\n Web Search(\"rust axum\")\n----\n{hook}\n\n │ This tool: Web Search"
            ),
            format!(" Read file\n{hook}\n\n\n----\n Read(/etc/hostname)\n----"),
            format!(
                " Use skill \"risky\"?\n Claude may use instructions, code, or files from this Skill.\n{hook}"
            ),
        ] {
            assert_eq!(理由(body.clone()), expected, "{body}");
        }
    }

    #[test]
    fn 理由が中身の上に出る書き換えの窓も結び付いて理由が読める() {
        for (title, tool) in [("Create file", "Write"), ("Edit file", "Edit")] {
            let screen = 画面(&format!(
                " {title}\n │ Hook PreToolUse:{tool} requires confirmation for this edit:\n │ 理由の試し。 [settings]\n settings.json to update hooks\n\n new.md\n\n----\n  1 a\n----"
            ));
            let window = 読む(&screen).expect("窓があること");
            assert!(
                window.matches(&確認(
                    tool,
                    json!({"file_path": "/home/user/project/new.md"})
                )),
                "{tool}"
            );
            assert_eq!(window.reason.len(), 2, "{:?}", window.reason);
        }
    }

    #[test]
    fn 許可の窓でない写しはどれも窓として読まない() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../fixtures");
        let mut 数 = 0;
        for version in ["v2.1.353", "v2.1.354", "v2.1.358"] {
            for entry in std::fs::read_dir(root.join(version).join("screens")).expect("写し") {
                let path = entry.expect("項目").path();
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .expect("名前")
                    .to_string();
                let screen = std::fs::read_to_string(&path).expect("読める");
                let 許可の窓 = name.starts_with("permission-")
                    && !["permission-bash-subagent.txt", "permission-rule-add.txt"]
                        .contains(&name.as_str());
                assert_eq!(読む(&screen).is_some(), 許可の窓, "{version}/{name}");
                数 += 1;
            }
        }
        assert!(数 > 40, "{数}");
    }

    #[test]
    fn 前の会話の行に似た字があっても窓として読まない() {
        let rule = "─".repeat(120);
        let talk = "❯ お願いします\n\n● Web Search(\"rust axum\")\n\n  Calling notes…\n\n Tool use\n notes — Create Page Tool: (MCP)\n\n Read file\n Read(/etc/hostname)\n\n Use skill \"risky\"?\n\n";
        for tail in ["❯ ", "❯ 1. 調べる"] {
            let screen = format!("{talk}{rule}\n{tail}\n{rule}\n  ⏸ manual mode on\n");
            assert_eq!(読む(&screen), None, "{screen}");
        }
        let screen = format!(
            "{talk}{rule}\n Bash command\n 説明\n{点線}\n ls\n{点線}\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n"
        );
        let window = 読む(&screen).expect("窓があること");
        assert!(window.matches(&確認("Bash", json!({"command": "ls"}))));
        assert!(!window.matches(&確認("WebSearch", json!({"query": "rust axum"}))));
    }
}
