//! 追加した PJT 枠の読み書き（イシューグループ_2026_0805_0514 設計§2）。
//!
//! # 番兵はここにしか無い
//!
//! ローカルモードには PC という単位が無い。それを表す nil UUID の綴りは
//! **このファイルの [`LOCAL_AGENT`] 1つだけ**にする。他所で `Uuid::nil()` と書くと、
//! 意味の違う nil（[`super::SERVER_SCOPE_ID`] など）と見分けが付かなくなり、
//! 片方だけ直したときに黙って壊れる。
//!
//! `hosts::LOCAL_HOST`（`"local"`）とも**別物**である。あちらは画面と REST の綴りで、
//! こちらは DB の値。同じ「ローカル」でも、変えたときに影響する範囲が違う。
//!
//! # 読み替えは1本に閉じる
//!
//! `sessions.agent_id` は `Option<Uuid>` のままにしてある（既に配ったスキーマを
//! 変える理由が無い）。したがって「`None` ⇄ 番兵」の読み替えが要るが、これを各所で
//! 書くと必ずどこかで忘れる。[`to_column`] と [`from_column`] だけを使うこと。

use super::entity::projects;
use protocol::{AgentId, ws::ProjectKind};
use sea_orm::{
    ActiveValue::Set, ColumnTrait, ConnectionTrait, DatabaseConnection, DbErr, EntityTrait,
    QueryFilter, QueryOrder, TransactionTrait, sea_query::Expr,
};
use uuid::Uuid;

/// 「PC という単位が無い」を表す番兵（設計§2）。
///
/// **主キー相当の列に NULL を置けない**ため。ユニーク索引へ逃がしても、PostgreSQL では
/// NULL 同士が互いに別物と扱われ、同じ枠が二重に入る（PJTガイドライン「DB を相手に
/// するとき」で実際に踏んでいる）。
pub const LOCAL_AGENT: Uuid = Uuid::nil();

/// 宛先を列の値へ。`None`（ローカル）は番兵になる。
pub fn to_column(agent: Option<AgentId>) -> Uuid {
    agent.map(|id| id.0).unwrap_or(LOCAL_AGENT)
}

/// 列の値を宛先へ。番兵は `None` に戻る。
pub fn from_column(value: Uuid) -> Option<AgentId> {
    if value == LOCAL_AGENT {
        None
    } else {
        Some(AgentId(value))
    }
}

/// そのアカウントの枠を、**利用者が並べた順**に並べて返す。
///
/// 並びの正は `position`（並べ替え設計§2-3）。以前は `created_at` で固定していたが、
/// **利用者が自分で並べ替えられるようになった**ので、時刻はもう順序を決めない。
/// `created_at` は値としては守り続ける（起こし直しで動かさない）。
///
/// **セッションが居るかどうかで2群に分けることは、もうしない。** 群分けは画面の
/// 仕事だったが、利用者の並びと正面から衝突する（起動しただけで枠が飛ぶ）ので
/// 外した。ここは順序だけを保証する。
pub async fn list<C: ConnectionTrait>(
    db: &C,
    account_id: Uuid,
) -> Result<Vec<projects::Model>, DbErr> {
    projects::Entity::find()
        .filter(projects::Column::AccountId.eq(account_id))
        .order_by_asc(projects::Column::Position)
        // 同着は `id` で崩す。崩さないと SQLite と PostgreSQL で並びが変わりうる
        .order_by_asc(projects::Column::Id)
        .all(db)
        .await
}

/// 1つ引く。**必ずアカウントで絞る**（設計§18）。
///
/// 他人の枠は「無い」と同じ扱いになる——絞りをここに入れておけば、呼び出し側が
/// 帰属の確認を書き忘れても他人のものは出てこない。
pub async fn get(
    db: &DatabaseConnection,
    account_id: Uuid,
    id: Uuid,
) -> Result<Option<projects::Model>, DbErr> {
    projects::Entity::find_by_id(id)
        .filter(projects::Column::AccountId.eq(account_id))
        .one(db)
        .await
}

/// 枠を足す。**同じ（アカウント・PC・パス）が既にあれば、その行を返す**（ハーネスの枠なら、
/// 行を増やさず PJT へ付け替えて返す）。
///
/// 二重に押したときに増えないことを、判定ではなくユニーク索引で担保している。
/// 先に引いてから入れる形にしているのは、**既にある行の `id` を返す**必要があるため
/// （画面はその `id` で消しにくる）。競合で入れ損ねた場合も、もう一度引いて既存を返す。
pub async fn add(
    db: &DatabaseConnection,
    account_id: Uuid,
    agent: Option<AgentId>,
    path: &str,
    now: i64,
) -> Result<projects::Model, DbErr> {
    add_with_kind(db, account_id, agent, path, ProjectKind::Project, now).await
}

