//! ダッシュボードから編集する設定の読み書き（セルフホスト化設計§13-3）。
//!
//! # なぜファイルではなく DB なのか
//!
//! 線引きは「**接続と機械に属するものはファイル、利用体験に属するものは DB**」（§13-1）。
//! 履歴の同期間隔や画面の更新間隔は利用者がその日の回線に合わせて変える値で、
//! 設定ファイルを開かせるものではない。要件3-2・5-3 の「設定は保存され、アプリを
//! 閉じても引き継がれる」はこちら側で満たす。
//!
//! # 既定値は「行が無い」ことで表す
//!
//! 起動時に既定値を書き込む方式は採らない。書いてしまうと、**後で既定を変えたときに
//! 既存の環境だけ古い値に取り残される**（利用者が選んだ値なのか、昔の既定なのかを
//! 区別できない）。行が無い＝まだ選んでいない、として読むときに埋める。
//!
//! 設定画面からの操作はフェーズ5、接続中セッションホストへの即時反映（SetIntervals）は
//! フェーズ3。ここは置き場所と読み書きだけを用意する。

use super::entity::settings;
use sea_orm::sea_query::OnConflict;
use sea_orm::{ActiveValue::Set, ColumnTrait, DatabaseConnection, DbErr, EntityTrait, QueryFilter};
use uuid::Uuid;

/// 履歴を送る間隔（秒）。選択肢は 5 / 10 / 20 / 60。
pub const SYNC_INTERVAL_SECS: &str = "sync_interval_secs";
pub const DEFAULT_SYNC_INTERVAL_SECS: u64 = 20;

/// 画面を送る間隔（ミリ秒）。選択肢は 50 / 300 / 1000 / 5000 / 10000 / 20000。
pub const SCREEN_INTERVAL_MS: &str = "screen_interval_ms";
pub const DEFAULT_SCREEN_INTERVAL_MS: u64 = 20_000;

/// 端末のスクロールバック行数。
pub const SCROLLBACK_LINES: &str = "scrollback_lines";
pub const DEFAULT_SCROLLBACK_LINES: u64 = 1_000;

/// 起動時の権限モードの「既定の選択」を「全承認をスキップ」にするか。
///
/// **アカウントスコープ**。LAN パスワードや更新確認と違い、サーバ全体で1つにしない——
/// 「起動フォームの既定をどちらにするか」は完全に利用体験の話で、他人に影響しない。
///
/// **行が無いことに意味がある**（持ち出し設計§3）。まだ画面から触っていない間は
/// PC 側が持っている値（`config.toml` ／ 名乗り）を初期値として使う。ここに行ができた
/// 時点で、以後はこちらが正になる。
pub const ALWAYS_BYPASS_PERMISSIONS: &str = "always_bypass_permissions";
pub const DEFAULT_ALWAYS_BYPASS_PERMISSIONS: bool = false;

/// PJT の枠を足したときに、続けてセッションを1本起こすか（イシューグループ_2026_0805_0514
/// 設計§12）。
///
/// **アカウントスコープ**。`always_bypass_permissions` と同じで、起動の入口をどう使うかは
/// 完全に利用体験の話になる。
///
/// 既定は `false`。枠を足すことと、そこで作業を始めることは別の意思なので、
/// **押していない側を既定にする**。ON にすると「追加したのに何も起きない」という
/// 手間が1回減り、OFF のままなら枠だけが増える。
///
/// 起こすときに権限モードは渡さない。既定に従うのは PC 側の既存の経路で、
/// モードを選んで起こしたい場合は枠の「+」を押す（そちらには選択が付く）。
pub const PROJECT_AUTOSTART_SESSION: &str = "project_autostart_session";
pub const DEFAULT_PROJECT_AUTOSTART_SESSION: bool = false;

/// この PC で起こすセッションを「軽いモード」で起こすか（エージェントの仮置き・利用者未承認）。
///
/// **アカウントスコープ**。`always_bypass_permissions` と同じ型で、起動の入口をどう使うかの話。
///
/// オンだと claude の起動引数へ `--setting-sources project,local` を足し、ユーザースコープ
/// （`~/.claude/` のグローバル設定）の MCP サーバ・プラグイン・フック・スキル・サブエージェント・
/// コマンド・権限・`CLAUDE.md` を読まない。代わりに1セッションあたりのメモリが大きく減る。
///
/// 既定は `false`。**外れるものが多いので、押していない側を既定にする。**
/// 効くのは**この PC（ローカルモード）で起こすセッションだけ**で、別の PC のセッションホストへは
/// 届けない。起動済みのセッションには効かず、起こし直したときから効く。
pub const LIGHT_SESSIONS: &str = "light_sessions";
pub const DEFAULT_LIGHT_SESSIONS: bool = false;

/// 一覧のカードの動きを、どこまで静めるか（カード設計§9-5-2）。
///
/// **アカウントスコープ**。`project_autostart_session` と同じで、画面をどう見たいかは
/// 完全に利用体験の話になる。前庭障害・光過敏は**端末ではなく人に属する**ので、
/// ブラウザごとではなくアカウントに紐づけるほうが意味に合う。
///
/// **OS の「動きを減らす」設定だけでは規範を満たさない**（WCAG 2.2.2 は画面の中の
/// 停止手段を要求しており、達成手段の一覧に OS 設定は1つも入っていない）。しかも
/// 入力待ちの明滅は、規格の用語では「動き」に当たらないので OS 設定では原理的に
/// 片付かない。だから画面の中に道を1つ置く。
///
/// 3段にしてあるのは、一時停止ボタン1つだと「全部止める」しかないため——
/// **止めると承認待ちまで止まり**、いちばん見つけたいものの合図を失う。
pub const MOTION_QUIET: &str = "motion_quiet";
/// 既定は「賑やか」。**画を変えない**——12枚の輪が回る画面は要望そのもの（§9-6-2）。
pub const DEFAULT_MOTION_QUIET: &str = "lively";
/// 入れてよい3段。`calm` は作業中の回転だけを止め、`still` はすべてを止める。
///
/// 綴りは画面が出す `data-quiet` と揃えてある（§9-5-3）。**賑やかは属性を出さない**
/// ので、`lively` は DOM に現れない。
pub const MOTION_QUIET_CHOICES: [&str; 3] = ["lively", "calm", "still"];

/// LAN 開放時の共有パスワード（argon2 ハッシュ）。**サーバ全体スコープ**（設計§8-3）。
pub const LAN_PASSWORD_HASH: &str = "lan_password_hash";

