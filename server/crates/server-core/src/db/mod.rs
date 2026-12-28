//! 記録の置き場所（セルフホスト化設計§3）。
//!
//! **ここが真実**。一覧も履歴も、メモリの写しではなくこの DB が正になる（§3-3）。
//! ローカルモードは SQLite、セルフホストは PostgreSQL で、**スキーマとコードは共通**。
//! 方針の「共有するのはスキーマ」をそのまま形にしてある。
//!
//! # 繋げなければ起動しない
//!
//! 接続やマイグレーションに失敗したら、縮退させずに**起動を拒否する**（利用者判断）。
//! DB が真実である以上、無い状態で動かすと一覧も履歴も嘘になる。設計§12 の「DB 断」は
//! *稼働中に* 落ちた場合の縮退の話で、起動時の検査とは別に扱う——起動時に失敗するのは
//! たいてい設定の打ち間違いで、そのときに黙って動くほうが害が大きい。
//!
//! # アカウントはローカルにも1つ置く
//!
//! ローカルモードに利用者アカウントの概念は無いが、行は [`LOCAL_ACCOUNT_ID`] で1つ作る。
//! `account_id` を NULL 許容にすると、§8-6 の「全エンドポイントで `account_id` を WHERE に
//! 含める」という絞り込みに「NULL は誰のものでもない」という抜け道ができるため。

pub mod entity;
pub mod memo_blobs;
pub mod memos;
mod migration;
pub mod notices;
pub mod pairing;
pub mod project_groups;
pub mod projects;
pub mod settings;
pub mod transcript;
pub mod web_session_store;

use sea_orm::{
    ActiveValue::Set,
    ConnectOptions, Database, DatabaseConnection, EntityTrait,
    sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqliteSynchronous},
};
use sea_orm_migration::MigratorTrait as _;
use std::path::Path;
use uuid::Uuid;

/// ローカルモードのセッションが属するアカウント。
///
/// 値を固定しているのは、**再起動しても同じ行を指し続ける**必要があるため。起動のたびに
/// 採番すると、前回の記録が「別のアカウントのもの」になって一覧から消える。
pub const LOCAL_ACCOUNT_ID: Uuid = Uuid::from_u128(1);

/// ローカルアカウントの名前。モデル表のキー（設計§13-4）と同じ綴りにしてある。
pub const LOCAL_ACCOUNT_NAME: &str = "local";

/// アカウントに属さない設定（LAN パスワード等）のスコープ（設計§13-3）。
///
/// 設計§3-2 は NULL でこれを表すとしているが、**PostgreSQL は主キーに NULL を許さない**。
/// nil UUID を「サーバ全体」の印として使う。
pub const SERVER_SCOPE_ID: Uuid = Uuid::nil();

/// 読むだけの接続の本数。
const READ_CONNECTIONS: u32 = 4;

/// 書く側と読む側の接続。
///
/// SQLite の書く接続は1本なので、書き込みがディスクで詰まると、読むだけの処理まで
/// その後ろに並ぶ（WAL でも、接続が1本なら読み手は待つ）。書く接続は1本のまま順番を変えず、
/// 読むだけの接続を別に持つ。
///
/// **読む側へ回してよいのは、画面へ答えを返すだけの読み。** 読んで直して書き戻す読みや、
/// 番号の続きを求める読みは書く側で読む——読む側には、まだ書き終わっていないぶんが
/// 見えないので、古い値を土台に書いてしまう。
#[derive(Debug, Clone)]
pub struct Connections {
    write: DatabaseConnection,
    read: DatabaseConnection,
}

impl Connections {
    pub fn write(&self) -> &DatabaseConnection {
        &self.write
    }

    pub fn read(&self) -> &DatabaseConnection {
        &self.read
    }
}

/// 読む側を分けない形。試験・PostgreSQL・メモリの上だけの SQLite はこれで足りる。
impl From<DatabaseConnection> for Connections {
    fn from(db: DatabaseConnection) -> Self {
        Self {
            read: db.clone(),
            write: db,
        }
    }
}

