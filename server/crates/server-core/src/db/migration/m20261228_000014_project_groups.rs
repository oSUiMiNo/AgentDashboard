//! PJT のグループ（利用者が名前を付ける束）の表と、枠がどこに入っているかの列。
//!
//! `group_id` は NULL を許す。NULL は「グループなし」で、番兵を置かないのは、ユニーク索引に
//! 入らない列だから（`agent_id` が番兵なのは索引の都合。`entity::projects` を参照）。
//! 外部キーは張らない。SQLite は後から足す列に外部キーを張れないので、参照の後始末は
//! `db::project_groups` が取引の中で行う。

use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .create_table(
                Table::create()
                    .table(ProjectGroups::Table)
                    .if_not_exists()
                    .col(
                        ColumnDef::new(ProjectGroups::Id)
                            .uuid()
                            .not_null()
                            .primary_key(),
                    )
                    .col(ColumnDef::new(ProjectGroups::AccountId).uuid().not_null())
                    .col(ColumnDef::new(ProjectGroups::Name).string().not_null())
                    .col(ColumnDef::new(ProjectGroups::Position).integer().not_null())
                    .col(
                        ColumnDef::new(ProjectGroups::CreatedAt)
                            .big_integer()
                            .not_null(),
                    )
                    .to_owned(),
            )
            .await?;
        manager
            .create_index(
                Index::create()
                    .name("idx_project_groups_account_name")
                    .table(ProjectGroups::Table)
                    .col(ProjectGroups::AccountId)
                    .col(ProjectGroups::Name)
                    .unique()
                    .if_not_exists()
                    .to_owned(),
            )
            .await?;
        if manager.has_column("projects", "group_id").await? {
            return Ok(());
        }
        manager
            .alter_table(
                Table::alter()
                    .table(Projects::Table)
                    .add_column(ColumnDef::new(Projects::GroupId).uuid().null())
                    .to_owned(),
            )
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .alter_table(
                Table::alter()
                    .table(Projects::Table)
                    .drop_column(Projects::GroupId)
                    .to_owned(),
            )
            .await?;
        manager
            .drop_table(Table::drop().table(ProjectGroups::Table).to_owned())
            .await
    }
}

#[derive(DeriveIden)]
enum ProjectGroups {
    Table,
    Id,
    AccountId,
    Name,
    Position,
    CreatedAt,
}

#[derive(DeriveIden)]
enum Projects {
    Table,
    GroupId,
}