/// 新しい版が出ていないか見に行くか。**サーバ全体スコープ**（CICD 設計§8）。
///
/// アカウント単位に持たない。更新すれば全員に効くので、片方が切ったのに
/// **もう片方の画面にボタンが出る**という食い違いが生まれる。
///
/// 既定は「見に行く」。**見に行くだけ**で、取ってくることも入れ替えることもしない。
pub const UPDATE_CHECK_ENABLED: &str = "update_check_enabled";
pub const DEFAULT_UPDATE_CHECK_ENABLED: bool = true;

/// ファイル閲覧の上限（バイト）。**サーバ全体スコープ**（`ファイル閲覧の上限を設定から変え、
/// 大きいものは流し読みする` 設計§6-1。`lan_password_hash`・`update_check_enabled` と同じ行）。
///
/// 行が無ければ起動の形の既定（[`crate::file_view`]）。値は
/// [`protocol::fs::FILE_VIEW_LIMIT_CHOICES`] の16個のどれかだけを通す。
///
/// # なぜ持ち出し（[`ACCOUNT_KEYS`]）に入れないのか
/// 転送の費用を払うのはサーバの持ち主である。アカウントの書き出しに乗せると、別の構成へ
/// 読み込んだ人が**その構成の上限を動かせる**。
pub const FILE_VIEW_MAX_BYTES: &str = "file_view_max_bytes";

/// 入力欄（とメモ）から送る画像1枚の上限（バイト）。**サーバ全体スコープ**（追加要件）。
///
/// 行が無ければ [`protocol::fs::DEFAULT_IMAGE_UPLOAD_MAX_BYTES`]。値は
/// [`protocol::fs::IMAGE_UPLOAD_LIMIT_CHOICES`] の5つのどれかだけを通す。
///
/// # なぜ持ち出し（[`ACCOUNT_KEYS`]）に入れないのか
/// [`FILE_VIEW_MAX_BYTES`] と同じ。大きい本文を受けるメモリと転送の負担はサーバの持ち主が払う。
pub const IMAGE_UPLOAD_MAX_BYTES: &str = "image_upload_max_bytes";

/// メモを残しておく日数（メモ設計§11-2）。**行が無ければ既定。**
///
/// **既定はファイル側（`config.rs` の添付の保持日数）と同じ 90 日**にしてある。
/// 添付はファイルなので PC 側、メモは記録なのでサーバ側——**置き場所は別だが、
/// 利用者から見れば同じ「3か月で消える」なので、数字を揃えないと嘘になる。**
pub const MEMO_RETENTION_DAYS: &str = "memo_retention_days";
pub const DEFAULT_MEMO_RETENTION_DAYS: u64 = 90;

/// メモが抱える画像の合計の上限（メモ設計§11-2）。**使うのは画像のフェーズから。**
///
/// 先に置いてあるのは、**要件10 が期間と容量を1組で「設定で調整可能」と定めている**
/// ため。片方だけ設定画面に出ると、もう片方は変えられない値に見える。
pub const MEMO_MAX_BYTES: &str = "memo_max_bytes";
pub const DEFAULT_MEMO_MAX_BYTES: u64 = 1024 * 1024 * 1024;

/// 書き込みを許可する場所の一覧（ファイルビュアにエディタ機能を追加 設計§3-5）。
///
/// **既定は空。** 空でも「開いている PJT の配下」はコードの側が常に足すので
/// （[`protocol::path::effective_roots`]）、**空＝どこへも書けない、ではない。**
/// 逆に**空を「全部許可」と読んではいけない**——設定を書き忘れた利用者が、
/// いちばん緩い状態で使うことになる。
///
/// # なぜ持ち出し（[`ACCOUNT_KEYS`]）に入れないのか
///
/// **値が機械ごとに違う意味を持つから。** ほかのアカウント設定は真偽や数値で、
/// どの機械へ持って行っても同じ意味になる。**ここに入るのは絶対パスである。**
///
/// 別の機械へ持ち出して読み込むと、**そこには存在しない場所や、まったく別の中身の
/// 場所へ書き込みを許すことになる。** 設定の持ち出しで**書ける範囲が黙って広がる**のは、
/// 利用者が意図しようのない広がり方なので、構造的に起こらないようにしてある。
pub const WRITABLE_ROOTS: &str = "writable_roots";

/// 拡張子ごとに、開いたときどちらで始めるか（ファイルビュアにエディタ機能を追加 要件③）。
///
/// 形は **拡張子（小文字・先頭の `.` を含まない）→ `"viewer"` か `"editor"`**。
/// **既定は空**で、載っていない拡張子は種別から導く（`md` ／ `html` ／ `svg` はビュアー、
/// それ以外はエディタ）——要件の「設定無しの拡張子はエディタ」がそれに当たる。
///
/// # こちらは持ち出し（[`ACCOUNT_KEYS`]）に入れる
///
/// [`WRITABLE_ROOTS`] を外したのは**中身が絶対パスで、機械ごとに別の場所を指す**
/// からだった。**こちらは拡張子と見せ方の対応**で、どの機械でも同じ意味になる。
/// **持ち出しで広がるものが無い**ので、外す理由がない。
pub const FILE_MODES: &str = "file_modes";

/// [`FILE_MODES`] に入れてよい見せ方。
pub const FILE_MODE_CHOICES: [&str; 2] = ["viewer", "editor"];

/// アカウントに属する設定のキー（持ち出し設計§7）。**書き出す対象はこれで決まる。**
///
/// サーバ全体スコープのもの（LAN パスワード・更新確認）はここに入らないので、
/// **秘密が持ち出しへ混ざる余地が構造的に無い**。裏返すと、**アカウントスコープへ
/// 秘密を置いてはいけない**——ここが持ち出しの対象そのものになる。
///
/// **アカウントスコープなのに、ここへ入らないものが1つある。** [`WRITABLE_ROOTS`] は
/// 絶対パスを持つので、**別の機械では同じ文字列が別の場所を指す**。持ち出しで
/// 書ける範囲が広がらないよう、意図して外してある（理由は [`WRITABLE_ROOTS`] に）。
/// **アカウントスコープのキーを足すときは、ここへ入れるかどうかを必ず決めること。**
pub const ACCOUNT_KEYS: [&str; 10] = [
    ALWAYS_BYPASS_PERMISSIONS,
    PROJECT_AUTOSTART_SESSION,
    LIGHT_SESSIONS,
    SYNC_INTERVAL_SECS,
    SCREEN_INTERVAL_MS,
    SCROLLBACK_LINES,
    MOTION_QUIET,
    MEMO_RETENTION_DAYS,
    MEMO_MAX_BYTES,
    FILE_MODES,
];