/// DB へ繋いでスキーマを揃える。
///
/// # SQLite は、書き込みの最中も読める形（WAL）で開く
///
/// 既定の形では、1件の書き込みがディスクへ届くまで**読む側も全員待つ**。ディスクが混むと
/// 書き込みは数秒かかるので、一覧も選択画面も、その間ずっと止まる（混んだ PC の実機で、
/// DB を読む返事の8%が1秒を超え、最大5.4秒。DB を使わない返事は同じ時刻に0.004秒）。
///
/// 書き込みごとにディスクへ届くのを待つこともやめる（`NORMAL`）。アプリが落ちても失わないが、
/// **PC の電源が切れたときだけ**、直前の書き込みを失うことがある。
///
/// 順序は「繋ぐ → マイグレーション → 既定の行を用意」。この3つが揃って初めて
/// 「DB が真実」と言える状態になるので、どれか1つでも失敗したら呼び出し側は起動を諦める。
pub async fn connect(url: &str) -> anyhow::Result<DatabaseConnection> {
    let url = prepare_sqlite(url)?;

    let mut options = ConnectOptions::new(url.clone());
    // SQL をそのままログへ出すと、指示の本文や履歴の中身が端末とログファイルへ流れる。
    // 個人の手元とはいえ、既定で出すものではない
    options.sqlx_logging(false);
    if is_sqlite_file(&url) {
        options.map_sqlx_sqlite_opts(write_ahead_log);
    }

    let db = Database::connect(options)
        .await
        .map_err(|err| anyhow::anyhow!("DB へ接続できません（{}）: {err}", masked(&url)))?;

    migrate(&db).await?;
    ensure_local_account(&db).await?;
    Ok(db)
}

/// [`connect`] に加えて、ファイルに置いた SQLite では読むだけの接続を別に開く。
///
/// 読む側は `query_only` で開く。書く処理を間違えて読む側へ回したら、その場で失敗する。
/// スキーマは書く側が揃え終えているので、ここでは触らない。
pub async fn open(url: &str) -> anyhow::Result<Connections> {
    let write = connect(url).await?;
    let url = prepare_sqlite(url)?;
    if !is_sqlite_file(&url) {
        return Ok(write.into());
    }

    let mut options = ConnectOptions::new(url.clone());
    options
        .sqlx_logging(false)
        .max_connections(READ_CONNECTIONS);
    options.map_sqlx_sqlite_opts(|sqlite| write_ahead_log(sqlite).pragma("query_only", "ON"));
    let read = Database::connect(options)
        .await
        .map_err(|err| anyhow::anyhow!("DB の読む側を開けません（{}）: {err}", masked(&url)))?;
    Ok(Connections { write, read })
}

/// ファイルに置いた SQLite の開き方。書く側と読む側で揃える。
fn write_ahead_log(sqlite: SqliteConnectOptions) -> SqliteConnectOptions {
    sqlite
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
}

/// スキーマを揃える。**インスタンスが同時に起動しても1台ずつ通す。**
///
/// # 同時に立ち上げると衝突する
///
/// マイグレーションは「まだ当たっていないものを当てる」形なので、2台が同時に読むと
/// 両方が「当たっていない」と判断して同じ表を作りにいく。後から着いたほうが
/// 「その表はもうある」で落ちて、**起動そのものが失敗する**（compose で2台立てて
/// 実際に踏んだ）。
///
/// PostgreSQL の助言ロックを取ってから当てることで、待たせて1台ずつにする。取るのは
/// トランザクションに紐づく側で、途中で落ちても必ず解ける——明示的に解く形にすると、
/// 落ちた瞬間にロックが残って**他の全インスタンスが起動できなくなる**。
///
/// SQLite では要らない（同じファイルを複数プロセスが掴む使い方をしない）。
async fn migrate(db: &DatabaseConnection) -> anyhow::Result<()> {
    use sea_orm::{ConnectionTrait as _, TransactionTrait as _};

    if db.get_database_backend() != sea_orm::DatabaseBackend::Postgres {
        return apply_migrations(db).await;
    }

    let lock = db.begin().await?;
    // 番号はこのプロジェクト専用の任意の値。**他の用途と被らなければ何でもよい**が、
    // 変えると古い版と新しい版が同時に立ったときに直列化されなくなる
    lock.execute_unprepared(&format!("SELECT pg_advisory_xact_lock({MIGRATION_LOCK})"))
        .await?;
    let outcome = apply_migrations(db).await;
    lock.commit().await?;
    outcome
}

async fn apply_migrations(db: &DatabaseConnection) -> anyhow::Result<()> {
    migration::Migrator::up(db, None)
        .await
        .map_err(|err| anyhow::anyhow!("DB のスキーマを適用できません: {err}"))
}

