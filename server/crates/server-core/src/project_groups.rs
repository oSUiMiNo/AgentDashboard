//! PJT のグループの REST の口。
//!
//! 作法は枠の口（[`crate::projects`]）と同じ——アカウントで絞り、他人のものと知らないものを
//! 言い分けず、**書けてから配る**。配るのはグループの一覧と変わった枠をまとめた1通
//! （`ServerMessage::ProjectGroups`）。

use crate::{
    auth::Identity,
    db::{self, entity, project_groups::GroupRefusal},
    hosts::status_of,
    projects::{to_view, unavailable},
    session_host::HostAskError,
    ws::AppState,
};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use protocol::ws::{ProjectGroupView, ProjectView, ServerMessage};
use uuid::Uuid;

pub use crate::db::project_groups::{HARNESS_GROUP_NAME, Layout, LayoutGroup};

/// `POST /api/project-groups` の中身。
#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct CreateRequest {
    pub name: String,
    /// 作ると同時に入れる枠
    #[serde(default)]
    pub project_ids: Vec<Uuid>,
}

/// `PUT /api/project-groups/{id}` の中身。
#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct RenameRequest {
    pub name: String,
}

/// `GET /api/project-groups` — このアカウントのグループ（並び順）。
pub async fn api_list(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
) -> Result<Json<Vec<ProjectGroupView>>, (StatusCode, String)> {
    let rows = db::project_groups::list(state.registry.db(), identity.account_id)
        .await
        .map_err(unavailable)?;
    Ok(Json(rows.iter().map(group_view).collect()))
}

/// `POST /api/project-groups` — グループを作る。
pub async fn api_create(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Json(request): Json<CreateRequest>,
) -> Result<Json<ProjectGroupView>, (StatusCode, String)> {
    let group = db::project_groups::create(
        state.registry.db(),
        identity.account_id,
        &request.name,
        &request.project_ids,
        db::now_ms(),
    )
    .await
    .map_err(unavailable)?
    .map_err(refusal)?;
    announce(&state, identity.account_id, !request.project_ids.is_empty()).await?;
    Ok(Json(group_view(&group)))
}

/// `PUT /api/project-groups/{id}` — 名前を変える。
pub async fn api_rename(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Path(id): Path<Uuid>,
    Json(request): Json<RenameRequest>,
) -> Result<StatusCode, (StatusCode, String)> {
    db::project_groups::rename(state.registry.db(), identity.account_id, id, &request.name)
        .await
        .map_err(unavailable)?
        .map_err(refusal)?;
    announce(&state, identity.account_id, false).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `DELETE /api/project-groups/{id}` — グループだけを消す。
pub async fn api_remove(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, (StatusCode, String)> {
    db::project_groups::remove(state.registry.db(), identity.account_id, id)
        .await
        .map_err(unavailable)?
        .map_err(refusal)?;
    announce(&state, identity.account_id, true).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `PUT /api/projects/layout` — グループの順・枠の所属・枠の順を丸ごと差し替える。
pub async fn api_layout(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Json(layout): Json<Layout>,
) -> Result<StatusCode, (StatusCode, String)> {
    db::project_groups::apply_layout(state.registry.db(), identity.account_id, &layout)
        .await
        .map_err(unavailable)?
        .map_err(refusal)?;
    announce(&state, identity.account_id, true).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// 書けた後の姿を1通で配る。`with_projects` は枠の所属か順が変わったとき。
async fn announce(
    state: &AppState,
    account_id: Uuid,
    with_projects: bool,
) -> Result<(), (StatusCode, String)> {
    let db = state.registry.db();
    let groups = db::project_groups::list(db, account_id)
        .await
        .map_err(unavailable)?;
    let projects: Vec<ProjectView> = if with_projects {
        db::projects::list(db, account_id)
            .await
            .map_err(unavailable)?
            .iter()
            .map(to_view)
            .collect()
    } else {
        Vec::new()
    };
    state.registry.announce_account(
        account_id,
        ServerMessage::ProjectGroups {
            groups: groups.iter().map(group_view).collect(),
            projects,
        },
    );
    Ok(())
}

fn group_view(row: &entity::project_groups::Model) -> ProjectGroupView {
    ProjectGroupView {
        id: row.id,
        name: row.name.clone(),
        position: row.position,
    }
}

/// 断り方。**文は利用者がそのまま読む。**
fn refusal(refusal: GroupRefusal) -> (StatusCode, String) {
    match refusal {
        GroupRefusal::Unknown => (
            status_of(&HostAskError::UnknownHost),
            "指定されたグループか PJT が見つかりません".to_string(),
        ),
        GroupRefusal::Duplicate(id) => (
            StatusCode::BAD_REQUEST,
            format!("同じものが2回入っています: {id}"),
        ),
        GroupRefusal::Harness(_) => (
            StatusCode::BAD_REQUEST,
            "設定フォルダはグループに入れられません".to_string(),
        ),
        GroupRefusal::Incomplete => (
            StatusCode::CONFLICT,
            "PJT かグループが増減しています。画面を読み直してから、もう一度やり直してください"
                .to_string(),
        ),
        GroupRefusal::EmptyName => (
            StatusCode::BAD_REQUEST,
            "グループの名前を入れてください".to_string(),
        ),
        GroupRefusal::LongName => (
            StatusCode::BAD_REQUEST,
            format!(
                "グループの名前は{}字までです",
                db::project_groups::NAME_LIMIT
            ),
        ),
        GroupRefusal::ReservedName => (
            StatusCode::BAD_REQUEST,
            format!("「{HARNESS_GROUP_NAME}」は固定のグループの名前なので、付けられません"),
        ),
        GroupRefusal::NameTaken(name) => (
            StatusCode::CONFLICT,
            format!("「{name}」という名前のグループはもうあります"),
        ),
    }
}