/// 入れてよい間隔の範囲。画面の選択肢を含む、余裕のある幅にしてある。
///
/// **上限を置くのは、事故の桁を止めるため**。0 は「休みなく送る」と読めてしまうので
/// 下限も要る。
pub const SYNC_INTERVAL_SECS_RANGE: std::ops::RangeInclusive<u64> = 1..=86_400;
pub const SCREEN_INTERVAL_MS_RANGE: std::ops::RangeInclusive<u64> = 10..=600_000;
pub const SCROLLBACK_LINES_RANGE: std::ops::RangeInclusive<u64> = 1..=1_000_000;

/// メモの保持と容量に入れてよい範囲（要件10）。
///
/// **上限は期間12か月・容量 20GB。** 下限で 0 を弾いているのは、**「無期限」「無制限」に
/// あたる値を作らせないため**——要件が「これはあくまで作業のための一時的なメモ機能なので
/// 無期限と無制限は必要無い」と明記している。容量の下限を 1MiB にしているのは、
/// **書いた先から消える設定を作れてしまうと、壊れているのと見分けが付かない**ため。
pub const MEMO_RETENTION_DAYS_RANGE: std::ops::RangeInclusive<u64> = 1..=365;
pub const MEMO_MAX_BYTES_RANGE: std::ops::RangeInclusive<u64> =
    1024 * 1024..=20 * 1024 * 1024 * 1024;

/// その値を入れてよいか。**入口が違っても同じ答えになる**ように、検査はここ1か所に置く
/// （持ち出し設計§9）。
///
/// 画面からの `PUT` も、ファイルからの読み込みも、書く前にここを通る。片方だけ厳しいと、
/// **同じ値が入口によって通ったり通らなかったりする**——追いにくい食い違いになる。
///
/// 断る理由は**どのキーがどう駄目か**が分かる文にする。そのまま利用者へ見せる。
pub fn check(key: &str, value: &serde_json::Value) -> Result<(), String> {
    let number = |range: &std::ops::RangeInclusive<u64>| -> Result<(), String> {
        match value.as_u64() {
            Some(number) if range.contains(&number) => Ok(()),
            Some(number) => Err(format!(
                "{key} は {}〜{} の範囲で指定してください（{number} が入っています）",
                range.start(),
                range.end()
            )),
            None => Err(format!("{key} には数値を指定してください")),
        }
    };
    match key {
        ALWAYS_BYPASS_PERMISSIONS | PROJECT_AUTOSTART_SESSION | LIGHT_SESSIONS => value
            .as_bool()
            .map(|_| ())
            .ok_or_else(|| format!("{key} には true か false を指定してください")),
        SYNC_INTERVAL_SECS => number(&SYNC_INTERVAL_SECS_RANGE),
        SCREEN_INTERVAL_MS => number(&SCREEN_INTERVAL_MS_RANGE),
        SCROLLBACK_LINES => number(&SCROLLBACK_LINES_RANGE),
        MEMO_RETENTION_DAYS => number(&MEMO_RETENTION_DAYS_RANGE),
        MEMO_MAX_BYTES => number(&MEMO_MAX_BYTES_RANGE),
        // **サーバ全体の鍵だが、ここに入れる。** 画面の PUT と CLI が同じ検査を通るため。
        // 持ち出しは `ACCOUNT_KEYS` で先に絞ってから `check()` を呼ぶので、ここに足しても
        // 書き出し・読み込みには乗らない。範囲ではなく16個のどれか——2 MiB のような
        // 選択肢の間の値を通すと、画面の選ぶ欄が「いまの値」を示せなくなる
        FILE_VIEW_MAX_BYTES => match value.as_u64() {
            Some(bytes) if protocol::fs::FILE_VIEW_LIMIT_CHOICES.contains(&bytes) => Ok(()),
            Some(bytes) => Err(format!(
                "{key} は次のどれかで指定してください：{}（{bytes} が入っています）",
                protocol::fs::FILE_VIEW_LIMIT_CHOICES
                    .iter()
                    .map(|choice| format!("{}（{choice}）", protocol::fs::limit_label(*choice)))
                    .collect::<Vec<_>>()
                    .join(" / ")
            )),
            None => Err(format!("{key} には数値を指定してください")),
        },
        // `FILE_VIEW_MAX_BYTES` と同じ形。範囲ではなく5つのどれか——選択肢の間の値を通すと、
        // 画面の選ぶ欄が「いまの値」を示せなくなる
        IMAGE_UPLOAD_MAX_BYTES => match value.as_u64() {
            Some(bytes) if protocol::fs::IMAGE_UPLOAD_LIMIT_CHOICES.contains(&bytes) => Ok(()),
            Some(bytes) => Err(format!(
                "{key} は次のどれかで指定してください：{}（{bytes} が入っています）",
                protocol::fs::IMAGE_UPLOAD_LIMIT_CHOICES
                    .iter()
                    .map(|choice| format!("{}（{choice}）", protocol::fs::limit_label(*choice)))
                    .collect::<Vec<_>>()
                    .join(" / ")
            )),
            None => Err(format!("{key} には数値を指定してください")),
        },
        // 3段のうちどれか。**受けたふりをしない**——知らない綴りを黙って入れると、
        // 画面は既定へ落として描くので「設定したのに効かない」だけに見える
        MOTION_QUIET => match value.as_str() {
            Some(段) if MOTION_QUIET_CHOICES.contains(&段) => Ok(()),
            Some(段) => Err(format!(
                "{key} は {} のどれかで指定してください（{段} が入っています）",
                MOTION_QUIET_CHOICES.join(" / ")
            )),
            None => Err(format!("{key} には文字列を指定してください")),
        },
        // 絶対パスの一覧。**相対パスを受けない**——どこからの相対かが決まらないので、
        // 受けると「設定したのに効かない」か、**意図しない場所が当たる**かのどちらかになる。
        WRITABLE_ROOTS => match value.as_array() {
            Some(paths) => {
                for path in paths {
                    let Some(path) = path.as_str() else {
                        return Err(format!("{key} には文字列の一覧を指定してください"));
                    };
                    if path.is_empty() {
                        return Err(format!("{key} に空の場所は指定できません"));
                    }
                    if !path.starts_with('/') {
                        return Err(format!(
                            "{key} には絶対パスを指定してください（{path} が入っています）"
                        ));
                    }
                }
                Ok(())
            }
            None => Err(format!("{key} には文字列の一覧を指定してください")),
        },
        // 拡張子 → 見せ方の対応。**知らない綴りを黙って入れない**——画面は知らない値を
        // 既定へ落として描くので、入れてしまうと「設定したのに効かない」だけに見える。
        // **拡張子の形も揃える**（小文字・`.` を含まない）。揃えないと `MD` と `md` が
        // 別の行として残り、**どちらが効いているか利用者に分からなくなる**。
        FILE_MODES => match value.as_object() {
            Some(対応) => {
                for (拡張子, 見せ方) in 対応 {
                    if 拡張子.is_empty() {
                        return Err(format!("{key} に空の拡張子は指定できません"));
                    }
                    if 拡張子.starts_with('.') {
                        return Err(format!(
                            "{key} の拡張子に先頭の . は付けないでください（{拡張子} が入っています）"
                        ));
                    }
                    if 拡張子.chars().any(|c| c.is_ascii_uppercase()) {
                        return Err(format!(
                            "{key} の拡張子は小文字で指定してください（{拡張子} が入っています）"
                        ));
                    }
                    match 見せ方.as_str() {
                        Some(見せ方) if FILE_MODE_CHOICES.contains(&見せ方) => {}
                        Some(見せ方) => {
                            return Err(format!(
                                "{key} は {} のどちらかで指定してください（{拡張子} に {見せ方} が入っています）",
                                FILE_MODE_CHOICES.join(" / ")
                            ));
                        }
                        None => {
                            return Err(format!("{key} には文字列を指定してください（{拡張子}）"));
                        }
                    }
                }
                Ok(())
            }
            None => Err(format!("{key} には拡張子と見せ方の対応を指定してください")),
        },
        _ => Err(format!("{key} は知らない設定です")),
    }
}

