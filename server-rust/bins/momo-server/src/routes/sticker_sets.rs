//! ADR-0218 §23 (#8090): the sticker sets a workspace can add.
//!
//! Every door here is a person's full app session and nothing else. While `MOMO_STICKER_SETS_ENABLED` is off they all
//! answer 404; what was already added, reports and blocks do not depend on it. The line and the work are in
//! [`crate::sticker_sets`].

use axum::body::Body;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::Principal;
use momo_db::stickers::StickerBlocks;
use momo_expressions::sticker_packs::{
    non_guest_blocks_in_tx, set_picker_in_tx, shelf_in_tx, Shelf,
};
use momo_expressions::stickers::{Preview, Set};
use momo_expressions::{self as expressions, Actor, Error};
use serde::Deserialize;
use serde_json::{json, Value};

use super::expressions::{actor, failure, human, invalid};
use crate::sticker_sets::{add_set, Pressed, Presser, StickerSets};
use crate::{auth::FullPersonSession, error::ApiError, AppState};

type Full = Option<Extension<FullPersonSession>>;

fn person(sets: &StickerSets, ws: &str, p: &Principal, full: &Full) -> Result<Actor, ApiError> {
    if !sets.enabled() {
        return Err(failure(Error::NotFound));
    }
    human(p)?;
    if full.is_none() {
        return Err(failure(Error::Role));
    }
    actor(ws, p)
}

fn known<'a>(sets: &'a StickerSets, id: &str) -> Result<&'a Set, ApiError> {
    sets.stickers()
        .set(id)
        .ok_or_else(|| failure(Error::NotFound))
}

async fn not_a_guest(state: &AppState, who: Actor) -> Result<StickerBlocks, ApiError> {
    expressions::transaction(&state.pool, who, move |conn| {
        Box::pin(async move { non_guest_blocks_in_tx(conn, who).await })
    })
    .await
    .map_err(failure)
}

async fn shelf(state: &AppState, who: Actor) -> Result<Shelf, ApiError> {
    expressions::transaction(&state.pool, who, move |conn| {
        Box::pin(async move { shelf_in_tx(conn, who).await })
    })
    .await
    .map_err(failure)
}

/// What the workspace has of one picture: `added`, `deleted` (it does not come back), `blocked` or `available`. An older
/// edition of it is `available`: the new one can be added.
fn standing(sets: &StickerSets, shelf: &Shelf, set: &Set, no: i32, rev: i32) -> &'static str {
    if sets.blocks().contains(&set.id, no) || shelf.synced_blocks.contains(&set.id, no) {
        return "blocked";
    }
    match shelf.items.get(&(set.id.clone(), no)) {
        Some((newest, _)) if *newest >= rev => "added",
        Some((_, true)) => "deleted",
        _ => "available",
    }
}

fn added(sets: &StickerSets, shelf: &Shelf, set: &Set) -> usize {
    set.items
        .iter()
        .filter(|item| standing(sets, shelf, set, item.no, item.rev) == "added")
        .count()
}

/// `GET /v1/workspaces/{ws}/sticker-sets`. Also where an app learns which pictures the picker leaves out
/// (`outOfPicker`), so a guest may read it too.
pub async fn list(
    State(state): State<AppState>,
    Extension(p): Extension<Principal>,
    full: Full,
    Path(ws): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let who = person(&state.sticker_sets, &ws, &p, &full)?;
    let shelf = shelf(&state, who).await?;
    let sets = &state.sticker_sets;
    let rows: Vec<Value> = sets
        .stickers()
        .sets()
        .iter()
        .map(|set| {
            json!({
                "id": set.id,
                "rev": set.rev,
                "title": set.title,
                "rights": set.rights,
                "total": set.items.len(),
                "added": added(sets, &shelf, set),
                "inPicker": shelf.packs.get(&set.id),
                "items": set.items.iter().map(|item| json!({
                    "no": item.no,
                    "name": item.name,
                    "displayName": item.display_name,
                    "tags": item.tags,
                    "state": standing(sets, &shelf, set, item.no, item.rev),
                })).collect::<Vec<_>>(),
            })
        })
        .collect();
    Ok(Json(json!({
        "workspaceId": who.workspace,
        "canAdd": shelf.can_add,
        "sourceAvailable": state.unfurl_enabled,
        "sets": rows,
        "outOfPicker": shelf.out_of_picker,
    })))
}

async fn progress_of(state: &AppState, who: Actor, set: &Set) -> Result<Json<Value>, ApiError> {
    // The run first: read the other way round, a run that ends in between would say "done" beside an older count.
    let run = state.sticker_sets.run_of(who.workspace, &set.id);
    let shelf = shelf(state, who).await?;
    let mut body = json!(run);
    if let Some(object) = body.as_object_mut() {
        object.insert("setId".into(), json!(set.id));
        object.insert("total".into(), json!(set.items.len()));
        object.insert(
            "added".into(),
            json!(added(&state.sticker_sets, &shelf, set)),
        );
    }
    Ok(Json(body))
}