/// マイグレーションを直列化するための助言ロックの番号。
const MIGRATION_LOCK: i64 = 73_912_026;

/// この実行ファイルが知っているスキーマの名前を並べる（CICD設計§9）。
///
/// 版を戻すときの門が使う。**公開するのはモジュールではなく、この薄い口だけ**——
/// `core` が記録の道具の型を直接使い始めると、将来「その道具を直接使わない」という線を
/// 引きたくなったときに引けなくなる。名前を `String` で返しているので、呼ぶ側は
/// `sea-orm-migration` を知らなくてよい。
pub fn migration_names() -> Vec<String> {
    migration::Migrator::migrations()
        .iter()
        .map(|migration| migration.name().to_string())
        .collect()
}

/// 移行を新しいほうから `steps` 本戻す。**試験が `down` を通すためだけの口**で、
/// 製品の道からは呼ばない。
#[doc(hidden)]
pub async fn rollback_migrations(db: &DatabaseConnection, steps: u32) -> anyhow::Result<()> {
    migration::Migrator::down(db, Some(steps))
        .await
        .map_err(|err| anyhow::anyhow!("DB のスキーマを戻せません: {err}"))
}

/// その DB に**適用済みとして記録されている**名前を並べる（CICD設計§9）。
///
/// # 整った形で返すほうは使えない
///
/// `get_applied_migrations` は内部で手元の定義との突き合わせを通るので、
/// **まさに検査したい状況（知らないものが適用済み）でエラーになる**。記録の行を
/// そのまま返す `get_migration_models` を使う（設計§20-3）。
///
/// なおこの関数は先頭で記録用の表の作成を試みるので、**読み取りのつもりで書き込みを
/// 含む**。接続時に既に当ててあるなら無害。
pub async fn applied_migration_names(db: &DatabaseConnection) -> anyhow::Result<Vec<String>> {
    let rows = migration::Migrator::get_migration_models(db)
        .await
        .map_err(|err| anyhow::anyhow!("適用済みのスキーマを読めません: {err}"))?;
    Ok(rows.into_iter().map(|row| row.version).collect())
}

/// ローカルモードのアカウント行を用意する。既にあれば何もしない。
async fn ensure_local_account(db: &DatabaseConnection) -> anyhow::Result<()> {
    use entity::accounts;

    if accounts::Entity::find_by_id(LOCAL_ACCOUNT_ID)
        .one(db)
        .await?
        .is_some()
    {
        return Ok(());
    }

    let row = accounts::ActiveModel {
        id: Set(LOCAL_ACCOUNT_ID),
        name: Set(LOCAL_ACCOUNT_NAME.to_string()),
        // ハッシュを持たない＝ログインできない。フェーズ5 の照合はここで弾く
        password_hash: Set(None),
        is_admin: Set(false),
        created_at: Set(now_ms()),
    };
    // 起動が競合しても片方が入っていればよい（主キー衝突は成功と同じ意味）
    accounts::Entity::insert(row)
        .on_conflict_do_nothing()
        .exec(db)
        .await?;
    Ok(())
}

/// epoch ミリ秒。DB に入れる時刻はすべてこの形（`protocol::Timestamp` と同じ）。
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or_default()
}

/// ファイルに置いた SQLite か。メモリの上の DB と、読むだけで開くものは除く。
fn is_sqlite_file(url: &str) -> bool {
    url.strip_prefix("sqlite:").is_some_and(|rest| {
        let path = rest.strip_prefix("//").unwrap_or(rest);
        !path.is_empty()
            && !path.starts_with(":memory:")
            && !path.contains("mode=memory")
            && !path.contains("mode=ro")
            && !path.contains("immutable=")
    })
}