/// セッションホストへ配る間隔の一式（設計§4-2 の SetIntervals と同じ組）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Intervals {
    pub sync_interval_secs: u64,
    pub screen_interval_ms: u64,
    pub scrollback_lines: u64,
}

impl Default for Intervals {
    fn default() -> Self {
        Self {
            sync_interval_secs: DEFAULT_SYNC_INTERVAL_SECS,
            screen_interval_ms: DEFAULT_SCREEN_INTERVAL_MS,
            scrollback_lines: DEFAULT_SCROLLBACK_LINES,
        }
    }
}

/// 1つ読む。行が無ければ `None`。
pub async fn get(
    db: &DatabaseConnection,
    scope: Uuid,
    key: &str,
) -> Result<Option<serde_json::Value>, DbErr> {
    Ok(settings::Entity::find_by_id((scope, key.to_string()))
        .one(db)
        .await?
        .map(|row| row.value))
}

/// 1つ書く。既にあれば上書きする。
pub async fn put(
    db: &DatabaseConnection,
    scope: Uuid,
    key: &str,
    value: serde_json::Value,
) -> Result<(), DbErr> {
    let row = settings::ActiveModel {
        account_id: Set(scope),
        key: Set(key.to_string()),
        value: Set(value),
    };
    settings::Entity::insert(row)
        .on_conflict(
            OnConflict::columns([settings::Column::AccountId, settings::Column::Key])
                .update_column(settings::Column::Value)
                .to_owned(),
        )
        .exec(db)
        .await?;
    Ok(())
}

/// 1つ消す（＝既定へ戻す）。
pub async fn remove(db: &DatabaseConnection, scope: Uuid, key: &str) -> Result<(), DbErr> {
    settings::Entity::delete_many()
        .filter(settings::Column::AccountId.eq(scope))
        .filter(settings::Column::Key.eq(key))
        .exec(db)
        .await?;
    Ok(())
}

/// そのアカウントの間隔一式を読む。選んでいないものは既定で埋める。
pub async fn intervals(db: &DatabaseConnection, account: Uuid) -> Result<Intervals, DbErr> {
    let mut intervals = Intervals::default();
    for (key, slot) in [
        (SYNC_INTERVAL_SECS, &mut intervals.sync_interval_secs),
        (SCREEN_INTERVAL_MS, &mut intervals.screen_interval_ms),
        (SCROLLBACK_LINES, &mut intervals.scrollback_lines),
    ] {
        // 型が合わない値が入っていたら既定のままにする。**壊れた1つが他まで巻き添えに
        // しない**（利用者から見ると「設定画面が開かない」になるため）
        if let Some(value) = get(db, account, key).await?
            && let Some(number) = value.as_u64()
        {
            *slot = number;
        }
    }
    Ok(intervals)
}

/// 間隔を3つまとめて書く。
///
/// 1つずつ書く形を呼び出し側に持たせると、**書く順序とキー名がそこへ散る**。
/// 配る相手（PC）が居る場合は [`crate::gateway::SessionHostHub::set_intervals`] を通ること
/// （こちらは保存だけで、接続中の PC へは配らない）。
pub async fn put_intervals(
    db: &DatabaseConnection,
    account: Uuid,
    intervals: Intervals,
) -> Result<(), DbErr> {
    for (key, value) in [
        (SYNC_INTERVAL_SECS, intervals.sync_interval_secs),
        (SCREEN_INTERVAL_MS, intervals.screen_interval_ms),
        (SCROLLBACK_LINES, intervals.scrollback_lines),
    ] {
        put(db, account, key, serde_json::json!(value)).await?;
    }
    Ok(())
}

/// メモの保持の一式（メモ設計§11-2）。**期間と容量を1組で扱う。**
///
/// `Intervals` と同じ形にしてあるのは、**片方だけ書き換える呼び出しを作らせない**ため。
/// 要件10 が期間と容量を1組で「設定で調整可能」と定めており、画面にも並んで出る。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemoLimits {
    pub retention_days: u64,
    pub max_bytes: u64,
}

impl Default for MemoLimits {
    fn default() -> Self {
        Self {
            retention_days: DEFAULT_MEMO_RETENTION_DAYS,
            max_bytes: DEFAULT_MEMO_MAX_BYTES,
        }
    }
}

/// メモの保持を読む。**行が無ければ既定で埋めて返す。**
///
/// `intervals` と同じく、**型が合わない値が入っていたら既定のままにする**——壊れた1つが
/// 他まで巻き添えにすると、利用者からは「設定画面が開かない」に見える。
pub async fn memo_limits(db: &DatabaseConnection, account: Uuid) -> Result<MemoLimits, DbErr> {
    let mut limits = MemoLimits::default();
    for (key, slot) in [
        (MEMO_RETENTION_DAYS, &mut limits.retention_days),
        (MEMO_MAX_BYTES, &mut limits.max_bytes),
    ] {
        if let Some(value) = get(db, account, key).await?
            && let Some(number) = value.as_u64()
        {
            *slot = number;
        }
    }
    Ok(limits)
}

