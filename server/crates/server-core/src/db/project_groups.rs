//! PJT のグループの読み書き。
//!
//! # 書き換えは全部1つの取引で、断るなら1行も書かない
//!
//! グループと枠の両方を触る操作は、途中で止まると「どこにも入っていない枠」や
//! 「順番の重なった枠」が残る。**確かめを先に全部済ませてから書く**。
//!
//! # 取引の最初に書き込みを置く
//!
//! [`lock`] は中身の変わらない更新を1本打つ。SQLite は読んでから書く取引を、間に他の
//! 書き込みが入ると**待たずに失敗させる**（WAL の下）ので、先に書き込みの権利を取る。
//! PostgreSQL では同じ1本がそのアカウントの枠の行を掴み、並行する操作を順に通す。

use super::entity::{project_groups, projects};
use protocol::ws::ProjectKind;
use sea_orm::{
    ActiveValue::Set, ColumnTrait, ConnectionTrait, DatabaseConnection, DbErr, EntityTrait,
    QueryFilter, QueryOrder, SqlErr, TransactionTrait, sea_query::Expr,
};
use std::collections::HashSet;
use uuid::Uuid;

/// グループの名前の上限（字数）。
pub const NAME_LIMIT: usize = 60;

/// 設定フォルダ（harness）の枠がいつも入る、固定のグループの名前。
///
/// **行は作らない**——枠の種類から決まる（`group_id` はいつも NULL）。利用者のグループには
/// この名前を付けられない（画面で2つ並んで見分けが付かなくなる）。
pub const HARNESS_GROUP_NAME: &str = "ハーネス";

/// グループの操作を断る理由。どれで断っても1行も書かない。
#[derive(Debug, PartialEq, Eq)]
pub enum GroupRefusal {
    /// 知らない ID か、他人のもの。言い分けない
    Unknown,
    /// 同じ ID が2回入っている
    Duplicate(Uuid),
    /// 設定フォルダの枠はグループに入らない
    Harness(Uuid),
    /// 並びの丸ごと差し替えに、足りないグループか枠がある
    Incomplete,
    EmptyName,
    LongName,
    /// 固定のグループの名前
    ReservedName,
    /// 同じ名前のグループが既にある
    NameTaken(String),
}

/// 並びの丸ごと差し替え（`PUT /api/projects/layout` の中身）。
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Layout {
    /// グループを並べたい順に。**全部のグループを1回ずつ**
    pub groups: Vec<LayoutGroup>,
    /// どのグループにも入れない枠を、並べたい順に
    pub ungrouped: Vec<Uuid>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct LayoutGroup {
    pub id: Uuid,
    /// そのグループの中の枠を、並べたい順に
    pub project_ids: Vec<Uuid>,
}

/// 前後の空白を落とし、空・長すぎる名前・固定のグループの名前を断る。
pub fn clean_name(raw: &str) -> Result<String, GroupRefusal> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(GroupRefusal::EmptyName);
    }
    if name.chars().count() > NAME_LIMIT {
        return Err(GroupRefusal::LongName);
    }
    if name == HARNESS_GROUP_NAME {
        return Err(GroupRefusal::ReservedName);
    }
    Ok(name.to_string())
}

/// そのアカウントのグループを並び順で返す。
pub async fn list<C: ConnectionTrait>(
    db: &C,
    account_id: Uuid,
) -> Result<Vec<project_groups::Model>, DbErr> {
    project_groups::Entity::find()
        .filter(project_groups::Column::AccountId.eq(account_id))
        .order_by_asc(project_groups::Column::Position)
        .order_by_asc(project_groups::Column::Id)
        .all(db)
        .await
}

