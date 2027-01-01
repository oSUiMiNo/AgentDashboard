//! セッション（＝一覧画面の小窓1枚）の管理（設計§6）。
//!
//! [`SessionManager`] がカードの集合を持ち、[`Session`] が1枚分の状態と PTY を持つ。
//! PTY の生々しい扱いは [`pty`]、起動条件の組み立ては [`lifecycle`] に分けてある。
//!
//! # PTY のバイトがブラウザへ届くまで
//!
//! 1. [`pty::PtyProcess`] の専用スレッドが PTY から読み、チャンクを待ち行列へ流す
//! 2. セッションごとの**合流タスク**（[`coalesce_loop`]）が `coalesce_ms` の窓でチャンクを
//!    1つにまとめる。1文字ごとに WebSocket フレームを作ると数が爆発するため
//! 3. まとめたバイトを ①スクロールバック用のリングバッファへ追記 ②配信チャネルへ流す
//! 4. 配信チャネルは [`tokio::sync::broadcast`]。**同じ [`Bytes`] を clone（参照カウントを
//!    増やすだけ）して全購読者へ配る**ので、クライアントが増えてもコピーは増えない
//!
//! broadcast は購読者ごとに固定長の待ち行列を持ち、受信が遅れて溢れた購読者には
//! `Lagged` が返る。これがそのまま「遅いクライアントの検知」になり、検知したら
//! リングバッファのスナップショット（フレーム種別 `0x03`）を送り直して復帰させる。

pub mod account_toml;
pub mod activity;
pub mod asking;
pub mod cwd;
pub mod effort;
pub mod hook_log;
pub mod hooks_settings;
pub mod input;
pub mod lifecycle;
pub mod model;
pub mod permission;
pub mod prompt;
pub mod prompt_window;
pub mod pty;
pub mod relay;
pub mod rewind;
pub mod screen;
pub mod sent_images;

use crate::{
    config::SessionHostConfig,
    events::{EventSink, LocalEventBus, TranscriptReport},
    state::{self, Changed, HookInput},
};
use bytes::Bytes;
use hooks_settings::HookSettings;
use protocol::{
    CardId, ClaudeSessionId, ContextUsage, ModelId, Node, PendingPrompt, PermissionMode, ProjectId,
    PromptAnswer, RateLimits, SessionCost, SessionMeta, SessionStatus, SubagentOutcome, Timestamp,
    TreeNode,
    a2s::KillOutcome,
    frame::{self, FrameKind},
    ipc::ParsedNode,
    ws::{ErrorKind, OpId, ServerMessage},
};
use pty::{PtyExit, PtyProcess};
use std::path::Path;
use std::{
    collections::{BTreeSet, HashMap, HashSet, VecDeque},
    path::PathBuf,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{Semaphore, broadcast, mpsc};

/// 読み取りスレッド → 合流タスクの待ち行列（チャンク数）。
///
/// ここが詰まると読み取りスレッドが待つので、フロー制御の一段目としても働く。深くすると
/// 大量出力を溜め込めてしまい、停止を指示してからも配信が続く時間が延びるため浅くしておく。
const CHUNK_QUEUE: usize = 8;

/// 1フレームに合流させる上限（バイト）。大量出力時にフレームが無制限に育つのを防ぐ。
const MAX_COALESCED_FRAME: usize = 128 * 1024;

/// ターミナル購読1本あたりの配信待ち行列（フレーム数）。
///
/// 8ms 窓なら毎秒 125 フレーム程度なので、およそ1秒分の余裕にあたる。これを超えて
/// 遅れたクライアントはスナップショットで作り直す。
pub const OUTPUT_QUEUE_FRAMES: usize = 128;

/// 起動直後の端末サイズ。ブラウザがターミナルを開いた時点で `resize` が届く。
const INITIAL_COLS: u16 = 80;
const INITIAL_ROWS: u16 = 24;

/// 停滞（ハング）の見張りが一巡する間隔。
///
/// 判定そのもののしきい値は `config.stalled_threshold_secs`（既定120秒）で、こちらは
/// 「何秒おきに見に行くか」。小窓の経過時間表示は1秒刻みなので、同じ粒度にしてある。
const STALLED_SWEEP_INTERVAL: Duration = Duration::from_secs(1);
/// 自動スリープで、**1周に落としてよい枚数の上限**。
///
/// しきい値を超えるカードは**同時に何枚も現れる**（夜のあいだに溜まる）。一斉に落とすと
/// その瞬間に大量のプロセスが死ぬので、1周ぶんを絞って次の周へ回す。
///
/// **ずらすための仕掛けを別に作らずに済む**——見張りは1秒ごとなので、2枚なら30枚でも
/// 15秒かけて順に落ちる。
const AUTO_SLEEP_MAX_PER_SWEEP: usize = 2;

/// 指示の本文を書いてから、確定の CR を書くまでの間（設計§18）。
///
/// 0 にすると2つの書き込みが1回の読み取りにまとまり、TUI が貼り付けの処理で
/// CR まで飲み込む。人の打鍵より十分速く、TUI の取りこぼしより十分遅い値にする。
const INSTRUCTION_SETTLE: Duration = Duration::from_millis(30);
const TYPED_MARKS_WAIT: Duration = Duration::from_secs(1);
const INPUT_BOX_STEP: Duration = Duration::from_millis(100);
const INPUT_BOX_MARK: &[u8] = "❯".as_bytes();
const SUBMIT_LEFT_BEFORE_RETRY: Duration = Duration::from_millis(700);
const SUBMIT_AWAY_SETTLE: Duration = Duration::from_millis(700);
const SUBMIT_AWAY_POLLS: u32 = 2;
const SUBMIT_RETRIES: u32 = 5;
pub const INPUT_BOX_WAIT_REFUSED: &str = "Claude Code の起動がまだ終わっていないので、送っていません。起動が終わってから、もう一度送ってください";
pub const SUBMIT_UNCONFIRMED: &str =
    "文は端末の入力欄に入りましたが、送信が効きませんでした。ターミナルを開いて確かめてください";

pub const REWIND_TERMINAL_INPUT_REFUSED: &str =
    "巻き戻しの操作中なので、終わるまで端末へ送れません";
const REWIND_WAIT_FOR_SENDS: Duration = Duration::from_secs(15);
const REWIND_WAIT_FOR_SENDS_POLL: Duration = Duration::from_millis(20);

/// 入力欄に残った文を1行ずつ消すときの、キーとキーの間の待ち。
const INPUT_ROW_CLEAR_GAP: Duration = Duration::from_millis(30);
const WRITE_SCREEN_WAIT: Duration = Duration::from_secs(5);
const CANCELLED_OPS_KEPT: usize = 256;
pub const DIALOG_OPEN_REFUSED: &str = "確認の画面などが開いていて入力欄が出ていないので、送っていません。先にターミナルでその画面に答えるか閉じてから、送り直してください";
pub const INPUT_CLEAR_REFUSED: &str = "端末の入力欄に残っていた文を消せないので、送っていません。ターミナルで入力欄を空にしてから、送り直してください";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Delivery {
    Written,
    Cancelled,
}

/// 端末が「静かになった」と見なすまでの無出力の長さ（ブランチ設計§3-7）。
///
/// # 状態では「撃てる」と言えない
///
/// 2026-09-08 に実機で踏んだ。**呼び戻した席はフックが1本届いた時点で「入力待ち」に
/// なる**が、そのとき TUI はまだ後処理（`running stop hooks…`）を走らせており、
/// **そこへ書いた `/branch` はエラーも出ないまま消えた**。
///
/// **文字を読まずに言える。** 端末が何か描いている間は出力のバイト数が進み続け、
/// 落ち着けば止まる。**目盛りが動かなくなったこと**を待てばよい（`scrollback_mark`）。
const PTY_QUIET: Duration = Duration::from_millis(400);

/// 端末が静かになるのを待つ上限（同§3-7）。
///
/// 明けても**撃たない**。撃てば消えるだけなので、**待ちきれなかったことを断りにする**
/// ほうが利用者は次の手を選べる。
const PTY_QUIET_TIMEOUT: Duration = Duration::from_secs(30);

/// 書いた本文が入力欄に現れるのを待つ上限（同§3-7）。
const ECHO_TIMEOUT: Duration = Duration::from_secs(3);

/// 静けさと echo を確かめる刻み。
const CONFIRM_STEP: Duration = Duration::from_millis(100);

/// 届かなかったときに撃ち直す回数（同§3-7）。
///
/// **1回で諦めない。** 消える原因（TUI の起動途中・後処理・パネル）はどれも
/// **時間が解決する**ので、畳んでから撃ち直せば通ることが多い。
const CONFIRM_TRIES: usize = 3;

/// フッタを探すときに読むスクロールバックの末尾の長さ（バイト）。
///
/// フッタは画面が更新されるたびに書き直されるので、末尾さえ見れば足りる。全体
/// （既定 1MiB）を毎秒コピーすると、セッション数だけ無駄が積み上がる。
const FOOTER_TAIL: usize = 32 * 1024;

/// フック未受信の1行に載せる端末の末尾の長さ（文字）。
///
/// フォルダ信頼の確認は「このフォルダのファイルを信頼しますか」＋パス＋選択肢で、
/// 畳んだあと200文字前後。倍の余裕を取る。
const HOOK_SILENCE_TAIL_CHARS: usize = 400;

/// Shift+Tab（backtab）。TUI の権限モードを1つ進める。
const CYCLE_KEY: &[u8] = b"\x1b[Z";

/// 見張り1周ぶんで、セッションの外から渡す材料（設計§8-4）。
///
/// `hook_port` と `hook_bin` を持っているのは [`SessionManager`] だけ。**フック未受信を
/// 知らせる1行に、注入した設定と宛先を並べるため**にここへ通す。
pub(crate) struct SweepInput<'a> {
    pub threshold_secs: u64,
    pub hook_port: u16,
    pub hook_bin: &'a Path,
}

/// 端末の末尾を、ログの1行へ載せられる形にする（設計§8-4）。
///
/// # `squeeze` は通さない
///
/// [`permission::squeeze`] は空白を**全部**落とす照合専用の道具で、通すと
/// `Dtrtstthfilsinthisflder` のような人が読めない塊になる。ここは読む側に判断させる
/// ための材料なので、**制御列だけ落として空白は畳む**。
///
/// # それでも語がくっついて見えることがある
///
/// TUI は語ごとに別々に書き、間をカーソル移動で埋める。制御列を落としても
/// `trust this folder` が `trustthisfolder` になることがある（自己修復で実測済み）。
/// **これは壊れているのではない。** あとから「空白が無いから」と `squeeze` を足さないこと。
fn tail_for_log(raw: &str) -> String {
    let stripped = permission::strip_ansi(raw);
    let mut folded = String::with_capacity(stripped.len());
    let mut in_space = false;
    for ch in stripped.chars() {
        if ch.is_whitespace() {
            if !in_space {
                folded.push(' ');
                in_space = true;
            }
        } else {
            folded.push(ch);
            in_space = false;
        }
    }
    let folded = folded.trim();
    let count = folded.chars().count();
    if count <= HOOK_SILENCE_TAIL_CHARS {
        return folded.to_string();
    }
    // **文字数で切る。** バイトで切ると日本語の途中で割れる（`--since` で踏んだ罠）
    let skip = count - HOOK_SILENCE_TAIL_CHARS;
    format!("…{}", folded.chars().skip(skip).collect::<String>())
}

/// 切替で Shift+Tab を押す上限。
///
/// 実測した巡回は最大4モード（bypassPermissions 起動時。設計§11）なので、一巡して
/// 戻ったことは押す回数より前に検知できる。上限は暴走を止めるための最後の歯止め。
const CYCLE_LIMIT: usize = 8;

/// 1回押したあと、フッタが書き変わるのを待つ上限。
///
/// 本物の TUI は再描画が遅れることがある。短く切ると「押しても変わらない」と
/// 誤って判定する。
const CYCLE_SETTLE: Duration = Duration::from_millis(3_000);
const CYCLE_STEP: Duration = Duration::from_millis(100);

/// 楽観更新を取り消すまでの上限（設計§5）。
///
/// `statusLine` が走る契機に**モデル変更は入っていない**（設計§11 の実測）ので、
/// 確定値は `refreshInterval`（既定3秒）の次の周期で届く。それを何度か待てる長さにする。
///
/// ここで諦めるのは、CLI が切替を拒否した場合（組織の制限など）に**楽観更新が
/// 上書きされずに残り続けて嘘になる**のを防ぐため。
const MODEL_SETTLE: Duration = Duration::from_secs(15);
const MODEL_STEP: Duration = Duration::from_millis(200);

/// 切替の確認画面が出るのを待つ上限（設計§11）。
///
/// 会話が進んでいるときだけ出る。出ないほうが普通なので、短く切って先へ進む。
const MODEL_CONFIRM_WAIT: Duration = Duration::from_secs(4);
const MODEL_CONFIRM_MOVE_SETTLE: Duration = Duration::from_secs(1);
const EFFORT_OPEN_WAIT: Duration = Duration::from_secs(8);
const EFFORT_CLOSE_WAIT: Duration = Duration::from_secs(4);
const UNANSWERED_CONFIRM_WATCH: Duration = Duration::from_secs(30 * 60);
const UNANSWERED_CONFIRM_STEP: Duration = Duration::from_millis(500);
const UNANSWERED_CONFIRM_SETTLE: Duration = Duration::from_secs(2);
const EFFORT_DRIVE_WAIT: Duration = Duration::from_secs(8);
const EFFORT_STEP: Duration = Duration::from_millis(40);
const EFFORT_KEY_REACTION: Duration = Duration::from_millis(1_500);

/// 添付の印を確かめる刻み。
///
/// [`MODEL_STEP`] と同じ値だが**別に持つ**。あちらはモデル切替の確認画面を待つ刻みで、
/// 片方を実測で動かしたときにもう片方が黙って付いてくると理由が追えなくなる。
const ATTACHMENT_STEP: Duration = Duration::from_millis(200);

/// 添付の印を探すときに読むスクロールバックの長さ（バイト）。
///
/// **[`FOOTER_TAIL`] より厚い。** [`RingBuffer::since`] は目印より後が上限を超えると
/// **古いほうから捨てる**が、印は貼り付けの直後——つまり**窓の先頭側**に出る。
/// フッタと同じ 32 KiB にすると、**送信のあいだに 32 KiB を超える出力が流れただけで
/// 印が窓から落ち、添付できているのに断られる**（応答が流れている最中に画像を送ると起きる）。
///
/// フッタ側を厚くしないのは、あちらが**毎秒回る見張り**で、しかも末尾しか要らないため。
const ATTACHMENT_TAIL: usize = 256 * 1024;

/// 添付の印を待つ上限（追加要件）。設定の値に、添付の合計 1 MiB あたり 100 ミリ秒を足す
/// （足す分は最大 60 秒）。
///
/// claude は貼られた画像をディスクから読んで縮めるので、大きいほど印が出るのが遅い
/// （i7-11700 の実測で 9.5 MB が 1.9 秒、105 MB が 2.6 秒、315 MB が 3.5 秒）。100 MiB なら
/// 15 秒になり、遅い機械で約6倍まで待てる。1 MiB 未満は切り捨てる——小さい画像の試験の
/// 待ち（300 ミリ秒の設定）を変えないため。
pub(crate) fn 印を待つ上限(基本: Duration, 合計バイト: u64) -> Duration {
    let 足す = Duration::from_millis((合計バイト / (1024 * 1024)).saturating_mul(100));
    基本 + 足す.min(Duration::from_secs(60))
}

fn 添付の合計バイト(paths: &[String]) -> u64 {
    paths
        .iter()
        .filter_map(|path| std::fs::metadata(path).ok())
        .map(|meta| meta.len())
        .sum()
}

/// 一覧が消えたと認めるまでに要る、続けて見えなかった回数（設計§14 読み替え5）。
///
/// **1回では認めない。** メインが走り出す瞬間、TUI は一覧を消してからスピナーを描くので、
/// そのあいだの1回だけ「一覧も無い・スピナーも無い」に見える。実機のログでは、入力待ちへ
/// 戻した9件のうち1件がこれで、**その6秒後にはスピナーが出ていた**（2026-09-06）。
const WAITING_GONE_SETTLED: u32 = 2;

/// 一覧が動かなくなってから、走っていると見なし続ける長さ（設計§14-14）。
///
/// **動いた＝走っている**は実測で確かめた（走っているフォークの行は毎秒変わる。60秒で
/// 58回／58サンプル）。**動かない＝止まっている**は成り立たない——同じカードのログに、
/// 一覧が出たまま**2分19秒**動かない区間と、毎周動く区間が交互に現れる。
///
/// **したがって、動かないことでは抜けない。** 抜けるのは**一覧が消えたとき**か、ここで
/// 決めた長さを過ぎたときだけである。長さは観測した無音区間へ余裕を掛けて置いた。
///
/// **代償は、サブが終わってから入力待ちへ戻るまでこの長さだけ遅れること。** 終わった
/// 一覧は二度と動かないので、必ずここで抜ける（張り付きは残らない）。
const SUBAGENT_IDLE_DECAY_MS: i64 = 5 * 60 * 1000;

/// 同時に起こし直せる本数（接続断のカードを復旧ボタンで戻す 設計§8-4）。
///
/// 1本あたり実測 **1190MB・14プロセス**（ローカルイシュー
/// `セッションに載るMCPサーバ群を選べるようにする`）なので、6枚を一斉に起こすと
/// 7GB が同時に立ち上がる。この機械は WSL で Windows とメモリを分け合っており、
/// 育てすぎて一度落としかけた記録がある。
///
/// **設定キーには出していない。** 実機で6枚を戻す実測（設計§13 の4）を取ってから
/// 決める。
const REVIVE_PARALLEL: usize = 2;

/// 起こし直した1本を「立ち上がりきった」と数えるまでの上限（設計§8-5）。
///
/// 席を返す条件は「カードが [`SessionStatus::Starting`] を抜けること」＝最初のフックが
/// 届くことだが、**フックが1件も来ないセッションが席を占め続ける**のは困る
/// （初期実装§11 の「フック未受信」は実在する状態である）。
///
/// 値は CLI の起動を待つ既存の上限と揃えてある。
const REVIVE_SETTLE: Duration = Duration::from_secs(60);
const REVIVE_STEP: Duration = Duration::from_millis(100);

/// 頼みへの答えを手元で配る待ち行列（[`SessionManager::subscribe_kill_answers`]・
/// [`SessionManager::subscribe_revive_answers`]）。答えは頼み1つにつき1件しか出ないので、浅くてよい
const KILL_ANSWER_QUEUE: usize = 64;

/// 起こし直した1本のメモリが `MemAvailable` に現れきるまでの見込み（設計§19）。
///
/// # なぜ [`REVIVE_SETTLE`] と別に要るのか
///
/// **数えているものが違う。** 席は「起動の山」を抑えるためのもので、最初のフックが
/// 届いた時点＝**プロセスが立ち上がった時点**で返してよい。ところが claude が
/// 約 780MB を実際に確保するのは**そのあと**である。
///
/// フェーズ6 の実測がそのまま根拠になっている——6枚を撃つと擬似ターミナルは
/// **2.02 秒**で6本とも揃うのに、木の RSS はその直後で 7,585MB、**+50 秒で 10,617MB**
/// だった。席が返ったあとに 3GB 増えている。
///
/// 席と同じ寿命で容量を守ろうとすると、**席が返った瞬間に古い空きを読む**ので、
/// 断られ始めるのは実際に空きが尽きてからになる。歯止めが歯止めにならない。
const REVIVE_MEMORY_SETTLE: Duration = Duration::from_secs(60);

/// 同じカードへ二度目の頼みが来たときの言い分（設計§8-1）。
///
/// **待ち行列に並ばせない**ので、競合の断り方は1つで済む（[`ReviveContention::Busy`]）。ここに
/// 置いてあるのは、**頼み手ごとに書くと言い方が食い違う**ため——リモート（`crate::link`）と
/// ローカル（`agentdashboard_core::local`）で別の文が出ると、利用者には別々の不調に見える。
/// 束が満ちたときの断りは別の文（[`TOO_MANY_REVIVE_REQUESTS`]）。
pub const ALREADY_REVIVING: &str = "このカードは復旧中です";

/// 1枚のカードの起こし直しの札に束ねる、頼みの番号の上限（寝ているカードばかりなのに、
/// メモリ不足でセッションを起こせない 実装レビュー第10回 Astra 2。[`TicketState::ops`]）。
///
/// 競合で断った頼みの番号を束ねるのは、先の起こし直しが断られたときにその頼みにも同じ理由で
/// 答えるため。束が際限なく育つと、資源不足を防ぐための仕組み自身がメモリを食い、断り1件の
/// 大きさも育つ。答えを待っている頼み（番号を振る CLI・枝分かれ）は1枚のカードへ同時に数本しか
/// 来ないので、これで足りる。
pub const REVIVE_OPS_KEPT: usize = 16;

/// 1枚のカードにつき、答えを待たせておける番号付きの終了の頼みの数（寝ているカードばかりなのに、
/// メモリ不足でセッションを起こせない 実装レビュー第11回 Astra 1。[`SessionManager::kill_answering`]）。
///
/// 番号付きの終了は、止めた実体が終わるのを見届けてから答える。終わりが進まない間に頼みを
/// 繰り返すと、そのたびに待ち手（実体の [`EndWaiters`]・起こしている最中の札の
/// [`TicketState::kill_ops`]）が足され、頼んだ CLI が時間切れで去っても残っていた。
pub const KILL_WAITERS_KEPT: usize = 16;

/// 答えを待たせておける終了の頼みが満ちた後に来た頼みへの断り（[`SessionManager::kill_answering`]）。
pub const TOO_MANY_KILL_REQUESTS: &str = "このカードへの終了の頼みが多すぎます（止める操作はもう一度行いました。先に頼んだ終了の結果を待ってください）";

/// 束が上限に達した後に来た頼みへの断り（[`ReviveContention::Overflow`]）。
pub const TOO_MANY_REVIVE_REQUESTS: &str =
    "このカードへの起こし直しの頼みが多すぎます（先に進んでいる起こし直しの結果を待ってください）";

/// 起こし直しを受け付けなかった理由（[`SessionManager::begin_revive_or_refuse`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReviveContention {
    /// 先に起こしている札がある。頼みの番号はその札へ束ねた（番号が無ければ束ねない）。その札が
    /// 既に実体を作り終えていたら、束ねずにその場で成功を答えた（実装レビュー第11回 Astra 2）。
    /// **待てば起きる**ので、競合と名乗る（[`ALREADY_REVIVING`]・`busy: Some(true)`）
    Busy,
    /// 先の札の束が上限（[`REVIVE_OPS_KEPT`]）に達している。この頼みの番号は束ねず、**その番号への
    /// 終わった断り**を返す（[`TOO_MANY_REVIVE_REQUESTS`]・`busy: Some(false)`）——束ねなければ、
    /// 先の起こし直しが断られても誰もこの番号に答えない
    Overflow,
}

pub fn now_ms() -> Timestamp {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as Timestamp)
        .unwrap_or_default()
}

/// **画面に出る形が動いたか。** 関門（量子化）の判定そのもの。
///
/// 3秒ごとに届く報告のうち、**画面が変わらないもの**をここで落とす。落とさないと、
/// 値が動くたびに記録の書き直しとブラウザへの配信が走る。
///
/// # 値ごとに粒度を変えられるようにしてある
///
/// 鍵の作り方（`表示形`）だけを差し替えれば、別の値に別の粒度を当てられる。
/// 1つの判定関数に全部を詰め込むと、後から足す値に別の粒度を当てられない。
///
/// | 値 | 表示形（鍵） |
/// |---|---|
/// | コンテキスト使用率 | 整数パーセント |
/// | 費用（相乗り側が足す） | **毎ターン動く小数なので、そのままでは鍵にできない**。丸めた形にする |
///
/// # 「まだ分からない」との行き来も動きとして数える
///
/// `None` ↔ `Some` は画面が変わる（「まだ分からない」とゲージの往復）ので `true` を返す。
/// `/compact` の直後に一度 `None` へ戻るのは正常な経路で、そこも配る必要がある。
fn display_form_moved<T, K: PartialEq>(
    前: Option<&T>,
    今: Option<&T>,
    表示形: impl Fn(&T) -> K,
) -> bool {
    前.map(&表示形) != 今.map(&表示形)
}

/// コンテキスト使用率の表示形（関門の鍵）。**整数パーセントと、分母。**
///
/// **分子（実数）を混ぜてはいけない。** 表示粒度が 0.1k なので、混ぜると
/// 100 トークン動くたびに鍵が変わり、[`display_form_moved`] の関門が効かなくなる。
///
/// # 分母は鍵に入れる
///
/// **分母はモデルを切り替えたときしか動かない**ので、入れても3秒ごとの配信は戻らない。
/// 入れないと、**会話がほぼ空（0〜1%）の状態でモデルを切り替えたときに踏む**——
/// `statusLine` は新しい分母を寄越すが、パーセントは 0→0 のままなので報告が落ち、
/// `ModelPicker` は新しいモデルを示すのに**ゲージ横は古い分母を出し続ける**
/// （レビュー対応 対応7）。
///
/// 「実数は最大1%ぶん古い」という割り切り（下記）は**同じ分母の中の古さの話**で、
/// **別モデルの分母を出すことは含んでいない。**
///
/// **関門のテストはこの関数を通して書く。** テスト側に同じ形の鍵を書き写すと、
/// ここを変えてもテストが落ちない——**守っているつもりの検査が空になる**。
fn context_display_form(usage: &ContextUsage) -> (u8, u64) {
    (usage.used_percentage, usage.context_window_size)
}

/// 関門の本体。**画面に出る形が動いていれば控えて `true`、動いていなければ何もせず `false`。**
///
/// `Session` を組み立てずに落とせるよう、`state::apply` と同じく
/// **`&mut SessionMeta` を受ける純関数**にしてある。
///
/// # 実数は鍵に入れないが、控えるときは一緒に持っていく
///
/// 鍵はパーセントだけ（[`context_display_form`]）なので、**トークン数だけが動いた報告は
/// 落ちる**。逆に**パーセントが動いたときは、そのときの実数ごと入れ替える**——実数は
/// 「最後にパーセントが動いた時点の値」になり、最大1%ぶん古い。**パーセントは常に正しい。**
fn store_context_usage_into(meta: &mut SessionMeta, usage: Option<ContextUsage>) -> bool {
    if !display_form_moved(
        meta.context_usage.as_ref(),
        usage.as_ref(),
        context_display_form,
    ) {
        return false;
    }
    meta.context_usage = usage;
    true
}

/// 使用上限の表示形（関門の鍵）。**窓ごとの（名前・整数パーセント・リセット時刻）の並び。**
///
/// # 並びで持つ。名前で2本だけ見てはいけない
///
/// 【実測 2026-09-13】いま届く窓は `five_hour` と `seven_day` の2本だけだが、
/// **名前で2本だけを見る鍵にすると、3本目が来たときに鍵が変わらず配り落とす**。
/// `spend_limit` の条件は版ではなく構成で決まるとみられるので、**本数は固定しない**。
///
/// # `resets_at` を入れる理由
///
/// **窓が切り替わると、パーセントが偶然同じでも別の窓である。** 入れないと、
/// 5時間の窓が切り替わって 87% → 87% になったときに「動いていない」と判定し、
/// **切替を配り落とす**——画面には古い窓のリセット時刻が residual として残る。
///
/// **関門のテストはこの関数を通して書く。** テスト側に同じ形の鍵を書き写すと、
/// ここを変えてもテストが落ちない（[`context_display_form`] と同じ理由）。
/// # 名前を借りずに複製している
///
/// `&str` を返すと**借りた寿命が入力に縛られ**、[`display_form_moved`] の
/// `impl Fn(&T) -> K` に通らない（`K` は引数の寿命から独立していなければならない）。
/// **無駄な複製に見えるが外せない。** 呼ばれるのは payload が届いたときだけ
/// （1セッションあたり3秒に1回・窓は2本）なので、量は問題にならない。
fn rate_limits_display_form(limits: &RateLimits) -> Vec<(String, u8, i64)> {
    limits
        .windows
        .iter()
        .map(|window| {
            (
                window.name.clone(),
                window.used_percentage,
                window.resets_at,
            )
        })
        .collect()
}

/// サーバへ運ぶ窓。**前の控えから動いた窓だけ**（ログインが変わったときは全部）。
///
/// # 全部の窓を運ぶと、動いていない窓の古い値がサーバの値を上書きする
///
/// 関門（[`store_rate_limits_into`]）は**どれか1つの窓**が動けば通し、**窓が減ったときも
/// 通す**。通した便に**そのセッションの全部の窓**を載せると、動いていない窓の古い値も
/// 運ばれる。サーバ（`server-core` の `merge_rate_limits`）は同じ窓なら後から届いた報告を
/// 採るので、**休んでいるセッションの古い値が、動いているセッションの新しい値を上書きする**。
/// 起きる場面：5時間の窓が期限で消えると、claude は窓を落として `statusLine` を走らせ直す
/// （API は呼ばない）。休んでいるセッションの7日の窓は古いまま、便に載って届く。
///
/// だから**ある窓がサーバの値を動かしてよいのは、報告したセッションの中でその窓自身が
/// 動いたとき**だけにする。動いた窓が1つも無ければ運ばない（窓が消えただけの報告）。
/// サーバは便に載っていない窓を保つので、動いていない窓が消えることは無い。
///
/// 前の控えが無い（そのセッションの最初の報告）なら、全部の窓が「動いた」ことになる。
///
/// **弱点**：サーバだけが起こし直されて保管が空になったあと（セルフホストだけ）、
/// 動いていない窓は、次にその窓が動くまで画面に出ない。
fn windows_to_report(
    previous: Option<&RateLimits>,
    now: &RateLimits,
    login_moved: bool,
) -> Option<RateLimits> {
    let windows: Vec<_> = if login_moved {
        now.windows.clone()
    } else {
        now.windows
            .iter()
            .filter(|window| {
                !previous.is_some_and(|before| before.windows.iter().any(|old| old == *window))
            })
            .cloned()
            .collect()
    };
    (!windows.is_empty()).then_some(RateLimits { windows })
}

/// 費用と手間の表示形（関門の鍵）。**セント単位の合計＋整数4つ**（設計「表示形」の表）。
///
/// # 小数のまま鍵にしてはいけない
///
/// `total_cost_usd` は**毎ターン動く小数**なので、そのままでは鍵にならない。
/// [`SessionCost::total_cost_cents`]が既にセント単位の整数なので、ここでは丸め直さない。
///
/// # 残る4つは、届いた整数をそのまま使う
///
/// 設計が「整数の4つ」と決めている。**丸め直さない。**
///
/// # 【見立て・未実測】所要時間が3秒ごとに動くなら、この関門は素通しになる
///
/// `total_duration_ms` が**実時間**なら、`statusLine` の周期（3秒）ごとに必ず動くので、
/// **関門が働かない**——毎周期そのまま配ることになる。**ただしこれは推測である。**
/// ターンの合計として積まれるなら、ターンとターンのあいだは動かず、関門は効く。
///
/// **フェーズ0 では型（`int`）しか測っておらず、値がどう動くかは見ていない。**
/// **粗く丸めて避けることはしない**——設計が「整数の4つ」と決めており、
/// 実測の裏付けなしに逸脱すると、あとから読む人がどちらが正か判断できなくなる。
///
/// **確かめるのはフェーズ3 の先頭**（実機で複数セッションの値を観測する段）。
/// 同じ観測で「セッションごとに値が食い違うか」も見るので、**追加の起動は要らない**。
/// **動くと分かったら、ここを丸めるのではなく設計を直してから丸めること。**
fn cost_display_form(cost: &SessionCost) -> (i64, u64, u64, u64, u64) {
    (
        cost.total_cost_cents,
        cost.total_api_duration_ms,
        cost.total_duration_ms,
        cost.total_lines_added,
        cost.total_lines_removed,
    )
}

/// 使用上限の関門。**画面に出る形が動いていれば控えて `true`。**
///
/// [`store_context_usage_into`] と同じく **`&mut SessionMeta` を受ける純関数**にしてある
/// （`Session` を組み立てずに落とせるようにするため）。
fn store_rate_limits_into(meta: &mut SessionMeta, limits: Option<RateLimits>) -> bool {
    if !display_form_moved(
        meta.rate_limits.as_ref(),
        limits.as_ref(),
        rate_limits_display_form,
    ) {
        return false;
    }
    meta.rate_limits = limits;
    true
}

/// 費用の関門。
///
/// # 使用上限とは別の関門にしてある
///
/// **2つは宛先が違う**——使用上限は PC の一覧、費用はカードである。**1つにまとめると、
/// 費用が動くたびに使用上限の便が飛ぶ**（費用は毎ターン動く）。
fn store_cost_into(meta: &mut SessionMeta, cost: Option<SessionCost>) -> bool {
    if !display_form_moved(meta.cost.as_ref(), cost.as_ref(), cost_display_form) {
        return false;
    }
    meta.cost = cost;
    true
}

#[derive(Debug, thiserror::Error)]
pub enum SessionError {
    #[error("作業ディレクトリが存在しません: {0}")]
    CwdNotFound(String),
    #[error("作業ディレクトリがフォルダではありません: {0}")]
    CwdNotDirectory(String),
    #[error("セッションを起動できませんでした: {0}")]
    Spawn(String),
    #[error("セッションが見つかりません: {0}")]
    NotFound(CardId),
    #[error("フック設定を用意できませんでした: {0}")]
    Settings(String),
    /// 空きメモリが床を切っているので起こし直せない（設計§18-3）。
    ///
    /// **数を添える。** 「メモリが足りません」だけだと、あと1枚なのか10枚ぶん
    /// 足りないのかが分からず、利用者は何をすればよいか決められない。
    ///
    /// **出す空きは判定に使った値**（寝ているカードばかりなのに、メモリ不足でセッションを
    /// 起こせない 設計§6-1）。以前は判定に使っていない `MemAvailable` を「空き」と出して
    /// いたので、「20GB 空いているのにメモリ不足」という矛盾した断りになっていた。
    /// 何が制約だったか（`limit`）で、利用者がすることが変わるので文面を分ける。
    #[error("{}", out_of_memory_text(*effective_mb, *base_mb, *limit, *host_free_age_sec, *reserved, *estimate_mb, *headroom_mb))]
    OutOfMemory {
        /// 判定に使った空き（予約後の見込みも引いた値）
        effective_mb: u64,
        /// 予約を引く前の空き（観測から数えた値）。`effective_mb` より大きければ、
        /// 起こしている途中のぶんを差し引いている
        base_mb: u64,
        /// 何が制約だったか
        limit: crate::resources::Limit,
        /// Windows 側の値が何秒前のものか（Windows が制約のとき）
        host_free_age_sec: Option<u64>,
        /// いま起こしている途中の本数
        reserved: u32,
        estimate_mb: u64,
        headroom_mb: u64,
    },
    /// Windows 側の空きを確かめられなかったので、起こし直しを見送った（設計§4-2・§6-1）。
    ///
    /// **メモリ不足とは言わない。** 足りないと判定したわけではない——数えずに断っている。
    /// `MemFree` で数えて「0 枚」と言うと、暖まった WSL では必ず断る（原因調査）。
    // **継続の `\` を落とさないこと。** 落とすと字下げの半角スペースがそのまま本文へ
    // 入り、画面のカードとログに出る（コードレビュー対応5）。飛ばされるのは ASCII の
    // 空白だけなので、この行頭に全角スペースを使ってはいけない
    #[error(
        "Windows 側の空きメモリを確かめられなかったので、起こし直しを見送りました\
         （メモリ不足と判定したわけではありません。理由：{reason}）。\
         少し待ってからもう一度押してください。\
         毎回こうなる場合は、Windows 側を聞けない構成の可能性があります\
         （設定 revive_host_free_ttl_sec = 0 で Windows 側を見なくなりますが、\
         Windows が詰まっていても止まらなくなります）"
    )]
    HostMemoryUnconfirmed {
        reason: String,
        estimate_mb: u64,
        headroom_mb: u64,
    },
    /// 起こし直しの途中で一覧から外されたので、起こさずにやめた（実装レビュー Astra 1）。
    ///
    /// **終わった断りとして配る**（`busy: Some(false)`）。起きるのを待っている枝分かれが
    /// これを見て、上限まで待たずに終われる。
    #[error("一覧から外されたので、起こし直しをやめました")]
    Withdrawn(CardId),
    /// 起こし直しの途中で終了を頼まれたので、起こさずにやめた（実装レビュー第3回 Astra 2）。
    ///
    /// **外したとき（[`SessionError::Withdrawn`]）と違い、外した印は残さない**——カードは
    /// 一覧に残り、後から起こし直せる。終わった断りとして配るのは同じ。
    #[error("終了を頼まれたので、起こし直しをやめました")]
    StoppedByKill(CardId),
    /// 起こし直しの途中で、記録の側から一覧から外し始めたので、起こさずにやめた
    /// （実装レビュー第3回 Astra 1）。
    ///
    /// **外し終える前の取り下げ**なので印は残さない。記録を外せなければカードは一覧に残り、
    /// 後から起こし直せる。外し終えたら、印は後から届く `Forget` が立てる。
    #[error("一覧から外す操作が始まったので、起こし直しをやめました")]
    StoppedByRemoval(CardId),
}

impl SessionError {
    /// 起こし直しを取り下げた断りなら、その理由（実装レビュー第4回 Astra 1）。断りを配る
    /// 2箇所（`link.rs` とローカルの配線）が同じ写し方を使うよう、ここに1つだけ置く。
    ///
    /// **終了の頼みで取り下げた断りを、メモリ不足などの断りと機械で見分けるため**に運ぶ。
    /// CLI の終了の待ちは、実体の無いカードでこれを受けて満ちる。
    pub fn withdrawal(&self) -> Option<protocol::ws::Withdrawal> {
        match self {
            Self::StoppedByKill(_) => Some(protocol::ws::Withdrawal::Kill),
            Self::StoppedByRemoval(_) => Some(protocol::ws::Withdrawal::Removing),
            Self::Withdrawn(_) => Some(protocol::ws::Withdrawal::Remove),
            _ => None,
        }
    }
}

/// 起こし直しを取り下げたことを1行残し、断りを作る（実装レビュー Astra 1）。
///
/// どの段で気づいたかを残す。席待ち・確かめの途中で気づけば、席や待ち時間を
/// 無駄に握らずに済んだことが後から分かる。**なぜ下ろされたか**も残す——外した・
/// 外し始めた・終了を頼まれた、で後から起こし直せるかが違う。
fn withdrawn(card_id: CardId, reason: WithdrawReason, stage: &'static str) -> SessionError {
    let refusal = match reason {
        WithdrawReason::Kill => SessionError::StoppedByKill(card_id),
        WithdrawReason::Removing => SessionError::StoppedByRemoval(card_id),
        WithdrawReason::Remove => SessionError::Withdrawn(card_id),
    };
    tracing::info!(
        %card_id,
        kind = "revive_withdrawn",
        reason = reason.as_str(),
        stage,
        "{refusal}"
    );
    refusal
}

/// メモリ不足の断りの文面（設計§6-1）。**制約ごとに、利用者がすることを言い分ける。**
///
/// **WSL でない機械の文面は、以前の形と数を保つ**（「空き N MB／1枚あたり…」）。
fn out_of_memory_text(
    effective_mb: u64,
    base_mb: u64,
    limit: crate::resources::Limit,
    host_free_age_sec: Option<u64>,
    reserved: u32,
    estimate_mb: u64,
    headroom_mb: u64,
) -> String {
    use crate::resources::Limit;
    let per = format!("1枚あたり {estimate_mb} MB ＋ 残す余白 {headroom_mb} MB");
    match limit {
        // **予約を引いていても、枚数を決めたのが Windows 側ならこちらに来る**（実装レビュー
        // Fable 1）。そのときは「＝Windows 側の空き」と言うと嘘になるので、両方の数を出す
        Limit::Windows if effective_mb < base_mb => {
            let age = host_free_age_sec
                .map(|age| format!("（{age} 秒前に確認）"))
                .unwrap_or_else(|| " ".to_string());
            format!(
                "メモリが足りないので起こし直せません（使える空き {effective_mb} MB＝\
                 Windows 側の空き {base_mb} MB{age}から、起こしている途中の {reserved} 枚ぶんを\
                 差し引いた値／{per}）。Windows 側でメモリを使っているアプリを閉じるか、\
                 動いているセッションを終了させてから、もう一度押してください"
            )
        }
        Limit::Windows => {
            let age = host_free_age_sec
                .map(|age| format!("・{age} 秒前に確認"))
                .unwrap_or_default();
            format!(
                "メモリが足りないので起こし直せません（使える空き {effective_mb} MB＝\
                 Windows 側の空き{age}／{per}）。Windows 側でメモリを使っているアプリを\
                 閉じるか、動いているセッションを終了させてから、もう一度押してください"
            )
        }
        Limit::Reserved => format!(
            "メモリが足りないので起こし直せません（使える空き {effective_mb} MB＝\
             起こしている途中の {reserved} 枚ぶんを差し引いた値／{per}）。\
             起こしている途中のセッションのメモリが載りきるまで、1分ほど待ってから、\
             もう一度押してください"
        ),
        // **予約を引いた値を「空き」と呼ばない**（実装レビュー第2回 Fable 4）。引いていれば
        // 両方の数を出す——画面の「空き」は引く前の値なので、片方だけだと数が合わない
        Limit::Wsl | Limit::Floor if effective_mb < base_mb => format!(
            "メモリが足りないので起こし直せません（使える空き {effective_mb} MB＝\
             空き {base_mb} MB から、起こしている途中の {reserved} 枚ぶんを差し引いた値／\
             {per}）。動いているセッションを終了させてから、もう一度押してください"
        ),
        Limit::Wsl | Limit::Floor => format!(
            "メモリが足りないので起こし直せません（空き {effective_mb} MB／{per}）。\
             動いているセッションを終了させてから、もう一度押してください"
        ),
    }
}

/// 判定の1行（寝ているカードばかりなのに、メモリ不足でセッションを起こせない 設計§6-6）。
///
/// **通したときも残す。** 押されたときにしか走らないので、1件ごとに回る経路ではない。
fn log_memory_verdict(
    card_id: CardId,
    decision: &'static str,
    verdict: &MemoryVerdict,
    waited_ms: u64,
    refusal: Option<&SessionError>,
) {
    let limit = verdict.limit.map(crate::resources::Limit::as_str);
    match refusal {
        None => tracing::info!(
            %card_id,
            kind = "revive_memory",
            decision,
            limit,
            effective_mb = verdict.effective_mb,
            counted_mb = verdict.counted_mb,
            host_free_mb = verdict.host_free_mb,
            host_free_age_sec = verdict.host_free_age_sec,
            available_mb = verdict.available_mb,
            free_mb = verdict.free_mb,
            projected_mb = verdict.projected_mb,
            outstanding = verdict.outstanding,
            waited_ms,
            "起こし直しをメモリの判定で通しました"
        ),
        Some(refusal) => tracing::warn!(
            %card_id,
            kind = "revive_memory",
            decision,
            limit,
            effective_mb = verdict.effective_mb,
            counted_mb = verdict.counted_mb,
            host_free_mb = verdict.host_free_mb,
            host_free_age_sec = verdict.host_free_age_sec,
            available_mb = verdict.available_mb,
            free_mb = verdict.free_mb,
            projected_mb = verdict.projected_mb,
            outstanding = verdict.outstanding,
            waited_ms,
            "{refusal}"
        ),
    }
}

/// 権限モードの切替に失敗した理由（設計§6）。
///
/// **黙って諦めない**ための型。「押したのに変わらない、理由も分からない」が一番困るので、
/// 何が起きたのかをそのまま画面へ出せる文にする。
#[derive(Debug, thiserror::Error)]
pub enum SwitchError {
    #[error("いまのモードを読み取れませんでした。ターミナルの表示を確認してください")]
    Unreadable,
    #[error(
        "このセッションでは {0} へ切り替えられません。\
        Shift+Tab の巡回に入らないモードです（確認無しは起動時にしか選べず、\
        自動承認は起動時に選んだセッションでだけ切り替えられます）"
    )]
    Unreachable(String),
    #[error(
        "モードを切り替えるキーを送りましたが、画面が変わりませんでした。\
        メニューや確認が出ていないか、ターミナルビューで確かめてください"
    )]
    NoResponse,
    #[error("端末へ書き込めませんでした: {0}")]
    Write(String),
}

/// モデルの切替に失敗した理由（設計§5）。
///
/// 権限モードと別の型にしているのは、**起こりうる失敗が違う**ため。モデルは巡回では
/// なく `/model` の一撃で切り替わるので「到達できない」が無く、代わりに
/// 「送ったが CLI が名乗り直さない」（組織の制限で拒否された等）がある。
#[derive(Debug, thiserror::Error)]
pub enum ModelSwitchError {
    #[error(
        "いま画面に何が出ているか読み取れないので、モデルの切替を送りませんでした。\
        メニューや確認が出ていないか、ターミナルビューで確かめてください"
    )]
    Unreadable,
    /// 切替先として受け取れない値だった。**端末へは何も送っていない**
    #[error("モデルの切替先として受け取れませんでした（{0}）。端末へは何も送っていません")]
    InvalidTarget(String),
    /// このセッションで既に切替が走っている。**待たせずにその場で断る**
    #[error("このセッションはモデルを切替中です。終わってからもう一度選んでください")]
    Busy,
    #[error("端末へ書き込めませんでした: {0}")]
    Write(String),
}

/// エフォートの切替に失敗した理由。
///
/// モデルと別の型にしているのは、**起こりうる失敗が違う**ため。エフォートは確認画面も
/// 別名の解決も無く、`/effort <段階> s` の一撃で切り替わる。
#[derive(Debug, thiserror::Error)]
pub enum EffortSwitchError {
    #[error(
        "いま画面に何が出ているか読み取れないので、エフォートの切替を送りませんでした。\
        メニューや確認が出ていないか、ターミナルビューで確かめてください"
    )]
    Unreadable,
    /// 切替先として受け取れない値だった。**端末へは何も送っていない**
    #[error("エフォートの切替先として受け取れませんでした（{0}）。端末へは何も送っていません")]
    InvalidLevel(String),
    /// このセッションで既に切替を送っている。**待たせずにその場で断る**
    #[error("このセッションはエフォートを切替中です。終わってからもう一度選んでください")]
    Busy,
    #[error(
        "エフォートの画面が開かなかったので、切り替えていません。Claude の作業が終わってから、もう一度選んでください"
    )]
    NotOpened,
    #[error("いまのモデルでは「{level}」を選べません（選べるのは {offered}）")]
    NotOffered { level: String, offered: String },
    #[error(
        "「このセッションの間だけ」替えるキーが画面に見当たらないので、切り替えていません（保存すると、これから起こす全部のセッションに効いてしまうため）"
    )]
    NoSessionOnly,
    #[error("エフォートの画面が動かなかったので、切り替えていません。もう一度選んでください")]
    NoResponse,
    #[error("端末へ書き込めませんでした: {0}")]
    Write(String),
}

const FRAME_START: &[u8] = b"\x1b[?25l";
const CUT_SEARCH: usize = 16 * 1024;

/// スクロールバック用の固定容量バッファ。
///
/// 上限を超えたら古いバイトから捨てる。ブラウザを開き直したときに「直前までの画面」を
/// 復元するのが目的なので、全履歴を持つ必要はない。
///
/// **捨てたバイトは `base` に描いてから捨てる。** claude の TUI は変わった字しか書き直さない
/// ので、残ったバイトだけでは、ずっと変わっていない字が抜けた画面になる。
pub struct RingBuffer {
    buffer: VecDeque<u8>,
    capacity: usize,
    size: (u16, u16),
    base: Option<vt100::Parser>,
    /// これまでに書き込まれた累計バイト数。**捨てた分も数え続ける**。
    ///
    /// [`RingBuffer::len`] は容量で頭打ちになるので、位置の目印には使えない。
    /// 「この時点より後に届いたものだけを見る」を成り立たせるために持つ。
    written: u64,
}

impl RingBuffer {
    pub fn new(capacity: usize, cols: u16, rows: u16) -> Self {
        Self {
            buffer: VecDeque::new(),
            capacity,
            size: (cols.max(1), rows.max(1)),
            base: None,
            written: 0,
        }
    }

    pub fn resize(&mut self, cols: u16, rows: u16) {
        self.size = (cols.max(1), rows.max(1));
        if let Some(base) = &mut self.base {
            base.screen_mut().set_size(self.size.1, self.size.0);
        }
    }

    pub fn push(&mut self, data: &[u8]) {
        // 捨てるかどうかに関わらず「届いた」ことは数える。先に足しておかないと、
        // 容量を超える1回の書き込みで数え落とす
        self.written += data.len() as u64;

        self.buffer.extend(data);
        if self.buffer.len() > self.capacity {
            let cut = self.cut_point(self.buffer.len() - self.capacity);
            let (cols, rows) = self.size;
            let base = self
                .base
                .get_or_insert_with(|| vt100::Parser::new(rows, cols, 0));
            let dropped: Vec<u8> = self.buffer.drain(..cut).collect();
            base.process(&dropped);
        }
    }

    fn cut_point(&self, excess: usize) -> usize {
        let window = CUT_SEARCH.min(self.capacity / 4);
        let end = self.buffer.len().min(excess + window);
        let starts_with = |at: usize, mark: &[u8]| {
            self.buffer.len() >= at + mark.len()
                && mark
                    .iter()
                    .enumerate()
                    .all(|(offset, byte)| self.buffer[at + offset] == *byte)
        };
        let find = |mark: &[u8]| (excess..end).find(|at| starts_with(*at, mark));
        find(FRAME_START)
            .or_else(|| find(b"\x1b"))
            .or_else(|| (excess..end).find(|at| self.buffer[*at] & 0xC0 != 0x80))
            .unwrap_or(excess)
    }

    pub fn snapshot(&self) -> Vec<u8> {
        let mut restored = Vec::with_capacity(self.buffer.len());
        if let Some(base) = &self.base {
            let screen = base.screen();
            if screen.alternate_screen() {
                restored.extend_from_slice(b"\x1b[?1049h");
            }
            restored.extend(screen.state_formatted());
        }
        restored.extend(&self.buffer);
        restored
    }

    pub fn bytes(&self) -> Vec<u8> {
        self.buffer.iter().copied().collect()
    }

    /// 末尾の `limit` バイトだけを取り出す。
    ///
    /// フッタを探すだけなら全体を複製する必要が無い。見張りは1秒ごとに全セッションを
    /// 見て回るので、ここで 1MiB を複製すると本数だけ無駄が積み上がる。
    pub fn tail(&self, limit: usize) -> Vec<u8> {
        let skip = self.buffer.len().saturating_sub(limit);
        self.buffer.iter().skip(skip).copied().collect()
    }

    /// いままでに届いた累計バイト数。位置の目印として控えるための値。
    pub fn written(&self) -> u64 {
        self.written
    }

    /// `mark` より後に届いたぶんだけを、多くても `limit` バイト取り出す。
    ///
    /// 目印より後の一部が既に捨てられている場合は、残っているものが全部返る
    /// （残っているバイトはすべて目印より後なので、それで正しい）。
    pub fn since(&self, mark: u64, limit: usize) -> Vec<u8> {
        let fresh = self.written.saturating_sub(mark);
        self.tail(fresh.min(limit as u64) as usize)
    }

    pub fn len(&self) -> usize {
        self.buffer.len()
    }

    pub fn is_empty(&self) -> bool {
        self.buffer.is_empty()
    }
}

/// CLI が「セッションが終わった」と名乗ったこと。**確定ではない。**
///
/// `SessionEnd` は会話の入れ替え（`/resume` ／ `/clear`）でも飛ぶので、これだけでは
/// プロセスが消えたと言えない。確定を受け持つのは PTY の終了（[`SessionManager::on_exit`]）で、
/// こちらは「利用者が知らないうちに落ちたのか」を見分けるための材料にしかならない。
#[derive(Debug, Clone)]
struct EndReport {
    /// 申告を受けた時刻。猶予の判定に使う。
    at: Timestamp,
    /// CLI が名乗った理由。**判定には使わず、記録にだけ載せる**。
    ///
    /// 綴りも顔ぶれも CLI 側の都合で変わる（公式の列挙は4つから6つへ増えている）。
    /// ここに判定を載せると、表に無い値が来たときだけ壊れる。
    // 読むのはログだけ。**判定からは永久に読まない**
    reason: Option<String>,
}

/// 申告の置き場所。**中に他のものを入れない。**
///
/// [`Session`] の欄として直に `Mutex<Option<EndReport>>` を持たせるのと持ち物は同じだが、
/// 名前を付けてあるのには理由が2つある。
///
/// - **`meta` や `ring` を跨げない形になる。** このロックは `Option` の出し入れだけで
///   終わる約束で、既存の並び（`ring` → 離す → `meta`）へ新しい順序を持ち込まない
/// - **単体テストが擬似ターミナルを起こさずに書ける。** [`Session`] は子プロセスを
///   起こさないと作れないので、包まないと器の検証がプロセス込みの統合テストになる
#[derive(Debug, Default)]
struct EndReportCell(Mutex<Option<EndReport>>);

impl EndReportCell {
    /// 申告を立てる。既に立っていれば新しいほうで上書きする。
    fn report(&self, at: Timestamp, reason: Option<String>) {
        *self.0.lock().expect("ロックが壊れていない") = Some(EndReport { at, reason });
    }

    /// 立っていれば下ろす。立っていなければ**何も起きない**。
    fn clear(&self) -> Option<EndReport> {
        self.0.lock().expect("ロックが壊れていない").take()
    }

    /// 立っていれば取り出す（[`Self::clear`] と同じだが、呼ぶ側の意図が違う）。
    fn take(&self) -> Option<EndReport> {
        self.clear()
    }

    /// 立ってから `secs` 秒より長く経っていれば取り出す。**そうでなければ残す。**
    ///
    /// `now` を引数で受け取るのは、境目の検証を待ち時間ゼロで書けるようにするため。
    fn take_older_than(&self, now: Timestamp, secs: u64) -> Option<EndReport> {
        let mut slot = self.0.lock().expect("ロックが壊れていない");
        let at = slot.as_ref()?.at;
        // 秒からミリ秒への直し方は `state::sweep_stalled` と同じ形に揃える
        if now.saturating_sub(at) > (secs as i64).saturating_mul(1000) {
            slot.take()
        } else {
            None
        }
    }
}

/// 終了を待っている頼み（[`KillJoint::attach`]）。
///
/// **実体（[`Session`]）と寿命を分けて持つ**（実装レビュー第7回 Astra 2）。終わりを見届ける
/// 見張り（[`SessionManager::spawn_with_args`] が立てる）も同じものを強く握る。実体の中にだけ
/// 置いていた頃は、終了を頼んだ直後に外されて実体への強い参照が全部消えると、見張りが実体を
/// 引き直せず、預かった番号ごと消えて誰も答えなかった。
#[derive(Default)]
struct EndWaiters {
    /// プロセスが終わったか。**`on_exit` だけが立てる**
    ended: bool,
    joints: Vec<Arc<KillJoint>>,
}

impl EndWaiters {
    /// 終わったことを記し、預かっていた頼みを返す（[`SessionManager::answer_end_waiters`] だけが
    /// 呼ぶ）。
    fn close(waiters: &Mutex<EndWaiters>) -> Vec<Arc<KillJoint>> {
        let mut waiters = waiters.lock().expect("ロックが壊れていない");
        waiters.ended = true;
        std::mem::take(&mut waiters.joints)
    }
}

/// 表から畳んだが、終わりをまだ見届けていない実体（寝ているカードばかりなのに、メモリ不足で
/// セッションを起こせない 実装レビュー第12回 Astra 1）。
///
/// 起こし直しは古い実体を畳んで（止めて）から新しい実体を作る。古いプロセスが終わるのは後になる
/// ので、その間に届いた番号付きの終了は、新しい実体だけでなく**これの終わりも待つ**。実体そのもの
/// は弱く握る（解放を妨げない）。終わりの待ち手は見張りと分け合う（[`EndWaiters`]）。
struct FoldedSession {
    session: std::sync::Weak<Session>,
    waiters: Arc<Mutex<EndWaiters>>,
}

/// 番号付きの終了の頼み1つと、それが止める実体の全部（寝ているカードばかりなのに、メモリ不足で
/// セッションを起こせない 実装レビュー第8回 Astra 2）。
///
/// # なぜ実体ごとではなく頼みごとに数えるのか
///
/// 起こしている最中（[`ReviveStage::Spawning`]）の終了は、**古い実体と新しい実体の両方**を
/// 止める。以前は番号を新しい実体にだけ預けていたので、新しい実体を作れなかったときはその場で
/// 「取り下げた」と答え、両方作れたときは新しい実体が終わった時点で答えた——**古いプロセスが
/// まだ終わっていないのに、CLI は止まったと受け取った**。頼み1つが待つ実体を全部数え、全部の
/// 終わりを見届けてから1回だけ答える。
///
/// # 答える条件
///
/// 預け先が出揃ったこと（[`KillJoint::seal`]）と、預けた実体が全部終わったこと（[`KillJoint::ended`]）
/// の両方。出揃う前に数が0になっても答えない——その後に預ける実体があるかもしれない。答えは
/// 1回だけで、預けた実体が1つでもあれば「止めた」、無ければ出揃えた側が渡した答え。
///
/// ロックの順は「実体の預け先 → これ」。答える（`answer_kill`）ときはどちらも握らない。
struct KillJoint {
    card_id: CardId,
    op: OpId,
    state: Mutex<KillJointState>,
}

#[derive(Default)]
struct KillJointState {
    /// 預けて、まだ終わりを見届けていない実体の数
    pending: usize,
    /// 実体を1つでも預けたか（止めた実体がある）
    stopped: bool,
    /// 預け先が出揃ったか。出揃えた側が、預けた実体が無かったときの答えを置く
    sealed: Option<KillOutcome>,
    answered: bool,
}

impl KillJoint {
    fn new(card_id: CardId, op: OpId) -> Arc<Self> {
        Arc::new(Self {
            card_id,
            op,
            state: Mutex::default(),
        })
    }

    /// 実体の終わりを待つ預け先に加える。**既に終わっていれば加えずに `false`**。
    ///
    /// 止める（[`Session::kill`]）より**前に**預けること。後にすると、止めた直後に終わった
    /// 実体を、終わりを見届ける側が知らないまま見落とす。
    fn attach(self: &Arc<Self>, waiters: &Mutex<EndWaiters>) -> bool {
        let mut waiters = waiters.lock().expect("ロックが壊れていない");
        if waiters.ended {
            return false;
        }
        {
            let mut state = self.state.lock().expect("ロックが壊れていない");
            state.pending += 1;
            state.stopped = true;
        }
        waiters.joints.push(Arc::clone(self));
        true
    }

    /// 預け先が出揃った。預けた実体が無ければ `fallback` で答える。
    fn seal(&self, manager: &SessionManager, fallback: KillOutcome) {
        self.settle(manager, |state| state.sealed = Some(fallback));
    }

    /// 預けた実体が1つ終わった（[`SessionManager::answer_end_waiters`] だけが呼ぶ）。
    fn ended(&self, manager: &SessionManager) {
        self.settle(manager, |state| {
            state.pending = state.pending.saturating_sub(1)
        });
    }

    fn settle(&self, manager: &SessionManager, change: impl FnOnce(&mut KillJointState)) {
        let outcome = {
            let mut state = self.state.lock().expect("ロックが壊れていない");
            change(&mut state);
            match state.sealed {
                Some(fallback) if state.pending == 0 && !state.answered => {
                    state.answered = true;
                    Some(if state.stopped {
                        KillOutcome::Stopped
                    } else {
                        fallback
                    })
                }
                _ => None,
            }
        };
        if let Some(outcome) = outcome {
            manager.answer_kill(self.card_id, self.op, outcome);
        }
    }
}

struct Rendered {
    key: (u64, u16, u16),
    screen: String,
}

/// 一覧画面の小窓1枚に対応する、生きているセッション。
pub struct Session {
    pub card_id: CardId,
    meta: Mutex<SessionMeta>,
    process: PtyProcess,
    ring: Mutex<RingBuffer>,
    rendered: Mutex<Option<Rendered>>,
    output: broadcast::Sender<Bytes>,
    /// 停止を要求しているクライアント。1つでも要求していれば読み取りを止める。
    ///
    /// 判定材料をターミナル購読クライアントに限るのは設計§10 の指示。構造化ビューしか
    /// 見ていないクライアントの都合で端末が止まると、全体が停滞してしまう。
    pause_requests: Mutex<HashSet<u64>>,
    /// このセッションに注入したフック設定（一時ファイルとトークン）。
    settings: HookSettings,
    /// SessionStart フックが知らせてきた JSONL の場所。パーサに監視を頼む先でもある。
    ///
    /// **サーバ側へは移さない**（設計§2-2 からの読み替え）。これは PC 上のファイルの
    /// 場所で、サーバに JSONL は存在しない（§3-3）ため、向こうへ置いても使えない。
    transcript_path: Mutex<Option<String>>,
    stale_source_noted: Mutex<Option<String>>,
    subagents: Mutex<HashMap<String, SubagentOutcome>>,
    /// **利用者がダッシュボードから終わらせた**ことの印。立てるのは [`Session::kill`] だけで、
    /// 一度立つと下りない。
    ///
    /// ダッシュボードから終了させた場合、子プロセスは強制終了されるので終了コードは
    /// 非ゼロになる。それをそのまま「異常終了」と表示すると、利用者が自分で終わらせたのに
    /// 落ちたように見えてしまうため、指示した側で印を立てておく。
    ///
    /// **CLI 側の申告（`SessionEnd`）はここへ立てない。** あちらは `/resume` のように
    /// プロセスが生き続ける場面でも飛ぶので**取り消しうる**印であり、下りない印と混ぜると
    /// 呼び戻したあとに本当に落ちたときまで正常終了として表示される。器は `end_report`。
    expected_exit: AtomicBool,
    /// 終了を待っている頼みの番号（寝ているカードばかりなのに、メモリ不足でセッションを
    /// 起こせない 実装レビュー第6回 Astra 1）。プロセスが終わったら [`SessionManager::on_exit`] が
    /// 答える。
    ///
    /// **終わったかの印も同じロックで持つ。** 状態（`meta`）で「もう終わったか」を見てから
    /// 預けると、その間に終わった実体の番号を誰も答えない。
    ///
    /// **終わりを見届ける見張りと分け合う**（[`EndWaiters`]）。実体が先に解放されても番号は残る。
    end_waiters: Arc<Mutex<EndWaiters>>,
    /// CLI からの終了の申告。**立っている間も状態は動かさない。**
    ///
    /// 取り消されるのは、次のフックが1件届いたとき（死んだプロセスはフックを出さない）か、
    /// 猶予を過ぎても生きていたとき。確定は [`SessionManager::on_exit`] が受け持つ。
    end_report: EndReportCell,
    showed_life: AtomicBool,
    /// PTY が何か出力したか（設計§11 の「フック未受信」判定の片側）。
    ///
    /// 「CLI は動いているのにフックが1件も来ない」を見分けるために要る。出力が無い
    /// だけなら単に起動が遅いだけかもしれず、警告を出すのは早すぎる。
    saw_output: AtomicBool,
    /// 出力もフックも無いまま固まっていることを、もう言ったか（設計§8-4）。
    ///
    /// **主経路には要らない。** あちらは `Starting → Unknown` の遷移そのものが
    /// ラッチとして働く（2度目は `status != Starting` で偽になる）。ここが要るのは
    /// **状態を動かさない側**——出力が1バイトも無いセッションは `Starting` のままなので、
    /// 覚えておかないと毎秒言うことになる。
    hook_silence_noted: AtomicBool,
    /// この端末にいま効いている桁行（設計§5-1）。
    ///
    /// **リングの中身は「そのとき描かれた桁行の生バイト」である。** 違う幅で描き直すと
    /// 折り返しがずれて行として読めなくなるので、画面を作り直すときはこの値を使う
    /// （`core/src/client/render.rs` の冒頭が同じ注意を書いている）。
    ///
    /// **固定値では足りない。** ブラウザが端末を1回でも開くと `SubPty` がリサイズを撃ち、
    /// `UnsubPty` は元に戻さない。停滞するのは人がよく見ているカードなので、固定値にすると
    /// **狙って外れる**。
    ///
    /// 更新は [`Session::resize`] が **PTY へ通ったあと**だけ。先に控えると、`process` 側が
    /// 失敗したときに PTY が知らない幅を持つことになる。
    terminal_size: Mutex<(u16, u16)>,
    /// 停滞したカードの画面を、最後に見に行った時刻（設計§5-3）。
    ///
    /// [`hook_silence_noted`](Self::hook_silence_noted) と同じ「覚えておく器」だが、
    /// あちらが「もう言ったか」の1ビットなのに対し、こちらは**間引きの時計**である。
    /// 1秒周期の見張りに相乗りしつつ、描画は5秒に1回しかしない。
    ///
    /// **停滞へ落ちた周に `now` を書き込む**ので、最初の確認はその5秒後になる。落ちた
    /// 瞬間は、直前まで走っていたカードの最後のコマがまだ画面に残っていることがあり、
    /// **いちばん当てにならない瞬間**である（設計§13-7）。
    activity_checked_at: AtomicI64,
    /// サブ待ちかどうかを画面へ見に行った時刻（設計§14 読み替え）。
    ///
    /// [`activity_checked_at`](Self::activity_checked_at) と**別に持つ**。あちらは停滞した
    /// カード、こちらはターンが終わったカードで、**見に行く相手も条件も違う**。1つに
    /// まとめると、片方の間引きがもう片方の間引きを黙って狂わせる。
    waiting_checked_at: AtomicI64,
    /// 端末へ最後に**何かを書き込んだ**時刻（自動スリープ用）。
    ///
    /// # なぜ `last_activity_at` と別に持つのか
    ///
    /// あちらを動かすのは**フックだけ**（`crate::state::apply`）で、**送信していない
    /// 打鍵では1ミリ秒も進まない**——打っている最中はフックが飛ばないからである。
    ///
    /// そのままだと「**1時間58分置いたカードを開き、送らずに長い指示を打っている
    /// 最中にしきい値を越えて殺される**」が起きる。**打ちかけの入力は端末の中にしか
    /// 無いので、消えると戻らない。**
    ///
    /// **`last_activity_at` のほうを打鍵で進めてはいけない。** あちらは停滞の判定にも
    /// 使われていて、進めると「作業中なのに黙っている」を見落とす。だから別に持つ。
    last_input_at: AtomicI64,
    /// 前にサブ待ちを見に行ったときの、端末の累計バイト数（[`Session::scrollback_mark`]）。
    ///
    /// **端末が1バイトも動いていなければ、描き直しても答えは同じである。** 停滞と違って
    /// こちらは**手が空いているカード全部**が対象なので、これが無いと、開いたまま放置した
    /// カードの数だけ 64 KiB の描き直しが5秒おきに永久に走る。
    ///
    /// 待ちの行が出るときも消えるときも端末は必ず書き換わるので、取りこぼしはない。
    waiting_checked_mark: AtomicU64,
    /// 一覧が**続けて何回**見えなかったか（設計§14 読み替え5）。
    ///
    /// **一覧が消えたように見えても、描き直しの隙間かもしれない。** claude の TUI は
    /// メインが走り出すときに一覧を消してからスピナーを描くので、**そのあいだの1回だけ
    /// 「一覧も無い・スピナーも無い」に見える**。そこで入力待ちへ倒すと、**走っている
    /// カードが「終わった」側に見える**——実機で踏んだ（2026-09-06）。
    ///
    /// 一覧が見えたら 0 へ戻す。**倒れる向きを軽いほうへ戻すためだけの仕掛け**で、
    /// 代償はサブが終わってから入力待ちに戻るまでが1回ぶん遅れることである。
    waiting_gone_streak: AtomicU32,
    /// 一覧が**最後に動いた**時刻（設計§14-14）。
    ///
    /// **動かないことは、止まっていることを意味しない。** 一覧の時計が進むのは端末が
    /// 描き直されたときだけで、**メインが手を止めているあいだ（＝まさにサブ待ちの場面）は
    /// 描き直しが止まる**。実機のログでは、同じカードで「2分以上動かない」と「毎周動く」が
    /// 交互に現れ、状態が作業中とサブ待ちと入力待ちを行き来した。
    ///
    /// そこで**動いた時刻を覚えておき、そこから一定のあいだは走っていると見なす**。
    waiting_moved_at: AtomicI64,
    /// 前に写し取った**エージェントの一覧**（設計§14-13）。
    ///
    /// **終わったサブも一覧に残る**ので、在ることでは判定できない。走っているものだけが
    /// 時計を進めるから、**前回と違っていれば走っている**。1枚では決まらないので、
    /// ここに持って見比べる。
    waiting_tree: Mutex<Option<String>>,
    asking: asking::AskingCell,
    /// 答えを待っている確認の列（操作の強化 設計§2）。画面に出すのは先頭の1件。
    prompt: prompt::PromptCell,
    /// 確認の控え（[`SessionMeta::pending_prompt`]）と配信を、**1つずつ順に**行うための鍵。
    ///
    /// 確認の出入りは受け口・画面の答え・別のフックから同時に起きる。控えへ写すのと
    /// 配るのを順に行わないと、古い状態が新しい状態を上書きして画面に残る。
    prompt_sync: Mutex<()>,
    /// 添付の印を待つ上限（画像添付 設計§21 読み替え2）。
    ///
    /// **設定から取る**（`attachment_mark_wait_ms`）。定数のままにすると、
    /// 「印が出ないこと」を確かめるテストが必ず既定の5秒を待ち切り、**その間ずっと
    /// 枠を握って時間に敏感な別のテストを落とす**（実際に落ちた）。
    ///
    /// 実際に待つのは、これに画像の大きさのぶんを足した長さ（[`印を待つ上限`]）。
    attachment_mark_wait: Duration,
    input_box_wait: Duration,
    input_box_seen: AtomicBool,
    cancelled_ops: Mutex<VecDeque<OpId>>,
    taken_back: AtomicU64,
    sent_images: Mutex<sent_images::SentImages>,
    /// いま効いていると分かっている**別名**。分からなければ `None`（設計§5）。
    ///
    /// [`SessionMeta::model`] が持つのは CLI が名乗った**フルID**で、別名とは別物である。
    /// 違う別名が同じフルIDへ落ちることがある（`opus` と `opus[1m]`）ので、
    /// 「もう目的のモデルか」をフルIDだけで判断すると、その組の間を移動できない。
    ///
    /// **`SessionMeta` には載せない。** 画面に出す必要が無く、protocol は共有境界で
    /// 変更のハードルが高い。
    ///
    /// 分からなくなったら**素直に `None` へ戻す**。分かっているふりで持つと、
    /// 送るべき切替を送らない判断に使われる。
    model_alias: Mutex<Option<ModelId>>,
    /// この端末の画面を作る相手（セルフホストモードだけ。設計§7-2）。
    ///
    /// ローカルモードでは `None`。生バイトをそのまま配れる相手（同じ PC のブラウザ）が
    /// 居るので、画面を作る理由が無い——**作ると CPU とメモリを黙って食う**だけになる。
    screen: Option<Arc<screen::TermEmulator>>,
    /// モデルの切替が走っている間だけ立つ。
    ///
    /// 切替は確認待ち（4秒）と確定待ち（15秒）を**プロセス全体のロックを持ったまま**
    /// 過ごす。印が無いと、連打したぶんだけタスクがロック待ちの行列に並び、
    /// **他のカードの切替まで全部その後ろで待つ**（5回で約76秒）。
    ///
    /// [`SessionMeta::model_requested`] を印の代わりにはしない。あれは端末へ送った
    /// **あと**に立つので、送る前の隙間を2本目が通り抜ける。
    model_switching: AtomicBool,
    /// エフォートの切替を送っている最中か。**本文と確定を別々に書く**（[`Session::send_instruction`]）
    /// ので、2本が重なると本文が2つ並んでから確定が2回走り、**1つのプロンプトとして
    /// 送信される**。重なる頼みはその場で断る（[`EffortSwitchError::Busy`]）。
    effort_switching: AtomicBool,
    screen_drive: tokio::sync::Mutex<()>,
    rewinding: AtomicBool,
    sending: AtomicUsize,
    relay: relay::RelayCell,
    relay_sync: Mutex<()>,
    relay_drive: relay::RelayDrive,
    me: Weak<Session>,
    events: Arc<dyn EventSink>,
}

#[derive(PartialEq)]
enum BoxAfterSubmit {
    Left,
    Gone,
    Hidden,
}

struct SendInFlight<'a> {
    session: &'a Session,
}

impl Drop for SendInFlight<'_> {
    fn drop(&mut self) {
        self.session.sending.fetch_sub(1, Ordering::SeqCst);
    }
}

struct RewindInFlight<'a> {
    session: &'a Session,
}

impl Drop for RewindInFlight<'_> {
    fn drop(&mut self) {
        self.session.rewinding.store(false, Ordering::SeqCst);
    }
}

/// エフォート切替が走っていることの印。落ちると印も下りる。
struct EffortInFlight<'a> {
    session: &'a Session,
}

impl Drop for EffortInFlight<'_> {
    fn drop(&mut self) {
        self.session.effort_switching.store(false, Ordering::SeqCst);
    }
}

/// モデル切替が走っていることの印。落ちると印も下りる。
struct SwitchInFlight<'a> {
    session: &'a Session,
}

impl Drop for SwitchInFlight<'_> {
    fn drop(&mut self) {
        self.session.model_switching.store(false, Ordering::SeqCst);
    }
}

/// スクロールバックの中身まで出すと数MBの表示になるので、要点だけを出す。
impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let meta = self.meta();
        f.debug_struct("Session")
            .field("card_id", &self.card_id)
            .field("project", &meta.project)
            .field("status", &meta.status)
            .finish_non_exhaustive()
    }
}

/// フックが知らせてきた JSONL の場所と、**それが乗り換えかどうか**。
///
/// **区別が要る理由。** ダッシュボードを起こし直すと `transcript_path` は `None` へ戻り、
/// **最初のフックで必ず「新しい場所」に見える**。ここで木を捨てると
/// **再起動のたびに全カードの履歴が消える**。**初めて名乗ったのか、別のファイルへ
/// 移ったのか**を、呼ぶ側が見分けられなければならない。
#[derive(Debug, Clone)]
struct TranscriptLearned {
    /// 監視してほしい JSONL の場所。
    path: String,
    /// **それまで別のファイルを見ていたか。** ターミナルの中で `/resume` や `/clear` を
    /// 打つと、claude は**別の JSONL へ移る**。このとき捨てないと、1枚のカードの木に
    /// **前のセッションと新しいセッションのノードが積み上がる**（実測：1,963件）。
    switched: bool,
}

impl Session {
    pub fn meta(&self) -> SessionMeta {
        self.meta.lock().expect("ロックが壊れていない").clone()
    }

    pub fn status(&self) -> SessionStatus {
        self.meta.lock().expect("ロックが壊れていない").status
    }

    /// 現在のスクロールバックと、その続きを受け取る購読口を**同時に**取得する。
    ///
    /// スナップショットと購読開始がずれると、間に流れたバイトを取りこぼすか、逆に
    /// スナップショットに含まれるバイトを二重に書いてしまう。どちらも端末の表示を壊すので、
    /// リングバッファのロックを握ったまま両方を作って隙間を無くしている
    /// （配信側の [`Self::publish_output`] も同じロックを追記と送信の両方で握る）。
    pub fn subscribe_with_snapshot(&self) -> (Bytes, broadcast::Receiver<Bytes>) {
        let ring = self.ring.lock().expect("ロックが壊れていない");
        let receiver = self.output.subscribe();
        let snapshot = Bytes::from(frame::encode(
            FrameKind::PtySnapshot,
            self.card_id,
            &ring.snapshot(),
        ));
        (snapshot, receiver)
    }

    /// 現在のスクロールバック全体を、画面リセット付きのフレームとして取り出す。
    ///
    /// 取りこぼしたクライアントを作り直すときに使う。
    pub fn snapshot_frame(&self) -> Bytes {
        let payload = self.ring.lock().expect("ロックが壊れていない").snapshot();
        Bytes::from(frame::encode(
            FrameKind::PtySnapshot,
            self.card_id,
            &payload,
        ))
    }

    /// いま端末に溜まっている量（バイト）。
    ///
    /// 「描画が落ち着いたか」を安く見るための口。内容を毎回文字列へ起こすと、
    /// スクロールバック1MiB を何度も複製することになる。
    pub fn scrollback_len(&self) -> usize {
        self.ring.lock().expect("ロックが壊れていない").len()
    }

    /// いま端末に出ている内容を文字列として覗く。
    ///
    /// **表示を組み立てるために使ってはいけない。** 構造化ビューは JSONL とフックから
    /// 作るのが本設計の柱で、ANSI 画面の解析はしない（要件）。ここは
    /// 「キーを送る前に、送ってよい画面かを確かめる」ためだけの口
    /// （自己修復が無人でセッションを操るときに要る。フェーズ3で、画面を見ずに送った
    /// キーが別の相手に吸われる事故を実測している）。
    pub fn scrollback_text(&self) -> String {
        let payload = self.ring.lock().expect("ロックが壊れていない").bytes();
        String::from_utf8_lossy(&payload).into_owned()
    }

    /// いま端末に出ている画面を、**描き終えた姿**の文字列で返す。
    ///
    /// カーソルの位置を読むための口（無人のセッションが確認の画面に答える前に、どの選択肢に
    /// カーソルがあるかを見る）。[`Session::scrollback_text`] や [`Session::scrollback_tail`] は
    /// 描き直しの途中の姿が積み重なった文字列なので、**「いまカーソルがどこか」には使えない**。
    ///
    /// 表示を組み立てるために使ってはいけない（[`Session::scrollback_text`] と同じ）。
    /// 費用はリング全体を描き直すぶん（既定 1 MiB で約 7 ms）。起動直後の短いあいだだけ
    /// 呼ぶ想定で、毎秒呼ぶ見張りには使わない。
    pub fn rendered_screen(&self) -> String {
        let (cols, rows) = *self.terminal_size.lock().expect("ロックが壊れていない");
        let mut rendered = self.rendered.lock().expect("ロックが壊れていない");
        // **`ring` のロックの中で描かない**（[`Session::terminal_shows_activity`] と同じ作法）
        let (key, payload) = {
            let ring = self.ring.lock().expect("ロックが壊れていない");
            let key = (ring.written(), cols, rows);
            if let Some(kept) = rendered.as_ref()
                && kept.key == key
            {
                return kept.screen.clone();
            }
            (key, ring.snapshot())
        };
        let screen = activity::render(&payload, cols, rows);
        *rendered = Some(Rendered {
            key,
            screen: screen.clone(),
        });
        screen
    }

    /// 端末の**末尾だけ**を文字列として覗く。
    ///
    /// 権限モードのフッタを読むための口（設計§11）。フッタは画面が更新されるたびに
    /// 書き直されるので末尾に必ず現れる。1秒周期の見張りから毎回呼ばれるため、
    /// [`Session::scrollback_text`] のように全体を複製してはいけない。
    pub fn scrollback_tail(&self, limit: usize) -> String {
        String::from_utf8_lossy(&self.scrollback_tail_bytes(limit)).into_owned()
    }

    /// 端末の末尾を**生バイトのまま**覗く。
    ///
    /// 端末エミュレータへ食わせるための口（設計§5-1）。[`Session::scrollback_tail`] を
    /// 通してから `as_bytes()` で戻してはいけない——**末尾で切れたマルチバイト文字が
    /// `U+FFFD` に化けて元へ戻らない**ので、パーサが本来と違うものを描く。
    pub fn scrollback_tail_bytes(&self, limit: usize) -> Vec<u8> {
        self.ring.lock().expect("ロックが壊れていない").tail(limit)
    }

    /// 停滞したカードの端末に、走っている印が出ているか（設計§3・§5）。
    ///
    /// **`ring` のロックの中で描かない。** 複製を取ったらすぐ離す——毎フレーム
    /// `ring` を握る出力の配信と、一覧を読む側を待たせないためである（[`Session::sweep`]
    /// の既存の並びと同じ考え方）。
    ///
    /// **末尾だけで描かない。** 変わっていない字が抜けた画面になり、走っている印を見落とす。
    fn terminal_shows_activity(&self) -> bool {
        let (cols, rows) = *self.terminal_size.lock().expect("ロックが壊れていない");
        let payload = self.ring.lock().expect("ロックが壊れていない").snapshot();
        let screen = activity::render(&payload, cols, rows);
        let running = activity::is_running(&screen);
        // **材料を並べる。** ここを外すと「走っているのに入力待ち」になり、しかも
        // 停滞から出たあとは二度と見に行かないので**その1回で確定してしまう**。
        // 桁行・読んだ量・描けた量を残しておかないと、外した理由を後から絞れない
        // （実際に、証拠が無くて原因を絞れない場面を踏んだ）。カード1枚につき5秒に
        // 1回で、しかも停滞している間だけなので、量は問題にならない
        tracing::debug!(
            card_id = %self.card_id,
            running,
            cols,
            rows,
            replay_bytes = payload.len(),
            screen_chars = screen.chars().count(),
            "停滞したカードの画面を見た"
        );
        running
    }

    /// 端末のフッタに走っているサブエージェントの一覧が出ているかと、**メインが走って
    /// いるか**（設計§14 読み替え3）。
    ///
    /// **1枚の画面から2つとも取る。** 別々に読むと、あいだに1ターン挟まったときに
    /// 「走行中かつ一覧在り」が両立して見え、走っているメインをサブ待ちへ落とす。
    ///
    /// # 末尾だけでは、一覧は読めない（2026-09-05・実測で覆った）
    ///
    /// かつてはここも [`Session::terminal_shows_activity`] と同じく、リングバッファの
    /// **末尾 64 KiB だけ**をまっさらな `vt100` へ流し直していた。**それでは一覧が
    /// 見えない。** claude の TUI は**変わった行しか描き直さない**ので、手が空いた
    /// カードの末尾にはスピナーや時計の更新しか入らない——**一覧はサブが立った瞬間に
    /// 一度描かれたきり動かない**ものなので、窓の外へ落ちたまま二度と現れない。
    ///
    /// 実機での実測（カード1枚）：実物の画面が 1486 文字あるのに対し、末尾から組み立てた
    /// 画面は 149〜259 文字。一覧が画面に実在するのに、**113 回続けて「出ていない」**と
    /// 答えていた。
    ///
    /// **だからリング全体を描き直す。** これは新しい購読者へ配っている全画面
    /// （[`Session::snapshot_frame`]）と同じ材料で、**ブラウザや CLI が正しい画面を
    /// 描けているのはこれのおかげ**である。判定だけ別の（狭い）材料を使っていたのが
    /// 今回の誤りだった。
    ///
    /// **配信用の端末エミュレータは使えない。** あれはセルフホストモードでしか作られず
    /// （`EventSink::screens_enabled` の既定が偽）、利用者が実際に使うローカルモードには
    /// 存在しない。
    ///
    /// # 費用
    ///
    /// リングの既定は 1 MiB で、描き直しは release で **7.4 ms**（実測）。5秒に1回まで
    /// かつ**端末が1バイトも動いていなければ読まない**ので、止まっているカードは何枚
    /// あってもここへ来ない。
    fn terminal_subagent_view(&self) -> (bool, bool, bool) {
        let (cols, rows) = *self.terminal_size.lock().expect("ロックが壊れていない");
        // **`ring` のロックの中で描かない**（[`Session::terminal_shows_activity`] と同じ作法）
        let payload = self.ring.lock().expect("ロックが壊れていない").snapshot();
        let screen = activity::render(&payload, cols, rows);
        let tree = activity::agent_tree(&screen);
        let main_running = activity::is_running(&screen);
        // **一覧が「在るか」ではなく「動いたか」を見る**（設計§14-13）。**終わったサブも
        // 一覧に残る**ので、在ることは走っていることを意味しない。走っているものだけが
        // 時計を進めるので、**前に写し取ったものと違っていれば走っている。**
        let (moved, present, lines) = {
            let mut last = self.waiting_tree.lock().expect("ロックが壊れていない");
            // 比べる相手が無い初回は「動いていない」に倒す。次の回で決まる
            let moved = matches!((last.as_ref(), tree.as_ref()), (Some(before), Some(now)) if before != now);
            let present = tree.is_some();
            let lines = tree.as_ref().map_or(0, |tree| tree.lines().count());
            *last = tree;
            (moved, present, lines)
        };
        // **材料を並べる。** 画面読みは版で壊れる前提なので、外したときに読んだ量と
        // 描けた量が無いと理由を絞れない。**今回の不具合は「判定関数ではなく食わせて
        // いる画面が狭かった」形だった**ので、この2つが揃っていることに意味がある
        tracing::debug!(
            card_id = %self.card_id,
            moved,
            present,
            main_running,
            cols,
            rows,
            tree_lines = lines,
            replay_bytes = payload.len(),
            screen_chars = screen.chars().count(),
            "サブエージェントの一覧が出ているか画面を見た"
        );
        (moved, present, main_running)
    }

    /// いまの位置に目印を打つ。
    ///
    /// 「ここから後に届いたものだけを見たい」ときに、先に控えておく値。
    /// [`Session::scrollback_len`] と違って**捨てた分も数え続ける**ので、
    /// 時間が経っても位置の比較に使える。
    pub fn scrollback_mark(&self) -> u64 {
        self.ring.lock().expect("ロックが壊れていない").written()
    }

    /// 目印より後に届いた出力だけを覗く。
    ///
    /// [`Session::scrollback_tail`] との違いは**過去を巻き込まないこと**。画面の残骸に
    /// 反応してキーを送る事故（モデル切替の確認ダイアログで実測）を防ぐためにある。
    pub fn scrollback_since(&self, mark: u64, limit: usize) -> String {
        let payload = self
            .ring
            .lock()
            .expect("ロックが壊れていない")
            .since(mark, limit);
        String::from_utf8_lossy(&payload).into_owned()
    }

    /// いまの権限モード（分かっていれば）。
    pub fn permission_mode(&self) -> Option<PermissionMode> {
        self.meta
            .lock()
            .expect("ロックが壊れていない")
            .permission_mode
            .clone()
    }

    /// 端末に出ている内容から、いまのモードを読む。
    fn read_footer_mode(&self) -> Option<PermissionMode> {
        permission::parse_footer(&self.scrollback_tail(FOOTER_TAIL))
    }

    /// モードを控える。変わっていれば `true`。
    fn store_permission_mode(&self, mode: PermissionMode) -> bool {
        let mut meta = self.meta.lock().expect("ロックが壊れていない");
        if meta.permission_mode.as_ref() == Some(&mode) {
            return false;
        }
        meta.permission_mode = Some(mode);
        true
    }

    /// CLI が付けた名前を控える。変わっていれば `true`（設計§4）。
    ///
    /// **同じ題は履歴に何度も書かれる**（実測では1ファイルに2件）ので、変わっていない
    /// ときに `true` を返すと、読み直すたびにカード1枚の配り直しが記録層と全ブラウザまで
    /// 波及する。ここが「変わったときだけ」の最後の砦になる——パーサ側でも同じ判定を
    /// しているが、**再起動を跨ぐと向こうの記憶は消える**（設計§2-2）。
    fn store_session_title(&self, title: String) -> bool {
        let mut meta = self.meta.lock().expect("ロックが壊れていない");
        if meta.session_title.as_ref() == Some(&title) {
            return false;
        }
        meta.session_title = Some(title);
        true
    }

    /// 権限モードを目的の値へ切り替える（設計§6）。
    ///
    /// # 巡回順を決め打ちしない
    ///
    /// Shift+Tab の巡回に入るモードは起動条件とアカウントで変わり、`dontAsk` は
    /// そもそも入らない（設計§11 の実測）。そこで **1回押すごとに読んで、目的に着くまで
    /// 繰り返す**。出発点へ戻ったら一巡＝到達できないと判定して打ち切る。
    ///
    /// # 送る前に画面を確かめる
    ///
    /// 現在のモードが読めない＝フッタが出ていない（メニューや確認が出ている）ときは
    /// **送らない**。このPJTは、画面を見ずにキーを送って別の相手に届いた事故を
    /// 実測している（初期実装フェーズ3）。
    pub async fn switch_permission_mode(
        &self,
        target: &PermissionMode,
    ) -> Result<PermissionMode, SwitchError> {
        let _screen = self.screen_drive.lock().await;
        let start = self.read_footer_mode().ok_or(SwitchError::Unreadable)?;
        if &start == target {
            self.store_permission_mode(start.clone());
            return Ok(start);
        }

        // 1回押すごとに「押す前」と比べる。**押した結果が描かれる前に次を押してはいけない** —
        // 飛び越して目的地を通り過ぎる
        let mut previous = start.clone();
        for _ in 0..CYCLE_LIMIT {
            self.write_input(CYCLE_KEY)
                .map_err(|err| SwitchError::Write(format!("{err:#}")))?;

            let Some(current) = self.wait_for_footer_move(&previous).await else {
                // 押しても画面が変わらない。到達できないのとは別の話（メニューが出ている、
                // 描画が極端に遅い等）なので、**そう言う**。ここで「到達できません」と
                // 返すと、実際には行けるモードを行けないと嘘をつくことになる
                return Err(SwitchError::NoResponse);
            };
            self.store_permission_mode(current.clone());

            if &current == target {
                return Ok(current);
            }
            if current == start {
                // 一巡して戻ってきた。これ以上押しても同じところを回るだけ
                return Err(SwitchError::Unreachable(target.to_string()));
            }
            previous = current;
        }

        Err(SwitchError::Unreachable(target.to_string()))
    }

    /// モデルの切替を要求する（設計§5 の手順1〜4）。
    ///
    /// 戻り値は「どの位置で送ったか」。`None` は**もう目的のモデルだった**という意味で、
    /// 失敗ではない。返した目印は [`Session::settle_model_switch`] へそのまま渡す。
    ///
    /// # 送る前に値を確かめる
    ///
    /// 切替先はそのまま `/model <値>` として端末へ貼られる。改行が混ざっていると
    /// **末尾の確定で全体が1つのプロンプトになる**ので、送る前に弾く（[`model::target_problem`]）。
    /// 画面の判定より先に見るのは、理由が入れ替わらないようにするため。
    ///
    /// # 送る前に画面を確かめる
    ///
    /// 権限モードと同じ原則（設計§5）。フッタが読めない＝メニューや確認が出ている
    /// 状態でキーを送ると、別の相手に吸われる。このPJTは同じ事故を2回実測している。
    /// モデルの取得に端末を読まなくなっても、**送ってよい画面かの判断には端末を読む**。
    ///
    /// # 送ったら楽観更新を立てる
    ///
    /// 確定値が届くのは次の `refreshInterval` の周期なので、その間ずっと古い値を
    /// 出すと「押したのに反応しない」ように見える。要求値を別フィールドに立てて
    /// 手応えを返す。確定と混ざらないよう、入れ物は分けてある。
    pub async fn request_model(
        &self,
        target: &ModelId,
        resolved: Option<&ModelId>,
    ) -> Result<Option<u64>, ModelSwitchError> {
        if let Some(problem) = model::target_problem(target) {
            return Err(ModelSwitchError::InvalidTarget(problem));
        }
        if self.read_footer_mode().is_none() || self.dialog_is_open() {
            return Err(ModelSwitchError::Unreadable);
        }

        let current = self.meta().model;
        if model::is_already_current(
            target,
            self.model_alias().as_ref(),
            resolved,
            current.as_ref(),
        ) {
            return Ok(None);
        }

        // **書く直前に目印を打つ。** これより後に届いたものだけが「この切替への反応」で、
        // 前回の切替で出た確認ダイアログの残骸は目印より前に落ちる
        let mark = self.scrollback_mark();
        self.write_instruction_now(&model::switch_command(target), &[], &[], &|| {}, None)
            .await
            .map_err(|err| ModelSwitchError::Write(format!("{err:#}")))?;
        self.store_model_requested(Some(target.clone()));
        Ok(Some(mark))
    }

    /// 送ったあとの後始末（設計§5 の手順6）。
    ///
    /// 1. 確認画面が出ていたら答える（会話が進んでいるときだけ出る。設計§11）
    /// 2. `statusLine` からの確定を待つ
    /// 3. 待っても来なければ**楽観更新を取り消す**
    ///
    /// 戻り値は「確定したか」。取り消した場合は `false` で、画面は確定値（多くは
    /// 切替前のモデル）に戻る。CLI が拒否したのに切り替わったように見せ続けるより、
    /// 元に戻って「変わらなかった」と分かるほうがよい。
    ///
    /// `since` は [`Session::request_model`] が返した目印。確認画面を探す範囲を
    /// **送ったあとに届いたぶんへ限る**ために要る。
    pub async fn settle_model_switch(&self, since: u64) -> bool {
        let answered = self.answer_switch_confirmation(since).await;
        self.await_model_report(answered).await
    }

    async fn await_model_report(&self, answered: bool) -> bool {
        if !answered {
            self.store_model_requested(None);
            return false;
        }

        let deadline = tokio::time::Instant::now() + MODEL_SETTLE;
        while tokio::time::Instant::now() < deadline {
            tokio::time::sleep(MODEL_STEP).await;
            // 確定は受信口（[`crate::model_post`] の受け側）が消す。ここは消えたことを見るだけ
            if self.meta().model_requested.is_none() {
                return true;
            }
        }

        tracing::warn!(
            card_id = %self.card_id,
            "モデルの切替を送りましたが、CLI が名乗り直しませんでした。切替前の表示へ戻します"
        );
        self.store_model_requested(None);
        // 効いたのか拒否されたのか分からない。**分かっているふりで持たない**
        self.store_model_alias(None);
        false
    }

    fn refuse_while_rewinding(&self) -> anyhow::Result<()> {
        if self.rewinding.load(Ordering::SeqCst) {
            anyhow::bail!("巻き戻しの最中なので、指示は送れません（終わってからもう一度どうぞ）");
        }
        Ok(())
    }

    fn begin_send(&self) -> anyhow::Result<SendInFlight<'_>> {
        self.sending.fetch_add(1, Ordering::SeqCst);
        let guard = SendInFlight { session: self };
        self.refuse_while_rewinding()?;
        Ok(guard)
    }

    pub fn write_terminal_input(&self, bytes: &[u8]) -> anyhow::Result<()> {
        if self.rewinding.load(Ordering::SeqCst) {
            anyhow::bail!(REWIND_TERMINAL_INPUT_REFUSED);
        }
        if matches!(bytes, b"\x1b[A" | b"\x1bOA" | b"\x1b") {
            self.taken_back.fetch_add(1, Ordering::SeqCst);
        }
        self.write_input(bytes)
    }

    pub fn is_rewinding(&self) -> bool {
        self.rewinding.load(Ordering::SeqCst)
    }

    pub async fn rewind(
        &self,
        target: &protocol::RewindTarget,
        action: protocol::RewindAction,
    ) -> protocol::RewindOutcome {
        self.rewind_with(target, action, &rewind::Timing::default())
            .await
    }

    pub async fn rewind_with(
        &self,
        target: &protocol::RewindTarget,
        action: protocol::RewindAction,
        timing: &rewind::Timing,
    ) -> protocol::RewindOutcome {
        let refused = |message: &str| protocol::RewindOutcome {
            ok: false,
            message: message.to_string(),
            restored_text: None,
            stopped_screen: None,
        };
        let (status, has_prompt) = {
            let meta = self.meta.lock().expect("ロックが壊れていない");
            (meta.status, meta.pending_prompt.is_some())
        };
        if status != SessionStatus::WaitingInput {
            return refused(
                "入力待ちのときだけ巻き戻せます。Claude の作業や確認が終わってからもう一度どうぞ",
            );
        }
        if has_prompt {
            return refused("答えを待っている確認があるので、巻き戻しは始められません");
        }
        let Some(_in_flight) = self.begin_rewind() else {
            return refused("ほかの巻き戻しが進んでいる最中です");
        };
        let sends_ended = tokio::time::Instant::now() + REWIND_WAIT_FOR_SENDS;
        while self.sending.load(Ordering::SeqCst) > 0 {
            if tokio::time::Instant::now() >= sends_ended {
                return refused(
                    "指示を送っている最中なので、巻き戻しは始められません。終わってからもう一度どうぞ",
                );
            }
            tokio::time::sleep(REWIND_WAIT_FOR_SENDS_POLL).await;
        }
        rewind::run(self, target, action, timing).await
    }

    fn begin_rewind(&self) -> Option<RewindInFlight<'_>> {
        self.rewinding
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| RewindInFlight { session: self })
    }

    /// 会話が進んだ状態で出る「Switch model?」に答える（設計§11）。
    ///
    /// **画面を読んでから送る。** 既定のカーソルは「はい」の側にあるが、決め打ちで
    /// Enter を送ると、確認が出ていない場合に**入力欄の中身を確定させてしまう**。
    /// 全承認スキップの確認と同じ作法にしてある（[`answer_bypass_notice`]）。
    ///
    /// # 見るのは「送ったあとに届いたぶん」だけ
    ///
    /// ダイアログは切替のたびにスクロールバックへ残る。末尾から探すと、**2回目以降の
    /// 切替で前回の残骸に一致する**。確認は出ていないので入力欄は空のままで、そこへ
    /// 送った `1` は**本物の Claude への指示として確定される**（ターンを1回消費し、
    /// 履歴も汚れる）。目印より後だけを見れば、この経路が塞がる。
    ///
    /// 確認が出ないほうが普通なので、待たずに帰るのが既定の道筋。
    async fn answer_switch_confirmation(&self, since: u64) -> bool {
        let deadline = tokio::time::Instant::now() + MODEL_CONFIRM_WAIT;
        let mut unreadable = None;
        let mut moved: Option<(usize, tokio::time::Instant)> = None;
        while tokio::time::Instant::now() < deadline {
            tokio::time::sleep(MODEL_STEP).await;
            if self.meta().model_requested.is_none() {
                return true;
            }

            if !model::looks_like_confirmation(&self.scrollback_since(since, FOOTER_TAIL)) {
                continue;
            }
            let screen = self.rendered_screen();
            let (key, what, from) =
                match permission::next_confirm_step(&screen, &model::SWITCH_AFFIRMATIVE) {
                    permission::ConfirmStep::Confirm { label } => {
                        tracing::info!(
                            card_id = %self.card_id,
                            chosen = %label,
                            "モデル切替の確認に答えます"
                        );
                        self.send_key(permission::KEY_ENTER, "モデル切替の確定");
                        return true;
                    }
                    permission::ConfirmStep::MoveDown { selected } => (
                        permission::KEY_DOWN,
                        "モデル切替の確認のカーソルを下げる",
                        selected,
                    ),
                    permission::ConfirmStep::MoveUp { selected } => (
                        permission::KEY_UP,
                        "モデル切替の確認のカーソルを上げる",
                        selected,
                    ),
                    permission::ConfirmStep::Unreadable(reason) => {
                        unreadable = Some((reason, screen));
                        continue;
                    }
                };
            unreadable = None;
            let now = tokio::time::Instant::now();
            if moved.is_some_and(|(before, at)| {
                before == from && now.duration_since(at) < MODEL_CONFIRM_MOVE_SETTLE
            }) {
                continue;
            }
            self.send_key(key, what);
            moved = Some((from, now));
        }
        let Some((reason, screen)) = unreadable else {
            return moved.is_none();
        };
        tracing::warn!(
            card_id = %self.card_id,
            reason,
            screen = %screen_tail(&screen),
            "モデル切替の確認が出ていますが、受け入れる選択肢を読み取れませんでした。画面の台か、ターミナルから答えてください"
        );
        false
    }

    /// エフォートを切り替える。**`/effort` のスライダーを開き、1段ずつ動かして読み直し、
    /// 「このセッションの間だけ」のキーで確定する**（[`effort`] の冒頭）。値の確定は
    /// `statusLine` が告げる（[`Session::store_effort`]）。
    ///
    /// 途中で読めなくなったら、開いた画面を Esc で閉じて断る。設定ファイルに保存される
    /// キー（`enter to save`）は押さない。
    pub async fn request_effort(&self, level: &str) -> Result<(), EffortSwitchError> {
        if let Some(problem) = effort::level_problem(level) {
            return Err(EffortSwitchError::InvalidLevel(problem));
        }
        let Some(_in_flight) = self.begin_effort_switch() else {
            return Err(EffortSwitchError::Busy);
        };
        let _screen = self.screen_drive.lock().await;
        if self.read_footer_mode().is_none() || self.dialog_is_open() {
            return Err(EffortSwitchError::Unreadable);
        }
        let _sending = self
            .begin_send()
            .map_err(|err| EffortSwitchError::Write(format!("{err:#}")))?;
        let since = self.scrollback_mark();
        self.write_instruction_now(effort::OPEN_COMMAND, &[], &[], &|| {}, None)
            .await
            .map_err(|err| EffortSwitchError::Write(format!("{err:#}")))?;
        let result = self.drive_effort_slider(level, since).await;
        if result.is_err() {
            self.close_effort_slider().await;
        }
        result
    }

    async fn close_effort_slider(&self) {
        let deadline = tokio::time::Instant::now() + EFFORT_CLOSE_WAIT;
        let mut pressed: Option<tokio::time::Instant> = None;
        while tokio::time::Instant::now() < deadline
            && effort::read_slider(&self.rendered_screen()).is_some()
        {
            if pressed.is_none_or(|at| at.elapsed() >= EFFORT_KEY_REACTION) {
                self.send_key(b"\x1b", "エフォートの画面を閉じる");
                pressed = Some(tokio::time::Instant::now());
            }
            tokio::time::sleep(EFFORT_STEP).await;
        }
    }

    async fn drive_effort_slider(&self, level: &str, since: u64) -> Result<(), EffortSwitchError> {
        let opened_by = tokio::time::Instant::now() + EFFORT_OPEN_WAIT;
        let deadline = opened_by + EFFORT_DRIVE_WAIT;
        let mut opened = false;
        let mut committed = false;
        let mut seen: Option<effort::Slider> = None;
        let mut pressed: Option<(usize, tokio::time::Instant)> = None;
        let mut gone: Option<tokio::time::Instant> = None;
        while tokio::time::Instant::now() < deadline {
            tokio::time::sleep(EFFORT_STEP).await;
            let slider = (opened || self.scrollback_since(since, FOOTER_TAIL).contains('▲'))
                .then(|| effort::read_slider(&self.rendered_screen()))
                .flatten();
            let Some(slider) = slider else {
                if committed {
                    return Ok(());
                }
                if !opened && tokio::time::Instant::now() >= opened_by {
                    return Err(EffortSwitchError::NotOpened);
                }
                let since_gone = *gone.get_or_insert_with(tokio::time::Instant::now);
                if opened && since_gone.elapsed() >= EFFORT_KEY_REACTION {
                    return Err(EffortSwitchError::NoResponse);
                }
                seen = None;
                continue;
            };
            opened = true;
            gone = None;
            let steady = seen.as_ref() == Some(&slider);
            seen = Some(slider.clone());
            if !steady {
                continue;
            }
            let step = effort::next_step(&slider, level);
            if step == effort::Step::NotOffered {
                return Err(EffortSwitchError::NotOffered {
                    level: level.to_string(),
                    offered: slider.levels.join("・"),
                });
            }
            let waiting = pressed
                .is_some_and(|(from, at)| from == slider.at && at.elapsed() < EFFORT_KEY_REACTION);
            if waiting {
                continue;
            }
            let (key, what): (&[u8], _) = match step {
                effort::Step::Right => (b"\x1b[C", "エフォートを上げる"),
                effort::Step::Left => (b"\x1b[D", "エフォートを下げる"),
                effort::Step::Commit(commit) => {
                    committed = true;
                    let key: &[u8] = match commit {
                        effort::Commit::SessionKey => b"s",
                        effort::Commit::Enter => b"\r",
                    };
                    (key, "エフォートの確定（このセッションだけ）")
                }
                effort::Step::NoSessionOnly => return Err(EffortSwitchError::NoSessionOnly),
                effort::Step::Wait | effort::Step::NotOffered => continue,
            };
            self.send_key(key, what);
            pressed = Some((slider.at, tokio::time::Instant::now()));
        }
        Err(EffortSwitchError::NoResponse)
    }

    fn dialog_is_open(&self) -> bool {
        let meta = self.meta.lock().expect("ロックが壊れていない");
        meta.screen_relay.is_some() || meta.pending_prompt.is_some()
    }

    fn begin_effort_switch(&self) -> Option<EffortInFlight<'_>> {
        self.effort_switching
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| EffortInFlight { session: self })
    }

    /// `statusLine` が告げたエフォートを控える。**変わったときだけ `true`。**
    ///
    /// 値は3秒ごとに届くので、変化が無ければ何も配らない（[`Session::store_context_usage`]
    /// と同じ関門）。`None` は「まだ分からない」か「そのモデルが受け付けない」で、
    /// 消える向きも通す。
    pub fn store_effort(&self, effort: Option<String>) -> bool {
        let mut meta = self.meta.lock().expect("ロックが壊れていない");
        if meta.effort == effort {
            return false;
        }
        meta.effort = effort;
        true
    }

    /// 答えを待っている確認の控え（[`SessionMeta::pending_prompt`]）を、確認の置き場の
    /// いまの状態へ揃えて、その状態を返す。**呼ぶ側はこの値を配る。**
    ///
    /// 揃える・配るを**同じ鍵の中**で行う（[`Session::prompt_sync`]）。呼び出しごとに
    /// 置き場の「いま」を読み直すので、順序が入れ替わっても最後に見たものが残る。
    fn sync_prompt_meta(&self, events: &dyn EventSink) -> Option<PendingPrompt> {
        let _order = self.prompt_sync.lock().expect("ロックが壊れていない");
        let current = self.prompt.current();
        self.meta
            .lock()
            .expect("ロックが壊れていない")
            .pending_prompt = current.clone();
        events.emit(ServerMessage::Prompt {
            card_id: self.card_id,
            prompt: current.clone(),
        });
        current
    }

    /// 画面から確認に答えた直後、フックが立てた「権限確認待ち」を下ろす。**変えたときだけ `true`。**
    ///
    /// 許可は直後に `PreToolUse`／`PostToolUse` が届いて作業中へ戻る。**拒否・計画の修正依頼は
    /// ツールが動かないので、戻すフックが1つも来ない**——`Stop` は権限確認待ちを上書きしない
    /// 決まりのため、Claude が理由を読んで返答を終えても、次の指示まで「権限確認待ち」のまま残る。
    /// 答えた時点で人の判断は済んでいるので、ここで下ろす。会話ごと中断する拒否だけは、
    /// そのまま入力待ちになる。
    fn release_permission_wait_after_answer(&self, answer: &PromptAnswer, now: Timestamp) -> bool {
        let mut meta = self.meta.lock().expect("ロックが壊れていない");
        if meta.status != SessionStatus::WaitingPermission {
            return false;
        }
        let interrupted = matches!(
            answer,
            PromptAnswer::Deny {
                interrupt: true,
                ..
            }
        );
        meta.status = if interrupted {
            SessionStatus::WaitingInput
        } else {
            SessionStatus::Working
        };
        meta.last_activity_at = now;
        true
    }

    /// CLI が名乗ったモデルを控える。変わったときだけ `true`。
    ///
    /// **ここが「正」の入り口**（設計§1）。`statusLine` から届いた値だけがここを通る。
    /// 値が動いたら楽観更新は役目を終えるので、同時に落とす。
    pub fn store_model(&self, id: ModelId, label: Option<String>) -> bool {
        let mut meta = self.meta.lock().expect("ロックが壊れていない");
        let same = meta.model.as_ref() == Some(&id) && meta.model_label == label;
        if same {
            // 値が動いていないなら、楽観更新も残したままにする。ここで落とすと
            // 「切替を送った直後の同じ値の通知」で手応えが消える
            return false;
        }
        meta.model = Some(id);
        meta.model_label = label;
        meta.model_requested = None;
        true
    }

    /// `statusLine` が寄越した使用率を控える。**画面に出る形が変わったときだけ `true`。**
    ///
    /// # これが書き込み回数を止める唯一の歯止めである
    ///
    /// モデル名の報告が3秒ごとの洪水になっていないのは、**モデル名がめったに
    /// 変わらない**ので [`Session::store_model`] が早期に戻るからである。
    /// **使用率は会話が進むたびに動く**ので、同じ形の関門を自分で置かないと、
    /// セッション数 × 3秒ごとに記録の書き直しが走る。
    ///
    /// **記録の列を足さないこととは別の話である。** 記録を書く側は呼ばれれば行ごと
    /// 書き直すので、**列の有無は書き込み量に効かない**。回数を減らせるのはここだけ。
    ///
    /// # 比べるのは画面に出る形であって、生の数値ではない
    ///
    /// 鍵は**整数パーセント**1つ。トークン数で比べると、**表示が同じままでも報告が
    /// 走る**——実数の表示粒度は 0.1k なので、100 トークン動くたびに鍵が変わり、
    /// 関門がほとんど効かなくなる。
    ///
    /// **だから実数は鍵に入れず、パーセントが動いたときに一緒に運ぶ。** 代償として
    /// 実数は最大1%ぶん古くなるが、利用者が突き合わせるのは `/context` の見出しの
    /// パーセントなので、合否はそちらで決まる。
    pub fn store_context_usage(&self, usage: Option<ContextUsage>) -> bool {
        let mut meta = self.meta.lock().expect("ロックが壊れていない");
        store_context_usage_into(&mut meta, usage)
    }

    /// 使用上限を控える。**画面に出る形が動いていれば `true`。**
    ///
    /// 鍵は[`rate_limits_display_form`]（窓ごとの名前・整数パーセント・`resets_at` の並び）。
    ///
    /// # ここはセッションごとの記録である
    ///
    /// **`rate_limits` はセッションの状態ではなく、その PC の claude ログインの状態**
    /// なので、**同じ値がセッションの数だけ独立して届く**（受け口はトークンから
    /// セッションを引く）。**ここの関門は重複を1本ぶんしか減らせない。**
    ///
    /// **PC ごとに1つへ束ねるのはサーバ側の仕事**で、そちらには別の手当てが2つ要る
    /// ——「同じ表示形なら配らない」と「同じ窓なら後から届いた報告を採る」（設計「手当ては
    /// 2つ」。後者は当初「大きいほうを採る」だったが、リセットで下がった値を捨てて固まった
    /// ので変えた。`server-core` の `merge_rate_limits` の doc）。
    ///
    /// **この関門が、後勝ちを成り立たせている。** 休んでいるセッションが同じ古い値を送り
    /// 続けても、**ここで落ちてサーバへ届かない**——届くのは「そのセッションの使用率が動いた」
    /// ときだけで、動いたということは、そのセッションが新しい API の応答を受け取っている。
    /// **窓が減っただけの報告も、ここは通す**ので、運ぶ窓は [`windows_to_report`] が
    /// 「動いた窓だけ」に絞る。**この関門や絞り込みを外す・緩めると、サーバの後勝ちが
    /// 古い値に負ける。**
    pub fn store_rate_limits(&self, limits: RateLimits) -> bool {
        self.store_rate_limits_with_previous(limits).is_some()
    }

    /// [`Session::store_rate_limits`] と同じ関門で、動いていれば**そのセッションの前の控え**を返す。
    ///
    /// 外側の `None` は「動いていない（報告しない）」、内側の `None` は「前の控えが無い
    /// （このセッションの最初の報告）」。**どの窓が動いたかをサーバへ運ぶために要る**
    /// （[`windows_to_report`]）。
    pub fn store_rate_limits_with_previous(
        &self,
        limits: RateLimits,
    ) -> Option<Option<RateLimits>> {
        let mut meta = self.meta.lock().expect("ロックが壊れていない");
        let previous = meta.rate_limits.clone();
        store_rate_limits_into(&mut meta, Some(limits)).then_some(previous)
    }

    /// 費用と手間を控える。**画面に出る形が動いていれば `true`。**
    ///
    /// 鍵は[`cost_display_form`]。**使用上限とは別の関門である**——1つにまとめると、
    /// 毎ターン動く費用のせいで使用上限の便まで飛ぶ。
    pub fn store_session_cost(&self, cost: SessionCost) -> bool {
        let mut meta = self.meta.lock().expect("ロックが壊れていない");
        store_cost_into(&mut meta, Some(cost))
    }

    /// 切替の要求値を立てる／落とす。
    fn store_model_requested(&self, requested: Option<ModelId>) {
        self.meta
            .lock()
            .expect("ロックが壊れていない")
            .model_requested = requested;
    }

    /// いま効いていると分かっている別名。
    pub fn model_alias(&self) -> Option<ModelId> {
        self.model_alias
            .lock()
            .expect("ロックが壊れていない")
            .clone()
    }

    /// 効いている別名を控える／忘れる。
    pub fn store_model_alias(&self, alias: Option<ModelId>) {
        *self.model_alias.lock().expect("ロックが壊れていない") = alias;
    }

    /// モデル切替の権利を1つだけ取る。**既に走っていれば `None`**。
    ///
    /// 取れた側だけが先へ進み、取れなかった側はその場で断られる。ここで断らずに
    /// プロセス全体のロックを待たせると、待っている本数だけ**他のカードの切替も
    /// 後ろへずれる**（設計§6 のロックはプロセスに1本しかない）。
    ///
    /// 返すガードを落とすと印も下りる。途中で早期 return しても取り残されない。
    fn is_driving_screen(&self) -> bool {
        self.model_switching.load(Ordering::SeqCst) || self.effort_switching.load(Ordering::SeqCst)
    }

    fn begin_model_switch(&self) -> Option<SwitchInFlight<'_>> {
        self.model_switching
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| SwitchInFlight { session: self })
    }

    /// 1回押したあと、フッタの表示が落ち着くまで待って読む。
    ///
    /// 描画の途中で読むと、書き換わる前の古いフッタを掴む。初期実装フェーズ5で
    /// 「描画中に流し込んだ指示が静かに消える」事故を実測しているのと同じ性質の話。
    /// 押す前のモードから**動いた**ことを確かめてから読む。
    ///
    /// 動かないまま時間切れになったら `None`。ここで「いまの値」を返してしまうと、
    /// 描画が遅れただけの場合に呼び出し側が「出発点へ戻った＝一巡した」と誤読し、
    /// **本当は行けるモードを行けないと報告する**。
    async fn wait_for_footer_move(&self, previous: &PermissionMode) -> Option<PermissionMode> {
        let deadline = tokio::time::Instant::now() + CYCLE_SETTLE;
        while tokio::time::Instant::now() < deadline {
            tokio::time::sleep(CYCLE_STEP).await;
            if let Some(current) = self.read_footer_mode()
                && &current != previous
            {
                return Some(current);
            }
        }
        None
    }

    /// 合流済みのバイトをスクロールバックへ追記し、購読者へ配る。
    fn publish_output(&self, payload: &[u8]) {
        // 「CLI は動いている」ことの証拠。フックが来ないときの判定材料になる（設計§11）。
        // 一覧のロックは取らない（毎フレーム取ると高頻度な出力で一覧が詰まる）
        self.saw_output.store(true, Ordering::Relaxed);

        // 追記と配信を同じロックの中で行うことで、購読開始との間に隙間を作らない
        let mut ring = self.ring.lock().expect("ロックが壊れていない");
        ring.push(payload);

        // フレームは1回だけ組み立てる。以降 broadcast が clone するのは参照カウントだけ
        let framed = Bytes::from(frame::encode(FrameKind::PtyOutput, self.card_id, payload));
        // 購読者が1人もいないときは Err になるが、それは異常ではない
        let _ = self.output.send(framed);
        drop(ring);
        self.note_input_box(payload);
    }

    fn note_input_box(&self, payload: &[u8]) {
        if !self.input_box_seen.load(Ordering::Relaxed)
            && payload
                .windows(INPUT_BOX_MARK.len())
                .any(|window| window == INPUT_BOX_MARK)
            && rewind::input_box_is_live(&self.rendered_screen())
        {
            self.input_box_seen.store(true, Ordering::Relaxed);
        }
    }

    pub fn cancel_input(&self, op: OpId) {
        let mut ops = self.cancelled_ops.lock().expect("ロックが壊れていない");
        if ops.contains(&op) {
            return;
        }
        ops.push_back(op);
        while ops.len() > CANCELLED_OPS_KEPT {
            ops.pop_front();
        }
    }

    fn is_cancelled(&self, op: Option<OpId>) -> bool {
        op.is_some_and(|op| {
            self.cancelled_ops
                .lock()
                .expect("ロックが壊れていない")
                .contains(&op)
        })
    }

    async fn await_writable_screen(&self, cancel: Option<OpId>) -> anyhow::Result<bool> {
        let wait = self.input_box_wait.min(WRITE_SCREEN_WAIT);
        let started = tokio::time::Instant::now();
        while !rewind::input_box_is_live(&self.rendered_screen()) {
            if self.is_cancelled(cancel) {
                return Ok(false);
            }
            if matches!(self.status(), SessionStatus::Ended { .. }) {
                anyhow::bail!("セッションが終了しているので、送っていません");
            }
            if started.elapsed() >= wait {
                tracing::warn!(
                    card_id = %self.card_id,
                    waited_ms = started.elapsed().as_millis() as u64,
                    "画面が入力欄の形でないので、書かずに断ります"
                );
                anyhow::bail!(DIALOG_OPEN_REFUSED);
            }
            tokio::time::sleep(INPUT_BOX_STEP).await;
        }
        Ok(true)
    }

    async fn await_input_box(&self, cancel: Option<OpId>) -> anyhow::Result<bool> {
        if self.input_box_seen.load(Ordering::Relaxed) {
            return Ok(true);
        }
        let started = tokio::time::Instant::now();
        while !rewind::input_box_is_live(&self.rendered_screen()) {
            if self.is_cancelled(cancel) {
                return Ok(false);
            }
            if matches!(self.status(), SessionStatus::Ended { .. }) {
                anyhow::bail!("セッションが終了しているので、送っていません");
            }
            if started.elapsed() >= self.input_box_wait {
                tracing::warn!(
                    card_id = %self.card_id,
                    waited_ms = started.elapsed().as_millis() as u64,
                    "入力欄が出ないので、指示を書かずに断ります"
                );
                anyhow::bail!(INPUT_BOX_WAIT_REFUSED);
            }
            tokio::time::sleep(INPUT_BOX_STEP).await;
        }
        self.input_box_seen.store(true, Ordering::Relaxed);
        tracing::debug!(
            card_id = %self.card_id,
            waited_ms = started.elapsed().as_millis() as u64,
            "入力欄が出ています"
        );
        Ok(true)
    }

    fn box_after_submit(&self, text: &str, attachments: &[String]) -> BoxAfterSubmit {
        let screen = self.rendered_screen();
        let asked = self
            .meta
            .lock()
            .expect("ロックが壊れていない")
            .pending_prompt
            .is_some();
        if asked
            || !rewind::input_box_is_live(&screen)
            || asking::hint_below_input_box(&screen)
            || model::confirmation_is_open(&screen)
            || effort::read_slider(&screen).is_some()
        {
            return BoxAfterSubmit::Hidden;
        }
        let columns = self.terminal_size.lock().expect("ロックが壊れていない").0;
        match rewind::parse_input_box(&screen, columns) {
            Some(boxed) if input::left_in_box(&boxed, text, attachments) => BoxAfterSubmit::Left,
            _ => BoxAfterSubmit::Gone,
        }
    }

    async fn submit_and_watch(
        &self,
        text: &str,
        attachments: &[String],
        after_submit: &(dyn Fn() + Sync),
        op: Option<OpId>,
    ) -> anyhow::Result<Delivery> {
        let taken_back = self.taken_back.load(Ordering::SeqCst);
        let before = self.box_after_submit(text, attachments);
        self.write_input(input::SUBMIT.as_bytes())?;
        after_submit();
        if before == BoxAfterSubmit::Hidden {
            tracing::debug!(card_id = %self.card_id, "入力欄の無い画面への確定なので、見届けません");
            return Ok(Delivery::Written);
        }
        let started = tokio::time::Instant::now();
        let mut seen_left = before == BoxAfterSubmit::Left;
        let mut pressed = 0;
        let mut left_since = None;
        let mut away_since = None;
        let mut away = 0;
        let mut accepted = false;
        loop {
            tokio::time::sleep(CONFIRM_STEP).await;
            if matches!(self.status(), SessionStatus::Ended { .. }) {
                break;
            }
            match self.box_after_submit(text, attachments) {
                BoxAfterSubmit::Gone | BoxAfterSubmit::Hidden => {
                    left_since = None;
                    accepted = true;
                    away += 1;
                    let since = *away_since.get_or_insert_with(tokio::time::Instant::now);
                    if (seen_left && away >= SUBMIT_AWAY_POLLS)
                        || since.elapsed() >= SUBMIT_AWAY_SETTLE
                    {
                        break;
                    }
                }
                BoxAfterSubmit::Left => {
                    (seen_left, away_since, away) = (true, None, 0);
                    let since = *left_since.get_or_insert_with(tokio::time::Instant::now);
                    if since.elapsed() < SUBMIT_LEFT_BEFORE_RETRY {
                        continue;
                    }
                    let waited_ms = started.elapsed().as_millis() as u64;
                    if self.is_cancelled(op) || self.taken_back.load(Ordering::SeqCst) != taken_back
                    {
                        tracing::info!(
                            card_id = %self.card_id,
                            pressed,
                            waited_ms,
                            accepted,
                            "取り消されたので、確定を押し直さずに終えます"
                        );
                        // 一度でも文が入力欄から消えていれば届いている（端末の ↑ で呼び戻された文が見えている）
                        if !accepted {
                            return Ok(Delivery::Cancelled);
                        }
                        break;
                    }
                    if pressed == SUBMIT_RETRIES {
                        tracing::warn!(
                            card_id = %self.card_id,
                            pressed,
                            waited_ms,
                            "確定を押し直しても、文が入力欄に残っています"
                        );
                        anyhow::bail!(SUBMIT_UNCONFIRMED);
                    }
                    self.refuse_while_rewinding()?;
                    self.write_input(input::SUBMIT.as_bytes())?;
                    pressed += 1;
                    left_since = None;
                    tracing::warn!(
                        card_id = %self.card_id,
                        pressed,
                        waited_ms,
                        "文が入力欄に残っているので、確定を押し直しました"
                    );
                }
            }
        }
        tracing::debug!(
            card_id = %self.card_id,
            pressed,
            waited_ms = started.elapsed().as_millis() as u64,
            "確定の後の見届けを終えました"
        );
        Ok(Delivery::Written)
    }

    /// 端末へキーを送り、**送れなかったことだけ**を残す（設計§10-3）。
    ///
    /// 戻り値を返さないのは、元の判断（送れなくても続ける）を変えないため。直前に
    /// 「答えます」と `info` を出しておきながら送出が無音だと、**ログ上は「答えたのに
    /// 効かない」としか読めない**。
    ///
    /// # `write_input` の中に置いてはいけない
    ///
    /// あそこはブラウザの1打鍵（`crate::link`）も通る熱い経路（設計§9-1）で、しかも
    /// **何をしようとしたかが失われる**——あそこからは「`0x1b[B` を送ろうとした」
    /// としか言えない。
    ///
    /// # `what` は欄に置く
    ///
    /// 本文へ埋めると先頭24文字が変わり、間引き（設計§6-3）の鍵が散る。
    pub fn send_key(&self, bytes: &[u8], what: &str) {
        if let Err(err) = self.write_input(bytes) {
            tracing::warn!(
                card_id = %self.card_id,
                what,
                err = %format!("{err:#}"),
                "端末へキーを送れません"
            );
        }
    }

    pub fn write_input(&self, bytes: &[u8]) -> anyhow::Result<()> {
        // 何か打った直後は画面が動く。ここでホットウィンドウを開ける（設計§7-5）。
        // ブラウザのキー入力（0x02）も Composer の指示送信も、必ずここを通る
        if let Some(screen) = &self.screen {
            screen.note_input();
        }
        // **触っている相手を寝かせない**（自動スリープ）。ここは端末への書き込みが
        // 必ず通る1本道なので、打鍵も指示送信もモード切替もまとめて拾える
        self.last_input_at.store(now_ms(), Ordering::Relaxed);
        self.process.write_input(bytes)
    }

    /// この端末の画面を作っている相手（セルフホストモードだけ居る。設計§7-2）。
    pub fn screen(&self) -> Option<&Arc<screen::TermEmulator>> {
        self.screen.as_ref()
    }

    /// Composer やダッシュボードからの指示を1つ送る（設計§6）。
    ///
    /// **本文と確定を別々に書く**のが要点。1回に繋げて書くと、本物の TUI が
    /// 貼り付けの処理で末尾の CR まで飲み込み、**指示が入力欄に残ったまま何も
    /// 起きない**（フェーズ6で実測。詳細は [`input`] のモジュール説明）。
    ///
    /// 指示を送る経路はここに集約する。`write_input` を直に呼んで組み立て直すと、
    /// 同じ壊れ方が別の場所で再発する。
    pub async fn send_instruction(&self, text: &str) -> anyhow::Result<()> {
        self.send_instruction_with(text, &[]).await
    }

    /// [`Session::send_instruction`] に**添付のパス**を足した形（画像添付 設計§6・§7）。
    ///
    /// 添付が0枚のときは [`Session::send_instruction`] と**振る舞いが1つも変わらない**
    /// ——書くバイト列も、待ちの長さも、覗く回数も同じ（設計§14）。添付を使わない送信を
    /// 巻き添えにしないための約束で、テストで固定してある。
    ///
    /// 添付があるときだけ、確定の前に**画面へ印が出るのを待つ**。claude 側の添付は
    /// ディスクから読んで縮める非同期の処理なので、[`INSTRUCTION_SETTLE`]（30ms）では
    /// 間に合わない。間に合わないまま確定すると、**パスの文字列だけが送られる**——
    /// 利用者から見て「送ったのに画像が届いていない」形になる。
    pub async fn send_instruction_with(
        &self,
        text: &str,
        attachments: &[String],
    ) -> anyhow::Result<()> {
        self.send_instruction_at(text, attachments, &[]).await
    }

    pub async fn send_instruction_at(
        &self,
        text: &str,
        attachments: &[String],
        at: &[Option<u32>],
    ) -> anyhow::Result<()> {
        self.send_instruction_for(text, attachments, at, None)
            .await
            .map(|_| ())
    }

    pub async fn send_instruction_for(
        &self,
        text: &str,
        attachments: &[String],
        at: &[Option<u32>],
        op: Option<OpId>,
    ) -> anyhow::Result<Delivery> {
        let after_submit = || {
            if relay::opens_dialog(text) {
                self.follow_after_command();
            }
        };
        self.write_instruction(text, attachments, at, &after_submit, op)
            .await
    }

    async fn write_instruction(
        &self,
        text: &str,
        attachments: &[String],
        at: &[Option<u32>],
        after_submit: &(dyn Fn() + Sync),
        op: Option<OpId>,
    ) -> anyhow::Result<Delivery> {
        if self.is_cancelled(op) {
            return Ok(Delivery::Cancelled);
        }
        if !input::encode_parts_with(text, attachments).0.is_empty()
            && !self.await_input_box(op).await?
        {
            return Ok(Delivery::Cancelled);
        }
        let _screen = self.screen_after_drive().await?;
        self.write_instruction_now(text, attachments, at, after_submit, op)
            .await
    }

    async fn screen_after_drive(&self) -> anyhow::Result<tokio::sync::MutexGuard<'_, ()>> {
        if let Ok(screen) = self.screen_drive.try_lock() {
            return Ok(screen);
        }
        let screen = self.screen_drive.lock().await;
        let left = self.rendered_screen();
        if effort::read_slider(&left).is_some() || model::confirmation_is_open(&left) {
            anyhow::bail!(
                "切り替えの確かめの画面が開いたままなので、指示は送っていません。先に、その画面に答えてください"
            );
        }
        Ok(screen)
    }

    async fn write_instruction_now(
        &self,
        text: &str,
        attachments: &[String],
        at: &[Option<u32>],
        after_submit: &(dyn Fn() + Sync),
        op: Option<OpId>,
    ) -> anyhow::Result<Delivery> {
        let _sending = self.begin_send()?;
        if !input::encode_parts_with(text, attachments).0.is_empty()
            && !(self.await_input_box(op).await? && self.await_writable_screen(op).await?)
        {
            return Ok(Delivery::Cancelled);
        }
        if input::sends_in_pieces(text, attachments, at) {
            let pieces = input::encode_pieces(text, attachments, at);
            self.clear_wrapped_input_rows().await?;
            if self.is_cancelled(op) {
                return Ok(Delivery::Cancelled);
            }
            self.write_pieces(&pieces).await?;
            self.refuse_while_rewinding()?;
            if !self.await_writable_screen(op).await? || self.took_back_written(op).await {
                return Ok(Delivery::Cancelled);
            }
            let paths = pieces.into_iter().flat_map(input::Piece::into_paths);
            self.note_sent_images(text, paths.collect());
            return self
                .submit_and_watch(text, attachments, after_submit, op)
                .await;
        }
        let (body, submit) = input::encode_parts_with(text, attachments);
        // 印を数えるのは**書いたあとに届いたぶんだけ**にする。末尾から探すと、前回の
        // 送信で出た印に当たって「もう出ている」と誤って進む（`answer_switch_confirmation`
        // が同じ理由で目印を使っている）。添付が無いなら覗きもしない
        let since = (!attachments.is_empty()).then(|| self.scrollback_mark());
        // 印を待つ上限は、添付の合計の大きさで伸ばす（大きい画像は claude が読み終えるのが遅い）
        let 合計 = 添付の合計バイト(attachments);
        if !body.is_empty() {
            self.clear_wrapped_input_rows().await?;
            if self.is_cancelled(op) {
                return Ok(Delivery::Cancelled);
            }
            self.write_input(&body)?;
            match since {
                // 貼り付けを受け取り終えてから確定を渡す。ここを詰めると、
                // 2つの書き込みが1回の読み取りにまとまって元の破綻へ戻る
                None => tokio::time::sleep(INSTRUCTION_SETTLE).await,
                Some(since) => {
                    self.await_image_marks(
                        since,
                        attachments.len(),
                        印を待つ上限(self.attachment_mark_wait, 合計),
                    )
                    .await?
                }
            }
        }
        self.refuse_while_rewinding()?;
        if body.is_empty() {
            if self.is_cancelled(op) {
                return Ok(Delivery::Cancelled);
            }
            self.note_sent_images(text, attachments.to_vec());
            self.write_input(&submit)?;
            return Ok(Delivery::Written);
        }
        if !self.await_writable_screen(op).await? || self.took_back_written(op).await {
            return Ok(Delivery::Cancelled);
        }
        self.note_sent_images(text, attachments.to_vec());
        self.submit_and_watch(text, attachments, after_submit, op)
            .await
    }

    /// 本文を書いてから確定するまでに取り消されていたら、書いた文を消す（確定は書かない）
    async fn took_back_written(&self, op: Option<OpId>) -> bool {
        if !self.is_cancelled(op) {
            return false;
        }
        if self.clear_wrapped_input_rows().await.is_err() {
            tracing::debug!(card_id = %self.card_id, "取り消された文は、次の送信の前に消します");
        }
        true
    }

    fn note_sent_images(&self, text: &str, paths: Vec<String>) {
        self.sent_images
            .lock()
            .expect("ロックが壊れていない")
            .note(now_ms(), text, paths);
    }

    fn with_sent_images(&self, nodes: &[ParsedNode]) -> Vec<TreeNode> {
        let sent = self.sent_images.lock().expect("ロックが壊れていない");
        nodes
            .iter()
            .map(|parsed| {
                let mut node = parsed.node.clone();
                sent.attach(&mut node);
                node
            })
            .collect()
    }

    async fn write_pieces(&self, pieces: &[input::Piece]) -> anyhow::Result<()> {
        let mut typed = BTreeSet::new();
        let mut marks_written = 0;
        let start = self.scrollback_mark();
        let want = pieces
            .iter()
            .map(|piece| match piece {
                input::Piece::Text(_) => 0,
                input::Piece::Images { paths, .. } => paths.len(),
            })
            .sum::<usize>();
        let mut seen = BTreeSet::new();
        let mut got = 0;
        for piece in pieces {
            match piece {
                input::Piece::Text(body) => {
                    self.write_input(body)?;
                    let written = input::pasted_text(body);
                    typed.extend(input::image_mark_numbers(&written));
                    marks_written += input::count_image_marks(&written);
                    tokio::time::sleep(INSTRUCTION_SETTLE).await;
                }
                input::Piece::Images { body, paths } => {
                    seen.extend(input::image_mark_numbers(
                        &self.scrollback_since(start, ATTACHMENT_TAIL),
                    ));
                    let since = self.scrollback_mark();
                    // 字で書いた番号と同じ番号の画像は、番号では見分けられない。入力欄に出ている印の数で見る
                    let countable =
                        !typed.is_empty() && self.input_box_shows_marks(marks_written).await;
                    self.write_input(body)?;
                    let wait =
                        印を待つ上限(self.attachment_mark_wait, 添付の合計バイト(paths));
                    let started = tokio::time::Instant::now();
                    let deadline = started + wait;
                    let mut arrived = BTreeSet::new();
                    let mut fresh = 0;
                    while fresh < paths.len() {
                        if tokio::time::Instant::now() >= deadline {
                            return Err(self
                                .give_up_on_image_marks(want, got + fresh, started)
                                .await);
                        }
                        tokio::time::sleep(ATTACHMENT_STEP).await;
                        arrived.extend(input::image_mark_numbers(
                            &self.scrollback_since(since, ATTACHMENT_TAIL),
                        ));
                        fresh = arrived
                            .iter()
                            .filter(|number| !seen.contains(*number) && !typed.contains(*number))
                            .count();
                        if countable && fresh < paths.len() {
                            let shown = rewind::image_marks_in_input_box(&self.rendered_screen());
                            fresh = fresh.max(shown.saturating_sub(marks_written));
                        }
                    }
                    tracing::info!(
                        card_id = %self.card_id,
                        want = paths.len(),
                        got = fresh,
                        waited_ms = started.elapsed().as_millis() as u64,
                        "添付の印が出そろいました"
                    );
                    got += paths.len();
                    marks_written += paths.len();
                    seen.extend(arrived);
                }
            }
        }
        Ok(())
    }

    async fn input_box_shows_marks(&self, count: usize) -> bool {
        let deadline = tokio::time::Instant::now() + TYPED_MARKS_WAIT;
        while rewind::image_marks_in_input_box(&self.rendered_screen()) != count {
            if tokio::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(INSTRUCTION_SETTLE).await;
        }
        true
    }

    async fn clear_wrapped_input_rows(&self) -> anyhow::Result<()> {
        let left = match rewind::leave_one_input_row(self, INPUT_ROW_CLEAR_GAP).await {
            Ok(true) => return Ok(()),
            Ok(false) => "消しきれませんでした".to_string(),
            Err(err) => format!("{err:#}"),
        };
        tracing::warn!(
            card_id = %self.card_id,
            left,
            "端末の入力欄に残っていた文を消せないので、書かずに断ります"
        );
        anyhow::bail!(INPUT_CLEAR_REFUSED)
    }

    /// 本文が**入力欄へ届いたことを確かめてから**確定する（ブランチ設計§3-7）。
    ///
    /// # なぜ普通の送信と分けるのか
    ///
    /// 普通の送信（[`Session::send_instruction_with`]）は**書いて終わり**である。人が
    /// 打つ場面ではそれで足りる——**届かなければ画面を見ている本人が気づく**からだ。
    ///
    /// **段取りが撃つ場合は誰も見ていない。** 消えても分からないまま、待ち続けることに
    /// なる（2026-09-08 に実機で7分待って気づいた）。**見ている人が居ない送信だけ、
    /// 届いたことを機械が確かめる。**
    ///
    /// # 3段構え
    ///
    /// 1. **端末が静かになるまで待つ**（[`PTY_QUIET`]）——描いている最中に書くと消える
    /// 2. 書いて、**本文が画面に現れるのを待つ**（[`ECHO_TIMEOUT`]）
    /// 3. 現れなければ**入力欄を畳んで撃ち直す**（[`CONFIRM_TRIES`] 回まで）
    ///
    /// **確かめられないまま確定しない。** 確定だけが通ると、**本文の無い空の送信**に
    /// なって相手のターンを1つ消費する（`await_image_marks` が確定を送らないのと同じ筋）。
    pub async fn send_command_confirmed(&self, text: &str) -> anyhow::Result<()> {
        self.await_input_box(None).await?;
        let _screen = self.screen_after_drive().await?;
        let _sending = self.begin_send()?;
        let (body, _) = input::encode_parts(text);
        // 探す相手は**送る文そのもの**。TUI は入力欄を描き直すので、書いた直後の
        // 目盛りより後ろに必ず現れる
        let needle = text.trim();

        for 回 in 1..=CONFIRM_TRIES {
            self.await_pty_quiet().await?;
            self.await_writable_screen(None).await?;

            let since = self.scrollback_mark();
            self.write_input(&body)?;

            if self.await_echo(since, needle).await {
                tokio::time::sleep(INSTRUCTION_SETTLE).await;
                self.refuse_while_rewinding()?;
                self.await_writable_screen(None).await?;
                self.submit_and_watch(text, &[], &|| {}, None).await?;
                tracing::info!(card_id = %self.card_id, 回, "指示が届いたので確定しました");
                return Ok(());
            }

            // **確定は送らない。** 畳んでから撃ち直す
            let 畳めた = self.fold_input().await;
            tracing::warn!(
                card_id = %self.card_id,
                回,
                畳めた,
                "指示が入力欄に現れませんでした。撃ち直します"
            );
        }

        Err(anyhow::anyhow!(
            "指示が入力欄に届きませんでした（{CONFIRM_TRIES}回試しました）。確定は送っていません"
        ))
    }

    /// 端末が [`PTY_QUIET`] のあいだ何も描かなくなるまで待つ（ブランチ設計§3-7）。
    ///
    /// **見るのは文字ではなく、書き出したバイト数の目盛り**（`scrollback_mark`）。
    /// 進んでいる＝まだ描いている、止まった＝落ち着いた。画面の文言に依らないので、
    /// CLI の表示が変わっても壊れない。
    async fn await_pty_quiet(&self) -> anyhow::Result<()> {
        let 期限 = tokio::time::Instant::now() + PTY_QUIET_TIMEOUT;
        let mut 前 = self.scrollback_mark();
        let mut 静けさ = Duration::ZERO;

        while tokio::time::Instant::now() < 期限 {
            tokio::time::sleep(CONFIRM_STEP).await;
            let いま = self.scrollback_mark();
            if いま == 前 {
                静けさ += CONFIRM_STEP;
                if 静けさ >= PTY_QUIET {
                    return Ok(());
                }
            } else {
                前 = いま;
                静けさ = Duration::ZERO;
            }
        }

        // **明けても撃たない。** 描き続けている端末へ書いても消えるだけで、
        // 「送ったのに何も起きない」という最も分かりにくい形になる
        tracing::warn!(card_id = %self.card_id, "端末が静かになりませんでした");
        Err(anyhow::anyhow!(
            "端末が動き続けているので送れませんでした（少し待ってからもう一度どうぞ）"
        ))
    }

    /// 書いた本文が画面に現れるのを待つ（ブランチ設計§3-7）。
    ///
    /// **目印より後ろだけを見る。** 末尾から探すと、**前に同じ文を送った跡**に当たって
    /// 「もう出ている」と誤って進む（`await_image_marks` が同じ理由で目印を使っている）。
    async fn await_echo(&self, since: u64, needle: &str) -> bool {
        let 期限 = tokio::time::Instant::now() + ECHO_TIMEOUT;
        while tokio::time::Instant::now() < 期限 {
            tokio::time::sleep(CONFIRM_STEP).await;
            if self
                .scrollback_since(since, ATTACHMENT_TAIL)
                .contains(needle)
            {
                return true;
            }
        }
        false
    }

    /// 画面に添付の印が `want` 個出るまで待つ（設計§7-1）。
    ///
    /// 写し元は [`Session::answer_switch_confirmation`]——目印より後だけを見て、刻みで
    /// 確かめ、上限で諦める形。**固定の待ち時間にしない**のは、画像の大きさと機械の
    /// 速さで変わるためで、長めの固定値にすると遅い機械で取りこぼすか、速い機械を
    /// 無駄に待たせるかのどちらかになる。
    ///
    /// 出そろったら**上限を待たずにすぐ帰る**。
    ///
    /// # 本文が印の綴りを含んでいると、数を多く見る
    ///
    /// 貼り付けた本文は端末へ echo され、しかも TUI は入力欄を**何度も描き直す**ので、
    /// 利用者が `[Image #1]` と打つと**その字が何度も印として数えられる**。
    ///
    /// **「本文に含まれる数だけ差し引く」では直らない。** 描き直しの回数は端末と CLI の
    /// 都合で決まるので、**差し引くべき数が分からない**（擬似 claude で実測したところ、
    /// 本文の印1つが3つに見えた——生の echo と `received:` の行と、両方に写るため）。
    ///
    /// **起きたときの結末は「早く確定する」**——claude が画像を読み終える前に送ってしまう。
    /// 添付を付けたうえで本文に `[Image #N]` と打つ場合にしか起きないので、いまは
    /// **直さずに残してある**。直すなら、数えるのではなく**いま画面に出ているものだけを
    /// 見る**（＝端末エミュレータを通す）ことになるが、ローカルモードにはそれが無い。
    async fn await_image_marks(
        &self,
        since: u64,
        want: usize,
        wait: Duration,
    ) -> anyhow::Result<()> {
        let started = tokio::time::Instant::now();
        let deadline = started + wait;
        let mut got = 0;
        while tokio::time::Instant::now() < deadline {
            tokio::time::sleep(ATTACHMENT_STEP).await;
            got = input::count_image_marks(&self.scrollback_since(since, ATTACHMENT_TAIL));
            if got >= want {
                tracing::info!(
                    card_id = %self.card_id,
                    want,
                    got,
                    waited_ms = started.elapsed().as_millis() as u64,
                    "添付の印が出そろいました"
                );
                return Ok(());
            }
        }

        Err(self.give_up_on_image_marks(want, got, started).await)
    }

    async fn give_up_on_image_marks(
        &self,
        want: usize,
        got: usize,
        started: tokio::time::Instant,
    ) -> anyhow::Error {
        // 諦める。**確定は送らない**——パスの文字列だけが本文として送られる結末は、
        // 完了条件がいちばん嫌っている形（設計§7-2）
        let folded = self.fold_input().await;
        tracing::warn!(
            card_id = %self.card_id,
            want,
            got,
            folded,
            waited_ms = started.elapsed().as_millis() as u64,
            "添付の印が出ませんでした"
        );
        // この Err は `local.rs` と `link.rs` が `ServerMessage::Error` へ移して画面まで
        // 運ぶ。**「画像を添付できませんでした」で終わらせない**——もう一度押せばよいのか、
        // 大きすぎて諦めるべきなのかを、利用者が読んで判断できる形にする（設計§7-2）
        let 状況 = format!(
            "画像の印が {want} 枚ぶん出ませんでした（出たのは {got} 枚。待ったのは {:.1} 秒）。確定は送っていません",
            started.elapsed().as_secs_f64()
        );
        anyhow::anyhow!(if folded {
            format!("{状況}。入力欄は畳んであるので、そのままもう一度送れます")
        } else {
            format!(
                "{状況}。端末側の入力欄を畳めなかったので、\
                 **このまま送ると同じ画像が二重に添付されます**。\
                 ターミナルビューで Esc を2回押して入力欄を空にしてから送り直してください"
            )
        })
    }

    /// 端末側の入力欄を畳む（設計§21 読み替え3）。畳めたら `true`。
    ///
    /// **`Ctrl+U` では畳めない。** あれはテキストしか消さず、添付のチップ（`[Image #N]`）は
    /// 残る。[`Session::send_instruction`] は毎回 `Ctrl+U` から始まるので、諦めたあとに
    /// 残しておくと**次の送信で前回の添付の上に積み上がる**（実測で7枚積んだ）。`Esc` は
    /// **2回**要る（1回では畳まれないことを実測済み）。
    ///
    /// ブラウザ側の添付一覧は**残す**（もう一度押せる）。畳むのは端末側だけで、この2つを
    /// 混同しないこと。
    ///
    /// # 確かめ方には限界がある
    ///
    /// 覗けるのは追記しかない生のバイト列なので、「消えた」ことは直接には見られない。
    /// **畳んだあとに描き直された分に印が載っていなければ畳めたとみなす。**
    ///
    /// **描き直しが1バイトも来なかったときは「畳めていない」側に倒す。** 忙しい・遅い・
    /// 詰まっている端末では `Esc` が効かないまま何も起きないことがあり、そこを「畳めた」と
    /// 読むと、断り文が「そのままもう一度送れます」と言ったうえで**次の送信で積み上がる**
    /// ——この関数が防ぐために在る失敗そのものになる。**安全側は「畳めた」ではない。**
    async fn fold_input(&self) -> bool {
        if !rewind::input_box_is_live(&self.rendered_screen()) {
            return false;
        }
        self.send_key(b"\x1b", "添付の取り消し（1回目）");
        tokio::time::sleep(INSTRUCTION_SETTLE).await;
        self.send_key(b"\x1b", "添付の取り消し（2回目）");

        let since = self.scrollback_mark();
        tokio::time::sleep(ATTACHMENT_STEP).await;
        let 描き直し = self.scrollback_since(since, ATTACHMENT_TAIL);
        // 何も来ていない＝畳めたかどうかを**確かめられなかった**
        !描き直し.is_empty() && input::count_image_marks(&描き直し) == 0
    }

    pub fn resize(&self, cols: u16, rows: u16) -> anyhow::Result<()> {
        // PTY とエミュレータは同じ大きさでなければならない（設計§7-4）。片方だけ
        // 変えると、CLI が描いた位置と画面の桁がずれる
        if let Some(screen) = &self.screen
            && screen.resize(cols, rows)
        {
            // 大きさが変わったら画面を作り直して送る。差分では追いつけない
            screen.refresh();
        }
        self.process.resize(cols, rows)?;
        // **PTY へ通ったあとに控える**（設計§5-1）。先に書くと、`process` 側が失敗した
        // ときに PTY が知らない幅を持ち、画面を作り直すときの折り返しがずれる
        *self.terminal_size.lock().expect("ロックが壊れていない") = (cols, rows);
        self.ring
            .lock()
            .expect("ロックが壊れていない")
            .resize(cols, rows);
        Ok(())
    }

    /// 遡れる行数を変える（設計§13-3）。作り直しになるので、手元の生バイトから復元する。
    pub fn set_scrollback_lines(&self, lines: usize) {
        let Some(screen) = &self.screen else {
            return;
        };
        if screen.scrollback_lines() == lines {
            return;
        }
        let seed = self.ring.lock().expect("ロックが壊れていない").snapshot();
        screen.rebuild(lines, &seed);
        screen.refresh();
    }

    /// クライアント単位のフロー制御要求を受け付ける。
    pub fn set_client_pause(&self, client: u64, paused: bool) {
        let mut requests = self.pause_requests.lock().expect("ロックが壊れていない");
        if paused {
            requests.insert(client);
        } else {
            requests.remove(&client);
        }
        let any_paused = !requests.is_empty();
        drop(requests);
        self.process.set_paused(any_paused);
    }

    /// クライアントが離れたときに、その要求を取り下げる。
    ///
    /// これを忘れると、停止を要求したまま切れたクライアントのせいで端末が二度と
    /// 動かなくなる。
    pub fn release_client(&self, client: u64) {
        self.set_client_pause(client, false);
    }

    pub fn is_paused(&self) -> bool {
        self.process.is_paused()
    }

    pub fn kill(&self) {
        // 「利用者が終わらせた」ことを先に記録してから落とす。逆順だと、終了検知が
        // 先に走って異常終了として表示されてしまう
        self.expected_exit.store(true, Ordering::SeqCst);
        self.process.kill();
    }

    /// CLI が終わりを名乗ったことを控える。**状態は動かさない。**
    ///
    /// `reason` を1行に残すのは、**受け取った値をどこにも残していなかった**ため
    /// （`/resume` と `/clear` が何を入れるかを、実機の症状から調べようがなかった）。
    pub(crate) fn report_end(&self, reason: Option<&str>) {
        self.end_report.report(now_ms(), reason.map(str::to_owned));
        tracing::info!(
            card_id = %self.card_id,
            reason = reason.unwrap_or_default(),
            "CLI が終了を名乗りました。確定はプロセスの終了を待ちます"
        );
    }

    /// 申告を下ろす。**まだ生きている証拠**（次のフック1件）を受け取ったときに呼ぶ。
    ///
    /// **立っていなければ何も出さない。** フックは1件ごとに届くので、ここが毎回喋ると
    /// いちばん読みたい行がそれで埋まる（ガイドライン「ログを残すとき」3）。
    pub(crate) fn clear_end_report(&self, by: state::HookEvent) {
        let Some(report) = self.end_report.clear() else {
            return;
        };
        tracing::info!(
            card_id = %self.card_id,
            reason = report.reason.as_deref().unwrap_or_default(),
            elapsed_ms = now_ms().saturating_sub(report.at),
            hook = by.as_str(),
            "終了の申告を下ろしました。フックが届いたので、まだ生きています"
        );
    }

    /// 申告を取り出す（確定のときに1度だけ）。
    fn take_end_report(&self) -> Option<EndReport> {
        self.end_report.take()
    }

    /// 猶予を過ぎた申告を取り出す。**過ぎていなければ残す。**
    fn end_report_older_than(&self, now: Timestamp, secs: u64) -> Option<EndReport> {
        self.end_report.take_older_than(now, secs)
    }

    /// フックの受信URLに埋め込まれる、このセッション限りの合言葉。
    pub fn token(&self) -> &str {
        &self.settings.token
    }

    /// このセッションへ注入した設定ファイルの**実際の**パス。
    ///
    /// フックが1件も来ないときの材料（設計§8-4）。形を写すのではなく、
    /// **いま注入されているファイルそのもの**を出す——「読まれていない」を
    /// 確かめる材料になるのは実物だけである。
    pub fn settings_path(&self) -> &Path {
        &self.settings.path
    }

    /// SessionStart フックが知らせてきた JSONL の場所（フェーズ3で使う）。
    pub fn transcript_path(&self) -> Option<String> {
        self.transcript_path
            .lock()
            .expect("ロックが壊れていない")
            .clone()
    }

    fn store_subagents(&self, nodes: &[ParsedNode]) -> Changed {
        let mut known = self.subagents.lock().expect("ロックが壊れていない");
        for parsed in nodes {
            if let Node::Subagent {
                progress: Some(progress),
                ..
            } = &parsed.node.node
            {
                known.insert(parsed.node.id.0.clone(), progress.outcome);
            }
        }
        let running = known
            .values()
            .filter(|outcome| **outcome == SubagentOutcome::Running)
            .count();
        self.set_subagent_active(u32::try_from(running).unwrap_or(u32::MAX))
    }

    fn forget_subagents(&self) -> Changed {
        let mut known = self.subagents.lock().expect("ロックが壊れていない");
        known.clear();
        self.set_subagent_active(0)
    }

    fn set_subagent_active(&self, running: u32) -> Changed {
        let mut meta = self.meta.lock().expect("ロックが壊れていない");
        let mut changed = Changed::default();
        if !matches!(meta.status, SessionStatus::Ended { .. }) && meta.subagent_active != running {
            meta.subagent_active = running;
            changed.status = true;
        }
        changed
    }

    fn note_stale_source(&self, source: &str) -> bool {
        let mut noted = self
            .stale_source_noted
            .lock()
            .expect("ロックが壊れていない");
        if noted.as_deref() == Some(source) {
            return false;
        }
        *noted = Some(source.to_string());
        true
    }

    /// 届いたフック1件を状態機械へ通す（設計§5）。
    ///
    /// 判定そのものは [`crate::state::apply`] に閉じている。ここがやるのは
    /// 「時計を読む」「ロックを取る」「JSONL の場所を控える」という周辺の世話だけ。
    /// 変わった場合は、新しい JSONL の場所も返す（パーサへ監視を頼む引き金になる）。
    fn apply_hook(&self, input: &HookInput) -> (Changed, Option<TranscriptLearned>) {
        let mut new_path = None;
        if let Some(path) = input.transcript_path() {
            let mut current = self.transcript_path.lock().expect("ロックが壊れていない");
            if current.as_deref() != Some(path) {
                // **初回か、乗り換えか。** 呼ぶ側はこれで振る舞いを変える——
                // 乗り換えのときだけ、それまでの木を捨てる必要がある
                let switched = current.is_some();
                *current = Some(path.to_string());
                new_path = Some(TranscriptLearned {
                    path: path.to_string(),
                    switched,
                });
            }
        }
        let held = self.asking.owns() || self.prompt.has_shown();
        let mut meta = self.meta.lock().expect("ロックが壊れていない");
        let before = meta.status;
        let now = now_ms();
        let changed = state::apply_owned(&mut meta, input, now, held);
        self.asking.after_hook(input);
        self.log_notification(input, before, meta.status);

        // **ターンが動き出したら、画面読みの間引きを解く**（設計§14 読み替え）。
        //
        // サブ待ちの出入りは5秒に1回しか見に行かない。解かないと、**短いターンを続けて
        // 打ったときに、ターンが終わってから数秒「入力待ち」が見えてしまう**——本当は
        // サブが走っているのに、である。
        //
        // 走っている間は状態で弾かれる（見に行くのは入力待ちとサブ待ちのカードだけ）ので、
        // ここを 0 に戻しても描き直しは増えない。
        if before != SessionStatus::Working && meta.status == SessionStatus::Working {
            self.waiting_checked_at.store(0, Ordering::Relaxed);
        }

        // **ターンの終わりだけ、何をどう決めたかを残す**（設計§14）。
        //
        // 行き先は `subagent_active` で分かれるが、**あの数はログに出る経路がどこにも
        // 無く、DB の欄にいまの値があるだけである**。あとから「あの瞬間いくつだったか」
        // を知る手段が無いと、**サブ待ちにならなかった理由を追えない**（実際に追えなかった）。
        //
        // **ターン1回につき1行**なので量は増えない。フックはツールコールのたびに飛ぶが、
        // ここを通るのは `Stop` と `StopFailure` だけである
        if matches!(
            input.event,
            state::HookEvent::Stop | state::HookEvent::StopFailure
        ) {
            tracing::info!(
                card_id = %self.card_id,
                event = input.event.as_str(),
                subagent_active = meta.subagent_active,
                status = ?meta.status,
                "ターンが終わった"
            );
        }

        (changed, new_path)
    }

    /// 見張りの1周ぶんをこのセッションに適用する（停滞・フック未受信・権限モード）。
    ///
    /// 権限モードの読み取りをここへ相乗りさせているのは、**フックだけでは追従できない**
    /// ため（設計§11）。`SessionStart` は `permission_mode` を運ばず、Shift+Tab では
    /// フックが1件も発火しない。つまり起動直後と、利用者がターミナルで切り替えた直後は、
    /// 端末のフッタを読む以外に知る手段が無い。
    ///
    /// 戻り値は「状態の差分を配信すべきか」。モードは差分メッセージ（`status`）に
    /// 載らないので、変わったときはカード全体を送り直す必要がある（[`Changed::meta`]）。
    fn sweep(&self, input: &SweepInput<'_>) -> Changed {
        let mode_changed = match self.read_footer_mode() {
            Some(mode) => self.store_permission_mode(mode),
            None => false,
        };

        let saw_output = self.saw_output.load(Ordering::Relaxed);
        let now = now_ms();

        // **猶予を過ぎても生きているなら、申告は嘘だったことになる。** 取り消す相手が
        // 居ない順序（`SessionStart` が先・`SessionEnd` が後で、そのあと無音）を、ここで拾う。
        //
        // 猶予に `threshold_secs`（＝停滞のしきい値）を流用しているのは、どちらも
        // 「何も来ないまま経った時間」で判断する同じ性質の値だから。別の数字を持つほどの
        // 違いが無く、持つとテストから短くできない。
        //
        // **状態は動かさないので `Changed` には足さない。** 申告の間も状態は動いていない
        // ので、下ろしても戻すものが無い（ブラウザへは1バイトも流れない）。
        if let Some(report) = self.end_report_older_than(now, input.threshold_secs) {
            tracing::info!(
                card_id = %self.card_id,
                reason = report.reason.as_deref().unwrap_or_default(),
                elapsed_ms = now.saturating_sub(report.at),
                "終了の申告を下ろしました。猶予の間に終わらなかったので、まだ生きています"
            );
        }

        // **判定だけをロックの中で終わらせる。** 材料集め（端末の末尾は `ring` の
        // ロックを取る）を中でやると、毎フレーム `ring` を握る出力の配信と、一覧を
        // 読む側が、32 KiB の複製ぶんだけ待たされる。
        //
        // `ring` → 離す → `meta` の順は既存の並びで、**ここだけ逆順を持たせない**。
        let (stalled, silent, quiet, created_at, status) = {
            let mut meta = self.meta.lock().expect("ロックが壊れていない");
            let stalled = state::sweep_stalled(&mut meta, now, input.threshold_secs);
            let silent =
                state::sweep_hook_silence(&mut meta, now, input.threshold_secs, saw_output);
            let quiet =
                state::hook_silent_without_output(&meta, now, input.threshold_secs, saw_output);
            (stalled, silent, quiet, meta.created_at, meta.status)
        };

        // **落ちた周では画面を見ない**（設計§13-7）。直前まで走っていたカードは、最後の
        // コマがまだ画面に残っていることがある。ここで時計を始めれば5秒ぶんの猶予になる
        if stalled {
            self.activity_checked_at.store(now, Ordering::Relaxed);
        }

        // 停滞に落ちたカードだけ、5秒に1回、端末に走っている印が残っているかを見に行く
        // （設計§4・§5-3）。印が無ければ入力待ちへ倒す。
        //
        // **`meta` を離してから `ring` を握り、また `meta` を取る。** 同時に握らないので
        // 既存の並び（`ring` → 離す → `meta`）は破っていない。この隙間にフックが届いて
        // 状態が戻っていた場合は、`sweep_stalled_idle` の `Stalled` 判定が弾く——あの `if`
        // は範囲を絞るためではなく、**この競合に対する唯一の防壁**である。
        let woke = status == SessionStatus::Stalled
            && !stalled
            && activity::due(self.activity_checked_at.load(Ordering::Relaxed), now)
            && {
                self.activity_checked_at.store(now, Ordering::Relaxed);
                let running = self.terminal_shows_activity();
                let mut meta = self.meta.lock().expect("ロックが壊れていない");
                let woke = state::sweep_stalled_idle(&mut meta, running);
                if woke {
                    // **この1行が無いと、外したことに誰も気づけない。** 倒したあとは
                    // 状態が `Stalled` でなくなるので**二度と見に行かない**——つまり
                    // 誤りは自分では直らず、フックが1件届くまで残る。設計§8-2 が
                    // 「スピナーの形が変わる」を想定した壊れ方に挙げているのだから、
                    // 起きたことは必ず残す（ガイドライン「ログを残すとき」）
                    tracing::info!(
                        card_id = %self.card_id,
                        "画面に走っている印が無いので、停滞から入力待ちへ戻した"
                    );
                }
                woke
            };

        // **サブ待ちの出入りは画面が決める**（設計§14 読み替え）。サブのフックの本数
        // は、サブがまだ生きているうちに 0 へ戻ることが実機で
        // 分かっている——だから「解く」側を数に任せられない。
        //
        // **作業中も対象に入れる**（読み替え4）。サブのツールコールもメインと同じフックを
        // 飛ばすので、ターンが終わった直後にサブが一手打つと作業中へ落ちる——フックには
        // 叩いたのがどちらか分からないが、**画面には分かる**（メインが走っていればスピナーが
        // 出る）。実機ではこの形で、誰も居ないのに作業中に見え続けていた。
        //
        // ロックの並びは上と同じで、`meta` を離してから画面を読み、また `meta` を取る。
        // この隙間にフックが届いていた場合は `sync_subagent_wait` の絞り込みが弾く。
        let subagent_moved = matches!(
            status,
            SessionStatus::WaitingInput | SessionStatus::WaitingSubagents | SessionStatus::Working
        ) && activity::due(
            self.waiting_checked_at.load(Ordering::Relaxed),
            now,
        ) && {
            self.waiting_checked_at.store(now, Ordering::Relaxed);
            // **端末が1バイトも動いていなければ読まない。** 手が空いたまま放置された
            // カードは何時間でもこの枝に居る。画面が変わっていなければ答えも変わらない
            // ので、写し取る手間ごと省ける
            let mark = self.scrollback_mark();
            let quiet = self.waiting_checked_mark.swap(mark, Ordering::Relaxed) == mark;
            {
                // **端末が1バイトも動いていなければ、走っているサブは1本も居ない**
                // （設計§14-13）。走っているものは一覧の時計を毎秒進めるので、必ず
                // バイトが出る。だから読まずに「待っていない」と決められる。
                //
                // **ここで読み飛ばしてはいけない。** 終わった一覧が残ったまま端末が
                // 黙ると、**サブ待ちのまま二度と解けなくなる**（利用者が実機で踏んだ）。
                //
                // ~~端末が1バイトも動いていなければ、走っているサブは1本も居ない~~
                // **<- 覆った（2026-09-10・§14-14）。** 一覧の時計が進むのは**端末が
                // 描き直されたときだけ**で、**メインが手を止めているあいだは描き直しが
                // 止まる**——それはまさにサブ待ちの場面である。ここで「待っていない」へ
                // 倒していたため、状態が作業中とサブ待ちと入力待ちを**行き来していた。**
                //
                // **だから黙っている周でも、最後に動いた時刻から測る。** 読むのは省いて
                // よい（画面が変わっていなければ答えも変わらない）が、**答えまで
                // 「待っていない」にしてはいけない。**
                let last_moved = self.waiting_moved_at.load(Ordering::Relaxed);
                let fresh = |at: i64| now.saturating_sub(at) < SUBAGENT_IDLE_DECAY_MS;
                let (waiting, main_running) = if quiet {
                    (fresh(last_moved), false)
                } else {
                    let (moved, present, running) = self.terminal_subagent_view();
                    if moved {
                        self.waiting_moved_at.store(now, Ordering::Relaxed);
                    }
                    // **動いたら走っている。動かないだけでは抜けない**——一覧が消えるか、
                    // 最後に動いてから十分に経つまでは走っていると見なす
                    let recent = if moved { true } else { fresh(last_moved) };
                    (present && recent, running)
                };
                // **一覧が消えて見えた1回だけでは動かさない**（§14 読み替え5）。
                // メインが走り出すとき、TUI は一覧を消してからスピナーを描くので、
                // その隙間が「一覧も無い・スピナーも無い」に見える。そこで倒すと
                // **走っているカードが入力待ちになる**——重いほうの外れ方である
                let settled = if waiting {
                    self.waiting_gone_streak.store(0, Ordering::Relaxed);
                    true
                } else {
                    self.waiting_gone_streak
                        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |seen| {
                            Some(seen.saturating_add(1).min(WAITING_GONE_SETTLED))
                        })
                        .unwrap_or(0)
                        + 1
                        >= WAITING_GONE_SETTLED
                };
                let mut meta = self.meta.lock().expect("ロックが壊れていない");
                let moved = settled && state::sync_subagent_wait(&mut meta, waiting, main_running);
                if moved {
                    // 画面読みで動かしたことは必ず残す。版が上がって行の形が変われば
                    // ここが黙るので、**出ていた行が出なくなったこと**が手がかりになる
                    tracing::info!(
                        card_id = %self.card_id,
                        waiting,
                        subagent_active = meta.subagent_active,
                        status = ?meta.status,
                        "画面の申告でサブ待ちを切り替えた"
                    );
                }
                moved
            }
        };

        let asking_moved = self.sync_asking(now);

        if silent {
            // `Starting → Unknown` の遷移そのものがラッチ。ここへ来るのは1本につき1回だけ
            self.report_hook_silence(input, now, created_at, true);
        } else if quiet && !self.hook_silence_noted.swap(true, Ordering::Relaxed) {
            self.report_hook_silence(input, now, created_at, false);
        }

        Changed {
            // **`woke` を落とさないこと。** 落とすと状態は変わるのに配信が呼ばれず、
            // ブラウザは停滞のまま見続ける。テストは `session.status()` を直に見るので
            // **緑になってしまう**
            status: stalled || silent || woke || subagent_moved || asking_moved,
            meta: mode_changed,
        }
    }

    /// フックが1件も来ないことを、**材料を並べて**1行にする（設計§8-4）。
    ///
    /// **原因を1つに決め打ちしない。** 積み残し_運用 項目2 では推測を決め打ちして
    /// 外している（実際の原因はフォルダ信頼の確認待ちだった）。読む側に判断させる。
    fn report_hook_silence(
        &self,
        input: &SweepInput<'_>,
        now: Timestamp,
        created_at: Timestamp,
        saw_output: bool,
    ) {
        let settings = self.settings_path();
        let elapsed_secs = now.saturating_sub(created_at) / 1000;
        // 宛先は**合言葉を含まない形**（設計§9-3。入館証は伏せるのではなく載せない）
        let hook_url = hooks_settings::hook_url_shape(input.hook_port);

        // **宛先が実在するかを必ず言う。** 置き場所（`settings_exists`）は出していたのに
        // 宛先はパスを出すだけだったので、「settings は在るのに届かない」で行き止まりに
        // なった。実際、`(deleted)` が焼き込まれてフックが全滅した回は、**この1欄が
        // あれば2分待たずに切り分けが終わっていた**
        let hook_bin_exists = input.hook_bin.is_file();

        if saw_output {
            tracing::warn!(
                card_id = %self.card_id,
                settings = %settings.display(),
                settings_exists = settings.is_file(),
                hook_bin = %input.hook_bin.display(),
                hook_bin_exists,
                hook_url = %hook_url,
                elapsed_secs,
                tail = %tail_for_log(&self.scrollback_tail(FOOTER_TAIL)),
                "CLI は動いているのにフックが1件も届いていません（材料を並べます）"
            );
        } else {
            tracing::debug!(
                card_id = %self.card_id,
                settings = %settings.display(),
                settings_exists = settings.is_file(),
                hook_bin = %input.hook_bin.display(),
                hook_bin_exists,
                hook_url = %hook_url,
                elapsed_secs,
                "フックも端末への出力も1バイトもありません（まだ起動していない疑い）"
            );
        }
    }

    /// 差分配信用の値をまとめて取り出す。
    fn status_snapshot(&self) -> (SessionStatus, u32, Timestamp) {
        let meta = self.meta.lock().expect("ロックが壊れていない");
        (meta.status, meta.subagent_active, meta.last_activity_at)
    }
}

impl rewind::Terminal for Session {
    fn screen(&self) -> String {
        self.rendered_screen()
    }

    fn columns(&self) -> u16 {
        self.terminal_size.lock().expect("ロックが壊れていない").0
    }

    fn press(&self, bytes: &[u8]) -> anyhow::Result<()> {
        self.write_input(bytes)
    }

    fn ended(&self) -> bool {
        matches!(self.status(), SessionStatus::Ended { .. })
    }
}

/// 版の入れ替えで、抱えている claude を畳んでいる間の控え。
struct TakeDown {
    /// 畳み始めた時に生きていた実体。**この後に起きた実体は畳む相手ではない。**
    targets: Vec<Arc<Session>>,
    /// 畳んでいる間に終わった実体と、その終わり方。
    held: Vec<(Arc<Session>, PtyExit)>,
}

/// 全セッションの管理者。
pub struct SessionManager {
    config: Arc<SessionHostConfig>,
    program: String,
    /// フックが起動する実行ファイル。既定は自分自身（設計§7）。
    hook_program: PathBuf,
    sessions: Mutex<HashMap<CardId, Arc<Session>>>,
    /// フックの合言葉 → どのカードのものか。
    ///
    /// 受信URLにカードIDをそのまま載せない理由は、推測できる値だと外から状態を
    /// 書き換えられてしまうため。合言葉はセッションごとのランダム値にする。
    tokens: Mutex<HashMap<String, CardId>>,
    /// 上へ報告する口（セルフホスト化設計§2-3）。
    ///
    /// ローカルモードはプロセス内の配信そのもの、セルフホストモードでは A2S 越しの
    /// 実装に差し替わる。**流し先をここに焼き付けない**ためにトレイトで持つ。
    events: Arc<dyn EventSink>,
    /// 終了の頼みへの答えの手元の配信（[`SessionManager::subscribe_kill_answers`]）
    kill_answers: broadcast::Sender<crate::events::KillAnswered>,
    /// 答えを待っている番号付きの終了の頼み（実装レビュー第11回 Astra 1。
    /// [`SessionManager::kill_answering`] が入れ、[`SessionManager::answer_kill`] が出す）。
    /// **待ち手を持つ道は全部ここを通る**ので、ここで数を抑えれば実体の待ち手も札の番号も抑えられる
    pending_kills: Mutex<HashMap<CardId, HashSet<OpId>>>,
    /// 表から畳んだが、終わりをまだ見届けていない実体（実装レビュー第12回 Astra 1。
    /// [`SessionManager::stop_folded`]）。カードごとに持ち、終わりを見届けたら外す
    folded: Mutex<HashMap<CardId, Vec<FoldedSession>>>,
    /// 版の入れ替えで、抱えている claude を全部畳んでいる最中か。`Some` の間に終わった実体を
    /// ここへ預かる（[`SessionManager::begin_take_down`]）
    taking_down: Mutex<Option<TakeDown>>,
    /// 起こし直しの頼みへの成功の答えの手元の配信（[`SessionManager::subscribe_revive_answers`]）
    revive_answers: broadcast::Sender<crate::events::ReviveAnswered>,
    /// パーサへ監視を頼む口。パーサが立ち上がってから差し込まれる。
    ///
    /// 逆参照（パーサ → SessionManager）はここには持たせない。フックの処理を止めない
    /// ために、送信は待たない `try_send` にしてある（[`crate::parser::ParserHandle`]）。
    parser: Mutex<Option<crate::parser::ParserHandle>>,
    /// 軽いモード（エージェントの仮置き・利用者未承認）。これから起こすセッションだけに効く。
    light_sessions: AtomicBool,
    /// 利用者のグローバル既定を守る役（設計§6）。
    ///
    /// **セッションではなくマネージャが持つ。** 対象がプロセスに1つしかないファイルなので、
    /// セッションごとに持つと直列化の意味が無くなる。
    claude_settings: Arc<crate::claude_settings::ClaudeSettings>,
    /// 別名がこの環境で何に解決されるかの実測（設計§12）。
    aliases: Arc<crate::model_aliases::ModelAliases>,
    /// 画面配信の設定（セルフホスト化設計§13-3）。サーバから届いた値をここへ置く。
    ///
    /// **これから起こすセッションのため**に持つ。すでに動いているセッションへは
    /// [`SessionManager::set_screen_settings`] がその場で配るので、両方が要る。
    screen_settings: Mutex<screen::ScreenSettings>,
    /// 使用上限の便を最後に出したときの claude のログイン。別のログインへ変わったことを
    /// 知るため（[`SessionManager::apply_rate_limits`]）。
    last_rate_limits_login: Mutex<Option<protocol::ClaudeLoginFingerprint>>,
    /// いま起こし直している最中のカード（接続断のカードを復旧ボタンで戻す 設計§8-2）。
    ///
    /// **この集合が1台に1つで足りる**のが、上限を実体を持つ側に置いた理由である。
    /// カード1枚への頼みが集まる先は必ずこの PC なので、**サーバが2台でもタブが2枚でも
    /// 二重に起きない**——ブラウザ側やサーバ側で数える必要は無い。
    ///
    /// 実体の有無を見るだけでは防げない。抜け殻には実体が無いので、2つ目の頼みも
    /// 「居ないから作ってよい」を通ってしまう。
    ///
    /// 値は、その起こし直しを**まだ続けてよいか**の札（[`ReviveTicket`]）。外す側が
    /// ここから札を引いて下ろす。**一覧から外したカードの印も同じ表に持つ**
    /// （[`ReviveTable`]）——印を立てるのと札を引くのが別のロックだと、その間に受け付けた
    /// 起こし直しが印にも札にも引っかからない。
    reviving: Mutex<ReviveTable>,
    /// 同時に起こし直す本数の上限（設計§8-1）。
    ///
    /// **ここだけは「その場で断る」ではなく「待たせる」**。このリポジトリの作法は
    /// `switch_model` の即断りだが、「全て復旧」は6枚をまとめて頼む操作なので、
    /// 断られたぶんを**押した人が拾い直せない**。
    revive_slots: Arc<Semaphore>,
    /// この機械のメモリを読む口（設計§18）。
    ///
    /// **差し替えられる形にしてあるのはテストのため。** テストから `/proc/meminfo` の
    /// 中身は変えられないので、固定していると**空きが足りないときの振る舞いを1行も
    /// 確かめられない**（ガイドライン「外の世界へ出る操作はトレイト越しにする」）。
    memory: Mutex<Arc<dyn crate::resources::Probe>>,
    /// WSL の外側（Windows）の空きを知るための一式（設計§6）。
    ///
    /// **器をここで持つ。** [`crate::resources::Gauge`] は押されるたびに組み直されるので、
    /// 覚えている値を向こうへ置くと**毎回消えて、押すたびに `powershell.exe` を
    /// 立てることになる。**
    host_free: Mutex<Arc<crate::resources::HostFree>>,
    /// メモリが返ったかを、寝かせる・止める前後で測る一式（寝ているカードばかりなのに、
    /// メモリ不足でセッションを起こせない 設計§25）。差し替えられるのはテストのため
    memory_watch: Mutex<Arc<crate::memory_watch::MemoryWatch>>,
    /// 通したぶんを差し引いた**見込みの空き**（設計§19）。
    ///
    /// 席（[`SessionManager::revive_slots`]）とは**寿命が違う**ので別に持つ。席は
    /// 「起動の山」を抑えるためのもので最初のフックで返るが、claude が約 780MB を
    /// 確保し終えるのは**そのあと**である。席の数で容量を守ろうとすると、席が返った
    /// 瞬間に「まだ空いている」古い値を読んで次を通してしまう。
    ///
    /// **見るのと取るのは、このロックの中で不可分に行う**（[`SessionManager::reserve_memory`]）。
    /// 分けると、同時に席を取った2本が**両方「入る」と読んでから両方予約する**。
    budget: Mutex<ReviveBudget>,
    /// 判定で、外側を確かめた後・予約台帳のロックを取る前に1回呼ぶ（**テスト専用**）。
    ///
    /// 「確かめた観測が、ロックを取るまでに使えなくなる」を決定的に作るための口。
    /// 時間でずらすと不安定になり、確かめる口の中から台帳へ触ると同じロックで詰まる。
    after_confirm: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    /// 起こし直しで、起こし始めの印を立てた後・実体を作る前に1回呼ぶ（**テスト専用**）。
    ///
    /// 「起こしている最中に外される」を決定的に作るための口。
    before_spawn: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    /// 終わりを見届けた見張りが、実体を引き直す前に待つ門（**テスト専用**）。作った時点の値を
    /// 見張りが持つ。
    ///
    /// 「実体への強い参照が全部消えてから終わりが届く」を決定的に作るための口（実装レビュー
    /// 第7回 Astra 2）。時間でずらすと、合流タスクが実体を手放すのと終わりの知らせの
    /// どちらが先かが実行環境の速さで決まる。
    exit_gate: Mutex<Option<Arc<Semaphore>>>,
}

/// 判定の結果（寝ているカードばかりなのに、メモリ不足でセッションを起こせない 設計§6-6）。
///
/// **判定の1行に載せるもの。** 成功した判定も残すので、断られた瞬間だけでなく通した瞬間の
/// Windows 側の値も後から読める（原因調査の「確かめられていないこと」を消す）。
#[derive(Debug, Default)]
struct MemoryVerdict {
    limit: Option<crate::resources::Limit>,
    effective_mb: Option<u64>,
    counted_mb: Option<u64>,
    host_free_mb: Option<u64>,
    host_free_age_sec: Option<u64>,
    available_mb: Option<u64>,
    free_mb: Option<u64>,
    projected_mb: Option<u64>,
    outstanding: u32,
}

/// 予約できなかった理由（[`SessionManager::reserve_memory`]）。
enum ReserveError {
    /// 確かめた観測が、ロックの中で使えなくなっていた（境界が立った・期限が切れた）。
    /// **外へは出さない**——判定が1周だけやり直す
    Stale,
    /// 断る。**箱に入れる**——断りと判定の欄を並べると大きく、通る道の返り値まで太る
    Refused(Box<(SessionError, MemoryVerdict)>),
}

/// 通したぶんを差し引いた見込みの空き（設計§19）。
///
/// # なぜ「枚数」ではなく「見込みの空き」なのか
///
/// 単純に「通した枚数 × 見積もり」を引くと、**もう載ったぶんまで二重に引く**。
/// 実機の `MemAvailable` は claude が確保するにつれて本当に減っていくので、
/// そのぶんと予約の両方を引くと、実際には入るのに断り続けることになる。
///
/// そこで**見込みと実測の小さいほう**を採る。載る前は見込みが効き、載ったあとは
/// 実測が効く——どちらが進んでいても、辻褄の合う側だけが残る。
#[derive(Debug, Default)]
struct ReviveBudget {
    /// いま枠を握っている本数。0 になったら見込みを捨てる（実測だけに戻す）。
    outstanding: u32,
    /// 通したぶんを引いた見込み。**枠が1つも無ければ `None`**。
    projected_mb: Option<u64>,
    /// **この時刻より前に始めた外側の観測は、判定に使わない**（寝ているカードばかりなのに、
    /// メモリ不足でセッションを起こせない 設計§4-3）。予約が0件になった瞬間に立つ。
    ///
    /// 予約が1件でも残っている間は、見込みが「通したぶん」を全部引いたまま持っている。
    /// 守りが切れるのは0件になった瞬間だけなので、そこで観測を失効させれば、**こちらが
    /// 通したのに観測にも見込みにも映っていないぶん**は生まれない——期限と予約時間の
    /// 大小に依存しない約束になる。
    ///
    /// **`HostFree` には置かない。** ここに置き、判定の口へ引数で渡す——測る道具と予約の
    /// 台帳を分けておけば、ロックの入れ子が生まれない。
    required_after: Option<std::time::Instant>,
}

/// 起こし直し1枚ぶんのメモリを押さえていることの印（設計§19）。落ちると枠が返る。
///
/// [`ReviveInFlight`] と同じ RAII の形だが、**持つ期間が違う**——あちらは
/// 「立ち上がりきるまで」、こちらは**「メモリが載りきるまで」**である。
pub struct MemoryReservation {
    manager: Arc<SessionManager>,
}

impl Drop for MemoryReservation {
    fn drop(&mut self) {
        let mut budget = self.manager.budget.lock().expect("ロックが壊れていない");
        budget.outstanding = budget.outstanding.saturating_sub(1);
        if budget.outstanding == 0 {
            // 誰も待っていないなら、見込みは捨てて**実測だけ**に戻す
            budget.projected_mb = None;
            // **同じロックの中で、それより前に始めた外側の観測を失効させる**（設計§4-3）。
            // 見込みを捨てた瞬間から、通したぶんを引いているのは観測だけになる
            let now = std::time::Instant::now();
            budget.required_after = Some(budget.required_after.map_or(now, |at| at.max(now)));
            tracing::debug!(
                kind = "revive_memory_expire",
                "起こしている途中の予約が0件になったので、それより前の Windows 側の観測を失効させました"
            );
        }
    }
}

/// 起こし直しが走っていることの印（設計§8-2）。落ちると印も下りる。
///
/// [`SwitchInFlight`] と同じ形だが、**こちらは所有する**——受け付けたら仕事を切り離し、
/// 切り離した先で席を待つ（設計§8-3）ので、借用のままではタスクへ移せない。
pub struct ReviveInFlight {
    manager: Arc<SessionManager>,
    card_id: CardId,
    ticket: Arc<ReviveTicket>,
    /// 実体を作り終えたら成功を答える頼みの番号（実装レビュー第6回）。**頼んだ側が番号を渡した
    /// ときだけ**持つ——受付時に振った番号には待っている者が居ないので、答えても配りものが
    /// 増えるだけである。答えるのは [`SessionManager::revive`] の1か所
    reply: Option<OpId>,
}

impl ReviveInFlight {
    /// 終わった断りに添える番号を、後から読むための控え（実装レビュー第6回 Astra 3）。
    /// **[`SessionManager::revive`] へ渡す前に取っておく。**
    pub fn answers(&self) -> ReviveAnswers {
        ReviveAnswers(Arc::clone(&self.ticket))
    }
}

/// 起こし直しの終わった断りが答える頼みの番号（[`ReviveInFlight::answers`]）。
pub struct ReviveAnswers(Arc<ReviveTicket>);

impl ReviveAnswers {
    /// **[`SessionManager::revive`] が断りで返った後に読む。** 断りで返るときには札は表から
    /// 外れている（[`ReviveInFlight`] の `Drop`）ので、もう誰も束ねない——ここで読んだものが
    /// 全部である。外れる前に読むと、その後に束ねられた頼みの番号を落とす。
    ///
    /// 逆に、外れた後に受け付けた頼みは新しい札を持つので、ここには混ざらない。先の起こし
    /// 直しの断りが遅れて届いても、後の頼みの答えと取り違えられない
    pub fn ops(&self) -> Vec<OpId> {
        self.0
            .state
            .lock()
            .expect("ロックが壊れていない")
            .ops
            .clone()
    }
}

/// 起こし直しを、まだ続けてよいかの札（実装レビュー Astra 1）。
///
/// 確かめを待っている間（最大 65 秒）にカードを一覧から外しても、以前は取り消されず、
/// 確かめが済んだ後に**誰にも見えないプロセスを起こしていた**（外したカードの報告は
/// サーバが捨てるので、画面に出ないままメモリだけを食う）。外す側
/// （[`SessionManager::forget`]・[`SessionManager::archive`]）と、止める側
/// （[`SessionManager::kill`]・[`SessionManager::stop_for_removal`]。実装レビュー第3回）が
/// 札を下ろし、起こす側は起こす直前にそれを見る。**なぜ下ろしたか**（[`WithdrawReason`]）で、
/// 起こし終えた実体を畳むか止めるかが分かれる。
///
/// # 外す側を待たせない（実装レビュー第2回 Fable 5）
///
/// 以前は起こす側が札のロックを握ったまま畳んで起こし、外す側はそれが済むまで std の
/// `Mutex` で**実行時のワーカーごと止まって**待っていた。いまは段（[`ReviveStage`]）を
/// 札に書いてロックをすぐ離す。起こしている最中に下ろされたら、外す側は畳まずに戻り、
/// **起こす側が起こし終えた直後に自分で畳む**。どちらの順で来ても、段の読み書きが同じ
/// ロックの中なので、畳む役はちょうど1人に決まる。
#[derive(Default)]
struct ReviveTicket {
    state: Mutex<TicketState>,
    /// 下ろされたことを、席や確かめを待っている起こす側へ知らせる。外したカードのために
    /// 席を握ったまま待ち続けると、ほかのカードの起こし直しまで止まる
    woken: tokio::sync::Notify,
}

#[derive(Default)]
struct TicketState {
    /// 下ろされたか、なぜ下ろされたか
    withdrawn: Option<WithdrawReason>,
    stage: ReviveStage,
    /// この起こし直しの結果（終わった断り・成功の答え）が答える頼みの番号（実装レビュー第6回
    /// Astra 3・第11回 Astra 2）。
    ///
    /// 受け付けた頼みの番号に、**進んでいる間に届いて競合で断った頼み**の番号を束ねる。競合で
    /// 断られた側（人が先に起こしていたときの枝分かれ）は、先の起こし直しが断られれば同じく
    /// 起きてこないので、その理由ですぐ終わってよい。札が表から外れた後は誰も束ねない
    /// （[`ReviveAnswers`]）
    ///
    /// 束ねるのは頼んだ側が振った番号だけで、同じ番号は1回だけ、数は [`REVIVE_OPS_KEPT`] まで
    /// （実装レビュー第10回 Astra 2。[`SessionManager::begin_revive_or_refuse`]）
    ops: Vec<OpId>,
    /// 受け付けた頼みが番号を振っていなかったとき、受け付けた時点で振った番号。**誰も待って
    /// いない**ので、成功の答えは出さない（実装レビュー第11回 Astra 2）
    unnumbered: Option<OpId>,
    /// この起こし直しが実体を作り終えたか（成功の答えを出したか。実装レビュー第11回 Astra 2）。
    /// 立った後に束ねられた頼みには、その場で成功を答える——先の起こし直しはもう答え終えている
    succeeded: bool,
    /// 起こしている最中（[`ReviveStage::Spawning`]）に届いた終了の頼みの番号（実装レビュー
    /// 第6回 Astra 1）。作り終えた起こす側が引き取り、作った実体を止めてから答える
    kill_ops: Vec<OpId>,
}

/// 札を下ろした理由（実装レビュー第3回）。**起こしている最中に下ろされたとき、起こし終えた
/// 実体をどうするか**がこれで決まる。
///
/// 並びは強さの順。2つの理由で下ろされたら強いほうを残す——終了を頼んだ後に外されたら
/// 外したことになり、逆には戻らない。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum WithdrawReason {
    /// 終了の頼み。起こし終えた実体は**止める**（畳まない）——カードは `Ended` で残る
    Kill,
    /// 記録の側で外し始めた（まだ外れていない）。止め方は終了と同じ。外せなかったら
    /// カードが一覧に残るので、畳むと抜け殻すら無いカードになる
    Removing,
    /// 一覧から外した。起こし終えた実体は**畳む**
    Remove,
}

impl WithdrawReason {
    fn as_str(self) -> &'static str {
        match self {
            Self::Kill => "kill",
            Self::Removing => "removing",
            Self::Remove => "remove",
        }
    }
}

/// 起こし直しがどこまで進んだか。**外す側が、畳むのは誰かを決めるのに読む。**
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum ReviveStage {
    /// 席待ち・確かめ待ち。**実体はまだ無い**——下ろせば起こす側が起こさずにやめる
    #[default]
    Waiting,
    /// 古い実体を畳んで新しい実体を作っている最中。**畳むのは起こす側**（作り終えた直後）
    Spawning,
    /// 実体を作り終えた（立ち上がりきるまで札は表に残る）。**畳むのは外す側**
    Spawned,
}

impl ReviveTicket {
    /// 札を下ろし、**下ろした時点の段**を返す。待たない。既に下ろされていれば、理由は
    /// 強いほうを残す（[`WithdrawReason`]）。
    ///
    /// 終了の頼みの番号（`kill_op`）は、**起こしている最中なら札へ預ける**（作り終えた起こす側が
    /// 答える）。段を読むのと預けるのを同じロックの中で行うので、起こす側が作り終えた印を
    /// 立てた後には預からない——そのときは呼んだ側が実体を見て答える。
    fn withdraw(&self, reason: WithdrawReason, kill_op: Option<OpId>) -> ReviveStage {
        let stage = {
            let mut state = self.state.lock().expect("ロックが壊れていない");
            state.withdrawn = state.withdrawn.max(Some(reason));
            if let Some(op) = kill_op
                && state.stage == ReviveStage::Spawning
            {
                state.kill_ops.push(op);
            }
            state.stage
        };
        // **待っている者が居なくても知らせを1つ残す**（`notify_one`）。見てから待ち始める
        // までの間に下ろされても、取りこぼさない
        self.woken.notify_one();
        stage
    }

    fn withdrawn_reason(&self) -> Option<WithdrawReason> {
        self.state.lock().expect("ロックが壊れていない").withdrawn
    }

    /// 下ろされるまで待ち、理由を返す。
    async fn withdrawn(&self) -> WithdrawReason {
        loop {
            if let Some(reason) = self.withdrawn_reason() {
                return reason;
            }
            self.woken.notified().await;
        }
    }
}

/// いま起こし直している最中のカードの札と、一覧から外したカードの印（実装レビュー第2回
/// Astra 1）。**1つのロックで持つ。**
///
/// # なぜ外した印が要るのか
///
/// 札を下ろせるのは、外したときに札が表に居る場合だけである。サーバが起こし直しの材料を
/// 記録から引いた後、外した知らせ（`Forget`／`Archive`）が起こし直しの頼みより**先に**
/// 届くと、外す側には下ろす札が無く、後から来た頼みが新しい札を作って起こしていた。
/// 外したカードの印を残し、後から来た頼みも終わった断り（[`SessionError::Withdrawn`]）で
/// 返す。
///
/// # 印の寿命と量
///
/// **プロセスが生きている間ずっと持つ。** カード ID は UUIDv4 で使い回されず、一覧から
/// 外す操作に取り消しは無い（記録層は `archived` を立てるだけで、報告がそれを戻すことも
/// ない）。外したカードを後から起こしてよい場面は存在しないので、時間で失効させる理由が
/// 無い。プロセスが起き直せば印は消えるが、そのとき届きかけていた頼みも接続ごと消える。
///
/// 量の上限（[`REMOVED_CARDS_KEPT`]）は**メモリを守るためだけ**に置く。溢れたら古い順に
/// 忘れる——数千枚前に外したカードへの頼みが、まだ届きかけていることはない。
#[derive(Default)]
struct ReviveTable {
    tickets: HashMap<CardId, Arc<ReviveTicket>>,
    removed: HashSet<CardId>,
    /// 外した順（溢れたときに古いものから忘れるため）
    removed_order: std::collections::VecDeque<CardId>,
}

/// 止める頼み（[`SessionManager::halt`]）で何を止めたか。
enum Halted {
    /// 進んでいた起こし直しの札を下ろした（実体があれば、それも止めた）。起こし終えた札だけが
    /// 残り、実体が無いときもこちら
    Withdrew,
    /// 実体を止めた（既に終わっていた実体も含む）。起こし終えた札が残っていてもこちら
    /// （実装レビュー第6回 Astra 2）
    Stopped(Arc<Session>),
    /// 止めるものが無かった
    Nothing,
}

/// 外した印を、どんなときに残すか（[`SessionManager::retire`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Retire {
    /// 札か実体が在るときだけ（`archive`。無ければ断り、記録は一覧に残る）
    IfPresent,
    /// 何も無くても（`forget`。記録の側は既に外れている）
    Always,
}

/// 外したカードの印を覚えておく枚数（[`ReviveTable`]）。1枚 16 バイトの ID を2か所に
/// 持つだけなので、上限まで溜まっても数十 KB に収まる。
const REMOVED_CARDS_KEPT: usize = 1024;

impl ReviveTable {
    fn mark_removed(&mut self, card_id: CardId) {
        if !self.removed.insert(card_id) {
            return;
        }
        self.removed_order.push_back(card_id);
        while self.removed_order.len() > REMOVED_CARDS_KEPT {
            if let Some(oldest) = self.removed_order.pop_front() {
                self.removed.remove(&oldest);
            }
        }
    }
}

impl Drop for ReviveInFlight {
    fn drop(&mut self) {
        // **自分の札の行だけを消す。** 外したカードへの頼みには表に入れない札を渡すので、
        // カードだけで消すと、同じカードで先に進んでいる起こし直しの行を消してしまう
        let mut reviving = self.manager.reviving.lock().expect("ロックが壊れていない");
        if reviving
            .tickets
            .get(&self.card_id)
            .is_some_and(|ticket| Arc::ptr_eq(ticket, &self.ticket))
        {
            reviving.tickets.remove(&self.card_id);
        }
    }
}

impl SessionManager {
    pub fn new(config: Arc<SessionHostConfig>) -> Arc<Self> {
        Self::with_program(config, lifecycle::claude_program())
    }

    /// 報告先を明示して作る（セルフホスト化設計§2-3）。
    ///
    /// ローカルモードでは、束ねる層が「DB へ書いてからブラウザへ配る」報告先を渡す。
    /// フェーズ3 では A2S へ転送する実装に変わる。**流し先をここで決めない**のが
    /// [`EventSink`] を置いた理由なので、入口も分けてある。
    pub fn with_sink(config: Arc<SessionHostConfig>, events: Arc<dyn EventSink>) -> Arc<Self> {
        let program = lifecycle::claude_program();
        let hook_program = hooks_settings::hook_program();
        let (claude_settings, aliases) = Self::user_files(&config);
        Self::with_everything(
            config,
            program,
            hook_program,
            claude_settings,
            aliases,
            events,
        )
    }

    /// 起動する CLI を明示して作る。
    pub fn with_program(config: Arc<SessionHostConfig>, program: String) -> Arc<Self> {
        Self::with_programs(config, program, hooks_settings::hook_program())
    }

    /// 起動する CLI と、フックが叩く実行ファイルの両方を明示して作る。
    ///
    /// テストから擬似 claude とビルド済みの `agentdashboard` を指すための入口。
    /// プロセスの環境変数を書き換えずに済むので、テスト同士が互いを壊さない。
    pub fn with_programs(
        config: Arc<SessionHostConfig>,
        program: String,
        hook_program: PathBuf,
    ) -> Arc<Self> {
        let (claude_settings, aliases) = Self::user_files(&config);
        Self::with_everything(
            config,
            program,
            hook_program,
            claude_settings,
            aliases,
            Arc::new(LocalEventBus::new()),
        )
    }

    /// この PC の設定。
    ///
    /// ログを引く問い（ログ設計§13-1）が置き場所を知るために要る。`link.rs` は
    /// `SessionManager` しか持っていないので、**設定をもう1本の引数で配って回らない**
    /// ——同じものが2つの経路で渡ると、片方だけ差し替えたときに食い違う。
    pub fn config(&self) -> &Arc<SessionHostConfig> {
        &self.config
    }

    /// メモリを読む口を差し替える（テスト専用。設計§18-1）。
    ///
    /// 製品の経路からは呼ばない。**差し替えられないと、空きが足りないときの
    /// 振る舞いを1行も確かめられない**——テストから `/proc/meminfo` は変えられない。
    pub fn set_memory_probe(&self, probe: Arc<dyn crate::resources::Probe>) {
        *self.memory.lock().expect("ロックが壊れていない") = probe;
    }

    /// 外側（Windows）を知る一式を差し替える（テスト専用。設計§6）。
    ///
    /// **`set_memory_probe` とは別の差し替え口にしてある。** 「メモリそのものを
    /// 読めない」と「WSL の外側を読めない」は**別の話**で、前者は床そのものが
    /// 効かなくなるが、後者は**少なく言う側へ倒れるだけ**である。1つの口に
    /// まとめると、この区別がテストから作れなくなる。
    pub fn set_host_free(&self, host_free: Arc<crate::resources::HostFree>) {
        *self.host_free.lock().expect("ロックが壊れていない") = host_free;
    }

    /// メモリの測りの一式を差し替える（**テスト専用**。設計§25）。生きている claude の数は
    /// この器から数えさせる。
    #[doc(hidden)]
    pub fn set_memory_watch(self: &Arc<Self>, watch: Arc<crate::memory_watch::MemoryWatch>) {
        self.count_live_for(&watch);
        *self.memory_watch.lock().expect("ロックが壊れていない") = watch;
    }

    /// メモリの測りの一式（設計§25）。版の入れ替えの前後を測るため、束ねる層が借りる。
    pub fn memory_watch(&self) -> Arc<crate::memory_watch::MemoryWatch> {
        Arc::clone(&self.memory_watch.lock().expect("ロックが壊れていない"))
    }

    /// 止める前にメモリを測る（設計§25）。**生きていて、まだ止め始めていない実体があるときだけ**。
    ///
    /// - もう終わっている claude を止めても、返るメモリは無い
    /// - 止めている最中に重なって届いた頼み（同じ番号の送り直し・別の番号・番号の無い頼み）は、
    ///   同じ1枚を寝かせる1つの出来事である。2回数えると、束ねた数（`events`）を寝かせた枚数と
    ///   して読めなくなる（実装レビュー Fable 3）。止め始めたかは、止める合図を出す前に立つ印
    ///   （`expected_exit`）で見る
    ///
    /// **画面の「スリープ」と CLI の `session kill` は、PC には同じ頼み（`Kill`）で届く**ので
    /// 区別できない。カードが残って寝るので、どちらも寝かせた出来事に数える（設計§25-4）。
    fn note_memory_before_stop(&self, card_id: CardId, event: crate::memory_watch::Event) {
        let stopping_now = self.get(card_id).is_some_and(|session| {
            !matches!(session.status(), SessionStatus::Ended { .. })
                && !session.expected_exit.load(Ordering::SeqCst)
        });
        if stopping_now {
            self.memory_watch().note(event, Some(card_id));
        }
    }

    /// 測りが「生きている claude の数」をこの器から数えられるようにする。**弱い参照で渡す**
    /// ——強い参照だと、測りと器が互いを持ち合って器が消えなくなる。
    fn count_live_for(self: &Arc<Self>, watch: &crate::memory_watch::MemoryWatch) {
        let manager = Arc::downgrade(self);
        watch.set_live_count(Arc::new(move || {
            manager.upgrade().map(|manager| {
                manager
                    .sessions()
                    .iter()
                    .filter(|session| !matches!(session.status(), SessionStatus::Ended { .. }))
                    .count()
            })
        }));
    }

    /// いまの資源と、**いま何枚起こし直せるか**（設計§18-2）。
    ///
    /// **数えるのはここ1箇所。** 画面もこの数を受け取って比べるだけで、同じ規則を
    /// TypeScript 側へ書き写さない。書き写すと、画面が「入る」と言ったものを
    /// PC が断る（あるいは逆）ことが起こる。
    ///
    /// 読めなければ `None`。**読めないことは異常ではない**（Linux 以外）。
    /// そのときは歯止めそのものが効かない——**分からないことを理由に止めない。**
    pub fn host_resources(&self) -> Option<protocol::HostResources> {
        // **台帳のロックは1回だけ短く取る**（設計§12-1）。見込みと境界を別々に読むと、
        // 間で予約が落ちて食い違った組で答えうる
        let (projected, required_after) = self.budget_view();
        crate::resources::snapshot(&self.memory_gauge(), projected, required_after)
    }

    /// 通したぶんを差し引いた見込みの空き（設計§19）。枠が1つも無ければ `None`。
    ///
    /// **線の答えを作る2箇所**（`link.rs` の `Ask::Resources` と、ローカルモードの
    /// `local.rs`）も、床の判定と**同じ数**を使うためにこれを通す。片方だけ引くと、
    /// 画面が「入る」と言ったものを PC が断ることになる。
    pub fn projected_available_mb(&self) -> Option<u64> {
        self.budget_view().0
    }

    /// 見込みの空きと、**失効の境界**（予約が0件になった時刻。設計§4-3・§12-1）を、
    /// 台帳のロックを1回だけ取って読む。表示の口（`host_resources`・`link.rs` の資源の問い）が使う。
    pub fn budget_view(&self) -> (Option<u64>, Option<std::time::Instant>) {
        let budget = self.budget.lock().expect("ロックが壊れていない");
        (budget.projected_mb, budget.required_after)
    }

    /// いま枠を握っている本数（テストと、ログのため）。
    pub fn reserved_revives(&self) -> u32 {
        self.budget
            .lock()
            .expect("ロックが壊れていない")
            .outstanding
    }

    /// メモリを読む口を借りる。
    ///
    /// **線の答えを作るところ（`link.rs`）は、器そのものではなくこれを持ち出す。**
    /// `SessionManager` を答えの中へ入れると `Debug` が要る形になり、器の全体に
    /// `Debug` を強いることになる——問いに要るのは読む口と数字2つだけである。
    pub fn memory_probe(&self) -> Arc<dyn crate::resources::Probe> {
        self.memory.lock().expect("ロックが壊れていない").clone()
    }

    /// 数えるのに要るもの一式（コードレビュー対応4）。
    ///
    /// **読む口と2つの数字を、ここでだけ束ねる。** 以前は3箇所が別々に組み立てており、
    /// **裸の `u64` が2つ並ぶ**ので見積もりと余白の取り違えを型が止められなかった。
    pub fn memory_gauge(&self) -> crate::resources::Gauge {
        crate::resources::Gauge::from_config(
            self.memory_probe(),
            Arc::clone(&self.host_free.lock().expect("ロックが壊れていない")),
            &self.config,
        )
    }

    /// 判定で、外側を確かめた後・ロックを取る前に呼ぶ口を差し込む（**テスト専用**）。
    #[doc(hidden)]
    pub fn 確認の後に差し込む(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        *self.after_confirm.lock().expect("ロックが壊れていない") = Some(hook);
    }

    /// 起こし直しで、起こし始めの印を立てた後・実体を作る前に呼ぶ口を差し込む（**テスト専用**）。
    #[doc(hidden)]
    pub fn 起こす直前に差し込む(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        *self.before_spawn.lock().expect("ロックが壊れていない") = Some(hook);
    }

    /// 終わりを見届けた見張りを、実体を引き直す前で止める（**テスト専用**）。返した門に
    /// `add_permits` で許しを足すと、待っている見張りが1つずつ進む。
    ///
    /// **止まるのは、これを呼んだ後に作った実体だけ**（見張りは作った時点で門を取る）。
    #[doc(hidden)]
    pub fn 終わりの見届けを止める(&self) -> Arc<Semaphore> {
        let gate = Arc::new(Semaphore::new(0));
        *self.exit_gate.lock().expect("ロックが壊れていない") = Some(Arc::clone(&gate));
        gate
    }

    /// これから作る実体の終わりは止めない（**テスト専用**）。既に作った実体は門を持ったまま。
    #[doc(hidden)]
    pub fn 終わりの見届けを止めるのをやめる(&self) {
        *self.exit_gate.lock().expect("ロックが壊れていない") = None;
    }

    /// 進んでいる起こし直しの終わった断りが運ぶ頼みの番号（**テスト専用**）。札が無ければ空。
    ///
    /// 枝分かれは自分で振った番号の断りだけを拾う（実装レビュー第6回 Astra 3）ので、段取りの外から
    /// 断りを差し込む試験は、その番号を知らないと差し込めない。
    #[doc(hidden)]
    pub fn 起こし直しの頼みの番号(&self, card_id: CardId) -> Vec<OpId> {
        let ticket = self
            .reviving
            .lock()
            .expect("ロックが壊れていない")
            .tickets
            .get(&card_id)
            .cloned();
        ticket.map_or_else(Vec::new, |ticket| {
            ticket
                .state
                .lock()
                .expect("ロックが壊れていない")
                .ops
                .clone()
        })
    }

    /// 予約が0件になったときと同じく、いまより前に始めた外側の観測を失効させる（**テスト専用**）。
    #[doc(hidden)]
    pub fn 観測を失効させる(&self) {
        self.budget
            .lock()
            .expect("ロックが壊れていない")
            .required_after = Some(std::time::Instant::now());
    }

    /// 起こし直してよいかを決める（寝ているカードばかりなのに、メモリ不足でセッションを
    /// 起こせない 設計§3）。通れば1枚ぶんの予約を返す。
    ///
    /// # 順序
    ///
    /// 1. `/proc/meminfo` が読めない → **通す**（歯止めが効かない機械。分からないことを理由に止めない）
    /// 2. 見積もり 0（歯止めを外す設定）→ **外側を確かめずに通す**（使わない値のために待たない）
    /// 3. 外側を確かめられない → **数えずに断る**（`MemFree` で数えない・メモリ不足と言わない）
    /// 4. それ以外 → 数える（[`crate::resources::assess`]）
    ///
    /// # 締切は1回だけ作る
    ///
    /// 確かめた観測がロックの中で使えなくなっていたら1周だけやり直すが、**2周目も同じ締切の
    /// 残りを使う。** 各周で作り直すと待ちが倍になる。
    ///
    /// # 席を持ったまま待つ
    ///
    /// 取得は1本で全員が結果を共有し、同じ PC の起こし直しはどれも同じ外側の値を要る。
    /// 他のカードの操作は止まらない。**台帳のロック（std の `Mutex`）は握ったまま待たない**
    /// ——確かめるのはロックの外で済ませ、結果を引数で渡す。
    async fn judge_memory(
        self: &Arc<Self>,
        card_id: CardId,
        seat: &tokio::sync::OwnedSemaphorePermit,
        物差し: &crate::resources::Gauge,
    ) -> Result<Option<MemoryReservation>, SessionError> {
        // **確かめるのを飛ばすかは、`/proc/meminfo` を読まずに決まる**（設計§12-4）。
        // 見積もり 0 は数えないので待たない。WSL でない・期限 0 は `confirm` がすぐ返す
        if 物差し.estimate_mb() == 0 {
            return Ok(None);
        }
        let began = std::time::Instant::now();
        let deadline = tokio::time::Instant::now() + 物差し.host_free().wait();
        let mut retried = false;
        // **やり直しは回数ではなく締切で打ち切る**（設計§12-3）。やり直すたびに新しい取得が
        // 要るので、回数を数えなくても自然に抑えられる
        loop {
            let required_after = self
                .budget
                .lock()
                .expect("ロックが壊れていない")
                .required_after;
            // **呼ぶ前に締切が過ぎていたかを控える。** 過ぎていたなら、やり直しで時間を
            // 使い切った（入れ替わり続けた）。呼んだ後に過ぎたなら、取得そのものが
            // 間に合わなかった（Windows 側が遅い）——理由が違うので言い分ける
            let expired_before = tokio::time::Instant::now() >= deadline;
            let confirmed = 物差し.host_free().confirm(required_after, deadline).await;
            let hook = self
                .after_confirm
                .lock()
                .expect("ロックが壊れていない")
                .clone();
            if let Some(hook) = hook {
                hook();
            }
            let waited_ms = u64::try_from(began.elapsed().as_millis()).unwrap_or(u64::MAX);
            // **やり直しで締切を使い切ったときだけ「入れ替わり続けた」と言う。** 取得を
            // 待っている間に締切が来たのなら、取得の理由（時間切れ）をそのまま出す——
            // 入れ替わりのせいにすると、本当の理由と、そのときの値のログが消える
            let churned = retried
                && expired_before
                && matches!(
                    confirmed.checked(),
                    crate::resources::Checked::Unconfirmed(_)
                );
            let outcome = if churned {
                Err(ReserveError::Stale)
            } else {
                self.reserve_memory(seat, 物差し, &confirmed)
            };
            match outcome {
                Ok(None) => return Ok(None),
                Ok(Some((reservation, verdict))) => {
                    log_memory_verdict(card_id, "pass", &verdict, waited_ms, None);
                    return Ok(Some(reservation));
                }
                Err(ReserveError::Stale) if tokio::time::Instant::now() < deadline => {
                    tracing::info!(
                        %card_id,
                        kind = "revive_memory_retry",
                        waited_ms,
                        "確かめた Windows 側の空きが判定の前に使えなくなったので、確かめ直します"
                    );
                    retried = true;
                }
                Err(ReserveError::Stale) => {
                    let refusal = SessionError::HostMemoryUnconfirmed {
                        reason: "確かめている間に、ほかの起こし直しの予約が入れ替わり続けました"
                            .to_string(),
                        estimate_mb: 物差し.estimate_mb(),
                        headroom_mb: 物差し.headroom_mb(),
                    };
                    log_memory_verdict(
                        card_id,
                        "unconfirmed",
                        &MemoryVerdict::default(),
                        waited_ms,
                        Some(&refusal),
                    );
                    return Err(refusal);
                }
                Err(ReserveError::Refused(refused)) => {
                    let (refusal, verdict) = *refused;
                    let decision = match refusal {
                        SessionError::HostMemoryUnconfirmed { .. } => "unconfirmed",
                        _ => "out_of_memory",
                    };
                    log_memory_verdict(card_id, decision, &verdict, waited_ms, Some(&refusal));
                    return Err(refusal);
                }
            }
        }
    }

    /// 確かめた結果で数え、通れば1枚ぶん予約する（設計§4-2・§18-3・§19）。
    ///
    /// # なぜ席を引数で受け取るのか（使わないのに）
    ///
    /// **席を取った後でしか呼べないことを、型で固定するため。** 受付の時点で見ると、
    /// 「全て復旧」が投げる26枚は**まだ誰も起きていない空き**を読むので、全員が
    /// 「入る」と答えてしまう。席が空くころには足りていないのに、判断はもう済んでいる。
    ///
    /// **これをテストで押さえようとして、押さえられなかった。** 3枚を同時に頼んでも、
    /// 実際にはタスクが順に走るので、受付時に見る実装でも3枚目は既に2枚起きた後の
    /// 空きを読む——**壊し方を当てても落ちない**（当てて確かめた）。
    ///
    /// **だから検査ではなくコンパイラに見張らせる。** 席より前へ動かすと、渡すものが
    /// 無くてコンパイルが通らない。
    ///
    /// # なぜ `Confirmed` を受け取るのか
    ///
    /// **確認を通っていない外側の値を、判定へ渡す道を作らないため**（設計§2-3）。表示の
    /// 値（古くてもよい）で判定する形へ戻すと、期限切れの直後に `MemFree` で断っていた
    /// 誤りが戻る。
    ///
    /// ただし型は「確認を通った」ことしか保証しない。**ロックの中で [`crate::resources::usable`]
    /// をもう一度見る**——確かめてからロックを取るまでに、予約が0件になって境界が立った
    /// かもしれない。
    ///
    /// # 見るのと取るのは不可分（設計§19）
    ///
    /// 通れば**その場で1枚ぶん予約する**。読んでから予約するまでを分けると、同時に
    /// 席を取った2本が**両方「入る」と読んでから両方予約する**——席は2つあるので、
    /// これは日常的に起こる。
    ///
    /// **見込みの起点は判定に使った空き**（`effective`）。`MemAvailable` から引くと、
    /// 外側で抑えていたぶんが見込みから抜け落ち、まとめて投げたときに外側で数えた枚数を
    /// 超えて通る（設計§1-2）。
    ///
    /// # `/proc/meminfo` はロックの中で1回だけ読む（設計§12-4）
    ///
    /// 確かめるのを待った後で読む——待つ前に読むと、最大 65 秒前の `MemAvailable` で判定する。
    /// 読めなければ `Ok(None)`＝**通す**（歯止めが効かない機械。分からないことを理由に止めない）。
    fn reserve_memory(
        self: &Arc<Self>,
        _seat: &tokio::sync::OwnedSemaphorePermit,
        物差し: &crate::resources::Gauge,
        confirmed: &crate::resources::Confirmed,
    ) -> Result<Option<(MemoryReservation, MemoryVerdict)>, ReserveError> {
        use crate::resources::{Basis, Checked};
        let mut budget = self.budget.lock().expect("ロックが壊れていない");
        let Some(memory) = 物差し.read_memory() else {
            return Ok(None);
        };
        let memory = &memory;
        let reading = match confirmed.checked() {
            Checked::NotWsl => None,
            Checked::Known(reading) => {
                if !物差し
                    .host_free()
                    .usable_now(reading, budget.required_after)
                {
                    return Err(ReserveError::Stale);
                }
                Some(*reading)
            }
            Checked::Unconfirmed(reason) => {
                let verdict = MemoryVerdict {
                    available_mb: Some(memory.available_mb),
                    free_mb: Some(memory.free_mb),
                    projected_mb: budget.projected_mb,
                    outstanding: budget.outstanding,
                    ..MemoryVerdict::default()
                };
                return Err(ReserveError::Refused(Box::new((
                    SessionError::HostMemoryUnconfirmed {
                        reason: reason.clone(),
                        estimate_mb: 物差し.estimate_mb(),
                        headroom_mb: 物差し.headroom_mb(),
                    },
                    verdict,
                ))));
            }
        };
        let basis = reading.map_or(Basis::NoOutside, |reading| Basis::Outside(reading.mb));
        let assessment = crate::resources::assess(
            memory,
            basis,
            budget.projected_mb,
            物差し.estimate_mb(),
            物差し.headroom_mb(),
        );
        let host_free_age_sec =
            reading.map(|reading| reading.age(crate::resources::Now::current()).as_secs());
        let verdict = MemoryVerdict {
            limit: Some(assessment.limit),
            effective_mb: Some(assessment.effective_mb),
            counted_mb: assessment.counted_mb,
            host_free_mb: reading.map(|reading| reading.mb),
            host_free_age_sec,
            available_mb: Some(memory.available_mb),
            free_mb: Some(memory.free_mb),
            projected_mb: budget.projected_mb,
            outstanding: budget.outstanding,
        };
        // **`None` は「数えない」**（歯止めを外している）ので通す。断るのは
        // 「数えたうえで 0 枚」のときだけ（コードレビュー対応2）
        if assessment.fits == Some(0) {
            let refusal = SessionError::OutOfMemory {
                effective_mb: assessment.effective_mb,
                base_mb: assessment.counted_mb.unwrap_or(memory.available_mb),
                limit: assessment.limit,
                host_free_age_sec,
                reserved: budget.outstanding,
                estimate_mb: 物差し.estimate_mb(),
                headroom_mb: 物差し.headroom_mb(),
            };
            return Err(ReserveError::Refused(Box::new((refusal, verdict))));
        }
        budget.projected_mb = Some(assessment.next_mb);
        budget.outstanding += 1;
        drop(budget);
        Ok(Some((
            MemoryReservation {
                manager: Arc::clone(self),
            },
            verdict,
        )))
    }

    /// 利用者の PC 上のファイル（グローバル既定・別名の実測）を開く。
    fn user_files(
        config: &SessionHostConfig,
    ) -> (
        Arc<crate::claude_settings::ClaudeSettings>,
        Arc<crate::model_aliases::ModelAliases>,
    ) {
        let aliases = Arc::new(crate::model_aliases::ModelAliases::load(Some(
            config.resolved_state_dir(),
        )));
        let claude_settings = Arc::new(match &config.claude_settings_path {
            Some(path) => crate::claude_settings::ClaudeSettings::new(path.clone()),
            None => crate::claude_settings::ClaudeSettings::discover(),
        });
        (claude_settings, aliases)
    }

    /// グローバル既定と別名の置き場所まで明示して作る。
    ///
    /// **テストが本物の `~/.claude/settings.json` を触らないための入口。**
    /// 既定の [`crate::claude_settings::ClaudeSettings::discover`] は利用者の本物の
    /// ファイルを指すので、テストからは必ずこちらを使って一時ファイルへ逃がす。
    /// 環境変数を書き換える方式にすると、並行して走る他のテストを巻き込む。
    pub fn with_everything(
        config: Arc<SessionHostConfig>,
        program: String,
        hook_program: PathBuf,
        claude_settings: Arc<crate::claude_settings::ClaudeSettings>,
        aliases: Arc<crate::model_aliases::ModelAliases>,
        events: Arc<dyn EventSink>,
    ) -> Arc<Self> {
        let host_free = crate::resources::HostFree::from_config(&config);
        let manager = Arc::new(Self {
            config,
            program,
            hook_program,
            sessions: Mutex::new(HashMap::new()),
            tokens: Mutex::new(HashMap::new()),
            events,
            kill_answers: broadcast::channel(KILL_ANSWER_QUEUE).0,
            pending_kills: Mutex::new(HashMap::new()),
            folded: Mutex::new(HashMap::new()),
            taking_down: Mutex::new(None),
            revive_answers: broadcast::channel(KILL_ANSWER_QUEUE).0,
            parser: Mutex::new(None),
            light_sessions: AtomicBool::new(false),
            claude_settings,
            aliases,
            screen_settings: Mutex::new(screen::ScreenSettings::default()),
            last_rate_limits_login: Mutex::new(None),
            reviving: Mutex::new(ReviveTable::default()),
            revive_slots: Arc::new(Semaphore::new(REVIVE_PARALLEL)),
            memory: Mutex::new(Arc::new(crate::resources::ProcMeminfo)),
            host_free: Mutex::new(host_free),
            memory_watch: Mutex::new(crate::memory_watch::MemoryWatch::from_env()),
            budget: Mutex::new(ReviveBudget::default()),
            after_confirm: Mutex::new(None),
            before_spawn: Mutex::new(None),
            exit_gate: Mutex::new(None),
        });
        manager.count_live_for(&manager.memory_watch());
        manager
    }

    /// 画面配信の設定を差し替える（設計§13-3）。
    ///
    /// 名乗りの応答（Hello）と設定変更（SetIntervals）の両方から呼ばれる。**動いている
    /// セッションにもその場で効かせる**——次に繋ぎ直すまで古い間隔で送り続けると、
    /// 「設定したのに変わらない」という一番分かりにくい形になる。
    pub fn set_screen_settings(&self, settings: screen::ScreenSettings) {
        *self.screen_settings.lock().expect("ロックが壊れていない") = settings;
        for session in self.sessions() {
            if let Some(screen) = session.screen() {
                screen.set_screen_ms(settings.screen_ms);
            }
            // 遡り行数は端末を作り直すことになるので、変わったときだけ
            session.set_scrollback_lines(settings.scrollback_lines);
        }
    }

    fn screen_settings(&self) -> screen::ScreenSettings {
        *self.screen_settings.lock().expect("ロックが壊れていない")
    }

    /// 軽いモードを切り替える。**これから起こすセッションから**効く（動いているものは触らない）。
    pub fn set_light_sessions(&self, light: bool) {
        self.light_sessions.store(light, Ordering::Relaxed);
    }

    pub fn light_sessions(&self) -> bool {
        self.light_sessions.load(Ordering::Relaxed)
    }

    /// 画面の配信を始める（設計§7-4）。**視聴者が現れたときだけ**呼ばれる。
    pub fn subscribe_screen(&self, card_id: CardId, cols: u16, rows: u16) {
        let Some(session) = self.get(card_id) else {
            return;
        };
        // PTY の大きさも揃える。見ている端末の桁で CLI に描いてもらう
        let _ = session.resize(cols, rows);
        if let Some(screen) = session.screen() {
            screen.subscribe(cols, rows);
        }
    }

    /// 画面の配信を止める。視聴者が居なくなったときだけ呼ばれる。
    pub fn unsubscribe_screen(&self, card_id: CardId) {
        if let Some(screen) = self.get(card_id).as_ref().and_then(|s| s.screen()) {
            screen.unsubscribe();
        }
    }

    /// 画面の配信を全部止める。
    ///
    /// サーバとの接続が切れたときに呼ぶ。**誰が見ているかを知っているのはサーバ**
    /// （設計§7-4 の視聴者数）なので、切れた時点でこちらの手元にある「見られている」は
    /// 根拠を失う。繋ぎ直したらサーバが出し直す（§6-4）。
    pub fn unsubscribe_all_screens(&self) {
        for session in self.sessions() {
            if let Some(screen) = session.screen() {
                screen.unsubscribe();
            }
        }
    }

    /// 生きているセッションを全部。
    fn sessions(&self) -> Vec<Arc<Session>> {
        self.sessions
            .lock()
            .expect("ロックが壊れていない")
            .values()
            .cloned()
            .collect()
    }

    /// 起動する実行ファイル名（画面や調査で確認できるように公開する）。
    pub fn program(&self) -> &str {
        &self.program
    }

    /// フックと `statusLine` の宛先ポート（セルフホスト化設計§5-3）。
    ///
    /// セッションを起こすときに settings へ焼き込まれる値そのもの。**焼き込んだ先と
    /// 受けている場所が同じか**は分離後の要になるので、外から確かめられるようにしてある。
    pub fn hook_port(&self) -> u16 {
        self.config.hook_port
    }

    /// 利用者のグローバル既定を守る役。
    pub fn claude_settings(&self) -> &Arc<crate::claude_settings::ClaudeSettings> {
        &self.claude_settings
    }

    /// 別名の実測結果（画面の選択肢に版番号を併記するために配る）。
    pub fn aliases(&self) -> &Arc<crate::model_aliases::ModelAliases> {
        &self.aliases
    }

    /// 一覧の更新通知を購読する。
    pub fn subscribe_events(&self) -> broadcast::Receiver<ServerMessage> {
        self.events.subscribe()
    }

    /// 現在のカード一覧を作成順に返す。
    pub fn list(&self) -> Vec<SessionMeta> {
        let mut metas: Vec<SessionMeta> = self
            .sessions
            .lock()
            .expect("ロックが壊れていない")
            .values()
            .map(|session| session.meta())
            .collect();
        metas.sort_by_key(|meta| meta.created_at);
        metas
    }

    pub fn get(&self, card_id: CardId) -> Option<Arc<Session>> {
        self.sessions
            .lock()
            .expect("ロックが壊れていない")
            .get(&card_id)
            .cloned()
    }

    /// 指定した作業ディレクトリで新しいセッションを起動する。
    pub fn spawn(self: &Arc<Self>, cwd: &str) -> Result<Arc<Session>, SessionError> {
        self.spawn_with(cwd, None, &[], None, None)
    }

    /// 権限モードを指定してセッションを起動する（設計§4）。
    ///
    /// `mode` が `None` なら CLI に**何も渡さない**。利用者の `permissions.defaultMode` を
    /// 尊重するという意味なので、`manual` を勝手に補ってはいけない。
    ///
    /// 指定した値は [`SessionMeta`] の**初期値**として控える。ただし本当にそのモードで
    /// 起動するとは限らない（`auto` は条件を満たさないと静かに `manual` になる。設計§11）
    /// ので、正はあくまで CLI 側にある。1秒周期の見張りがフッタを読んで実態へ訂正する。
    pub fn spawn_with_mode(
        self: &Arc<Self>,
        cwd: &str,
        mode: Option<PermissionMode>,
    ) -> Result<Arc<Session>, SessionError> {
        let args = lifecycle::permission_mode_args(mode.as_ref());
        self.spawn_with(cwd, None, &args, mode, None)
    }

    /// 起動引数を足してセッションを起動する（設計§9 の修復セッション）。
    ///
    /// 通常のセッションと同じ扱いで一覧に出る。修復のあいだ何が起きているかを
    /// 隠さないのが設計の意図なので、専用の入れ物は作らない。
    pub fn spawn_with_args(
        self: &Arc<Self>,
        cwd: &str,
        extra_args: &[String],
    ) -> Result<Arc<Session>, SessionError> {
        self.spawn_with(cwd, None, extra_args, None, None)
    }

    /// 起動引数に加えて、**フック設定と同じ1枚の settings へ混ぜる値**を渡して起こす
    /// （設計§9 の修復セッション）。
    ///
    /// **`--settings` を引数で足してはいけない。** CLI は複数の `--settings` のうち
    /// 最後の1つだけを読み、フック設定のほうが捨てられると `SessionStart` が飛ばず、
    /// 無人のセッションが入力待ちへ入らない（2026-12-02 に実際に踏んだ）。
    pub fn spawn_with_args_and_settings(
        self: &Arc<Self>,
        cwd: &str,
        extra_args: &[String],
        extra_settings: Option<&serde_json::Value>,
    ) -> Result<Arc<Session>, SessionError> {
        self.spawn_with(cwd, None, extra_args, None, extra_settings)
    }

    /// 既存のセッションを引き継いで起動する（設計§6 の resume）。
    ///
    /// カードは新しく作られるが、CLI 側のセッションIDは**こちらでは決められない**。
    /// 引き継いだ結果として CLI が別のIDを名乗る場合があるため、最初のフックが
    /// 運んでくる値で確定させる。UI からの導線はまだ無く、core の入口だけを用意している。
    pub fn resume(
        self: &Arc<Self>,
        cwd: &str,
        session_id: ClaudeSessionId,
    ) -> Result<Arc<Session>, SessionError> {
        self.spawn_with(cwd, Some(session_id), &[], None, None)
    }

    /// **過去の CLI セッションを指定して、新しいカードで起こす**（名前付け設計§7-4・§7-5）。
    ///
    /// [`SessionManager::resume`] との違いは2つ。
    ///
    /// | | `resume` | `recall` |
    /// |---|---|---|
    /// | 権限モード | 渡せない | **渡せる**（`--permission-mode` と `--resume` は組で効く） |
    /// | `claude_session_id` | 最初のフックが確定させる | **先に入れる** |
    ///
    /// # なぜ先に入れるのか
    ///
    /// **こちらがどのセッションを指定したかを知っているから**（復旧と同じ理由・設計§7-3）。
    /// フックが1件も届かないまま失敗しても、そのカードは呼び戻し先を失わない。
    ///
    /// そしてこれが「**起こしたあとも名前が付いている**」（要件）を自動的に満たす——
    /// 名前は `claude_session_id` で引くので、先に入っていれば最初の報告から名前が出る。
    ///
    /// CLI が別のIDを名乗った場合は、[`crate::state`] の張り替えが追随する。
    pub fn recall(
        self: &Arc<Self>,
        cwd: &str,
        initial_mode: Option<PermissionMode>,
        claude_session_id: ClaudeSessionId,
    ) -> Result<Arc<Session>, SessionError> {
        // **引数にも積む。** `initial_mode` はカードの記録の初期値でしかないので、
        // これだけでは CLI に何も伝わらない——記録上は頼んだモードなのに、実際は
        // 利用者の既定で起動する、という食い違いになる（`spawn_with_mode` と
        // 復旧が同じ形で積んでいる）
        let args = lifecycle::permission_mode_args(initial_mode.as_ref());
        self.spawn_as(
            CardId::new(),
            cwd,
            lifecycle::SessionStart::Resume(claude_session_id),
            &args,
            initial_mode,
            Some(claude_session_id),
            None,
        )
    }

    /// カードを**新しく採番して**起こす。既存の4入口はすべてここを通る。
    ///
    /// 採番の1行だけをここに残し、中身は [`SessionManager::spawn_as`] へ寄せてある
    /// （接続断のカードを復旧ボタンで戻す 設計§7-2）。復旧は**採番せずに**あちらを
    /// 直に呼ぶので、この関数の見た目——ひいては公開の4入口の見た目——は変わらない。
    fn spawn_with(
        self: &Arc<Self>,
        cwd: &str,
        resume: Option<ClaudeSessionId>,
        extra_args: &[String],
        initial_mode: Option<PermissionMode>,
        extra_settings: Option<&serde_json::Value>,
    ) -> Result<Arc<Session>, SessionError> {
        let start = match resume {
            Some(session_id) => lifecycle::SessionStart::Resume(session_id),
            None => lifecycle::SessionStart::Fresh(ClaudeSessionId::new()),
        };
        let initial_session_id = match start {
            // 自己採番なら起動した瞬間から対応が確定している
            lifecycle::SessionStart::Fresh(id) => Some(id),
            // 引き継ぎでは CLI 側が決めるので、最初のフックが届くまで空。
            // **復旧だけはここが違う**（設計§7-3）
            lifecycle::SessionStart::Resume(_) => None,
        };
        self.spawn_as(
            CardId::new(),
            cwd,
            start,
            extra_args,
            initial_mode,
            initial_session_id,
            extra_settings,
        )
    }

    /// カードIDを指定して起こす。
    ///
    /// `initial_session_id` は [`SessionMeta::claude_session_id`] の初期値で、
    /// **呼び出し側が「どの CLI セッションで始まるか」を知っている場合にだけ** `Some` に
    /// する。フックが届いたら [`crate::state`] の張り替えが確定させるので、CLI が別の
    /// IDを名乗った場合も追随する。
    ///
    /// **起こせなかったら、ここで WARN を1行残す**（ガイドライン「外の世界と接するところには
    /// 必ず1行残す」）。新規・呼び戻し・起こし直し（`revive`）はすべてここを通るので、
    /// 1箇所で全部の入口に効く。以前は断りを呼び出し側（画面）へ返すだけで、ログには
    /// 何も残らなかった——2026-11-20、PATH に `claude` が無いダッシュボードで起こし直しが
    /// 5回とも失敗したが、ログからは試みられたことすら分からなかった。
    #[allow(clippy::too_many_arguments)]
    fn spawn_as(
        self: &Arc<Self>,
        card_id: CardId,
        cwd: &str,
        start: lifecycle::SessionStart,
        extra_args: &[String],
        initial_mode: Option<PermissionMode>,
        initial_session_id: Option<ClaudeSessionId>,
        extra_settings: Option<&serde_json::Value>,
    ) -> Result<Arc<Session>, SessionError> {
        let spawned = self.spawn_as_unlogged(
            card_id,
            cwd,
            start,
            extra_args,
            initial_mode,
            initial_session_id,
            extra_settings,
        );
        if let Err(error) = &spawned {
            tracing::warn!(
                %card_id,
                cwd,
                program = %self.program,
                %error,
                "セッションを起こせませんでした"
            );
        }
        spawned
    }

    /// [`SessionManager::spawn_as`] の中身。**ここを直接呼ばないこと**——失敗が
    /// ログに残らなくなる。
    #[allow(clippy::too_many_arguments)]
    fn spawn_as_unlogged(
        self: &Arc<Self>,
        card_id: CardId,
        cwd: &str,
        start: lifecycle::SessionStart,
        extra_args: &[String],
        initial_mode: Option<PermissionMode>,
        initial_session_id: Option<ClaudeSessionId>,
        extra_settings: Option<&serde_json::Value>,
    ) -> Result<Arc<Session>, SessionError> {
        // 入力は利用者が手で打つか Windows 側から貼ったものなので、区切りや先頭の
        // スラッシュが揃っていないことがある。試すべき解釈は [`cwd`] が並べる
        let path = match cwd::resolve(cwd) {
            cwd::Resolution::Found(path) => path,
            cwd::Resolution::NotDirectory(path) => {
                return Err(SessionError::CwdNotDirectory(
                    path.to_string_lossy().into_owned(),
                ));
            }
            // 何として読んだのかを添える。読み替えが効いていないのか、読み替えた先が
            // 無いのかを、利用者が画面のエラーだけで見分けられるようにする
            cwd::Resolution::NotFound { interpreted } => {
                return Err(SessionError::CwdNotFound(match interpreted {
                    Some(path) => format!("{cwd}（{} として解釈しました）", path.display()),
                    None => cwd.to_string(),
                }));
            }
        };
        // 一覧のグループ化キーになるので、シンボリックリンク等を解決して絶対パスに揃える
        let project_path = path.canonicalize().unwrap_or(path);

        // 注入するモデルは**セッションを起こすたびに読み直す**（設計§6 の主の仕掛け）。
        // 起動時に1回だけ読むと、利用者が途中で既定を変えたときに追従できない。
        // 回復に失敗している間は読みに行かず、覚えている値を使う（汚れた値を
        // 利用者の既定として取り込まないため）
        let explicit_model = model_arg(extra_args);
        let injection = hooks_settings::ModelInjection {
            status_line: self.config.inject_status_line,
            refresh_secs: self.config.status_line_refresh_secs,
            // **呼び出し側が `--model` を明示しているなら注入しない。**
            // 起動引数と注入設定の両方でモデルを指定すると、CLI は起動しきらずに
            // 入力を受け付ける状態へ入らない（自己修復の見直しセッションで実測）。
            // 明示された指定のほうが具体的なので、そちらを立てる
            model: if explicit_model.is_some() {
                None
            } else {
                self.claude_settings.refresh_default()
            },
        };
        // その値で CLI が始まるので、**それが起動時に効いている別名**になる（設計§5）。
        // ここを埋めておくと、一度も切り替えていないセッションでも別名で判定できる
        let initial_alias = explicit_model.or_else(|| injection.model.clone());

        // フック設定は起動より前に書き出しておく。CLI は起動時に --settings を読むので、
        // 後から書いても間に合わない
        let settings = hooks_settings::write(
            card_id,
            self.config.hook_port,
            &self.hook_program,
            &injection,
            extra_settings,
        )
        .map_err(|err| SessionError::Settings(format!("{err:#}")))?;
        let command = lifecycle::build_command_with_extra(
            &self.program,
            &project_path,
            start,
            &settings.path,
            &lifecycle::with_light_args(extra_args, self.light_sessions()),
        );

        let (chunk_tx, chunk_rx) = mpsc::channel(CHUNK_QUEUE);
        let (process, exit_rx) = PtyProcess::spawn(
            command,
            portable_pty::PtySize {
                rows: INITIAL_ROWS,
                cols: INITIAL_COLS,
                pixel_width: 0,
                pixel_height: 0,
            },
            chunk_tx,
        )
        .map_err(|err| SessionError::Spawn(format!("{err:#}")))?;

        let created_at = now_ms();
        let (output, _) = broadcast::channel(OUTPUT_QUEUE_FRAMES);
        let session = Arc::new_cyclic(|me| Session {
            card_id,
            attachment_mark_wait: Duration::from_millis(self.config.attachment_mark_wait_ms),
            input_box_wait: Duration::from_millis(self.config.input_box_wait_ms),
            input_box_seen: AtomicBool::new(false),
            cancelled_ops: Mutex::new(VecDeque::new()),
            taken_back: AtomicU64::new(0),
            sent_images: Mutex::new(sent_images::SentImages::default()),
            meta: Mutex::new(SessionMeta {
                card_id,
                project: ProjectId(project_path.to_string_lossy().into_owned()),
                // 呼び出し側が「どの CLI セッションで始まるか」を知っているときだけ
                // 埋まる（設計§7-3）。素の引き継ぎでは空のままで、最初のフックが確定させる
                claude_session_id: initial_session_id,
                // **`--resume` で頼んだ会話。ここで入れて、二度と変えない。**
                //
                // 上の `claude_session_id` はフックの名乗りで張り替わるが、こちらは
                // 張り替えない（`crate::state::apply` は触らない）。**張り替えたあと
                // 頼んだIDがどこにも残らないと、元の会話が呼び戻しの一覧から消える**
                // ——実測で記録の11%がこの形で壊れていた。
                //
                // `recall` も `revive` もここを通るので、**1箇所で両方に効く**。
                // とくに `revive` は既にあるカードを使い回すため、張り替えで
                // **その会話が持つ唯一の行**が失われる（＝復旧ボタンを押した結果、
                // 復旧しようとしていた会話が一覧から消える）。
                resumed_from: match start {
                    lifecycle::SessionStart::Resume(id) => Some(id),
                    lifecycle::SessionStart::Fresh(_) => None,
                },
                // 起動時に指定した値は初期値でしかない（設計§11）。フックとフッタが
                // 実態へ訂正するまでの間、画面を空にしないために持つ
                permission_mode: initial_mode.clone(),
                // モデルは**起動時には分からない**（設計§4）。権限モードと違って
                // 起動引数から埋められる値が無く、注入した `statusLine` が最初の値を
                // 送ってくるまでは名乗りようがない。ここで推測で埋めてはいけない
                model: None,
                model_label: None,
                model_requested: None,
                // SessionStart フックが届くまでは「起動した」以上のことが分からない。
                // 設計§5 の定義どおり Starting から始める
                status: SessionStatus::Starting,
                stopped_from: None,
                subagent_active: 0,
                last_activity_at: created_at,
                last_assistant_message: None,
                created_at,
                hooks_seen: false,
                // セッションホスト（PC）側は**自分の帰属を知らない**。どの PC のものか・
                // どのアカウントのものかを決めるのはサーバの仕事（設計§5-1 の手順4）で、
                // ここで推測して埋めると2箇所が同じことを決めることになる
                agent_id: None,
                account: None,
                // 報告している時点で生きている。鮮度を判断するのは受け取る側（§6-3）で、
                // 切断は「報告が来なくなったこと」としてしか観測できない
                agent_connected: true,
                // **申告するだけ。** 帰属を決めるのはサーバなので、ここに他人の名前が
                // 書いてあっても通らない（設計§8-5）。読むのは起こす瞬間の1回だけで、
                // 途中でファイルを書き換えても走っているセッションは動かない——
                // 帰属が実行中に変わると、見えていたカードが黙って消えることになる
                toml_account: account_toml::lookup(&project_path),
                // 名前は**最初のターンのあとに CLI が付ける**（履歴へ `ai-title` の行が
                // 書かれる）。起動した時点では存在しないので、ここで埋められる値が無い。
                // パーサが拾って報告してくるまで `None` のままでよい（設計§2）
                session_title: None,
                // **並びは記録の側が決める**（設計§9-2）。セッションホストは自分が
                // 何番目かを知らないので 0 を名乗り、サーバが記録の値で上書きする
                position: 0,
                nickname: None,
                branched_from: None,
                context_usage: None,
                effort: None,
                pending_prompt: None,
                screen_relay: None,
                rate_limits: None,
                cost: None,
            }),
            process,
            rendered: Mutex::new(None),
            ring: Mutex::new(RingBuffer::new(
                self.config.pty_ring_buffer,
                INITIAL_COLS,
                INITIAL_ROWS,
            )),
            output,
            pause_requests: Mutex::new(HashSet::new()),
            settings,
            transcript_path: Mutex::new(None),
            stale_source_noted: Mutex::new(None),
            subagents: Mutex::default(),
            expected_exit: AtomicBool::new(false),
            end_waiters: Arc::default(),
            end_report: EndReportCell::default(),
            showed_life: AtomicBool::new(false),
            saw_output: AtomicBool::new(false),
            hook_silence_noted: AtomicBool::new(false),
            terminal_size: Mutex::new((INITIAL_COLS, INITIAL_ROWS)),
            activity_checked_at: AtomicI64::new(0),
            waiting_checked_at: AtomicI64::new(0),
            last_input_at: AtomicI64::new(0),
            waiting_checked_mark: AtomicU64::new(0),
            waiting_gone_streak: AtomicU32::new(0),
            waiting_moved_at: AtomicI64::new(0),
            waiting_tree: Mutex::new(None),
            asking: asking::AskingCell::default(),
            prompt: prompt::PromptCell::default(),
            prompt_sync: Mutex::new(()),
            model_alias: Mutex::new(initial_alias),
            model_switching: AtomicBool::new(false),
            effort_switching: AtomicBool::new(false),
            screen_drive: tokio::sync::Mutex::new(()),
            rewinding: AtomicBool::new(false),
            sending: AtomicUsize::new(0),
            relay: relay::RelayCell::default(),
            relay_sync: Mutex::new(()),
            relay_drive: relay::RelayDrive::default(),
            me: me.clone(),
            events: Arc::clone(&self.events),
            // 画面を作るかどうかは**報告先が決める**（設計§7-2・§22 読み替え2）
            screen: self.events.screens_enabled().then(|| {
                screen::TermEmulator::new(
                    card_id,
                    Arc::clone(&self.events),
                    INITIAL_COLS,
                    INITIAL_ROWS,
                    self.screen_settings(),
                )
            }),
        });

        self.tokens
            .lock()
            .expect("ロックが壊れていない")
            .insert(session.token().to_string(), card_id);
        self.sessions
            .lock()
            .expect("ロックが壊れていない")
            .insert(card_id, Arc::clone(&session));

        tokio::spawn(coalesce_loop(
            Arc::clone(&session),
            chunk_rx,
            Duration::from_millis(self.config.coalesce_ms),
        ));

        let manager = Arc::clone(self);
        // **自分の実体を弱く握って渡す。** カードIDから引き直すと、起こし直しで
        // 載せ替わった別の実体へ終了を届けてしまう（[`SessionManager::on_exit`]）。
        // 強く握らないのは、終了を待つこのタスクが解放を1つも妨げないようにするため
        //
        // **終了の頼みの番号は強く握る**（実装レビュー第7回 Astra 2）。終了を頼んだ直後に外されると、
        // 表も合流タスクも実体を手放し、ここで引き直せなくなる。番号まで実体と一緒に消えると、
        // プロセスは止まったのに頼みへ誰も答えない
        let 自分 = Arc::downgrade(&session);
        let 待ち手 = Arc::clone(&session.end_waiters);
        // 試験の門は**作った時点で**取る（門を差した後に作った実体だけが止まる）
        let gate = self.exit_gate.lock().expect("ロックが壊れていない").clone();
        tokio::spawn(async move {
            let Ok(exit) = exit_rx.await else {
                // 待ちスレッドが終わりを知らせずに消えた。止まったかを確かめられないので、
                // 預かった番号には答えない（待つ側は時間切れで終わり、止まったとは言わない）
                return;
            };
            if let Some(gate) = gate
                && gate.acquire().await.is_err()
            {
                tracing::warn!(%card_id, "終わりの見届けを止める門が閉じられました（試験の作り）");
            }
            match 自分.upgrade() {
                Some(session) => manager.on_exit(&session, exit),
                None => manager.answer_end_waiters(&待ち手),
            }
            manager.forget_folded(card_id, &待ち手);
        });

        // 全承認をスキップで起動した初回だけ、TUI が責任の受諾を尋ねてくる。
        // 答えるまで先へ進まないので、こちらで答える（利用者の判断）。
        //
        // 起動引数のほうも見るのは、**自己修復の修復セッションが同じモードを
        // `spawn_with_args` 経由で渡している**ため（設計§17）。無人で走らせる機能なので、
        // ここで答えられないと確認の画面で永久に止まる
        let wants_bypass = initial_mode.as_ref().map(PermissionMode::as_str)
            == Some("bypassPermissions")
            || extra_args.iter().any(|arg| arg == "bypassPermissions");
        if wants_bypass {
            tokio::spawn(answer_bypass_notice(Arc::clone(&session)));
        }

        self.broadcast_meta(&session);
        Ok(session)
    }

    /// セッションを終了させる。カードは Ended 表示で残る（設計§6）。
    ///
    /// **進んでいる起こし直しも取り下げる**（実装レビュー第3回 Astra 2）。終了済みの実体が
    /// 残るカードを起こし直している間（確かめは最大 65 秒）に終了を頼むと、以前は古い実体
    /// だけを止め、確かめが済んだ後に新しいプロセスを起こしていた。**外したときと違い、
    /// 外した印は残さない**——後から起こし直せる。
    ///
    /// 実体が無くても、取り下げた起こし直しがあれば断らない。起こしている最中は古い実体を
    /// 畳み終え、新しい実体がまだ表に無いので、実体だけを見ると止めたのに見つからないと言う。
    ///
    /// # 頼み1回につき、答えを必ず1つ配る（実装レビュー第5回 Astra 2）
    ///
    /// 終了を待つ CLI は、接続直後の写しで満ちてはいけない（確かめ待ちのカードも写しは `Ended`
    /// なので、取り下げを待たずに成功していた）。写しの後に何が来れば済んだと言えるかを、ここが
    /// 決める。
    ///
    /// | この PC で | 答え |
    /// |---|---|
    /// | 起こし直しを取り下げた | 起こし直しが返す取り下げの断り（`withdrawn: kill`） |
    /// | 生きた実体を止めた | プロセスが落ちて届く `Ended` |
    /// | 既に終わっていた実体 | **いまの姿を配り直す**（止めるものが無く、`Ended` が届かないため） |
    /// | 何も無い | 見つからないという断り |
    ///
    /// 取り下げた場合は配り直さない。配り直すと、取り下げを確かめる前に CLI が満ちる。
    ///
    /// 上の表は**番号の無い頼み**（画面・古い CLI）の答え方で、いまも残してある。番号付きの
    /// 頼みは [`SessionManager::kill_answering`] が受ける。
    ///
    /// **起こし終えた札が残っていても、実体の話として扱う**（実装レビュー第6回 Astra 2）。以前は
    /// 札が在るだけで取り下げたことにして配り直さなかったので、立ち上がりきる前に終わった実体への
    /// 終了には何も届かなかった（[`SessionManager::halt`]）。
    pub fn kill(&self, card_id: CardId) -> Result<(), SessionError> {
        self.note_memory_before_stop(card_id, crate::memory_watch::Event::SessionSleep);
        match self.halt(card_id, WithdrawReason::Kill, None) {
            Halted::Withdrew => Ok(()),
            Halted::Stopped(session) => {
                if matches!(session.status(), SessionStatus::Ended { .. }) {
                    self.broadcast_meta(&session);
                }
                Ok(())
            }
            Halted::Nothing => Err(SessionError::NotFound(card_id)),
        }
    }

    /// 番号付きの終了の頼み（寝ているカードばかりなのに、メモリ不足でセッションを起こせない
    /// 実装レビュー第6回 Astra 1・2）。止め方は [`SessionManager::kill`] と同じで、**何をしたかを
    /// 番号付きで必ず1回答える**（[`EventSink::kill_answered`]）。待つ側は番号でしか満ちないので、
    /// 写しの重複や他の頼みの断りを取り違えない。
    ///
    /// | この PC で | 答え（[`KillOutcome`]） | いつ |
    /// |---|---|---|
    /// | 確かめ・席を待っている起こし直しを取り下げた | `Withdrew` | その場で |
    /// | 起こしている最中の起こし直しを取り下げた | 畳んだ古い実体・作った実体のどちらかを止めていれば `Stopped`／どちらも無い（終わっていた）なら `Withdrew` | 起こす側が作り終え、**止めた実体が全部終わった後**（実装レビュー第8回 Astra 2。[`KillJoint`]） |
    /// | 生きた実体を止めた（起こし終えた札が残っていても） | `Stopped` | プロセスが終わった後 |
    /// | 実体は既に終わっていた（同上） | `AlreadyEnded` | その場で |
    /// | 何も無い | `Nothing` | その場で |
    ///
    /// **何も無かったことも答えで返る**——成功か失敗かは、サーバがカードの記録と合わせて決める。
    /// 断るのは、答えを待たせる頼みが多すぎるときだけ（下記）。番号の無い頼みの答え（取り下げの断り・`Ended`・配り直し・見つからない）は
    /// 出さない：番号を持つ待ち手はそれを読まず、画面は状態の変化で足りる。
    ///
    /// # 同じ番号は重ねず、待たせる数に上限がある（実装レビュー第11回 Astra 1）
    ///
    /// 答えを待っている頼みはカードごとに番号で控える（`pending_kills`）。
    ///
    /// - **同じ番号がまだ答えを待っている**（送り直し）：止める操作だけをもう一度行い、待ち手は
    ///   足さない。答えは先の頼みが1回だけ返す
    /// - **待っている頼みが上限（[`KILL_WAITERS_KEPT`]）に達している**：止める操作はもう一度行い、
    ///   この番号には断り（[`TOO_MANY_KILL_REQUESTS`]）を返す。止めないと、先の待ち手が終わりの
    ///   来ない実体に掛かったままのとき、番号付きの頼みではもう止められなくなる
    pub fn kill_answering(&self, card_id: CardId, op: OpId) {
        enum 受付 {
            受けた,
            送り直し,
            多すぎる,
        }
        let 受付 = {
            let mut pending = self.pending_kills.lock().expect("ロックが壊れていない");
            let ops = pending.entry(card_id).or_default();
            if ops.contains(&op) {
                受付::送り直し
            } else if ops.len() >= KILL_WAITERS_KEPT {
                受付::多すぎる
            } else {
                ops.insert(op);
                受付::受けた
            }
        };
        match 受付 {
            受付::受けた => {
                self.note_memory_before_stop(card_id, crate::memory_watch::Event::SessionSleep);
                self.halt(card_id, WithdrawReason::Kill, Some(op));
            }
            受付::送り直し => {
                self.halt(card_id, WithdrawReason::Kill, None);
            }
            受付::多すぎる => {
                tracing::warn!(
                    %card_id,
                    %op,
                    "答えを待っている終了の頼みが多すぎるので、この頼みは止める操作だけ行って断ります"
                );
                self.halt(card_id, WithdrawReason::Kill, None);
                self.broadcast(ServerMessage::Error {
                    card_id: Some(card_id),
                    message: TOO_MANY_KILL_REQUESTS.to_string(),
                    kind: ErrorKind::Kill,
                    busy: None,
                    withdrawn: None,
                    ops: vec![op],
                });
            }
        }
    }

    /// 答えを待っている終了の頼みの数（**テスト専用**。実装レビュー第11回 Astra 1）。
    /// `(控えた番号, 表の実体に預けた待ち手, 起こしている最中の札に預けた番号)`。
    #[doc(hidden)]
    pub fn 終了の待ち手の数(&self, card_id: CardId) -> (usize, usize, usize) {
        let 控え = self
            .pending_kills
            .lock()
            .expect("ロックが壊れていない")
            .get(&card_id)
            .map_or(0, HashSet::len);
        let 実体 = self.get(card_id).map_or(0, |session| {
            session
                .end_waiters
                .lock()
                .expect("ロックが壊れていない")
                .joints
                .len()
        });
        let 札 = self
            .reviving
            .lock()
            .expect("ロックが壊れていない")
            .tickets
            .get(&card_id)
            .map_or(0, |ticket| {
                ticket
                    .state
                    .lock()
                    .expect("ロックが壊れていない")
                    .kill_ops
                    .len()
            });
        (控え, 実体, 札)
    }

    /// 記録の側から一覧から外し始めたカードを、この PC で止める（実装レビュー第3回 Astra 1）。
    /// **記録を外す前に**届く。止め方は終了（[`SessionManager::kill`]）と同じで、外した印は
    /// 残さない。何も無くても断らない（サーバはこの PC が持っているかを知らずに送る）。
    ///
    /// 印を立てるのは、記録を外せた後に届く [`SessionManager::forget`] の仕事である。ここで
    /// 立てると、記録を外せなかったとき一覧に残ったカードを二度と起こせなくなる。
    pub fn stop_for_removal(&self, card_id: CardId) -> bool {
        self.note_memory_before_stop(card_id, crate::memory_watch::Event::SessionKill);
        !matches!(
            self.halt(card_id, WithdrawReason::Removing, None),
            Halted::Nothing
        )
    }

    /// 進んでいる起こし直しを取り下げ、実体があれば止める。**印は残さない。** 何を止めたかを
    /// 返す（[`Halted`]）。`op` があれば、その答えを出す（[`SessionManager::kill`] の表）。
    ///
    /// 札を下ろしてから実体を止める。逆にすると、止めた直後に確かめを終えた起こし直しが
    /// 新しい実体を作る。
    ///
    /// # 起こし終えた札は、取り下げの相手ではない（実装レビュー第6回 Astra 2）
    ///
    /// 札は起こし終えた後も、立ち上がりきるまで（見張りが下ろすまで）表に残る。以前は札が在る
    /// だけで取り下げたことにしていたので、その間に実体が終わっていると、取り下げの断りも
    /// 配り直しも来ず、終了を待つ CLI は時間切れになった。**段で分ける**：取り下げになるのは
    /// 確かめ・席を待っている間と起こしている最中だけで、起こし終えていれば実体の話として扱う。
    fn halt(&self, card_id: CardId, reason: WithdrawReason, op: Option<OpId>) -> Halted {
        let ticket = self
            .reviving
            .lock()
            .expect("ロックが壊れていない")
            .tickets
            .get(&card_id)
            .cloned();
        // 下ろすのは表のロックを離してから（[`SessionManager::retire`] と同じ）
        let stage = ticket.as_ref().map(|ticket| ticket.withdraw(reason, op));
        let what = match reason {
            WithdrawReason::Kill => "終了を頼まれたので",
            _ => "一覧から外し始めたので",
        };
        match stage {
            Some(ReviveStage::Waiting) => {
                tracing::info!(%card_id, "{what}、進んでいた起こし直しを取り下げます");
            }
            Some(ReviveStage::Spawning) => tracing::info!(
                %card_id,
                "起こしている最中に{what}、起こし終えたところで止めさせます"
            ),
            Some(ReviveStage::Spawned) | None => {}
        }
        let session = self.get(card_id);
        match stage {
            // **起こしている最中。** 答えは札へ預けた（`withdraw`）——作り終えた起こす側が、古い実体と
            // 作った実体の両方を数えて答える（実装レビュー第8回 Astra 2）。ここでは数えない：
            // 表に居る実体は古いものか作りたてで、どちらも起こす側の手元にある。ここでも数えると、
            // 起こす側が出揃えた後に預ける道ができる。止めるのはどちらでもよい
            Some(ReviveStage::Spawning) => {
                if let Some(session) = &session {
                    session.kill();
                }
                Halted::Withdrew
            }
            // **確かめ・席を待っている。** 起こす側は作る前に札を見るので、もう実体は作られない。
            // 表に残る古い実体が生きていれば、それが止まるのを見届けてから答える
            Some(ReviveStage::Waiting) => {
                let joint = op.map(|op| KillJoint::new(card_id, op));
                if let Some(session) = &session {
                    if let Some(joint) = &joint {
                        joint.attach(&session.end_waiters);
                    }
                    session.kill();
                }
                self.stop_folded(card_id, joint.as_ref());
                if let Some(joint) = joint {
                    joint.seal(self, KillOutcome::Withdrew);
                }
                Halted::Withdrew
            }
            // 起こし終えている、または札が無い。**実体の話**
            Some(ReviveStage::Spawned) | None => match session {
                // **畳んだが終わりを見届けていない古い実体も待つ**（実装レビュー第12回 Astra 1）。
                // 起こし直しを作り終えた後や札が下りた後でも、古いプロセスはまだ終わっていない
                // ことがある
                Some(session) => {
                    let joint = op.map(|op| KillJoint::new(card_id, op));
                    if let Some(joint) = &joint {
                        joint.attach(&session.end_waiters);
                    }
                    session.kill();
                    self.stop_folded(card_id, joint.as_ref());
                    if let Some(joint) = joint {
                        joint.seal(self, KillOutcome::AlreadyEnded);
                    }
                    Halted::Stopped(session)
                }
                None => {
                    let joint = op.map(|op| KillJoint::new(card_id, op));
                    self.stop_folded(card_id, joint.as_ref());
                    if let Some(joint) = joint {
                        joint.seal(self, KillOutcome::Nothing);
                    }
                    // 起こし終えた札だけが残り、実体が無い（作るのに失敗した・畳まれた）。
                    // 番号の無い頼みには、以前どおり断らない（起こす側が断りを配る）
                    if stage.is_some() {
                        Halted::Withdrew
                    } else {
                        Halted::Nothing
                    }
                }
            },
        }
    }

    /// 終了の頼みに答える（[`SessionManager::kill`] の表）。番号1つにつき1回だけ呼ぶ。
    ///
    /// **答えたら控えから外す**（実装レビュー第11回 Astra 1。[`SessionManager::kill_answering`]）。
    /// 番号付きの終了の答えは全部ここを通る。
    fn answer_kill(&self, card_id: CardId, op: OpId, outcome: KillOutcome) {
        {
            let mut pending = self.pending_kills.lock().expect("ロックが壊れていない");
            if let Some(ops) = pending.get_mut(&card_id) {
                ops.remove(&op);
                if ops.is_empty() {
                    pending.remove(&card_id);
                }
            }
        }
        tracing::info!(%card_id, %op, ?outcome, "終了の頼みに答えます");
        let answer = crate::events::KillAnswered {
            card_id,
            op,
            outcome,
        };
        let _ = self.kill_answers.send(answer);
        self.events.kill_answered(answer);
    }

    /// 起こし直しの頼み（番号付き）が実体を作り終えたことを答える（[`SessionManager::revive`]）。
    fn answer_revive(&self, card_id: CardId, op: OpId) {
        tracing::info!(%card_id, %op, "起こし直しの頼みに、起こせたと答えます");
        let answer = crate::events::ReviveAnswered { card_id, op };
        let _ = self.revive_answers.send(answer);
        self.events.revive_answered(answer);
    }

    /// 起こし直しの頼みへの成功の答えを、同じプロセスの中で見る（いまはテストだけが使う）。
    pub fn subscribe_revive_answers(&self) -> broadcast::Receiver<crate::events::ReviveAnswered> {
        self.revive_answers.subscribe()
    }

    /// 終了の頼みへの答えを、同じプロセスの中で見る（いまはテストだけが使う）。
    ///
    /// 報告先（[`EventSink`]）は答えをサーバへ運ぶだけで、手元の購読口を持たない。
    pub fn subscribe_kill_answers(&self) -> broadcast::Receiver<crate::events::KillAnswered> {
        self.kill_answers.subscribe()
    }

    /// 実体を畳む。**カードが消えたことは配らない。**
    ///
    /// [`SessionManager::archive`] と [`SessionManager::revive`] が共有する本体で、
    /// 両者の違いは配信を伴うかどうかだけである（接続断のカードを復旧ボタンで戻す 設計§7-1）。
    /// **2箇所に書いてはいけない**——片方だけ直すと「画面からは畳めるのに復旧では
    /// 畳めない」が起きる。
    ///
    /// # 起こし直す前に必ず通す
    ///
    /// 同じ CardId で作り直すとき、これを飛ばすと2つの壊れ方が同時に起きる。
    ///
    /// 1. **古い claude が孤児になる。** `sessions` への登録は `insert` なので古い
    ///    `Arc<Session>` は表から消えるが、`coalesce_loop` が同じ `Arc` を握ったままで
    ///    参照数が 0 にならず、[`PtyProcess`] の `Drop`（＝`kill`）が走らない。表から
    ///    引けないので `kill` も `archive` も届かず、**画面から止める手段が無くなる**
    /// 2. **古いトークンが新しいカードを塗り替える。** [`SessionManager::resolve_token`]
    ///    は token → card_id → `get()` なので、古い合言葉が**新しい**セッションを引く。
    ///    古い claude のフックと `statusLine` が、復旧したカードの状態とモデルを
    ///    書き換えることになる（症状は「復旧したのに、たまに前の状態に戻る」）
    ///
    /// さらに、フック設定の置き場所は `<一時領域>/agentdashboard/<card_id>/` で
    /// **カードIDが鍵**である（[`hooks_settings::write`]）。畳むほうが後になると、
    /// [`hooks_settings::cleanup`] が**書いたばかりの settings をディレクトリごと消す**。
    ///
    /// # 居なければ何もしない
    ///
    /// PC が起き直して記録を失った場合はこちらが普通である（サーバの記録にはカードが
    /// 残っているが、この PC の表には無い）。`None` を返して終わる。
    fn fold(&self, card_id: CardId) -> Option<Arc<Session>> {
        let session = self
            .sessions
            .lock()
            .expect("ロックが壊れていない")
            .remove(&card_id)?;

        self.tokens
            .lock()
            .expect("ロックが壊れていない")
            .remove(session.token());

        // 画面の配信も畳む。カードが消えたあとに1枚でも出ると、サーバ側では
        // 「居ないカードのフレーム」になって捨てられるだけの無駄になる
        if let Some(screen) = session.screen() {
            screen.unsubscribe();
        }
        // 先に止めないと、読み取りスレッド → 合流タスクが Arc を握ったままになり
        // セッションが解放されない（合流タスクは待ち行列が閉じたときに終わる）
        session.kill();
        hooks_settings::cleanup(&session.settings);
        self.stop_watching_transcript(card_id);
        // **終わりを見届けるまで控える**（実装レビュー第12回 Astra 1）。止めたプロセスが終わるのは
        // 後になる。その間に届いた番号付きの終了は、これの終わりも待つ（[`SessionManager::stop_folded`]）
        if !session
            .end_waiters
            .lock()
            .expect("ロックが壊れていない")
            .ended
        {
            let mut folded = self.folded.lock().expect("ロックが壊れていない");
            let entries = folded.entry(card_id).or_default();
            entries.retain(|entry| !entry.waiters.lock().expect("ロックが壊れていない").ended);
            entries.push(FoldedSession {
                session: Arc::downgrade(&session),
                waiters: Arc::clone(&session.end_waiters),
            });
        }
        Some(session)
    }

    /// 畳んだが終わりをまだ見届けていない実体を、もう一度止める。`joint` があれば、その終わりも
    /// 待たせる（実装レビュー第12回 Astra 1）。
    ///
    /// 起こし直しは古い実体を畳んでから新しい実体を作るので、作り終えた後（`Spawned`）や札が
    /// 下りた後に届いた終了は、表に居る新しい実体しか見えない。以前はそれだけを待ち、新しい実体が
    /// 先に終わると、古いプロセスの終わりを見届けないまま「止めた」と答えていた。
    ///
    /// 待たせた実体があれば `true`。
    fn stop_folded(&self, card_id: CardId, joint: Option<&Arc<KillJoint>>) -> bool {
        let mut folded = self.folded.lock().expect("ロックが壊れていない");
        let Some(entries) = folded.get_mut(&card_id) else {
            return false;
        };
        let mut 待たせた = false;
        entries.retain(|entry| {
            let 生きている = match joint {
                Some(joint) => joint.attach(&entry.waiters),
                None => !entry.waiters.lock().expect("ロックが壊れていない").ended,
            };
            if 生きている && let Some(session) = entry.session.upgrade() {
                session.kill();
            }
            待たせた |= 生きている && joint.is_some();
            生きている
        });
        if entries.is_empty() {
            folded.remove(&card_id);
        }
        待たせた
    }

    /// 終わりを見届けた実体を、畳んだ実体の控えから外す（終わりを見届けた見張りが呼ぶ）。
    fn forget_folded(&self, card_id: CardId, waiters: &Arc<Mutex<EndWaiters>>) {
        let mut folded = self.folded.lock().expect("ロックが壊れていない");
        if let Some(entries) = folded.get_mut(&card_id) {
            entries.retain(|entry| !Arc::ptr_eq(&entry.waiters, waiters));
            if entries.is_empty() {
                folded.remove(&card_id);
            }
        }
    }

    /// 畳んだが終わりをまだ見届けていない実体の数（**テスト専用**。実装レビュー第12回 Astra 1）。
    #[doc(hidden)]
    pub fn 畳んだ実体の数(&self, card_id: CardId) -> usize {
        self.folded
            .lock()
            .expect("ロックが壊れていない")
            .get(&card_id)
            .map_or(0, Vec::len)
    }

    /// カードを一覧から消す。生きていれば先に終了させる。
    pub fn archive(&self, card_id: CardId) -> Result<(), SessionError> {
        /*
          **添付も一緒に畳む**（`入力欄の状態を端末をまたいで保つ` 段1）。外したカードの
          履歴はもう読めないので、添付だけ残しても誰も取り戻せない。

          **`fold` の中へ入れてはいけない。** あちらは起こし直し（復旧）と本体を
          共有しているので、入れると**復旧のたびに添付が消える**。

          **`fold` より前に置く。** `fold` は表に居ないカードで `None` を返して抜ける
          ——PC が起き直して記録を失った場合がこれで、そのとき添付だけが残る。
          畳む先が無ければ黙って何もしないので、前に置いて損をしない。
        */
        crate::attachments::forget(&self.config().resolved_state_dir(), card_id);
        // **進んでいる起こし直しも取り下げる**（実装レビュー Astra 1）。畳むだけだと、
        // 確かめを待っている起こし直しが後から実体を作り、誰にも見えないまま残る。
        // 畳むより先に下ろす——後にすると、畳んだ直後に起きた実体を取り逃がす
        //
        // **外せたときだけ外した印を残す**（実装レビュー第2回 Astra 1）。札も実体も無ければ
        // 断り、記録は一覧に残る。そこで印を立てると、残ったカードを二度と起こせなくなる
        let Some(withdrew) = self.retire(card_id, Retire::IfPresent) else {
            return Err(SessionError::NotFound(card_id));
        };
        // **畳む前に測る**（設計§25。実装レビュー Fable 1）。生きた claude を抱えたカードを外す
        // 本番の道はここ（画面・`session rm`）。`fold` の中へは入れない——起こし直しも `fold` を
        // 通るので、起こし直しの畳みまで「外した」と数えてしまう
        self.note_memory_before_stop(card_id, crate::memory_watch::Event::SessionKill);
        self.fold_unless_spawning(card_id, withdrew);
        // **配るのはこちらだけ。** 復旧は同じ本体を通るが、ここを配ると
        // 起こし直すつもりのカードが画面から消えてしまう（設計§7-1）
        self.events.emit(ServerMessage::SessionRemoved { card_id });
        Ok(())
    }

    /// 起こし直しの権利を1つ取る（接続断のカードを復旧ボタンで戻す 設計§8-2）。
    ///
    /// **同期であることが要点。** 呼び出し側（`link.rs` の `apply_command`）は接続ループの
    /// `select!` の中から同期で呼ばれるので、ここで待つと他のカードへの指示も履歴の
    /// 送り出しも止まり、無通信が続くとサーバから切られる。**印だけを立てて、待つのは
    /// 切り離した先**（[`SessionManager::revive`]）でやる。
    ///
    /// 印を立てるのを切り離した後にすると、**切り離した2つが同時に印を見て両方通る**
    /// （設計§8-3）。順序を守るために、こちらを同期の `fn` にしてある。
    ///
    /// 既に起こし直している最中なら `None`。**待ち行列に並ばせない**——同じカードが
    /// 2つ並ぶと、席が空いたときに両方とも通る（設計§8-1）。
    ///
    /// **一覧から外したカードでも `None` にはしない**（実装レビュー第2回 Astra 1）。`None` は
    /// 「先に起こしている側が居る＝待てば起きる」の意味で配られる（`busy: Some(true)`）。
    /// 外したカードには**下ろした札**を渡し、[`SessionManager::revive`] が冒頭で終わった
    /// 断りを返す——ローカルとセルフホストで同じ道から断りが出る。
    ///
    /// **外した印は、表に札が居るかより先に見る。** 外す前の起こし直しの札は立ち上がりきるまで
    /// 表に残るので、後に見ると、その間に届いた頼みが競合に化ける。下ろした札は表に入れない
    /// （表の行は、その行の札を持つ者だけが消す。[`ReviveInFlight`] の `Drop`）。
    ///
    /// # 頼みの番号（実装レビュー第6回 Astra 3）
    ///
    /// `op` は頼んだ側の番号で、欠けていればここで振る（受け付けた時点で決まる）。競合で断る
    /// ときは、**先に進んでいる札へ番号を束ねてから** `None` を返す——先の起こし直しの結果が、
    /// 断りでも成功でもこの番号にも答える（[`TicketState::ops`]。成功は実装レビュー第11回 Astra 2）。
    ///
    /// 競合を「束ねた」と「束が満ちていた」で分けて知りたい頼み手は
    /// [`SessionManager::begin_revive_or_refuse`] を使う。
    pub fn begin_revive(
        self: &Arc<Self>,
        card_id: CardId,
        op: Option<OpId>,
    ) -> Option<ReviveInFlight> {
        self.begin_revive_or_refuse(card_id, op).ok()
    }

    /// [`SessionManager::begin_revive`] と同じ。競合で断るとき、理由を返す（実装レビュー第10回
    /// Astra 2）。
    ///
    /// # 束に上限を設け、重ねて束ねない
    ///
    /// 以前は競合で断った頼みの番号を全部束ね、**頼んだ側が番号を振っていなくても**ここで振った
    /// 番号を束ねていた（画面は番号を振らない）。自動の試し直しや押し直しが続くと束が際限なく
    /// 育ち、先の起こし直しが断られたときの断り1件がその束を丸ごと運んだ。いまは：
    ///
    /// - 束ねるのは**頼んだ側が振った番号だけ**（ここで振った番号は誰も待っていない）
    /// - 同じ番号は1回だけ
    /// - 上限（[`REVIVE_OPS_KEPT`]）に達したら束ねず [`ReviveContention::Overflow`]
    /// - 先の札が既に実体を作り終えていたら、束ねずにその場で成功を答える（実装レビュー第11回
    ///   Astra 2。先の起こし直しはもう答え終えている）
    pub fn begin_revive_or_refuse(
        self: &Arc<Self>,
        card_id: CardId,
        op: Option<OpId>,
    ) -> Result<ReviveInFlight, ReviveContention> {
        let given = op;
        let op = op.unwrap_or_else(OpId::new);
        let unnumbered = given.is_none().then_some(op);
        let mut reviving = self.reviving.lock().expect("ロックが壊れていない");
        if reviving.removed.contains(&card_id) {
            let ticket = ReviveTicket::default();
            {
                let mut state = ticket.state.lock().expect("ロックが壊れていない");
                state.withdrawn = Some(WithdrawReason::Remove);
                state.ops.push(op);
                state.unnumbered = unnumbered;
            }
            return Ok(ReviveInFlight {
                manager: Arc::clone(self),
                card_id,
                ticket: Arc::new(ticket),
                reply: given,
            });
        }
        let slot = match reviving.tickets.entry(card_id) {
            std::collections::hash_map::Entry::Vacant(slot) => slot,
            std::collections::hash_map::Entry::Occupied(ahead) => {
                // **表のロックの中で束ねる。** 札が表に居る間しか束ねないので、外れた後
                // （断りの番号を読み始めた後）に束ねて落とすことはない
                let Some(given) = given else {
                    return Err(ReviveContention::Busy);
                };
                let 済んでいた = {
                    let mut state = ahead.get().state.lock().expect("ロックが壊れていない");
                    if state.succeeded {
                        true
                    } else {
                        if state.ops.contains(&given) {
                            return Err(ReviveContention::Busy);
                        }
                        if state.ops.len() >= REVIVE_OPS_KEPT {
                            return Err(ReviveContention::Overflow);
                        }
                        state.ops.push(given);
                        false
                    }
                };
                drop(reviving);
                // **先の起こし直しがもう実体を作り終えていたら、その場で成功を答える**（実装
                // レビュー第11回 Astra 2）。束ねても、先の起こし直しはもう答え終えている
                if 済んでいた {
                    self.answer_revive(card_id, given);
                }
                return Err(ReviveContention::Busy);
            }
        };
        let ticket = ReviveTicket::default();
        {
            let mut state = ticket.state.lock().expect("ロックが壊れていない");
            state.ops.push(op);
            state.unnumbered = unnumbered;
        }
        let ticket = Arc::clone(slot.insert(Arc::new(ticket)));
        Ok(ReviveInFlight {
            manager: Arc::clone(self),
            card_id,
            ticket,
            reply: given,
        })
    }

    /// カードを一覧から外したことを、起こし直しの側へ伝える（実装レビュー Astra 1・第2回
    /// Astra 1）。外した印を残し、進んでいる起こし直しがあれば札を下ろす。**待たない。**
    ///
    /// 返り値は「外せたか」。外せたなら、下ろした札の段（札が無ければ `None`）を包んで返す。
    /// [`Retire::IfPresent`] で札も実体も無ければ外せていない（`None`）——印も残さない。
    ///
    /// **印を立てるのと、札・実体の有無を見るのは、表のロックの中で一度に行う。** 分けると、
    /// その間に受け付けた起こし直しが印にも札にも引っかからずに起きる。実体の表
    /// （`sessions`）を内側で取るのは、ここだけが両方を握る場所だから（逆の順に握る道は無い）。
    fn retire(&self, card_id: CardId, when: Retire) -> Option<Option<ReviveStage>> {
        let ticket = {
            let mut reviving = self.reviving.lock().expect("ロックが壊れていない");
            let ticket = reviving.tickets.get(&card_id).cloned();
            let present = ticket.is_some()
                || self
                    .sessions
                    .lock()
                    .expect("ロックが壊れていない")
                    .contains_key(&card_id);
            if when == Retire::IfPresent && !present {
                return None;
            }
            reviving.mark_removed(card_id);
            ticket
        };
        let Some(ticket) = ticket else {
            return Some(None);
        };
        // 下ろすのは表のロックを離してから（札のロックは短いが、入れ子にしない）
        let stage = ticket.withdraw(WithdrawReason::Remove, None);
        // **段で言い分ける**（実装レビュー第2回 Fable 3）。止まったかどうかの本人の言い分は、
        // 起こす側の `revive_withdrawn`（段付き）が残す
        match stage {
            ReviveStage::Waiting => tracing::info!(
                %card_id,
                "一覧から外されたので、進んでいた起こし直しを取り下げます"
            ),
            ReviveStage::Spawning => tracing::info!(
                %card_id,
                "起こしている最中に一覧から外されたので、起こし終えたところで畳ませます"
            ),
            ReviveStage::Spawned => tracing::info!(
                %card_id,
                "起こし直しは済んでいたので、起こした実体を畳んで片付けます"
            ),
        }
        Some(Some(stage))
    }

    /// 外したカードの実体を畳む。**起こしている最中なら畳まない**——作り終えた直後に起こす側が
    /// 畳む（[`ReviveTicket`]）。ここで畳むと、作りかけの実体を表に入る前に取り逃がし、
    /// 誰も畳まないまま残る。
    fn fold_unless_spawning(&self, card_id: CardId, stage: Option<ReviveStage>) -> bool {
        if stage == Some(ReviveStage::Spawning) {
            return false;
        }
        self.fold(card_id).is_some()
    }

    /// 一覧から外されたカードを、この PC からも片付ける（実装レビュー Astra 1）。
    ///
    /// サーバが**記録の側だけで**外したとき（サーバから見て実体が無いカード）に届く。
    /// 起こし直しが進んでいれば取り下げ、実体があれば畳む。**何も無ければ何もしない**
    /// ——[`SessionManager::archive`] と違って断らない。サーバは「この PC が持っているか」を
    /// 知らないまま送ってくるので、無いのは普通のことである。
    ///
    /// 実体まで畳むのは、**サーバから見えない実体がありうる**ため。起こし直しが起こした
    /// 直後、最初の報告がサーバへ届くまでの間は、サーバからは「無い」に見える。そこで
    /// 外されると、記録は外れているのに実体は動き続け、報告は捨てられて画面に出ない。
    ///
    /// `SessionRemoved` は配らない。記録はサーバが既に外している。
    ///
    /// **何も無くても外した印は残す**（実装レビュー第2回 Astra 1）。サーバは起こし直しの
    /// 材料を引いた後にこれを送ることがあり、そのとき頼みはまだ届いていない。
    pub fn forget(&self, card_id: CardId) -> bool {
        let withdrew = self.retire(card_id, Retire::Always).flatten();
        crate::attachments::forget(&self.config().resolved_state_dir(), card_id);
        // 畳む前に測る（[`SessionManager::archive`] と同じ）
        self.note_memory_before_stop(card_id, crate::memory_watch::Event::SessionKill);
        let folded = self.fold_unless_spawning(card_id, withdrew);
        withdrew.is_some() || folded
    }

    /// 印を立てずに実体だけを畳む（**テスト専用**）。PC が起き直して実体を失った形を作る。
    ///
    /// [`SessionManager::forget`] は外した印を残すので、その後の起こし直しは断られる。
    #[doc(hidden)]
    pub fn 実体だけを畳む(&self, card_id: CardId) -> bool {
        self.fold(card_id).is_some()
    }

    /// 抜け殻のカードを、元の CLI セッションで起こし直す（設計§7・§8）。
    ///
    /// `in_flight` を引数で受けるのは、**印が既に立っていることを型で示す**ため。
    /// [`SessionManager::begin_revive`] を通らずにここへ来る道を作れない。
    ///
    /// # 席は「立ち上がりきる」まで持つ
    ///
    /// 擬似ターミナルを起こす処理は一瞬で返る（プロセスを産むだけ）ので、そこで席を
    /// 返すと上限が事実上効かない——1本あたり 1190MB を食うのは、そのあと CLI が
    /// 立ち上がっていく区間である。**カードが [`SessionStatus::Starting`] を抜けるまで**
    /// ＝最初のフックが届くまでを1本と数える（設計§8-5）。
    ///
    /// 天井（[`REVIVE_SETTLE`]）を置くのは、フックが1件も来ないセッションが席を
    /// 占め続けるのを防ぐため。落ちた場合も `Ended` になって `Starting` を抜けるので、
    /// そちらは天井を待たない。
    pub async fn revive(
        self: &Arc<Self>,
        in_flight: ReviveInFlight,
        cwd: &str,
        mode: Option<PermissionMode>,
        claude_session_id: ClaudeSessionId,
    ) -> Result<Arc<Session>, SessionError> {
        let card_id = in_flight.card_id;
        let ticket = Arc::clone(&in_flight.ticket);
        let reply = in_flight.reply;
        // **一覧から外したカードへの頼みは、何も始めずに断る**（実装レビュー第2回 Astra 1）。
        // 外した知らせが頼みより先に届いた場合がこれで、札は下ろされた状態で渡ってくる。
        // 下の席待ちの `select!` に任せると、席が空いているときは席の腕が選ばれうる
        // （準備のできた腕は無作為に選ばれる）。外側の取得より前に見るのは、外したカードの
        // ために `powershell.exe` を起こさないため
        if let Some(reason) = ticket.withdrawn_reason() {
            return Err(withdrawn(card_id, reason, "受け付けた時点"));
        }
        // **受付の時点で外側を取りに行かせる**（寝ているカードばかりなのに、メモリ不足で
        // セッションを起こせない 設計§2-6）。取得と席待ちが重なるので、席が空くころには
        // 答えが出ていることが多い。待たない
        let 物差し = self.memory_gauge();
        // 見積もり 0（歯止めを外す設定）では外側を使わないので、取りに行かせない
        if 物差し.estimate_mb() != 0 {
            let required_after = self
                .budget
                .lock()
                .expect("ロックが壊れていない")
                .required_after;
            物差し.host_free().prefetch(required_after);
        }
        // 席が空くまで待つ。**ここは切り離されたタスクの中**なので、待っても他の指示は
        // 止まらない（設計§8-3）。**待っている間に外されたら、席を取らずにやめる**
        let seat = tokio::select! {
            seat = Arc::clone(&self.revive_slots).acquire_owned() => {
                seat.expect("席の口を閉じていない")
            }
            reason = ticket.withdrawn() => {
                return Err(withdrawn(card_id, reason, "席を待っている間"));
            }
        };

        // **床は席を取った直後に見る**（設計§18-3）。順序はコンパイラが見張っている
        // ——`reserve_memory` は席を引数に取るので、前へ動かすと通らない。
        //
        // 畳むより先に見るのは、**畳んでから断ると、そのカードの実体だけを失う**ため。
        //
        // 通ったら1枚ぶん予約が返る。**この先で失敗したら、そこで落ちて枠が返る**
        // （RAII。60秒ぶん多く見積もったまま残さない）
        //
        // **確かめを待っている間に外されたら、待ち終わるのを待たずにやめる**（実装レビュー
        // Astra 1）。席を握ったまま最大 65 秒待つと、ほかのカードの起こし直しまで止まる。
        // 確かめの途中で手放しても、予約はまだ取っていない（取るのは確かめた後の同期の段）
        //
        // **判定の断りを返す前に、下ろされていないかを見る**（実装レビュー第5回 Astra 3）。
        // 判定の失敗と取り下げが同時に用意できると `select!` は判定の腕を選びうる。そのまま
        // 断ると、終了で止めたのに「メモリ不足」で終わり、終了の待ちは取り下げを受け取れない
        let reservation = tokio::select! {
            judged = self.judge_memory(card_id, &seat, &物差し) => match judged {
                Ok(reservation) => reservation,
                Err(refusal) => match ticket.withdrawn_reason() {
                    Some(reason) => {
                        return Err(withdrawn(card_id, reason, "Windows 側の空きを確かめている間"));
                    }
                    None => return Err(refusal),
                },
            },
            reason = ticket.withdrawn() => {
                return Err(withdrawn(card_id, reason, "Windows 側の空きを確かめている間"));
            }
        };

        // **まだ起こしてよいかを見て、起こし始めの印を立てる**（実装レビュー Astra 1・第2回
        // Fable 5）。見るのと印を立てるのは札のロックの中で一度に行う——この後に外されたら、
        // 外す側は畳まずに戻り、作り終えた直後にこちらが畳む（[`ReviveTicket`]）。ロックは
        // 作っている間は握らない。握ると、外す側が実行時のワーカーごと止まって待つ
        {
            let mut state = ticket.state.lock().expect("ロックが壊れていない");
            if let Some(reason) = state.withdrawn {
                return Err(withdrawn(card_id, reason, "確かめた後"));
            }
            state.stage = ReviveStage::Spawning;
        }
        let hook = self
            .before_spawn
            .lock()
            .expect("ロックが壊れていない")
            .clone();
        if let Some(hook) = hook {
            hook();
        }

        // **必ず起こす前に畳む**（設計§7-1）。理由は [`SessionManager::fold`] に書いてある
        //
        // 畳んだ実体は、終わりを見届けるまで控える（実装レビュー第8回 Astra 2・第12回 Astra 1。
        // `fold` の中）。この後に届く終了の頼みは、どの段でもこれの終わりも待つ——畳むのは止める
        // ことでもあり、プロセスが終わるのは後になる
        if self.fold(card_id).is_some() {
            tracing::info!(%card_id, "起こし直す前に、古い実体を畳みました");
        }
        let args = lifecycle::permission_mode_args(mode.as_ref());
        let spawned = self.spawn_as(
            card_id,
            cwd,
            lifecycle::SessionStart::Resume(claude_session_id),
            &args,
            mode,
            // **こちらがどのセッションを指定したかを知っている**ので、先に入れておく
            // （設計§7-3）。フックが1件も届かないまま失敗しても戻す先を失わない
            Some(claude_session_id),
            None,
        );
        // **作り終えた印を立てるのと、作っている間に下ろされたかを見るのは一度に行う。**
        // この後に下ろされたら、片付けるのは下ろした側になる
        //
        // **預かった終了の頼みの番号も一緒に引き取る**（実装レビュー第6回 Astra 1）。印を立てた
        // 後に届いた終了の頼みは札へ預けず、実体を見て自分で答える（[`ReviveTicket::withdraw`]）
        let (作っている間に下ろされた, 終了の頼み) = {
            let mut state = ticket.state.lock().expect("ロックが壊れていない");
            state.stage = ReviveStage::Spawned;
            (state.withdrawn, std::mem::take(&mut state.kill_ops))
        };
        // **止める実体を全部数えてから答える**（実装レビュー第8回 Astra 2）。畳んだ古い実体と
        // 作った実体の両方へ、止める前に預ける。以前は作った実体にだけ預けていたので、作れなければ
        // 古いプロセスの終わりを待たずに「取り下げた」と答え、作れれば新しい実体が先に終わった
        // 時点で答えていた。どちらも終わっていれば（作れなかった・古い実体は既に終わっていた）、
        // 何も止めていないので取り下げたと答える
        for op in 終了の頼み {
            let joint = KillJoint::new(card_id, op);
            // 畳んだ古い実体（いま畳んだもの・それより前に畳んで終わっていないもの）は控えから
            // 引く（実装レビュー第12回 Astra 1）
            self.stop_folded(card_id, Some(&joint));
            if let Ok(session) = &spawned {
                joint.attach(&session.end_waiters);
            }
            joint.seal(self, KillOutcome::Withdrew);
        }
        if let Some(reason) = 作っている間に下ろされた {
            // 下ろした側は片付けずに戻っている。**ここで片付けないと、頼まれていない実体が残る。**
            // 作るのに失敗していれば片付けるものは無く、断りは下ろされたことのほうを返す
            // （作れなかった理由は、もう起こさないと決めた利用者には意味が無い）
            match reason {
                // 外したカードは畳む（報告は記録層に捨てられ、画面に出ないまま残る）
                WithdrawReason::Remove => {
                    if self.fold(card_id).is_some() {
                        tracing::info!(
                            %card_id,
                            "起こしている最中に外されたので、起こした実体を畳みました"
                        );
                    }
                }
                // 終了の頼み・外し始めは**止めるだけ**（実装レビュー第3回）。カードは
                // `Ended` で残り、後から起こし直せる。畳むと、外せなかったときに抜け殻すら
                // 無いカードが一覧に残る
                WithdrawReason::Kill | WithdrawReason::Removing => {
                    if let Ok(session) = &spawned {
                        session.kill();
                        tracing::info!(
                            %card_id,
                            reason = reason.as_str(),
                            "起こしている最中に止めるよう頼まれたので、起こした実体を止めました"
                        );
                    }
                }
            }
            return Err(withdrawn(card_id, reason, "起こしている間"));
        }
        let session = spawned?;
        // **作り終えたら答える**（実装レビュー第6回）。作った実体の姿は `spawn_as` が配り終えて
        // いるので、答えはその後ろに並ぶ。立ち上がりきるのは待たない——以前の CLI も、起動中で
        // 繋がった姿を見た時点で「起こし直しました」と言っていた
        //
        // **束ねた頼みにも答える**（実装レビュー第11回 Astra 2）。競合で束ねた頼みは、この起こし直しの
        // 結果が自分の結果になる。断りは以前から束ね全部へ答えていたが、成功は受け付けた頼みにしか
        // 答えず、束ねた側はカードの状態から推し量るしかなかった。番号を振っていない頼みには答えない。
        // 答え終えた印を同じロックで立てるので、この後に束ねられた頼みはその場で答えを受ける
        let 答える番号: Vec<OpId> = {
            let mut state = ticket.state.lock().expect("ロックが壊れていない");
            state.succeeded = true;
            let unnumbered = state.unnumbered;
            state
                .ops
                .iter()
                .copied()
                .filter(|op| Some(*op) != unnumbered)
                .collect()
        };
        debug_assert!(reply.is_none_or(|op| 答える番号.contains(&op)));
        for op in 答える番号 {
            self.answer_revive(card_id, op);
        }

        // 立ち上がりきるまで席と印を持つ見張りを、**切り離してから**返す。
        //
        // ここで待ってから返すと、頼んだ側（`link.rs` の切り離したタスク）が
        // 立ち上がりきるまで戻ってこない。返り値を待つ相手は居ないので実害は無いが、
        // **「起こせた」と「立ち上がりきった」は別の出来事**なので分けておく。
        //
        // 印も一緒に持つ。席だけ返すと、立ち上がり中のカードへ2回目の頼みが通る。
        //
        // **メモリの予約は、席より長く持つ**（設計§19）。席を返すのは「立ち上がった」
        // 時点だが、メモリが載りきるのはそのあとである。
        tokio::spawn({
            let session = Arc::clone(&session);
            async move {
                let reservation = reservation;
                {
                    // **印は席と同じ寿命。** ここを予約に合わせて延ばすと、立ち上がりきった
                    // カードが「まだ復旧中です」と断られ続ける（設計§8-2 の目的から外れる）
                    let _in_flight = in_flight;
                    let _seat = seat;
                    let deadline = tokio::time::Instant::now() + REVIVE_SETTLE;
                    while session.status() == SessionStatus::Starting {
                        if tokio::time::Instant::now() >= deadline {
                            tracing::warn!(
                                card_id = %session.card_id,
                                "{REVIVE_SETTLE:?} 経ってもフックが届かないので、席を返します"
                            );
                            break;
                        }
                        tokio::time::sleep(REVIVE_STEP).await;
                    }
                }
                // ここで席は返っている。**予約だけを、メモリが載りきるまで持ち続ける。**
                //
                // **終わったセッションは待たない。** 死んだプロセスはメモリを持って
                // いないので、枠を握り続ける理由が無い（起こし直しに失敗して即座に
                // 落ちた場合が、まさにこれに当たる）。
                if reservation.is_some() {
                    let deadline = tokio::time::Instant::now() + REVIVE_MEMORY_SETTLE;
                    while tokio::time::Instant::now() < deadline {
                        if matches!(session.status(), SessionStatus::Ended { .. }) {
                            break;
                        }
                        tokio::time::sleep(REVIVE_STEP).await;
                    }
                }
                drop(reservation);
            }
        });
        Ok(session)
    }

    /// 合言葉からカードを引く（[`crate::hooks`] の受信口が使う）。
    pub fn resolve_token(&self, token: &str) -> Option<Arc<Session>> {
        let card_id = *self
            .tokens
            .lock()
            .expect("ロックが壊れていない")
            .get(token)?;
        self.get(card_id)
    }

    /// フック1件を適用し、変わった分だけを配信する。
    ///
    /// 差分（`status`）で足りるか、カード全体（`session_upsert`）を送り直すかは
    /// [`crate::state::apply`] の戻り値で決まる。フックはツールコールのたびに飛んで
    /// くるので、毎回カード全体を送ると無駄が大きい。
    pub fn handle_hook(&self, session: &Arc<Session>, input: &HookInput) {
        // `SessionEnd` は「会話が終わった」までしか言えない。**死んだプロセスはフックを
        // 出さない**ので、それ以外が1件届いたことが、そのまま「まだ生きている」の証拠になる。
        // 理由の綴りにも、到着順にも依らない
        match input.event {
            state::HookEvent::SessionEnd => session.report_end(input.end_reason()),
            other => {
                session.showed_life.store(true, Ordering::SeqCst);
                session.clear_end_report(other);
            }
        }
        // **持ち主の終わりや同じ呼び出しの道具が動いたことを告げるフックが届いたら、
        // その確認は終わっている。** ターミナルで答えられたことは、このフックか画面でしか
        // 分からない（操作の強化 設計§2-4）
        for request_id in session
            .prompt
            .request_ended_by_hook(input.event, &input.payload)
        {
            self.close_prompt(
                session,
                Some(&request_id),
                prompt::PromptEnd::Hook(input.event.as_str()),
            );
        }
        let (changed, new_transcript) = session.apply_hook(input);
        // JSONL の場所が分かった／変わった時点でパーサへ監視を頼む。resume で別ファイルに
        // なった場合も同じ経路で張り替わる（設計§6）
        if let Some(learned) = new_transcript {
            let TranscriptLearned { path, switched } = learned;
            // **乗り換えなら、張り替える前に捨てる。** ターミナルの中で `/resume` や
            // `/clear` を打つと claude は別の JSONL へ移るが、それまでに積んだ木を
            // 捨てないと**1枚のカードに2つのセッションのノードが積み上がる**
            // （実測：混入 1,963件。利用者からは「隣のカードのログが出る」と見える）。
            //
            // **初回は捨ててはいけない。** 起こし直すと `transcript_path` は `None` へ
            // 戻るので、**最初のフックは必ず「新しい場所」に見える**——ここで捨てると
            // **再起動のたびに全カードの履歴が消える**
            if switched {
                tracing::info!(
                    card_id = %session.card_id,
                    %path,
                    "履歴の場所が変わったので、それまでの木を捨てます"
                );
                self.report_transcript_reset(session.card_id);
            }
            match self.parser.lock().expect("ロックが壊れていない").as_ref() {
                Some(parser) => {
                    tracing::info!(
                        card_id = %session.card_id,
                        %path,
                        switched,
                        "パーサへ履歴の監視を頼みました"
                    );
                    parser.watch(session.card_id, path);
                }
                // ここを黙って落とすと、構造化ビューだけが永久に空のまま残る。
                // 一覧もターミナルも動くので、利用者からは原因が見えない
                None => tracing::warn!(
                    card_id = %session.card_id,
                    %path,
                    "パーサが繋がっていないため履歴の監視を頼めません"
                ),
            }
        }
        self.publish(session, changed);
    }

    /// 権限確認のフックが届いたので、**答えを待つ確認**を列へ足して、返事を待つ口を渡す
    /// （操作の強化 設計§2）。
    ///
    /// 確認として読めない入力は `None`——受け口は待たずに本文なしで返し、ターミナルの
    /// ダイアログがそのまま残る。画面が繋がっていなくても待つ（後から繋いだ画面や
    /// CLI が答えられる）。
    pub fn open_prompt(
        self: &Arc<Self>,
        session: &Arc<Session>,
        payload: &serde_json::Value,
    ) -> Option<prompt::PromptWaiter> {
        let Some(pending) = prompt::pending_from_payload(payload) else {
            tracing::warn!(
                card_id = %session.card_id,
                "権限確認のフックに道具の名前がありません。待たずに返します"
            );
            return None;
        };
        let request_id = pending.request_id.clone();
        let receiver = session
            .prompt
            .open(pending.clone(), prompt::agent_of(payload));
        tracing::info!(
            card_id = %session.card_id,
            %request_id,
            kind = pending.kind.as_str(),
            tool = %pending.tool_name,
            suggestions = pending.suggestions.len(),
            subagent = pending.subagent,
            queued = session.prompt.len(),
            "確認が出ました（答えを待ちます）"
        );
        session.sync_prompt_meta(self.events.as_ref());
        session.withdraw_screen_relay();
        Some(prompt::PromptWaiter::new(
            Arc::clone(self),
            Arc::clone(session),
            request_id,
            receiver,
        ))
    }

    pub fn start_rewind(
        self: &Arc<Self>,
        card_id: CardId,
        target: protocol::RewindTarget,
        action: protocol::RewindAction,
        op: Option<protocol::ws::OpId>,
    ) -> Result<(), String> {
        let session = self
            .get(card_id)
            .ok_or_else(|| "セッションが見つかりません".to_string())?;
        let manager = Arc::clone(self);
        tracing::info!(
            %card_id,
            nth_from_latest = target.nth_from_latest,
            action = action.as_str(),
            "巻き戻しを始めます"
        );
        tokio::spawn(async move {
            let started = std::time::Instant::now();
            let outcome = session.rewind(&target, action).await;
            if outcome.ok {
                tracing::info!(
                    %card_id,
                    action = action.as_str(),
                    restored = outcome.restored_text.is_some(),
                    elapsed_ms = started.elapsed().as_millis() as u64,
                    "巻き戻しが終わりました"
                );
            } else {
                tracing::warn!(
                    %card_id,
                    action = action.as_str(),
                    reason = %outcome.message,
                    stopped_screen_lines = outcome
                        .stopped_screen
                        .as_ref()
                        .map_or(0, |screen| screen.lines().count()),
                    elapsed_ms = started.elapsed().as_millis() as u64,
                    "巻き戻しを止めました"
                );
            }
            manager.events.emit(ServerMessage::RewindOutcome {
                card_id,
                outcome,
                op,
            });
        });
        Ok(())
    }

    /// 答えを待つ確認を消す。**消したときだけ `true`**（無ければ何も配らない）。
    ///
    /// `request_id` を渡すと列の中のその1件だけを、渡さなければ全部を消す。
    pub fn close_prompt(
        &self,
        session: &Session,
        request_id: Option<&str>,
        reason: prompt::PromptEnd,
    ) -> bool {
        let closed = match request_id {
            Some(request_id) => session.prompt.close(request_id).into_iter().collect(),
            None => session.prompt.close_all(),
        };
        if closed.is_empty() {
            return false;
        }
        for prompt in &closed {
            tracing::info!(
                card_id = %session.card_id,
                request_id = %prompt.request_id,
                kind = prompt.kind.as_str(),
                tool = %prompt.tool_name,
                reason = reason.as_str(),
                limit_secs = reason.limit_secs(),
                "確認が消えました"
            );
        }
        session.sync_prompt_meta(self.events.as_ref());
        if matches!(
            reason,
            prompt::PromptEnd::HookClosed | prompt::PromptEnd::Hook("Stop" | "StopFailure")
        ) && !session.prompt.has_shown()
            && session.hand_permission_wait_to_screen()
        {
            tracing::info!(
                card_id = %session.card_id,
                reason = reason.as_str(),
                "確認が画面の答えなしに終わったので、権限確認待ちを下ろすかを画面のダイアログで決めます"
            );
        }
        true
    }

    /// 中継の台から押されたキーを端末へ送る（[`Session::press_relay_key`]）。
    pub fn press_relay_key(
        &self,
        card_id: CardId,
        key: &str,
        requested_at: Timestamp,
    ) -> Result<(), String> {
        let session = self
            .get(card_id)
            .ok_or_else(|| "セッションが見つかりません".to_string())?;
        session.press_relay_key(key, requested_at)
    }

    /// 画面からの答えを、待っているフックの受け口へ渡す（操作の強化 設計§2-3）。
    ///
    /// **要求 ID が合わない・確認がもう無い・種類に合わない答えは断る**（確認は残す）。
    /// 断り文はそのまま利用者へ見せられる言葉にしてある。
    pub fn answer_prompt(
        &self,
        card_id: CardId,
        request_id: &str,
        answer: &PromptAnswer,
    ) -> Result<(), String> {
        self.answer_prompt_op(card_id, request_id, answer, None)
    }

    /// [`SessionManager::answer_prompt`] に、答えを出した画面の印（`op`）を添えた形。
    ///
    /// **印が付いているときは、受け口へ渡せたか（渡せなかった理由）を
    /// `ServerMessage::PromptResult` で返し、断りは `Err` にしない**（`Err` にすると、同じ
    /// 断りが `Error` としても届き、画面が二重に知らせる）。**成功の結果は、確認が消えた知らせ
    /// （`sync_prompt_meta`）より先に出す**——画面が、自分の答えが受け取られたことを見てから
    /// 確認が消えるのを迎えられる。印の無い答え（古い画面）は今までどおり `Err` で返す。
    pub fn answer_prompt_op(
        &self,
        card_id: CardId,
        request_id: &str,
        answer: &PromptAnswer,
        op: Option<OpId>,
    ) -> Result<(), String> {
        let refuse = |reason: String| -> Result<(), String> {
            if op.is_none() {
                return Err(reason);
            }
            self.events.emit(ServerMessage::PromptResult {
                card_id,
                op,
                ok: false,
                message: reason,
            });
            Ok(())
        };
        let Some(session) = self.get(card_id) else {
            return refuse("セッションが見つかりません".to_string());
        };
        let taken = match session.prompt.answer(request_id, answer, |pending| {
            prompt::build_reply(pending, answer)
        }) {
            Ok(prompt::Answered::Now(taken)) => taken,
            Ok(prompt::Answered::Again) => {
                tracing::info!(
                    %card_id,
                    %request_id,
                    answer = answer.as_str(),
                    "もう受け取った答えがもう一度届きました"
                );
                if op.is_some() {
                    self.events.emit(ServerMessage::PromptResult {
                        card_id,
                        op,
                        ok: true,
                        message: String::new(),
                    });
                }
                return Ok(());
            }
            Err(reason) => {
                tracing::warn!(
                    %card_id,
                    %request_id,
                    answer = answer.as_str(),
                    %reason,
                    "確認への答えを断りました"
                );
                let gone = reason.as_str() == prompt::HOOK_GONE;
                let result = refuse(reason);
                if gone {
                    session.sync_prompt_meta(self.events.as_ref());
                }
                return result;
            }
        };
        tracing::info!(
            %card_id,
            request_id = %taken.request_id,
            kind = taken.kind.as_str(),
            tool = %taken.tool_name,
            answer = answer.as_str(),
            reason = prompt::PromptEnd::Answered.as_str(),
            "確認に答えました"
        );
        if op.is_some() {
            self.events.emit(ServerMessage::PromptResult {
                card_id,
                op,
                ok: true,
                message: String::new(),
            });
        }
        session.sync_prompt_meta(self.events.as_ref());
        if !session.prompt.has_shown()
            && session.release_permission_wait_after_answer(answer, now_ms())
        {
            self.broadcast_meta(&session);
        }
        Ok(())
    }

    /// そのカードの履歴の監視を**止める**（イシュー設計§4-2 の3）。
    ///
    /// 溜まりが上限を超えたカードを畳んだときに呼ぶ。`ParserRequest::Unwatch` は
    /// **読み位置を捨てる（`offsets.forget()`）ことも兼ねている**ので、これ1つで
    /// 「位置を捨てる」段（設計§1-2 の1段目）が済む。
    ///
    /// **止めないと、切断が続いている間に同じ量がまた溜まる**（設計§4-4）。畳んだ
    /// そばから読み直すと、畳んでは読み直す輪になる。
    pub fn stop_watching_transcript(&self, card_id: CardId) {
        if let Some(parser) = self.parser.lock().expect("ロックが壊れていない").as_ref() {
            parser.unwatch(card_id);
        }
    }

    /// そのカードの履歴を**頭から読み直してもらう**（イシュー設計§4-2 の5）。
    ///
    /// 畳んだカードの `TranscriptReset` に ack が返った時点で呼ぶ。位置は
    /// [`SessionManager::stop_watching_transcript`] で捨ててあるので、`watch` を
    /// 頼み直せばパーサは JSONL の頭から読む——止めていた間に書き足されたぶんも
    /// 一緒に届く（設計§4-4）。
    ///
    /// 頼む形は [`SessionManager::handle_hook`] の監視依頼とまったく同じにしてある。
    /// **パーサが繋がっていないときに黙らない**ところまで揃えないと、構造化ビューだけが
    /// 永久に空のまま残り、利用者からは原因が見えない。
    ///
    /// # 戻り値は「実際に頼んだ場所」
    ///
    /// 頼めなかったとき（カードが外された／まだ JSONL の場所を名乗っていない／パーサが
    /// 繋がっていない）は `None` を返す。**遷移の1行を出すのは呼ぶ側**で、頼めていない
    /// のに「頼みました」と残ると、後からログを読む人が原因を1つ取り違える。
    pub fn rewatch_transcript(&self, card_id: CardId) -> Option<String> {
        // 畳んだあとに外されたカード／まだ場所を名乗っていないカードは、読み直す先が無い。
        // 後者は次のフックで監視が張られるので、ここで何もしなくても履歴は出る
        let path = self.get(card_id)?.transcript_path()?;
        match self.parser.lock().expect("ロックが壊れていない").as_ref() {
            Some(parser) => {
                parser.watch(card_id, path.clone());
                Some(path)
            }
            None => {
                tracing::warn!(
                    %card_id,
                    %path,
                    "パーサが繋がっていないため読み直しを頼めません"
                );
                None
            }
        }
    }

    /// パーサが読んだノードを**上へ報告する**（セルフホスト化設計§3-3・§6-1）。
    ///
    /// フェーズ1 まではセッションが持つ窓へ直接書いていたが、DB が真実になったので
    /// 履歴の持ち主はサーバ側の記録に移った。セッションホストは読んで渡すだけになる。
    ///
    /// 知らないカードのぶんは捨てる。外した直後に届いたノードで一覧を汚さないため。
    ///
    /// 「進めてよい位置」を一緒に運ぶのは、**位置を進めるのが運び手の仕事**になったため
    /// （§6-1）。読んだ側には、記録に入ったかどうかを知る術が無い。
    pub fn report_transcript(
        &self,
        card_id: CardId,
        transcript_path: &str,
        source: &str,
        next_offset: u64,
        nodes: &[ParsedNode],
    ) {
        if nodes.is_empty() {
            return;
        }
        let Some(session) = self.get(card_id) else {
            return;
        };
        if let Some(current) = session.transcript_path()
            && !transcript_source_belongs_to(&current, source)
        {
            if session.note_stale_source(source) {
                tracing::info!(
                    %card_id,
                    %source,
                    current = %current,
                    nodes = nodes.len(),
                    "いま見ているファイルではない出どころの追記を捨てました"
                );
            }
            return;
        }
        let changed = session.store_subagents(nodes);
        self.publish(&session, changed);
        self.events.report_transcript(TranscriptReport {
            card_id,
            transcript_path: transcript_path.to_string(),
            source: source.to_string(),
            next_offset,
            nodes: session.with_sent_images(nodes),
        });
    }

    /// CLI が付けたセッションの名前を控えて、カード1枚を配り直す（設計§4・§13）。
    ///
    /// # 門をここ1枚にしている理由
    ///
    /// ノードの報告は門を3枚持っている（受け口の `watched` と、[`Self::report_transcript`] の
    /// `get` と出どころの照合）が、
    /// **名前は「どこまで読んだか」の持ち主に依存しない**ので1枚で足りる。
    /// [`Self::report_transcript_reset`] と同じ形にしてある。
    ///
    /// 外した直後に届いたぶんで一覧を汚さないのが、この門の役目。
    pub fn report_session_title(&self, card_id: CardId, title: String) {
        let Some(session) = self.get(card_id) else {
            return;
        };
        // **「初めて付いた」を、控える前に読む。** 控えたあとでは区別が付かない
        let first = session.meta().session_title.is_none();
        if !session.store_session_title(title) {
            // 同じ題。配り直しも記録もしないので、行も出さない（設計§13）
            return;
        }
        if first {
            tracing::info!(card_id = %card_id, "セッションの名前が付きました");
        } else {
            tracing::debug!(card_id = %card_id, "セッションの名前が変わりました");
        }
        self.broadcast_meta(&session);
    }

    /// 巻き戻り（`/rewind`）を上へ報告する。
    pub fn report_transcript_reset(&self, card_id: CardId) {
        let Some(session) = self.get(card_id) else {
            return;
        };
        let changed = session.forget_subagents();
        self.publish(&session, changed);
        self.events.reset_transcript(card_id);
    }

    /// パーサへの口を差し込む。
    ///
    /// 起動順の都合で、SessionManager を作ってからパーサを立ち上げるため後から渡す。
    pub fn attach_parser(&self, handle: crate::parser::ParserHandle) {
        *self.parser.lock().expect("ロックが壊れていない") = Some(handle);
    }

    /// 一覧を見ている全クライアントへ流す（カード単位でない通知に使う）。
    pub fn broadcast(&self, message: ServerMessage) {
        self.events.emit(message);
    }

    /// カード1枚を全クライアントへ送り直す。
    ///
    /// 権限モードのように**差分メッセージ（`status`）に載らない項目**が変わったときに使う。
    /// モデルの切替を最後まで面倒みる（設計§5・§6）。
    ///
    /// # なぜマネージャの仕事なのか
    ///
    /// 切替は**利用者のグローバル既定 `~/.claude/settings.json` を汚す**（設計§11 前提3
    /// で実測）。対象はプロセスに1つしかないファイルなので、**プロセス全体で1本の
    /// ロック**の下で「送る → 確定を待つ → 回復する」を通しで行う必要がある。
    /// セッション1本の中に閉じた話ではないので、ここに置く。
    ///
    /// 直列化しないと設計§6 の4手が起きる。
    ///
    /// ```text
    /// A：opus を控える → A：/model sonnet   → CLI が sonnet を書く
    /// B：控える（★sonnet を「元の値」だと思い込む）→ B：/model haiku
    /// A：値が違うので諦める → B：sonnet へ戻す → opus が二度と戻らない
    /// ```
    ///
    /// 「読んだ時点と違ったら書かない」という自衛だけでは、汚染を防ぐのではなく
    /// **汚染を固定する**ことになる。
    ///
    /// # 同一セッションへの連打は、ロックの手前で断る
    ///
    /// ロックだけに任せると、連打したぶんが**行列に並ぶ**。1本あたり最長19秒
    /// （確認待ち4秒＋確定待ち15秒）なので、5回押せば5回目は約76秒後になり、
    /// しかもロックはプロセスに1本なので**他のカードの切替も全部その後ろ**になる。
    ///
    /// 待たせて順番に叶えるより、**その場で断って選び直してもらう**ほうがよい。
    pub async fn switch_model(
        self: &Arc<Self>,
        session: &Arc<Session>,
        target: &ModelId,
    ) -> Result<(), ModelSwitchError> {
        // **ロックを取る前に**権利を1つだけ取る。ここで断らないと行列ができる
        let Some(_in_flight) = session.begin_model_switch() else {
            return Err(ModelSwitchError::Busy);
        };
        // 切替と回復の一連をプロセス全体で直列化する。ガードはこの関数を抜けるまで持つ
        let _guard = self.claude_settings.lock_switch().await;

        let resolved = self.aliases.resolve(target);
        let screen = session.screen_drive.lock().await;
        let sending = session
            .begin_send()
            .map_err(|err| ModelSwitchError::Write(format!("{err:#}")))?;
        let Some(mark) = session.request_model(target, resolved.as_ref()).await? else {
            // もう目的のモデルだった。送っていないのでグローバル既定も汚れていない
            return Ok(());
        };

        // 押した手応えを即返す（楽観更新。設計§5）
        self.broadcast_session(session);

        // **回復は成否によらず必ず走らせる。** 送った時点でグローバル既定は汚れうる
        let answered = session.answer_switch_confirmation(mark).await;
        drop(sending);
        drop(screen);
        session.await_model_report(answered).await;
        // 解決先は**ここで引き直す。** 確定の過程で [`Self::apply_model_report`] が
        // 別名の解決先を覚えている可能性があり、送る前の値より新しい
        let resolved = self.aliases.resolve(target);
        let outcome = self.claude_settings.recover(target, resolved.as_ref());
        tracing::debug!(card_id = %session.card_id, "グローバル既定の回復: {outcome:?}");
        if !answered {
            self.recover_after_unanswered_confirmation(session, target);
        }

        self.broadcast_session(session);
        Ok(())
    }

    fn recover_after_unanswered_confirmation(
        self: &Arc<Self>,
        session: &Arc<Session>,
        target: &ModelId,
    ) {
        let (manager, session, target) = (Arc::clone(self), Arc::clone(session), target.clone());
        tokio::spawn(async move {
            let deadline = tokio::time::Instant::now() + UNANSWERED_CONFIRM_WATCH;
            while tokio::time::Instant::now() < deadline
                && !matches!(session.meta().status, SessionStatus::Ended { .. })
                && model::confirmation_is_open(&session.rendered_screen())
            {
                tokio::time::sleep(UNANSWERED_CONFIRM_STEP).await;
            }
            tokio::time::sleep(UNANSWERED_CONFIRM_SETTLE).await;
            let _guard = manager.claude_settings.lock_switch().await;
            let resolved = manager.aliases.resolve(&target);
            let outcome = manager.claude_settings.recover(&target, resolved.as_ref());
            tracing::info!(card_id = %session.card_id, "人が答えた切り替えの確かめのあとの、グローバル既定の回復: {outcome:?}");
        });
    }

    /// `statusLine` が知らせてきたコンテキスト使用率を取り込む（コンテキスト残量設計§1）。
    ///
    /// # なぜモデル名の取り込みと兄弟にするのか
    ///
    /// **同じ payload から来るが、事情が別だから。** 受け口はモデルのIDが読めないと
    /// そこで戻るので、[`SessionManager::apply_model_report`] の中や下へ入れると
    /// **モデル名が欠けた payload では使用率も一緒に落ちる**。
    ///
    /// あちらの中へ入れる形も採らない。あの関数はIDを**必須で受け**、本体全部が
    /// 「IDがある」前提で書かれている（名乗りの説明・別名の学習）ので、`Option` へ
    /// 変えると**今回と関係のないモデル切替の判定に手を入れる**ことになる。
    ///
    /// # 関門を通らなかった報告は、ここで止まる
    ///
    /// 画面に出る形が変わっていなければ何も起きない（[`Session::store_context_usage`]）。
    /// 3秒ごとに届くものをそのまま先へ流すと、セッション数ぶんの無駄が積み上がる。
    ///
    /// # 控えた値が正本で、便は近道である
    ///
    /// **ここで控えた値が正本になる**（コンテキスト残量設計§2）。そのうえで
    /// [`ServerMessage::ContextUsage`] を出すのは、**記録を1行も書き換えずに配る**ため
    /// である——全体の報告（`SessionUpsert`）で運ぶと、3秒ごとに動く値のせいで
    /// セッション数ぶんの書き込みが積み上がる。
    ///
    /// **便だけに持たせてはいけない。** 正本をこちらに置いてあるので、無関係な
    /// 全体報告が飛んでも値が消えない。便は一部だけ更新する近道であって、正本ではない。
    ///
    /// 返り値は「配る必要があったか」。呼び出し側が使わなくてもよい。
    pub fn apply_context_usage(&self, session: &Arc<Session>, usage: Option<ContextUsage>) -> bool {
        let changed = session.store_context_usage(usage);
        if changed {
            self.events.emit(ServerMessage::ContextUsage {
                card_id: session.card_id,
                usage,
            });
        }
        changed
    }

    /// `statusLine` が知らせてきたエフォートを取り込む。
    ///
    /// [`SessionManager::apply_context_usage`] と同じ形。**控えた値が正本で、便は近道**
    /// （記録を1行も書き換えずに配る）。変わっていなければ何も起きない。
    ///
    /// 返り値は「配る必要があったか」。
    pub fn apply_effort(&self, session: &Arc<Session>, effort: Option<String>) -> bool {
        let changed = session.store_effort(effort.clone());
        if changed {
            self.events.emit(ServerMessage::Effort {
                card_id: session.card_id,
                effort,
            });
        }
        changed
    }

    /// `statusLine` が知らせてきた使用上限を取り込む。
    ///
    /// # 宛先は1件目と違う
    ///
    /// コンテキスト残量はカード宛だが、**こちらはアカウント内の全ブラウザ宛**である
    /// ——[`RateLimits`] はその PC に入っている claude ログインの上限で、セッションの
    /// 状態ではない。だから便（[`ServerMessage::RateLimits`]）は `card_id` を持たず、
    /// 代わりに「どの PC のものか」を持つ。
    ///
    /// # `agent_id` はここで詰めない
    ///
    /// **自分がどの PC かを、セッションホストは知らないことがある**（サーバが接続から
    /// 決める）。`None` を出し、受け口（`gateway` → `registry`）で詰め直す。
    /// 局所モードはそのまま `None` で通り、**設定画面の「この機械の使用上限」の区画に出る**
    /// （設計「この値は誰のものか」の 2026-09-13 の訂正）。
    ///
    /// **PC の一覧には出ない。** `server-core` の `account::no_agents` の doc が
    /// 「`"local"` を1台として並べたりはしない」と理由つきで禁じており、画面側にも
    /// 「`agents` が空ならローカル」という判定が2箇所ある。**行を1つ入れると、
    /// 別の PC 用の設定が実機に現れる。**
    ///
    /// # 控えた値が正本で、便は近道である
    ///
    /// [`SessionManager::apply_context_usage`] と同じ。正本は [`SessionMeta::rate_limits`]
    /// で、便を出すのは**記録を1行も書き換えずに配る**ためである。
    ///
    /// 返り値は「配る必要があったか」。
    pub fn apply_rate_limits(&self, session: &Arc<Session>, limits: RateLimits) -> bool {
        // 控えるほうへ複製を渡し、運ぶ窓を選ぶ材料に、そのセッションの前の控えを受け取る
        let Some(previous) = session.store_rate_limits_with_previous(limits.clone()) else {
            return false;
        };
        // **ここでしか読めない。** `~/.claude.json` は利用者の PC にしか無いので、サーバは
        // 「どのログインの上限か」を知る道を持たない（[`crate::claude_login`]）。
        // **控えを見るだけなので軽い**
        let login = crate::claude_login::fingerprint();
        // 別のログインへ変わったときは、サーバが保管を入れ替える。**窓の一部だけを運ぶと
        // 入れ替えたあとに他の窓が空になる**ので、全部の窓を運ぶ
        let login_moved = {
            let mut last = self
                .last_rate_limits_login
                .lock()
                .expect("ロックが壊れていない");
            let moved = matches!((&*last, &login), (Some(before), Some(now)) if before != now);
            if login.is_some() {
                *last = login.clone();
            }
            moved
        };
        let Some(limits) = windows_to_report(previous.as_ref(), &limits, login_moved) else {
            return false;
        };
        self.events.emit(ServerMessage::RateLimits {
            agent_id: None,
            limits,
            login,
        });
        true
    }

    /// `statusLine` が知らせてきた費用と手間を取り込む。
    ///
    /// **宛先は使用上限と違ってカード側である**——費用はセッションごとの値なので、
    /// 便も [`SessionManager::apply_context_usage`] と同じ形になる。
    ///
    /// **同じ payload から届くのに便を2つに分けてあるのはこのため。** 1つにまとめると、
    /// カードに属さない使用上限がカードを名乗ることになる。
    pub fn apply_session_cost(&self, session: &Arc<Session>, cost: SessionCost) -> bool {
        let changed = session.store_session_cost(cost);
        if changed {
            self.events.emit(ServerMessage::SessionCost {
                card_id: session.card_id,
                cost,
            });
        }
        changed
    }

    /// `statusLine` が知らせてきたモデルを取り込む（設計§4）。
    ///
    /// **ここが「いま何で動いているか」の唯一の入り口**。値が動いたときだけ配信する
    /// （フックの `permission_mode` と同じ考え方。毎回配ると無駄が大きい）。
    ///
    /// あわせて、切替を要求していた別名の解決先を覚える（設計§12）。送った別名と
    /// CLI が名乗り返したフルIDが結び付くのは、**この瞬間しかない**。
    ///
    /// # 名乗る値が動かない切替がある
    ///
    /// 違う別名が同じフルIDへ落ちる組（`opus` と `opus[1m]`）では、切り替わっても
    /// 名乗りが変わらない。**「値が動いたか」だけを見ていると確定に気づけず**、
    /// 楽観更新が時間切れまで残って「切替中…」が15秒続く。要求と辻褄が合う名乗りなら、
    /// 値が動いていなくても確定として扱う。
    ///
    /// # 動いたからといって、要求の結果とは限らない
    ///
    /// CLI は自分の都合でもモデルを変える（利用制限のフォールバック等）。要求中に
    /// 起きたそれを要求の結果として覚えると、`opus → Sonnet 5` のような対応が
    /// **永続化される**。覚えるのは名乗りが別名を説明するときだけにする
    /// （[`model::id_matches_alias`]）。
    pub fn apply_model_report(&self, session: &Arc<Session>, id: ModelId, label: Option<String>) {
        let requested = session.meta().model_requested;
        let moved = session.store_model(id.clone(), label.clone());
        // 要求した別名で名乗りの説明が付くか。確定の判断にも、覚えてよいかの判断にも使う
        let explained = requested.as_ref().is_some_and(|alias| {
            model::report_explains(alias, self.aliases.resolve(alias).as_ref(), &id)
        });

        if !moved {
            // 値が動いていないのに要求と辻褄が合う＝名乗りが変わらない切替が効いた。
            // 説明が付かないなら CLI が拒否した可能性が残るので、時間切れの側へ任せる
            if !explained {
                return;
            }
            session.store_model_requested(None);
        }

        match requested {
            // 効いた別名が分かった。次の「もう目的のモデルか」の判定はこれで行う
            Some(alias) => {
                if explained {
                    if let Some(display_name) = label.as_deref()
                        && model::id_matches_alias(&alias, &id)
                        && self.aliases.learn(&alias, &id, display_name)
                    {
                        tracing::info!(
                            card_id = %session.card_id,
                            "別名の解決先を覚えました: {alias} -> {id}（{display_name}）"
                        );
                        // 表が変わったので上へ知らせる（設計§13-4）。運ぶ相手が
                        // 居なければ何も起きない
                        if let Ok(aliases) = serde_json::to_value(self.aliases.all()) {
                            self.events.model_aliases_changed(aliases);
                        }
                    }
                    session.store_model_alias(Some(alias));
                } else {
                    // 要求の裏で CLI が乗り換えた。どの別名で動いているのか分からない
                    tracing::info!(
                        card_id = %session.card_id,
                        "{alias} を要求しましたが、CLI は {id} を名乗りました。要求の結果とはみなしません"
                    );
                    session.store_model_alias(None);
                }
            }
            // 要求していないのに動いた。起動後の最初の名乗りもここを通るので、
            // **一律に忘れてはいけない**（注入した別名で始まっていることが分かっている）。
            // いまの別名で名乗りの説明が付かなくなったときだけ忘れる
            None => {
                let stale = session.model_alias().is_some_and(|alias| {
                    !model::report_explains(&alias, self.aliases.resolve(&alias).as_ref(), &id)
                });
                if stale {
                    session.store_model_alias(None);
                }
            }
        }

        self.broadcast_session(session);
    }

    pub fn broadcast_session(&self, session: &Session) {
        self.broadcast_meta(session);
    }

    fn publish(&self, session: &Arc<Session>, changed: Changed) {
        if changed.meta {
            self.broadcast_meta(session);
        } else if changed.status {
            let (status, subagent_active, last_activity_at) = session.status_snapshot();
            self.events.emit(ServerMessage::Status {
                card_id: session.card_id,
                status,
                subagent_active,
                last_activity_at,
                op: None,
            });
        }
    }

    /// 見張りを始める（設計§5 の停滞タイマーと設計§11 のフック未受信）。
    ///
    /// セッションごとにタイマーを持たせるとフックが届くたびに張り直すことになるので、
    /// 全体を一定間隔で見て回る方式にしている。どちらの判定も「一定時間なにも起きて
    /// いないこと」を根拠にするので、見て回る場所を1つにまとめている。
    pub fn start_sweeper(self: &Arc<Self>) -> tokio::task::JoinHandle<()> {
        let manager = Arc::clone(self);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(STALLED_SWEEP_INTERVAL);
            loop {
                ticker.tick().await;
                manager.sweep_once();
            }
        })
    }

    /// 見張りの1周分。テストから直接呼べるように分けてある。
    pub fn sweep_once(&self) {
        let sessions: Vec<Arc<Session>> = self
            .sessions
            .lock()
            .expect("ロックが壊れていない")
            .values()
            .cloned()
            .collect();
        // 束は1周に1回だけ組む。`hook_port` と `hook_bin` を持っているのはこちらだけで、
        // フック未受信の1行に宛先を並べるために要る（設計§8-4）
        let input = SweepInput {
            threshold_secs: self.config.stalled_threshold_secs,
            hook_port: self.config.hook_port,
            hook_bin: &self.hook_program,
        };
        for session in &sessions {
            let changed = session.sweep(&input);
            if changed.any() {
                self.publish(session, changed);
            }
            session.sync_and_emit_screen_relay(now_ms());
        }
        self.sweep_auto_sleep(&sessions);
    }

    /// 入力待ちのまま置かれたカードを寝かせる（自動スリープ）。
    ///
    /// # 新しいタイマーを作らない
    ///
    /// 根拠が停滞と同じ「**一定時間なにも起きていないこと**」なので、見て回る場所を
    /// 増やさない。増やすと同じ性質の判定が2箇所に散り、片方だけ直したときに食い違う。
    ///
    /// # 寝かせ方は `kill` である
    ///
    /// 擬似ターミナルが終わると [`SessionManager::on_exit`] が `Ended { ok: true }` を
    /// 立てる——**画面ではこれが「スリープ」**で、人が押したときとまったく同じ形になる。
    /// **記録には触らない**ので、あとから起こし直せる。
    ///
    /// # 寝かせた枚数を残す
    ///
    /// **この工事は実質「起こし直しを増やす工事」である。** 起こし直しの側は
    /// [`SessionManager::revive`] が1行残しているので、こちらも残して初めて
    /// **比が取れる**——片方だけでは「増えた」としか言えず、効きすぎているのか
    /// 足りないのかを判断できない。
    fn sweep_auto_sleep(&self, sessions: &[Arc<Session>]) {
        let idle_secs = self.config.auto_sleep_idle_secs;
        if idle_secs == 0 {
            return;
        }
        let now = now_ms();
        let mut 寝かせた = 0usize;
        for session in sessions {
            if 寝かせた >= AUTO_SLEEP_MAX_PER_SWEEP {
                break;
            }
            // **撃ったばかりの相手を、もう一度数えない。**
            //
            // `kill` は擬似ターミナルへ signal を送るだけで、状態が `Ended` に変わるのは
            // [`SessionManager::on_exit`] が届いてからである。その隙間は数百ミリ秒あり、
            // 見張りは1秒ごとに回る——**同じカードが次の周でもまだ `WaitingInput` に
            // 見える。**
            //
            // 素通しにすると、**1周の枠を撃ち終えた相手で埋めてしまい**、後ろに並んでいる
            // カードがいつまでも寝ない（枚数が多いほど効く）。二重に撃つこと自体は害が
            // 無いが、**枠を食う**のが問題である。
            if session.expected_exit.load(Ordering::SeqCst) {
                continue;
            }
            // **判定はロックの中で完結させる。** 借りるのは `meta` だけで、
            // 状態は動かさない（動かすのは下の `kill` → `on_exit`）
            let (due, elapsed_ms) = {
                let meta = session.meta.lock().expect("ロックが壊れていない");
                (
                    state::due_for_auto_sleep(&meta, now, idle_secs),
                    now.saturating_sub(meta.last_activity_at),
                )
            };
            if !due {
                continue;
            }
            // **触っている相手は寝かせない。**
            //
            // 上の判定が見ている `last_activity_at` はフックが動かすので、
            // **送らずに打っているあいだは進まない**。長い指示を書いている最中に
            // しきい値を越えると、**打ちかけの入力ごと**殺される——端末の中にしか
            // 無いので戻らない。
            let 最後の打鍵 = session.last_input_at.load(Ordering::Relaxed);
            if 最後の打鍵 > 0
                && now.saturating_sub(最後の打鍵) < (idle_secs as i64).saturating_mul(1000)
            {
                continue;
            }
            tracing::info!(
                card_id = %session.card_id,
                elapsed_ms,
                idle_secs,
                "入力待ちが続いたので自動でスリープします"
            );
            // **止める前に測る**（設計§25）。測りは待たない
            self.memory_watch().note(
                crate::memory_watch::Event::SessionSleep,
                Some(session.card_id),
            );
            session.kill();
            寝かせた += 1;
        }
    }

    /// 擬似ターミナルが終わったことを、**その実体自身へ**反映する。
    ///
    /// # カードIDから引き直してはいけない
    ///
    /// 起こし直し（[`SessionManager::revive`]）は**同じ CardId に別の実体を載せ直す**ので、
    /// `self.get(card_id)` で引くと、畳んだ古い擬似ターミナルの終了が
    /// **新しい実体へ届く**。復旧したばかりのカードが即座に終了扱いになり、しかも
    /// 原因は「前の claude が終わったこと」なので、まず辿れない。
    ///
    /// 起こす側が自分の [`Arc<Session>`] を渡す形にして、引き直す道を塞いである。
    fn on_exit(&self, session: &Arc<Session>, exit: PtyExit) {
        if !session.expected_exit.load(Ordering::SeqCst)
            && let Some(down) = self
                .taking_down
                .lock()
                .expect("ロックが壊れていない")
                .as_mut()
        {
            down.held.push((Arc::clone(session), exit));
            return;
        }
        let card_id = session.card_id;
        // 死んだプロセスのフックには、もう答えを返せない
        self.close_prompt(session, None, prompt::PromptEnd::SessionEnded);
        // 申告はここで取り出して消す。**`meta` を取る前に済ませる**（器のロックは他と
        // 跨がない約束）。下の早期 return を通ると取り出したぶんは捨てられるが、そこは
        // 終了が二重に届いたときしか通らない
        let reported = session.take_end_report();
        let mut discounted_report = false;
        let 二重 = {
            let mut meta = session.meta.lock().expect("ロックが壊れていない");
            // 終了は oneshot で1回だけ届くので二重には来ない。防御として残す
            if matches!(meta.status, SessionStatus::Ended { .. }) {
                true
            } else {
                // **終わったと言えるのはプロセスだけ。** フックの申告は材料の1つとしてしか
                // 使わない。「異常終了」と出してよいのは、誰も終わりを意図していなかったとき
                // だけである——ダッシュボードから終了させた場合は強制終了なので終了コードが
                // 非ゼロになり、CLI が自分で終わりを名乗った場合も落ちたわけではない
                let expected = session.expected_exit.load(Ordering::SeqCst);
                let failed_to_start =
                    meta.resumed_from.is_some() && !session.showed_life.load(Ordering::SeqCst);
                let ok = ended_ok(exit.ok, expected, reported.is_some(), failed_to_start);
                discounted_report = reported.is_some() && failed_to_start && !exit.ok && !expected;
                meta.status = SessionStatus::Ended { ok };
                meta.subagent_active = 0;
                meta.last_activity_at = now_ms();
                false
            }
        };
        if discounted_report {
            tracing::warn!(
                %card_id,
                exit_code = exit.code,
                reason = reported
                    .as_ref()
                    .and_then(|report| report.reason.as_deref())
                    .unwrap_or_default(),
                "--resume で起こした CLI が、起動しきる前に終わりを名乗って落ちました。異常終了として扱います"
            );
        }
        // **報告してよいのは、いま表に載っている実体だけ。** 畳まれた古い実体の終了を
        // 配ると、同じ札で「終了」が飛び、起こし直したばかりのカードが終了扱いになる。
        // 自分の meta を直すところまでは通す——あの実体は本当に終わっているので、
        // 後から覗いた人へ嘘をつかないほうがよい
        if !二重
            && self
                .get(card_id)
                .is_some_and(|live| Arc::ptr_eq(&live, session))
        {
            self.broadcast_meta(session);
        }
        // **終了の頼みには、表に居なくても答える**（実装レビュー第6回 Astra 1）。止めるよう
        // 頼まれた実体が終わったことは本当で、答えは状態を配らない。配った後に答えるのは、
        // 答えを受けたサーバが記録のいまの状態を添えて配るため（ローカルもセルフホストも、
        // 報告と答えは同じ順の道を通る）。**二重に届いた形でも答える**——預かった番号を
        // 残したまま抜けると、その頼みには誰も答えない
        self.answer_end_waiters(&session.end_waiters);
    }

    /// 版を入れ替えるために、抱えている claude をこれから全部畳む。
    ///
    /// **ここから先に終わる claude を「終わった」と記録しない。** 止めるのはこちらなので、素直に
    /// 書くと記録に「異常終了」が残り、入れ替えるたびに全部のカードがエラーになる。記録には
    /// 直前の状態が残り、入れ替わった先の記録層が「〇〇のまま止まった」姿にして配る。
    pub fn begin_take_down(&self) {
        let targets: Vec<Arc<Session>> = self
            .sessions
            .lock()
            .expect("ロックが壊れていない")
            .values()
            .cloned()
            .collect();
        let targets = targets
            .into_iter()
            .filter(|session| !matches!(session.status(), SessionStatus::Ended { .. }))
            .collect();
        *self.taking_down.lock().expect("ロックが壊れていない") = Some(TakeDown {
            targets,
            held: Vec::new(),
        });
    }

    /// 畳んだのに入れ替えられず、このまま続ける。預かった終わりを、こちらの都合で止めた姿で配る。
    pub fn cancel_take_down(&self) {
        let Some(down) = self
            .taking_down
            .lock()
            .expect("ロックが壊れていない")
            .take()
        else {
            return;
        };
        // 終わりの知らせが遅れて届く実体もあるので、預かった分だけでなく、畳む相手の全部に印を
        // 付ける。畳み始めた後に起きた実体には付けない——止めていないのに、後で落ちた時に
        // 「こちらの都合で止めた」ことになる
        for session in &down.targets {
            session.expected_exit.store(true, Ordering::SeqCst);
        }
        for (session, exit) in down.held {
            session.expected_exit.store(true, Ordering::SeqCst);
            self.on_exit(&session, exit);
        }
    }

    /// 終わった実体に預けられていた終了の頼みへ、止めたと答える（実装レビュー第6回 Astra 1・
    /// 第7回 Astra 2）。
    ///
    /// **実体が既に解放されていても呼ばれる。** 終了を頼んだ直後に外されると、表も合流タスクも
    /// 実体を手放し、終わりを見届けた見張りは実体を引き直せない。番号は実体と別に持っている
    /// （[`EndWaiters`]）ので、ここで答えられる。プロセスが終わったことは本当である。
    ///
    /// 答えるのは頼み（[`KillJoint`]）の側。同じ頼みが他の実体も待っていれば、ここでは答えない。
    fn answer_end_waiters(&self, waiters: &Mutex<EndWaiters>) {
        for joint in EndWaiters::close(waiters) {
            joint.ended(self);
        }
    }

    fn broadcast_meta(&self, session: &Session) {
        self.events.emit(ServerMessage::SessionUpsert {
            session: Box::new(session.meta()),
        });
    }
}

fn ended_ok(exit_ok: bool, expected: bool, reported: bool, failed_to_start: bool) -> bool {
    exit_ok || expected || (reported && !failed_to_start)
}

fn transcript_source_belongs_to(current: &str, source: &str) -> bool {
    let current = Path::new(current);
    let source = Path::new(source);
    if source == current {
        return true;
    }
    let (Some(dir), Some(stem)) = (current.parent(), current.file_stem()) else {
        return false;
    };
    source.parent() == Some(dir.join(stem).join("subagents").as_path())
}

/// 起動引数から `--model <値>` の値を取り出す。
///
/// 有無だけでなく値も要るのは、**その値が起動時に効いている別名になる**ため（設計§5）。
/// 自己修復の見直しセッションが `--model` を明示して起こす経路がこれにあたる。
fn model_arg(extra_args: &[String]) -> Option<ModelId> {
    let at = extra_args.iter().position(|arg| arg == "--model")?;
    extra_args
        .get(at + 1)
        .map(|value| ModelId::new(value.as_str()))
}

/// PTY の細切れチャンクを時間窓でまとめて、まとまるたびに `sink` へ渡す（設計§10）。
///
/// CLI は1文字ずつ書くこともあるので、そのまま WebSocket フレームにすると数が爆発して
/// ブラウザ側の処理が追いつかなくなる。`window` の間に届いたものを1つにまとめてから送る。
///
/// セッションから切り離してあるのは、時間窓の挙動を PTY 無しで検証できるようにするため。
///
/// # 途中に口が2つある
///
/// `tap` は**合流する前**の1チャンクごと、`sink` は合流した結果。端末エミュレータは
/// 前者を使う（設計§7-2）。合流後の経路（リングバッファ・配信）は溢れたら落とす作りに
/// なっていて、**落ちたバイトを食わせると ANSI の状態機械が壊れる**ため、
/// 「落とさない側」から取らなければならない。
pub async fn coalesce_stream<T, F>(
    mut chunks: mpsc::Receiver<Vec<u8>>,
    window: Duration,
    mut tap: T,
    mut sink: F,
) where
    T: FnMut(&[u8]),
    F: FnMut(&[u8]),
{
    loop {
        // 窓を開くのは最初のチャンクが来てから。何も来ていないのに待つと遅延が増えるだけ
        let Some(first) = chunks.recv().await else {
            break;
        };
        tap(&first);
        let mut merged = first;
        let deadline = tokio::time::Instant::now() + window;
        let mut input_closed = false;

        while merged.len() < MAX_COALESCED_FRAME {
            match tokio::time::timeout_at(deadline, chunks.recv()).await {
                Ok(Some(chunk)) => {
                    tap(&chunk);
                    merged.extend_from_slice(&chunk);
                }
                Ok(None) => {
                    input_closed = true;
                    break;
                }
                // 窓が閉じた
                Err(_) => break,
            }
        }

        sink(&merged);
        if input_closed {
            break;
        }
    }
}

async fn coalesce_loop(session: Arc<Session>, chunks: mpsc::Receiver<Vec<u8>>, window: Duration) {
    coalesce_stream(
        chunks,
        window,
        |chunk| {
            if let Some(screen) = &session.screen {
                screen.feed(chunk);
            }
        },
        |merged| session.publish_output(merged),
    )
    .await;
}

/// 全承認をスキップで起動したときの、責任の受諾を尋ねる画面に答える（利用者の判断）。
///
/// # なぜダッシュボードが答えるのか
///
/// 起動ボタンで「全承認をスキップ」を選んだ時点で意思表示は済んでいる、という判断。
/// ただし**決め打ちでは答えない** — その画面が出ていることを確かめ、さらに
/// 「はい」と書かれた選択肢の番号を読んでから、その数字だけを送る。
///
/// # 自己修復の信頼の確認と同じ部品で読む
///
/// `permission::next_confirm_step` で、**描き終えた画面から、カーソルが「受け入れる」の
/// 上にあることを読んでから**確定する。以前は生の末尾から `1.` のような番号を探していた
/// ので、claude 2.1.263 以降の番号の無い画面（`❯ No, exit` / `Yes, I accept`）では
/// 読めず、何も送らないまま無人のセッションが180秒で諦めていた（2026-11-26 の調査）。
/// 目印の照合も**空白を詰めて**から比べる——TUI は語の間をカーソルの移動で埋めるので、
/// 生の文字列では目印が当たらない。
///
/// **本来は画面ごと出さない。** 自己修復の修復セッションは `--settings` で
/// `skipDangerousModePermissionPrompt` を渡しており（`selfheal/mod.rs`）、ここへは
/// 設定が効かない版・場面のための保険として来る。
///
/// # 決め打ちで確定を送らない
///
/// この画面の既定の選択肢は「いいえ（終了する）」とされている。時間で区切って闇雲に
/// Enter を送ると、**起動したはずのセッションが黙って終了する**。選択肢を読めなければ
/// 何も送らず、利用者がターミナルビューで答えられる状態のまま残す。
///
/// # ここは末尾を見たままでよい
///
/// モデル切替の確認（[`Session::answer_switch_confirmation`]）は、残骸に一致して
/// 誤爆するので目印より後だけを見るようにした。こちらは**起動直後に1回だけ**走り、
/// その時点でスクロールバックは空なので拾う残骸がそもそも無い。加えてフッタが
/// 読めた時点で切り上げる片道処理になっている。片方だけ直っているのは意図的。
async fn answer_bypass_notice(session: Arc<Session>) {
    /// 画面が出るのを待つ上限。本物の CLI は起動に十数秒かかることがある。
    const DEADLINE: Duration = Duration::from_secs(60);
    const STEP: Duration = Duration::from_millis(300);
    /// カーソルを1つ動かしたあと、描き直しを待つ上限。超えても画面が動かなければ、
    /// 方向キーが届かなかったとみなしてもう1回送る
    const MOVE_SETTLE: Duration = Duration::from_secs(2);
    /// カーソルを動かす回数の上限。闇雲に送り続けない
    const MAX_MOVES: usize = 6;
    /// 「受け入れる」の文言（前方一致・小文字）。**`yes` だけにしない**——直後に出る
    /// 別の確認まで答えてしまう
    const AFFIRMATIVE: [&str; 1] = ["yes, i accept"];

    let deadline = tokio::time::Instant::now() + DEADLINE;
    let mut moves = 0usize;
    let mut last_move: Option<(usize, tokio::time::Instant)> = None;
    let mut warned = false;

    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(STEP).await;

        // **目印の確認は安い末尾で行い、当たったときだけ画面を描く。** 描き終えた画面を
        // 300ms ごとに作ると、リング（既定1MiB）を丸ごと複製し続けることになる
        let tail = session.scrollback_tail(FOOTER_TAIL);
        let squeezed = permission::squeeze(&permission::strip_ansi(&tail).to_lowercase());
        let looks_like_notice = permission::BYPASS_NOTICE_MARKERS
            .iter()
            .any(|marker| squeezed.contains(&permission::squeeze(&marker.to_lowercase())));

        if !looks_like_notice {
            // フッタが読めた＝もう通常の画面。一度受け入れた環境では確認自体が出ない
            if session.read_footer_mode().is_some() {
                return;
            }
            continue;
        }

        // **描き終えた画面で読む。** 生の末尾は描き直しの途中が積み重なっていて、
        // カーソルがどこかを決められない（信頼の確認と同じ理由）
        let screen = session.rendered_screen();
        let (key, what, from) = match permission::next_confirm_step(&screen, &AFFIRMATIVE) {
            permission::ConfirmStep::Confirm { label } => {
                tracing::info!(
                    card_id = %session.card_id,
                    chosen = %label,
                    "自動承認の確認に答えます（受け入れる）"
                );
                session.send_key(permission::KEY_ENTER, "自動承認の回答（受け入れる）");
                return;
            }
            permission::ConfirmStep::MoveDown { selected } => (
                permission::KEY_DOWN,
                "自動承認の確認のカーソルを下げる",
                selected,
            ),
            permission::ConfirmStep::MoveUp { selected } => (
                permission::KEY_UP,
                "自動承認の確認のカーソルを上げる",
                selected,
            ),
            permission::ConfirmStep::Unreadable(reason) => {
                // **あきらめない。** 描きかけの画面では目印だけが出て選択肢がまだ無い
                // ことがある。警告は1回だけ出し、次のフレームを待つ
                if !warned {
                    warned = true;
                    tracing::warn!(
                        card_id = %session.card_id,
                        reason,
                        screen = %screen_tail(&screen),
                        "自動承認の確認が出ていますが、まだ選択肢を読めません。待ちます"
                    );
                }
                continue;
            }
        };

        // 動かしたあとは描き直しを待つ。同じ位置のまま続けて送ると行き過ぎる
        let now = tokio::time::Instant::now();
        if let Some((before, at)) = last_move
            && before == from
            && now.duration_since(at) < MOVE_SETTLE
        {
            continue;
        }
        if moves >= MAX_MOVES {
            tracing::warn!(
                card_id = %session.card_id,
                screen = %screen_tail(&screen),
                "自動承認の確認で、カーソルを動かしても「受け入れる」に届きません。\
                これ以上は送りません"
            );
            return;
        }
        moves += 1;
        last_move = Some((from, now));
        session.send_key(key, what);
    }
}

/// 画面の末尾（描き終えた姿の最後の行たち）。ログに「どの画面で止まったか」を残すため。
fn screen_tail(screen: &str) -> String {
    let lines: Vec<&str> = screen
        .lines()
        .map(str::trim_end)
        .filter(|line| !line.is_empty())
        .collect();
    let from = lines.len().saturating_sub(8);
    lines[from..].join(" / ")
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    /// 添付の印を待つ上限は、設定の値に画像の合計の大きさのぶんを足す（追加要件）。
    ///
    /// 合計 1 MiB あたり 100 ミリ秒で、足す分は最大 60 秒。1 MiB 未満は足さない
    /// （小さい画像の試験の待ち 300 ミリ秒の設定を変えないため）。
    #[test]
    fn 印を待つ上限は画像の大きさに応じて伸びる() {
        const MIB: u64 = 1024 * 1024;
        let 五秒 = Duration::from_secs(5);
        assert_eq!(印を待つ上限(五秒, 0), Duration::from_secs(5));
        assert_eq!(印を待つ上限(五秒, 10 * MIB), Duration::from_secs(6));
        assert_eq!(印を待つ上限(五秒, 100 * MIB), Duration::from_secs(15));
        assert_eq!(印を待つ上限(五秒, 1024 * MIB), Duration::from_secs(65));
        assert_eq!(
            印を待つ上限(Duration::from_millis(300), 500 * 1024),
            Duration::from_millis(300)
        );
    }

    /// 断りの文に**連続した半角スペースが無い**こと（コードレビュー対応5）。
    ///
    /// 改行継続の `\` を書き忘れると、ソースの字下げがそのまま本文へ入る。
    /// **画面のカードとログにそのまま出る**ので、目で見るまで誰も気づかない
    /// （実際、`cat -A` で見つかるまで出荷されていた）。
    ///
    /// 綴りではなく**組み立てた結果**を見る。`#[error(..)]` の中身を検査すると、
    /// 継続の書き方を変えただけで落ちる——確かめたいのは書き方ではなく、出る文である。
    #[test]
    fn 断りの文に連続した半角スペースを混ぜない() {
        use crate::resources::Limit;
        // **新しい文面の全組み合わせ**（寝ているカードばかりなのに、メモリ不足で
        // セッションを起こせない 設計§8-3）。制約4つ × 古さの有無、と確認できない断り
        let mut 文たち = Vec::new();
        for limit in [Limit::Wsl, Limit::Windows, Limit::Floor, Limit::Reserved] {
            for age in [None, Some(3)] {
                文たち.push(
                    SessionError::OutOfMemory {
                        effective_mb: 2500,
                        base_mb: 2500,
                        limit,
                        host_free_age_sec: age,
                        reserved: 2,
                        estimate_mb: 1000,
                        headroom_mb: 2000,
                    }
                    .to_string(),
                );
            }
        }
        文たち.push(
            SessionError::HostMemoryUnconfirmed {
                reason: "起動できません".to_string(),
                estimate_mb: 1000,
                headroom_mb: 2000,
            }
            .to_string(),
        );
        // 予約を引いていても Windows 側が枚数を決めたとき（実装レビュー Fable 1）
        for age in [None, Some(3)] {
            文たち.push(
                SessionError::OutOfMemory {
                    effective_mb: 2500,
                    base_mb: 2800,
                    limit: Limit::Windows,
                    host_free_age_sec: age,
                    reserved: 2,
                    estimate_mb: 1000,
                    headroom_mb: 2000,
                }
                .to_string(),
            );
        }

        for 文 in &文たち {
            assert!(
                !文.contains("  "),
                "連続した半角スペースが入っている（継続の `\\` が落ちている）: {文:?}"
            );
            assert!(!文.contains('\n'), "改行が入っている: {文:?}");
        }
        // 数を添えるという約束（型の doc）も、ここで一緒に固定する
        for 文 in &文たち[..8] {
            assert!(文.contains("2500"), "空きの数が出ていない: {文:?}");
            assert!(
                文.contains("1000") && 文.contains("2000"),
                "1枚あたりと余白が出ていない: {文:?}"
            );
        }
        assert!(
            !文たち[8].contains("メモリが足りない"),
            "確かめられなかった断りでメモリ不足と言わないこと: {:?}",
            文たち[8]
        );
    }

    #[test]
    fn メモリ不足の断りは制約ごとに利用者がすることを言い分ける() {
        use crate::resources::Limit;
        let 文 = |limit, age| {
            SessionError::OutOfMemory {
                effective_mb: 1792,
                base_mb: 1792,
                limit,
                host_free_age_sec: age,
                reserved: 2,
                estimate_mb: 780,
                headroom_mb: 2048,
            }
            .to_string()
        };
        let windows = 文(Limit::Windows, Some(3));
        assert!(
            windows.contains("Windows 側の空き・3 秒前に確認"),
            "{windows}"
        );
        assert!(windows.contains("アプリを閉じる"), "{windows}");
        let reserved = 文(Limit::Reserved, None);
        assert!(
            reserved.contains("起こしている途中の 2 枚ぶん"),
            "{reserved}"
        );
        assert!(reserved.contains("1分ほど待って"), "{reserved}");
        // **予約を引いていても Windows 側が枚数を決めたなら、両方の数を出して Windows 側の
        // 文面で言う**（実装レビュー Fable 1）。「＝Windows 側の空き」は嘘になり、
        // 「1分待って」は待っても通らない
        let 引いた後 = SessionError::OutOfMemory {
            effective_mb: 2700,
            base_mb: 2800,
            limit: Limit::Windows,
            host_free_age_sec: Some(3),
            reserved: 1,
            estimate_mb: 780,
            headroom_mb: 2048,
        }
        .to_string();
        assert!(
            引いた後.contains(
                "使える空き 2700 MB＝Windows 側の空き 2800 MB（3 秒前に確認）から、\
                 起こしている途中の 1 枚ぶんを差し引いた値"
            ),
            "★両方の数を出していない: {引いた後}"
        );
        assert!(引いた後.contains("アプリを閉じる"), "{引いた後}");
        assert!(!引いた後.contains("1分ほど待って"), "{引いた後}");
        // **WSL でない機械の文面は以前の形を保つ**
        assert_eq!(
            文(Limit::Wsl, None),
            "メモリが足りないので起こし直せません（空き 1792 MB／1枚あたり 780 MB ＋ 残す余白 2048 MB）。\
             動いているセッションを終了させてから、もう一度押してください"
        );
    }

    /// 端末への書き込みは、声を持つ口だけを通ること（設計§10-3）。
    ///
    /// 送出の失敗に声を与えたのは `send_key` / `send_instruction` /
    /// `switch_permission_mode` の3つ。**直に呼ぶ道を増やすと、そこだけがまた
    /// 無音になる**——しかも「送ったのに効かない」という、いちばん理由の見えない形で。
    ///
    /// 到達可能性ではなく**綴りそのもの**を見るのは、`write_input` が公開の口で
    /// あり続ける必要があるため（`crate::link` のブラウザの打鍵が通る）。
    #[test]
    fn 印を探す窓はフッタ読みより厚い() {
        // `RingBuffer::since` は目印より後が上限を超えると**古いほうから捨てる**。
        // 印は貼り付けの直後（＝窓の先頭側）に出るので、フッタと同じ厚さだと
        // **送信のあいだに流れた出力に押し出される**（添付できているのに断られる）
        const { assert!(ATTACHMENT_TAIL > FOOTER_TAIL) };
        // フッタ側は**毎秒回る見張り**なので厚くしない。値ごと固定する
        assert_eq!(FOOTER_TAIL, 32 * 1024);
    }

    #[test]
    fn 端末への書き込みは声を持つ口だけを通る() {
        /// 許した綴り。**増やすときは、その口が失敗を残すことを確かめてから。**
        const 許した綴り: &[&str] = &[
            // 口そのもの
            "pub fn write_input(&self, bytes: &[u8]) -> anyhow::Result<()> {",
            "self.process.write_input(bytes)",
            // 声を持つ3つの口。**綴りごと持つ**——`self.write_input(..)` だけを
            // 見ると、`let _ =` で捨てる形が紛れ込んでも気づけない
            "if let Err(err) = self.write_input(bytes) {", // send_key
            "self.write_input(CYCLE_KEY)",                 // switch_permission_mode
            "self.write_input(&body)?;",                   // send_instruction
            "self.write_input(&submit)?;",                 // write_instruction_now
            // 確定と押し直し。**失敗は残る**——`?` で呼び手へ返り、`local.rs` /
            // `link.rs` が `ServerMessage::Error` へ移して画面まで運ぶ
            "self.write_input(input::SUBMIT.as_bytes())?;", // submit_and_watch
            "self.write_input(body)?;",                     // write_pieces
            // 巻き戻しの状態機械が1手ずつ送る口。失敗は呼び手（`rewind::run`）が
            // 結果の `ok:false` へ移して画面まで運ぶ
            "self.write_input(bytes)", // rewind::Terminal::press
        ];

        // **試験の側は数えない。** この検査自身が許した綴りを並べているので、
        // 切らないと自分の行を拾って必ず落ちる（台帳の走査と同じ規則）
        let source = include_str!("mod.rs");
        let 製品 = source
            .find("\n#[cfg(test)]")
            .map_or(source, |cut| &source[..cut]);

        let はみ出し: Vec<&str> = 製品
            .lines()
            .map(str::trim)
            .filter(|line| line.contains("write_input("))
            .filter(|line| !line.starts_with("//"))
            .filter(|line| !許した綴り.contains(line))
            .collect();

        assert!(
            はみ出し.is_empty(),
            "端末への書き込みが、声を持たない口から出ています:\n{}\n\
             `send_key` を通すか、失敗を残す口を新しく作って許した綴りへ足すこと",
            はみ出し.join("\n")
        );
    }

    #[test]
    fn リングバッファは容量を超えたら古いバイトから捨てる() {
        let mut ring = RingBuffer::new(8, 80, 24);
        ring.push(b"12345");
        assert_eq!(ring.bytes(), b"12345");
        assert_eq!(
            ring.snapshot(),
            b"12345",
            "捨てていなければ、下敷きを足さない"
        );

        ring.push(b"6789");
        assert_eq!(ring.len(), 8);
        assert_eq!(ring.bytes(), b"23456789", "先頭の 1 が押し出される");
    }

    #[test]
    fn 容量より大きい書き込みは末尾だけが残る() {
        let mut ring = RingBuffer::new(4, 80, 24);
        ring.push(b"abcdefghij");
        assert_eq!(ring.bytes(), b"ghij");
        assert_eq!(ring.len(), 4);
    }

    #[test]
    fn 空のリングバッファのスナップショットは空になる() {
        let ring = RingBuffer::new(16, 80, 24);
        assert!(ring.is_empty());
        assert!(ring.snapshot().is_empty());
    }

    const 案内: &str = "\u{23f5}\u{23f5} bypass permissions on \u{b7} 2 shells \u{b7} esc to interrupt \u{b7} \u{2190} 3 agents \u{b7} \u{2193} to manage";

    fn 変わった字だけを書く(row: u16, before: &str, after: &str) -> Vec<u8> {
        let before: Vec<char> = before.chars().collect();
        let mut out = String::from("\x1b[?25l");
        for (col, ch) in after.chars().enumerate() {
            if before.get(col) != Some(&ch) {
                out.push_str(&format!("\x1b[{row};{}H{ch}", col + 1));
            }
        }
        out.push_str("\x1b[K\x1b[?25h");
        out.into_bytes()
    }

    #[test]
    fn 古い出力を捨てた後でも書き直されていない字が抜けない() {
        let (cols, rows) = (100, 10);
        let mut ring = RingBuffer::new(4 * 1024, cols, rows);
        ring.push("\x1b[2J\x1b[4;1H────────────\x1b[5;1H❯ \x1b[6;1H────────────".as_bytes());
        ring.push(&変わった字だけを書く(7, "", 案内));
        for tick in 0..2_000 {
            ring.push(format!("\x1b[?25l\x1b[1;1H* Working {tick}\x1b[?25h").as_bytes());
        }
        let shifted = 案内.replace("2 shells", "1 shell");
        ring.push(&変わった字だけを書く(7, 案内, &shifted));

        assert!(ring.len() <= 4 * 1024);
        let 残りだけ = activity::render(&ring.bytes(), cols, rows);
        assert!(
            残りだけ.contains("esc to inter upt"),
            "この試験が、字の抜ける形を作れていない: {残りだけ}"
        );
        let 組み直した = activity::render(&ring.snapshot(), cols, rows);
        assert!(
            組み直した.contains(&shifted),
            "字が抜けている: {組み直した}"
        );
        assert!(!asking::is_asking(&組み直した));
        assert!(!activity::render(&ring.snapshot(), cols, rows).contains("inter upt"));
    }

    #[test]
    fn どこで捨てても全部を描いた画面と同じになる() {
        let (cols, rows) = (60, 12);
        for capacity in [257, 512, 1_000, 4_096] {
            let mut ring = RingBuffer::new(capacity, cols, rows);
            let mut whole = vt100::Parser::new(rows, cols, 0);
            for tick in 0..400u32 {
                let row = 1 + tick * 7 % 12;
                let color = 31 + tick % 6;
                let step = format!(
                    "\x1b[?25l\x1b[{row};{}H\x1b[{color}m読み込み {tick} 件\x1b[1mok\x1b[m\x1b[?25h",
                    1 + tick * 5 % 30
                );
                for part in step.as_bytes().chunks(7) {
                    ring.push(part);
                    whole.process(part);
                    let restored = activity::render_parser(&ring.snapshot(), cols, rows);
                    assert_eq!(
                        restored.screen().state_formatted(),
                        whole.screen().state_formatted(),
                        "容量 {capacity}・{tick} 回目"
                    );
                }
            }
        }
    }

    #[test]
    fn 捨てた後に大きさが変わっても控えた画面が付いてくる() {
        let mut ring = RingBuffer::new(64, 20, 4);
        ring.push(b"\x1b[1;1Hstays here");
        for tick in 0..40 {
            ring.push(format!("\x1b[?25l\x1b[2;1H{tick}\x1b[?25h").as_bytes());
        }
        ring.resize(40, 8);
        ring.push(b"\x1b[8;30Hcorner");
        for tick in 0..40 {
            ring.push(format!("\x1b[?25l\x1b[2;1H{tick}\x1b[?25h").as_bytes());
        }
        assert!(!String::from_utf8_lossy(&ring.bytes()).contains("corner"));
        let screen = activity::render(&ring.snapshot(), 40, 8);
        assert!(screen.contains("stays here"), "{screen}");
        assert!(screen.contains("corner"), "{screen}");
    }

    #[test]
    fn 別画面に切り替えた後で古い出力を捨てても別画面のまま組み直す() {
        let mut ring = RingBuffer::new(64, 20, 4);
        ring.push(b"main\x1b[?1049h\x1b[1;1Hpicker");
        for tick in 0..40 {
            ring.push(format!("\x1b[?25l\x1b[2;1H{tick}\x1b[?25h").as_bytes());
        }
        let restored = activity::render_parser(&ring.snapshot(), 20, 4);
        assert!(restored.screen().alternate_screen());
        assert!(restored.screen().contents().contains("picker"));
    }

    #[test]
    fn 目印より後に届いたぶんだけを取り出す() {
        // モデル切替の確認を探す範囲を限るための土台。ここが崩れると、
        // 前回の切替で出たダイアログの残骸に反応して端末へキーを送ってしまう
        let mut ring = RingBuffer::new(64, 80, 24);
        ring.push(b"Switch model?");
        let mark = ring.written();
        ring.push("新しい出力".as_bytes());

        let fresh = ring.since(mark, 64);
        assert_eq!(fresh, "新しい出力".as_bytes());
        assert!(
            !String::from_utf8_lossy(&fresh).contains("Switch model?"),
            "目印より前は見えてはいけない"
        );
    }

    #[test]
    fn 目印を打った直後は何も返らない() {
        let mut ring = RingBuffer::new(64, 80, 24);
        ring.push(b"abcde");
        let mark = ring.written();
        assert!(ring.since(mark, 64).is_empty());
    }

    #[test]
    fn 目印より後でも上限を超えたぶんは返らない() {
        let mut ring = RingBuffer::new(64, 80, 24);
        let mark = ring.written();
        ring.push(b"123456789");
        assert_eq!(ring.since(mark, 4), b"6789", "末尾から上限ぶんだけ");
    }

    #[test]
    fn 目印より後の一部が捨てられていたら残りが全部返る() {
        // 目印以降が容量を超えた場合。残っているバイトはすべて目印より後なので、
        // 全部返すのが正しい（過去を巻き込む心配は無い）
        let mut ring = RingBuffer::new(4, 80, 24);
        ring.push(b"ab");
        let mark = ring.written();
        ring.push(b"cdefgh");

        assert_eq!(ring.since(mark, 64), b"efgh");
    }

    #[test]
    fn 累計は捨てたぶんも数え続ける() {
        // len() は容量で頭打ちになるので、位置の目印には使えない
        let mut ring = RingBuffer::new(4, 80, 24);
        ring.push(b"abcdef");
        ring.push(b"gh");

        assert_eq!(ring.len(), 4);
        assert_eq!(ring.written(), 8, "1回で容量を超えた書き込みも数える");
    }

    /// 合流結果を順番に集めながら [`coalesce_stream`] を回す。
    async fn collect_merged(
        window: Duration,
        feed: impl FnOnce(mpsc::Sender<Vec<u8>>) -> tokio::task::JoinHandle<()>,
    ) -> Vec<Vec<u8>> {
        collect_both(window, feed).await.1
    }

    /// 合流前（タップ）と合流後（配信）の両方を集める。
    async fn collect_both(
        window: Duration,
        feed: impl FnOnce(mpsc::Sender<Vec<u8>>) -> tokio::task::JoinHandle<()>,
    ) -> (Vec<Vec<u8>>, Vec<Vec<u8>>) {
        let (tx, rx) = mpsc::channel(16);
        let tapped = Arc::new(Mutex::new(Vec::<Vec<u8>>::new()));
        let merged = Arc::new(Mutex::new(Vec::<Vec<u8>>::new()));

        let tap_sink = Arc::clone(&tapped);
        let sink = Arc::clone(&merged);
        let feeder = feed(tx);
        coalesce_stream(
            rx,
            window,
            move |chunk| {
                tap_sink
                    .lock()
                    .expect("ロックが壊れていない")
                    .push(chunk.to_vec());
            },
            move |bytes| {
                sink.lock()
                    .expect("ロックが壊れていない")
                    .push(bytes.to_vec());
            },
        )
        .await;
        feeder.await.expect("送信側が正常に終わること");

        let tapped = tapped.lock().expect("ロックが壊れていない").clone();
        let merged = merged.lock().expect("ロックが壊れていない").clone();
        (tapped, merged)
    }

    #[tokio::test]
    async fn 合流前のバイトは全量が順序どおり流れる() {
        // 設計§7-2。端末エミュレータはこちら側から食う。**合流の窓や上限で1バイトも
        // 落ちない**ことが、ANSI の状態機械を壊さない前提になっている
        let (tapped, merged) = collect_both(Duration::from_millis(8), |tx| {
            tokio::spawn(async move {
                for index in 0..64u8 {
                    tx.send(vec![index]).await.expect("送れること");
                }
            })
        })
        .await;

        let flat: Vec<u8> = tapped.concat();
        assert_eq!(
            flat,
            (0..64u8).collect::<Vec<u8>>(),
            "順序か全量が崩れている"
        );
        assert_eq!(
            flat,
            merged.concat(),
            "合流の前後で中身が食い違っている（どちらかが落としている）"
        );
    }

    #[tokio::test]
    async fn 窓の中に届いた細切れは1フレームにまとまる() {
        // CLI が1文字ずつ書いても、ブラウザへ送るフレームは1つで済むことの確認
        let merged = collect_merged(Duration::from_millis(50), |tx| {
            tokio::spawn(async move {
                for part in [b"a".as_slice(), b"b", b"c", b"d", b"e"] {
                    tx.send(part.to_vec()).await.expect("送信できること");
                }
            })
        })
        .await;

        assert_eq!(
            merged,
            vec![b"abcde".to_vec()],
            "5チャンクが1フレームになる"
        );
    }

    #[tokio::test]
    async fn 窓を越えて届いたものは別フレームになる() {
        let window = Duration::from_millis(20);
        let merged = collect_merged(window, |tx| {
            tokio::spawn(async move {
                tx.send(b"first".to_vec()).await.expect("送信できること");
                // 窓が閉じるのを十分に待ってから次を送る
                tokio::time::sleep(window * 5).await;
                tx.send(b"second".to_vec()).await.expect("送信できること");
            })
        })
        .await;

        assert_eq!(merged, vec![b"first".to_vec(), b"second".to_vec()]);
    }

    /// 申告は1回しか取り出せない。**取り出したら空になる。**
    ///
    /// 取り出すのは終了の確定（`on_exit`）で、そこは1本につき1回しか通らない。
    /// 残ってしまうと、次に立てた申告と見分けが付かなくなる。
    #[test]
    fn 申告は立てて取り出すと消える() {
        let cell = EndReportCell::default();
        cell.report(1_000, Some("resume".to_owned()));

        let taken = cell.take().expect("立てた申告が取り出せること");
        assert_eq!(taken.at, 1_000);
        assert_eq!(taken.reason.as_deref(), Some("resume"));

        assert!(cell.take().is_none(), "2度目は空であること");
    }

    /// 取り消しは**空振りしてよい**。
    ///
    /// 申告が立っていないセッションにもフックは届き続けるので、ここが騒ぐと
    /// 1件ごとに何かをすることになる。
    #[test]
    fn 立っていない申告を取り消しても何も起きない() {
        let cell = EndReportCell::default();

        assert!(cell.clear().is_none(), "立てていないので何も返らないこと");
        assert!(
            cell.take().is_none(),
            "取り消しても状態は空のままであること"
        );
    }

    /// 猶予の**境目の直前では下ろさない**。
    ///
    /// 早く下ろすと、終了処理に手間取っている CLI の終了が「誰も意図していない異常終了」
    /// として出る。境目そのものは「過ぎた」に含めない。
    #[test]
    fn 猶予の境目までは申告を残す() {
        let cell = EndReportCell::default();
        cell.report(1_000, None);

        assert!(
            cell.take_older_than(1_000, 1).is_none(),
            "経っていないので残ること"
        );
        assert!(
            cell.take_older_than(2_000, 1).is_none(),
            "境目ちょうどでは残ること"
        );
        assert!(
            cell.take().is_some(),
            "残っていた申告は、まだ器の中にあること"
        );
    }

    /// 猶予を過ぎたら下ろす。**下ろしたら空になる。**
    #[test]
    fn 猶予を過ぎた申告は下ろされる() {
        let cell = EndReportCell::default();
        cell.report(1_000, Some("clear".to_owned()));

        let taken = cell
            .take_older_than(2_001, 1)
            .expect("猶予を過ぎたら取り出せること");
        assert_eq!(taken.reason.as_deref(), Some("clear"));

        assert!(
            cell.take_older_than(9_999, 1).is_none(),
            "下ろしたあとは空であること"
        );
    }

    // ---- 量子化の関門（コンテキスト残量設計§3）------------------------------
    //
    // **外すと洪水が戻る唯一の歯止め**なので、判定そのものを落とす。
    // `Session` を組み立てずに済むよう、判定は純関数に分けてある。

    /// まだ何も届いていないカード1枚。
    fn 空のカード() -> SessionMeta {
        SessionMeta {
            card_id: CardId::new(),
            project: ProjectId("/p".to_string()),
            claude_session_id: None,
            resumed_from: None,
            permission_mode: None,
            model: None,
            model_label: None,
            model_requested: None,
            status: SessionStatus::Working,
            stopped_from: None,
            subagent_active: 0,
            last_activity_at: 1,
            last_assistant_message: None,
            created_at: 1,
            hooks_seen: false,
            agent_id: None,
            agent_connected: true,
            account: None,
            toml_account: None,
            session_title: None,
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

    fn 使用率(percentage: u8, tokens: u64) -> ContextUsage {
        ContextUsage {
            used_percentage: percentage,
            total_input_tokens: tokens,
            context_window_size: 1_000_000,
        }
    }

    /// 3秒ごとに届いても、画面が変わらないなら先へ進めないこと。
    ///
    /// **ここが書き込み回数を止める唯一の歯止めである。** モデル名の報告が洪水に
    /// ならないのは値がめったに動かないからで、使用率は会話のたびに動く。
    #[test]
    fn 整数パーセントが同じなら報告しない() {
        let 前 = 使用率(24, 241_500);
        let 今 = 使用率(24, 241_500);

        assert!(
            !display_form_moved(Some(&前), Some(&今), context_display_form),
            "同じ表示なら先へ進めないこと"
        );
    }

    /// 表示が変わったなら、必ず先へ進むこと。
    #[test]
    fn 整数パーセントが変わったら報告する() {
        let 前 = 使用率(24, 241_500);
        let 今 = 使用率(25, 250_000);

        assert!(
            display_form_moved(Some(&前), Some(&今), context_display_form),
            "表示が変わったら先へ進むこと"
        );
    }

    /// **鍵に実数が入っていないことの証拠。**
    ///
    /// 実数の表示粒度は 0.1k なので、鍵へ入れると 100 トークン動くたびに報告が走り、
    /// 関門がほとんど効かなくなる。**トークン数だけが動いた報告は落とす。**
    ///
    /// この検査は、鍵を `(used_percentage, total_input_tokens)` にした版で
    /// **落ちることを確かめてある**（設計§13「足した検査はわざと壊して確かめる」）。
    #[test]
    fn トークン数だけ動いても報告しない() {
        let 前 = 使用率(24, 241_500);
        // 同じ 24% のまま、トークンだけ 8,000 増えた。画面の主役は変わらない
        let 今 = 使用率(24, 249_500);

        assert!(
            !display_form_moved(Some(&前), Some(&今), context_display_form),
            "トークン数は鍵に入れない（入れると関門が効かなくなる）"
        );
    }

    /// 「まだ分からない」との行き来は、画面が変わるので報告すること。
    ///
    /// `/compact` の直後に一度 `None` へ戻るのは正常な経路で、そこも配る必要がある。
    #[test]
    fn まだ分からないとの行き来は報告する() {
        let ある = 使用率(24, 241_500);

        assert!(
            display_form_moved(None, Some(&ある), context_display_form),
            "最初の値が届いたら報告すること"
        );
        assert!(
            display_form_moved(Some(&ある), None, context_display_form),
            "compact で分からなくなったら報告すること"
        );
        assert!(
            !display_form_moved::<ContextUsage, (u8, u64)>(None, None, context_display_form),
            "分からないままなら報告しないこと"
        );
    }

    /// **関門が値ごとに置ける形になっていること**（設計§12）。
    ///
    /// 相乗り側は費用を足すが、あちらは**毎ターン動く小数**なのでそのままでは鍵に
    /// できない。鍵の作り方だけを差し替えれば別の粒度を当てられる、という形を守る。
    #[test]
    fn 鍵の作り方を差し替えれば別の粒度を当てられる() {
        // 例：小数第2位までに丸めた費用を鍵にする（相乗り側が使う形）
        let 費用の表示形 = |cost: &f64| (cost * 100.0).round() as i64;

        let 前 = 0.123_4_f64;
        let 今 = 0.123_9_f64;
        assert!(
            !display_form_moved(Some(&前), Some(&今), 費用の表示形),
            "丸めた表示が同じなら先へ進めないこと"
        );

        let 動いた = 0.128_f64;
        assert!(
            display_form_moved(Some(&前), Some(&動いた), 費用の表示形),
            "丸めた表示が変われば先へ進むこと"
        );
    }

    /// **実数は、パーセントが動いたときに一緒に運ばれること**（設計§3）。
    ///
    /// 鍵に入れないので**実数だけが動いた報告は落ちる**が、落とすのと**持っていかない**
    /// のは別である。パーセントが動いたときは、**そのときの実数ごと**入れ替わること。
    ///
    /// ここは `Session` を組み立てずに落とせるよう、`state::apply` と同じく
    /// `&mut SessionMeta` を受ける純関数（`store_context_usage_into`）を直に呼ぶ。
    #[test]
    fn 実数はパーセントが動いたときに一緒に運ばれる() {
        let mut meta = 空のカード();
        assert!(
            store_context_usage_into(&mut meta, Some(使用率(24, 241_500))),
            "最初の値は控えること"
        );
        assert_eq!(
            meta.context_usage.map(|u| u.total_input_tokens),
            Some(241_500)
        );

        // 実数だけ動いた報告は落ちる。**控えている値も動かない**
        assert!(!store_context_usage_into(
            &mut meta,
            Some(使用率(24, 249_500))
        ));
        assert_eq!(
            meta.context_usage.map(|u| u.total_input_tokens),
            Some(241_500),
            "落とした報告の実数を控えてはいけない（画面は動いていないため）"
        );

        // パーセントが動いたら、そのときの実数ごと入れ替わる
        assert!(store_context_usage_into(
            &mut meta,
            Some(使用率(25, 250_000))
        ));
        assert_eq!(
            meta.context_usage
                .map(|u| (u.used_percentage, u.total_input_tokens)),
            Some((25, 250_000)),
            "パーセントが動いたら実数も一緒に新しくなること"
        );
    }

    fn 窓(name: &str, 割合: u8, リセット: i64) -> protocol::RateLimitWindow {
        use protocol::RateLimitWindow;
        RateLimitWindow {
            name: name.to_string(),
            used_percentage: 割合,
            resets_at: リセット,
        }
    }

    fn 上限(windows: Vec<protocol::RateLimitWindow>) -> RateLimits {
        RateLimits { windows }
    }

    fn 費用(usd_cents: i64, api_ms: u64, all_ms: u64, 追加: u64, 削除: u64) -> SessionCost {
        SessionCost {
            total_cost_cents: usd_cents,
            total_api_duration_ms: api_ms,
            total_duration_ms: all_ms,
            total_lines_added: 追加,
            total_lines_removed: 削除,
        }
    }

    /// 使用上限も、画面が変わらないなら先へ進めないこと。
    ///
    /// **ここは1件目より効きが弱い。** `rate_limits` は PC の状態なので、同じ値が
    /// セッションの数だけ独立して届く。この関門は**そのうち1本ぶんしか止められない**
    /// （PC ごとに束ねるのはフェーズ3 のサーバ側）。
    #[test]
    fn 使用上限が同じなら報告しない() {
        let 前 = 上限(vec![窓("five_hour", 41, 1_757_000_000)]);
        let 今 = 上限(vec![窓("five_hour", 41, 1_757_000_000)]);

        assert!(
            !display_form_moved(Some(&前), Some(&今), rate_limits_display_form),
            "同じ表示なら先へ進めないこと"
        );
    }

    /// **窓ごとに「そのセッションの中で動いたか」を見る**（`windows_to_report` の doc）。
    ///
    /// 休んでいるセッションの5時間の窓が期限で消えると、7日の窓は古いまま便に載ろうとする。
    /// それをそのまま運ぶと、サーバの後勝ちが、動いているセッションの新しい 7日の値を
    /// 古い値で上書きする。
    #[test]
    fn 窓が消えただけの報告は運ばない() {
        let 前 = 上限(vec![
            窓("five_hour", 41, 1_757_000_000),
            窓("seven_day", 38, 1_757_400_000),
        ]);
        // 5時間の窓が期限で落ちた。7日の窓は動いていない
        let 今 = 上限(vec![窓("seven_day", 38, 1_757_400_000)]);

        assert_eq!(windows_to_report(Some(&前), &今, false), None);
    }

    #[test]
    fn 動いた窓だけを運び_動いていない窓の古い値は運ばない() {
        let 前 = 上限(vec![
            窓("five_hour", 41, 1_757_000_000),
            窓("seven_day", 38, 1_757_400_000),
        ]);
        // 5時間の窓だけが動いた。7日の窓は、このセッションでは古いまま
        let 今 = 上限(vec![
            窓("five_hour", 43, 1_757_000_000),
            窓("seven_day", 38, 1_757_400_000),
        ]);

        assert_eq!(
            windows_to_report(Some(&前), &今, false),
            Some(上限(vec![窓("five_hour", 43, 1_757_000_000)]))
        );
    }

    #[test]
    fn 窓が切り替わったら運ぶ_使用率が同じでも() {
        let 前 = 上限(vec![窓("five_hour", 41, 1_757_000_000)]);
        let 今 = 上限(vec![窓("five_hour", 41, 1_757_018_000)]);

        assert_eq!(windows_to_report(Some(&前), &今, false), Some(今));
    }

    #[test]
    fn そのセッションの最初の報告は全部の窓を運ぶ() {
        let 今 = 上限(vec![
            窓("five_hour", 41, 1_757_000_000),
            窓("seven_day", 38, 1_757_400_000),
        ]);

        assert_eq!(windows_to_report(None, &今, false), Some(今));
    }

    /// ログインが変わると、サーバは保管を入れ替える。**窓の一部だけを運ぶと、入れ替えた
    /// あとに他の窓が空になる**。
    #[test]
    fn ログインが変わったときは動いていない窓も運ぶ() {
        let 前 = 上限(vec![
            窓("five_hour", 41, 1_757_000_000),
            窓("seven_day", 38, 1_757_400_000),
        ]);
        let 今 = 上限(vec![
            窓("five_hour", 43, 1_757_000_000),
            窓("seven_day", 38, 1_757_400_000),
        ]);

        assert_eq!(windows_to_report(Some(&前), &今, true), Some(今));
    }

    /// **サーバの「後勝ち」を成り立たせている前提**（`merge_rate_limits` の doc）。
    ///
    /// 休んでいるセッションは、最後に知った古い値を `statusLine` の周期ごとに送り続ける。
    /// **それが関門で落ちて外へ出ない**なら、サーバへ届くのは「使用率が動いた」報告だけで、
    /// リセットで下がった値が古い値に負けることは無い。
    #[test]
    fn 休んでいるセッションが古い値を送り続けても報告しない() {
        let 週 = |割合| 上限(vec![窓("seven_day", 割合, 1_757_400_000)]);
        let mut 休んでいる = 空のカード();
        let mut 動いている = 空のカード();

        // 週の上限に達して止まった。どちらも最初の1回だけは出る
        assert!(store_rate_limits_into(&mut 休んでいる, Some(週(100))));
        assert!(store_rate_limits_into(&mut 動いている, Some(週(100))));

        // リセットを使った。API を呼べた片方だけが、新しい値を受け取る
        assert!(
            store_rate_limits_into(&mut 動いている, Some(週(0))),
            "下がった値は報告すること"
        );

        // 休んでいるほうは古い 100% を送り続ける。**1回も外へ出てはいけない**
        for 回 in 1..=5 {
            assert!(
                !store_rate_limits_into(&mut 休んでいる, Some(週(100))),
                "{回}回目：休んでいるセッションの古い値が外へ出ている（サーバの後勝ちが負ける）"
            );
        }
    }

    /// **`resets_at` が鍵に入っていることの証拠**（設計「表示形」の表）。
    ///
    /// **窓が切り替わると、パーセントが偶然同じでも別の窓である。** 入れ忘れると
    /// 切替を配り落とし、**画面には古い窓のリセット時刻が残り続ける**。
    ///
    /// この検査は、鍵から `resets_at` を外した版で**落ちることを確かめてある**
    /// （設計§13「足した検査はわざと壊して確かめる」）。
    #[test]
    fn 割合が同じでもリセット時刻が違えば報告する() {
        // 5時間の窓が切り替わった。偶然どちらも 41%
        let 前 = 上限(vec![窓("five_hour", 41, 1_757_000_000)]);
        let 今 = 上限(vec![窓("five_hour", 41, 1_757_018_000)]);

        assert!(
            display_form_moved(Some(&前), Some(&今), rate_limits_display_form),
            "resets_at を鍵に入れること（外すと窓の切替を配り落とす）"
        );
    }

    /// **窓の本数を固定していないことの証拠**（設計「窓の本数を固定しない」）。
    ///
    /// 実機で来るのは2本だけだが、`spend_limit` は構成次第で現れる。**既知の2本だけを
    /// 見る鍵にすると、3本目が増えても減っても画面が動かない。**
    ///
    /// **材料を2本以上にしてある。** 1本の材料で「並びが出る」を確かめても、
    /// 本数が固定された実装でも通ってしまう（テスト計画「材料が足りない形」）。
    #[test]
    fn 窓の本数が変われば報告する() {
        let 二本 = 上限(vec![
            窓("five_hour", 41, 1_757_000_000),
            窓("seven_day", 63, 1_757_400_000),
        ]);
        let 三本 = 上限(vec![
            窓("five_hour", 41, 1_757_000_000),
            窓("seven_day", 63, 1_757_400_000),
            窓("spend_limit", 8, 1_757_900_000),
        ]);

        assert!(
            display_form_moved(Some(&二本), Some(&三本), rate_limits_display_form),
            "窓が増えたら報告すること"
        );
        assert!(
            display_form_moved(Some(&三本), Some(&二本), rate_limits_display_form),
            "窓が減ったら報告すること"
        );

        // **名前も鍵に入っていること。** 本数と数字が同じで名前だけ違う形
        let 名前違い = 上限(vec![
            窓("five_hour", 41, 1_757_000_000),
            窓("spend_limit", 63, 1_757_400_000),
        ]);
        assert!(
            display_form_moved(Some(&二本), Some(&名前違い), rate_limits_display_form),
            "名前が違えば別の窓である"
        );
    }

    /// **費用と使用上限が、互いの控えに手を出さないことの証拠**（テスト計画フェーズ1）。
    ///
    /// **費用は毎ターン動く。** 2つを1つの関門にまとめると、費用が動くたびに使用上限の
    /// 便が飛び、**関門があっても3秒ごとに配ることになる**。
    ///
    /// # 返り値を見るだけでは、まとめた実装を捕まえられない
    ///
    /// 便の有無だけを見る検査にすると、**2つを1つの関門にまとめた実装でも通る**
    /// ——呼ぶたびに両方の値を渡すので、まとめた鍵でも同じ判定になる。
    /// **だから「互いの控えに手を出さない」を見る。** まとめた実装は必ず両方を書くので、
    /// 片方を動かしたときにもう片方が書き換わる。
    #[test]
    fn 費用と使用上限は互いの控えに手を出さない() {
        let 最初の上限 = 上限(vec![窓("five_hour", 41, 1_757_000_000)]);
        let mut meta = 空のカード();
        assert!(
            store_rate_limits_into(&mut meta, Some(最初の上限.clone())),
            "最初の値は控えること"
        );
        assert!(store_cost_into(&mut meta, Some(費用(0, 0, 0, 0, 0))));

        // **費用だけが動いた。** 使用上限の控えは1バイトも動かないこと
        assert!(
            store_cost_into(&mut meta, Some(費用(42, 1_000, 2_000, 10, 3))),
            "費用が動いたら費用の側は報告すること"
        );
        assert_eq!(
            meta.rate_limits.as_ref(),
            Some(&最初の上限),
            "費用の関門が使用上限の控えを触ってはいけない"
        );
        assert!(
            !store_rate_limits_into(&mut meta, Some(最初の上限.clone())),
            "費用が動いても使用上限の便は出さないこと"
        );

        // **逆も見る。** 使用上限だけが動いたとき、費用の控えが動かないこと
        let 控えた費用 = meta.cost;
        assert!(store_rate_limits_into(
            &mut meta,
            Some(上限(vec![窓("five_hour", 42, 1_757_000_000)]))
        ));
        assert_eq!(
            meta.cost, 控えた費用,
            "使用上限の関門が費用の控えを触ってはいけない"
        );
    }

    /// 費用も、画面が変わらないなら先へ進めないこと。
    ///
    /// **合計はセント単位**なので、**1セントに満たない違いでは動かない**。
    #[test]
    fn 費用の表示が同じなら報告しない() {
        let mut meta = 空のカード();
        assert!(store_cost_into(
            &mut meta,
            Some(費用(42, 1_000, 2_000, 10, 3))
        ));
        assert!(
            !store_cost_into(&mut meta, Some(費用(42, 1_000, 2_000, 10, 3))),
            "同じ表示なら先へ進めないこと"
        );
        assert!(
            store_cost_into(&mut meta, Some(費用(43, 1_000, 2_000, 10, 3))),
            "1セント動いたら報告すること"
        );
    }

    /// 「まだ分からない」へ戻ると、控えていた値も消えること（`/compact` の直後）。
    #[test]
    fn compactで分からなくなったら控えも消える() {
        let mut meta = 空のカード();
        assert!(store_context_usage_into(
            &mut meta,
            Some(使用率(24, 241_500))
        ));

        assert!(
            store_context_usage_into(&mut meta, None),
            "分からなくなったことも画面が変わるので報告すること"
        );
        assert_eq!(
            meta.context_usage, None,
            "古い値を残すと、畳んだ直後に前の使用率が出てしまう"
        );
    }

    /// **パーセントを自分で計算し直していないこと**（設計§3）。
    ///
    /// 分子と分母は両方届くので割ろうと思えば割れるが、割ると**丸めが二重になり**
    /// `/context` の表示と1ずれる。要件の完了条件が「`/context` の見出しと一致する」
    /// なので、ここがそのまま合否になる。
    ///
    /// 割り算の結果（`241500 / 1000000` = 24%）と**わざと違う割合**を渡し、
    /// **渡した側が残る**ことを見る。
    #[test]
    fn 割合はCLIが寄越した値をそのまま使う() {
        let 届いた = ContextUsage {
            // 分子・分母から割れば 24% になるが、CLI は 31% と言っている
            used_percentage: 31,
            total_input_tokens: 241_500,
            context_window_size: 1_000_000,
        };

        assert_eq!(
            context_display_form(&届いた).0,
            31,
            "自分で割り直さず、CLI が寄越した値をそのまま使うこと"
        );
    }

    /// **分母だけが変わった報告を、関門が落とさないこと**（レビュー対応 対応7）。
    ///
    /// 会話がほぼ空（0〜1%）の状態でモデルを切り替えると踏む。`statusLine` は新しい
    /// 分母を寄越すが、パーセントは 0→0 のままなので、鍵にパーセントしか入っていないと
    /// 報告が落ちる——**`ModelPicker` は新しいモデルを示すのに、ゲージ横は古い分母を
    /// 出し続ける。**
    #[test]
    fn 分母だけ変わった報告は落とさない() {
        let 切替前 = ContextUsage {
            used_percentage: 0,
            total_input_tokens: 0,
            context_window_size: 200_000,
        };
        let 切替後 = ContextUsage {
            used_percentage: 0,
            total_input_tokens: 0,
            // 拡張コンテキストのモデルへ切り替えた
            context_window_size: 1_000_000,
        };

        assert!(
            display_form_moved(Some(&切替前), Some(&切替後), context_display_form),
            "パーセントが同じでも、分母が変われば報告すること"
        );
    }

    /// **分母も同じなら、これまでどおり落ちること**（関門が効いていること）。
    ///
    /// 分母を鍵へ入れたせいで関門が素通しになっていないかを見る。分母は
    /// モデルを切り替えたときしか動かないので、3秒ごとの配信は戻らない。
    #[test]
    fn 分母もパーセントも同じなら落ちる() {
        let 同じ = ContextUsage {
            used_percentage: 24,
            total_input_tokens: 240_000,
            context_window_size: 1_000_000,
        };
        // **実数だけが動いた形。** 鍵に分子は入っていないので落ちる
        let 実数だけ動いた = ContextUsage {
            total_input_tokens: 241_500,
            ..同じ
        };

        assert!(
            !display_form_moved(Some(&同じ), Some(&実数だけ動いた), context_display_form),
            "パーセントと分母が同じなら、実数が動いても落ちること"
        );
    }

    #[test]
    fn 出どころの照合は本体とサブエージェントの下だけを通す() {
        let 本体 = "/p/9115e772.jsonl";
        assert!(transcript_source_belongs_to(本体, 本体), "本体そのもの");
        assert!(
            transcript_source_belongs_to(本体, "/p/9115e772/subagents/agent-a7b850ae4.jsonl"),
            "サブエージェントのファイル"
        );
        assert!(
            !transcript_source_belongs_to(本体, "/p/aaaaaaaa.jsonl"),
            "別のセッションのファイル"
        );
        assert!(
            !transcript_source_belongs_to(本体, "/p/aaaaaaaa/subagents/agent-a7b850ae4.jsonl"),
            "別のセッションのサブエージェントのファイル"
        );
        assert!(
            !transcript_source_belongs_to(本体, "/p/9115e772/subagents/deeper/agent-a.jsonl"),
            "subagents の下の更に下は持ち物ではない"
        );
        assert!(
            !transcript_source_belongs_to(本体, "/q/9115e772/subagents/agent-a7b850ae4.jsonl"),
            "別のフォルダの同名のセッション"
        );
    }

    #[test]
    fn 正常終了と読むのは名乗りが起動しきる前でなく終了コードも0でないとき以外() {
        for exit_ok in [false, true] {
            for expected in [false, true] {
                for reported in [false, true] {
                    for failed_to_start in [false, true] {
                        let 期待 = exit_ok || expected || (reported && !failed_to_start);
                        assert_eq!(
                            ended_ok(exit_ok, expected, reported, failed_to_start),
                            期待,
                            "終了コード0={exit_ok} 終わらせた={expected} 名乗った={reported} \
                             起動しきる前={failed_to_start}"
                        );
                    }
                }
            }
        }
        assert!(
            !ended_ok(false, false, true, true),
            "★起動しきる前に名乗って非ゼロで落ちたものが、正常終了に見えている"
        );
        assert!(
            ended_ok(false, false, true, false),
            "★起動しきったあとの `/exit` 相当（名乗って非ゼロ）が、異常終了に見えている"
        );
    }
}