/// メモの保持を2つまとめて書く。**1つずつ書く形を呼び出し側に持たせない**
/// （`put_intervals` と同じ理由——書く順序とキー名がそこへ散る）。
pub async fn put_memo_limits(
    db: &DatabaseConnection,
    account: Uuid,
    limits: MemoLimits,
) -> Result<(), DbErr> {
    for (key, value) in [
        (MEMO_RETENTION_DAYS, limits.retention_days),
        (MEMO_MAX_BYTES, limits.max_bytes),
    ] {
        put(db, account, key, serde_json::json!(value)).await?;
    }
    Ok(())
}

/// メモの保持日数だけを、読めなければ `fallback` で埋めて返す。
///
/// **掃除タスクが1時間ごとに呼ぶ**ので、失敗を返して止めない（`always_bypass_or` と
/// 同じ作法）。記録が読めない事故と「まだ選んでいない」で落とし先が同じである。
pub async fn memo_retention_days_or(db: &DatabaseConnection, account: Uuid, fallback: u64) -> u64 {
    match memo_limits(db, account).await {
        Ok(limits) => limits.retention_days,
        Err(err) => {
            tracing::warn!("メモの保持日数を読めません: {err}");
            fallback
        }
    }
}

/// 権限確認スキップの既定。**選んでいなければ `None`**。
///
/// 既定で埋めて返さないのは、**「まだ選んでいない」と「オフを選んだ」を呼ぶ側が
/// 区別する必要がある**ため（持ち出し設計§3）。前者のときだけ PC 側の値を見る。
/// この判断ができるのは両側を見られる層（`crates/core`）だけなので、ここは
/// 生の有無をそのまま返す。
pub async fn always_bypass_permissions(
    db: &DatabaseConnection,
    account: Uuid,
) -> Result<Option<bool>, DbErr> {
    Ok(get(db, account, ALWAYS_BYPASS_PERMISSIONS)
        .await?
        .and_then(|value| value.as_bool()))
}

/// 権限確認スキップの既定を、行が無ければ `fallback` で埋めて返す。
///
/// **薄いラッパを1本生やす**のは [`lan_password_hash`] と同じ作法。`crates/core` は
/// 記録の道具そのものを通常依存に持っていないので、**型を書かずに呼べる形**が要る。
///
/// 読めなかったときも `fallback` を返す。記録が読めない事故と「まだ選んでいない」で
/// 落とし先が同じなので分ける意味が無く、ここで失敗を返すと設定画面ごと開かなくなる。
pub async fn always_bypass_or(db: &DatabaseConnection, account: Uuid, fallback: bool) -> bool {
    match always_bypass_permissions(db, account).await {
        Ok(value) => value.unwrap_or(fallback),
        Err(err) => {
            tracing::warn!("権限確認スキップの既定を読めません: {err}");
            fallback
        }
    }
}

/// 権限確認スキップの既定を決める。**ここで行ができ、以後は記録が正になる。**
pub async fn set_always_bypass_permissions(
    db: &DatabaseConnection,
    account: Uuid,
    value: bool,
) -> Result<(), DbErr> {
    put(
        db,
        account,
        ALWAYS_BYPASS_PERMISSIONS,
        serde_json::json!(value),
    )
    .await
}

/// 枠を足したら1本起こすか。**行が無ければ既定**（イシューグループ_2026_0805_0514 §12）。
///
/// こちらは `always_bypass_permissions` と違って PC 側に初期値の出どころが無い
/// （`config.toml` にも名乗りにも対応する値が無い）ので、`Option` を返さず
/// **既定で埋めて返す**。読めなかったときも既定に倒す——読めない事故と
/// 「まだ選んでいない」で落とし先が同じなので、分ける意味が無い。
pub async fn project_autostart_session(db: &DatabaseConnection, account: Uuid) -> bool {
    match get(db, account, PROJECT_AUTOSTART_SESSION).await {
        Ok(value) => value
            .and_then(|value| value.as_bool())
            .unwrap_or(DEFAULT_PROJECT_AUTOSTART_SESSION),
        Err(err) => {
            tracing::warn!("枠の自動起動の設定を読めません: {err}");
            DEFAULT_PROJECT_AUTOSTART_SESSION
        }
    }
}

/// 枠の自動起動を決める。**ここで行ができ、以後は記録が正になる。**
pub async fn set_project_autostart_session(
    db: &DatabaseConnection,
    account: Uuid,
    value: bool,
) -> Result<(), DbErr> {
    put(
        db,
        account,
        PROJECT_AUTOSTART_SESSION,
        serde_json::json!(value),
    )
    .await
}

/// この PC のセッションを軽いモードで起こすか。**行が無ければ既定**（`false`）。
///
/// `project_autostart_session` と同型で、`Option` を返さず既定で埋めて返す。
/// 読めなかったときも既定へ倒す——軽いモードは外れるものが多いので、迷ったら付けない側へ倒す。
pub async fn light_sessions(db: &DatabaseConnection, account: Uuid) -> bool {
    match get(db, account, LIGHT_SESSIONS).await {
        Ok(value) => value
            .and_then(|value| value.as_bool())
            .unwrap_or(DEFAULT_LIGHT_SESSIONS),
        Err(err) => {
            tracing::warn!("軽いモードの設定を読めません: {err}");
            DEFAULT_LIGHT_SESSIONS
        }
    }
}

/// 軽いモードを決める。**ここで行ができ、以後は記録が正になる。**
pub async fn set_light_sessions(
    db: &DatabaseConnection,
    account: Uuid,
    value: bool,
) -> Result<(), DbErr> {
    put(db, account, LIGHT_SESSIONS, serde_json::json!(value)).await
}

/// 一覧のカードをどこまで静めるか。**行が無ければ既定**（カード設計§9-5-2）。
///
/// `project_autostart_session` と同型で、`Option` を返さず**既定で埋めて返す**——
/// PC 側に初期値の出どころが無いため。読めなかったときも既定（賑やか）に倒す。
///
/// **知らない綴りが記録に入っていたら既定へ落とす。** 入口は `check()` が守っているが、
/// 古い版が書いた値や手で書き換えられた行が残りうるので、読む側でも受け止める。
pub async fn motion_quiet(db: &DatabaseConnection, account: Uuid) -> String {
    let 落とす = || DEFAULT_MOTION_QUIET.to_string();
    match get(db, account, MOTION_QUIET).await {
        Ok(value) => value
            .as_ref()
            .and_then(serde_json::Value::as_str)
            .filter(|段| MOTION_QUIET_CHOICES.contains(段))
            .map(str::to_string)
            .unwrap_or_else(落とす),
        Err(err) => {
            tracing::warn!("静けさの設定を読めません: {err}");
            落とす()
        }
    }
}

