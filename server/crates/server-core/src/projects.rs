//! 追加した PJT 枠の REST の口（イシューグループ_2026_0805_0514 設計§10・§11・§13）。
//!
//! # 断り方は借りてくる
//!
//! 状態コードの写しは [`crate::hosts::status_of`] だけが持つ。枠の口が自前で書くと、
//! **同じ失敗が口によって違うコードになる**。ここで新しく決めるのは「セッションが
//! 居るので消せない」の1つだけで、それ以外は借りる。
//!
//! # 帰属は記録で見る。接続では見ない
//!
//! 「その PC が自分のものか」は `agents` の行で確かめる。**繋がっているかどうかでは
//! 判定しない**——枠は PC が寝ていても足せる必要がある（設計§17「枠そのものは必ず出す」）。
//! 接続を見る `gateway::SessionHostHub::mine` を使うと、**電源を切っている PC の枠を
//! 足せなくなる**。
//!
//! # 書けてから配る
//!
//! 記録へ入ってから `ServerMessage` を配る（設計§11）。順序が逆だと、画面には出て
//! いるのに読み込み直すと消える——嘘をつくことになる。

use crate::{
    auth::Identity,
    db::{self, entity},
    hosts::{LOCAL_HOST, parse_host, refuse},
    registry::SessionRegistry,
    session_host::HostAskError,
    ws::AppState,
};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use protocol::{
    AgentId, PermissionMode,
    ws::{ProjectKind, ProjectView, ServerMessage},
};
use sea_orm::{ColumnTrait as _, DatabaseConnection, EntityTrait as _, QueryFilter as _};
use uuid::Uuid;

/// `POST /api/projects` の中身。
#[derive(Debug, serde::Deserialize)]
pub struct AddRequest {
    /// `agent_id` か、ローカルを表す `"local"`
    pub host: String,
    pub path: String,
    /// 枠の種類。**省略は「通常の PJT」**（従来どおり）。
    ///
    /// `Option` にしてあるのは、**省略と「明示的に project」を区別するため**——
    /// 明示の `"kind":"project"` は設定フォルダから PJT へ移す操作として通し、
    /// 省略（画面の PJT 追加）だけ、設定フォルダを動かさないように断る（レビュー3回目）。
    #[serde(default)]
    pub kind: Option<ProjectKind>,
}

/// `POST /api/projects` の応答。
///
/// `Deserialize` も持つのは、CLI（`agentdashboard project add`）が同じ型で読み戻すため
/// （CLI設計§6-3——CLI 側に写しの型を作らない）。
#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct AddResponse {
    pub project: ProjectView,
    /// 追加と同時にセッションを起こしたか（設計§10）。
    ///
    /// 起こすかどうかを決めるのは設定（§12）。切っていれば常に `false` になる。
    pub spawned: bool,
    /// 起こそうとして駄目だった理由（設計§26-1）。起こさなかった場合は `None`。
    ///
    /// **`spawned: false` だけでは足りない。** 設定を切っているのか、PC が寝ていて
    /// 起こせなかったのかが区別できず、画面には「起きませんでした」としか出せない
    /// ——§17 が「動かないではなく何が起きているかを言い分ける」と決めているのに、
    /// ここだけ言い分けられないことになる。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spawn_error: Option<String>,
}

/// `GET /api/projects` — このアカウントの枠。
pub async fn api_list(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
) -> Result<Json<Vec<ProjectView>>, (StatusCode, String)> {
    let rows = db::projects::list(state.registry.reader(), identity.account_id)
        .await
        .map_err(unavailable)?;
    Ok(Json(rows.iter().map(to_view).collect()))
}