/// `POST /v1/workspaces/{ws}/sticker-sets/{set}/add`. Pressing is the declaration of D6, and the person who presses is the
/// pictures' `createdBy`. Answers as soon as the set has a place in the line.
pub async fn add(
    State(state): State<AppState>,
    Extension(p): Extension<Principal>,
    full: Full,
    Path((ws, set)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let who = person(&state.sticker_sets, &ws, &p, &full)?;
    let token_id = p.token_id.ok_or_else(|| failure(Error::Role))?;
    let set = known(&state.sticker_sets, &set)?.clone();
    expressions::preflight_add(&state.pool, who)
        .await
        .map_err(failure)?;
    if !state.unfurl_enabled {
        return Err(ApiError::coded(
            StatusCode::SERVICE_UNAVAILABLE,
            "sticker_source_unavailable",
            "this server cannot fetch sticker sets",
        ));
    }
    let pressed = state.sticker_sets.press(who, &set.id).map_err(|seconds| {
        ApiError::coded(
            StatusCode::TOO_MANY_REQUESTS,
            "sticker_sets_busy",
            "too many sticker sets are being added",
        )
        .with_retry_after(seconds)
    })?;
    // Adding a set again shows it again (§23.4).
    let id = set.id.clone();
    let session_id = expressions::transaction(&state.pool, who, move |conn| {
        Box::pin(async move {
            match set_picker_in_tx(conn, who, &id, true).await {
                Ok(_) | Err(Error::NotFound) => {}
                Err(error) => return Err(error),
            }
            Ok(momo_auth::session_id_of(conn, token_id).await?)
        })
    })
    .await
    .map_err(failure)?;
    if let Pressed::Started(turn) = pressed {
        let presser = Presser {
            actor: who,
            token_id,
            session_id,
        };
        tokio::spawn(add_set(state.clone(), presser, set.clone(), turn));
    }
    let body = progress_of(&state, who, &set).await?;
    Ok((StatusCode::ACCEPTED, body).into_response())
}

/// `GET /v1/workspaces/{ws}/sticker-sets/{set}/progress`.
pub async fn progress(
    State(state): State<AppState>,
    Extension(p): Extension<Principal>,
    full: Full,
    Path((ws, set)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let who = person(&state.sticker_sets, &ws, &p, &full)?;
    let set = known(&state.sticker_sets, &set)?;
    not_a_guest(&state, who).await?;
    progress_of(&state, who, set).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PickerRequest {
    in_picker: bool,
}

/// `PUT /v1/workspaces/{ws}/sticker-sets/{set}/picker`: take a set out of the picker or show it again. A set this build no
/// longer offers can still be taken out.
pub async fn picker(
    State(state): State<AppState>,
    Extension(p): Extension<Principal>,
    full: Full,
    Path((ws, set)): Path<(String, String)>,
    request: Result<Json<PickerRequest>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let who = person(&state.sticker_sets, &ws, &p, &full)?;
    let Json(request) = request.map_err(|_| invalid())?;
    let id = set.clone();
    expressions::transaction(&state.pool, who, move |conn| {
        Box::pin(async move { set_picker_in_tx(conn, who, &id, request.in_picker).await })
    })
    .await
    .map_err(failure)?;
    Ok(Json(json!({"setId": set, "inPicker": request.in_picker})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PreviewQuery {
    /// A picture's number. Without it, the cover.
    item: Option<i32>,
}

/// `GET /v1/workspaces/{ws}/sticker-sets/{set}/preview`: a small still picture, or the set's cover. From the build; nothing
/// is fetched.
pub async fn preview(
    State(state): State<AppState>,
    Extension(p): Extension<Principal>,
    full: Full,
    Path((ws, set)): Path<(String, String)>,
    Query(query): Query<PreviewQuery>,
) -> Result<Response, ApiError> {
    let who = person(&state.sticker_sets, &ws, &p, &full)?;
    let synced = not_a_guest(&state, who).await?;
    let set = known(&state.sticker_sets, &set)?;
    if synced.contains(&set.id, query.item.unwrap_or(set.cover)) {
        return Err(failure(Error::NotFound));
    }
    let which = query.item.map_or(Preview::Cover, Preview::Item);
    let (mime, bytes) = state
        .sticker_sets
        .stickers()
        .preview(set, which)
        .ok_or_else(|| failure(Error::NotFound))?;
    Ok((
        [
            (header::CONTENT_TYPE, mime),
            (header::CACHE_CONTROL, "private, no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; sandbox",
            ),
        ],
        Body::from(bytes.to_vec()),
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_auth::PrincipalKind;
    use momo_expressions::stickers::Stickers;
    use uuid::Uuid;

    #[test]
    fn only_full_person_sessions_can_use_sticker_sets() {
        let sets = StickerSets::new(true, Stickers::built_in(), Default::default());
        let ws = Uuid::new_v4();
        let by = |kind| Principal {
            kind,
            workspace_id: ws,
            member_id: Uuid::new_v4(),
            token_id: Some(Uuid::new_v4()),
            scopes: Vec::new(),
        };
        let full = Some(Extension(FullPersonSession));
        assert!(person(&sets, &ws.to_string(), &by(PrincipalKind::Human), &full).is_ok());
        let refused =
            [(PrincipalKind::Human, None), (PrincipalKind::Agent, full)].map(|(kind, marker)| {
                person(&sets, &ws.to_string(), &by(kind), &marker)
                    .err()
                    .map(|error| error.status)
            });
        assert_eq!(refused, [Some(StatusCode::FORBIDDEN); 2]);
    }
}
