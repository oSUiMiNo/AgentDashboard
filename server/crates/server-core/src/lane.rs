//! カードごとの「会話の行の列の番」。
//!
//! ローカルモードは、会話の行と作り直しを、DB への書き込みの列に並ばせる**前に**画面へ配る
//! （[`crate::registry::SessionRegistry::transcript_ahead`]）。番はカードごとに、
//! 配る順と列へ積む順を揃え、DB を読む側が「まだ書かれていない行」を待てるようにする。

use protocol::{CardId, ws::ServerMessage};
use std::{
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tokio::{sync::watch, time::Instant};

/// DB を読む口が、書き終わるのを待つ上限。
pub(crate) const LINES_WAIT_MAX: Duration = Duration::from_secs(10);

/// 列へ積んだ会話の行（または作り直し）1件。[`crate::registry::SessionRegistry::apply_queued`] が書く。
pub struct QueuedTranscript {
    pub(crate) card_id: CardId,
    pub(crate) message: ServerMessage,
    pub(crate) lane: Arc<Lane>,
    pub(crate) seq: u64,
    pub(crate) shown: bool,
}

impl QueuedTranscript {
    pub fn card_id(&self) -> CardId {
        self.card_id
    }
}

#[derive(Default)]
pub(crate) struct LaneState {
    /// 先に配れず、列の側が配るのを待っている件数。0 でなければ、後続も先に配らない
    behind: u32,
    /// 列へ積んだ番号
    issued: u64,
    /// 最後に積んだ作り直しの番号
    last_reset: u64,
}

impl LaneState {
    pub(crate) fn can_show(&self) -> bool {
        self.behind == 0
    }

    pub(crate) fn issue(&mut self, reset: bool, shown: bool) -> u64 {
        self.issued += 1;
        if reset {
            self.last_reset = self.issued;
        }
        if !shown {
            self.behind += 1;
        }
        self.issued
    }
}

pub(crate) struct Lane {
    state: Mutex<LaneState>,
    /// DB へ書き終えた番号。**書けても書けなくても進める**（待つ側を止めたままにしない）
    written: watch::Sender<u64>,
}

impl Default for Lane {
    fn default() -> Self {
        Self {
            state: Mutex::new(LaneState::default()),
            written: watch::channel(0).0,
        }
    }
}

impl Lane {
    pub(crate) fn lock(&self) -> MutexGuard<'_, LaneState> {
        self.state.lock().expect("ロックが壊れていない")
    }

    /// 列の側が1件を終えた。先に配れなかった1件は、配り終えた後にここで番を返す。
    pub(crate) fn settle(&self, seq: u64, shown: bool) {
        let mut state = self.lock();
        if !shown {
            state.behind -= 1;
        }
        self.written.send_replace(seq);
    }

    /// このカードの行を扱ったことがあり、その全部が画面へ配ってある。
    pub(crate) fn lines_on_screen(&self) -> bool {
        let state = self.lock();
        state.issued > 0 && state.behind == 0
    }

    /// まだ書き終えていない作り直しの番号。
    pub(crate) fn unwritten_reset(&self) -> Option<u64> {
        let last_reset = self.lock().last_reset;
        (last_reset > *self.written.borrow()).then_some(last_reset)
    }

    /// まだ書き終えていない分があれば、いま積んである最後の番号。
    pub(crate) fn unwritten(&self) -> Option<u64> {
        let issued = self.lock().issued;
        (issued > *self.written.borrow()).then_some(issued)
    }

    /// `seq` まで書き終わるのを待つ。`deadline` を過ぎたら `false`。
    pub(crate) async fn written_through(&self, seq: u64, deadline: Instant) -> bool {
        let mut written = self.written.subscribe();
        matches!(
            tokio::time::timeout_at(deadline, written.wait_for(|written| *written >= seq)).await,
            Ok(Ok(_))
        )
    }
}
