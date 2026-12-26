//! 構造化ビューから答える確認（操作の強化 設計§2）。
//!
//! 権限確認のフック（`PermissionRequest`）の受け口が応答を待っている間だけ存在する
//! 「答えを待っている確認」を、カードごとに**届いた順の列**で持ち、先頭を画面に出す。
//!
//! | 部品 | 役目 |
//! |---|---|
//! | [`PromptCell`] | 確認の列と、それぞれの受け口へ返す口（`oneshot`）を1つのロックで持つ |
//! | [`build_reply`] | 画面の答え（[`PromptAnswer`]）を、フックが返す JSON に直す（純粋関数） |
//! | [`PendingPrompt`] の組み立て | フックの入力（`tool_name`・`tool_input`・`permission_suggestions`）から作る |
//!
//! **許可・拒否は必ず要求 ID（`request_id`）で行う。** 画面の文字が合ったことを根拠に
//! しない（設計§5）。古い画面の答えが別の確認に当たらないよう、合わなければ断る。

use super::{
    Session, SessionManager, activity, now_ms,
    prompt_window::{self, PromptWindow},
};
use crate::state::HookEvent;
use protocol::{
    PendingPrompt, PlanApproveMode, PromptAnswer, PromptKind, QuestionAnswer, SessionStatus,
    Timestamp, ws::ServerMessage,
};
use serde_json::{Map, Value, json};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::oneshot;

const ANSWERED_KEPT: usize = 16;
const WINDOW_GONE_MS: i64 = 1_500;

/// 確認が消えた理由。**記録（ログ）に出す綴りでもある。**
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptEnd {
    /// 画面から答えが届いた
    Answered,
    /// 持ち主の終わりや、同じ呼び出しの道具が動いたことを告げるフックが届いた
    Hook(&'static str),
    /// フックのプロセスが切れた（ターミナルで「No」と答えた・フックが落ちた）
    HookClosed,
    /// 待ちの上限に達した（中身は使った上限）
    Timeout(Duration),
    /// セッションが終わった
    SessionEnded,
}

impl PromptEnd {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Answered => "answered",
            Self::Hook(event) => event,
            Self::HookClosed => "hook_closed",
            Self::Timeout(_) => "timeout",
            Self::SessionEnded => "session_ended",
        }
    }

    pub fn limit_secs(self) -> Option<u64> {
        match self {
            Self::Timeout(limit) => Some(limit.as_secs()),
            _ => None,
        }
    }
}

/// 待っている受け口への返事。
#[derive(Debug)]
pub enum Reply {
    /// フックの標準出力へそのまま書く本文
    Body(String),
    /// 返せる答えは無い（ターミナルで済んだ・待ちの上限）。受け口は本文なしで返す
    Gone,
}

struct Held {
    prompt: PendingPrompt,
    agent_id: Option<String>,
    reply: oneshot::Sender<Reply>,
    window: WindowSight,
}

#[derive(Default)]
struct WindowSight {
    seen: bool,
    missing_since: Option<Timestamp>,
    hidden: bool,
}

#[derive(Default)]
struct Queue {
    held: VecDeque<Held>,
    answered: VecDeque<(String, PromptAnswer)>,
}

fn answer_label(answer: &PromptAnswer) -> &'static str {
    match answer {
        PromptAnswer::Question { .. } => "質問への答え",
        PromptAnswer::Allow { .. } => "許可",
        PromptAnswer::Deny { .. } => "拒否",
        PromptAnswer::PlanApprove { .. } => "計画の承認",
        PromptAnswer::PlanRevise { .. } => "計画の直し",
    }
}

pub fn agent_of(payload: &Value) -> Option<String> {
    payload
        .get("agent_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
}

fn same_call(prompt: &PendingPrompt, payload: &Value) -> bool {
    let name = payload.get("tool_name").and_then(Value::as_str);
    let input = payload.get("tool_input").unwrap_or(&Value::Null);
    name == Some(prompt.tool_name.as_str())
        && match prompt.kind {
            PromptKind::Question => input.get("questions") == prompt.tool_input.get("questions"),
            PromptKind::Plan => true,
            PromptKind::Permission => *input == prompt.tool_input,
        }
}

pub fn hook_ends_prompt(
    event: HookEvent,
    payload: &Value,
    prompt: &PendingPrompt,
    prompt_agent: Option<&str>,
) -> bool {
    let same_actor = agent_of(payload).as_deref() == prompt_agent;
    match event {
        HookEvent::SessionEnd => true,
        HookEvent::Stop | HookEvent::StopFailure | HookEvent::UserPromptSubmit => {
            prompt_agent.is_none()
        }
        HookEvent::SubagentStop => prompt_agent.is_some() && same_actor,
        HookEvent::PostToolUse => same_actor && same_call(prompt, payload),
        _ => false,
    }
}

/// 答えを渡した結果。
#[derive(Debug)]
pub enum Answered {
    /// いま受け口へ渡して、列から外した確認
    Now(Box<PendingPrompt>),
    /// もう答えた確認へ、同じ答えがもう一度届いた（つなぎ直しの送り直し）
    Again,
}

/// 窓を見た結果、画面の出し方が変わったもの。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct WindowVerdict {
    /// 窓が消えたので表示を下ろした確認
    pub hidden: Vec<String>,
    /// 窓がまた見えたので表示を戻した確認
    pub restored: Vec<String>,
    /// 理由か残り時間が足された
    pub noticed: bool,
}

impl WindowVerdict {
    fn changed(&self) -> bool {
        !self.hidden.is_empty() || !self.restored.is_empty() || self.noticed
    }
}

/// カードごとの、答えを待っている確認の列。
///
/// 確認の中身（[`PendingPrompt`]）と返す口を**同じロックで**持つので、「確認はあるのに
/// 返す先が無い」「返す先はあるのに確認が消えている」形が作れない。
#[derive(Default)]
pub struct PromptCell {
    queue: Mutex<Queue>,
    screen: Mutex<Option<(u64, Option<PromptWindow>, bool)>>,
}

