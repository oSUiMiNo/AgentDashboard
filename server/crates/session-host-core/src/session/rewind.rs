use super::asking;
use protocol::{RewindAction, RewindOutcome, RewindTarget};
use std::time::Duration;

pub const SCREEN_TAIL_LINES: usize = 24;

const KEY_UP: &[u8] = b"\x1b[A";
const KEY_DOWN: &[u8] = b"\x1b[B";
const KEY_ENTER: &[u8] = b"\r";
const KEY_ESC: &[u8] = b"\x1b";
const KEY_CLEAR_LINE: &[u8] = b"\x15";
const KEY_CLEAR_AFTER: &[u8] = b"\x0b";
const PASTE_BEGIN: &[u8] = b"\x1b[200~";
const PASTE_END: &[u8] = b"\x1b[201~";
const OPEN_COMMAND: &[u8] = b"/rewind";

const MENU_TITLE: &str = "Rewind";
const MENU_LEAD: &str = "Restore the code and/or conversation to the point before";
const MENU_FOOTER: &str = "enter to continue";
const OPTIONS_LEAD: &str = "Restore to the point before you sent this message:";
const OPTIONS_FOOTER: &str = "enter to confirm";
const CURRENT_ROW: &str = "(current)";
const SUMMARIZING: &str = "Summarizing";
const MIN_PREFIX_CHARS: usize = 8;
const INPUT_CLEAR_PRESSES: usize = 200;
const INPUT_CLEAR_REDRAW: Duration = Duration::from_millis(400);

pub trait Terminal {
    fn screen(&self) -> String;
    fn columns(&self) -> u16;
    fn press(&self, bytes: &[u8]) -> anyhow::Result<()>;
    fn ended(&self) -> bool {
        false
    }
}

pub const OUTCOME_UNCONFIRMED: &str =
    "巻き戻しの結果を確かめられませんでした。ターミナルの画面を見てください";
const ERROR_LINE_LOOKBACK: usize = 6;
const ERROR_LINE_STARTS: [&str; 5] = ["Error", "API Error", "Failed", "✗", "⚠"];

