use protocol::ws::{ErrorKind, ProjectKind};
use sea_orm_migration::prelude::*;
use sea_orm_migration::sea_orm::{ConnectionTrait, TryGetable as _};
use std::collections::BTreeSet;
use uuid::Uuid;

const HARNESS_TAILS: &[&str] = &["/.claude", "/.codex", "/.config/opencode"];

const NOTICE_SOURCE: &str = "harness";

const NOTICE_MESSAGE: &str = ".claude などの設定フォルダの枠を、PJT の一覧から「ハーネス」へ移しました。一覧の上の切り替えから開けます";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if manager.has_column("projects", "kind").await? {
            return Ok(());
        }
        manager
            .alter_table(
                Table::alter()
                    .table(Projects::Table)
                    .add_column(
                        ColumnDef::new(Projects::Kind)
                            .string()
                            .not_null()
                            .default(ProjectKind::Project.as_str()),
                    )
                    .to_owned(),
            )
            .await?;
        backfill(manager).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .alter_table(
                Table::alter()
                    .table(Projects::Table)
                    .drop_column(Projects::Kind)
                    .to_owned(),
            )
            .await
    }
}

async fn backfill(manager: &SchemaManager<'_>) -> Result<(), DbErr> {
    let db = manager.get_connection();

    let select = Query::select()
        .column(Projects::Id)
        .column(Projects::AccountId)
        .column(Projects::Path)
        .from(Projects::Table)
        .order_by(Projects::CreatedAt, Order::Asc)
        .order_by(Projects::Id, Order::Asc)
        .to_owned();

    let mut moved_accounts: BTreeSet<Uuid> = BTreeSet::new();
    for row in db.query_all(&select).await? {
        let path = String::try_get(&row, "", "path")?;
        if !HARNESS_TAILS.iter().any(|tail| path.ends_with(tail)) {
            continue;
        }
        let id = Uuid::try_get(&row, "", "id")?;
        let account_id = Uuid::try_get(&row, "", "account_id")?;

        let update = Query::update()
            .table(Projects::Table)
            .value(Projects::Kind, ProjectKind::Harness.as_str())
            .and_where(Expr::col(Projects::Id).eq(id))
            .to_owned();
        db.execute(&update).await?;
        moved_accounts.insert(account_id);
    }

    let now = crate::db::now_ms();
    for account_id in moved_accounts {
        let insert = Query::insert()
            .into_table(Notices::Table)
            .columns([
                Notices::Id,
                Notices::AccountId,
                Notices::Source,
                Notices::Kind,
                Notices::Message,
                Notices::CreatedAt,
            ])
            .values_panic([
                Uuid::new_v4().into(),
                account_id.into(),
                NOTICE_SOURCE.into(),
                ErrorKind::Other.as_str().into(),
                NOTICE_MESSAGE.into(),
                now.into(),
            ])
            .to_owned();
        db.execute(&insert).await?;
    }

    Ok(())
}

#[derive(DeriveIden)]
enum Projects {
    Table,
    Id,
    AccountId,
    Path,
    CreatedAt,
    Kind,
}

#[derive(DeriveIden)]
enum Notices {
    Table,
    Id,
    AccountId,
    Source,
    Kind,
    Message,
    CreatedAt,
}