impl PromptCell {
    fn lock(&self) -> std::sync::MutexGuard<'_, Queue> {
        self.queue.lock().expect("ロックが壊れていない")
    }

    /// 新しい確認を列の後ろへ置き、返事を待つ口を返す。
    pub fn open(
        &self,
        prompt: PendingPrompt,
        agent_id: Option<String>,
    ) -> oneshot::Receiver<Reply> {
        let (reply, receiver) = oneshot::channel();
        self.lock().held.push_back(Held {
            prompt,
            agent_id,
            reply,
            window: WindowSight::default(),
        });
        receiver
    }

    /// 画面に出す確認（表示を下ろしていないものの先頭）の写し。`waiting` は後ろの件数。
    pub fn current(&self) -> Option<PendingPrompt> {
        let queue = self.lock();
        let mut shown = queue.held.iter().filter(|held| !held.window.hidden);
        let mut head = shown.next()?.prompt.clone();
        head.waiting = u32::try_from(shown.count()).unwrap_or(u32::MAX);
        Some(head)
    }

    pub fn has_shown(&self) -> bool {
        self.lock().held.iter().any(|held| !held.window.hidden)
    }

    pub fn len(&self) -> usize {
        self.lock().held.len()
    }

    pub fn is_empty(&self) -> bool {
        self.lock().held.is_empty()
    }

    /// このフックで終わる確認の要求 ID。道具の後フックは呼び出し1つぶんなので1件だけ。
    pub fn request_ended_by_hook(&self, event: HookEvent, payload: &Value) -> Vec<String> {
        let limit = if event == HookEvent::PostToolUse {
            1
        } else {
            usize::MAX
        };
        self.lock()
            .held
            .iter()
            .filter(|held| hook_ends_prompt(event, payload, &held.prompt, held.agent_id.as_deref()))
            .take(limit)
            .map(|held| held.prompt.request_id.clone())
            .collect()
    }

    /// 要求 ID の確認を列から外して、待っている受け口へ「返せる答えは無い」と答える。
    pub fn close(&self, request_id: &str) -> Option<PendingPrompt> {
        let taken = {
            let mut queue = self.lock();
            let at = queue
                .held
                .iter()
                .position(|held| held.prompt.request_id == request_id)?;
            queue.held.remove(at)?
        };
        let _ = taken.reply.send(Reply::Gone);
        Some(taken.prompt)
    }

    /// 列の全部を外して、それぞれの受け口へ「返せる答えは無い」と答える。
    pub fn close_all(&self) -> Vec<PendingPrompt> {
        let taken: Vec<Held> = self.lock().held.drain(..).collect();
        taken
            .into_iter()
            .map(|held| {
                let _ = held.reply.send(Reply::Gone);
                held.prompt
            })
            .collect()
    }

    /// 答えを返して、確認を列から外す。**要求 ID が合わなければ何も動かさず `Err`。**
    ///
    /// `make` には、その確認を渡す。答えがその確認に合わない（種類違い・範囲外）ときは
    /// `Err` を返してよい——**そのときも確認は残す**（画面はもう一度答えられる）。
    pub fn answer(
        &self,
        request_id: &str,
        sent: &PromptAnswer,
        make: impl FnOnce(&PendingPrompt) -> Result<String, String>,
    ) -> Result<Answered, String> {
        let mut queue = self.lock();
        let Some(at) = queue
            .held
            .iter()
            .position(|held| held.prompt.request_id == request_id)
        else {
            if let Some((_, passed)) = queue.answered.iter().find(|(id, _)| id == request_id) {
                if passed == sent {
                    return Ok(Answered::Again);
                }
                return Err(format!(
                    "先に送った「{}」がもう通っています",
                    answer_label(passed)
                ));
            }
            return Err(if queue.held.is_empty() {
                NO_PENDING.to_string()
            } else {
                STALE_PROMPT.to_string()
            });
        };
        let body = make(&queue.held[at].prompt)?;
        let taken = queue.held.remove(at).expect("直前に在ることを確かめた");
        if taken.reply.send(Reply::Body(body)).is_err() {
            return Err(HOOK_GONE.to_string());
        }
        queue
            .answered
            .push_back((taken.prompt.request_id.clone(), sent.clone()));
        if queue.answered.len() > ANSWERED_KEPT {
            queue.answered.pop_front();
        }
        Ok(Answered::Now(Box::new(taken.prompt)))
    }

    /// 端末の窓と突き合わせる相手（親の会話の、窓と照らせる道具の確認）があるか。
    pub fn wants_window(&self) -> bool {
        self.lock().held.iter().any(|held| {
            held.agent_id.is_none() && prompt_window::binds_tool(&held.prompt.tool_name)
        })
    }

    /// 窓を1回見た結果を当てる。窓は、中身が合う確認の先頭1件にだけ結び付ける。
    /// 合う確認の道具か値が互いに違うとき（窓からは見分けられない）は、どれにも結び付けない。
    ///
    /// 一度見た窓が [`WINDOW_GONE_MS`] 続けて無く、作業中の印か、ほかの確認の窓が出ていたら、
    /// その確認の**表示だけ**を下ろす。受け口は残すので、後から答えも届くし、窓がまた見えれば表示を戻す。
    pub fn observe_window(
        &self,
        window: Option<&PromptWindow>,
        running: bool,
        now: Timestamp,
    ) -> WindowVerdict {
        let mut verdict = WindowVerdict::default();
        let mut queue = self.lock();
        let matching: Vec<usize> = window.map_or_else(Vec::new, |window| {
            queue
                .held
                .iter()
                .enumerate()
                .filter(|(_, held)| held.agent_id.is_none() && window.matches(&held.prompt))
                .map(|(at, _)| at)
                .collect()
        });
        let bound = matching.first().copied().filter(|first| {
            let first = &queue.held[*first].prompt;
            matching.iter().all(|at| {
                let other = &queue.held[*at].prompt;
                other.tool_name == first.tool_name && other.tool_input == first.tool_input
            })
        });
        for (at, held) in queue.held.iter_mut().enumerate() {
            if Some(at) == bound {
                held.window.seen = true;
                held.window.missing_since = None;
                if held.window.hidden {
                    held.window.hidden = false;
                    verdict.restored.push(held.prompt.request_id.clone());
                }
                if let Some(window) = window {
                    verdict.noticed |= window.fill(&mut held.prompt.notice, now);
                }
                continue;
            }
            if bound.is_none() && matching.contains(&at) {
                held.window.missing_since = None;
                continue;
            }
            if !held.window.seen || held.window.hidden {
                continue;
            }
            let since = *held.window.missing_since.get_or_insert(now);
            if (running || !matching.is_empty()) && now.saturating_sub(since) >= WINDOW_GONE_MS {
                held.window.hidden = true;
                verdict.hidden.push(held.prompt.request_id.clone());
            }
        }
        verdict
    }
}

impl Session {
    /// 端末の窓を見て、親の会話の確認に理由と残り時間を足し、端末で答えられた表示を下ろす。
    ///
    /// 突き合わせる確認が無ければ画面を描かない。描き直すのは端末が動いたときだけ。
    pub(super) fn watch_prompt_window(&self, now: Timestamp) {
        if !self.prompt.wants_window() {
            return;
        }
        let verdict = {
            let mark = self.scrollback_mark();
            let mut screen = self.prompt.screen.lock().expect("ロックが壊れていない");
            let stale = screen.as_ref().is_none_or(|(read, _, _)| *read != mark);
            if stale {
                let (window, running) = self.read_prompt_window();
                *screen = Some((mark, window, running));
            }
            let (_, window, running) = screen.as_ref().expect("直前に読んだ");
            self.prompt.observe_window(window.as_ref(), *running, now)
        };
        if !verdict.changed() {
            return;
        }
        for request_id in &verdict.hidden {
            tracing::info!(
                card_id = %self.card_id,
                %request_id,
                reason = "screen_answered",
                "端末の確認の窓が消えたので、確認の表示を下ろしました（受け口は残します）"
            );
        }
        for request_id in &verdict.restored {
            tracing::info!(
                card_id = %self.card_id,
                %request_id,
                "端末の確認の窓がまた見えたので、確認の表示を戻しました"
            );
        }
        self.sync_prompt_meta(self.events.as_ref());
        let shown = self.prompt.has_shown();
        let moved = {
            let mut meta = self.meta.lock().expect("ロックが壊れていない");
            let next = match meta.status {
                SessionStatus::WaitingPermission if !shown && !verdict.hidden.is_empty() => {
                    Some(SessionStatus::Working)
                }
                SessionStatus::Working if !verdict.restored.is_empty() => {
                    Some(SessionStatus::WaitingPermission)
                }
                _ => None,
            };
            if let Some(next) = next {
                meta.status = next;
                meta.last_activity_at = now;
            }
            next.is_some()
        };
        if moved {
            let (status, subagent_active, last_activity_at) = self.status_snapshot();
            self.events.emit(ServerMessage::Status {
                card_id: self.card_id,
                status,
                subagent_active,
                last_activity_at,
                op: None,
            });
        }
    }

