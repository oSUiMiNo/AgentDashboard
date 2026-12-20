//! セッションホストが「上へ報告する」口（セルフホスト化設計§2-3）。
//!
//! セッションの状態が変わった・履歴が伸びた・自己修復が動いた——こうした知らせは、
//! ローカルモードでは同じプロセスのブラウザ配信へ、セルフホストモードでは A2S 越しの
//! ダッシュボードサーバへ流れる。**流し先を [`SessionManager`] に焼き付けない**ための
//! 口がこのトレイトになる。
//!
//! [`SessionManager`]: crate::session::SessionManager
//!
//! # 購読も口に含める
//!
//! 報告（[`EventSink::emit`]）だけでなく購読（[`EventSink::subscribe`]）も持たせている。
//! セルフホストモードでも、**同じプロセスの中に購読者が残る**ためである——自己修復は
//! 自分が起こしたセッションの様子を見ながら進む（`selfheal`）。上へ運ぶ実装は、
//! 手元の配信を購読して A2S へ転送する形になる（フェーズ3）。
//!
//! # 取りこぼしは購読者の責任
//!
//! 配信は固定長の待ち行列で、受信が遅れた購読者には `Lagged` が返る。ここで待たない
//! のは、**一覧の更新がセッションの実行を遅らせてはいけない**ため。取りこぼした側は
//! 状態を取り直せばよく、そのための入口（`GET /api/sessions`）は別にある。

use protocol::{
    CardId, TreeNode,
    a2s::KillOutcome,
    ws::{OpId, ServerMessage},
};
use tokio::sync::broadcast;

/// 一覧の更新通知の待ち行列（メッセージ数）。
const EVENT_QUEUE_MESSAGES: usize = 256;

/// パーサが読んだぶんの報告（セルフホスト化設計§6-1）。
///
/// ノードだけでなく「**記録に入ったら進めてよい位置**」を一緒に運ぶ。位置を進めるのは
/// 運び手の仕事で、進めてよいかを知っているのも運び手だけ（ローカルは DB へ書けたとき、
/// セルフホストは ack が返ったとき）。読んだ側がその判断を持てないので、材料を添える。
#[derive(Debug, Clone, PartialEq)]
pub struct TranscriptReport {
    pub card_id: CardId,
    /// 監視している本体トランスクリプトのパス（再開位置の持ち主を決める鍵）
    pub transcript_path: String,
    /// このノードが読まれたファイル（本体、またはサブエージェントのもの）
    pub source: String,
    /// 記録に入ったら進めてよい位置
    pub next_offset: u64,
    pub nodes: Vec<TreeNode>,
}

