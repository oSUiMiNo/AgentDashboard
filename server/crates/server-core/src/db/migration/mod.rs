//! スキーマの適用（セルフホスト化設計§3-2）。
//!
//! **サーバ起動時に `MigratorTrait::up` を自動実行する。** 手でマイグレーションコマンドを
//! 叩かせない理由は、セルフホストの初回 `docker compose up` とローカルの初回起動を
//! 「手作業ゼロでスキーマが揃う」状態にしたいため（5分セットアップ。設計§14-4）。
//!
//! 冪等なので、既に適用済みの環境で再実行しても何も起きない。

mod m20260731_000001_init;
mod m20260801_000002_agent_capabilities;
mod m20260805_000003_projects;
mod m20260810_000004_token_kind;
mod m20260825_000005_session_title;
mod m20260902_000006_position;
mod m20260903_000007_session_nicknames;
mod m20260905_000008_notices;
mod m20260905_000009_session_branches;
mod m20260910_000010_resumed_from;
mod m20260913_000011_memos;
mod m20260913_000012_memo_blobs;
mod m20261130_000013_project_kind;
mod m20261228_000014_project_groups;

use sea_orm_migration::prelude::*;

pub struct Migrator;

#[async_trait::async_trait]
impl MigratorTrait for Migrator {
    fn migrations() -> Vec<Box<dyn MigrationTrait>> {
        vec![
            Box::new(m20260731_000001_init::Migration),
            Box::new(m20260801_000002_agent_capabilities::Migration),
            Box::new(m20260805_000003_projects::Migration),
            Box::new(m20260810_000004_token_kind::Migration),
            Box::new(m20260825_000005_session_title::Migration),
            Box::new(m20260902_000006_position::Migration),
            Box::new(m20260903_000007_session_nicknames::Migration),
            Box::new(m20260905_000008_notices::Migration),
            Box::new(m20260905_000009_session_branches::Migration),
            Box::new(m20260910_000010_resumed_from::Migration),
            Box::new(m20260913_000011_memos::Migration),
            Box::new(m20260913_000012_memo_blobs::Migration),
            Box::new(m20261130_000013_project_kind::Migration),
            Box::new(m20261228_000014_project_groups::Migration),
        ]
    }
}