    fn read_prompt_window(&self) -> (Option<PromptWindow>, bool) {
        let (cols, rows) = *self.terminal_size.lock().expect("ロックが壊れていない");
        let payload = self.ring.lock().expect("ロックが壊れていない").snapshot();
        let parser = activity::render_parser(&payload, cols, rows);
        let lines: Vec<String> = parser
            .screen()
            .rows(0, cols.max(1))
            .map(|line| line.trim_end().to_string())
            .collect();
        let running = lines.iter().any(|line| activity::is_running_line(line));
        (
            prompt_window::read_window(&lines, usize::from(cols.max(1))),
            running,
        )
    }
}

/// 受け口が確認の返事を待つための手。**落とされたら、確認を消す。**
///
/// フックのプロセスが切れる（ターミナルで「No」と答えた）と、axum は受け口の処理を
/// 打ち切って、待っている `async` を落とす。その落ちる瞬間に、この手が確認を
/// 「フックが切れた」として消す（画面に出たままの確認を残さないため）。
pub struct PromptWaiter {
    receiver: oneshot::Receiver<Reply>,
    guard: PromptGuard,
}

struct PromptGuard {
    manager: Arc<SessionManager>,
    session: Arc<Session>,
    request_id: String,
    armed: bool,
}

impl Drop for PromptGuard {
    fn drop(&mut self) {
        if self.armed {
            self.manager
                .close_prompt(&self.session, Some(&self.request_id), PromptEnd::HookClosed);
        }
    }
}

impl PromptWaiter {
    pub(super) fn new(
        manager: Arc<SessionManager>,
        session: Arc<Session>,
        request_id: String,
        receiver: oneshot::Receiver<Reply>,
    ) -> Self {
        Self {
            receiver,
            guard: PromptGuard {
                manager,
                session,
                request_id,
                armed: true,
            },
        }
    }

    /// 返事を待つ。`limit` を過ぎたら確認を消して [`Reply::Gone`]。
    pub async fn wait(mut self, limit: Duration) -> Reply {
        let reply = match tokio::time::timeout(limit, &mut self.receiver).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => Reply::Gone,
            Err(_) => {
                self.guard.manager.close_prompt(
                    &self.guard.session,
                    Some(&self.guard.request_id),
                    PromptEnd::Timeout(limit),
                );
                Reply::Gone
            }
        };
        self.guard.armed = false;
        reply
    }
}

/// 答える先の確認が無いときの断り文。
pub const NO_PENDING: &str =
    "答えを待っている確認はありません（ターミナルで答えられたか、時間切れです）";

/// 答えを返す先のフックがもう切れていたときの断り文（ターミナルで答えられた・フックが落ちた）。
pub const HOOK_GONE: &str =
    "答えを渡せませんでした（ターミナルで答えられたか、確認を待つフックがもう切れています）";

/// 要求 ID が合わないときの断り文。
pub const STALE_PROMPT: &str =
    "この確認はもう古くなっています（別の確認に替わったか、終わっています）";

/// フックの入力（`PermissionRequest`）から、画面に出す確認を作る。
///
/// `tool_name` が無い入力は確認として扱えないので `None`。
pub fn pending_from_payload(payload: &Value) -> Option<PendingPrompt> {
    let tool_name = payload
        .get("tool_name")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())?
        .to_string();
    let suggestions = payload
        .get("permission_suggestions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Some(PendingPrompt {
        request_id: uuid::Uuid::new_v4().simple().to_string(),
        kind: PromptKind::from_tool(&tool_name),
        tool_name,
        tool_input: payload.get("tool_input").cloned().unwrap_or(Value::Null),
        suggestions,
        permission_mode: payload
            .get("permission_mode")
            .and_then(Value::as_str)
            .map(str::to_string),
        requested_at: now_ms(),
        agent_type: agent_of(payload).and_then(|_| {
            payload
                .get("agent_type")
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
                .map(str::to_string)
        }),
        subagent: agent_of(payload).is_some(),
        waiting: 0,
        notice: None,
    })
}

fn envelope(decision: Value) -> Value {
    json!({
        "hookSpecificOutput": {
            "hookEventName": "PermissionRequest",
            "decision": decision,
        }
    })
}

fn mismatch(prompt: &PendingPrompt, answer: &PromptAnswer) -> String {
    format!(
        "この確認（{}）には「{}」で答えられません",
        prompt.kind.as_str(),
        answer.as_str()
    )
}

/// 質問の答えを、`answers` の辞書（質問文 → 値）にする。複数は `", "` で繋ぐ。
///
/// **全部の質問に答えがあること・単一選択は値が1つだけ・同じ質問や同じ値の重複が無いこと**を
/// 確かめる（一部の質問だけの答えで、確認が確定してしまわないため）。満たさなければ、何が
/// 足りないか・多いかを言って断る（確認は残る）。
fn question_answers(
    prompt: &PendingPrompt,
    answers: &[QuestionAnswer],
) -> Result<Map<String, Value>, String> {
    if answers.is_empty() {
        return Err("答えが1つもありません".to_string());
    }
    let asked: Vec<(&str, bool)> = prompt
        .tool_input
        .get("questions")
        .and_then(Value::as_array)
        .map(|questions| {
            questions
                .iter()
                .filter_map(|question| {
                    let text = question.get("question").and_then(Value::as_str)?;
                    let multi = question
                        .get("multiSelect")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    Some((text, multi))
                })
                .collect()
        })
        .unwrap_or_default();
    let mut map = Map::new();
    for answer in answers {
        let known = asked.iter().find(|(text, _)| *text == answer.question);
        if !asked.is_empty() && known.is_none() {
            return Err(format!(
                "聞かれていない質問への答えです：{}",
                answer.question
            ));
        }
        if map.contains_key(&answer.question) {
            return Err(format!(
                "同じ質問への答えが2つあります：{}",
                answer.question
            ));
        }
        if answer.values.is_empty() || answer.values.iter().all(|value| value.is_empty()) {
            return Err(format!("選択が空です：{}", answer.question));
        }
        if let Some((_, multi)) = known
            && !multi
            && answer.values.len() != 1
        {
            return Err(format!(
                "複数は選べない質問です（1つだけ選んでください）：{}",
                answer.question
            ));
        }
        let mut seen: Vec<&str> = Vec::new();
        for value in &answer.values {
            if seen.contains(&value.as_str()) {
                return Err(format!(
                    "同じ値が重ねて選ばれています（{value}）：{}",
                    answer.question
                ));
            }
            seen.push(value);
        }
        map.insert(answer.question.clone(), json!(answer.values.join(", ")));
    }
    let missing: Vec<&str> = asked
        .iter()
        .map(|(text, _)| *text)
        .filter(|text| !map.contains_key(*text))
        .collect();
    if !missing.is_empty() {
        return Err(format!(
            "まだ答えていない質問があります（全部の質問に答えてください）：{}",
            missing.join(" ／ ")
        ));
    }
    Ok(map)
}

