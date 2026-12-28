use super::{Session, activity, asking, now_ms, rewind};
use protocol::{
    RelaySpan, ScreenRelay, SessionStatus, Timestamp,
    ws::{ErrorKind, ServerMessage},
};
use std::{
    borrow::Cow,
    collections::VecDeque,
    sync::{
        Arc, Mutex,
        atomic::{AtomicI64, Ordering},
    },
    time::Duration,
};
use tokio::{runtime::Handle, time::Instant};

pub const APPEAR_SETTLE_MS: i64 = 800;
pub const APPEAR_SETTLE_AFTER_COMMAND_MS: i64 = 120;
pub const DISAPPEAR_SETTLE_MS: i64 = 1_000;
pub const DISAPPEAR_SETTLE_AFTER_KEY_MS: i64 = 150;
pub const WORKING_RECHECK_MS: i64 = 5_000;
pub const DIALOG_MAX_LINES: usize = 60;

const FOLLOW_STEP: Duration = Duration::from_millis(40);
const FOLLOW_UNSETTLED_SYNC: Duration = Duration::from_millis(120);
const FOLLOW_QUIET_AFTER_KEY: Duration = Duration::from_millis(600);
const FOLLOW_QUIET_AFTER_COMMAND: Duration = Duration::from_secs(3);

const KEY_AFTERMATH: Duration = Duration::from_millis(1_000);
const KEY_GAP: Duration = Duration::from_millis(30);
const KEY_REACTION_LIMIT: Duration = Duration::from_millis(300);
const KEY_WAIT_STEP: Duration = Duration::from_millis(5);
const KEY_QUEUE_LIMIT: usize = 64;
const SCREEN_RETRY_STEP: Duration = Duration::from_millis(20);
const SCREEN_RETRIES: usize = 15;

const PICK_STEP_LIMIT: usize = 60;
const LIST_ENTRY_LIMIT: usize = 2;
const HEADING_GUIDE: &str = "↓ to navigate";
const PICK_MISS_LIMIT: usize = 8;
const PICK_STEP_WAIT: Duration = Duration::from_millis(300);
const PICK_POLL: Duration = Duration::from_millis(10);
const PICK_LABEL_LIMIT: usize = 512;
const TEXT_KEY_LIMIT: usize = 64;

const PLACED: [(&str, Option<RelayThen>); 5] = [
    ("pick@", None),
    ("decide@", Some(RelayThen::Enter)),
    ("toggle@", Some(RelayThen::Space)),
    ("stop@", Some(RelayThen::Stop)),
    ("session@", Some(RelayThen::SessionOnly)),
];

const UP: &[u8] = b"\x1b[A";
const DOWN: &[u8] = b"\x1b[B";

pub const RELAY_KEY_STALE: &str = "画面が変わったので送りませんでした";
pub const PICK_FAILED: &str = "その項目まで動かせませんでした";
const PICK_DUPLICATED: &str = "同じ名前の行が2つあるので、その項目まで動かせませんでした";
const PICK_AMBIGUOUS: &str = "いまの行の印が2つ以上あるので、その項目まで動かせませんでした";
const KEY_QUEUE_FULL: &str = "押したキーが多すぎるので送りませんでした";

#[derive(Debug, PartialEq, Eq)]
pub enum RelayPress {
    Bytes(Cow<'static, [u8]>),
    Pick(String, Option<usize>, Option<RelayThen>),
}

/// 項目まで動いた後に1回だけ押すキー。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayThen {
    Enter,
    Space,
    Stop,
    SessionOnly,
}

impl RelayThen {
    fn bytes(self) -> &'static [u8] {
        match self {
            Self::Enter => b"\r",
            Self::Space => b" ",
            Self::Stop => b"x",
            Self::SessionOnly => b"s",
        }
    }
}

fn fixed_key_bytes(key: &str) -> Option<&'static [u8]> {
    Some(match key {
        "up" => UP,
        "down" => DOWN,
        "right" => b"\x1b[C",
        "left" => b"\x1b[D",
        "tab" => b"\t",
        "shift+tab" => b"\x1b[Z",
        "enter" => b"\r",
        "esc" => b"\x1b",
        "space" => b" ",
        "backspace" => b"\x7f",
        "delete" => b"\x1b[3~",
        "home" => b"\x1b[H",
        "end" => b"\x1b[F",
        "pageup" => b"\x1b[5~",
        "pagedown" => b"\x1b[6~",
        "1" => b"1",
        "2" => b"2",
        "3" => b"3",
        "4" => b"4",
        "5" => b"5",
        "6" => b"6",
        "7" => b"7",
        "8" => b"8",
        "9" => b"9",
        _ => return None,
    })
}

fn control_byte(letter: &str) -> Option<u8> {
    match letter.as_bytes() {
        [b'c' | b'd' | b'g' | b'z'] => None,
        [letter @ b'a'..=b'z'] => Some(letter - b'a' + 1),
        _ => None,
    }
}

pub fn parse_relay_key(key: &str) -> Option<RelayPress> {
    if let Some(text) = key.strip_prefix("text:") {
        let fits = (1..=TEXT_KEY_LIMIT).contains(&text.chars().count())
            && !text.chars().any(char::is_control);
        return fits.then(|| RelayPress::Bytes(Cow::Owned(text.as_bytes().to_vec())));
    }
    if let Some(row) = key.strip_prefix("pick:") {
        return parse_pick(row, None, None);
    }
    for (prefix, then) in PLACED {
        if let Some(placed) = key.strip_prefix(prefix) {
            let (line, row) = placed.split_once(':')?;
            return parse_pick(row, Some(line.parse().ok()?), then);
        }
    }
    if let Some(letter) = key.strip_prefix("ctrl+") {
        return control_byte(letter).map(|byte| RelayPress::Bytes(Cow::Owned(vec![byte])));
    }
    fixed_key_bytes(key).map(|bytes| RelayPress::Bytes(Cow::Borrowed(bytes)))
}

fn parse_pick(row: &str, line: Option<usize>, then: Option<RelayThen>) -> Option<RelayPress> {
    let label = row_label(row);
    let fits = !label.is_empty()
        && label.chars().count() <= PICK_LABEL_LIMIT
        && !label.chars().any(char::is_control);
    fits.then(|| RelayPress::Pick(label.to_string(), line, then))
}

fn key_name(key: &str) -> &str {
    if let Some((prefix, _)) = PLACED.iter().find(|(prefix, _)| key.starts_with(prefix)) {
        return prefix.trim_end_matches('@');
    }
    match key.split_once(':') {
        Some((kind @ ("text" | "pick"), _)) => kind,
        _ => key,
    }
}

pub fn row_label(line: &str) -> &str {
    let trimmed = line.trim();
    let mut label = trimmed.strip_prefix('❯').unwrap_or(trimmed).trim_start();
    for arrow in ['↑', '↓'] {
        if let Some(rest) = label.strip_prefix(arrow)
            && rest.starts_with(' ')
        {
            label = rest.trim_start();
        }
    }
    label
}

pub fn opens_dialog(instruction: &str) -> bool {
    instruction
        .split_whitespace()
        .next()
        .and_then(|word| word.strip_prefix('/'))
        .is_some_and(|name| {
            name.starts_with(|ch: char| ch.is_ascii_alphabetic()) && !name.contains('/')
        })
}

fn matching_rows(lines: &[&str], label: &str) -> Vec<usize> {
    lines
        .iter()
        .enumerate()
        .filter(|(_, line)| row_label(line) == label)
        .map(|(index, _)| index)
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PickTarget {
    label: String,
    nth: Option<(usize, usize)>,
}

impl PickTarget {
    pub fn new(label: &str, shown: &str, line: Option<usize>) -> Self {
        let lines: Vec<&str> = shown.split('\n').collect();
        let rows = matching_rows(&lines, label);
        let nth = line
            .filter(|_| rows.len() > 1)
            .and_then(|line| rows.iter().position(|row| *row == line))
            .map(|position| (position, rows.len()));
        Self {
            label: label.to_string(),
            nth,
        }
    }
}

fn indented_cursors<L: AsRef<str>>(lines: &[L]) -> impl Iterator<Item = usize> + '_ {
    lines
        .iter()
        .map(AsRef::as_ref)
        .enumerate()
        .filter(|(_, line)| {
            line.trim_start().starts_with('❯') && line.starts_with(char::is_whitespace)
        })
        .map(|(index, _)| index)
}

fn has_two_cursors(lines: &[&str]) -> bool {
    indented_cursors(lines).nth(1).is_some()
}

fn cursor_row(lines: &[&str]) -> Option<usize> {
    let is_cursor = |line: &&str| line.trim_start().starts_with('❯');
    lines
        .iter()
        .rposition(|line| is_cursor(line) && line.starts_with(char::is_whitespace))
        .or_else(|| lines.iter().rposition(is_cursor))
}

fn is_heading_focused<L: AsRef<str>>(lines: &[L]) -> bool {
    lines
        .iter()
        .rev()
        .map(|line| line.as_ref().trim())
        .skip_while(|line| line.is_empty())
        .take_while(|line| !line.is_empty())
        .any(|line| line.starts_with(HEADING_GUIDE))
}

#[derive(Debug, PartialEq, Eq)]
pub enum PickStep {
    Arrived,
    Up,
    Down,
    Missing,
    Duplicated,
    NoCursor,
    Ambiguous,
}

pub fn plan_pick(lines: &[&str], target: &PickTarget) -> PickStep {
    let rows = matching_rows(lines, &target.label);
    let row = match (rows.as_slice(), target.nth) {
        (rows, Some((position, count))) if rows.len() == count => Some(rows[position]),
        ([], None) => None,
        ([only], None) => Some(*only),
        _ => return PickStep::Duplicated,
    };
    if has_two_cursors(lines) {
        return PickStep::Ambiguous;
    }
    let Some(cursor) = cursor_row(lines) else {
        return PickStep::NoCursor;
    };
    match row {
        Some(row) if row > cursor => PickStep::Down,
        Some(row) if row < cursor => PickStep::Up,
        Some(_) => PickStep::Arrived,
        None => PickStep::Missing,
    }
}

#[derive(Debug, PartialEq, Eq)]
struct CursorState {
    index: usize,
    label: String,
    below: String,
    guide: String,
    on_heading: bool,
}

