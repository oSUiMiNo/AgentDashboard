use super::Session;
use crate::state::{HookEvent, HookInput};
use protocol::SessionStatus;

const MESSAGE_HEAD_CHARS: usize = 160;
const TITLE_HEAD_CHARS: usize = 80;

fn head(text: &str, limit: usize) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(limit)
        .collect()
}

impl Session {
    pub(super) fn log_notification(
        &self,
        input: &HookInput,
        before: SessionStatus,
        after: SessionStatus,
    ) {
        if input.event != HookEvent::Notification {
            return;
        }
        let message = input.notification_message().unwrap_or_default();
        tracing::info!(
            card_id = %self.card_id,
            kind = "hook",
            event = "Notification",
            notification_type = input.notification_type().unwrap_or("-"),
            notification_title = %head(input.notification_title().unwrap_or_default(), TITLE_HEAD_CHARS),
            notification_message = %head(message, MESSAGE_HEAD_CHARS),
            message_chars = message.chars().count(),
            payload_keys = %input.payload_keys(),
            before = ?before,
            after = ?after,
            "通知を受け取った"
        );
    }
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    #[test]
    fn 文面は空白を畳んで先頭だけを1行にする() {
        let long = format!("Held peer message\n— {}", "あ".repeat(300));
        let text = head(&long, MESSAGE_HEAD_CHARS);
        assert!(text.starts_with("Held peer message — "));
        assert_eq!(text.chars().count(), MESSAGE_HEAD_CHARS);
        assert!(!text.contains('\n'));
        assert_eq!(head("", MESSAGE_HEAD_CHARS), "");
    }
}