/// `POST /api/projects` — 枠を足す。
///
/// **同じ（アカウント・PC・パス）を2回足しても増えない**（ユニーク索引で担保）。
/// 2回目は既にある行がそのまま返るので、画面は押した結果を同じように扱える。
pub async fn api_add(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Json(request): Json<AddRequest>,
) -> Result<Json<AddResponse>, (StatusCode, String)> {
    let target = parse_host(&request.host)?;
    let db = state.registry.db();
    let kind = request.kind.unwrap_or(ProjectKind::Project);

    // **他人の PC と知らない PC を言い分けない**（設計§18）。言い分けると、IDを
    // 総当たりして他人の PC の存在を調べられる
    if let Some(agent) = target
        && !owns_agent(db, identity.account_id, agent)
            .await
            .map_err(unavailable)?
    {
        return Err(refuse(HostAskError::UnknownHost));
    }

    /*
      **設定フォルダは、通常の PJT 追加では動かさない**（2026-12-11・レビュー3回目）。
      画面の一覧が未着のあいだは、画面側の判定（`hasProject`）が効かない。記録の側で
      断らないと、既にある設定フォルダの枠が通常の PJT へ**移ってしまう**。
      逆向き（設定フォルダとして足して PJT から移す）は今までどおり通す。
    */
    if request.kind.is_none()
        && db::projects::kind_of(db, identity.account_id, target, &request.path)
            .await
            .map_err(unavailable)?
            == Some(ProjectKind::Harness)
    {
        return Err((
            StatusCode::CONFLICT,
            "このフォルダは設定フォルダとして登録済みです".to_string(),
        ));
    }

    let row = db::projects::add_with_kind(
        db,
        identity.account_id,
        target,
        &request.path,
        kind,
        db::now_ms(),
    )
    .await
    .map_err(unavailable)?;

    let project = to_view(&row);
    // 書けてから配る（設計§11）
    state.registry.announce_account(
        identity.account_id,
        ServerMessage::ProjectUpsert {
            project: project.clone(),
        },
    );

    // **枠が先、セッションは後。** 起こせなくても枠は残す（§26-1）——消してしまうと、
    // PC が寝ているだけなのに「追加そのものが失敗した」ように見える
    let autostart = kind == ProjectKind::Project
        && db::settings::project_autostart_session(db, identity.account_id).await;
    let (spawned, spawn_error) = if autostart {
        match state
            .agent
            .spawn(crate::session_host::SpawnRequest {
                account_id: identity.account_id,
                target,
                cwd: &request.path,
                // **既定に従う**（§12）。ここを `None` にすると「スキップの指定は無し」に
                // なってしまい、トグルを ON にしている人の意図と食い違う
                permission_mode: bypass_default(db, identity.account_id).await,
            })
            .await
        {
            Ok(()) => (true, None),
            Err(reason) => (false, Some(reason)),
        }
    } else {
        (false, None)
    };

    Ok(Json(AddResponse {
        project,
        spawned,
        spawn_error,
    }))
}

/// 起動時の権限モードの既定（設計§12）。
///
/// 画面の起動フォームがトグルから組み立てているのと同じ規則を、サーバ側でもう一度
/// 通す。**自動起動にはブラウザが介在しない**ので、ここで決めるしかない。
///
/// 行が無ければ「スキップの指定は無し」に倒す。PC 側の `config.toml` を初期値に
/// 使う道（`always_bypass_or` の第3引数）はここからは見えないが、**危ないほうへ
/// 倒さない**という一点でこちらが正しい。
async fn bypass_default(db: &DatabaseConnection, account_id: Uuid) -> Option<PermissionMode> {
    db::settings::always_bypass_or(db, account_id, false)
        .await
        .then(|| PermissionMode::new("bypassPermissions"))
}

/// `PUT /api/projects/order` の中身（並べ替え設計§9-1）。
#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct ReorderRequest {
    /// 並べたい順の枠 ID。**丸ごと送る**（差分ではない）
    pub ids: Vec<Uuid>,
}

/// `PUT /api/projects/order` — 枠の並びを丸ごと差し替える。
///
/// **知らない ID・他人の ID が混ざっていたら1つも書かない**（設計§9-1）。半分だけ
/// 入ると、並びが壊れたまま残る。
///
/// 書けてから配る（設計§11）。**並べ替えた本人以外のタブにも届く**必要がある——
/// 届かないと、別の端末で開いた一覧が古い並びのまま残り、次に触ったときにそちらの
/// 並びで上書きされる。
pub async fn api_reorder(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Json(request): Json<ReorderRequest>,
) -> Result<StatusCode, (StatusCode, String)> {
    let db = state.registry.db();

    match db::projects::reorder(db, identity.account_id, &request.ids)
        .await
        .map_err(unavailable)?
    {
        Ok(()) => {}
        // **言い分けない。** 知らない ID も他人の ID も同じ断り方にする（設計§18）
        Err(db::projects::ReorderRefusal::Unknown(_)) => {
            return Err(refuse(HostAskError::UnknownHost));
        }
        Err(db::projects::ReorderRefusal::Duplicate(id)) => {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("同じ枠が2回入っています: {id}"),
            ));
        }
    }

    let _news = state.registry.layout_news().lock().await;
    // 全部を配り直す。**動いた枠だけを配ると、受け手が「動かなかった枠の番号」を
    // 推し量ることになる**——枠は高々数十なので、丸ごと配るほうが読み違えが無い
    for row in db::projects::list(db, identity.account_id)
        .await
        .map_err(unavailable)?
    {
        state.registry.announce_account(
            identity.account_id,
            ServerMessage::ProjectUpsert {
                project: to_view(&row),
            },
        );
    }
    Ok(StatusCode::NO_CONTENT)
}

