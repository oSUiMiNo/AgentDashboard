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

/// どのグループにも入れない枠の見出し。
pub const UNGROUPED_NAME: &str = "グループなし";

/// 枠の記録が無いフォルダの見出し（画面だけが出す）。
pub const UNREGISTERED_NAME: &str = "未登録のフォルダ";

/// 利用者のグループに付けられない、固定の見出しの名前。
const RESERVED_NAMES: [&str; 3] = [HARNESS_GROUP_NAME, UNGROUPED_NAME, UNREGISTERED_NAME];

/// グループの操作を断る理由。どれで断っても1行も書かない。
#[derive(Debug, PartialEq, Eq)]
pub enum GroupRefusal {
    /// 知らない ID か、他人のもの。言い分けない
    Unknown,
    /// 同じ ID が2回入っている
    Duplicate(Uuid),
    /// 設定フォルダの枠はグループに入らない
    Harness(Uuid),
    EmptyName,
    LongName,
    /// 固定の見出しの名前（当たった名前）
    ReservedName(&'static str),
    /// 同じ名前のグループが既にある
    NameTaken(String),
}

/// `PUT /api/projects/layout` の中身。並びへの操作を1つ。
///
/// 丸ごとの並びではなく操作を受けるのは、送り手の手元が古くても、ほかの変更を
/// 元へ戻さないため。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum LayoutOp {
    /// この順で、移し先（`None` はグループなし）の末尾へ移す
    Move {
        project_ids: Vec<Uuid>,
        group_id: Option<Uuid>,
    },
    /// 区切りの中の順を変える。名指された枠が今いる場所だけを、この順で入れ替える
    Order {
        group_id: Option<Uuid>,
        project_ids: Vec<Uuid>,
    },
    /// グループの順。名指されないグループは、今の順のまま後ろ
    Groups { group_ids: Vec<Uuid> },
}

/// 枠の並び（グループの順と、区切りごとの枠の順）。
#[derive(Debug, PartialEq, Eq)]
struct Layout {
    groups: Vec<(Uuid, Vec<Uuid>)>,
    ungrouped: Vec<Uuid>,
}

impl Layout {
    /// `groups` と `rows` は並び順。設定フォルダの枠は入れない。
    fn of(groups: &[Uuid], rows: &[projects::Model]) -> Self {
        let mut layout = Self {
            groups: groups.iter().map(|id| (*id, Vec::new())).collect(),
            ungrouped: Vec::new(),
        };
        for row in rows {
            if ProjectKind::from_column(&row.kind) == ProjectKind::Project {
                let at = row.group_id.filter(|id| groups.contains(id));
                layout.section(at).push(row.id);
            }
        }
        layout
    }

    /// `group_id` は `groups` にあるものだけを渡す。
    fn section(&mut self, group_id: Option<Uuid>) -> &mut Vec<Uuid> {
        match self.groups.iter_mut().find(|(id, _)| Some(*id) == group_id) {
            Some((_, members)) => members,
            None => &mut self.ungrouped,
        }
    }
}

/// いまの並びに操作を当てた並びを作る。**DB に触らない。**
fn rearrange(
    groups: &[Uuid],
    rows: &[projects::Model],
    op: &LayoutOp,
) -> Result<Layout, GroupRefusal> {
    let mut layout = Layout::of(groups, rows);
    let known_group = |group_id: Option<Uuid>| match group_id {
        Some(id) if !groups.contains(&id) => Err(GroupRefusal::Unknown),
        _ => Ok(()),
    };
    let known_projects = |ids: &[Uuid]| {
        let mut seen = HashSet::new();
        ids.iter()
            .try_for_each(|id| check_project(rows, &mut seen, *id))
    };
    match op {
        LayoutOp::Move {
            project_ids,
            group_id,
        } => {
            known_group(*group_id)?;
            known_projects(project_ids)?;
            for members in layout
                .groups
                .iter_mut()
                .map(|(_, members)| members)
                .chain([&mut layout.ungrouped])
            {
                members.retain(|id| !project_ids.contains(id));
            }
            layout.section(*group_id).extend_from_slice(project_ids);
        }
        LayoutOp::Order {
            group_id,
            project_ids,
        } => {
            known_group(*group_id)?;
            known_projects(project_ids)?;
            let members = layout.section(*group_id);
            // ほかの端末が移して今は居ない枠は飛ばす
            let named: Vec<Uuid> = project_ids
                .iter()
                .copied()
                .filter(|id| members.contains(id))
                .collect();
            let mut next = named.iter();
            for member in members.iter_mut() {
                if named.contains(member) {
                    *member = *next.next().expect("名指された数と居る場所の数は同じ");
                }
            }
        }
        LayoutOp::Groups { group_ids } => {
            let mut seen = HashSet::new();
            for id in group_ids {
                if !seen.insert(*id) {
                    return Err(GroupRefusal::Duplicate(*id));
                }
                known_group(Some(*id))?;
            }
            // 安定な並べ替えなので、名指されないものは今の順のまま後ろに残る
            layout.groups.sort_by_key(|(id, _)| {
                group_ids
                    .iter()
                    .position(|named| named == id)
                    .unwrap_or(group_ids.len())
            });
        }
    }
    Ok(layout)
}