/// グループを作って末尾に置き、`project_ids` の枠を入れる（他のグループからは移る）。
///
/// 枠の `position` は動かさないので、グループの中の順は今の枠の順になる。
pub async fn create(
    db: &DatabaseConnection,
    account_id: Uuid,
    name: &str,
    project_ids: &[Uuid],
    now: i64,
) -> Result<Result<project_groups::Model, GroupRefusal>, DbErr> {
    let name = match clean_name(name) {
        Ok(name) => name,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let txn = db.begin().await?;
    lock(&txn, account_id).await?;

    let rows = super::projects::list(&txn, account_id).await?;
    let mut seen = HashSet::new();
    for id in project_ids {
        if let Err(refusal) = check_project(&rows, &mut seen, *id) {
            return Ok(Err(refusal));
        }
    }
    let groups = list(&txn, account_id).await?;
    if groups.iter().any(|group| group.name == name) {
        return Ok(Err(GroupRefusal::NameTaken(name)));
    }

    let group = project_groups::Model {
        id: Uuid::new_v4(),
        account_id,
        name,
        position: groups
            .last()
            .map_or(0, |last| last.position.saturating_add(1)),
        created_at: now,
    };
    let insert = project_groups::Entity::insert(project_groups::ActiveModel {
        id: Set(group.id),
        account_id: Set(group.account_id),
        name: Set(group.name.clone()),
        position: Set(group.position),
        created_at: Set(group.created_at),
    })
    .exec(&txn)
    .await;
    if let Err(err) = insert {
        return name_conflict(err, &group.name);
    }
    if !project_ids.is_empty() {
        projects::Entity::update_many()
            .col_expr(projects::Column::GroupId, Expr::value(Some(group.id)))
            .filter(projects::Column::AccountId.eq(account_id))
            .filter(projects::Column::Id.is_in(project_ids.iter().copied()))
            .exec(&txn)
            .await?;
    }
    txn.commit().await?;
    Ok(Ok(group))
}

/// グループの名前を変える。
pub async fn rename(
    db: &DatabaseConnection,
    account_id: Uuid,
    id: Uuid,
    name: &str,
) -> Result<Result<(), GroupRefusal>, DbErr> {
    let name = match clean_name(name) {
        Ok(name) => name,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let txn = db.begin().await?;
    lock(&txn, account_id).await?;

    let groups = list(&txn, account_id).await?;
    if !groups.iter().any(|group| group.id == id) {
        return Ok(Err(GroupRefusal::Unknown));
    }
    if groups
        .iter()
        .any(|group| group.id != id && group.name == name)
    {
        return Ok(Err(GroupRefusal::NameTaken(name)));
    }
    let update = project_groups::Entity::update_many()
        .col_expr(project_groups::Column::Name, Expr::value(name.clone()))
        .filter(project_groups::Column::Id.eq(id))
        .filter(project_groups::Column::AccountId.eq(account_id))
        .exec(&txn)
        .await;
    if let Err(err) = update {
        return name_conflict(err, &name);
    }
    txn.commit().await?;
    Ok(Ok(()))
}

/// グループだけを消す。中の枠はグループなしへ戻る（枠もセッションも消さない）。
pub async fn remove(
    db: &DatabaseConnection,
    account_id: Uuid,
    id: Uuid,
) -> Result<Result<(), GroupRefusal>, DbErr> {
    let txn = db.begin().await?;
    lock(&txn, account_id).await?;

    projects::Entity::update_many()
        .col_expr(projects::Column::GroupId, Expr::value(None::<Uuid>))
        .filter(projects::Column::AccountId.eq(account_id))
        .filter(projects::Column::GroupId.eq(id))
        .exec(&txn)
        .await?;
    let outcome = project_groups::Entity::delete_many()
        .filter(project_groups::Column::Id.eq(id))
        .filter(project_groups::Column::AccountId.eq(account_id))
        .exec(&txn)
        .await?;
    if outcome.rows_affected == 0 {
        return Ok(Err(GroupRefusal::Unknown));
    }
    txn.commit().await?;
    Ok(Ok(()))
}

/// グループの順・枠の所属・枠の順を丸ごと差し替える。
///
/// 全部のグループと、種類が PJT の全部の枠が**ちょうど1回ずつ**要る。枠の `position` は
/// グループの順 → 中の順 → グループなしの順で 0 から振り直す。設定フォルダの枠は触らない。
pub async fn apply_layout(
    db: &DatabaseConnection,
    account_id: Uuid,
    layout: &Layout,
) -> Result<Result<(), GroupRefusal>, DbErr> {
    let txn = db.begin().await?;
    lock(&txn, account_id).await?;

    let groups = list(&txn, account_id).await?;
    let rows = super::projects::list(&txn, account_id).await?;

    let mut seen_groups = HashSet::new();
    for entry in &layout.groups {
        if !seen_groups.insert(entry.id) {
            return Ok(Err(GroupRefusal::Duplicate(entry.id)));
        }
        if !groups.iter().any(|group| group.id == entry.id) {
            return Ok(Err(GroupRefusal::Unknown));
        }
    }
    let ordered: Vec<(Option<Uuid>, Uuid)> = layout
        .groups
        .iter()
        .flat_map(|entry| {
            entry
                .project_ids
                .iter()
                .map(|project| (Some(entry.id), *project))
        })
        .chain(layout.ungrouped.iter().map(|project| (None, *project)))
        .collect();
    let mut seen = HashSet::new();
    for (_, project) in &ordered {
        if let Err(refusal) = check_project(&rows, &mut seen, *project) {
            return Ok(Err(refusal));
        }
    }
    let expected = rows
        .iter()
        .filter(|row| ProjectKind::from_column(&row.kind) == ProjectKind::Project)
        .count();
    if seen_groups.len() != groups.len() || seen.len() != expected {
        return Ok(Err(GroupRefusal::Incomplete));
    }

    for (position, entry) in layout.groups.iter().enumerate() {
        project_groups::Entity::update_many()
            .col_expr(
                project_groups::Column::Position,
                Expr::value(index(position)),
            )
            .filter(project_groups::Column::Id.eq(entry.id))
            .filter(project_groups::Column::AccountId.eq(account_id))
            .exec(&txn)
            .await?;
    }
    for (position, (group_id, project)) in ordered.iter().enumerate() {
        let position = index(position);
        if rows
            .iter()
            .any(|row| row.id == *project && row.position == position && row.group_id == *group_id)
        {
            continue;
        }
        projects::Entity::update_many()
            .col_expr(projects::Column::Position, Expr::value(position))
            .col_expr(projects::Column::GroupId, Expr::value(*group_id))
            .filter(projects::Column::Id.eq(*project))
            .filter(projects::Column::AccountId.eq(account_id))
            .exec(&txn)
            .await?;
    }
    txn.commit().await?;
    Ok(Ok(()))
}

/// 名指された枠が、自分の PJT で、まだ出てきていないことを確かめる。
fn check_project(
    rows: &[projects::Model],
    seen: &mut HashSet<Uuid>,
    id: Uuid,
) -> Result<(), GroupRefusal> {
    if !seen.insert(id) {
        return Err(GroupRefusal::Duplicate(id));
    }
    match rows.iter().find(|row| row.id == id) {
        None => Err(GroupRefusal::Unknown),
        Some(row) if ProjectKind::from_column(&row.kind) == ProjectKind::Harness => {
            Err(GroupRefusal::Harness(id))
        }
        Some(_) => Ok(()),
    }
}

async fn lock<C: ConnectionTrait>(db: &C, account_id: Uuid) -> Result<(), DbErr> {
    projects::Entity::update_many()
        .col_expr(
            projects::Column::Position,
            Expr::col(projects::Column::Position),
        )
        .filter(projects::Column::AccountId.eq(account_id))
        .exec(db)
        .await?;
    Ok(())
}

/// 名前の確かめの後で、並行した操作が同じ名前を入れた場合は索引が断る。
fn name_conflict<T>(err: DbErr, name: &str) -> Result<Result<T, GroupRefusal>, DbErr> {
    match err.sql_err() {
        Some(SqlErr::UniqueConstraintViolation(_)) => {
            Ok(Err(GroupRefusal::NameTaken(name.to_string())))
        }
        _ => Err(err),
    }
}

fn index(position: usize) -> i32 {
    i32::try_from(position).unwrap_or(i32::MAX)
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    #[test]
    fn 名前は前後の空白を落とし_空と60字超を断る() {
        assert_eq!(clean_name("  仕事\u{3000}"), Ok("仕事".to_string()));
        assert_eq!(clean_name(" \u{3000} "), Err(GroupRefusal::EmptyName));
        assert!(clean_name(&"あ".repeat(NAME_LIMIT)).is_ok());
        assert_eq!(
            clean_name(&"あ".repeat(NAME_LIMIT + 1)),
            Err(GroupRefusal::LongName)
        );
    }
}