fn cursor_state(lines: &[String]) -> Option<CursorState> {
    let borrowed: Vec<&str> = lines.iter().map(String::as_str).collect();
    let index = cursor_row(&borrowed)?;
    Some(CursorState {
        index,
        label: row_label(borrowed[index]).to_string(),
        below: borrowed
            .get(index + 1)
            .map_or_else(String::new, |line| line.to_string()),
        guide: borrowed
            .iter()
            .rev()
            .find(|line| !line.trim().is_empty())
            .map_or_else(String::new, |line| line.to_string()),
        on_heading: is_heading_focused(&borrowed),
    })
}

pub struct ScreenFrame {
    pub detect: String,
    pub rows: Vec<Vec<RelaySpan>>,
    pub width: usize,
}

impl From<String> for ScreenFrame {
    fn from(screen: String) -> Self {
        let rows = screen
            .lines()
            .map(|line| {
                trim_spans(vec![RelaySpan {
                    t: line.to_string(),
                    ..RelaySpan::default()
                }])
            })
            .collect();
        let width = screen
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && line.chars().all(|ch| ch == '─'))
            .map(|line| line.chars().count())
            .max()
            .unwrap_or(0);
        Self {
            detect: screen,
            rows,
            width,
        }
    }
}

fn color_name(color: vt100::Color) -> Option<String> {
    match color {
        vt100::Color::Default => None,
        vt100::Color::Idx(index) => Some(index.to_string()),
        vt100::Color::Rgb(r, g, b) => Some(format!("#{r:02x}{g:02x}{b:02x}")),
    }
}

fn span_of(cell: &vt100::Cell) -> RelaySpan {
    RelaySpan {
        t: if cell.has_contents() {
            cell.contents().to_string()
        } else {
            " ".to_string()
        },
        fg: color_name(cell.fgcolor()),
        bg: color_name(cell.bgcolor()),
        b: cell.bold(),
        d: cell.dim(),
        i: cell.italic(),
        u: cell.underline(),
        v: cell.inverse(),
    }
}

fn same_style(a: &RelaySpan, b: &RelaySpan) -> bool {
    a.fg == b.fg && a.bg == b.bg && (a.b, a.d, a.i, a.u, a.v) == (b.b, b.d, b.i, b.u, b.v)
}

fn span_text(spans: &[RelaySpan]) -> String {
    spans.iter().map(|span| span.t.as_str()).collect()
}

fn trim_spans(mut spans: Vec<RelaySpan>) -> Vec<RelaySpan> {
    while let Some(last) = spans.last_mut() {
        let kept = last.t.trim_end().len();
        last.t.truncate(kept);
        if kept > 0 {
            break;
        }
        spans.pop();
    }
    spans
}

fn is_open_dialog(screen: &str) -> bool {
    asking::is_asking(screen) && !activity::is_running(screen)
}

fn below_dialog_rule(screen: &str) -> Option<String> {
    let lines: Vec<&str> = screen.lines().collect();
    let rule = lines.iter().rposition(|line| is_dialog_rule(line))?;
    Some(lines[rule + 1..].join("\n"))
}

fn is_dialog(screen: &str) -> bool {
    below_dialog_rule(screen).is_some_and(|body| is_open_dialog(&body))
        || is_open_dialog(screen)
        || aside_range(&screen.lines().collect::<Vec<_>>()).is_some()
}

/// `/btw`（作業を止めずにする横道の質問）の枠。質問の行（字下げ2つの `/btw …`。前の質問が
/// 上に並ぶことがある）から、閉じ方の案内の行まで。Claude が作業中なら、枠の下に入力欄が
/// 残り、上に作業中の印が回っているので、ほかの窓の見分け方では拾えない。
fn aside_range<L: AsRef<str>>(lines: &[L]) -> Option<std::ops::Range<usize>> {
    let asks = |line: &str| line.starts_with("  /btw ");
    let blank = |line: &str| line.trim().is_empty();
    let foot = lines.iter().rposition(|line| {
        let line = line.as_ref();
        line.starts_with("  ") && line.trim_end().ends_with("esc to close")
    })?;
    let below = lines[foot + 1..]
        .iter()
        .map(AsRef::as_ref)
        .find(|line| !blank(line));
    if below.is_some_and(|line| !is_full_rule(line, 0) || line.trim().chars().count() < 10) {
        return None;
    }
    let last = lines[..foot].iter().rposition(|line| asks(line.as_ref()))?;
    let inside = |line: &str| blank(line) || line.starts_with("    ");
    if !lines[last + 1..foot]
        .iter()
        .all(|line| inside(line.as_ref()))
    {
        return None;
    }
    let above = lines[..last]
        .iter()
        .rposition(|line| !asks(line.as_ref()))
        .map_or(0, |row| row + 1);
    let opens = above == 0 || blank(lines[above - 1].as_ref());
    opens.then_some(above..foot + 1)
}