/// 前後の空白を落とし、空・長すぎる名前・固定の見出しの名前を断る。
pub fn clean_name(raw: &str) -> Result<String, GroupRefusal> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(GroupRefusal::EmptyName);
    }
    if name.chars().count() > NAME_LIMIT {
        return Err(GroupRefusal::LongName);
    }
    if let Some(fixed) = RESERVED_NAMES.into_iter().find(|fixed| *fixed == name) {
        return Err(GroupRefusal::ReservedName(fixed));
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

/// グループの順・枠の所属・枠の順に、操作を1つ当てる。
///
/// 今の並びは鍵を取った後で読む。枠の `position` はグループの順 → 中の順 →
/// グループなしの順で 0 から振り直す。設定フォルダの枠は触らない。
pub async fn apply_layout(
    db: &DatabaseConnection,
    account_id: Uuid,
    op: &LayoutOp,
) -> Result<Result<(), GroupRefusal>, DbErr> {
    let txn = db.begin().await?;
    lock(&txn, account_id).await?;

    let groups = list(&txn, account_id).await?;
    let rows = super::projects::list(&txn, account_id).await?;
    let group_ids: Vec<Uuid> = groups.iter().map(|group| group.id).collect();
    let layout = match rearrange(&group_ids, &rows, op) {
        Ok(layout) => layout,
        Err(refusal) => return Ok(Err(refusal)),
    };

    for (position, (id, _)) in layout.groups.iter().enumerate() {
        let position = index(position);
        if groups
            .iter()
            .any(|group| group.id == *id && group.position == position)
        {
            continue;
        }
        project_groups::Entity::update_many()
            .col_expr(project_groups::Column::Position, Expr::value(position))
            .filter(project_groups::Column::Id.eq(*id))
            .filter(project_groups::Column::AccountId.eq(account_id))
            .exec(&txn)
            .await?;
    }
    let mut ordered: Vec<(Option<Uuid>, Uuid)> = Vec::new();
    for (group, members) in layout.groups {
        ordered.extend(members.into_iter().map(|project| (Some(group), project)));
    }
    ordered.extend(layout.ungrouped.into_iter().map(|project| (None, project)));
    for (position, (group_id, project)) in ordered.into_iter().enumerate() {
        let position = index(position);
        if rows
            .iter()
            .any(|row| row.id == project && row.position == position && row.group_id == group_id)
        {
            continue;
        }
        projects::Entity::update_many()
            .col_expr(projects::Column::Position, Expr::value(position))
            .col_expr(projects::Column::GroupId, Expr::value(group_id))
            .filter(projects::Column::Id.eq(project))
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

pub(super) async fn lock<C: ConnectionTrait>(db: &C, account_id: Uuid) -> Result<(), DbErr> {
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

    #[test]
    fn 固定の見出し3つの名前は付けられず_当たった名前を返す() {
        for fixed in ["ハーネス", "グループなし", "未登録のフォルダ"] {
            assert_eq!(
                clean_name(&format!(" {fixed}\u{3000}")),
                Err(GroupRefusal::ReservedName(fixed))
            );
        }
        assert!(clean_name("グループなし 2").is_ok());
    }

    const G1: Uuid = Uuid::from_u128(0x101);
    const G2: Uuid = Uuid::from_u128(0x102);
    const G3: Uuid = Uuid::from_u128(0x103);

    fn id(n: u128) -> Uuid {
        Uuid::from_u128(n)
    }

    fn ids(numbers: &[u128]) -> Vec<Uuid> {
        numbers.iter().copied().map(id).collect()
    }

    fn row(n: u128, group_id: Option<Uuid>, kind: ProjectKind) -> projects::Model {
        projects::Model {
            id: id(n),
            account_id: id(0xacc),
            agent_id: id(0xa9),
            path: format!("/dev/{n}"),
            created_at: 0,
            position: 0,
            kind: kind.as_str().to_string(),
            group_id,
        }
    }

    /// G1 に 1・2・3、G2 に 4、G3 は空、グループなしに 5・6。9 は設定フォルダ。
    fn board() -> Vec<projects::Model> {
        let project = ProjectKind::Project;
        vec![
            row(9, None, ProjectKind::Harness),
            row(1, Some(G1), project),
            row(5, None, project),
            row(2, Some(G1), project),
            row(4, Some(G2), project),
            row(3, Some(G1), project),
            row(6, Some(id(0xdead)), project),
        ]
    }

    fn after(op: LayoutOp) -> Result<Layout, GroupRefusal> {
        rearrange(&[G1, G2, G3], &board(), &op)
    }

    fn layout(groups: [(Uuid, &[u128]); 3], ungrouped: &[u128]) -> Layout {
        Layout {
            groups: groups
                .into_iter()
                .map(|(group, members)| (group, ids(members)))
                .collect(),
            ungrouped: ids(ungrouped),
        }
    }

    #[test]
    fn 移すと移し先の末尾へ送った順で入る() {
        assert_eq!(
            after(LayoutOp::Move {
                project_ids: ids(&[5, 1]),
                group_id: Some(G2),
            }),
            Ok(layout([(G1, &[2, 3]), (G2, &[4, 5, 1]), (G3, &[])], &[6]))
        );
        assert_eq!(
            after(LayoutOp::Move {
                project_ids: ids(&[2]),
                group_id: None,
            }),
            Ok(layout([(G1, &[1, 3]), (G2, &[4]), (G3, &[])], &[5, 6, 2]))
        );
    }

    #[test]
    fn 順の入れ替えは名指された枠の場所だけで_隠れた枠は動かない() {
        assert_eq!(
            after(LayoutOp::Order {
                group_id: Some(G1),
                project_ids: ids(&[3, 1]),
            }),
            Ok(layout([(G1, &[3, 2, 1]), (G2, &[4]), (G3, &[])], &[5, 6]))
        );
        assert_eq!(
            after(LayoutOp::Order {
                group_id: None,
                project_ids: ids(&[6, 5]),
            }),
            Ok(layout([(G1, &[1, 2, 3]), (G2, &[4]), (G3, &[])], &[6, 5]))
        );
    }

    #[test]
    fn 順の入れ替えは今その区切りに居ない枠を飛ばす() {
        // 4 は G2、5 はグループなしへ移されている
        assert_eq!(
            after(LayoutOp::Order {
                group_id: Some(G1),
                project_ids: ids(&[4, 2, 5, 1]),
            }),
            Ok(layout([(G1, &[2, 1, 3]), (G2, &[4]), (G3, &[])], &[5, 6]))
        );
    }

    #[test]
    fn グループの順は名指された順で_残りは今の順のまま後ろ() {
        assert_eq!(
            after(LayoutOp::Groups {
                group_ids: vec![G3]
            }),
            Ok(Layout {
                groups: vec![(G3, vec![]), (G1, ids(&[1, 2, 3])), (G2, ids(&[4]))],
                ungrouped: ids(&[5, 6]),
            })
        );
        assert_eq!(
            after(LayoutOp::Groups {
                group_ids: vec![G2, G1, G3]
            })
            .map(|layout| layout.groups.iter().map(|each| each.0).collect::<Vec<_>>()),
            Ok(vec![G2, G1, G3])
        );
    }

    #[test]
    fn 知らないもの_2回_設定フォルダを含む操作は断る() {
        let unknown = id(0xbeef);
        let moving = |project_ids: Vec<Uuid>, group_id| LayoutOp::Move {
            project_ids,
            group_id,
        };
        let ordering = |project_ids: Vec<Uuid>, group_id| LayoutOp::Order {
            group_id,
            project_ids,
        };
        let groups = |group_ids| LayoutOp::Groups { group_ids };
        for (op, expected) in [
            (moving(ids(&[1]), Some(unknown)), GroupRefusal::Unknown),
            (moving(vec![unknown], Some(G1)), GroupRefusal::Unknown),
            (
                moving(ids(&[1, 1]), Some(G2)),
                GroupRefusal::Duplicate(id(1)),
            ),
            (moving(ids(&[9]), Some(G2)), GroupRefusal::Harness(id(9))),
            (ordering(ids(&[1]), Some(unknown)), GroupRefusal::Unknown),
            (ordering(vec![unknown], Some(G1)), GroupRefusal::Unknown),
            (
                ordering(ids(&[2, 2]), Some(G1)),
                GroupRefusal::Duplicate(id(2)),
            ),
            (ordering(ids(&[9]), None), GroupRefusal::Harness(id(9))),
            (groups(vec![G1, unknown]), GroupRefusal::Unknown),
            (groups(vec![G2, G2]), GroupRefusal::Duplicate(G2)),
        ] {
            assert_eq!(after(op.clone()), Err(expected), "{op:?}");
        }
    }

    #[test]
    fn 操作は画面が送る形のまま読める() {
        for (text, expected) in [
            (
                format!(
                    r#"{{"op":"move","project_ids":["{}"],"group_id":null}}"#,
                    id(1)
                ),
                LayoutOp::Move {
                    project_ids: ids(&[1]),
                    group_id: None,
                },
            ),
            (
                format!(r#"{{"op":"order","group_id":"{G1}","project_ids":[]}}"#),
                LayoutOp::Order {
                    group_id: Some(G1),
                    project_ids: vec![],
                },
            ),
            (
                format!(r#"{{"op":"groups","group_ids":["{G2}"]}}"#),
                LayoutOp::Groups {
                    group_ids: vec![G2],
                },
            ),
        ] {
            assert_eq!(
                serde_json::from_str::<LayoutOp>(&text).ok(),
                Some(expected),
                "{text}"
            );
        }
    }
}