/// `DELETE /api/projects/{id}` — 枠を消す。
///
/// 消えるのは「この PJT を追加した」という記録だけで、カードでも履歴でもない。
/// **セッションが1本でも居るあいだは消せない**（設計§13）——走っている作業を
/// 巻き添えにしないため。
pub async fn api_remove(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, (StatusCode, String)> {
    let db = state.registry.db();

    // 他人の枠は `get` の時点で `None` になる（`db::projects::get` が絞る）
    let Some(row) = db::projects::get(db, identity.account_id, id)
        .await
        .map_err(unavailable)?
    else {
        return Err(refuse(HostAskError::UnknownHost));
    };

    if has_sessions(&state.registry, identity.account_id, &row) {
        return Err((
            StatusCode::CONFLICT,
            "セッションが動いているので、この PJT は消せません（先にセッションを終了してください）"
                .to_string(),
        ));
    }

    if db::projects::remove(db, identity.account_id, id)
        .await
        .map_err(unavailable)?
    {
        state.registry.announce_account(
            identity.account_id,
            ServerMessage::ProjectRemoved { project_id: id },
        );
    }
    Ok(StatusCode::NO_CONTENT)
}

/// その枠にカードが1枚でも居るか。
///
/// **記録の列ではなくカードから数える**（設計§2）。枠のほうに本数を持たせると、
/// カードが増減するたびに書き換えが要り、片方だけ古くなったときに直しようが無い。
fn has_sessions(
    registry: &SessionRegistry,
    account_id: Uuid,
    row: &entity::projects::Model,
) -> bool {
    let agent = db::projects::from_column(row.agent_id);
    registry
        .list(account_id)
        .iter()
        .any(|meta| meta.project.0 == row.path && meta.agent_id == agent)
}

/// その PC がこのアカウントのものか。**繋がっているかは見ない。**
async fn owns_agent(
    db: &DatabaseConnection,
    account_id: Uuid,
    agent: AgentId,
) -> Result<bool, sea_orm::DbErr> {
    Ok(entity::agents::Entity::find_by_id(agent.0)
        .filter(entity::agents::Column::AccountId.eq(account_id))
        .one(db)
        .await?
        .is_some())
}

pub(crate) fn to_view(row: &entity::projects::Model) -> ProjectView {
    ProjectView {
        id: row.id,
        host: match db::projects::from_column(row.agent_id) {
            Some(agent) => agent.0.to_string(),
            None => LOCAL_HOST.to_string(),
        },
        path: row.path.clone(),
        created_at: row.created_at,
        position: row.position,
        kind: ProjectKind::from_column(&row.kind),
        group_id: row.group_id,
    }
}

pub(crate) fn unavailable(err: sea_orm::DbErr) -> (StatusCode, String) {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        format!("記録に繋がりません: {err}"),
    )
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    // 宛先の読み方（`parse_host`）と断り方（`refuse`）は `crate::hosts` から
    // 借りているので、それを固定するテストもあちらの1組だけを持つ

    #[test]
    fn 枠の表示は宛先の綴りをそのまま持つ() {
        // 画面はこの `host` をそのまま REST のパスへ載せる。DB の番兵が漏れると
        // `/api/hosts/00000000-…/dir` を叩いてしまい、知らない PC として断られる
        let agent = Uuid::new_v4();
        let remote = entity::projects::Model {
            id: Uuid::new_v4(),
            account_id: Uuid::new_v4(),
            agent_id: agent,
            path: "/home/example/dev/app".to_string(),
            created_at: 1,
            position: 0,
            kind: ProjectKind::Project.as_str().to_string(),
            group_id: None,
        };
        assert_eq!(to_view(&remote).host, agent.to_string());

        let local = entity::projects::Model {
            agent_id: db::projects::LOCAL_AGENT,
            ..remote
        };
        assert_eq!(to_view(&local).host, LOCAL_HOST);
    }
}