/// 同じ（アカウント・PC・パス）の枠が既にあれば、その種類を返す。
///
/// **足す前の判定に使う**（`api_add`）。記録を書き換えてからでは、断る理由も
/// 元の種類も失われる。
pub async fn kind_of(
    db: &DatabaseConnection,
    account_id: Uuid,
    agent: Option<AgentId>,
    path: &str,
) -> Result<Option<ProjectKind>, DbErr> {
    let agent_column = to_column(agent);
    Ok(find_same(db, account_id, agent_column, path)
        .await?
        .map(|row| ProjectKind::from_column(&row.kind)))
}

pub async fn add_with_kind(
    db: &DatabaseConnection,
    account_id: Uuid,
    agent: Option<AgentId>,
    path: &str,
    kind: ProjectKind,
    now: i64,
) -> Result<projects::Model, DbErr> {
    let agent_column = to_column(agent);

    if let Some(found) = find_same(db, account_id, agent_column, path).await? {
        return switch_kind(db, account_id, found, kind).await;
    }

    let row = projects::ActiveModel {
        id: Set(Uuid::new_v4()),
        account_id: Set(account_id),
        agent_id: Set(agent_column),
        path: Set(path.to_string()),
        created_at: Set(now),
        position: Set(next_position(db, account_id).await?),
        kind: Set(kind.as_str().to_string()),
        group_id: Set(None),
    };
    projects::Entity::insert(row)
        .on_conflict_do_nothing()
        .exec(db)
        .await?;

    // `on_conflict_do_nothing` は「入らなかった」ことを成功として返すので、
    // 入れた行そのものは取り直す。競合していた場合はここで相手の行が取れる
    let found = find_same(db, account_id, agent_column, path)
        .await?
        .ok_or_else(|| DbErr::Custom("枠を足したのに読み戻せません".to_string()))?;
    switch_kind(db, account_id, found, kind).await
}

async fn switch_kind(
    db: &DatabaseConnection,
    account_id: Uuid,
    found: projects::Model,
    kind: ProjectKind,
) -> Result<projects::Model, DbErr> {
    if ProjectKind::from_column(&found.kind) == kind {
        return Ok(found);
    }
    // 設定フォルダはグループに入らない。移すときに外す
    let group_id = match kind {
        ProjectKind::Project => found.group_id,
        ProjectKind::Harness => None,
    };
    projects::Entity::update_many()
        .col_expr(projects::Column::Kind, kind.as_str().into())
        .col_expr(projects::Column::GroupId, Expr::value(group_id))
        .filter(projects::Column::Id.eq(found.id))
        .filter(projects::Column::AccountId.eq(account_id))
        .exec(db)
        .await?;
    Ok(projects::Model {
        kind: kind.as_str().to_string(),
        group_id,
        ..found
    })
}

/// そのアカウントの枠に振る、次の並び順（並べ替え設計§2-4）。**先頭へ足す。**
///
/// **足したばかりの枠は、いちばん見たいもの**なので目の前に出す。末尾へ足すと、
/// 枠が増えるほど新しいものが下へ流れて、追加した本人がスクロールして探すことになる。
///
/// **かつては末尾だった。** 理由の1つは「既存の E2E の土台がこれに乗っている」ことで、
/// `web/e2e/helpers.ts` の `spawnSession` が「起こす前の枚数を数え、`nth(その数)` で
/// 新しいカードを掴む」作りだった。**その土台は識別子（`data-card-id`）で掴む形へ
/// 直した**ので、並びに依存しなくなっている。
///
/// 枠が1つも無ければ 0。**いちばん小さい値から1を引く**ので負になるが、読み出しは
/// 昇順（`list`）なので自然に先頭へ来る。**空きがあっても詰め直さない**——並べ替えの口
/// （`PUT /api/projects/order`）が丸ごと受け取って 0 から振り直すので、
/// 穴はそこで消える。**振り直されても相対順序は変わらない。**
///
/// **`order_by_asc` と `saturating_sub` は対である。** 片方だけ直すと「いちばん
/// 大きい値から1を引く」になり、2つ目以降が既にある枠と同じ位置へ入る。
async fn next_position(db: &DatabaseConnection, account_id: Uuid) -> Result<i32, DbErr> {
    let first = projects::Entity::find()
        .filter(projects::Column::AccountId.eq(account_id))
        .order_by_asc(projects::Column::Position)
        .one(db)
        .await?;
    Ok(first.map_or(0, |row| row.position.saturating_sub(1)))
}