/// 拒否したのが利用者だと Claude に伝える文。
///
/// 文を付けないと、Claude Code は「Permission denied by hook」とだけ伝え、Claude は
/// 「フックに止められた」と読む（2.1.358 で実測）。言い回しは、端末で拒否したときの文に合わせる。
fn denial_text(reason: Option<&str>, subagent: bool) -> String {
    let rejected = "The user doesn't want to proceed with this tool use. The user rejected it themselves; this was not an automatic block.";
    match reason.map(str::trim).filter(|reason| !reason.is_empty()) {
        Some(reason) => format!("{rejected} The user said: {reason}"),
        None if subagent => format!(
            "{rejected} Do not retry it. Try a different approach, or report to your caller that the user rejected it."
        ),
        None => format!(
            "{rejected} STOP what you are doing and wait for the user to tell you how to proceed."
        ),
    }
}

/// 画面の答えを、フックが標準出力へ返す JSON（文字列）に直す。
///
/// | 確認の種類 | 受け付ける答え | 返す形 |
/// |---|---|---|
/// | 質問 | `question` | `allow`＋`updatedInput`（元の入力＋`answers`） |
/// | 権限 | `allow` | `allow`（`suggestion` があれば `updatedPermissions`） |
/// | プラン | `plan_approve` | `allow`＋`updatedInput`（元の入力）＋`updatedPermissions`（`setMode`） |
/// | プラン | `plan_revise` | `deny`＋`message` |
/// | どれでも | `deny` | `deny`＋`message`（利用者が断ったことと理由。[`denial_text`]）・`interrupt` |
///
/// **種類に合わない答えは `Err`**（古い画面や作り間違いで、質問を「許可」しないため）。
pub fn build_reply(prompt: &PendingPrompt, answer: &PromptAnswer) -> Result<String, String> {
    let decision = match (prompt.kind, answer) {
        (PromptKind::Question, PromptAnswer::Question { answers }) => {
            let mut input = match &prompt.tool_input {
                Value::Object(map) => map.clone(),
                _ => Map::new(),
            };
            input.insert(
                "answers".to_string(),
                Value::Object(question_answers(prompt, answers)?),
            );
            json!({ "behavior": "allow", "updatedInput": Value::Object(input) })
        }
        (PromptKind::Permission, PromptAnswer::Allow { suggestion }) => {
            let mut decision = json!({ "behavior": "allow" });
            if let Some(index) = suggestion {
                let chosen = prompt.suggestions.get(*index as usize).ok_or_else(|| {
                    format!(
                        "候補 {index} はありません（候補は {} 件です）",
                        prompt.suggestions.len()
                    )
                })?;
                decision["updatedPermissions"] = json!([chosen]);
            }
            decision
        }
        (PromptKind::Plan, PromptAnswer::PlanApprove { mode }) => {
            let mode = match mode {
                PlanApproveMode::Auto => "auto",
                PlanApproveMode::Manual => "default",
            };
            json!({
                "behavior": "allow",
                "updatedInput": prompt.tool_input,
                "updatedPermissions": [
                    { "type": "setMode", "mode": mode, "destination": "session" }
                ],
            })
        }
        (PromptKind::Plan, PromptAnswer::PlanRevise { message }) => {
            if message.trim().is_empty() {
                return Err("修正の依頼が空です".to_string());
            }
            json!({ "behavior": "deny", "message": message })
        }
        (_, PromptAnswer::Deny { message, interrupt }) => {
            let mut decision = json!({
                "behavior": "deny",
                "message": denial_text(message.as_deref(), prompt.subagent),
            });
            if *interrupt {
                decision["interrupt"] = json!(true);
            }
            decision
        }
        _ => return Err(mismatch(prompt, answer)),
    };
    serde_json::to_string(&envelope(decision))
        .map_err(|err| format!("答えを組み立てられませんでした: {err}"))
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    fn 質問() -> PendingPrompt {
        pending_from_payload(&json!({
            "tool_name": "AskUserQuestion",
            "tool_input": {
                "questions": [
                    {"question": "好きな果物は？", "header": "果物", "multiSelect": true,
                     "options": [{"label": "りんご"}, {"label": "みかん"}]},
                    {"question": "色は？", "header": "色", "multiSelect": false,
                     "options": [{"label": "赤"}, {"label": "青"}]}
                ]
            },
            "permission_mode": "default"
        }))
        .expect("作れること")
    }

    fn 権限() -> PendingPrompt {
        pending_from_payload(&json!({
            "tool_name": "Bash",
            "tool_input": {"command": "ls -la", "description": "一覧"},
            "permission_suggestions": [
                {"type": "addDirectories", "directories": ["/work"], "destination": "session"},
                {"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": "ls *"}],
                 "behavior": "allow", "destination": "localSettings"}
            ]
        }))
        .expect("作れること")
    }

    fn プラン() -> PendingPrompt {
        pending_from_payload(&json!({
            "tool_name": "ExitPlanMode",
            "tool_input": {"plan": "1. やる", "planFilePath": "/tmp/plan.md"}
        }))
        .expect("作れること")
    }

    fn 読む(text: &str) -> Value {
        serde_json::from_str(text).expect("JSON であること")
    }

    fn 決定(text: &str) -> Value {
        let value = 読む(text);
        assert_eq!(
            value["hookSpecificOutput"]["hookEventName"],
            "PermissionRequest"
        );
        value["hookSpecificOutput"]["decision"].clone()
    }

    #[test]
    fn 種類はツール名から決まる() {
        assert_eq!(質問().kind, PromptKind::Question);
        assert_eq!(権限().kind, PromptKind::Permission);
        assert_eq!(プラン().kind, PromptKind::Plan);
        assert_eq!(
            pending_from_payload(&json!({"tool_name": "mcp__x__y"}))
                .unwrap()
                .kind,
            PromptKind::Permission
        );
    }

    #[test]
    fn 入力から確認を組み立てる() {
        let prompt = 権限();
        assert_eq!(prompt.tool_name, "Bash");
        assert_eq!(prompt.tool_input["command"], "ls -la");
        assert_eq!(prompt.suggestions.len(), 2);
        assert_eq!(prompt.request_id.len(), 32);
        assert!(prompt.requested_at > 0);
        assert_eq!(質問().permission_mode.as_deref(), Some("default"));
        assert_eq!(権限().permission_mode, None);
        assert!(質問().suggestions.is_empty());
        assert_ne!(権限().request_id, 権限().request_id, "毎回新しく採番する");
    }

    #[test]
    fn ツール名の無い入力は確認にならない() {
        assert!(pending_from_payload(&json!({})).is_none());
        assert!(pending_from_payload(&json!({"tool_name": ""})).is_none());
        assert!(pending_from_payload(&Value::Null).is_none());
    }

    #[test]
    fn 質問の答えは元の入力に_answers_を足して返す() {
        let prompt = 質問();
        let reply = build_reply(
            &prompt,
            &PromptAnswer::Question {
                answers: vec![
                    QuestionAnswer {
                        question: "好きな果物は？".to_string(),
                        values: vec!["りんご".to_string(), "みかん".to_string()],
                    },
                    QuestionAnswer {
                        question: "色は？".to_string(),
                        values: vec!["ドリアン色".to_string()],
                    },
                ],
            },
        )
        .expect("組み立てられること");
        let decision = 決定(&reply);
        assert_eq!(decision["behavior"], "allow");
        assert_eq!(
            decision["updatedInput"]["questions"],
            prompt.tool_input["questions"]
        );
        assert_eq!(
            decision["updatedInput"]["answers"],
            json!({"好きな果物は？": "りんご, みかん", "色は？": "ドリアン色"})
        );
    }

    #[test]
    fn 許可は候補なしと候補ありで返す形が違う() {
        let prompt = 権限();
        let plain =
            決定(&build_reply(&prompt, &PromptAnswer::Allow { suggestion: None }).unwrap());
        assert_eq!(plain, json!({"behavior": "allow"}));

        let chosen = 決定(
            &build_reply(
                &prompt,
                &PromptAnswer::Allow {
                    suggestion: Some(1),
                },
            )
            .unwrap(),
        );
        assert_eq!(chosen["behavior"], "allow");
        assert_eq!(chosen["updatedPermissions"], json!([prompt.suggestions[1]]));
    }

    #[test]
    fn 拒否は利用者が断ったことと理由を伝える() {
        let deny = |prompt: &PendingPrompt, message: Option<&str>, interrupt: bool| {
            決定(
                &build_reply(
                    prompt,
                    &PromptAnswer::Deny {
                        message: message.map(str::to_string),
                        interrupt,
                    },
                )
                .unwrap(),
            )
        };
        let text = |decision: &Value| decision["message"].as_str().unwrap().to_string();
        let prompt = 権限();

        for bare in [deny(&prompt, None, false), deny(&prompt, Some(" "), false)] {
            assert_eq!(bare["behavior"], "deny");
            assert!(
                text(&bare).starts_with("The user doesn't want to proceed with this tool use.")
            );
            assert!(text(&bare).contains("wait for the user"));
            assert_eq!(bare.get("interrupt"), None);
        }

        let full = deny(&prompt, Some("やめて"), true);
        assert!(text(&full).ends_with("The user said: やめて"));
        assert_eq!(full["interrupt"], true);

        let mut helper = 権限();
        helper.subagent = true;
        assert!(
            text(&deny(&helper, None, false)).contains("report to your caller"),
            "作業役は利用者を待てないので、親へ返させる"
        );
    }

    #[test]
    fn プランの承認は元の入力と権限モードを返す() {
        let prompt = プラン();
        for (mode, expected) in [
            (PlanApproveMode::Auto, "auto"),
            (PlanApproveMode::Manual, "default"),
        ] {
            let decision =
                決定(&build_reply(&prompt, &PromptAnswer::PlanApprove { mode }).unwrap());
            assert_eq!(decision["behavior"], "allow");
            assert_eq!(decision["updatedInput"], prompt.tool_input);
            assert_eq!(
                decision["updatedPermissions"],
                json!([{"type": "setMode", "mode": expected, "destination": "session"}])
            );
        }
    }

    #[test]
    fn プランの修正依頼は拒否で理由を返す() {
        let decision = 決定(
            &build_reply(
                &プラン(),
                &PromptAnswer::PlanRevise {
                    message: "もっと小さく".to_string(),
                },
            )
            .unwrap(),
        );
        assert_eq!(
            decision,
            json!({"behavior": "deny", "message": "もっと小さく"})
        );
        assert!(
            build_reply(
                &プラン(),
                &PromptAnswer::PlanRevise {
                    message: "  ".to_string()
                }
            )
            .is_err(),
            "空の修正依頼は断る"
        );
    }

    #[test]
    fn 種類に合わない答えは断る() {
        let allow = PromptAnswer::Allow { suggestion: None };
        let question = PromptAnswer::Question {
            answers: vec![QuestionAnswer {
                question: "x".to_string(),
                values: vec!["y".to_string()],
            }],
        };
        let approve = PromptAnswer::PlanApprove {
            mode: PlanApproveMode::Auto,
        };
        let revise = PromptAnswer::PlanRevise {
            message: "m".to_string(),
        };
        for (prompt, answers) in [
            (質問(), vec![&allow, &approve, &revise]),
            (権限(), vec![&question, &approve, &revise]),
            (プラン(), vec![&allow, &question]),
        ] {
            for answer in answers {
                assert!(
                    build_reply(&prompt, answer).is_err(),
                    "{} に {} で答えられてはいけない",
                    prompt.kind.as_str(),
                    answer.as_str()
                );
            }
        }
    }

    #[test]
    fn 範囲外の候補と聞かれていない質問と空の選択は断る() {
        assert!(
            build_reply(
                &権限(),
                &PromptAnswer::Allow {
                    suggestion: Some(2)
                }
            )
            .is_err(),
            "候補は2件しかない"
        );
        assert!(
            build_reply(
                &権限(),
                &PromptAnswer::Allow {
                    suggestion: Some(1)
                }
            )
            .is_ok(),
            "境界の1件目は通る"
        );
        let ask = |question: &str, values: Vec<&str>| PromptAnswer::Question {
            answers: vec![QuestionAnswer {
                question: question.to_string(),
                values: values.into_iter().map(str::to_string).collect(),
            }],
        };
        assert!(build_reply(&質問(), &ask("知らない質問", vec!["a"])).is_err());
        assert!(build_reply(&質問(), &ask("色は？", vec![])).is_err());
        assert!(build_reply(&質問(), &ask("色は？", vec![""])).is_err());
        assert!(
            build_reply(&質問(), &PromptAnswer::Question { answers: vec![] }).is_err(),
            "答えが1つも無い"
        );
    }

    #[test]
    fn 質問は全部に答えがそろい単一選択は1つだけで重複が無いときだけ通る() {
        let ask = |answers: Vec<(&str, Vec<&str>)>| PromptAnswer::Question {
            answers: answers
                .into_iter()
                .map(|(question, values)| QuestionAnswer {
                    question: question.to_string(),
                    values: values.into_iter().map(str::to_string).collect(),
                })
                .collect(),
        };
        let partial = build_reply(&質問(), &ask(vec![("好きな果物は？", vec!["りんご"])]))
            .expect_err("残りの質問が未回答なら断る");
        assert!(partial.contains("色は？"), "足りない質問を言う: {partial}");
        let two = build_reply(
            &質問(),
            &ask(vec![
                ("好きな果物は？", vec!["りんご"]),
                ("色は？", vec!["赤", "青"]),
            ]),
        )
        .expect_err("単一選択に2つは断る");
        assert!(two.contains("色は？"), "{two}");
        let dup = build_reply(
            &質問(),
            &ask(vec![
                ("好きな果物は？", vec!["りんご", "りんご"]),
                ("色は？", vec!["赤"]),
            ]),
        )
        .expect_err("重複は断る");
        assert!(dup.contains("りんご"), "{dup}");
        let twice = build_reply(
            &質問(),
            &ask(vec![
                ("好きな果物は？", vec!["りんご"]),
                ("好きな果物は？", vec!["みかん"]),
                ("色は？", vec!["赤"]),
            ]),
        )
        .expect_err("同じ質問を2回は断る");
        assert!(twice.contains("2つ"), "{twice}");
        assert!(
            build_reply(
                &質問(),
                &ask(vec![
                    ("好きな果物は？", vec!["りんご", "みかん"]),
                    ("色は？", vec!["赤"]),
                ]),
            )
            .is_ok(),
            "全部に答えがそろえば通る"
        );
    }

    #[test]
    fn 質問は拒否もできる() {
        let decision = 決定(
            &build_reply(
                &質問(),
                &PromptAnswer::Deny {
                    message: None,
                    interrupt: false,
                },
            )
            .unwrap(),
        );
        assert_eq!(decision["behavior"], "deny");
    }

    #[test]
    fn 受け口は答えの本文を受け取る() {
        let cell = PromptCell::default();
        let prompt = 権限();
        let request_id = prompt.request_id.clone();
        let mut receiver = cell.open(prompt, None);
        assert!(receiver.try_recv().is_err(), "答えるまでは何も来ない");

        let taken = 許可する(&cell, &request_id);
        assert!(matches!(taken, Answered::Now(ref p) if p.request_id == request_id));
        match receiver.try_recv().expect("返事が来ていること") {
            Reply::Body(text) => assert_eq!(決定(&text)["behavior"], "allow"),
            Reply::Gone => panic!("本文が来るはず"),
        }
        assert!(cell.current().is_none(), "答えたら確認は消える");
    }

    fn 許可する(cell: &PromptCell, request_id: &str) -> Answered {
        let allow = PromptAnswer::Allow { suggestion: None };
        cell.answer(request_id, &allow, |prompt| build_reply(prompt, &allow))
            .expect("答えられること")
    }

    #[test]
    fn 要求idが違えば答えを捨てて確認は残す() {
        let cell = PromptCell::default();
        let prompt = 権限();
        let mut receiver = cell.open(prompt.clone(), None);
        let err = cell
            .answer(
                "古いid",
                &PromptAnswer::Allow { suggestion: None },
                |_| Ok("{}".to_string()),
            )
            .expect_err("断られること");
        assert_eq!(err, STALE_PROMPT);
        assert_eq!(cell.current(), Some(prompt));
        assert!(receiver.try_recv().is_err(), "受け口には何も流れない");
    }

    #[test]
    fn 受け口がもう切れていたら答えは渡せず断る() {
        let cell = PromptCell::default();
        let prompt = 権限();
        let id = prompt.request_id.clone();
        let receiver = cell.open(prompt, None);
        drop(receiver);
        let err = cell
            .answer(&id, &PromptAnswer::Allow { suggestion: None }, |_| {
                Ok("{}".to_string())
            })
            .expect_err("渡せなかったと断ること");
        assert_eq!(err, HOOK_GONE);
        assert!(cell.current().is_none(), "切れた確認は残さない");
    }

    #[test]
    fn 確認が無いときの答えは断る() {
        let cell = PromptCell::default();
        assert_eq!(
            cell.answer("x", &PromptAnswer::Allow { suggestion: None }, |_| Ok(
                "{}".to_string()
            ))
            .unwrap_err(),
            NO_PENDING
        );
    }

    #[test]
    fn 種類に合わない答えのときも確認は残る() {
        let cell = PromptCell::default();
        let prompt = 質問();
        let id = prompt.request_id.clone();
        let mut receiver = cell.open(prompt, None);
        assert!(
            cell.answer(&id, &PromptAnswer::Allow { suggestion: None }, |prompt| {
                build_reply(prompt, &PromptAnswer::Allow { suggestion: None })
            })
            .is_err()
        );
        assert!(cell.current().is_some());
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn 同じ持ち主でも別の持ち主でも届いた順に並び先頭と残りの件数を出す() {
        let cell = PromptCell::default();
        let prompts = [権限(), プラン(), 質問()];
        let mut receivers: Vec<_> = prompts
            .iter()
            .enumerate()
            .map(|(at, prompt)| cell.open(prompt.clone(), (at == 1).then(|| "sub".to_string())))
            .collect();
        let head = cell.current().expect("先頭");
        assert_eq!(head.request_id, prompts[0].request_id);
        assert_eq!(head.waiting, 2);
        for receiver in &mut receivers {
            assert!(receiver.try_recv().is_err(), "誰も追い出されない");
        }
        assert!(cell.close(&prompts[1].request_id).is_some(), "真ん中を外す");
        assert!(matches!(receivers[1].try_recv(), Ok(Reply::Gone)));
        let head = cell.current().expect("先頭");
        assert_eq!(head.request_id, prompts[0].request_id, "先頭は動かない");
        assert_eq!(head.waiting, 1);
        許可する(&cell, &prompts[0].request_id);
        let head = cell.current().expect("次が出る");
        assert_eq!(head.request_id, prompts[2].request_id);
        assert_eq!(head.waiting, 0);
    }

    #[test]
    fn 列の途中の確認にも答えられる() {
        let cell = PromptCell::default();
        let first = 権限();
        let second = 権限();
        let mut a = cell.open(first.clone(), None);
        let mut b = cell.open(second.clone(), Some("sub".to_string()));
        許可する(&cell, &second.request_id);
        assert!(matches!(b.try_recv(), Ok(Reply::Body(_))));
        assert!(a.try_recv().is_err());
        assert_eq!(cell.current().map(|p| p.request_id), Some(first.request_id));
    }

    #[test]
    fn 同じ答えがもう一度届いたら成功と分かり覚えるのは直近の16件() {
        let cell = PromptCell::default();
        let allow = PromptAnswer::Allow { suggestion: None };
        let ids: Vec<String> = (0..17)
            .map(|_| {
                let prompt = 権限();
                let id = prompt.request_id.clone();
                let receiver = cell.open(prompt, None);
                許可する(&cell, &id);
                drop(receiver);
                id
            })
            .collect();
        assert!(matches!(
            cell.answer(&ids[16], &allow, |_| Err("呼ばれない".to_string())),
            Ok(Answered::Again)
        ));
        assert!(matches!(
            cell.answer(&ids[1], &allow, |_| Err("呼ばれない".to_string())),
            Ok(Answered::Again)
        ));
        assert_eq!(
            cell.answer(&ids[0], &allow, |_| Ok("{}".to_string()))
                .unwrap_err(),
            NO_PENDING
        );
    }

    #[test]
    fn もう答えた確認に違う答えが届いたら断って先に通った答えを言う() {
        let cell = PromptCell::default();
        let prompt = 権限();
        let id = prompt.request_id.clone();
        let _receiver = cell.open(prompt, None);
        許可する(&cell, &id);
        let deny = PromptAnswer::Deny {
            message: None,
            interrupt: false,
        };
        assert_eq!(
            cell.answer(&id, &deny, |_| Err("呼ばれない".to_string()))
                .map(|answered| matches!(answered, Answered::Again)),
            Err("先に送った「許可」がもう通っています".to_string())
        );
    }

    #[test]
    fn 閉じるときは要求idが合う1件だけを取り出し全部閉じれば空になる() {
        let cell = PromptCell::default();
        let prompt = 権限();
        let id = prompt.request_id.clone();
        let mut receiver = cell.open(prompt, None);
        assert!(cell.close("別のid").is_none(), "別の確認は消さない");
        assert!(cell.current().is_some());
        assert_eq!(cell.close(&id).map(|p| p.request_id), Some(id));
        assert!(matches!(receiver.try_recv().unwrap(), Reply::Gone));
        let mut a = cell.open(権限(), None);
        let mut b = cell.open(権限(), Some("sub".to_string()));
        assert_eq!(cell.close_all().len(), 2);
        assert!(matches!(a.try_recv(), Ok(Reply::Gone)));
        assert!(matches!(b.try_recv(), Ok(Reply::Gone)));
        assert!(cell.is_empty());
    }

    #[test]
    fn 終わりの合図は持ち主ごとに効き道具の前フックでは終わらない() {
        let cell = PromptCell::default();
        let parent = 権限();
        let child = 権限();
        let _a = cell.open(parent.clone(), None);
        let _b = cell.open(child.clone(), Some("sub-1".to_string()));
        let both = vec![parent.request_id.clone(), child.request_id.clone()];
        let ended = |event, payload: Value| cell.request_ended_by_hook(event, &payload);
        for event in [
            HookEvent::Stop,
            HookEvent::StopFailure,
            HookEvent::UserPromptSubmit,
        ] {
            assert_eq!(
                ended(event, json!({})),
                std::slice::from_ref(&parent.request_id)
            );
        }
        assert_eq!(ended(HookEvent::SessionEnd, json!({})), both);
        assert_eq!(
            ended(HookEvent::SubagentStop, json!({"agent_id": "sub-1"})),
            std::slice::from_ref(&child.request_id)
        );
        assert!(ended(HookEvent::SubagentStop, json!({"agent_id": "sub-2"})).is_empty());
        assert!(ended(HookEvent::SubagentStop, json!({})).is_empty());
        let other = json!({"tool_name": "Read", "tool_input": {"file_path": "/a"}});
        assert!(ended(HookEvent::PreToolUse, other).is_empty());
        let same = json!({"tool_name": parent.tool_name, "tool_input": parent.tool_input});
        assert!(ended(HookEvent::PreToolUse, same.clone()).is_empty());
        assert_eq!(
            ended(HookEvent::PostToolUse, same),
            std::slice::from_ref(&parent.request_id)
        );
    }

    #[test]
    fn 同じ呼び出しが2件並んでいても道具の後フックは1件だけ外す() {
        let cell = PromptCell::default();
        let first = 権限();
        let second = 権限();
        let _a = cell.open(first.clone(), None);
        let _b = cell.open(second, None);
        let same = json!({"tool_name": first.tool_name, "tool_input": first.tool_input});
        assert_eq!(
            cell.request_ended_by_hook(HookEvent::PostToolUse, &same),
            [first.request_id]
        );
    }

    #[test]
    fn 端末で答えた質問と計画は答えの足された後フックでも終わる() {
        let question = 質問();
        let mut answered = question.tool_input.clone();
        answered["answers"] = json!({"色は？": "赤"});
        assert!(hook_ends_prompt(
            HookEvent::PostToolUse,
            &json!({"tool_name": "AskUserQuestion", "tool_input": answered}),
            &question,
            None
        ));
        assert!(!hook_ends_prompt(
            HookEvent::PostToolUse,
            &json!({"tool_name": "AskUserQuestion", "tool_input": {"questions": []}}),
            &question,
            None
        ));
        assert!(hook_ends_prompt(
            HookEvent::PostToolUse,
            &json!({"tool_name": "ExitPlanMode", "tool_input": {"plan": "直した"}}),
            &プラン(),
            None
        ));
    }

    fn 窓(command: &str) -> PromptWindow {
        let rule = "─".repeat(40);
        let dashed = "╌".repeat(40);
        let screen = format!(
            "{rule}\n Bash command\n 説明\n{dashed}\n {command}\n{dashed}\n\n │ 理由。\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No"
        );
        let lines: Vec<String> = screen.lines().map(str::to_string).collect();
        prompt_window::read_window(&lines, 40).expect("窓")
    }

    #[test]
    fn 一度見た窓が消えて作業中の印が出たら表示だけを下ろし見えたら戻す() {
        let cell = PromptCell::default();
        let prompt = 権限();
        let id = prompt.request_id.clone();
        let mut receiver = cell.open(prompt, None);
        let shown = 窓("ls -la");
        let gone = |running, now| cell.observe_window(None, running, now);

        assert_eq!(
            gone(true, 0),
            WindowVerdict::default(),
            "見る前の不在は数えない"
        );
        assert_eq!(gone(true, 10_000), WindowVerdict::default());
        assert!(cell.observe_window(Some(&shown), false, 10_000).noticed);
        assert_eq!(
            cell.current().and_then(|p| p.notice).map(|n| n.reason),
            Some(vec!["理由。".to_string()])
        );
        assert_eq!(gone(true, 11_000), WindowVerdict::default());
        assert_eq!(gone(true, 12_499), WindowVerdict::default(), "1.5秒の手前");
        assert_eq!(
            gone(false, 20_000),
            WindowVerdict::default(),
            "作業中でなければ残す"
        );
        assert_eq!(gone(true, 20_000).hidden, std::slice::from_ref(&id));
        assert!(cell.current().is_none());
        assert!(!cell.has_shown());
        assert_eq!(cell.len(), 1, "受け口は残す");
        assert!(receiver.try_recv().is_err(), "返事は返さない");

        let back = cell.observe_window(Some(&shown), false, 21_000);
        assert_eq!(back.restored, std::slice::from_ref(&id));
        assert!(cell.current().is_some());

        gone(true, 30_000);
        assert_eq!(gone(true, 31_500).hidden, std::slice::from_ref(&id));
        許可する(&cell, &id);
        assert!(
            matches!(receiver.try_recv(), Ok(Reply::Body(_))),
            "隠した確認にも答えが届く"
        );
    }

    #[test]
    fn 次の確認の窓に替わったら前の確認の表示は作業中の印が無くても下ろす() {
        let cell = PromptCell::default();
        let first = 権限();
        let mut second = 権限();
        second.request_id = "次".to_string();
        second.tool_input = json!({ "command": "cat memo.md" });
        let gone = first.request_id.clone();
        let _a = cell.open(first, None);
        let _b = cell.open(second, None);

        cell.observe_window(Some(&窓("ls -la")), false, 0);
        let next = 窓("cat memo.md");
        assert!(
            cell.observe_window(Some(&next), false, 1_000)
                .hidden
                .is_empty()
        );
        assert_eq!(
            cell.observe_window(Some(&next), false, 2_500).hidden,
            std::slice::from_ref(&gone)
        );
        assert_eq!(
            cell.current().map(|prompt| prompt.request_id),
            Some("次".to_string())
        );
    }

    #[test]
    fn 合わない窓と作業役の確認には何もしない() {
        let cell = PromptCell::default();
        let _a = cell.open(権限(), Some("sub".to_string()));
        assert!(!cell.wants_window());
        let other = 窓("rm -rf build");
        let _b = cell.open(権限(), None);
        assert!(cell.wants_window());
        assert_eq!(
            cell.observe_window(Some(&other), true, 0),
            WindowVerdict::default()
        );
        assert!(cell.observe_window(Some(&窓("ls -la")), true, 0).noticed);
        assert_eq!(
            cell.current().and_then(|p| p.notice),
            None,
            "先頭は作業役の確認"
        );
    }

    #[test]
    fn 作業役の確認には名前と印が付く() {
        let child = pending_from_payload(&json!({
            "tool_name": "Bash", "agent_id": "a1", "agent_type": "general-purpose"
        }))
        .unwrap();
        assert!(child.subagent);
        assert_eq!(child.agent_type.as_deref(), Some("general-purpose"));
        let named =
            pending_from_payload(&json!({"tool_name": "Bash", "agent_type": "custom"})).unwrap();
        assert!(!named.subagent);
        assert_eq!(
            named.agent_type, None,
            "agent_id の無い確認は親の会話のもの"
        );
    }

    fn 写しの窓(screen: &str) -> PromptWindow {
        let lines: Vec<String> = screen.lines().map(|l| l.trim_end().to_string()).collect();
        prompt_window::read_window(&lines, 120).expect("窓")
    }

    fn 道具の確認(tool: &str, input: Value) -> PendingPrompt {
        pending_from_payload(&json!({"tool_name": tool, "tool_input": input})).expect("作れること")
    }

    fn 端末で答えたら下ろす(screen: &str, tool: &str, input: Value) {
        let cell = PromptCell::default();
        let prompt = 道具の確認(tool, input);
        let id = prompt.request_id.clone();
        let mut receiver = cell.open(prompt, None);
        assert!(cell.wants_window(), "{tool}");
        let shown = 写しの窓(screen);
        cell.observe_window(Some(&shown), false, 10_000);
        cell.observe_window(None, true, 11_000);
        assert_eq!(
            cell.observe_window(None, true, 12_500).hidden,
            std::slice::from_ref(&id),
            "{tool}"
        );
        assert!(cell.current().is_none());
        assert_eq!(cell.len(), 1, "受け口は残す");
        assert!(receiver.try_recv().is_err(), "返事は返さない");
        assert_eq!(
            cell.observe_window(Some(&shown), false, 13_000).restored,
            std::slice::from_ref(&id)
        );
    }

    macro_rules! 写し {
        ($name:literal) => {
            include_str!(concat!("../../../../../fixtures/v2.1.358/screens/", $name))
        };
    }

    #[test]
    fn mcpの窓も一度見えて消えて動き出したら下ろす() {
        端末で答えたら下ろす(
            写し!("permission-mcp-nested.txt"),
            "mcp__notes__create_page",
            json!({"title": "x", "parent": {"type": "page", "id": "p-1"}, "count": 3, "draft": true}),
        );
    }

    #[test]
    fn web検索の窓も一度見えて消えて動き出したら下ろす() {
        端末で答えたら下ろす(
            写し!("permission-websearch.txt"),
            "WebSearch",
            json!({"query": "Rust axum WebSocket broadcast lagged"}),
        );
    }

    #[test]
    fn 読み取りの窓も一度見えて消えて動き出したら下ろす() {
        端末で答えたら下ろす(
            写し!("permission-read.txt"),
            "Read",
            json!({"file_path": "/etc/hostname"}),
        );
    }

    #[test]
    fn スキルの窓も一度見えて消えて動き出したら下ろす() {
        端末で答えたら下ろす(
            写し!("permission-skill.txt"),
            "Skill",
            json!({"skill": "risky"}),
        );
    }

    #[test]
    fn 窓がどちらの確認か決められないときは結び付けず下ろしもしない() {
        let screen = 写し!("permission-mcp-empty.txt");
        let cell = PromptCell::default();
        let first = 道具の確認("mcp__notes__list_pages", json!({}));
        let first_id = first.request_id.clone();
        let _a = cell.open(first, None);
        let shown = 写しの窓(screen);
        cell.observe_window(Some(&shown), false, 0);
        let _b = cell.open(道具の確認("mcp__notes__delete_all", json!({})), None);
        cell.observe_window(Some(&shown), true, 1_000);
        assert_eq!(
            cell.observe_window(Some(&shown), true, 5_000),
            WindowVerdict::default(),
            "同じサーバの別の道具は窓から見分けられない"
        );
        assert_eq!(cell.current().map(|p| p.request_id), Some(first_id));

        let cell = PromptCell::default();
        let _a = cell.open(道具の確認("mcp__notes__list_pages", json!({})), None);
        let _b = cell.open(道具の確認("mcp__notes__delete_all", json!({})), None);
        cell.observe_window(Some(&shown), false, 0);
        cell.observe_window(None, true, 1_000);
        assert_eq!(
            cell.observe_window(None, true, 5_000),
            WindowVerdict::default(),
            "どちらに答えたのか分からない窓が消えても、先頭の確認を下ろさない"
        );

        let cell = PromptCell::default();
        let other = 道具の確認("mcp__notes__list_pages", json!({"limit": 1}));
        let same = 道具の確認("mcp__notes__list_pages", json!({}));
        let same_id = same.request_id.clone();
        let _a = cell.open(other, None);
        let _b = cell.open(same, None);
        cell.observe_window(Some(&shown), false, 0);
        cell.observe_window(None, true, 1_000);
        assert_eq!(
            cell.observe_window(None, true, 3_000).hidden,
            std::slice::from_ref(&same_id),
            "値が違えば別の確認には結び付かない"
        );
    }
}