#[derive(Debug, Clone, Copy)]
pub struct Timing {
    pub poll: Duration,
    pub busy_grace: Duration,
    pub paste_settle: Duration,
    pub menu_open: Duration,
    pub key_effect: Duration,
    pub restore_finish: Duration,
    pub summarize_finish: Duration,
    pub quiet_after: Duration,
    pub abort_step: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            poll: Duration::from_millis(80),
            busy_grace: Duration::from_secs(4),
            paste_settle: Duration::from_millis(60),
            menu_open: Duration::from_secs(6),
            key_effect: Duration::from_millis(2500),
            restore_finish: Duration::from_secs(15),
            summarize_finish: Duration::from_secs(150),
            quiet_after: Duration::from_millis(300),
            abort_step: Duration::from_millis(1500),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MenuRow {
    Message { text: String, status: String },
    Current,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Menu {
    pub rows: Vec<MenuRow>,
    pub selected: Option<usize>,
    pub hidden_above: usize,
    pub hidden_below: usize,
}

impl Menu {
    pub fn total(&self) -> usize {
        self.hidden_above + self.rows.len() + self.hidden_below
    }

    pub fn cursor_index(&self) -> Option<usize> {
        Some(self.hidden_above + self.selected?)
    }

    pub fn cursor_nth_from_latest(&self) -> Option<i64> {
        let selected = self.selected?;
        let position = (self.hidden_above + selected) as i64;
        Some(self.total() as i64 - 2 - position)
    }

    pub fn selected_text(&self) -> Option<&str> {
        match self.rows.get(self.selected?)? {
            MenuRow::Message { text, .. } => Some(text),
            MenuRow::Current => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Options {
    pub message_head: String,
    pub labels: Vec<String>,
    pub selected: Option<usize>,
}

fn clean_lines(screen: &str) -> Vec<&str> {
    screen.lines().map(str::trim_end).collect()
}

fn split_cursor(line: &str) -> (bool, &str) {
    let trimmed = line.trim_start();
    match trimmed.strip_prefix('❯') {
        Some(rest) => (true, rest.trim_start()),
        None => (false, trimmed),
    }
}

fn more_count(content: &str, arrow: char) -> Option<usize> {
    let rest = content.strip_prefix(arrow)?.trim_start();
    let digits_end = rest
        .find(|ch: char| !ch.is_ascii_digit())
        .unwrap_or(rest.len());
    if digits_end == 0 || rest[digits_end..].trim() != "more" {
        return None;
    }
    rest[..digits_end].parse().ok()
}

pub fn parse_menu(screen: &str) -> Option<Menu> {
    let lines = clean_lines(screen);
    let title = lines.iter().enumerate().rev().find_map(|(index, line)| {
        let is_title = line.trim() == MENU_TITLE;
        let lead_follows = lines
            .iter()
            .skip(index + 1)
            .take(4)
            .any(|next| next.trim().starts_with(MENU_LEAD));
        (is_title && lead_follows).then_some(index)
    })?;
    let lead = title
        + 1
        + lines[title + 1..]
            .iter()
            .position(|line| line.trim().starts_with(MENU_LEAD))?;
    let footer = lead
        + 1
        + lines[lead + 1..]
            .iter()
            .position(|line| line.contains(MENU_FOOTER))?;

    let mut rows = Vec::new();
    let mut selected = None;
    let mut hidden_above = 0;
    let mut hidden_below = 0;
    let mut block: Vec<&str> = Vec::new();
    let mut flush = |block: &mut Vec<&str>| {
        if block.is_empty() {
            return;
        }
        let (is_selected, first) = split_cursor(block[0]);
        let row = if first == CURRENT_ROW {
            MenuRow::Current
        } else {
            MenuRow::Message {
                text: first.to_string(),
                status: block[1..]
                    .iter()
                    .map(|line| line.trim())
                    .collect::<Vec<_>>()
                    .join(" "),
            }
        };
        if is_selected {
            selected = Some(rows.len());
        }
        rows.push(row);
        block.clear();
    };
    for line in &lines[lead + 1..footer] {
        let (_, content) = split_cursor(line);
        if line.trim().is_empty() {
            flush(&mut block);
        } else if let Some(count) = more_count(content, '↑') {
            flush(&mut block);
            hidden_above = count;
        } else if let Some(count) = more_count(content, '↓') {
            flush(&mut block);
            hidden_below = count;
        } else {
            block.push(line);
        }
    }
    flush(&mut block);
    if rows.is_empty() {
        return None;
    }
    Some(Menu {
        rows,
        selected,
        hidden_above,
        hidden_below,
    })
}

fn is_age_line(text: &str) -> bool {
    text.starts_with('(') && text.ends_with("ago)")
}

fn numbered_label(content: &str) -> Option<&str> {
    let digits_end = content.find(|ch: char| !ch.is_ascii_digit())?;
    if digits_end == 0 {
        return None;
    }
    content[digits_end..].strip_prefix(". ").map(str::trim)
}

pub fn parse_options(screen: &str) -> Option<Options> {
    let lines = clean_lines(screen);
    let lead = lines.iter().rposition(|line| line.trim() == OPTIONS_LEAD)?;
    let footer = lead
        + 1
        + lines[lead + 1..]
            .iter()
            .position(|line| line.contains(OPTIONS_FOOTER))?;

    let mut quoted: Vec<&str> = Vec::new();
    let mut labels = Vec::new();
    let mut selected = None;
    for line in &lines[lead + 1..footer] {
        let (is_selected, content) = split_cursor(line);
        if let Some(rest) = content.strip_prefix('│') {
            quoted.push(rest.trim());
        } else if let Some(label) = numbered_label(content) {
            if is_selected {
                selected = Some(labels.len());
            }
            labels.push(label.to_string());
        }
    }
    if labels.is_empty() {
        return None;
    }
    if quoted.last().is_some_and(|last| is_age_line(last)) {
        quoted.pop();
    }
    Some(Options {
        message_head: quoted.join(" "),
        labels,
        selected,
    })
}

pub fn rewind_ui_present(screen: &str) -> bool {
    clean_lines(screen).iter().any(|line| {
        let content = line.trim();
        content == OPTIONS_LEAD || content.starts_with(MENU_LEAD)
    })
}

fn summarizing(screen: &str) -> bool {
    clean_lines(screen)
        .iter()
        .any(|line| line.trim_start().starts_with("✻") && line.contains(SUMMARIZING))
}

fn collapse_spaces(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn heads_match(menu_text: &str, head: &str) -> bool {
    let menu_text = collapse_spaces(menu_text.trim_end_matches('…'));
    let head = collapse_spaces(head);
    if menu_text.is_empty() || head.is_empty() {
        return false;
    }
    let (shorter, longer) = if menu_text.chars().count() <= head.chars().count() {
        (&menu_text, &head)
    } else {
        (&head, &menu_text)
    };
    let required = MIN_PREFIX_CHARS.min(longer.chars().count());
    shorter.chars().count() >= required && longer.starts_with(shorter.as_str())
}

pub fn display_width(text: &str) -> usize {
    text.chars()
        .map(|ch| match ch as u32 {
            0x1100..=0x115F
            | 0x2E80..=0xA4CF
            | 0xAC00..=0xD7A3
            | 0xF900..=0xFAFF
            | 0xFE30..=0xFE4F
            | 0xFF00..=0xFF60
            | 0xFFE0..=0xFFE6
            | 0x20000..=0x3FFFD => 2,
            _ => 1,
        })
        .sum()
}

fn is_separator(line: &str) -> bool {
    let trimmed = line.trim();
    let total = trimmed.chars().count();
    total >= 10
        && trimmed.chars().filter(|&ch| ch == '─').count() * 10 >= total * 7
        && trimmed.starts_with('─')
        && trimmed.ends_with('─')
}

/// 会話の名前が載った、入力欄の上の線。名前が長いか端末が狭いと、線は右の端の1字しか残らない
fn is_named_rule(line: &str, below: &str) -> bool {
    line.trim_end().ends_with(" ─") && below.starts_with(['❯', '!'])
}

pub fn parse_input_box(screen: &str, columns: u16) -> Option<String> {
    let lines = clean_lines(screen);
    let (top, bottom) = input_box_bounds(&lines)?;
    let body = &lines[top + 1..bottom];
    let first = body.first()?;
    let (_, first_text) = split_cursor(first);
    let mut text = first_text.to_string();
    let mut previous_width = display_width(first);
    for line in &body[1..] {
        let continuation = line.strip_prefix("  ").unwrap_or(line);
        if continuation.trim().is_empty() {
            text.push('\n');
            previous_width = 0;
            continue;
        }
        let wrapped = previous_width + 3 >= columns as usize;
        if wrapped {
            let joins_words = text
                .chars()
                .last()
                .is_some_and(|ch| ch.is_ascii_alphanumeric())
                && continuation
                    .chars()
                    .next()
                    .is_some_and(|ch| ch.is_ascii_alphanumeric());
            if joins_words {
                text.push(' ');
            }
        } else {
            text.push('\n');
        }
        text.push_str(continuation.trim_end());
        previous_width = display_width(line);
    }
    let text = text.trim().to_string();
    (!text.is_empty()).then_some(text)
}

fn input_box_bounds(lines: &[&str]) -> Option<(usize, usize)> {
    let bottom = lines.iter().rposition(|line| is_separator(line))?;
    let top = (0..bottom)
        .rev()
        .find(|&at| is_separator(lines[at]) || is_named_rule(lines[at], lines[at + 1]))?;
    Some((top, bottom))
}

pub fn plain_input_visible(screen: &str) -> bool {
    let lines = clean_lines(screen);
    let Some((top, bottom)) = input_box_bounds(&lines) else {
        return false;
    };
    lines[top + 1..bottom]
        .first()
        .is_some_and(|first| split_cursor(first).0)
}

pub fn input_box_is_live(screen: &str) -> bool {
    let lines = clean_lines(screen);
    input_box_bounds(&lines).is_some_and(|(top, bottom)| {
        let body = &lines[top + 1..bottom];
        body.first().is_some_and(|first| {
            first.starts_with('!')
                || first.strip_prefix('❯').is_some_and(|typed| {
                    !is_choice_list(typed.trim_start(), &body[1..])
                        || !super::asking::hint_below_input_box(screen)
                })
        })
    })
}

fn is_choice_list(first: &str, rest: &[&str]) -> bool {
    let Some(next) = list_number(first).map(|number| number.saturating_add(1)) else {
        return false;
    };
    rest.iter()
        .any(|line| list_number(line.trim_start()) == Some(next))
}

fn list_number(content: &str) -> Option<u32> {
    numbered_label(content)?;
    content.split_once('.')?.0.parse().ok()
}

pub fn error_line(screen: &str) -> Option<String> {
    let lines = clean_lines(screen);
    let end = input_box_bounds(&lines).map_or(lines.len(), |(top, _)| top);
    lines[..end]
        .iter()
        .rev()
        .filter(|line| !line.trim().is_empty())
        .take(ERROR_LINE_LOOKBACK)
        .find_map(|line| {
            let content = line.trim().trim_start_matches('⎿').trim_start();
            ERROR_LINE_STARTS
                .iter()
                .any(|start| content.starts_with(start))
                .then(|| content.to_string())
        })
}

pub fn screen_tail(screen: &str) -> String {
    let lines = clean_lines(screen);
    let end = lines
        .iter()
        .rposition(|line| !line.is_empty())
        .map_or(0, |index| index + 1);
    let start = end.saturating_sub(SCREEN_TAIL_LINES);
    lines[start..end].join("\n")
}

fn only_busy(screen: &str) -> bool {
    super::activity::is_running(screen) && !rewind_ui_present(screen) && !asking::is_asking(screen)
}

pub fn refusal_for_screen(screen: &str) -> Option<&'static str> {
    if rewind_ui_present(screen) {
        return Some("巻き戻しの画面がすでに開いています。ターミナルで閉じてからもう一度どうぞ");
    }
    if asking::is_asking(screen) {
        return Some(
            "選択のダイアログが出ているので、巻き戻しは始められません。先にそのダイアログへ答えてください",
        );
    }
    if super::activity::is_running(screen) {
        return Some("Claude が作業中なので、巻き戻しは始められません。終わってからもう一度どうぞ");
    }
    None
}

pub fn success_message(action: RewindAction) -> String {
    match action {
        RewindAction::RestoreBoth => "会話とコードを、その発言の前の状態へ巻き戻しました",
        RewindAction::RestoreConversation => "会話を、その発言の前の状態へ巻き戻しました",
        RewindAction::RestoreCode => {
            "コードを、その発言の前の状態へ戻しました（会話はそのままです）"
        }
        RewindAction::SummarizeFrom => "その発言以降の会話を要約しました",
        RewindAction::SummarizeUpTo => "その発言より前の会話を要約しました",
    }
    .to_string()
}

fn stopped(message: impl Into<String>, screen: Option<&str>) -> RewindOutcome {
    RewindOutcome {
        ok: false,
        message: message.into(),
        restored_text: None,
        stopped_screen: screen.map(screen_tail),
    }
}

fn refused(message: impl Into<String>) -> RewindOutcome {
    stopped(message, None)
}

async fn wait_screen<T: Terminal, R>(
    terminal: &T,
    timeout: Duration,
    poll: Duration,
    mut found: impl FnMut(&str) -> Option<R>,
) -> Result<R, String> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let screen = terminal.screen();
        if let Some(result) = found(&screen) {
            return Ok(result);
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(screen);
        }
        tokio::time::sleep(poll).await;
    }
}

async fn abort<T: Terminal>(terminal: &T, timing: &Timing) -> Option<String> {
    for _ in 0..3 {
        let screen = terminal.screen();
        if !rewind_ui_present(&screen) {
            break;
        }
        if terminal.press(KEY_ESC).is_err() {
            break;
        }
        let moved = wait_screen(terminal, timing.abort_step, timing.poll, |next| {
            (next != screen).then_some(())
        })
        .await
        .is_ok();
        if moved {
            tokio::time::sleep(timing.paste_settle).await;
        }
    }
    let screen = terminal.screen();
    if rewind_ui_present(&screen) {
        return Some(screen);
    }
    let leftover = parse_input_box(&screen, terminal.columns());
    if leftover.as_deref() == Some("/rewind") && terminal.press(KEY_CLEAR_LINE).is_err() {
        return Some(screen);
    }
    None
}

async fn finish_aborted<T: Terminal>(
    terminal: &T,
    timing: &Timing,
    message: impl Into<String>,
    screen_at_stop: Option<&str>,
) -> RewindOutcome {
    let message = message.into();
    let still_open = abort(terminal, timing).await;
    let shown = still_open.as_deref().or(screen_at_stop);
    if still_open.is_some() {
        stopped(
            format!(
                "{message}。巻き戻しの画面を閉じられなかったので、ターミナルで確かめてください"
            ),
            shown,
        )
    } else {
        stopped(message, shown)
    }
}

/// 入力欄に残っている文を消し切る。
///
/// claude の入力欄は、`Ctrl+U` を1回押すごとに画面の1行を消し、**行の頭では手前の改行を消す**。
/// 改行のある文は1行につき2回要るので、行の数だけ押すと先頭が残り、次に送る文の前へ付く。
/// 押した回数ではなく、画面の入力欄が1行になるまで、中身が変わる間は押し続ける。`Ctrl+U` で
/// 縮まないのはカーソルが途中の行に居るときで、後ろは `Ctrl+K` で消す。1行になった後も、
/// カーソルが行の途中でありうるので、後ろと前を必ず両方消す。
pub async fn leave_one_input_row<T: Terminal>(
    terminal: &T,
    step: Duration,
) -> anyhow::Result<bool> {
    let mut presses = 0;
    let mut rows = input_box_rows(&terminal.screen());
    for key in [KEY_CLEAR_LINE, KEY_CLEAR_AFTER] {
        let mut unchanged_since = tokio::time::Instant::now();
        while rows.len() > 1 && presses < INPUT_CLEAR_PRESSES {
            terminal.press(key)?;
            presses += 1;
            tokio::time::sleep(step).await;
            let now = input_box_rows(&terminal.screen());
            if now != rows {
                rows = now;
                unchanged_since = tokio::time::Instant::now();
            } else if unchanged_since.elapsed() >= INPUT_CLEAR_REDRAW {
                break;
            }
        }
    }
    if rows.len() > 1 {
        return Ok(false);
    }
    for key in [KEY_CLEAR_AFTER, KEY_CLEAR_LINE] {
        terminal.press(key)?;
        tokio::time::sleep(step).await;
    }
    Ok(true)
}

pub fn image_marks_in_input_box(screen: &str) -> usize {
    super::input::count_image_marks(&input_box_rows(screen).concat())
}

fn input_box_rows(screen: &str) -> Vec<String> {
    let lines = clean_lines(screen);
    input_box_bounds(&lines).map_or_else(Vec::new, |(top, bottom)| {
        lines[top + 1..bottom]
            .iter()
            .map(|line| line.to_string())
            .collect()
    })
}

async fn clear_input_rows<T: Terminal>(terminal: &T, timing: &Timing) -> Result<(), String> {
    match leave_one_input_row(terminal, timing.paste_settle).await {
        Ok(true) => Ok(()),
        Ok(false) => Err(
            "入力欄に残っていた文を消せませんでした。ターミナルで入力欄を空にしてから、もう一度どうぞ"
                .to_string(),
        ),
        Err(err) => Err(format!("端末へ書き込めませんでした: {err:#}")),
    }
}

async fn open_menu<T: Terminal>(terminal: &T, timing: &Timing) -> Result<Menu, String> {
    clear_input_rows(terminal, timing).await?;
    let mut typed = Vec::new();
    typed.extend_from_slice(PASTE_BEGIN);
    typed.extend_from_slice(OPEN_COMMAND);
    typed.extend_from_slice(PASTE_END);
    terminal
        .press(&typed)
        .map_err(|err| format!("端末へ書き込めませんでした: {err:#}"))?;
    tokio::time::sleep(timing.paste_settle).await;
    let columns = terminal.columns();
    wait_screen(terminal, timing.key_effect, timing.poll, |screen| {
        (parse_input_box(screen, columns).as_deref() == Some("/rewind")).then_some(())
    })
    .await
    .map_err(|_| {
        "入力欄に別の文字が残っていて /rewind だけにできなかったので、始めませんでした。入力欄を確かめてください"
            .to_string()
    })?;
    terminal
        .press(KEY_ENTER)
        .map_err(|err| format!("端末へ書き込めませんでした: {err:#}"))?;
    wait_screen(terminal, timing.menu_open, timing.poll, |screen| {
        parse_menu(screen).filter(|menu| menu.selected.is_some())
    })
    .await
    .map_err(|_| "/rewind の発言の一覧が開きませんでした".to_string())
}

async fn move_to_target<T: Terminal>(
    terminal: &T,
    timing: &Timing,
    mut menu: Menu,
    wanted_nth: i64,
) -> Result<Menu, String> {
    let limit = menu.total() * 2 + 4;
    for _ in 0..limit {
        let Some(current) = menu.cursor_nth_from_latest() else {
            return Err("カーソルの位置を読み取れませんでした".to_string());
        };
        if current == wanted_nth {
            return Ok(menu);
        }
        let key = if current < wanted_nth {
            KEY_UP
        } else {
            KEY_DOWN
        };
        let before = (menu.cursor_nth_from_latest(), menu.total());
        terminal
            .press(key)
            .map_err(|err| format!("端末へ書き込めませんでした: {err:#}"))?;
        menu = wait_screen(terminal, timing.key_effect, timing.poll, |screen| {
            parse_menu(screen)
                .filter(|next| next.selected.is_some())
                .filter(|next| (next.cursor_nth_from_latest(), next.total()) != before)
        })
        .await
        .map_err(|_| "カーソルが動きませんでした".to_string())?;
    }
    Err("目的の発言までカーソルを動かせませんでした".to_string())
}

async fn walk_to_text<T: Terminal>(
    terminal: &T,
    timing: &Timing,
    mut menu: Menu,
    head: &str,
    same_text_after: u32,
) -> Result<Menu, String> {
    let limit = menu.total() + 4;
    let mut passed = 0u32;
    for _ in 0..limit {
        if menu
            .selected_text()
            .is_some_and(|text| heads_match(text, head))
        {
            if passed == same_text_after {
                return Ok(menu);
            }
            passed += 1;
        }
        let Some(index) = menu.cursor_index() else {
            return Err("カーソルの位置を読み取れませんでした".to_string());
        };
        if index == 0 {
            return Err(format!(
                "一覧に、指定した発言（同じ本文の {} 個目）が見つかりませんでした",
                same_text_after + 1
            ));
        }
        terminal
            .press(KEY_UP)
            .map_err(|err| format!("端末へ書き込めませんでした: {err:#}"))?;
        menu = wait_screen(terminal, timing.key_effect, timing.poll, |screen| {
            parse_menu(screen)
                .filter(|next| next.selected.is_some())
                .filter(|next| next.cursor_index() == Some(index - 1))
        })
        .await
        .map_err(|_| "カーソルが動きませんでした".to_string())?;
    }
    Err("目的の発言までカーソルを動かせませんでした".to_string())
}

async fn choose_option<T: Terminal>(
    terminal: &T,
    timing: &Timing,
    mut options: Options,
    wanted_label: &str,
) -> Result<(), String> {
    let index = options
        .labels
        .iter()
        .position(|label| label == wanted_label)
        .ok_or_else(|| format!("選択肢「{wanted_label}」が画面にありません"))?;
    for _ in 0..options.labels.len() + 2 {
        let Some(selected) = options.selected else {
            return Err("選択肢のカーソルを読み取れませんでした".to_string());
        };
        if selected == index {
            return Ok(());
        }
        let key = if selected < index { KEY_DOWN } else { KEY_UP };
        terminal.press(key).map_err(|err| format!("{err:#}"))?;
        let before = options.selected;
        options = wait_screen(terminal, timing.key_effect, timing.poll, |screen| {
            parse_options(screen).filter(|next| next.selected.is_some() && next.selected != before)
        })
        .await
        .map_err(|_| "選択肢のカーソルが動きませんでした".to_string())?;
    }
    Err("選択肢までカーソルを動かせませんでした".to_string())
}

pub async fn run<T: Terminal>(
    terminal: &T,
    target: &RewindTarget,
    action: RewindAction,
    timing: &Timing,
) -> RewindOutcome {
    let mut screen = terminal.screen();
    if only_busy(&screen)
        && let Ok(settled) = wait_screen(terminal, timing.busy_grace, timing.poll, |next| {
            (!only_busy(next)).then(|| next.to_string())
        })
        .await
    {
        screen = settled;
    }
    if let Some(reason) = refusal_for_screen(&screen) {
        return refused(reason);
    }

    let menu = match open_menu(terminal, timing).await {
        Ok(menu) => menu,
        Err(message) => {
            let shown = terminal.screen();
            return finish_aborted(terminal, timing, message, Some(&shown)).await;
        }
    };
    let found = match target.same_text_after {
        Some(same_text_after) => {
            walk_to_text(terminal, timing, menu, &target.text_head, same_text_after).await
        }
        None => {
            let wanted_nth = i64::from(target.nth_from_latest);
            if wanted_nth > menu.total() as i64 - 2 {
                return finish_aborted(
                    terminal,
                    timing,
                    format!(
                        "指定した発言（最新から数えて{}番目）が一覧にありません（一覧には{}件です）",
                        target.nth_from_latest,
                        menu.total().saturating_sub(1)
                    ),
                    None,
                )
                .await;
            }
            move_to_target(terminal, timing, menu, wanted_nth).await
        }
    };
    let menu = match found {
        Ok(menu) => menu,
        Err(message) => {
            let shown = terminal.screen();
            return finish_aborted(terminal, timing, message, Some(&shown)).await;
        }
    };
    let row_matches = menu
        .selected_text()
        .is_some_and(|text| heads_match(text, &target.text_head));
    if !row_matches {
        let shown = terminal.screen();
        return finish_aborted(
            terminal,
            timing,
            "一覧の発言が、指定した発言の本文と一致しませんでした。別の発言を巻き戻さないよう止めました",
            Some(&shown),
        )
        .await;
    }

    if let Err(err) = terminal.press(KEY_ENTER) {
        return finish_aborted(
            terminal,
            timing,
            format!("端末へ書き込めませんでした: {err:#}"),
            None,
        )
        .await;
    }
    let options = match wait_screen(terminal, timing.key_effect, timing.poll, |screen| {
        parse_options(screen).filter(|options| options.selected.is_some())
    })
    .await
    {
        Ok(options) => options,
        Err(shown) => {
            return finish_aborted(
                terminal,
                timing,
                "選択肢の画面が開きませんでした",
                Some(&shown),
            )
            .await;
        }
    };
    if !heads_match(&options.message_head, &target.text_head) {
        let shown = terminal.screen();
        return finish_aborted(
            terminal,
            timing,
            "選択肢の画面の発言が、指定した発言の本文と一致しませんでした。別の発言を巻き戻さないよう止めました",
            Some(&shown),
        )
        .await;
    }
    if !options
        .labels
        .iter()
        .any(|label| label == action.tui_label())
    {
        let message = if action.touches_code() {
            "その発言では、コードを戻す選択肢を Claude Code が出していません。後にファイルの編集が無いか、作業の途中に読まれた発言です"
        } else {
            "その発言ではこの操作を選べません"
        };
        let shown = terminal.screen();
        return finish_aborted(terminal, timing, message, Some(&shown)).await;
    }
    if let Err(message) = choose_option(terminal, timing, options, action.tui_label()).await {
        let shown = terminal.screen();
        return finish_aborted(terminal, timing, message, Some(&shown)).await;
    }

    if let Err(err) = terminal.press(KEY_ENTER) {
        return finish_aborted(
            terminal,
            timing,
            format!("端末へ書き込めませんでした: {err:#}"),
            None,
        )
        .await;
    }
    finish(terminal, timing, action, &screen).await
}

async fn finish<T: Terminal>(
    terminal: &T,
    timing: &Timing,
    action: RewindAction,
    before: &str,
) -> RewindOutcome {
    let summarizes = matches!(
        action,
        RewindAction::SummarizeFrom | RewindAction::SummarizeUpTo
    );
    let limit = if summarizes {
        timing.summarize_finish
    } else {
        timing.restore_finish
    };
    let deadline = tokio::time::Instant::now() + limit;
    let mut quiet_since: Option<tokio::time::Instant> = None;
    loop {
        let screen = terminal.screen();
        if terminal.ended() {
            return stopped(
                format!("{OUTCOME_UNCONFIRMED}（ターミナルが終了しました）"),
                Some(&screen),
            );
        }
        let settled = !rewind_ui_present(&screen) && !summarizing(&screen);
        let mut settled_without_input = false;
        if settled {
            let since = *quiet_since.get_or_insert_with(tokio::time::Instant::now);
            if since.elapsed() >= timing.quiet_after {
                let fresh_error =
                    error_line(&screen).filter(|line| !before.contains(line.as_str()));
                if plain_input_visible(&screen) {
                    let restored_text = parse_input_box(&screen, terminal.columns());
                    let message = match fresh_error {
                        Some(line) => format!(
                            "{}。ただし直後の画面に「{line}」と出ています。ターミナルで確かめてください",
                            success_message(action)
                        ),
                        None => success_message(action),
                    };
                    return RewindOutcome {
                        ok: true,
                        message,
                        restored_text,
                        stopped_screen: None,
                    };
                }
                if let Some(line) = fresh_error {
                    return stopped(format!("{OUTCOME_UNCONFIRMED}（{line}）"), Some(&screen));
                }
                settled_without_input = true;
            }
        } else {
            quiet_since = None;
        }
        if tokio::time::Instant::now() >= deadline {
            if settled_without_input {
                return stopped(OUTCOME_UNCONFIRMED, Some(&screen));
            }
            return stopped(
                "確定のキーを送りましたが、巻き戻しが終わったことを画面で確かめられませんでした。ターミナルで確かめてください",
                Some(&screen),
            );
        }
        tokio::time::sleep(timing.poll).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    const MENU_TOP: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-menu-top-current.txt");
    const MENU_ONE_UP: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-menu-one-up.txt");
    const MENU_MIDDLE: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-menu-middle.txt");
    const MENU_SHORT: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-menu-short.txt");
    const OPTIONS_EDIT: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-options-edit.txt");
    const OPTIONS_NO_EDIT: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-options-noedit.txt");
    const RESTORED: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-restored-in-input.txt");
    const SUMMARIZING_SCREEN: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-summarizing.txt");
    const SUMMARIZED: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-summarized.txt");
    const IDLE_EMPTY: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-idle-empty-input.txt");
    const WORKING: &str = include_str!("../../../../../fixtures/v2.1.232/screens/working.txt");
    const PERMISSION: &str =
        include_str!("../../../../../fixtures/v2.1.232/screens/permission.txt");

    #[test]
    fn 一覧の先頭は現在の行にカーソルがあり最新から数えて負になる() {
        let menu = parse_menu(MENU_TOP).expect("一覧が読めること");
        assert_eq!(menu.rows.len(), 10);
        assert_eq!(menu.selected, Some(9));
        assert_eq!(menu.hidden_above, 13);
        assert_eq!(menu.hidden_below, 0);
        assert_eq!(menu.total(), 23);
        assert_eq!(menu.cursor_nth_from_latest(), Some(-1));
        assert_eq!(menu.rows[9], MenuRow::Current);
    }

    #[test]
    fn 一覧の位置は隠れている件数を足して最新から数える() {
        struct Case {
            name: &'static str,
            screen: &'static str,
            nth: i64,
            total: usize,
            selected_head: Option<&'static str>,
        }
        let cases = [
            Case {
                name: "1つ上がると最新の発言",
                screen: MENU_ONE_UP,
                nth: 0,
                total: 23,
                selected_head: Some("キューC"),
            },
            Case {
                name: "上下に隠れ件数がある途中の位置",
                screen: MENU_MIDDLE,
                nth: 8,
                total: 23,
                selected_head: Some("hello.txt の末尾に"),
            },
            Case {
                name: "隠れ件数が無い短い一覧",
                screen: MENU_SHORT,
                nth: -1,
                total: 4,
                selected_head: None,
            },
        ];
        for case in cases {
            let menu = parse_menu(case.screen).unwrap_or_else(|| panic!("{}：読めない", case.name));
            assert_eq!(
                menu.cursor_nth_from_latest(),
                Some(case.nth),
                "{}",
                case.name
            );
            assert_eq!(menu.total(), case.total, "{}", case.name);
            match case.selected_head {
                Some(head) => assert!(
                    menu.selected_text()
                        .is_some_and(|text| text.starts_with(head)),
                    "{}：{:?}",
                    case.name,
                    menu.selected_text()
                ),
                None => assert_eq!(menu.selected_text(), None, "{}", case.name),
            }
        }
    }

    #[test]
    fn 一覧の各行は本文と状態の行の組になる() {
        let menu = parse_menu(MENU_MIDDLE).expect("一覧が読めること");
        let statuses: Vec<_> = menu
            .rows
            .iter()
            .filter_map(|row| match row {
                MenuRow::Message { status, .. } => Some(status.as_str()),
                MenuRow::Current => None,
            })
            .collect();
        assert_eq!(statuses.len(), 9);
        assert!(statuses.contains(&"2 files changed +12 -1"), "{statuses:?}");
        assert!(statuses.contains(&"Code changes unknown"), "{statuses:?}");
        assert!(statuses.contains(&"hello.txt +1 -1"), "{statuses:?}");
        assert!(statuses.contains(&"No code changes"), "{statuses:?}");
    }

    #[test]
    fn 一覧でない画面は読まない() {
        for (name, screen) in [
            ("選択肢の画面", OPTIONS_EDIT),
            ("入力待ち", IDLE_EMPTY),
            ("作業中", WORKING),
            ("権限確認", PERMISSION),
            ("空", ""),
        ] {
            assert_eq!(parse_menu(screen), None, "{name}");
        }
    }

    #[test]
    fn 選択肢の画面は文言で読む() {
        let edit = parse_options(OPTIONS_EDIT).expect("読めること");
        assert_eq!(
            edit.labels,
            [
                "Restore code and conversation",
                "Restore conversation",
                "Restore code",
                "Summarize from here",
                "Summarize up to here",
                "Never mind"
            ]
        );
        assert_eq!(edit.selected, Some(0));
        assert!(
            edit.message_head.starts_with("hello.txt の末尾に"),
            "{edit:?}"
        );
        assert!(!edit.message_head.contains("ago"), "{edit:?}");

        let plain = parse_options(OPTIONS_NO_EDIT).expect("読めること");
        assert_eq!(
            plain.labels,
            [
                "Restore conversation",
                "Summarize from here",
                "Summarize up to here",
                "Never mind"
            ]
        );
        assert_eq!(plain.message_head, "こんにちは、とだけ答えて");
        for action in [RewindAction::RestoreBoth, RewindAction::RestoreCode] {
            assert!(
                !plain.labels.iter().any(|label| label == action.tui_label()),
                "編集の無い発言にコードを戻す選択肢は出ない"
            );
        }
    }

    #[test]
    fn 選択肢でない画面は読まない() {
        for (name, screen) in [
            ("一覧", MENU_TOP),
            ("入力待ち", IDLE_EMPTY),
            ("権限確認", PERMISSION),
        ] {
            assert_eq!(parse_options(screen), None, "{name}");
        }
    }

    #[test]
    fn 巻き戻しの画面が出ているかを見分ける() {
        for (name, screen, expected) in [
            ("一覧", MENU_TOP, true),
            ("選択肢", OPTIONS_EDIT, true),
            ("要約の最中", SUMMARIZING_SCREEN, true),
            ("入力待ち", IDLE_EMPTY, false),
            ("巻き戻した直後", RESTORED, false),
            ("要約が終わった後", SUMMARIZED, false),
            ("作業中", WORKING, false),
        ] {
            assert_eq!(rewind_ui_present(screen), expected, "{name}");
        }
    }

    #[test]
    fn 戻った本文は入力欄の枠から読む() {
        struct Case {
            name: &'static str,
            screen: &'static str,
            expected: Option<&'static str>,
        }
        let cases = [
            Case {
                name: "巻き戻した直後",
                screen: RESTORED,
                expected: Some(
                    "hello.txt の末尾に「!」を足す小さな作業の計画を立てて、ExitPlanMode で承認を求めて。",
                ),
            },
            Case {
                name: "要約の後も本文が入力欄に戻る",
                screen: SUMMARIZED,
                expected: Some("こんにちは、とだけ答えて"),
            },
            Case {
                name: "入力欄が空なら何も戻っていない",
                screen: IDLE_EMPTY,
                expected: None,
            },
            Case {
                name: "枠の無い画面",
                screen: MENU_TOP,
                expected: None,
            },
        ];
        for case in cases {
            assert_eq!(
                parse_input_box(case.screen, 120).as_deref(),
                case.expected,
                "{}",
                case.name
            );
        }
    }

    #[test]
    fn 折り返された入力欄の本文はつなぎ直す() {
        let wide = "あ".repeat(55);
        let screen = format!(
            "──────────────────────────────────────────────────────────────── name ─\n❯ {wide}\n  つづき\n──────────────────────────────────────────────────────────────────────────\n"
        );
        assert_eq!(
            parse_input_box(&screen, 112).as_deref(),
            Some(format!("{wide}つづき").as_str()),
            "折り返しは改行を入れずにつなぐ"
        );
        let screen =
            "────────────────────── name ─\n❯ 1行目\n  2行目\n────────────────────────────\n";
        assert_eq!(
            parse_input_box(screen, 120).as_deref(),
            Some("1行目\n2行目"),
            "短い行の後の改行は本物の改行"
        );
    }

    #[test]
    fn 入力欄の高さは_折り返した行も_改行の後の空の行も数える() {
        let bar = "─".repeat(40);
        let wrapped = format!("{bar}\n❯ あいう\n  えおか\n  きくけ\n{bar}\n  ⏵⏵ bypass\n");
        assert_eq!(input_box_rows(&wrapped).len(), 3);
        let one = format!("{bar}\n❯ あいう\n{bar}\n");
        assert_eq!(input_box_rows(&one).len(), 1);
        let after_newline = format!("{bar}\n❯ あいう\n\n{bar}\n");
        assert_eq!(input_box_rows(&after_newline).len(), 2);
        let empty = format!("{bar}\n❯\n{bar}\n");
        assert_eq!(input_box_rows(&empty).len(), 1);
        assert_eq!(input_box_rows("入力欄の枠が無い画面\n").len(), 0);
    }

    struct Editor {
        text: Mutex<(String, usize)>,
        columns: usize,
    }

    impl Editor {
        fn new(text: &str, cursor: usize) -> Self {
            Self {
                text: Mutex::new((text.to_string(), cursor)),
                columns: 40,
            }
        }

        fn text(&self) -> String {
            self.text.lock().unwrap().0.clone()
        }
    }

    impl Terminal for Editor {
        fn screen(&self) -> String {
            let bar = "─".repeat(self.columns);
            let text = self.text();
            let mut rows = Vec::new();
            for line in text.split('\n') {
                let chars: Vec<char> = line.chars().collect();
                if chars.is_empty() {
                    rows.push(String::new());
                }
                for part in chars.chunks(self.columns - 4) {
                    rows.push(part.iter().collect());
                }
            }
            let body: Vec<String> = rows
                .iter()
                .enumerate()
                .map(|(at, row)| format!("{} {row}", if at == 0 { "❯" } else { " " }))
                .collect();
            format!("{bar}\n{}\n{bar}\n  ⏵⏵ bypass\n", body.join("\n"))
        }

        fn columns(&self) -> u16 {
            self.columns as u16
        }

        fn press(&self, bytes: &[u8]) -> anyhow::Result<()> {
            let mut held = self.text.lock().unwrap();
            let (text, cursor) = &mut *held;
            if bytes == KEY_CLEAR_LINE {
                let line = text[..*cursor].rfind('\n').map_or(0, |at| at + 1);
                let from = if line == *cursor {
                    line.saturating_sub(1)
                } else {
                    line
                };
                text.replace_range(from..*cursor, "");
                *cursor = from;
            } else if bytes == KEY_CLEAR_AFTER {
                let end = text[*cursor..]
                    .find('\n')
                    .map_or(text.len(), |at| *cursor + at);
                let to = if end == *cursor {
                    (end + 1).min(text.len())
                } else {
                    end
                };
                text.replace_range(*cursor..to, "");
            }
            Ok(())
        }
    }

    #[tokio::test]
    async fn 改行のある文が残っていても_最後の1行まで消す() {
        for text in [
            "1行目\n2行目",
            "1行目\n",
            "a\nb\nc\nd\ne",
            "a\n\n\nb",
            &format!("短い\n{}", "x".repeat(100)),
        ] {
            let editor = Editor::new(text, text.len());
            assert!(
                leave_one_input_row(&editor, Duration::from_millis(1))
                    .await
                    .unwrap()
            );
            assert_eq!(editor.text(), "", "{text:?} が残っている");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn カーソルが途中の行に居ても_前と後ろの行を消す() {
        let editor = Editor::new("AAA\nBBB\nCCC", 5);
        assert!(
            leave_one_input_row(&editor, Duration::from_millis(30))
                .await
                .unwrap()
        );
        assert_eq!(editor.text(), "");
    }

    #[tokio::test(start_paused = true)]
    async fn カーソルが行の頭や途中に居て1行に縮んでも_残らず消す() {
        for (text, cursor) in [("AAA\nBBB", 4), ("AAABBB", 3), ("1行だけ", 0)] {
            let editor = Editor::new(text, cursor);
            assert!(
                leave_one_input_row(&editor, Duration::from_millis(30))
                    .await
                    .unwrap()
            );
            assert_eq!(editor.text(), "", "{text:?} が残っている");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn 消しても中身が変わらなければ_消せなかったと返して巻き戻しも止める() {
        struct Stuck;
        impl Terminal for Stuck {
            fn screen(&self) -> String {
                Editor::new("消えない\n文", 0).screen()
            }
            fn columns(&self) -> u16 {
                40
            }
            fn press(&self, _: &[u8]) -> anyhow::Result<()> {
                Ok(())
            }
        }
        assert!(
            !leave_one_input_row(&Stuck, Duration::from_millis(30))
                .await
                .unwrap()
        );
        assert!(
            clear_input_rows(&Stuck, &Timing::default()).await.is_err(),
            "消し残したまま /rewind を打たない"
        );
    }

    #[test]
    fn 会話に長い名前が付いて上の線が隠れても_入力欄と読む() {
        for name in ["input-named-100", "input-named-60", "input-named-30"] {
            let screen = std::fs::read_to_string(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join(format!("../../../fixtures/v2.1.358/screens/{name}.txt")),
            )
            .expect("画面の見本を読めること");
            assert!(input_box_is_live(&screen), "{name}");
            assert_eq!(parse_input_box(&screen, 100), None, "{name}");
            let typed = screen.replace("\n❯\u{a0}\n", "\n❯\u{a0}下書きの文\n");
            assert_eq!(
                parse_input_box(&typed, 100).as_deref(),
                Some("下書きの文"),
                "{name}"
            );
        }
    }

    #[test]
    fn 番号で始まる文は入力欄と読み_下に操作の案内がある連番は一覧と読む() {
        let bar = "─".repeat(40);
        for (body, footer, expected) in [
            ("❯ 1. この部分を直して", "  ? for shortcuts", true),
            (
                "❯ 1. 手順を書いて\n  2. 試験も書いて",
                "  ? for shortcuts",
                true,
            ),
            ("❯ 1. Yes\n  2. No", "  Esc to cancel", false),
            ("! ls -la", "  ! for bash mode", true),
            ("  Do you want to proceed?", "  Esc to cancel", false),
        ] {
            let screen = format!("{bar}\n{body}\n{bar}\n{footer}\n");
            assert_eq!(input_box_is_live(&screen), expected, "{body:?}");
        }
    }

    #[test]
    fn 発言の先頭の突き合わせは正規化して前方一致を見る() {
        struct Case {
            name: &'static str,
            menu: &'static str,
            head: &'static str,
            expected: bool,
        }
        let cases = [
            Case {
                name: "一致",
                menu: "こんにちは、とだけ答えて",
                head: "こんにちは、とだけ答えて",
                expected: true,
            },
            Case {
                name: "一覧が省略記号で切られていても先頭が合えば一致",
                menu: "AskUserQuestion の選択肢に preview（markdown の短い ASCII 図）を付けて、2つのレイアウト案（A: 左サイドバー、B…",
                head: "AskUserQuestion の選択肢に preview（markdown の短い ASCII 図）を付けて、2つのレイアウト案（A: 左サイドバー、B: 上タブ）を比べて",
                expected: true,
            },
            Case {
                name: "空白の違いは吸収する",
                menu: "a   b  c  dddd eeee",
                head: "a b c dddd eeee",
                expected: true,
            },
            Case {
                name: "別の発言",
                menu: "こんにちは、とだけ答えて",
                head: "さようなら、とだけ答えて",
                expected: false,
            },
            Case {
                name: "先頭が同じでも短すぎる頭では合わせない",
                menu: "こんにちは、とだけ答えて",
                head: "こん",
                expected: false,
            },
            Case {
                name: "短い発言どうしは全文一致なら合う",
                menu: "はい",
                head: "はい",
                expected: true,
            },
            Case {
                name: "空の頭は合わせない",
                menu: "こんにちは",
                head: "",
                expected: false,
            },
            Case {
                name: "一覧の行が空なら合わない",
                menu: "",
                head: "こんにちは",
                expected: false,
            },
            Case {
                name: "一覧の行の末尾が省略記号だけ違う別の発言も、先頭が合えば一致",
                menu: "報告書を作ってください…",
                head: "報告書を作ってくださいA",
                expected: true,
            },
            Case {
                name: "省略記号が続いても外す",
                menu: "報告書を作ってください……",
                head: "報告書を作ってくださいA",
                expected: true,
            },
            Case {
                name: "指定した本文の側の省略記号は外さない",
                menu: "報告書を作ってくださいA",
                head: "報告書を作ってください…",
                expected: false,
            },
        ];
        for case in cases {
            assert_eq!(
                heads_match(case.menu, case.head),
                case.expected,
                "{}",
                case.name
            );
        }
    }

    #[test]
    fn 始められない画面は理由を返す() {
        assert_eq!(refusal_for_screen(IDLE_EMPTY), None);
        assert_eq!(refusal_for_screen(RESTORED), None);
        for (name, screen, word) in [
            ("巻き戻しの一覧が開いている", MENU_TOP, "巻き戻しの画面"),
            ("ダイアログが出ている", PERMISSION, "ダイアログ"),
            ("作業中", WORKING, "作業中"),
        ] {
            let reason = refusal_for_screen(screen).unwrap_or_else(|| panic!("{name}：断ること"));
            assert!(reason.contains(word), "{name}：{reason}");
        }
    }

    #[test]
    fn 画面の末尾は24行までで行末の空白を落とす() {
        let screen: String = (1..=40).map(|number| format!("行{number}   \n")).collect();
        let tail = screen_tail(&format!("{screen}\n\n   \n"));
        let lines: Vec<_> = tail.lines().collect();
        assert_eq!(lines.len(), SCREEN_TAIL_LINES);
        assert_eq!(lines[0], "行17");
        assert_eq!(lines[23], "行40");
        assert_eq!(screen_tail(""), "");
    }

    #[test]
    fn 動作ごとの選択肢の文言は画面の表記と一致する() {
        for (action, label, touches_code) in [
            (
                RewindAction::RestoreBoth,
                "Restore code and conversation",
                true,
            ),
            (
                RewindAction::RestoreConversation,
                "Restore conversation",
                false,
            ),
            (RewindAction::RestoreCode, "Restore code", true),
            (RewindAction::SummarizeFrom, "Summarize from here", false),
            (RewindAction::SummarizeUpTo, "Summarize up to here", false),
        ] {
            assert_eq!(action.tui_label(), label);
            assert_eq!(action.touches_code(), touches_code);
            assert!(
                parse_options(OPTIONS_EDIT)
                    .expect("読めること")
                    .labels
                    .iter()
                    .any(|candidate| candidate == label),
                "実物の画面に {label} がある"
            );
        }
    }

    const FAST: Timing = Timing {
        poll: Duration::from_millis(1),
        busy_grace: Duration::from_millis(60),
        paste_settle: Duration::from_millis(1),
        menu_open: Duration::from_millis(300),
        key_effect: Duration::from_millis(300),
        restore_finish: Duration::from_millis(600),
        summarize_finish: Duration::from_secs(3),
        quiet_after: Duration::from_millis(5),
        abort_step: Duration::from_millis(100),
    };

    #[derive(Clone, Copy, PartialEq, Eq, Debug)]
    enum Phase {
        Idle,
        Menu { cursor: usize },
        Options { message: usize, cursor: usize },
        Summarizing { message: usize, reads: u32 },
    }

    #[derive(Default, Clone, Copy)]
    struct Quirks {
        stale_input_rows: usize,
        never_opens: bool,
        ignores_arrow_keys: bool,
        swallows_enter_on_menu: bool,
        wrong_row_on_enter: bool,
        never_finishes: bool,
    }

    struct FakeState {
        messages: Vec<(String, bool)>,
        phase: Phase,
        input: String,
        pasting: bool,
        stale_rows: usize,
        presses: Vec<Vec<u8>>,
        enters_at: Vec<Phase>,
        confirmed: Option<(usize, String)>,
        restored_into_input: bool,
        quirks: Quirks,
    }

    struct FakeTui {
        state: Mutex<FakeState>,
    }

    const WINDOW_ROWS: usize = 10;

    impl FakeTui {
        fn new(messages: &[(&str, bool)], quirks: Quirks) -> Self {
            Self {
                state: Mutex::new(FakeState {
                    messages: messages
                        .iter()
                        .map(|(text, edits)| (text.to_string(), *edits))
                        .collect(),
                    phase: Phase::Idle,
                    input: if quirks.stale_input_rows > 0 {
                        "古い入力".to_string()
                    } else {
                        String::new()
                    },
                    pasting: false,
                    stale_rows: quirks.stale_input_rows,
                    presses: Vec::new(),
                    enters_at: Vec::new(),
                    confirmed: None,
                    restored_into_input: false,
                    quirks,
                }),
            }
        }

        fn confirmed(&self) -> Option<(usize, String)> {
            self.state.lock().unwrap().confirmed.clone()
        }

        fn phase(&self) -> Phase {
            self.state.lock().unwrap().phase
        }

        fn press_log(&self) -> Vec<Vec<u8>> {
            self.state.lock().unwrap().presses.clone()
        }

        fn labels(edits: bool) -> Vec<&'static str> {
            if edits {
                vec![
                    "Restore code and conversation",
                    "Restore conversation",
                    "Restore code",
                    "Summarize from here",
                    "Summarize up to here",
                    "Never mind",
                ]
            } else {
                vec![
                    "Restore conversation",
                    "Summarize from here",
                    "Summarize up to here",
                    "Never mind",
                ]
            }
        }

        fn render_menu(state: &FakeState, cursor: usize) -> String {
            let rows = state.messages.len() + 1;
            let start = (cursor + 1).saturating_sub(WINDOW_ROWS);
            let end = (start + WINDOW_ROWS).min(rows);
            let mut out = String::from(
                "\n✻ Worked for 2s · done 3:19 PM\n▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔\n  Rewind\n\n  Restore the code and/or conversation to the point before…\n\n",
            );
            if start > 0 {
                out.push_str(&format!("    ↑ {start} more\n"));
            }
            for index in start..end {
                let marker = if index == cursor { "  ❯ " } else { "    " };
                if index == state.messages.len() {
                    out.push_str(&format!("{marker}(current)\n"));
                } else {
                    let (text, edits) = &state.messages[index];
                    let shown: String = if text.chars().count() > 40 {
                        format!("{}…", text.chars().take(40).collect::<String>())
                    } else {
                        text.clone()
                    };
                    let status = if *edits {
                        "2 files changed +12 -1"
                    } else {
                        "No code changes"
                    };
                    out.push_str(&format!("{marker}{shown}\n    {status}\n"));
                }
                if index + 1 < end {
                    out.push('\n');
                }
            }
            if end < rows {
                out.push_str(&format!("\n    ↓ {} more\n", rows - end));
            }
            out.push_str("\n  ↑/↓ to navigate · enter to continue · esc to cancel\n");
            out
        }

        fn render_options(state: &FakeState, message: usize, cursor: usize) -> String {
            let (text, edits) = &state.messages[message];
            let mut out = String::from(
                "▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔\n  Rewind\n\n  Restore to the point before you sent this message:\n\n",
            );
            out.push_str(&format!("  │ {text}\n  │ (3m ago)\n\n"));
            out.push_str("  The conversation goes back to before this message.\n\n");
            for (index, label) in Self::labels(*edits).iter().enumerate() {
                let marker = if index == cursor { "  ❯ " } else { "    " };
                out.push_str(&format!("{marker}{}. {label}\n", index + 1));
            }
            out.push_str("\n  enter to confirm · esc to go back\n");
            out
        }

        fn render_idle(state: &FakeState) -> String {
            let mut out = String::from("\n● こんにちは\n\n✻ Worked for 3s · done 3:20 PM\n\n");
            out.push_str(
                "──────────────────────────────────────────────────────────── session ─\n",
            );
            out.push_str(&format!("❯ {}\n", state.input));
            for _ in 0..state.stale_rows {
                out.push_str("  続き\n");
            }
            out.push_str(
                "────────────────────────────────────────────────────────────────────\n  ⏵⏵ accept edits on\n",
            );
            out
        }

        fn render(state: &FakeState) -> String {
            match state.phase {
                Phase::Idle => Self::render_idle(state),
                Phase::Menu { cursor } => Self::render_menu(state, cursor),
                Phase::Options { message, cursor } => Self::render_options(state, message, cursor),
                Phase::Summarizing { message, .. } => {
                    let (text, _) = &state.messages[message];
                    format!(
                        "▔▔▔▔▔▔▔▔\n  Rewind\n\n  Restore to the point before you sent this message:\n\n  │ {text}\n  │ (18s ago)\n\n  Messages after this point will be summarized.\n\n  ✻ Summarizing…\n\n  esc to cancel\n"
                    )
                }
            }
        }

        fn handle_key(state: &mut FakeState, key: &[u8]) {
            let quirks = state.quirks;
            match (state.phase, key) {
                (Phase::Idle, b"\r") => {
                    if state.input == "/rewind" && !quirks.never_opens {
                        state.input.clear();
                        state.stale_rows = 0;
                        state.phase = Phase::Menu {
                            cursor: state.messages.len(),
                        };
                    }
                }
                (Phase::Idle, _) => {}
                (Phase::Menu { cursor }, b"\x1b[A") if !quirks.ignores_arrow_keys => {
                    state.phase = Phase::Menu {
                        cursor: cursor.saturating_sub(1),
                    };
                }
                (Phase::Menu { cursor }, b"\x1b[B") if !quirks.ignores_arrow_keys => {
                    state.phase = Phase::Menu {
                        cursor: (cursor + 1).min(state.messages.len()),
                    };
                }
                (Phase::Menu { cursor }, b"\r") => {
                    state.enters_at.push(state.phase);
                    if quirks.swallows_enter_on_menu || cursor == state.messages.len() {
                        return;
                    }
                    let message = if quirks.wrong_row_on_enter {
                        cursor.saturating_sub(1)
                    } else {
                        cursor
                    };
                    state.phase = Phase::Options { message, cursor: 0 };
                }
                (Phase::Menu { .. }, b"\x1b") => state.phase = Phase::Idle,
                (Phase::Options { message, cursor }, b"\x1b[A") => {
                    state.phase = Phase::Options {
                        message,
                        cursor: cursor.saturating_sub(1),
                    };
                }
                (Phase::Options { message, cursor }, b"\x1b[B") => {
                    let last = Self::labels(state.messages[message].1).len() - 1;
                    state.phase = Phase::Options {
                        message,
                        cursor: (cursor + 1).min(last),
                    };
                }
                (Phase::Options { message, cursor }, b"\r") => {
                    state.enters_at.push(state.phase);
                    let label = Self::labels(state.messages[message].1)[cursor];
                    if label == "Never mind" {
                        state.phase = Phase::Menu {
                            cursor: state.messages.len(),
                        };
                        return;
                    }
                    state.confirmed = Some((message, label.to_string()));
                    if quirks.never_finishes {
                        return;
                    }
                    if label.starts_with("Summarize") {
                        state.phase = Phase::Summarizing { message, reads: 0 };
                    } else {
                        state.restored_into_input = true;
                        state.input = state.messages[message].0.clone();
                        state.phase = Phase::Idle;
                    }
                }
                (Phase::Options { message, .. }, b"\x1b") => {
                    state.phase = Phase::Menu { cursor: message };
                }
                (Phase::Summarizing { .. }, _) => {}
                _ => {}
            }
        }
    }

    impl Terminal for FakeTui {
        fn screen(&self) -> String {
            let mut state = self.state.lock().unwrap();
            if let Phase::Summarizing { message, reads } = state.phase {
                if reads >= 3 {
                    state.input = state.messages[message].0.clone();
                    state.phase = Phase::Idle;
                } else {
                    state.phase = Phase::Summarizing {
                        message,
                        reads: reads + 1,
                    };
                }
            }
            Self::render(&state)
        }

        fn columns(&self) -> u16 {
            120
        }

        fn press(&self, bytes: &[u8]) -> anyhow::Result<()> {
            let mut state = self.state.lock().unwrap();
            state.presses.push(bytes.to_vec());
            let mut index = 0;
            while index < bytes.len() {
                let rest = &bytes[index..];
                if rest.starts_with(b"\x1b[200~") {
                    state.pasting = true;
                    index += 6;
                } else if rest.starts_with(b"\x1b[201~") {
                    state.pasting = false;
                    index += 6;
                } else if state.pasting {
                    let ch = rest[0];
                    state.input.push(ch as char);
                    index += 1;
                } else if rest[0] == 0x15 {
                    if state.stale_rows > 0 {
                        state.stale_rows -= 1;
                    } else {
                        state.input.clear();
                    }
                    index += 1;
                } else if rest.starts_with(b"\x1b[A") || rest.starts_with(b"\x1b[B") {
                    Self::handle_key(&mut state, &rest[..3]);
                    index += 3;
                } else {
                    Self::handle_key(&mut state, &rest[..1]);
                    index += 1;
                }
            }
            Ok(())
        }
    }

    fn many_messages(count: usize) -> Vec<(String, bool)> {
        (0..count)
            .map(|number| {
                (
                    format!("発言{number:02}番の本文です、これは長めの文章"),
                    number % 3 == 0,
                )
            })
            .collect()
    }

    fn fake_with(messages: &[(String, bool)], quirks: Quirks) -> FakeTui {
        let borrowed: Vec<(&str, bool)> = messages
            .iter()
            .map(|(text, edits)| (text.as_str(), *edits))
            .collect();
        FakeTui::new(&borrowed, quirks)
    }

    fn target_of(messages: &[(String, bool)], nth: u32) -> RewindTarget {
        let index = messages.len() - 1 - nth as usize;
        RewindTarget {
            nth_from_latest: nth,
            text_head: messages[index].0.chars().take(60).collect(),
            same_text_after: None,
        }
    }

    #[tokio::test]
    async fn 動作ごとに画面を読みながら目的の行と選択肢まで進んで確定する() {
        let messages = many_messages(25);
        for (action, label) in [
            (RewindAction::RestoreBoth, "Restore code and conversation"),
            (RewindAction::RestoreConversation, "Restore conversation"),
            (RewindAction::RestoreCode, "Restore code"),
            (RewindAction::SummarizeFrom, "Summarize from here"),
            (RewindAction::SummarizeUpTo, "Summarize up to here"),
        ] {
            let fake = fake_with(&messages, Quirks::default());
            let nth = 6;
            let outcome = run(&fake, &target_of(&messages, nth), action, &FAST).await;
            assert!(outcome.ok, "{action:?}：{outcome:?}");
            let expected_index = messages.len() - 1 - nth as usize;
            assert_eq!(
                fake.confirmed(),
                Some((expected_index, label.to_string())),
                "{action:?}"
            );
            assert_eq!(
                outcome.restored_text.as_deref(),
                Some(messages[expected_index].0.as_str()),
                "{action:?}：発言が入力欄へ戻ったことを画面から読む"
            );
            assert_eq!(outcome.stopped_screen, None);
            assert_eq!(fake.phase(), Phase::Idle);
        }
    }

    #[tokio::test]
    async fn 確定のキーは目的の行にカーソルがあると確かめてからしか送らない() {
        let messages = many_messages(25);
        let fake = fake_with(&messages, Quirks::default());
        let nth = 12;
        let outcome = run(
            &fake,
            &target_of(&messages, nth),
            RewindAction::RestoreConversation,
            &FAST,
        )
        .await;
        assert!(outcome.ok, "{outcome:?}");
        let state = fake.state.lock().unwrap();
        let expected = messages.len() - 1 - nth as usize;
        assert_eq!(
            state.enters_at.first(),
            Some(&Phase::Menu { cursor: expected }),
            "一覧で確定したときのカーソルが目的の行"
        );
        let ups = state
            .presses
            .iter()
            .filter(|bytes| bytes.as_slice() == KEY_UP)
            .count();
        assert_eq!(
            ups,
            nth as usize + 1,
            "現在の行から最新の発言へ1つ、そこから nth 回"
        );
        assert_eq!(state.enters_at.len(), 2, "確定は一覧と選択肢の2回だけ");
    }

    #[tokio::test]
    async fn 一覧の本文が頭と合わなければ確定せずに閉じて止まる() {
        let messages = many_messages(8);
        let fake = fake_with(&messages, Quirks::default());
        let mut target = target_of(&messages, 2);
        target.text_head = "まったく別の発言の先頭だよ".to_string();
        let outcome = run(&fake, &target, RewindAction::RestoreBoth, &FAST).await;
        assert!(!outcome.ok);
        assert!(
            outcome.message.contains("一致しません"),
            "{}",
            outcome.message
        );
        assert_eq!(fake.confirmed(), None, "確定していない");
        assert_eq!(fake.phase(), Phase::Idle, "Esc で一覧を閉じてある");
        assert!(outcome.stopped_screen.is_some());
        assert_eq!(
            fake.state.lock().unwrap().enters_at.len(),
            0,
            "Enter を1度も送っていない"
        );
    }

    #[tokio::test]
    async fn 範囲外の番号は確定せずに断る() {
        let messages = many_messages(5);
        let fake = fake_with(&messages, Quirks::default());
        let target = RewindTarget {
            nth_from_latest: 9,
            text_head: "発言00番の本文です".to_string(),
            same_text_after: None,
        };
        let outcome = run(&fake, &target, RewindAction::RestoreBoth, &FAST).await;
        assert!(!outcome.ok);
        assert!(
            outcome.message.contains("一覧にありません"),
            "{}",
            outcome.message
        );
        assert_eq!(fake.confirmed(), None);
        assert_eq!(fake.phase(), Phase::Idle);
    }

    fn texts(items: &[&str]) -> Vec<(String, bool)> {
        items.iter().map(|text| (text.to_string(), false)).collect()
    }

    fn target_by_text(text: &str, nth: u32, same_text_after: u32) -> RewindTarget {
        RewindTarget {
            nth_from_latest: nth,
            text_head: text.chars().take(60).collect(),
            same_text_after: Some(same_text_after),
        }
    }

    #[tokio::test]
    async fn 同じ本文が並ぶ一覧では後ろにある同じ本文の数だけ飛ばして止まる() {
        let messages = texts(&[
            "同じ本文のお願いです、よろしく",
            "別の本文のお願いです、よろしく",
            "同じ本文のお願いです、よろしく",
            "さらに別の本文のお願いです",
            "同じ本文のお願いです、よろしく",
        ]);
        for (skipped, expected_index) in [(0, 4), (1, 2), (2, 0)] {
            let fake = fake_with(&messages, Quirks::default());
            let target = target_by_text("同じ本文のお願いです、よろしく", 99, skipped);
            let outcome = run(&fake, &target, RewindAction::RestoreConversation, &FAST).await;
            assert!(outcome.ok, "後ろに {skipped} 個：{outcome:?}");
            assert_eq!(
                fake.confirmed(),
                Some((expected_index, "Restore conversation".to_string())),
                "後ろに {skipped} 個"
            );
        }
    }

    #[tokio::test]
    async fn コマンドの行が一覧に挟まっても番号に頼らず本文で正しい行へ止まる() {
        let messages = texts(&[
            "最初のお願いをします、よろしく",
            "/model haiku",
            "二つ目のお願いをします、よろしく",
            "/model opus",
            "三つ目のお願いをします、よろしく",
        ]);
        let fake = fake_with(&messages, Quirks::default());
        let target = target_by_text("最初のお願いをします、よろしく", 2, 0);
        let outcome = run(&fake, &target, RewindAction::RestoreConversation, &FAST).await;
        assert!(outcome.ok, "{outcome:?}");
        assert_eq!(
            fake.confirmed(),
            Some((0, "Restore conversation".to_string())),
            "画面が数えた番号（コマンドを数えない 2）では別の行になるが、本文で歩くので最初の発言に止まる"
        );

        let legacy = fake_with(&messages, Quirks::default());
        let by_number = RewindTarget {
            nth_from_latest: 2,
            text_head: "最初のお願いをします、よろしく".to_string(),
            same_text_after: None,
        };
        let stopped = run(
            &legacy,
            &by_number,
            RewindAction::RestoreConversation,
            &FAST,
        )
        .await;
        assert!(
            !stopped.ok && stopped.message.contains("一致しません"),
            "番号で動く古い画面は、ずれた行で止まる：{stopped:?}"
        );
        assert_eq!(legacy.confirmed(), None);
    }

    #[tokio::test]
    async fn 一覧に目当ての本文が無ければ確定せずに閉じて止まる() {
        let messages = texts(&[
            "最初のお願いをします、よろしく",
            "二つ目のお願いをします、よろしく",
        ]);
        for target in [
            target_by_text("一覧に無い本文のお願いです", 0, 0),
            target_by_text("最初のお願いをします、よろしく", 0, 1),
        ] {
            let fake = fake_with(&messages, Quirks::default());
            let outcome = run(&fake, &target, RewindAction::RestoreBoth, &FAST).await;
            assert!(!outcome.ok);
            assert!(
                outcome.message.contains("見つかりませんでした"),
                "{}",
                outcome.message
            );
            assert_eq!(fake.confirmed(), None);
            assert_eq!(fake.phase(), Phase::Idle, "Esc で一覧を閉じてある");
            assert_eq!(
                fake.state.lock().unwrap().enters_at.len(),
                0,
                "Enter を1度も送っていない"
            );
        }
    }

    #[tokio::test]
    async fn 折り返した入力が残っていても全部消してから始める() {
        let messages = many_messages(4);
        let fake = fake_with(
            &messages,
            Quirks {
                stale_input_rows: 2,
                ..Quirks::default()
            },
        );
        let outcome = run(
            &fake,
            &target_of(&messages, 1),
            RewindAction::RestoreConversation,
            &FAST,
        )
        .await;
        assert!(outcome.ok, "{outcome:?}");
        let state = fake.state.lock().unwrap();
        assert_eq!(
            state
                .presses
                .iter()
                .filter(|bytes| bytes.as_slice() == KEY_CLEAR_LINE)
                .count(),
            3,
            "入力欄は3行（折り返し2行 + 先頭）ぶん消す"
        );
    }

    #[tokio::test]
    async fn 入力欄が_rewind_だけにならなければ_enter_を送らず止まる() {
        struct Stuck {
            inner: FakeTui,
        }
        impl Terminal for Stuck {
            fn screen(&self) -> String {
                self.inner.screen()
            }
            fn columns(&self) -> u16 {
                120
            }
            fn press(&self, bytes: &[u8]) -> anyhow::Result<()> {
                if bytes == KEY_CLEAR_LINE {
                    return Ok(());
                }
                self.inner.press(bytes)
            }
        }
        let messages = many_messages(4);
        let stuck = Stuck {
            inner: fake_with(
                &messages,
                Quirks {
                    stale_input_rows: 1,
                    ..Quirks::default()
                },
            ),
        };
        let outcome = run(
            &stuck,
            &target_of(&messages, 1),
            RewindAction::RestoreConversation,
            &FAST,
        )
        .await;
        assert!(!outcome.ok);
        assert!(outcome.message.contains("入力欄"), "{}", outcome.message);
        assert!(
            !stuck
                .inner
                .press_log()
                .iter()
                .any(|bytes| bytes.as_slice() == KEY_ENTER),
            "確かめられないまま Enter を送らない"
        );
    }

    #[tokio::test]
    async fn 編集の無い発言にコードを戻す動作は選択肢が無いので止まる() {
        let messages = many_messages(8);
        let index_without_edits = messages
            .iter()
            .position(|(_, edits)| !edits)
            .expect("編集の無い発言がある");
        let nth = (messages.len() - 1 - index_without_edits) as u32;
        for action in [RewindAction::RestoreBoth, RewindAction::RestoreCode] {
            let fake = fake_with(&messages, Quirks::default());
            let outcome = run(&fake, &target_of(&messages, nth), action, &FAST).await;
            assert!(!outcome.ok, "{action:?}");
            assert!(
                outcome.message.contains("ファイルの編集が無い"),
                "{}",
                outcome.message
            );
            assert_eq!(fake.confirmed(), None);
            assert_eq!(
                fake.phase(),
                Phase::Idle,
                "選択肢→一覧→閉じるの順に Esc で戻っている"
            );
        }
    }

    #[tokio::test]
    async fn 一覧が開かないときはescを送らずに入力欄の残りだけ消す() {
        let messages = many_messages(4);
        let fake = fake_with(
            &messages,
            Quirks {
                never_opens: true,
                ..Quirks::default()
            },
        );
        let outcome = run(
            &fake,
            &target_of(&messages, 1),
            RewindAction::RestoreConversation,
            &FAST,
        )
        .await;
        assert!(!outcome.ok);
        assert!(
            outcome.message.contains("開きませんでした"),
            "{}",
            outcome.message
        );
        let presses = fake.press_log();
        assert!(
            !presses.iter().any(|bytes| bytes.as_slice() == KEY_ESC),
            "巻き戻しの画面が無いときに Esc を送ると、空の入力欄では二度押しで一覧が開いてしまう"
        );
        assert_eq!(presses.last().map(Vec::as_slice), Some(KEY_CLEAR_LINE));
        assert_eq!(
            fake.state.lock().unwrap().input,
            "",
            "入力欄に /rewind を残さない"
        );
    }

    #[tokio::test]
    async fn カーソルが動かない画面では確定せずに閉じる() {
        let messages = many_messages(6);
        let fake = fake_with(
            &messages,
            Quirks {
                ignores_arrow_keys: true,
                ..Quirks::default()
            },
        );
        let outcome = run(
            &fake,
            &target_of(&messages, 2),
            RewindAction::RestoreBoth,
            &FAST,
        )
        .await;
        assert!(!outcome.ok);
        assert!(
            outcome.message.contains("カーソルが動きませんでした"),
            "{}",
            outcome.message
        );
        assert_eq!(fake.confirmed(), None);
        assert_eq!(fake.phase(), Phase::Idle);
    }

    #[tokio::test]
    async fn 想定と違う行が選ばれたら選択肢の画面で見つけて確定しない() {
        let messages = many_messages(6);
        let fake = fake_with(
            &messages,
            Quirks {
                wrong_row_on_enter: true,
                ..Quirks::default()
            },
        );
        let outcome = run(
            &fake,
            &target_of(&messages, 2),
            RewindAction::RestoreBoth,
            &FAST,
        )
        .await;
        assert!(!outcome.ok);
        assert!(
            outcome.message.contains("選択肢の画面の発言"),
            "{}",
            outcome.message
        );
        assert_eq!(fake.confirmed(), None, "別の発言を巻き戻していない");
        assert_eq!(fake.phase(), Phase::Idle);
    }

    #[tokio::test]
    async fn 一覧でenterが効かないときは選択肢が開かず止まる() {
        let messages = many_messages(6);
        let fake = fake_with(
            &messages,
            Quirks {
                swallows_enter_on_menu: true,
                ..Quirks::default()
            },
        );
        let outcome = run(
            &fake,
            &target_of(&messages, 2),
            RewindAction::RestoreBoth,
            &FAST,
        )
        .await;
        assert!(!outcome.ok);
        assert!(
            outcome.message.contains("選択肢の画面が開きませんでした"),
            "{}",
            outcome.message
        );
        assert_eq!(fake.confirmed(), None);
        assert_eq!(fake.phase(), Phase::Idle);
    }

    #[tokio::test]
    async fn 確定後に画面が終わらないときは終わりを確かめられなかったと返す() {
        let messages = many_messages(4);
        let fake = fake_with(
            &messages,
            Quirks {
                never_finishes: true,
                ..Quirks::default()
            },
        );
        let started = std::time::Instant::now();
        let outcome = run(
            &fake,
            &target_of(&messages, 1),
            RewindAction::RestoreConversation,
            &FAST,
        )
        .await;
        assert!(!outcome.ok);
        assert!(
            outcome.message.contains("確かめられませんでした"),
            "{}",
            outcome.message
        );
        assert!(outcome.stopped_screen.is_some());
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "待ちには上限がある"
        );
        assert!(fake.confirmed().is_some(), "確定のキーは送った後");
    }

    struct FixedScreen {
        screen: &'static str,
        presses: Mutex<Vec<Vec<u8>>>,
    }

    impl Terminal for FixedScreen {
        fn screen(&self) -> String {
            self.screen.to_string()
        }

        fn columns(&self) -> u16 {
            120
        }

        fn press(&self, bytes: &[u8]) -> anyhow::Result<()> {
            self.presses.lock().unwrap().push(bytes.to_vec());
            Ok(())
        }
    }

    #[tokio::test]
    async fn 作業中や確認中や巻き戻し中の画面にはキーを1つも送らない() {
        let target = RewindTarget {
            nth_from_latest: 0,
            text_head: "なんでもよい".to_string(),
            same_text_after: None,
        };
        for (name, screen) in [
            ("作業中", WORKING),
            ("権限確認", PERMISSION),
            ("巻き戻しの一覧が開いている", MENU_TOP),
            ("選択肢が開いている", OPTIONS_EDIT),
        ] {
            let terminal = FixedScreen {
                screen,
                presses: Mutex::new(Vec::new()),
            };
            let outcome = run(&terminal, &target, RewindAction::RestoreBoth, &FAST).await;
            assert!(!outcome.ok, "{name}");
            assert_eq!(outcome.stopped_screen, None, "{name}");
            assert!(
                terminal.presses.lock().unwrap().is_empty(),
                "{name}：キーを送っていない"
            );
        }
    }

    struct BusyThenFake {
        busy_reads: Mutex<u32>,
        inner: FakeTui,
    }

    impl Terminal for BusyThenFake {
        fn screen(&self) -> String {
            let mut left = self.busy_reads.lock().unwrap();
            if *left > 0 {
                *left -= 1;
                return WORKING.to_string();
            }
            self.inner.screen()
        }

        fn columns(&self) -> u16 {
            self.inner.columns()
        }

        fn press(&self, bytes: &[u8]) -> anyhow::Result<()> {
            self.inner.press(bytes)
        }
    }

    #[tokio::test]
    async fn ターンの直後のスピナーが消えるまで少し待ってから始める() {
        let messages = many_messages(5);
        let terminal = BusyThenFake {
            busy_reads: Mutex::new(8),
            inner: fake_with(&messages, Quirks::default()),
        };
        let outcome = run(
            &terminal,
            &target_of(&messages, 1),
            RewindAction::RestoreConversation,
            &FAST,
        )
        .await;
        assert!(outcome.ok, "{outcome:?}");
    }

    #[tokio::test]
    async fn スピナーが消えないままなら待ちの上限で作業中として断る() {
        let messages = many_messages(5);
        let terminal = BusyThenFake {
            busy_reads: Mutex::new(u32::MAX),
            inner: fake_with(&messages, Quirks::default()),
        };
        let outcome = run(
            &terminal,
            &target_of(&messages, 1),
            RewindAction::RestoreConversation,
            &FAST,
        )
        .await;
        assert!(!outcome.ok);
        assert!(outcome.message.contains("作業中"), "{}", outcome.message);
        assert!(
            terminal.inner.press_log().is_empty(),
            "待っても消えなければキーを1つも送らない"
        );
    }

    #[test]
    fn 普通の入力欄が見えるかを実物の画面で見分ける() {
        for (name, screen, expected) in [
            ("巻き戻した直後", RESTORED, true),
            ("要約が終わった後", SUMMARIZED, true),
            ("入力待ち", IDLE_EMPTY, true),
            ("巻き戻しの一覧", MENU_TOP, false),
            ("選択肢", OPTIONS_EDIT, false),
            ("要約の最中", SUMMARIZING_SCREEN, false),
            ("空の画面", "", false),
            ("空白だけの画面", "\n\n   \n", false),
        ] {
            assert_eq!(plain_input_visible(screen), expected, "{name}");
        }
    }

    #[test]
    fn 成功した後の実物の画面に誤ってエラーの文を見つけない() {
        for (name, screen) in [
            ("巻き戻した直後", RESTORED),
            ("要約が終わった後", SUMMARIZED),
            ("入力待ち", IDLE_EMPTY),
        ] {
            assert_eq!(error_line(screen), None, "{name}");
        }
        let failed = format!(
            "● 返事\n\n  ⎿  Failed to restore code: permission denied\n\n{}",
            IDLE_EMPTY
                .lines()
                .rev()
                .take(4)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<Vec<_>>()
                .join("\n")
        );
        assert_eq!(
            error_line(&failed).as_deref(),
            Some("Failed to restore code: permission denied")
        );
    }

    struct Scripted {
        screens: Mutex<Vec<String>>,
        ended: bool,
    }

    impl Terminal for Scripted {
        fn screen(&self) -> String {
            let mut screens = self.screens.lock().unwrap();
            if screens.len() > 1 {
                screens.remove(0)
            } else {
                screens[0].clone()
            }
        }

        fn columns(&self) -> u16 {
            120
        }

        fn press(&self, _bytes: &[u8]) -> anyhow::Result<()> {
            Ok(())
        }

        fn ended(&self) -> bool {
            self.ended
        }
    }

    fn scripted(screens: &[&str], ended: bool) -> Scripted {
        Scripted {
            screens: Mutex::new(screens.iter().map(|screen| screen.to_string()).collect()),
            ended,
        }
    }

    #[tokio::test]
    async fn 巻き戻しの画面が消えただけでは成功と言わず_普通の入力欄が見えて初めて成功とする() {
        for (name, screens, ended, expect_ok) in [
            (
                "実物：巻き戻した直後の入力欄",
                vec![OPTIONS_EDIT, RESTORED],
                false,
                true,
            ),
            (
                "実物：要約が終わった後の入力欄",
                vec![SUMMARIZING_SCREEN, SUMMARIZED],
                false,
                true,
            ),
            ("画面が空になった", vec![OPTIONS_EDIT, "", ""], false, false),
            (
                "端末が終わった（画面には入力欄が残っている）",
                vec![RESTORED],
                true,
                false,
            ),
        ] {
            let terminal = scripted(&screens, ended);
            let outcome = finish(
                &terminal,
                &FAST,
                RewindAction::RestoreConversation,
                IDLE_EMPTY,
            )
            .await;
            assert_eq!(outcome.ok, expect_ok, "{name}：{outcome:?}");
            if !expect_ok {
                assert!(
                    outcome.message.starts_with(OUTCOME_UNCONFIRMED),
                    "{name}：{}",
                    outcome.message
                );
                assert!(
                    outcome.stopped_screen.is_some() || name.contains("空"),
                    "{name}"
                );
            }
        }
    }

    #[tokio::test]
    async fn 入力欄が戻っても始める前に無かったエラーの文が見えるなら成功に添えて知らせ_前から在った文では知らせない()
     {
        let failed = format!(
            "● 返事\n\n  ⎿  Failed to restore code: permission denied\n\n{}",
            IDLE_EMPTY
                .lines()
                .rev()
                .take(4)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<Vec<_>>()
                .join("\n")
        );
        let terminal = scripted(&[OPTIONS_EDIT, failed.as_str()], false);
        let outcome = finish(&terminal, &FAST, RewindAction::RestoreBoth, IDLE_EMPTY).await;
        assert!(outcome.ok, "{outcome:?}");
        assert!(
            outcome.message.contains("Failed to restore code"),
            "{}",
            outcome.message
        );

        let terminal = scripted(&[OPTIONS_EDIT, failed.as_str()], false);
        let outcome = finish(&terminal, &FAST, RewindAction::RestoreBoth, &failed).await;
        assert!(outcome.ok, "{outcome:?}");
        assert_eq!(outcome.message, success_message(RewindAction::RestoreBoth));
    }

    #[tokio::test]
    async fn 入力欄が戻らずエラーの文が見えるときは確かめられなかったと言い読めたエラーの文を添える()
     {
        let failed = "● 返事\n\n  ⎿  Failed to restore code: permission denied\n\n";
        let terminal = scripted(&[OPTIONS_EDIT, failed], false);
        let outcome = finish(&terminal, &FAST, RewindAction::RestoreBoth, IDLE_EMPTY).await;
        assert!(!outcome.ok, "{outcome:?}");
        assert!(
            outcome.message.starts_with(OUTCOME_UNCONFIRMED),
            "{}",
            outcome.message
        );
        assert!(
            outcome.message.contains("Failed to restore code"),
            "{}",
            outcome.message
        );
    }

    #[tokio::test]
    async fn 閉じられない画面は止めたときの画面を添えて知らせる() {
        let terminal = FixedScreen {
            screen: IDLE_EMPTY,
            presses: Mutex::new(Vec::new()),
        };
        let outcome = finish_aborted(&terminal, &FAST, "テスト", Some(MENU_TOP)).await;
        assert!(!outcome.ok);
        assert_eq!(
            outcome.stopped_screen.as_deref(),
            Some(screen_tail(MENU_TOP).as_str())
        );
    }

    #[test]
    fn 成功の言葉は巻き戻しそのものだけを言い入力欄の話はしない() {
        for action in [
            RewindAction::RestoreBoth,
            RewindAction::RestoreConversation,
            RewindAction::RestoreCode,
            RewindAction::SummarizeFrom,
            RewindAction::SummarizeUpTo,
        ] {
            let message = success_message(action);
            assert!(!message.is_empty());
            assert!(!message.contains("入力欄"), "{message}");
        }
    }
}