pub fn frame_of(screen: &vt100::Screen) -> ScreenFrame {
    let detect = screen.contents();
    let (height, width) = screen.size();
    let columns = usize::from(width);
    let height = if is_dialog(&detect) { height } else { 0 };
    let rows = (0..height)
        .map(|row| {
            let mut spans: Vec<RelaySpan> = Vec::new();
            let mut col = 0;
            while col < width {
                let Some(cell) = screen.cell(row, col) else {
                    break;
                };
                let next = span_of(cell);
                match spans.last_mut() {
                    Some(last) if same_style(last, &next) => last.t.push_str(&next.t),
                    _ => spans.push(next),
                }
                col += if cell.is_wide() { 2 } else { 1 };
            }
            trim_spans(spans)
        })
        .collect();
    ScreenFrame {
        detect,
        rows,
        width: columns,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayContent {
    pub text: String,
    pub styled: Vec<Vec<RelaySpan>>,
}

impl RelayContent {
    fn cursor_lines(&self) -> Vec<String> {
        let mut lines: Vec<String> = self.text.split('\n').map(str::to_string).collect();
        let cursors: Vec<usize> = indented_cursors(&lines).collect();
        let idle: Vec<usize> = cursors
            .iter()
            .copied()
            .filter(|row| {
                self.styled
                    .get(*row)
                    .is_some_and(|spans| has_idle_cursor(spans))
            })
            .collect();
        if cursors.len() > 1 && idle.len() + 1 == cursors.len() {
            for row in idle {
                lines[row] = lines[row].replacen('❯', " ", 1);
            }
        }
        lines
    }
}

fn has_idle_cursor(spans: &[RelaySpan]) -> bool {
    let is_grey = |color: &String| matches!(color.parse::<u16>(), Ok(8 | 232..=255));
    spans
        .iter()
        .find(|span| span.t.contains('❯'))
        .is_some_and(|span| span.d || span.fg.as_ref().is_some_and(is_grey))
}

fn is_dialog_rule(line: &str) -> bool {
    let line = line.trim();
    !line.is_empty() && line.chars().all(|ch| ch == '▔')
}

fn is_full_rule(line: &str, width: usize) -> bool {
    let line = line.trim();
    !line.is_empty() && line.chars().all(|ch| ch == '─') && line.chars().count() + 2 >= width
}

fn option_number(line: &str) -> Option<u32> {
    let line = line.trim_start();
    let line = line.strip_prefix('❯').unwrap_or(line).trim_start();
    let (number, rest) = line.split_once(". ")?;
    (!rest.is_empty()).then(|| number.parse().ok()).flatten()
}

fn is_window_cursor(line: &str) -> bool {
    let trimmed = line.trim_start();
    trimmed.starts_with('❯') && (trimmed.len() != line.len() || option_number(line).is_some())
}

/// 窓の頭の線（画面の幅いっぱいの `─`）の行。カーソルの行（`❯ 番号.` か字下げの `❯`）より
/// 上の最後の線を採る。カーソルが2番以降の番号の行にあるときは、線との間に1番がある線
/// まで遡る（無い線は窓の中の区切り。そういう線が1本も無ければ、頭は分からない）。
pub(super) fn window_head(lines: &[String], width: usize) -> Option<usize> {
    let cursor = lines.iter().rposition(|line| is_window_cursor(line))?;
    let rules: Vec<usize> = (0..cursor)
        .filter(|row| is_full_rule(&lines[*row], width))
        .collect();
    let nearest = *rules.last()?;
    if option_number(&lines[cursor]).is_none_or(|number| number == 1) {
        return Some(nearest);
    }
    rules.iter().rev().copied().find(|rule| {
        lines[rule + 1..cursor]
            .iter()
            .any(|line| option_number(line) == Some(1))
    })
}

fn dialog_range(lines: &[String], width: usize) -> std::ops::Range<usize> {
    if let Some(aside) = aside_range(lines) {
        return aside;
    }
    let end = lines
        .iter()
        .rposition(|line| !line.is_empty())
        .map_or(0, |index| index + 1);
    let head = lines[..end]
        .iter()
        .rposition(|line| is_dialog_rule(line))
        .or_else(|| window_head(&lines[..end], width));
    let start = match head {
        Some(rule) if rule + 1 < end => (rule + 1).max(end.saturating_sub(DIALOG_MAX_LINES)),
        _ => end.saturating_sub(rewind::SCREEN_TAIL_LINES),
    };
    start..end
}

pub fn relay_content(frame: &ScreenFrame) -> Option<RelayContent> {
    if !is_dialog(&frame.detect) {
        return None;
    }
    let lines: Vec<String> = frame.rows.iter().map(|spans| span_text(spans)).collect();
    let range = dialog_range(&lines, frame.width);
    Some(RelayContent {
        text: lines[range.clone()].join("\n"),
        styled: frame.rows[range].to_vec(),
    })
}

pub fn relay_text(screen: &str) -> Option<String> {
    relay_content(&ScreenFrame::from(screen.to_string())).map(|content| content.text)
}

#[derive(Debug, PartialEq, Eq)]
pub enum Verdict {
    Unchanged,
    Changed(Option<ScreenRelay>),
}

struct Candidate {
    content: RelayContent,
    since: Timestamp,
}

#[derive(Default)]
struct State {
    last_mark: Option<u64>,
    last_read_at: Timestamp,
    candidate: Option<Candidate>,
    published: Option<ScreenRelay>,
    missing_since: Option<Timestamp>,
    rev: u64,
    vanished: u64,
}

#[derive(Default)]
pub struct RelayCell {
    state: Mutex<State>,
}

pub struct Observation {
    pub now: Timestamp,
    pub mark: u64,
    pub allowed: bool,
    pub working: bool,
    pub appear_settle_ms: i64,
    pub disappear_settle_ms: i64,
}

impl RelayCell {
    pub fn published(&self) -> Option<ScreenRelay> {
        self.state
            .lock()
            .expect("ロックが壊れていない")
            .published
            .clone()
    }

    pub fn is_vanishing(&self) -> bool {
        self.state
            .lock()
            .expect("ロックが壊れていない")
            .missing_since
            .is_some()
    }

    pub fn vanished(&self) -> u64 {
        self.state.lock().expect("ロックが壊れていない").vanished
    }

    pub fn clear(&self) -> bool {
        let mut state = self.state.lock().expect("ロックが壊れていない");
        state.candidate = None;
        state.missing_since = None;
        state.last_mark = None;
        let withdrawn = state.published.take().is_some();
        state.vanished += u64::from(withdrawn);
        withdrawn
    }

    pub fn observe<F: Into<ScreenFrame>>(
        &self,
        observation: &Observation,
        read_screen: impl FnOnce() -> F,
    ) -> Verdict {
        if !observation.allowed {
            return if self.clear() {
                Verdict::Changed(None)
            } else {
                Verdict::Unchanged
            };
        }
        let mut state = self.state.lock().expect("ロックが壊れていない");
        let now = observation.now;
        let settle = observation.appear_settle_ms;
        let published = state.published.is_some();
        let moved = state.last_mark != Some(observation.mark);
        let throttled = observation.working
            && state.last_mark.is_some()
            && !published
            && now.saturating_sub(state.last_read_at) < WORKING_RECHECK_MS;
        let about_to_publish = !published
            && state
                .candidate
                .as_ref()
                .is_some_and(|candidate| now.saturating_sub(candidate.since) >= settle);
        if moved && (!throttled || about_to_publish) {
            state.last_mark = Some(observation.mark);
            state.last_read_at = now;
            let content = relay_content(&read_screen().into());
            state.candidate = match (content, state.candidate.take()) {
                (None, _) => None,
                (Some(content), Some(previous)) => {
                    let since = if published || previous.content.text == content.text {
                        previous.since
                    } else {
                        now
                    };
                    Some(Candidate { content, since })
                }
                (Some(content), None) => Some(Candidate {
                    content,
                    since: now,
                }),
            };
        }

        let Some((content, candidate_since)) = state
            .candidate
            .as_ref()
            .map(|candidate| (candidate.content.clone(), candidate.since))
        else {
            if !published {
                state.missing_since = None;
                return Verdict::Unchanged;
            }
            let first_missing = state.missing_since.is_none();
            state.vanished += u64::from(first_missing);
            let missing_since = *state.missing_since.get_or_insert(now);
            if now.saturating_sub(missing_since) < observation.disappear_settle_ms {
                let rev = state.rev + 1;
                if first_missing && let Some(current) = state.published.as_mut() {
                    current.fading = true;
                    current.rev = Some(rev);
                    let relay = current.clone();
                    state.rev = rev;
                    return Verdict::Changed(Some(relay));
                }
                return Verdict::Unchanged;
            }
            state.published = None;
            state.missing_since = None;
            return Verdict::Changed(None);
        };
        state.missing_since = None;
        let visible = published || now.saturating_sub(candidate_since) >= settle;
        if !visible {
            return Verdict::Unchanged;
        }
        let requested_at = match &state.published {
            Some(current)
                if current.text == content.text
                    && current.styled.as_ref() == Some(&content.styled)
                    && !current.fading =>
            {
                return Verdict::Unchanged;
            }
            current => current
                .as_ref()
                .map_or(candidate_since, |current| current.requested_at),
        };
        state.rev += 1;
        let relay = ScreenRelay {
            text: content.text,
            requested_at,
            fading: false,
            rev: Some(state.rev),
            styled: Some(content.styled),
            decides: true,
        };
        state.published = Some(relay.clone());
        Verdict::Changed(Some(relay))
    }
}

#[derive(Default)]
pub(super) struct RelayDrive {
    keys: Mutex<Keys>,
    follow: Mutex<Follow>,
    emit: Mutex<()>,
    command_until: AtomicI64,
}

#[derive(Default)]
struct Keys {
    pending: VecDeque<(QueuedKey, Timestamp, u64)>,
    draining: bool,
    sent: Option<SentKey>,
}

enum QueuedKey {
    Bytes(Cow<'static, [u8]>),
    Pick(PickTarget, Option<RelayThen>),
}

#[derive(Clone, Copy)]
struct SentKey {
    at: Instant,
    mark: u64,
    requested_at: Timestamp,
    closes: bool,
    vanished: u64,
}

impl SentKey {
    fn may_have_closed(&self, requested_at: Timestamp) -> bool {
        self.closes && self.requested_at == requested_at && self.at.elapsed() < KEY_AFTERMATH
    }
}

impl Keys {
    fn ready(&self, mark: u64) -> bool {
        self.sent.is_none_or(|sent| {
            let waited = sent.at.elapsed();
            waited >= KEY_REACTION_LIMIT || (!sent.closes && mark != sent.mark && waited >= KEY_GAP)
        })
    }
}

#[derive(Default)]
struct Follow {
    running: bool,
    quiet: Duration,
    asked_at: Option<Instant>,
}

impl Session {
    fn screen_frame(&self) -> ScreenFrame {
        let (cols, rows) = *self.terminal_size.lock().expect("ロックが壊れていない");
        let payload = self.ring.lock().expect("ロックが壊れていない").snapshot();
        frame_of(activity::render_parser(&payload, cols, rows).screen())
    }

    pub fn sync_screen_relay(&self, now: Timestamp) -> Option<Option<ScreenRelay>> {
        let _order = self.relay_sync.lock().expect("ロックが壊れていない");
        let (status, has_prompt) = {
            let meta = self.meta.lock().expect("ロックが壊れていない");
            (meta.status, meta.pending_prompt.is_some())
        };
        let allowed = !has_prompt
            && !self.is_rewinding()
            && !self.is_driving_screen()
            && !matches!(status, SessionStatus::Ended { .. });
        let after_key = self.just_pressed_relay_key();
        let hurried = after_key || now < self.relay_drive.command_until.load(Ordering::SeqCst);
        let observation = Observation {
            now,
            mark: self.scrollback_mark(),
            allowed,
            working: status == SessionStatus::Working && !hurried,
            appear_settle_ms: if hurried {
                APPEAR_SETTLE_AFTER_COMMAND_MS
            } else {
                APPEAR_SETTLE_MS
            },
            disappear_settle_ms: if after_key {
                DISAPPEAR_SETTLE_AFTER_KEY_MS
            } else {
                DISAPPEAR_SETTLE_MS
            },
        };
        match self.relay.observe(&observation, || self.screen_frame()) {
            Verdict::Unchanged => None,
            Verdict::Changed(relay) => {
                self.meta.lock().expect("ロックが壊れていない").screen_relay = relay.clone();
                Some(relay)
            }
        }
    }

    pub fn drop_screen_relay(&self) -> bool {
        let _order = self.relay_sync.lock().expect("ロックが壊れていない");
        let was_published = self.relay.clear();
        if was_published {
            self.meta.lock().expect("ロックが壊れていない").screen_relay = None;
        }
        was_published
    }

    pub(super) fn sync_and_emit_screen_relay(&self, now: Timestamp) {
        self.watch_prompt_window(now);
        let _order = self.relay_drive.emit.lock().expect("ロックが壊れていない");
        if let Some(relay) = self.sync_screen_relay(now) {
            if relay.is_none() && self.release_asking_with_relay(now) {
                let (status, subagent_active, last_activity_at) = self.status_snapshot();
                self.events.emit(ServerMessage::Status {
                    card_id: self.card_id,
                    status,
                    subagent_active,
                    last_activity_at,
                    op: None,
                });
            }
            self.emit_screen_relay(relay);
        }
    }

    pub(super) fn withdraw_screen_relay(&self) {
        let _order = self.relay_drive.emit.lock().expect("ロックが壊れていない");
        if self.drop_screen_relay() {
            self.emit_screen_relay(None);
        }
    }

    fn emit_screen_relay(&self, relay: Option<ScreenRelay>) {
        tracing::info!(
            card_id = %self.card_id,
            shown = relay.is_some(),
            lines = relay.as_ref().map_or(0, |relay| relay.text.lines().count()),
            "画面の中継が変わりました"
        );
        self.events.emit(ServerMessage::ScreenRelay {
            card_id: self.card_id,
            relay,
        });
    }

    pub(super) fn follow_after_command(&self) {
        let until = now_ms() + FOLLOW_QUIET_AFTER_COMMAND.as_millis() as i64;
        self.relay_drive
            .command_until
            .store(until, Ordering::SeqCst);
        self.follow_screen(FOLLOW_QUIET_AFTER_COMMAND);
    }

    fn follow_screen(&self, quiet: Duration) {
        let (Some(session), Ok(runtime)) = (self.me.upgrade(), Handle::try_current()) else {
            return;
        };
        let mut follow = self
            .relay_drive
            .follow
            .lock()
            .expect("ロックが壊れていない");
        follow.quiet = if follow.running {
            follow.quiet.max(quiet)
        } else {
            quiet
        };
        follow.asked_at = Some(Instant::now());
        if !follow.running {
            follow.running = true;
            runtime.spawn(session.follow_until_quiet());
        }
    }

    async fn follow_until_quiet(self: Arc<Self>) {
        let mut mark = self.scrollback_mark();
        let mut moved_at = Instant::now();
        let mut synced_at = moved_at;
        loop {
            tokio::time::sleep(FOLLOW_STEP).await;
            let now = Instant::now();
            let current = self.scrollback_mark();
            let moved = current != mark;
            if moved {
                mark = current;
                moved_at = now;
            }
            if !moved || now.duration_since(synced_at) >= FOLLOW_UNSETTLED_SYNC {
                self.sync_and_emit_screen_relay(now_ms());
                synced_at = now;
            }
            if self.finish_following(now, moved_at) {
                return;
            }
        }
    }

    fn finish_following(&self, now: Instant, moved_at: Instant) -> bool {
        let status = self.status();
        let mut follow = self
            .relay_drive
            .follow
            .lock()
            .expect("ロックが壊れていない");
        let asked_at = follow.asked_at.unwrap_or(moved_at);
        let quiet = now.duration_since(moved_at.max(asked_at)) >= follow.quiet
            && !self.relay.is_vanishing();
        let left_to_sweeper = status == SessionStatus::Working
            && !self.relay.is_vanishing()
            && now.duration_since(asked_at) >= FOLLOW_QUIET_AFTER_COMMAND;
        let done = matches!(status, SessionStatus::Ended { .. }) || quiet || left_to_sweeper;
        if done {
            follow.running = false;
        }
        done
    }

    fn sent_key(&self) -> Option<SentKey> {
        self.relay_drive
            .keys
            .lock()
            .expect("ロックが壊れていない")
            .sent
    }

    fn just_pressed_relay_key(&self) -> bool {
        self.sent_key()
            .is_some_and(|sent| sent.at.elapsed() < KEY_AFTERMATH)
    }

    fn relay_for(&self, requested_at: Timestamp) -> Option<ScreenRelay> {
        if self.is_rewinding() {
            return None;
        }
        self.relay
            .published()
            .filter(|relay| relay.requested_at == requested_at)
    }

    fn dialog_lines(&self) -> Option<Vec<String>> {
        relay_content(&self.screen_frame()).map(|content| content.cursor_lines())
    }

    fn shown_dialog(&self, requested_at: Timestamp) -> Option<Vec<String>> {
        self.relay_for(requested_at).filter(|relay| !relay.fading)?;
        self.dialog_lines()
    }

    fn closed_by_key(&self, requested_at: Timestamp) -> bool {
        self.sent_key().is_some_and(|sent| {
            sent.may_have_closed(requested_at)
                && (self.relay.vanished() != sent.vanished
                    || self.shown_dialog(requested_at).is_none())
        })
    }

    /// 中継の台から押されたキーを、押した中継がまだ出ていて、画面にそのダイアログが残って
    /// いるときだけ端末へ送る。
    ///
    /// **台が見ていた中継（`requested_at`）が、いま配っている中継と同じで、消えかけでもない**
    /// こと、**送る直前に読み直した画面がまだ選択のダイアログである**ことの両方を見る。
    /// 中継の見張りと同じ鍵（`relay_sync`）を握ったまま確かめて送るので、確かめてから送るまでの
    /// 間に配る中継が入れ替わらない。中継は同じで画面が読めないだけなら、待ちの列に入れて後で
    /// 確かめる。断った理由は、押した画面へそのまま見せられる。閉じるキー（Enter・Esc）の直後に
    /// 画面が消えた場合の二度押しだけは、黙って捨てる。
    pub(super) fn press_relay_key(&self, key: &str, requested_at: Timestamp) -> Result<(), String> {
        let press = parse_relay_key(key)
            .ok_or_else(|| format!("中継の台から押せないキーです（{}）", key_name(key)))?;
        let _order = self.relay_sync.lock().expect("ロックが壊れていない");
        let Some(shown) = self.relay_for(requested_at).filter(|relay| !relay.fading) else {
            if self.closed_by_key(requested_at) {
                return Ok(());
            }
            tracing::info!(
                card_id = %self.card_id,
                key = key_name(key),
                requested_at,
                "中継のキーを送りませんでした（押した中継はもう出ていません）"
            );
            return Err(RELAY_KEY_STALE.to_string());
        };
        let seen = self.relay.vanished();
        let lines = self.dialog_lines();
        let queued = match press {
            RelayPress::Bytes(bytes) => QueuedKey::Bytes(bytes),
            RelayPress::Pick(label, line, then) => {
                QueuedKey::Pick(PickTarget::new(&label, &shown.text, line), then)
            }
        };
        let mut keys = self.relay_drive.keys.lock().expect("ロックが壊れていない");
        if !keys.draining
            && let Some(lines) = &lines
        {
            match &queued {
                QueuedKey::Bytes(bytes) if keys.ready(self.scrollback_mark()) => {
                    return self.write_relay_bytes(bytes, requested_at, &mut keys);
                }
                QueuedKey::Bytes(_) => {}
                QueuedKey::Pick(target, _) => {
                    let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
                    match plan_pick(&lines, target) {
                        PickStep::Duplicated => return Err(PICK_DUPLICATED.to_string()),
                        PickStep::Ambiguous => return Err(PICK_AMBIGUOUS.to_string()),
                        PickStep::Missing | PickStep::NoCursor => {
                            return Err(PICK_FAILED.to_string());
                        }
                        PickStep::Arrived | PickStep::Up | PickStep::Down => {}
                    }
                }
            }
        }
        if keys.pending.len() >= KEY_QUEUE_LIMIT {
            return Err(KEY_QUEUE_FULL.to_string());
        }
        if !keys.draining {
            let (Some(session), Ok(runtime)) = (self.me.upgrade(), Handle::try_current()) else {
                return Err(RELAY_KEY_STALE.to_string());
            };
            keys.draining = true;
            runtime.spawn(session.drain_relay_keys());
        }
        keys.pending.push_back((queued, requested_at, seen));
        Ok(())
    }

    fn write_relay_bytes(
        &self,
        bytes: &[u8],
        requested_at: Timestamp,
        keys: &mut Keys,
    ) -> Result<(), String> {
        let sent = SentKey {
            at: Instant::now(),
            mark: self.scrollback_mark(),
            requested_at,
            closes: matches!(bytes, b"\r" | b"\x1b"),
            vanished: self.relay.vanished(),
        };
        self.write_input(bytes)
            .map_err(|err| format!("端末へ書き込めませんでした: {err:#}"))?;
        keys.sent = Some(sent);
        self.follow_screen(FOLLOW_QUIET_AFTER_KEY);
        Ok(())
    }

    async fn drain_relay_keys(self: Arc<Self>) {
        loop {
            let next = {
                let mut keys = self.relay_drive.keys.lock().expect("ロックが壊れていない");
                let next = keys.pending.pop_front();
                keys.draining = next.is_some();
                next
            };
            let Some((queued, requested_at, seen)) = next else {
                return;
            };
            let sent = match queued {
                QueuedKey::Bytes(bytes) => {
                    self.send_queued_key(&bytes, requested_at, seen, None).await
                }
                QueuedKey::Pick(target, then) => {
                    self.pick_row(&target, then, requested_at, seen).await
                }
            };
            let Err(reason) = sent else {
                continue;
            };
            let closed = self.closed_by_key(requested_at);
            {
                let vanished = self.relay.vanished();
                let mut keys = self.relay_drive.keys.lock().expect("ロックが壊れていない");
                keys.pending.retain(|(_, other, seen)| {
                    closed && (*other != requested_at || *seen == vanished)
                });
            }
            if !closed {
                self.report_relay_failure(reason);
            }
        }
    }

    async fn send_queued_key(
        &self,
        bytes: &[u8],
        requested_at: Timestamp,
        seen: u64,
        only_on: Option<&PickTarget>,
    ) -> Result<(), String> {
        loop {
            let ready = self
                .relay_drive
                .keys
                .lock()
                .expect("ロックが壊れていない")
                .ready(self.scrollback_mark());
            if ready {
                break;
            }
            tokio::time::sleep(KEY_WAIT_STEP).await;
        }
        for _ in 0..SCREEN_RETRIES {
            if let Some(sent) = self.try_send_relay_key(bytes, requested_at, seen, only_on) {
                return sent;
            }
            tokio::time::sleep(SCREEN_RETRY_STEP).await;
        }
        Err(RELAY_KEY_STALE.to_string())
    }

    fn try_send_relay_key(
        &self,
        bytes: &[u8],
        requested_at: Timestamp,
        seen: u64,
        only_on: Option<&PickTarget>,
    ) -> Option<Result<(), String>> {
        let _order = self.relay_sync.lock().expect("ロックが壊れていない");
        let gone_after_closing = self.relay.vanished() != seen
            && self
                .sent_key()
                .is_some_and(|sent| sent.may_have_closed(requested_at));
        let Some(relay) = self.relay_for(requested_at).filter(|_| !gone_after_closing) else {
            return Some(Err(RELAY_KEY_STALE.to_string()));
        };
        if relay.fading {
            return None;
        }
        let lines = self.dialog_lines()?;
        if let Some(target) = only_on {
            let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
            if plan_pick(&lines, target) != PickStep::Arrived {
                return Some(Err(PICK_FAILED.to_string()));
            }
        }
        let mut keys = self.relay_drive.keys.lock().expect("ロックが壊れていない");
        Some(self.write_relay_bytes(bytes, requested_at, &mut keys))
    }

    async fn pick_lines(&self, requested_at: Timestamp) -> Result<Vec<String>, String> {
        let mut failure = RELAY_KEY_STALE;
        for _ in 0..SCREEN_RETRIES {
            let lines = {
                let _order = self.relay_sync.lock().expect("ロックが壊れていない");
                self.shown_dialog(requested_at)
            };
            if let Some(lines) = lines {
                if cursor_state(&lines).is_some() {
                    return Ok(lines);
                }
                failure = PICK_FAILED;
            }
            tokio::time::sleep(SCREEN_RETRY_STEP).await;
        }
        Err(failure.to_string())
    }

    async fn pick_row(
        &self,
        target: &PickTarget,
        then: Option<RelayThen>,
        requested_at: Timestamp,
        seen: u64,
    ) -> Result<(), String> {
        let mut toward = None;
        let mut steps = 0;
        let mut misses = 0;
        let mut heading_rounds = 0;
        loop {
            let lines = self.pick_lines(requested_at).await?;
            let borrowed: Vec<&str> = lines.iter().map(String::as_str).collect();
            let arrow = match plan_pick(&borrowed, target) {
                PickStep::Arrived => None,
                PickStep::Up => Some(UP),
                PickStep::Down => Some(DOWN),
                PickStep::Duplicated => return Err(PICK_DUPLICATED.to_string()),
                PickStep::Ambiguous => return Err(PICK_AMBIGUOUS.to_string()),
                PickStep::Missing => Some(toward.ok_or_else(|| PICK_FAILED.to_string())?),
                PickStep::NoCursor => return Err(PICK_FAILED.to_string()),
            };
            let before = cursor_state(&lines);
            if is_heading_focused(&borrowed) {
                if heading_rounds >= PICK_MISS_LIMIT {
                    return Err(PICK_FAILED.to_string());
                }
                if heading_rounds < LIST_ENTRY_LIMIT {
                    self.send_queued_key(DOWN, requested_at, seen, None).await?;
                }
                heading_rounds += 1;
                self.cursor_moved_from(before).await;
                continue;
            }
            let Some(arrow) = arrow else {
                let Some(then) = then else {
                    return Ok(());
                };
                return self
                    .send_queued_key(then.bytes(), requested_at, seen, Some(target))
                    .await;
            };
            if steps >= PICK_STEP_LIMIT || misses >= PICK_MISS_LIMIT {
                return Err(PICK_FAILED.to_string());
            }
            toward = Some(arrow);
            self.send_queued_key(arrow, requested_at, seen, None)
                .await?;
            steps += 1;
            if self.cursor_moved_from(before).await {
                misses = 0;
            } else {
                misses += 1;
            }
        }
    }

    async fn cursor_moved_from(&self, before: Option<CursorState>) -> bool {
        let deadline = Instant::now() + PICK_STEP_WAIT;
        let mut read_mark = None;
        while Instant::now() < deadline {
            tokio::time::sleep(PICK_POLL).await;
            let mark = self.scrollback_mark();
            if read_mark == Some(mark) {
                continue;
            }
            read_mark = Some(mark);
            let lines = self.dialog_lines();
            if let Some(after) = lines.as_deref().and_then(cursor_state)
                && Some(&after) != before.as_ref()
            {
                return true;
            }
        }
        false
    }

    fn report_relay_failure(&self, message: String) {
        tracing::info!(card_id = %self.card_id, reason = %message, "中継のキーを途中で止めました");
        self.events.emit(ServerMessage::Error {
            card_id: Some(self.card_id),
            message,
            kind: ErrorKind::Other,
            busy: None,
            withdrawn: None,
            ops: Vec::new(),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WORKING: &str = include_str!("../../../../../fixtures/v2.1.232/screens/working.txt");
    const WORKING_LONG: &str =
        include_str!("../../../../../fixtures/v2.1.232/screens/working-long.txt");
    const NUMBERED_ECHO: &str =
        include_str!("../../../../../fixtures/v2.1.232/screens/numbered-echo.txt");
    const AFTER_TURN: &str =
        include_str!("../../../../../fixtures/v2.1.232/screens/after-turn.txt");
    const WELCOME: &str = include_str!("../../../../../fixtures/v2.1.232/screens/welcome.txt");
    const PERMISSION: &str =
        include_str!("../../../../../fixtures/v2.1.232/screens/permission.txt");
    const PERMISSION_NARROW: &str =
        include_str!("../../../../../fixtures/v2.1.232/screens-narrow/permission.txt");
    const MULTI_SELECT: &str =
        include_str!("../../../../../fixtures/v2.1.232/screens/multi-select.txt");
    const TRUST: &str = include_str!("../../../../../fixtures/v2.1.228/screens/trust.txt");
    const TRUST_NO_FIRST: &str =
        include_str!("../../../../../fixtures/synthetic/screens/trust-no-first.txt");
    const MEMORY: &str = include_str!("../../../../../fixtures/v2.1.354/screens/memory.txt");
    const SELECT_MODEL: &str =
        include_str!("../../../../../fixtures/v2.1.354/screens/select-model.txt");
    const ASK_USER_QUESTION: &str =
        include_str!("../../../../../fixtures/synthetic/screens/ask-user-question.txt");
    const REWIND_MENU: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-menu-middle.txt");
    const REWIND_OPTIONS: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-options-edit.txt");
    const IDLE_EMPTY: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-idle-empty-input.txt");
    const RESTORED: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-restored-in-input.txt");
    const SUMMARIZED: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-summarized.txt");
    const SUMMARIZING: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-summarizing.txt");

    fn fixture(name: &str) -> String {
        let path = format!("{}/../../../fixtures/{name}", env!("CARGO_MANIFEST_DIR"));
        std::fs::read_to_string(&path).unwrap_or_else(|err| panic!("{path}: {err}"))
    }

    fn dialog_of(name: &str) -> Vec<String> {
        relay_content(&ScreenFrame::from(fixture(name)))
            .unwrap_or_else(|| panic!("{name} を中継しない"))
            .cursor_lines()
    }

    #[test]
    fn 見出しに焦点がある窓は見本のうち案内が下矢印だけで始まる物だけ() {
        let mut found = Vec::new();
        for version in ["v2.1.353", "v2.1.354", "v2.1.358"] {
            let dir = format!(
                "{}/../../../fixtures/{version}/screens",
                env!("CARGO_MANIFEST_DIR")
            );
            for entry in std::fs::read_dir(&dir).expect("見本がある") {
                let file = entry.expect("読める").file_name();
                let name = format!("{version}/screens/{}", file.to_string_lossy());
                let screen = fixture(&name);
                let lines: Vec<&str> = screen.split('\n').collect();
                if is_heading_focused(&lines) {
                    found.push(name);
                }
            }
        }
        found.sort();
        assert_eq!(
            found,
            [
                "v2.1.354/screens/permissions.txt",
                "v2.1.354/screens/settings-config.txt",
                "v2.1.358/screens/permissions-heading.txt",
                "v2.1.358/screens/sandbox.txt",
            ]
        );
        for name in &found {
            assert!(is_heading_focused(&dialog_of(name)), "{name}");
        }
        for name in [
            "v2.1.358/screens/permissions-list.txt",
            "v2.1.358/screens/sandbox-list.txt",
            "v2.1.358/screens/settings-config-toggle.txt",
            "v2.1.358/screens/settings-config-open.txt",
        ] {
            assert!(!is_heading_focused(&dialog_of(name)), "{name}");
        }
    }

    #[test]
    fn 横道の質問の枠は_作業中でも答えの途中でも_質問から案内の行までを中継する() {
        for (name, head, answer) in [
            ("btw-answering", "  /btw 富士山", "    · Answering…"),
            ("btw-answer", "  /btw 富士山", "    富士山の高さは"),
            ("btw-while-working", "  /btw 富士山", "    富士山の高さは"),
            ("btw-answers", "  /btw 富士山", "    日本の県を10個"),
            ("btw-scroll", "  /btw この質問", "    19"),
        ] {
            let lines = dialog_of(&format!("v2.1.358/screens/{name}.txt"));
            assert!(lines[0].starts_with(head), "{name}: {lines:?}");
            assert!(lines.iter().any(|line| line.starts_with(answer)), "{name}");
            let last = lines.last().expect("行がある");
            assert!(last.ends_with("esc to close"), "{name}: {last}");
        }
    }

    #[test]
    fn 会話の文に在る横道の質問の字は_枠と取り違えない() {
        let working = fixture("v2.1.358/screens/btw-while-working.txt");
        for screen in [
            working.replace("  c to copy · f to fork · esc to close\n", ""),
            working.replace("\n\n  /btw", "\n● 使い方\n  /btw"),
            working.replace("esc to close\n", "esc to close\n  続きの文です\n"),
            working.replace("    富士山", "  富士山"),
        ] {
            assert_ne!(screen, working);
            assert_eq!(relay_text(&screen), None, "{screen}");
        }
    }

    #[test]
    fn 案内が折り返しても見出しの状態を見分ける() {
        let heading = |text: &str| {
            let lines: Vec<&str> = text.split('\n').collect();
            is_heading_focused(&lines)
        };
        assert!(heading(
            "  ❯ Add a new rule…\n\n  ↓ to navigate · ←/→ to switch · / to\n  search · esc to close\n\n"
        ));
        assert!(!heading(
            "  ❯ Add a new rule…\n\n  ↑/↓ to navigate · ←/→ to switch ·\n  enter to select · esc to close"
        ));
        assert!(!heading(
            "  ❯ one\n    ↓ 7 more\n\n  ↑/↓ to navigate · esc to close"
        ));
        assert!(!heading(
            "  ↓ to navigate · esc to close\n\n  ❯ one\n  enter to select · esc to close"
        ));
    }

    #[test]
    fn 案内の行が変わっただけでもカーソルは動いたと数える() {
        for (before, after) in [
            ("permissions-heading", "permissions-list"),
            ("sandbox", "sandbox-list"),
        ] {
            let state = |name: &str| {
                cursor_state(&dialog_of(&format!("v2.1.358/screens/{name}.txt")))
                    .expect("カーソルがある")
            };
            assert_ne!(state(before), state(after), "{before} → {after}");
        }
    }

    #[test]
    fn 選択のダイアログが出ている画面だけが中継の対象になる() {
        struct Case {
            name: &'static str,
            screen: &'static str,
            relayed: bool,
        }
        let cases = [
            Case {
                name: "権限確認",
                screen: PERMISSION,
                relayed: true,
            },
            Case {
                name: "権限確認（狭い画面）",
                screen: PERMISSION_NARROW,
                relayed: true,
            },
            Case {
                name: "複数選択",
                screen: MULTI_SELECT,
                relayed: true,
            },
            Case {
                name: "フォルダの信頼",
                screen: TRUST,
                relayed: true,
            },
            Case {
                name: "フォルダの信頼（終了が先頭）",
                screen: TRUST_NO_FIRST,
                relayed: true,
            },
            Case {
                name: "質問",
                screen: ASK_USER_QUESTION,
                relayed: true,
            },
            Case {
                name: "巻き戻しの一覧",
                screen: REWIND_MENU,
                relayed: true,
            },
            Case {
                name: "巻き戻しの選択肢",
                screen: REWIND_OPTIONS,
                relayed: true,
            },
            Case {
                name: "作業中",
                screen: WORKING,
                relayed: false,
            },
            Case {
                name: "長い作業中",
                screen: WORKING_LONG,
                relayed: false,
            },
            Case {
                name: "番号付きの出力のエコー",
                screen: NUMBERED_ECHO,
                relayed: false,
            },
            Case {
                name: "ターンの後の入力待ち",
                screen: AFTER_TURN,
                relayed: false,
            },
            Case {
                name: "起動直後",
                screen: WELCOME,
                relayed: false,
            },
            Case {
                name: "入力欄が空の入力待ち",
                screen: IDLE_EMPTY,
                relayed: false,
            },
            Case {
                name: "巻き戻した直後の入力待ち",
                screen: RESTORED,
                relayed: false,
            },
            Case {
                name: "要約が済んだ後の入力待ち",
                screen: SUMMARIZED,
                relayed: false,
            },
            Case {
                name: "要約の最中（作業中の見た目）",
                screen: SUMMARIZING,
                relayed: false,
            },
            Case {
                name: "空の画面",
                screen: "",
                relayed: false,
            },
        ];
        for case in cases {
            let text = relay_text(case.screen);
            assert_eq!(text.is_some(), case.relayed, "{}", case.name);
            if let Some(text) = text {
                assert!(
                    text.lines().count() <= rewind::SCREEN_TAIL_LINES,
                    "{}",
                    case.name
                );
                assert!(
                    text.lines().all(|line| line == line.trim_end()),
                    "{}：行末の空白を落としてある",
                    case.name
                );
            }
        }
    }

    fn observe(
        cell: &RelayCell,
        now: Timestamp,
        mark: u64,
        screen: &'static str,
        allowed: bool,
        working: bool,
    ) -> (Verdict, bool) {
        let mut read = false;
        let verdict = cell.observe(
            &Observation {
                now,
                mark,
                allowed,
                working,
                appear_settle_ms: APPEAR_SETTLE_MS,
                disappear_settle_ms: DISAPPEAR_SETTLE_MS,
            },
            || {
                read = true;
                screen.to_string()
            },
        );
        (verdict, read)
    }

    #[test]
    fn ダイアログは一定時間安定して初めて出て消えてから一定時間後に消える() {
        let cell = RelayCell::default();
        let (verdict, read) = observe(&cell, 1_000, 1, PERMISSION, true, false);
        assert!(read);
        assert_eq!(verdict, Verdict::Unchanged, "出た瞬間は見送る");
        let (verdict, read) = observe(&cell, 1_400, 1, PERMISSION, true, false);
        assert!(!read, "画面が動いていなければ描き直さない");
        assert_eq!(verdict, Verdict::Unchanged);
        let (verdict, _) = observe(&cell, 1_000 + APPEAR_SETTLE_MS, 1, PERMISSION, true, false);
        let Verdict::Changed(Some(relay)) = verdict else {
            panic!("安定したら出す: {verdict:?}");
        };
        assert_eq!(relay.requested_at, 1_000);
        assert_eq!(cell.published(), Some(relay.clone()));
        let (verdict, _) = observe(&cell, 3_000, 1, PERMISSION, true, false);
        assert_eq!(verdict, Verdict::Unchanged, "同じ内容は二度配らない");

        let (verdict, read) = observe(&cell, 4_000, 2, AFTER_TURN, true, false);
        assert!(read);
        assert_eq!(
            verdict,
            Verdict::Changed(Some(ScreenRelay {
                fading: true,
                rev: relay.rev.map(|rev| rev + 1),
                ..relay.clone()
            })),
            "消えたと最初に見た時点で、残したまま「消えかけ」の印だけ付けて配り直す"
        );
        assert_eq!(cell.published().map(|relay| relay.fading), Some(true));
        let (verdict, _) = observe(&cell, 4_500, 2, AFTER_TURN, true, false);
        assert_eq!(verdict, Verdict::Unchanged, "消えかけの印は二度配らない");
        let (verdict, _) = observe(
            &cell,
            4_000 + DISAPPEAR_SETTLE_MS,
            2,
            AFTER_TURN,
            true,
            false,
        );
        assert_eq!(verdict, Verdict::Changed(None));
        assert_eq!(cell.published(), None);
        let (verdict, _) = observe(&cell, 9_000, 2, AFTER_TURN, true, false);
        assert_eq!(verdict, Verdict::Unchanged, "消えた後は何も配らない");
    }

    #[test]
    fn キーを送った直後に消えたら短い待ちで取り下げる() {
        let cell = RelayCell::default();
        observe(&cell, 1_000, 1, PERMISSION, true, false);
        observe(&cell, 1_000 + APPEAR_SETTLE_MS, 1, PERMISSION, true, false);
        let gone = |now: Timestamp| {
            cell.observe(
                &Observation {
                    now,
                    mark: 2,
                    allowed: true,
                    working: false,
                    appear_settle_ms: APPEAR_SETTLE_MS,
                    disappear_settle_ms: DISAPPEAR_SETTLE_AFTER_KEY_MS,
                },
                || AFTER_TURN.to_string(),
            )
        };
        assert!(matches!(
            gone(4_000),
            Verdict::Changed(Some(ScreenRelay { fading: true, .. }))
        ));
        assert_eq!(
            gone(4_000 + DISAPPEAR_SETTLE_AFTER_KEY_MS),
            Verdict::Changed(None)
        );
    }

    #[test]
    fn 消えかけの間にダイアログが戻れば同じ中継のまま印を外して配り直す() {
        let cell = RelayCell::default();
        observe(&cell, 1_000, 1, PERMISSION, true, false);
        let (verdict, _) = observe(&cell, 1_000 + APPEAR_SETTLE_MS, 1, PERMISSION, true, false);
        let Verdict::Changed(Some(first)) = verdict else {
            panic!("安定したら出す");
        };
        assert!(!first.fading);
        let (verdict, _) = observe(&cell, 4_000, 2, AFTER_TURN, true, false);
        assert!(matches!(
            verdict,
            Verdict::Changed(Some(ScreenRelay { fading: true, .. }))
        ));
        let (verdict, _) = observe(&cell, 4_300, 3, PERMISSION, true, false);
        assert_eq!(
            verdict,
            Verdict::Changed(Some(ScreenRelay {
                rev: first.rev.map(|rev| rev + 2),
                ..first
            })),
            "戻ったら同じ中継（同じ時刻・同じ文）で、押せる状態へ戻す"
        );
    }

    #[test]
    fn 押せるキーは決めた名前だけが端末のバイト列になる() {
        let bytes = |key: &str| match parse_relay_key(key) {
            Some(RelayPress::Bytes(bytes)) => Some(bytes.into_owned()),
            _ => None,
        };
        let cases: [(&str, &[u8]); 20] = [
            ("up", b"\x1b[A"),
            ("down", b"\x1b[B"),
            ("enter", b"\r"),
            ("9", b"9"),
            ("space", b" "),
            ("backspace", b"\x7f"),
            ("delete", b"\x1b[3~"),
            ("shift+tab", b"\x1b[Z"),
            ("home", b"\x1b[H"),
            ("end", b"\x1b[F"),
            ("pageup", b"\x1b[5~"),
            ("pagedown", b"\x1b[6~"),
            ("ctrl+a", b"\x01"),
            ("ctrl+s", b"\x13"),
            ("ctrl+y", b"\x19"),
            ("text:s", b"s"),
            ("text:/", b"/"),
            ("text: ", b" "),
            ("text:日本語", "日本語".as_bytes()),
            ("text:a:b", b"a:b"),
        ];
        for (key, expected) in cases {
            assert_eq!(bytes(key).as_deref(), Some(expected), "{key}");
        }
        assert!(bytes(&format!("text:{}", "a".repeat(64))).is_some());
        assert_eq!(
            parse_relay_key("pick:  ❯ 2.  Opus  "),
            Some(RelayPress::Pick("2.  Opus".to_string(), None, None))
        );
        assert_eq!(
            parse_relay_key("pick@12:  ❯ 2.  Opus  "),
            Some(RelayPress::Pick("2.  Opus".to_string(), Some(12), None))
        );
        for broken in ["pick@:a", "pick@x:a", "pick@1", "pick@1:", "pick@-1:a"] {
            assert_eq!(parse_relay_key(broken), None, "{broken}");
        }
        assert_eq!(key_name("pick@12:秘密の行"), "pick");
    }

    #[test]
    fn 会話が終わるキーと制御文字と知らないキーは断る() {
        let long = format!("text:{}", "a".repeat(65));
        for key in [
            "0",
            "10",
            "ctrl-x",
            "ctrl-s",
            "",
            "Enter",
            "q",
            "f1",
            "ctrl+c",
            "ctrl+d",
            "ctrl+g",
            "ctrl+z",
            "ctrl+C",
            "ctrl+",
            "ctrl+ab",
            "ctrl+1",
            "text:",
            "text:a\n",
            "text:\r",
            "text:\u{1b}[A",
            "text:\u{3}",
            "text:\u{7f}",
            "pick:",
            "pick:  ❯ ",
            "pick:a\u{1b}",
            long.as_str(),
        ] {
            assert_eq!(parse_relay_key(key), None, "{key:?}");
        }
    }

    #[test]
    fn 出ては消える短いちらつきは配らない() {
        let cell = RelayCell::default();
        observe(&cell, 1_000, 1, PERMISSION, true, false);
        let (verdict, _) = observe(&cell, 1_300, 2, AFTER_TURN, true, false);
        assert_eq!(verdict, Verdict::Unchanged);
        let (verdict, _) = observe(&cell, 2_500, 2, AFTER_TURN, true, false);
        assert_eq!(
            verdict,
            Verdict::Unchanged,
            "候補が消えたので何も出ていない"
        );
        assert_eq!(cell.published(), None);
    }

    #[test]
    fn 出ている間に内容が変われば最初に出した時刻を保ったまま差し替える() {
        let cell = RelayCell::default();
        observe(&cell, 1_000, 1, PERMISSION, true, false);
        observe(&cell, 1_000 + APPEAR_SETTLE_MS, 1, PERMISSION, true, false);
        let first = cell.published().expect("出ている");
        let (verdict, _) = observe(&cell, 5_000, 2, MULTI_SELECT, true, false);
        let Verdict::Changed(Some(next)) = verdict else {
            panic!("内容が変われば差し替える: {verdict:?}");
        };
        assert_ne!(next.text, first.text);
        assert_eq!(next.requested_at, first.requested_at);
    }

    #[test]
    fn 許されない間は描き直さず出ているものは消す() {
        let cell = RelayCell::default();
        observe(&cell, 1_000, 1, PERMISSION, true, false);
        observe(&cell, 1_000 + APPEAR_SETTLE_MS, 1, PERMISSION, true, false);
        assert!(cell.published().is_some());
        let (verdict, read) = observe(&cell, 3_000, 2, PERMISSION, false, false);
        assert!(!read, "巻き戻し中・フックの確認がある間は画面を描かない");
        assert_eq!(verdict, Verdict::Changed(None));
        let (verdict, read) = observe(&cell, 4_000, 3, PERMISSION, false, false);
        assert!(!read);
        assert_eq!(verdict, Verdict::Unchanged);
        assert_eq!(cell.published(), None);
    }

    #[test]
    fn 作業中は画面が動いていても5秒に1回しか描き直さない() {
        let cell = RelayCell::default();
        let (_, first) = observe(&cell, 1_000, 1, WORKING, true, true);
        assert!(first);
        let mut reads = 0;
        for tick in 1..=40 {
            let (_, read) = observe(
                &cell,
                1_000 + tick * 100,
                1 + tick as u64,
                WORKING,
                true,
                true,
            );
            if read {
                reads += 1;
            }
        }
        assert!(reads <= 1, "4秒間で描き直しは多くて1回: {reads}");
        let (_, read) = observe(&cell, 1_000 + WORKING_RECHECK_MS, 99, WORKING, true, true);
        assert!(read, "5秒たてば描き直す");
    }

    #[test]
    fn 作業中に画面が変わっていたら出す直前に読み直し消えた候補は配らない() {
        let cell = RelayCell::default();
        let (verdict, read) = observe(&cell, 1_000, 1, PERMISSION, true, true);
        assert!(read);
        assert_eq!(verdict, Verdict::Unchanged);
        let (verdict, read) = observe(&cell, 1_000 + APPEAR_SETTLE_MS, 2, AFTER_TURN, true, true);
        assert!(read, "出す直前に、画面が動いていたら必ず読み直す");
        assert_eq!(verdict, Verdict::Unchanged, "消えたダイアログは配らない");
        assert_eq!(cell.published(), None);
    }

    #[test]
    fn 作業中に画面が動いていなければ出す直前の読み直しは要らない() {
        let cell = RelayCell::default();
        observe(&cell, 1_000, 1, PERMISSION, true, true);
        let (verdict, read) = observe(&cell, 1_000 + APPEAR_SETTLE_MS, 1, PERMISSION, true, true);
        assert!(!read);
        assert!(matches!(verdict, Verdict::Changed(Some(_))));
    }

    #[test]
    fn 作業中でも出ているダイアログが消えたかはすぐ確かめる() {
        let cell = RelayCell::default();
        observe(&cell, 1_000, 1, PERMISSION, true, false);
        observe(&cell, 1_000 + APPEAR_SETTLE_MS, 1, PERMISSION, true, false);
        assert!(cell.published().is_some());
        let (_, read) = observe(&cell, 3_000, 2, WORKING, true, true);
        assert!(read, "出している間は作業中でも画面が動けば描き直す");
    }

    #[test]
    fn 画面が動いていなければ通常の画面を何度見ても描き直さない() {
        let cell = RelayCell::default();
        observe(&cell, 1_000, 7, AFTER_TURN, true, false);
        for tick in 1..=50 {
            let (verdict, read) = observe(&cell, 1_000 + tick * 1_000, 7, AFTER_TURN, true, false);
            assert!(!read);
            assert_eq!(verdict, Verdict::Unchanged);
        }
    }

    #[test]
    fn 取り下げると出ていたものがあったかを返す() {
        let cell = RelayCell::default();
        assert!(!cell.clear());
        observe(&cell, 1_000, 1, PERMISSION, true, false);
        observe(&cell, 1_000 + APPEAR_SETTLE_MS, 1, PERMISSION, true, false);
        assert!(cell.clear());
        assert!(!cell.clear());
    }

    const NEW_MODEL: &str =
        include_str!("../../../../../fixtures/v2.1.354/screens/select-model.txt");
    const NEW_EFFORT: &str =
        include_str!("../../../../../fixtures/v2.1.354/screens/select-effort.txt");
    const NEW_CONFIG: &str =
        include_str!("../../../../../fixtures/v2.1.354/screens/settings-config.txt");
    const NEW_MEMORY: &str = include_str!("../../../../../fixtures/v2.1.354/screens/memory.txt");
    const NEW_PERMISSIONS: &str =
        include_str!("../../../../../fixtures/v2.1.354/screens/permissions.txt");
    const NEW_RESUME: &str = include_str!("../../../../../fixtures/v2.1.354/screens/resume.txt");
    const NEW_TASKS: &str =
        include_str!("../../../../../fixtures/v2.1.354/screens/tasks-empty.txt");
    const NEW_THEME: &str = include_str!("../../../../../fixtures/v2.1.354/screens/theme.txt");

    #[test]
    fn 頭に三角の区切りが無い窓は頭の線の次から最後の行までを写す() {
        macro_rules! 写し {
            ($name:literal) => {
                include_str!(concat!("../../../../../fixtures/v2.1.358/screens/", $name))
            };
        }
        for (screen, head) in [
            (写し!("permission-bash-safety.txt"), "Bash command"),
            (写し!("permission-bash-short.txt"), "Bash command"),
            (写し!("permission-bash-subagent.txt"), "Bash command · from"),
            (写し!("permission-edit.txt"), "Edit file"),
            (写し!("permission-write.txt"), "Create file"),
            (写し!("permission-webfetch.txt"), "Fetch"),
            (写し!("trust-folder.txt"), "Trust this folder?"),
            (写し!("bypass-notice.txt"), "WARNING: Claude Code"),
            (写し!("teach-auto-mode.txt"), "Teach auto mode"),
        ] {
            let text = relay_text(screen).unwrap_or_else(|| panic!("{head} の窓が無い"));
            let first = text
                .lines()
                .find(|line| !line.trim().is_empty())
                .expect("中身がある");
            assert!(first.trim_start().starts_with(head), "{head}:\n{text}");
            assert!(text.contains('❯'), "{text}");
            assert!(
                !text
                    .lines()
                    .any(|line| !line.is_empty() && line.chars().all(|ch| ch == '─')),
                "{head}:\n{text}"
            );
        }
    }

    #[test]
    fn 窓の中の区切り線は頭にしない() {
        let rule = "─".repeat(60);
        let screen = |cursor: usize| {
            let options: Vec<String> = ["赤", "青", "話す"]
                .iter()
                .enumerate()
                .map(|(at, label)| {
                    let mark = if at == cursor { "❯" } else { " " };
                    format!("{mark} {}. {label}", at + 1)
                })
                .collect();
            format!(
                "前の出力\n{rule}\n ☐ 色\n色はどれ？\n{}\n{}\n{rule}\n{}\nEnter to select · Esc to cancel",
                options[0], options[1], options[2]
            )
        };
        for cursor in 0..3 {
            let text = relay_text(&screen(cursor)).expect("窓がある");
            assert!(text.starts_with(" ☐ 色"), "{cursor}:\n{text}");
        }
        let headless = screen(2)
            .split_once(&format!("{rule}\n"))
            .expect("分ける")
            .1
            .to_string();
        let text = relay_text(&headless).expect("窓がある");
        assert!(
            text.contains("1. 赤"),
            "頭の線が無ければ末尾を写す:\n{text}"
        );
    }

    #[test]
    fn 決定と切り替えのキーは行き先と一緒に読み断りに項目の文を混ぜない() {
        assert_eq!(
            parse_relay_key("decide@3:  ❯ 1. Yes "),
            Some(RelayPress::Pick(
                "1. Yes".to_string(),
                Some(3),
                Some(RelayThen::Enter)
            ))
        );
        assert_eq!(
            parse_relay_key("toggle@0:[ ] 赤"),
            Some(RelayPress::Pick(
                "[ ] 赤".to_string(),
                Some(0),
                Some(RelayThen::Space)
            ))
        );
        for broken in [
            "decide@:x",
            "decide@1:",
            "toggle@x:y",
            "decide:x",
            "toggle@1",
        ] {
            assert_eq!(parse_relay_key(broken), None, "{broken}");
        }
        assert_eq!(
            parse_relay_key("stop@3:● sleep 60  running"),
            Some(RelayPress::Pick(
                "● sleep 60  running".to_string(),
                Some(3),
                Some(RelayThen::Stop)
            ))
        );
        assert_eq!(key_name("decide@3:secret"), "decide");
        assert_eq!(key_name("stop@3:secret"), "stop");
        assert_eq!(key_name("session@3:secret"), "session");
        assert_eq!(key_name("toggle@3:secret"), "toggle");
    }

    #[test]
    fn 区切りの行の次から最後の行までがダイアログになる() {
        let cases = [
            (NEW_MODEL, "  Select model"),
            (NEW_EFFORT, "  Effort"),
            (NEW_CONFIG, "  Settings  Status   Config   Usage   Stats"),
            (NEW_MEMORY, "  Memory"),
            (
                NEW_PERMISSIONS,
                "  Permissions  Recently blocked   Allow   Ask   Deny   Auto mode   Workspace",
            ),
            (NEW_RESUME, "  Resume session (1 of 26)"),
            (NEW_TASKS, "  Background"),
            (NEW_THEME, "  Theme"),
        ];
        for (screen, title) in cases {
            let text = relay_text(screen).unwrap_or_else(|| panic!("{title} は中継する"));
            assert_eq!(text.split('\n').next(), Some(title), "{text}");
            assert!(!text.contains('▔'), "{text}");
            let whole: Vec<&str> = screen.lines().map(str::trim_end).collect();
            let rule = whole
                .iter()
                .rposition(|line| is_dialog_rule(line))
                .expect("区切りがある");
            assert_eq!(text, whole[rule + 1..].join("\n").trim_end(), "{title}");
        }
    }

    #[test]
    fn ダイアログは60行までで区切りが無い画面は末尾24行() {
        let body: String = (0..80).map(|n| format!("row {n}\n")).collect();
        let hint = "  esc to close";
        let long = relay_text(&format!("▔▔▔▔\n{body}{hint}")).expect("中継する");
        assert_eq!(long.split('\n').count(), DIALOG_MAX_LINES);
        assert!(long.ends_with(hint));
        let plain = relay_text(&format!("{body}{hint}")).expect("中継する");
        assert_eq!(plain.split('\n').count(), rewind::SCREEN_TAIL_LINES);
    }

    fn rendered(bytes: &str) -> ScreenFrame {
        frame_of(activity::render_parser(bytes.as_bytes(), 140, 60).screen())
    }

    #[test]
    fn 端末から読んだ画面は見本の文字と行の数がそろう() {
        for screen in [
            NEW_MODEL,
            NEW_EFFORT,
            NEW_CONFIG,
            NEW_MEMORY,
            NEW_PERMISSIONS,
            NEW_RESUME,
            NEW_TASKS,
            NEW_THEME,
        ] {
            let content =
                relay_content(&rendered(&screen.replace('\n', "\r\n"))).expect("中継する");
            assert_eq!(Some(content.text.clone()), relay_text(screen));
            let lines: Vec<&str> = content.text.split('\n').collect();
            assert_eq!(content.styled.len(), lines.len());
            for (spans, line) in content.styled.iter().zip(lines) {
                assert_eq!(span_text(spans), line);
                assert!(spans.iter().all(|span| !span.t.is_empty()));
            }
        }
    }

    #[test]
    fn 色と太さと反転を同じ飾りの続きごとに読み全角は二重に数えない() {
        let frame = rendered(concat!(
            "▔▔▔▔\r\n",
            "  \x1b[1;4m設定\x1b[0m  \x1b[7;38;5;12mConfig\x1b[0m \x1b[48;2;1;2;255;2;3m薄い\x1b[0m\r\n",
            "\x1b[44m    \x1b[0m\r\n",
            "  esc to close\x1b[41m   \x1b[0m",
        ));
        let content = relay_content(&frame).expect("中継する");
        assert_eq!(content.text, "  設定  Config 薄い\n\n  esc to close");
        let span = |t: &str| RelaySpan {
            t: t.to_string(),
            ..RelaySpan::default()
        };
        assert_eq!(
            content.styled[0],
            vec![
                span("  "),
                RelaySpan {
                    b: true,
                    u: true,
                    ..span("設定")
                },
                span("  "),
                RelaySpan {
                    v: true,
                    fg: Some("12".to_string()),
                    ..span("Config")
                },
                span(" "),
                RelaySpan {
                    bg: Some("#0102ff".to_string()),
                    d: true,
                    i: true,
                    ..span("薄い")
                },
            ]
        );
        assert_eq!(content.styled[1], Vec::new());
        assert_eq!(content.styled[2], vec![span("  esc to close")]);
    }

    #[test]
    fn 飾りだけが変わっても配り直し番号は増え続ける() {
        let cell = RelayCell::default();
        let observe = |now: Timestamp, mark: u64, screen: &str| {
            cell.observe(
                &Observation {
                    now,
                    mark,
                    allowed: true,
                    working: false,
                    appear_settle_ms: APPEAR_SETTLE_AFTER_COMMAND_MS,
                    disappear_settle_ms: DISAPPEAR_SETTLE_MS,
                },
                || rendered(screen),
            )
        };
        let first = "  \x1b[7mStatus\x1b[0m  Config\r\n  esc to close";
        let second = "  Status  \x1b[7mConfig\x1b[0m\r\n  esc to close";
        assert_eq!(observe(1_000, 1, first), Verdict::Unchanged);
        let Verdict::Changed(Some(before)) = observe(1_120, 1, first) else {
            panic!("指示の直後は120msで出す");
        };
        let Verdict::Changed(Some(after)) = observe(1_200, 2, second) else {
            panic!("飾りが変われば配り直す");
        };
        assert_eq!(after.text, before.text);
        assert_ne!(after.styled, before.styled);
        assert!(after.rev > before.rev);
        cell.clear();
        observe(2_000, 3, first);
        let Verdict::Changed(Some(again)) = observe(2_200, 3, first) else {
            panic!("また出る");
        };
        assert!(again.rev > after.rev);
    }

    #[test]
    fn pickは見えている行の並びから向きを決め同じ行や無い行を見分ける() {
        let text = relay_text(NEW_MODEL).expect("中継する");
        let lines: Vec<&str> = text.split('\n').collect();
        let row = |name: &str| {
            row_label(
                lines
                    .iter()
                    .find(|line| line.contains(name))
                    .expect("行がある"),
            )
        };
        assert_eq!(pick(&lines, row("5.  Haiku")), PickStep::Arrived);
        assert_eq!(pick(&lines, row("2.  Opus")), PickStep::Up);
        assert_eq!(pick(&lines, row("9.  Luna")), PickStep::Down);
        assert_eq!(pick(&lines, "11. Nothing"), PickStep::Missing);
        assert_eq!(pick(&lines, "auto-sync"), PickStep::Duplicated);

        let theme = relay_text(NEW_THEME).expect("中継する");
        let lines: Vec<&str> = theme.split('\n').collect();
        assert_eq!(pick(&lines, "✔ Dark mode"), PickStep::Arrived);
        assert_eq!(pick(&lines, "Auto (match terminal)"), PickStep::Up);
        assert_eq!(pick(&lines, "New custom theme…"), PickStep::Down);

        let resume = relay_text(NEW_RESUME).expect("中継する");
        let lines: Vec<&str> = resume.split('\n').collect();
        assert_eq!(pick(&lines, "入力欄の直し"), PickStep::Down);
        assert_eq!(pick(&["  one", "  two"], "two"), PickStep::NoCursor);
    }

    fn pick(lines: &[&str], label: &str) -> PickStep {
        plan_pick(lines, &PickTarget::new(label, "", None))
    }

    #[test]
    fn 同じ名前の行が2つあるときは同じ文の中の何番目かで相手を決める() {
        let shown = "  ❯ same\n    old\n    same\n    new";
        let lines: Vec<&str> = shown.split('\n').collect();
        let at = |line: Option<usize>| plan_pick(&lines, &PickTarget::new("same", shown, line));
        assert_eq!(at(None), PickStep::Duplicated);
        assert_eq!(at(Some(0)), PickStep::Arrived);
        assert_eq!(at(Some(2)), PickStep::Down);
        assert_eq!(
            at(Some(1)),
            PickStep::Duplicated,
            "行番号の行の文が合わない"
        );
        assert_eq!(at(Some(99)), PickStep::Duplicated);

        let second = PickTarget::new("same", shown, Some(2));
        let moved = ["    same", "    old", "  ❯ same", "    new"];
        assert_eq!(plan_pick(&moved, &second), PickStep::Arrived);
        let scrolled = ["    other", "  ❯ old", "    same", "    new"];
        assert_eq!(
            plan_pick(&scrolled, &second),
            PickStep::Duplicated,
            "同じ文の行の数が変わったら順番は当てにしない"
        );
        assert_eq!(
            plan_pick(&lines, &PickTarget::new("new", shown, Some(0))),
            PickStep::Down,
            "文が1つだけなら行番号がずれていても文で探す"
        );
    }

    #[test]
    fn いまの行の印が2つある画面では動かさない() {
        let memory = relay_text(MEMORY).expect("中継の対象");
        let lines: Vec<&str> = memory.split('\n').collect();
        for label in [
            "Project instructions                     Checked in at ./CLAUDE.md",
            "Auto-memory  on",
        ] {
            assert_eq!(pick(&lines, label), PickStep::Ambiguous, "{label}");
        }
        let echoed = ["❯ /model", "  ❯ one", "    two"];
        assert_eq!(pick(&echoed, "two"), PickStep::Down, "行頭の印は数えない");
    }

    #[test]
    fn いまの行の印が2つあっても色で見分けられれば灰色でない方から動かす() {
        let screen = |first: u16, second: u16| {
            format!(
                "\x1b[38;5;{first}m  ❯\x1b[39m Auto-memory  on\r\n\r\n\x1b[38;5;{second}m  ❯\x1b[39m User instructions\r\n    Project instructions\r\n\r\n  ↑/↓ to navigate · enter to confirm · esc to cancel"
            )
        };
        let step = |screen: String, label: &str| {
            let content = relay_content(&rendered(&screen)).expect("中継する");
            let lines = content.cursor_lines();
            let borrowed: Vec<&str> = lines.iter().map(String::as_str).collect();
            pick(&borrowed, label)
        };
        assert_eq!(
            step(screen(248, 153), "Project instructions"),
            PickStep::Down
        );
        assert_eq!(step(screen(248, 153), "Auto-memory  on"), PickStep::Up);
        assert_eq!(step(screen(153, 248), "Auto-memory  on"), PickStep::Arrived);
        assert_eq!(step(screen(153, 248), "User instructions"), PickStep::Down);
        assert_eq!(
            step(screen(248, 248), "Project instructions"),
            PickStep::Ambiguous
        );
    }

    #[test]
    fn 作業中の行が上に残っていても区切りの行で範囲が決まる選択画面は配る() {
        let picker = relay_text(SELECT_MODEL).expect("中継の対象");
        let mid_turn = format!("{WORKING}\n{}\n{picker}", "▔".repeat(40));
        assert!(activity::is_running(&mid_turn), "作業中の行がある");
        assert_eq!(relay_text(&mid_turn), Some(picker.clone()));

        let running_inside = format!("{}\n{picker}\n{WORKING}", "▔".repeat(40));
        assert_eq!(relay_text(&running_inside), None);
        let not_asking = format!("{WORKING}\n{}\n  ただの出力", "▔".repeat(40));
        assert_eq!(relay_text(&not_asking), None);
    }

    #[test]
    fn 選択画面を開く指示はスラッシュと英字で始まる1語だけ() {
        for yes in ["/model", "  /resume", "/plugin:skill args", "/model /tmp/x"] {
            assert!(opens_dialog(yes), "{yes}");
        }
        for no in [
            "/home/me/x を見て",
            "/",
            "/1",
            "// note",
            "model",
            "a /model",
            "",
        ] {
            assert!(!opens_dialog(no), "{no}");
        }
    }

    #[test]
    fn 消え始めた回数は消えかけと取り下げの両方で増える() {
        let cell = RelayCell::default();
        observe(&cell, 1_000, 1, PERMISSION, true, false);
        observe(&cell, 1_000 + APPEAR_SETTLE_MS, 1, PERMISSION, true, false);
        assert_eq!(cell.vanished(), 0);
        observe(&cell, 4_000, 2, AFTER_TURN, true, false);
        observe(&cell, 4_100, 2, AFTER_TURN, true, false);
        assert_eq!(cell.vanished(), 1);
        observe(&cell, 4_200, 3, PERMISSION, true, false);
        cell.clear();
        assert_eq!(cell.vanished(), 2);
        cell.clear();
        assert_eq!(cell.vanished(), 2);
    }
}