pub trait EventSink: Send + Sync + 'static {
    /// 1件報告する。**送れなくても失敗として扱わない**（購読者が居ないのは異常ではない）。
    fn emit(&self, event: ServerMessage);

    /// 同じプロセスの中で購読する。
    fn subscribe(&self) -> broadcast::Receiver<ServerMessage>;

    /// 履歴を報告する。
    ///
    /// [`EventSink::emit`] と分けてあるのは、**この経路にだけ「記録に入るまで位置を
    /// 進めない」という約束がある**ため（§6-1）。状態の知らせは最新が上書きするだけで
    /// よいが、履歴は1件でも落ちたら二度と来ない。
    fn report_transcript(&self, report: TranscriptReport);

    /// 巻き戻り（`/rewind`）を報告する。
    ///
    /// 履歴の列の中で順序を保つ必要がある（設計§6-2）ので、[`EventSink::emit`] では
    /// なくこちらを通す。追い越すと、消えたはずの枝がブラウザに残る。
    fn reset_transcript(&self, card_id: CardId);

    /// 別名がこの PC で何に解決されたか、の実測が変わった（設計§13-4）。
    ///
    /// モデルの表は **PC ごとのデータ**で、CLI の版が違えば中身も違う。変化は
    /// 「別名を初めて選んだとき」と「CLI が更新されて解決先が変わったとき」にしか
    /// 起きないので、定期送信はせずここで知らせる。
    ///
    /// **既定は何もしない。** 上へ運ぶ相手が居ない報告先（手元の配信・ローカルモード）では
    /// 表を送る先が無く、`GET /api/settings` がその場で組み立てて返すため。
    fn model_aliases_changed(&self, _aliases: serde_json::Value) {}

    /// 端末エミュレータを常駐させるか（セルフホスト化設計§7-2）。
    ///
    /// # モードの判定をここに置く理由
    ///
    /// 画面を作るのは**セルフホストモードだけ**で、ローカルモードは生バイトを直接配る
    /// （要件5-1）。この2つを分けているのは、他でもない「報告先が誰か」である——
    /// A2S の向こうへ運ぶ実装（[`crate::link::SessionHostLink`]）が居ることが、そのまま
    /// セルフホストモードの定義になっている。設定キーを増やして二重に決めると、
    /// 食い違ったときにどちらが正か分からなくなる。
    ///
    /// 既定が `false` なので、**ローカル側は物理的に作れない**。
    fn screens_enabled(&self) -> bool {
        false
    }

    /// 終了の頼み（番号付き）に、何をしたかを答える（寝ているカードばかりなのに、メモリ不足で
    /// セッションを起こせない 実装レビュー第6回 Astra 1・2）。番号1つにつき1回だけ呼ばれる。
    ///
    /// [`EventSink::emit`] と分けたのは、**運ぶ便が `ServerMessage` に無い**ため。終わったことを
    /// 合否として配るのはサーバで（記録のいまの状態と合わせて決める）、ここは「何をしたか」を
    /// 運ぶだけである。
    ///
    /// **既定を持たせない。** 運び忘れると、CLI は答えを待って時間切れになるだけで、どこにも
    /// 失敗が出ない——実装ごとに運ぶか運ばないかを書かせる。
    fn kill_answered(&self, answer: KillAnswered);

    /// 起こし直しの頼み（番号付き）が実体を作り終えたことを答える（実装レビュー第6回）。番号
    /// 1つにつき1回だけ呼ばれる。失敗の答えは断り（`Error{ops}`）が運ぶので、ここは成功だけ。
    ///
    /// **既定を持たせない**（[`EventSink::kill_answered`] と同じ理由）。
    fn revive_answered(&self, answer: ReviveAnswered);

    /// 確認（[`protocol::PendingPrompt`]）に**答えられる画面が居るか**。
    ///
    /// 居なければ、権限確認のフックは待たずに本文なしで返す（ターミナルのダイアログが
    /// そのまま残る。操作の強化 設計§2-5）。
    ///
    /// **既定は `true`（待つ）。** 画面が居るかを知らない報告先（セルフホストの PC）では、
    /// 待っても害が無い——ターミナルから先に答えれば、後から来る返事は無視され、待ちは
    /// 次のフックで終わる。居ないと**言い切れる**報告先だけが `false` を返す。
    fn prompt_listener_present(&self) -> bool {
        true
    }

    /// 画面のフレーム（0x04 / 0x05）を上へ運ぶ（設計§7-3・§4-3）。
    ///
    /// 組み立て済みのバイナリフレームをそのまま渡す。**揮発**でよい——切断中に捨てても、
    /// 繋ぎ直したときに全画面から送り直すので取り返せる（履歴と違って、画面は
    /// 「いま」しか意味を持たない）。
    fn screen_frame(&self, _frame: Vec<u8>) {}
}

/// 終了の頼みへの答え1件（[`EventSink::kill_answered`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KillAnswered {
    pub card_id: CardId,
    pub op: OpId,
    pub outcome: KillOutcome,
}

/// 起こし直しの頼みへの成功の答え1件（[`EventSink::revive_answered`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReviveAnswered {
    pub card_id: CardId,
    pub op: OpId,
}

/// 記録の持ち主が居ない報告先：プロセス内の配信そのもの。
///
/// # 位置は進めない
///
/// 履歴を配るだけで、再開位置には触らない。**記録に入ったことを確かめる相手が
/// 居ない**（DB もサーバも無い）ので、進めてよいと言える根拠が無いためである。
/// 結果として、この報告先を使うプロセスは次の起動で読み直す——**欠落より重複**（§6-1）。
///
/// 製品の経路（ローカルモードは `agentdashboard_core::local::ReportingSink`、
/// セルフホストは [`crate::link::SessionHostLink`]）は、どちらも記録に入ってから進める。
#[derive(Debug)]
pub struct LocalEventBus {
    events: broadcast::Sender<ServerMessage>,
}