/// SQLite なら置き場所を作り、ファイルが無くても作られるようにする。
///
/// `mode=rwc` を付けないと**存在しないファイルは開けずに失敗する**。初回起動が必ず
/// この経路を通るので、ここで面倒を見ておかないと「初めて動かした人だけ落ちる」になる。
fn prepare_sqlite(url: &str) -> anyhow::Result<String> {
    let Some(rest) = url.strip_prefix("sqlite:") else {
        return Ok(url.to_string());
    };
    // `sqlite://path` と `sqlite:path` のどちらも受ける
    let path_part = rest.strip_prefix("//").unwrap_or(rest);
    let (path_part, query) = match path_part.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (path_part, None),
    };

    // メモリDB（テスト用）はファイルを作らない
    if path_part.is_empty() || path_part.starts_with(":memory:") {
        return Ok(url.to_string());
    }

    if let Some(dir) = Path::new(path_part).parent()
        && !dir.as_os_str().is_empty()
    {
        std::fs::create_dir_all(dir).map_err(|err| {
            anyhow::anyhow!("DB の置き場所を作れません（{}）: {err}", dir.display())
        })?;
    }

    let has_mode = query.is_some_and(|query| query.contains("mode="));
    Ok(match (query, has_mode) {
        (_, true) => url.to_string(),
        (Some(query), false) => format!("sqlite://{path_part}?{query}&mode=rwc"),
        (None, false) => format!("sqlite://{path_part}?mode=rwc"),
    })
}

/// 接続文字列をログやエラーに出すときの伏せ字。
///
/// PostgreSQL の URL にはパスワードが入る。失敗したときにそのまま画面へ出すと、
/// **エラーメッセージ経由で秘密が漏れる**。
fn masked(url: &str) -> String {
    let Some((scheme, rest)) = url.split_once("://") else {
        return url.to_string();
    };
    match rest.split_once('@') {
        Some((_credentials, host)) => format!("{scheme}://***@{host}"),
        None => url.to_string(),
    }
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    #[test]
    fn sqlite_のURLには作成モードが足される() {
        // これが無いと、初めて動かしたときだけ「ファイルが無い」で落ちる
        assert_eq!(
            prepare_sqlite("sqlite:///tmp/x/dashboard.db").unwrap(),
            "sqlite:///tmp/x/dashboard.db?mode=rwc"
        );
        assert_eq!(
            prepare_sqlite("sqlite:///tmp/x/dashboard.db?cache=shared").unwrap(),
            "sqlite:///tmp/x/dashboard.db?cache=shared&mode=rwc"
        );
        // 明示されていれば尊重する
        assert_eq!(
            prepare_sqlite("sqlite:///tmp/x/dashboard.db?mode=ro").unwrap(),
            "sqlite:///tmp/x/dashboard.db?mode=ro"
        );
        let _ = std::fs::remove_dir_all("/tmp/x");
    }

    /// 読む側が書き込みを待つ形へ戻ると、ディスクが混んだ PC で一覧も選択画面も数秒止まる
    #[tokio::test]
    async fn 書き込みがDBを握っている最中でも読む側は待たない() {
        use sea_orm::ConnectionTrait as _;

        let dir = std::env::temp_dir().join(format!("adash-db-wal-{}", Uuid::new_v4()));
        let url = format!("sqlite://{}", dir.join("dashboard.db").display());
        let writer = connect(&url).await.unwrap();
        let reader = connect(&url).await.unwrap();

        writer.execute_unprepared("BEGIN EXCLUSIVE").await.unwrap();
        let read = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            entity::accounts::Entity::find().all(&reader),
        )
        .await;
        drop((writer, reader));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(
            matches!(&read, Ok(Ok(rows)) if rows.len() == 1),
            "書き込みの最中に読めません：{read:?}"
        );
    }

    #[test]
    fn 書き込みの形を変えるのはファイルに置いたSQLiteだけ() {
        assert!(is_sqlite_file("sqlite:///tmp/x/dashboard.db?mode=rwc"));
        assert!(is_sqlite_file("sqlite:dashboard.db"));
        assert!(!is_sqlite_file("sqlite::memory:"));
        assert!(!is_sqlite_file("sqlite:///tmp/x/dashboard.db?mode=ro"));
        assert!(!is_sqlite_file("postgres://user:pass@db/agentdashboard"));
    }

    #[test]
    fn postgres_のURLは触らない() {
        let url = "postgres://user:pass@localhost/agentdashboard";
        assert_eq!(prepare_sqlite(url).unwrap(), url);
    }

    #[test]
    fn 接続文字列のパスワードは伏せる() {
        // 失敗のたびにエラーメッセージへ秘密が乗るのを防ぐ
        assert_eq!(
            masked("postgres://user:pass@db:5432/agentdashboard"),
            "postgres://***@db:5432/agentdashboard"
        );
        assert_eq!(
            masked("sqlite:///tmp/dashboard.db"),
            "sqlite:///tmp/dashboard.db"
        );
    }
}