/// 静けさの段を決める。**ここで行ができ、以後は記録が正になる。**
pub async fn set_motion_quiet(
    db: &DatabaseConnection,
    account: Uuid,
    value: &str,
) -> Result<(), DbErr> {
    put(db, account, MOTION_QUIET, serde_json::json!(value)).await
}

/// 書き込みを許可する場所の一覧。**行が無ければ空**（設計§3-5）。
///
/// **読めなかったときも空へ倒す。** ほかの設定は既定へ倒すと使い勝手が変わるだけだが、
/// ここは**倒し方を間違えると書ける範囲が広がる**。記録が読めないときに広い側へ
/// 倒す道を作らない。
///
/// **文字列でない要素と相対パスは、読む側でも落とす。** 入口は `check()` が守っているが、
/// 古い版が書いた行や手で書き換えられた行が残りうる。
pub async fn writable_roots(db: &DatabaseConnection, account: Uuid) -> Vec<String> {
    match get(db, account, WRITABLE_ROOTS).await {
        Ok(value) => value
            .as_ref()
            .and_then(serde_json::Value::as_array)
            .map(|paths| {
                paths
                    .iter()
                    .filter_map(serde_json::Value::as_str)
                    .filter(|path| path.starts_with('/'))
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default(),
        Err(err) => {
            tracing::warn!("書き込みを許可する場所を読めません: {err}");
            Vec::new()
        }
    }
}

/// 書き込みを許可する場所を決める。**ここで行ができ、以後は記録が正になる。**
pub async fn set_writable_roots(
    db: &DatabaseConnection,
    account: Uuid,
    value: &[String],
) -> Result<(), DbErr> {
    put(db, account, WRITABLE_ROOTS, serde_json::json!(value)).await
}

/// 拡張子ごとの見せ方（要件③）。**行が無ければ空**で、呼ぶ側が種別から導く。
///
/// **読めなかったときも空へ倒す。** ここは倒し方を間違えても危なくない（見せ方が
/// 既定に戻るだけ）が、[`writable_roots`] と同じ形にしておくほうが読む人が迷わない。
///
/// **知らない見せ方と、形の違う拡張子は読む側でも落とす。** 入口は [`check`] が
/// 守っているが、古い版が書いた行や手で書き換えられた行が残りうる。
pub async fn file_modes(
    db: &DatabaseConnection,
    account: Uuid,
) -> std::collections::BTreeMap<String, String> {
    match get(db, account, FILE_MODES).await {
        Ok(value) => value
            .as_ref()
            .and_then(serde_json::Value::as_object)
            .map(|対応| {
                対応
                    .iter()
                    .filter_map(|(拡張子, 見せ方)| {
                        let 見せ方 = 見せ方.as_str()?;
                        (!拡張子.is_empty()
                            && !拡張子.starts_with('.')
                            && !拡張子.chars().any(|c| c.is_ascii_uppercase())
                            && FILE_MODE_CHOICES.contains(&見せ方))
                        .then(|| (拡張子.clone(), 見せ方.to_string()))
                    })
                    .collect()
            })
            .unwrap_or_default(),
        Err(err) => {
            tracing::warn!("拡張子ごとの見せ方を読めません: {err}");
            std::collections::BTreeMap::new()
        }
    }
}

/// 拡張子ごとの見せ方を決める。**一覧ごと差し替える**（[`set_writable_roots`] と同じ理由）。
pub async fn set_file_modes(
    db: &DatabaseConnection,
    account: Uuid,
    value: &std::collections::BTreeMap<String, String>,
) -> Result<(), DbErr> {
    put(db, account, FILE_MODES, serde_json::json!(value)).await
}

/// LAN 開放の共有パスワード（ハッシュ）。設定されていなければ `None`。
pub async fn lan_password_hash(db: &DatabaseConnection) -> Result<Option<String>, DbErr> {
    Ok(get(db, super::SERVER_SCOPE_ID, LAN_PASSWORD_HASH)
        .await?
        .and_then(|value| value.as_str().map(str::to_string)))
}

/// 新しい版を見に行ってよいか。行が無ければ既定（見に行く）。
///
/// **薄いラッパを1本生やす**のは [`lan_password_hash`] と同じ作法。呼ぶ側に
/// スコープとキーの綴りを持たせない——`crates/core` は記録の道具そのものを
/// 通常依存に持っていないので、型を書かずに呼べる形が要る。
pub async fn update_check_enabled(db: &DatabaseConnection) -> Result<bool, DbErr> {
    Ok(get(db, super::SERVER_SCOPE_ID, UPDATE_CHECK_ENABLED)
        .await?
        .and_then(|value| value.as_bool())
        .unwrap_or(DEFAULT_UPDATE_CHECK_ENABLED))
}

/// 新しい版を見に行くかを決める。
pub async fn set_update_check_enabled(db: &DatabaseConnection, enabled: bool) -> Result<(), DbErr> {
    put(
        db,
        super::SERVER_SCOPE_ID,
        UPDATE_CHECK_ENABLED,
        serde_json::json!(enabled),
    )
    .await
}

/// ファイル閲覧の上限として保存してある値。行が無ければ `None`。
///
/// **選択肢かどうかはここでは見ない**（[`crate::file_view::effective_limit`] が見て、外れていれば
/// 既定へ倒す）。ここで落とすと、選択肢に無い値が入っていることを誰も知らせられない。
pub async fn file_view_max_bytes(db: &DatabaseConnection) -> Result<Option<u64>, DbErr> {
    Ok(get(db, super::SERVER_SCOPE_ID, FILE_VIEW_MAX_BYTES)
        .await?
        .and_then(|value| value.as_u64()))
}

/// ファイル閲覧の上限を保存する。`None` は行を消す＝起動の形の既定へ戻す。
///
/// **呼ぶ前に [`check`] を通すこと。** ここは書くだけで、選択肢かどうかを見ない。
pub async fn set_file_view_max_bytes(
    db: &DatabaseConnection,
    value: Option<u64>,
) -> Result<(), DbErr> {
    match value {
        Some(bytes) => {
            put(
                db,
                super::SERVER_SCOPE_ID,
                FILE_VIEW_MAX_BYTES,
                serde_json::json!(bytes),
            )
            .await
        }
        None => remove(db, super::SERVER_SCOPE_ID, FILE_VIEW_MAX_BYTES).await,
    }
}

/// 入力欄から送る画像の上限として保存してある値。行が無ければ `None`。
///
/// **選択肢かどうかはここでは見ない**（[`crate::image_upload::limit_state`] が見て、外れていれば
/// 既定へ倒す）。
pub async fn image_upload_max_bytes(db: &DatabaseConnection) -> Result<Option<u64>, DbErr> {
    Ok(get(db, super::SERVER_SCOPE_ID, IMAGE_UPLOAD_MAX_BYTES)
        .await?
        .and_then(|value| value.as_u64()))
}

/// 入力欄から送る画像の上限を保存する。`None` は行を消す＝既定へ戻す。
///
/// **呼ぶ前に [`check`] を通すこと。** ここは書くだけで、選択肢かどうかを見ない。
pub async fn set_image_upload_max_bytes(
    db: &DatabaseConnection,
    value: Option<u64>,
) -> Result<(), DbErr> {
    match value {
        Some(bytes) => {
            put(
                db,
                super::SERVER_SCOPE_ID,
                IMAGE_UPLOAD_MAX_BYTES,
                serde_json::json!(bytes),
            )
            .await
        }
        None => remove(db, super::SERVER_SCOPE_ID, IMAGE_UPLOAD_MAX_BYTES).await,
    }
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    #[test]
    fn 入れてよい値だけが通る() {
        assert!(check(ALWAYS_BYPASS_PERMISSIONS, &serde_json::json!(true)).is_ok());
        assert!(check(PROJECT_AUTOSTART_SESSION, &serde_json::json!(true)).is_ok());
        assert!(check(LIGHT_SESSIONS, &serde_json::json!(true)).is_ok());
        assert!(check(SYNC_INTERVAL_SECS, &serde_json::json!(20)).is_ok());
        assert!(check(SCREEN_INTERVAL_MS, &serde_json::json!(20_000)).is_ok());
        assert!(check(SCROLLBACK_LINES, &serde_json::json!(1_000)).is_ok());
    }

    /// 真偽値のキーは、**数や文字列を受け取らない**。
    ///
    /// REST は直に叩けるので、画面がチェックボックスで絞っていることは担保にならない。
    /// 断る理由にキーの名前が入ることも一緒に見る（そのまま利用者へ出る文）。
    #[test]
    fn 真偽値のキーは真偽値だけを通す() {
        for key in [
            ALWAYS_BYPASS_PERMISSIONS,
            PROJECT_AUTOSTART_SESSION,
            LIGHT_SESSIONS,
        ] {
            assert!(check(key, &serde_json::json!(false)).is_ok(), "{key}");
            for wrong in [
                serde_json::json!(1),
                serde_json::json!("true"),
                serde_json::json!(null),
                serde_json::json!([true]),
            ] {
                let reason = check(key, &wrong).expect_err(&format!("{key} が {wrong} を通した"));
                assert!(reason.contains(key), "{reason}");
            }
        }
    }

    /// **持ち出しの対象はこの並びで決まる。** キーを足したらこの数も動く——
    /// 書き換え忘れると、足したキーが書き出されないまま「揃っている」ことになる。
    #[test]
    fn アカウントの設定は10個() {
        assert_eq!(ACCOUNT_KEYS.len(), 10);
        assert!(ACCOUNT_KEYS.contains(&PROJECT_AUTOSTART_SESSION));
        assert!(ACCOUNT_KEYS.contains(&LIGHT_SESSIONS));
        assert!(ACCOUNT_KEYS.contains(&MOTION_QUIET));
        // サーバ全体スコープのものが混ざっていないこと（混ざると秘密が持ち出しへ乗る）
        assert!(!ACCOUNT_KEYS.contains(&LAN_PASSWORD_HASH));
        assert!(!ACCOUNT_KEYS.contains(&UPDATE_CHECK_ENABLED));
        assert!(!ACCOUNT_KEYS.contains(&FILE_VIEW_MAX_BYTES));
        // 全部が `check()` を通る綴りであること。**受け付ける型が増えたら、ここの
        // 候補にも足す**——足し忘れると「check() が知らない」と読めてしまう
        for key in ACCOUNT_KEYS {
            assert!(
                check(key, &serde_json::json!(true)).is_ok()
                    || check(key, &serde_json::json!(20)).is_ok()
                    || check(key, &serde_json::json!(DEFAULT_MOTION_QUIET)).is_ok()
                    // 容量は下限が 1MiB なので、20 では通らない。**桁の違う値が
                    // 要る**——ここを足さないと「check() が知らない」と読める
                    || check(key, &serde_json::json!(DEFAULT_MEMO_MAX_BYTES)).is_ok()
                    // 拡張子ごとの見せ方は**対応**を取る。真偽でも数でも文字列でも
                    // 通らないので、**候補に対応を足さないと「知らない」と読める**
                    || check(key, &serde_json::json!({"md": "editor"})).is_ok(),
                "{key} は check() が知らない"
            );
        }
    }

    /// 静けさは**3段のどれか**しか通さないこと（カード設計§9-5-2）。
    ///
    /// 画面は3択で絞っているが、REST は直に叩ける。ここを通さないと、知らない綴りが
    /// そのまま記録へ入り、**設定したのに効かない**という追いにくい形になる。
    #[test]
    fn 静けさは3段だけを通す() {
        for 段 in MOTION_QUIET_CHOICES {
            assert!(check(MOTION_QUIET, &serde_json::json!(段)).is_ok(), "{段}");
        }
        for wrong in [
            serde_json::json!("quiet"),
            serde_json::json!("Lively"),
            serde_json::json!(""),
            serde_json::json!(true),
            serde_json::json!(0),
            serde_json::json!(null),
            serde_json::json!(["calm"]),
        ] {
            let reason =
                check(MOTION_QUIET, &wrong).expect_err(&format!("{wrong} を通してしまった"));
            assert!(reason.contains(MOTION_QUIET), "{reason}");
        }
    }

    /// 既定は**賑やか**（カード設計§9-5-2）。**画を変えない**——12枚の輪が回る画面は
    /// 要望そのものなので、既定を静かな側へ倒すと、何も選んでいない全員の画が変わる。
    #[test]
    fn 静けさの既定は賑やか() {
        assert_eq!(DEFAULT_MOTION_QUIET, "lively");
        assert!(MOTION_QUIET_CHOICES.contains(&DEFAULT_MOTION_QUIET));
    }

    /// 選択肢を1つ足しても**既定は動かない**（要件「やらないこと」）。
    ///
    /// 既定は「行が無い」ことで表しているので、**変えた瞬間に、何も選んでいない
    /// 全員の通信量が黙って変わる**。選択肢を触るときに一緒に書き換えてしまいやすい
    /// ところなので、値そのものをここで固定する。
    #[test]
    fn 選択肢を足しても既定は動かない() {
        assert_eq!(DEFAULT_SCREEN_INTERVAL_MS, 20_000);
        assert_eq!(Intervals::default().screen_interval_ms, 20_000);
        // 足した 0.3秒 は選べる側にあるだけで、既定ではない
        assert!(check(SCREEN_INTERVAL_MS, &serde_json::json!(300)).is_ok());
    }

    #[test]
    fn 範囲の両端は通り_その外は断る() {
        // 境界を跨ぐところで挙動が変わることを固定する（片側だけ直すと気付けない）
        for (key, range) in [
            (SYNC_INTERVAL_SECS, SYNC_INTERVAL_SECS_RANGE),
            (SCREEN_INTERVAL_MS, SCREEN_INTERVAL_MS_RANGE),
            (SCROLLBACK_LINES, SCROLLBACK_LINES_RANGE),
        ] {
            assert!(
                check(key, &serde_json::json!(range.start())).is_ok(),
                "{key}"
            );
            assert!(check(key, &serde_json::json!(range.end())).is_ok(), "{key}");
            assert!(
                check(key, &serde_json::json!(range.start() - 1)).is_err(),
                "{key}"
            );
            assert!(
                check(key, &serde_json::json!(range.end() + 1)).is_err(),
                "{key}"
            );
        }
    }

    #[test]
    fn 断る理由にキーの名前が入る() {
        // そのまま利用者へ見せる文なので、どれが駄目かが分かること
        let reason = check(SYNC_INTERVAL_SECS, &serde_json::json!(0)).unwrap_err();
        assert!(reason.contains(SYNC_INTERVAL_SECS), "{reason}");

        let reason = check(SCROLLBACK_LINES, &serde_json::json!("たくさん")).unwrap_err();
        assert!(reason.contains(SCROLLBACK_LINES), "{reason}");

        let reason = check(ALWAYS_BYPASS_PERMISSIONS, &serde_json::json!(1)).unwrap_err();
        assert!(reason.contains(ALWAYS_BYPASS_PERMISSIONS), "{reason}");
    }

    /// ファイル閲覧の上限は**16個の選択肢だけ**を通すこと（設計§6-1）。
    ///
    /// 画面は選ぶ欄で絞っているが、REST と CLI は直に叩ける。選択肢の間の値（2 MiB）や
    /// 天井の外（21 GiB）を通すと、画面の選ぶ欄が「いまの値」を示せなくなる。
    #[test]
    fn ファイル閲覧の上限は16個だけを通す() {
        for choice in protocol::fs::FILE_VIEW_LIMIT_CHOICES {
            assert!(
                check(FILE_VIEW_MAX_BYTES, &serde_json::json!(choice)).is_ok(),
                "{choice} が通らない"
            );
        }
        let between = 2 * 1024 * 1024_u64;
        let reason = check(FILE_VIEW_MAX_BYTES, &serde_json::json!(between)).unwrap_err();
        assert!(reason.contains(FILE_VIEW_MAX_BYTES), "{reason}");
        assert!(reason.contains(&between.to_string()), "{reason}");
        assert!(reason.contains("1 MB（1048576）"), "{reason}");
        assert!(reason.contains("20 GB（21474836480）"), "{reason}");
        for wrong in [
            serde_json::json!(0),
            serde_json::json!(21 * 1024 * 1024 * 1024_u64),
            serde_json::json!("3MB"),
            serde_json::json!(null),
            serde_json::json!(true),
            serde_json::json!(-1),
        ] {
            let reason = check(FILE_VIEW_MAX_BYTES, &wrong).unwrap_err();
            assert!(reason.contains(FILE_VIEW_MAX_BYTES), "{wrong}: {reason}");
        }
    }

    /// 画像の上限は**5つの選択肢だけ**を通すこと（追加要件）。持ち出しにも入らない。
    #[test]
    fn 画像の上限は5つだけを通す() {
        assert!(!ACCOUNT_KEYS.contains(&IMAGE_UPLOAD_MAX_BYTES));
        for choice in protocol::fs::IMAGE_UPLOAD_LIMIT_CHOICES {
            assert!(
                check(IMAGE_UPLOAD_MAX_BYTES, &serde_json::json!(choice)).is_ok(),
                "{choice} が通らない"
            );
        }
        let between = 15 * 1024 * 1024_u64;
        let reason = check(IMAGE_UPLOAD_MAX_BYTES, &serde_json::json!(between)).unwrap_err();
        assert!(reason.contains(IMAGE_UPLOAD_MAX_BYTES), "{reason}");
        assert!(reason.contains(&between.to_string()), "{reason}");
        assert!(reason.contains("10 MB（10485760）"), "{reason}");
        assert!(reason.contains("100 MB（104857600）"), "{reason}");
        for wrong in [
            serde_json::json!(0),
            serde_json::json!(101 * 1024 * 1024_u64),
            serde_json::json!("20MB"),
            serde_json::json!(null),
            serde_json::json!(true),
            serde_json::json!(-1),
        ] {
            let reason = check(IMAGE_UPLOAD_MAX_BYTES, &wrong).unwrap_err();
            assert!(reason.contains(IMAGE_UPLOAD_MAX_BYTES), "{wrong}: {reason}");
        }
    }

    #[test]
    fn 知らないキーは断る() {
        assert!(check("lan_password_hash", &serde_json::json!("x")).is_err());
        assert!(check("update_check_enabled", &serde_json::json!(true)).is_err());
    }

    #[test]
    fn 持ち出しの対象にサーバ全体のものが入らない() {
        // **秘密が混ざる余地を、選び方で断つ**（持ち出し設計§7）。ここに
        // サーバ全体スコープのキーが入ると、書き出しへそのまま乗る
        assert!(!ACCOUNT_KEYS.contains(&LAN_PASSWORD_HASH));
        assert!(!ACCOUNT_KEYS.contains(&UPDATE_CHECK_ENABLED));
        // ファイル閲覧の上限も入らない。費用を払うのはサーバの持ち主で、書き出しに乗ると
        // 別の構成へ読み込んだ人がその構成の上限を動かせる
        assert!(!ACCOUNT_KEYS.contains(&FILE_VIEW_MAX_BYTES));
        // 持ち出しの対象なら、必ず検査を持っていること。**キーを足して検査を
        // 足し忘れると、読み込みで何でも入る**
        for key in ACCOUNT_KEYS {
            let reason = check(key, &serde_json::json!(null)).unwrap_err();
            assert!(
                !reason.contains("知らない設定"),
                "{key} が検査を持っていない: {reason}"
            );
        }
    }
}