impl LocalEventBus {
    pub fn new() -> Self {
        let (events, _) = broadcast::channel(EVENT_QUEUE_MESSAGES);
        Self { events }
    }
}

impl Default for LocalEventBus {
    fn default() -> Self {
        Self::new()
    }
}

impl EventSink for LocalEventBus {
    fn emit(&self, event: ServerMessage) {
        let _ = self.events.send(event);
    }

    fn subscribe(&self) -> broadcast::Receiver<ServerMessage> {
        self.events.subscribe()
    }

    fn report_transcript(&self, report: TranscriptReport) {
        let _ = self.events.send(ServerMessage::TranscriptAppend {
            card_id: report.card_id,
            nodes: report.nodes,
            snapshot: None,
        });
    }

    fn reset_transcript(&self, card_id: CardId) {
        let _ = self.events.send(ServerMessage::TranscriptReset {
            card_id,
            history_through_ms: None,
        });
    }

    /// **運ぶ相手が居ない。** 答えを待つ CLI は記録の持ち主（サーバ）を通してしか繋がらない。
    /// 同じプロセスの中で見たいときは `SessionManager::subscribe_kill_answers` で見える
    fn kill_answered(&self, _answer: KillAnswered) {}

    /// 運ぶ相手が居ない（[`LocalEventBus::kill_answered`] と同じ）
    fn revive_answered(&self, _answer: ReviveAnswered) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use protocol::CardId;
    use std::sync::{Arc, Mutex};

    fn removed(card_id: CardId) -> ServerMessage {
        ServerMessage::SessionRemoved { card_id }
    }

    #[tokio::test]
    async fn 報告は購読者へ届く() {
        let bus = LocalEventBus::new();
        let mut receiver = bus.subscribe();
        let card_id = CardId::new();

        bus.emit(removed(card_id));

        assert_eq!(receiver.recv().await.unwrap(), removed(card_id));
    }

    #[test]
    fn 購読者が居なくても報告は失敗しない() {
        // 誰も見ていない状態は異常ではない（ブラウザを1枚も開いていないだけ）。
        // ここで失敗を返すと、呼び出し側が「配れなかった」を毎回握り潰すことになる
        let bus = LocalEventBus::new();
        bus.emit(removed(CardId::new()));
    }

    /// 差し替えが効くことを確かめるための、記録するだけの報告先。
    #[derive(Default)]
    struct RecordingSink {
        seen: Mutex<Vec<ServerMessage>>,
        bus: LocalEventBus,
    }

    impl EventSink for RecordingSink {
        fn emit(&self, event: ServerMessage) {
            self.seen.lock().expect("ロックが壊れていない").push(event);
        }

        fn subscribe(&self) -> broadcast::Receiver<ServerMessage> {
            self.bus.subscribe()
        }

        fn report_transcript(&self, report: TranscriptReport) {
            self.seen
                .lock()
                .expect("ロックが壊れていない")
                .push(ServerMessage::TranscriptAppend {
                    card_id: report.card_id,
                    nodes: report.nodes,
                    snapshot: None,
                });
        }

        fn reset_transcript(&self, card_id: CardId) {
            self.seen
                .lock()
                .expect("ロックが壊れていない")
                .push(ServerMessage::TranscriptReset {
                    card_id,
                    history_through_ms: None,
                });
        }

        fn kill_answered(&self, _answer: KillAnswered) {}

        fn revive_answered(&self, _answer: ReviveAnswered) {}
    }

    #[test]
    fn 報告先は差し替えられる() {
        // フェーズ3 でここが A2S 越しの実装に変わる。差し替えられない口を作っても
        // 意味が無いので、**別の実装を実際に通しておく**
        let sink = Arc::new(RecordingSink::default());
        let card_id = CardId::new();

        let as_trait: Arc<dyn EventSink> = Arc::clone(&sink) as Arc<dyn EventSink>;
        as_trait.emit(removed(card_id));

        assert_eq!(
            *sink.seen.lock().expect("ロックが壊れていない"),
            vec![removed(card_id)]
        );
    }
}
