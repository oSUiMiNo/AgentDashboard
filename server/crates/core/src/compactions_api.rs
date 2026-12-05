use axum::{
    Extension, Json, Router,
    extract::{Path as AxumPath, State},
    http::StatusCode,
    routing::get,
};
use protocol::{AgentId, CardId};
use server_core::auth::Identity;
use server_core::registry::SessionRegistry;
use session_host_core::compactions::{CompactionCounts, CompactionTally};
use session_host_core::offsets::OffsetStore;
use session_host_core::session::SessionManager;
use std::io;
use std::path::Path;
use std::sync::Arc;

#[derive(Clone)]
pub struct CompactionsApiState {
    pub registry: Arc<SessionRegistry>,
    pub local: Option<LocalTranscripts>,
    pub tally: Arc<CompactionTally>,
}

#[derive(Clone)]
pub struct LocalTranscripts {
    pub manager: Arc<SessionManager>,
    pub offsets: Option<Arc<OffsetStore>>,
}

impl LocalTranscripts {
    fn path_of(&self, card_id: CardId) -> Option<String> {
        self.manager
            .get(card_id)
            .and_then(|session| session.transcript_path())
            .or_else(|| {
                self.offsets
                    .as_ref()
                    .and_then(|offsets| offsets.transcript_path(card_id))
            })
    }
}

impl CompactionsApiState {
    pub fn local(
        registry: Arc<SessionRegistry>,
        manager: Arc<SessionManager>,
        offsets: Option<Arc<OffsetStore>>,
        tally: Arc<CompactionTally>,
    ) -> Self {
        Self {
            registry,
            local: Some(LocalTranscripts { manager, offsets }),
            tally,
        }
    }

    pub fn server_mode(registry: Arc<SessionRegistry>) -> Self {
        Self {
            registry,
            local: None,
            tally: CompactionTally::new(),
        }
    }
}

pub fn routes(state: CompactionsApiState) -> Router {
    Router::new()
        .route("/api/sessions/{card_id}/compactions", get(api_compactions))
        .with_state(state)
}

type Refusal = (StatusCode, String);

fn card_not_found() -> Refusal {
    (
        StatusCode::NOT_FOUND,
        "そのカードは見つかりません".to_string(),
    )
}

fn local_only<T>(local: Option<T>, agent_id: Option<AgentId>) -> Result<T, Refusal> {
    if let Some(local) = local
        && agent_id.is_none()
    {
        return Ok(local);
    }
    Err((
        StatusCode::NOT_IMPLEMENTED,
        "圧縮の回数は、この機械（local）のセッションでだけ数えられます。別の PC のセッションの会話の記録は読めません"
            .to_string(),
    ))
}

async fn api_compactions(
    AxumPath(card_id): AxumPath<String>,
    State(state): State<CompactionsApiState>,
    Extension(identity): Extension<Identity>,
) -> Result<Json<CompactionCounts>, Refusal> {
    let card_id = card_id.parse::<uuid::Uuid>().map(CardId).map_err(|_| {
        (
            StatusCode::BAD_REQUEST,
            "カードIDの形ではありません".to_string(),
        )
    })?;
    let record = state
        .registry
        .owned(identity.account_id, card_id)
        .ok_or_else(card_not_found)?;
    let local = local_only(state.local.as_ref(), record.meta().agent_id)?;
    let Some(path) = local.path_of(card_id) else {
        return Err((
            StatusCode::NOT_FOUND,
            "このセッションの会話の記録の場所がまだ分かりません".to_string(),
        ));
    };
    let tally = Arc::clone(&state.tally);
    let read_path = path.clone();
    let counted = tokio::task::spawn_blocking(move || tally.count(Path::new(&read_path))).await;
    match counted {
        Ok(Ok(counts)) => Ok(Json(counts)),
        Ok(Err(err)) if err.kind() == io::ErrorKind::NotFound => {
            tracing::info!(
                %card_id,
                %path,
                "圧縮の回数を数えようとしましたが、会話の記録のファイルがありません"
            );
            Err((
                StatusCode::NOT_FOUND,
                "このセッションの会話の記録のファイルがありません".to_string(),
            ))
        }
        Ok(Err(err)) => {
            tracing::warn!(
                %card_id,
                %path,
                "圧縮の回数を数えるために会話の記録を読めません: {err}"
            );
            Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("会話の記録を読めません: {err}"),
            ))
        }
        Err(err) => {
            tracing::warn!(%card_id, %path, "圧縮の回数を数える作業が途中で終わりました: {err}");
            Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                "圧縮の回数を数える作業が途中で終わりました".to_string(),
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    #[test]
    fn この機械のカードだけを通す() {
        assert_eq!(local_only(Some(7), None), Ok(7));
    }

    #[test]
    fn 別のPCのカードとサーバモードは501で断る() {
        for (local, agent_id) in [
            (Some(()), Some(AgentId::new())),
            (None, None),
            (None, Some(AgentId::new())),
        ] {
            let (status, _) = local_only(local, agent_id).expect_err("断ること");
            assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
        }
    }
}