/// 並べ替えを断る理由（並べ替え設計§9-1）。
///
/// **半分だけ入ると、並びが壊れたまま残る。** どちらの理由でも1行も書かない。
#[derive(Debug, PartialEq, Eq)]
pub enum ReorderRefusal {
    /// 知らない ID か、他人のもの。**言い分けない**（設計§18）——言い分けると、
    /// ID を総当たりして他人の枠の存在を調べられる
    Unknown(Uuid),
    /// 同じ ID が2回入っていた。並びが決まらないので受けない
    Duplicate(Uuid),
}

/// 枠の並びを**丸ごと**差し替える（並べ替え設計§9-1）。
///
/// # 差分ではなく全部を受け取る
///
/// 「この1枚をここへ動かした」を受け取ると、送り手と受け手で番号の解釈が食い違った
/// ときにずれが溜まる。**確定した並び全部を受け取って 0 から詰め直す**なら、
/// 毎回そこで揃う。枠は高々数十なので、疎な採番や分数採番より読み違えが少ない。
///
/// # 渡されなかった枠は、後ろへ回す
///
/// 別のタブが枠を足した直後だと、送られてくる並びにその1枚が入っていない。
/// **断ると、足した側と並べ替えた側のどちらかが必ず損をする**ので、渡されたものを
/// 先頭から詰めたあと、残りを今の順のまま後ろへ続ける。**番号が重ならないことだけ**を
/// 守れば、次の並べ替えでまた揃う。
pub async fn reorder(
    db: &DatabaseConnection,
    account_id: Uuid,
    ids: &[Uuid],
) -> Result<Result<(), ReorderRefusal>, DbErr> {
    // グループの並びの書き換え（`project_groups::apply_layout`）も同じ列を書くので、
    // 同じ鍵を取ってから読む
    let txn = db.begin().await?;
    super::project_groups::lock(&txn, account_id).await?;
    let rows = list(&txn, account_id).await?;

    let mut seen = std::collections::HashSet::new();
    for id in ids {
        if !seen.insert(*id) {
            return Ok(Err(ReorderRefusal::Duplicate(*id)));
        }
        if !rows.iter().any(|row| row.id == *id) {
            return Ok(Err(ReorderRefusal::Unknown(*id)));
        }
    }

    // 渡された順に 0 から。そのあと、渡されなかったものを今の順のまま続ける
    let tail = rows
        .iter()
        .map(|row| row.id)
        .filter(|id| !seen.contains(id));
    let ordered: Vec<Uuid> = ids.iter().copied().chain(tail).collect();

    for (position, id) in ordered.iter().enumerate() {
        let position = i32::try_from(position).unwrap_or(i32::MAX);
        // 変わらない行は触らない。書き込みの本数がそのまま「動いた枚数」になる
        if rows
            .iter()
            .any(|row| row.id == *id && row.position == position)
        {
            continue;
        }
        projects::Entity::update_many()
            .col_expr(projects::Column::Position, position.into())
            .filter(projects::Column::Id.eq(*id))
            .filter(projects::Column::AccountId.eq(account_id))
            .exec(&txn)
            .await?;
    }
    txn.commit().await?;
    Ok(Ok(()))
}

/// 枠を消す。消えたら `true`、もともと無い（または他人のもの）なら `false`。
pub async fn remove(db: &DatabaseConnection, account_id: Uuid, id: Uuid) -> Result<bool, DbErr> {
    let outcome = projects::Entity::delete_many()
        .filter(projects::Column::Id.eq(id))
        .filter(projects::Column::AccountId.eq(account_id))
        .exec(db)
        .await?;
    Ok(outcome.rows_affected > 0)
}

async fn find_same(
    db: &DatabaseConnection,
    account_id: Uuid,
    agent_column: Uuid,
    path: &str,
) -> Result<Option<projects::Model>, DbErr> {
    projects::Entity::find()
        .filter(projects::Column::AccountId.eq(account_id))
        .filter(projects::Column::AgentId.eq(agent_column))
        .filter(projects::Column::Path.eq(path))
        .one(db)
        .await
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    #[test]
    fn 宛先と番兵は往復する() {
        // 読み替えを1本に閉じている以上、ここが唯一の検査点になる
        assert_eq!(to_column(None), LOCAL_AGENT);
        assert_eq!(from_column(LOCAL_AGENT), None);

        let agent = AgentId(Uuid::new_v4());
        assert_eq!(to_column(Some(agent)), agent.0);
        assert_eq!(from_column(agent.0), Some(agent));
    }

    #[test]
    fn 番兵は実在の宛先とぶつからない() {
        // v4 は nil を作らないので、番兵が本物の PC と衝突することはない。
        // ここが破れると「ローカルの枠」と「ある PC の枠」が同じ行になる
        assert_eq!(LOCAL_AGENT, Uuid::nil());
        for _ in 0..64 {
            assert_ne!(Uuid::new_v4(), LOCAL_AGENT);
        }
    }
}
