//! ADR-0241 D1 · D2 (#8175) — reporting a message or a member to the people who run the workspace.
//!
//! ```text
//! POST /v1/workspaces/{ws}/moderation/reports/check   {target}                 -> will my name be hidden
//! POST /v1/workspaces/{ws}/moderation/reports         {target, reason, note?}  -> was it sent
//! GET  /v1/workspaces/{ws}/moderation/reports/mine                             -> what I reported, and how it went
//! ```
//!
//! * **A person's full app session.** An agent, a developer token and the narrow tokens have no row here, and the three
//!   routes are `no-store`.
//! * **Who reports is told to nobody but the database.** No audit row, no log line, no metric by member, and no budget
//!   whose refusal would write one: the day's limit is counted from the reporter's own rows.
//! * **An answer says nothing about other people's reports.** A target that is missing, deleted or not the caller's to
//!   read is one 404, whether they ask or report. `check` does not say whether anybody could see the report.
//! * **A refusal undoes the transaction** ([`Stopped`]): `file_report` may have closed a case that ran out of time
//!   before it says no.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_agent::entangled::{entangled_with_line_in_tx, AgentLine, Entangled};
use momo_auth::Principal;
use momo_db::moderation::{
    file_report_in_tx, member_is_unclear_in_tx, my_reports_in_tx, NewReport, ReportOutcome,
    ReportTarget,
};
use momo_db::{sqlx, with_tenant_tx_prelude, DbError, PgConnection};
use momo_messaging::report::{card_words, reportable_message_in_tx};
use momo_messaging::server_mark::written_by_the_server;
use momo_messaging::{
    active_workspace_role, begin_preview_snapshot, members_visible_to_viewer_in_tx,
};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{
    ModerationCheckRequest, ModerationCheckResponse, ModerationReason, ModerationReportRequest,
    ModerationReportResponse, ModerationTarget, ModerationTargetKind, MyModerationReport,
    MyModerationReportsResponse, MyModerationTarget,
};
use crate::error::ApiError;
use crate::routes::shared::{path_uuid, require_human, workspace_scope};
use crate::AppState;

const APP_SESSION_ONLY: &str = "reporting needs a person's app session";
const NOT_A_MEMBER: &str = "active human membership required";
const BAD_CHECK: &str = "body must be {target: {kind: message or member, id: uuid}}";
const BAD_REPORT: &str =
    "body must be {target: {kind: message or member, id: uuid}, reason, note} \
                          with a reason of the list and a note of at most 500 characters";
const NOTE_MAX_CHARS: usize = 500;

/// Why a request stopped inside its transaction. Either way everything it did is undone.
enum Stopped {
    Refused(ApiError),
    Failed(DbError),
}

impl From<ApiError> for Stopped {
    fn from(refusal: ApiError) -> Self {
        Stopped::Refused(refusal)
    }
}

impl From<DbError> for Stopped {
    fn from(error: DbError) -> Self {
        Stopped::Failed(error)
    }
}

impl From<sqlx::Error> for Stopped {
    fn from(error: sqlx::Error) -> Self {
        Stopped::Failed(error.into())
    }
}

/// `file_report` waits five seconds for its locks. Not getting them is a "try again", not a fault.
fn stopped(context: &'static str, why: Stopped) -> ApiError {
    match why {
        Stopped::Refused(refusal) => refusal,
        Stopped::Failed(DbError::Sqlx(sqlx::Error::Database(error)))
            if matches!(error.code().as_deref(), Some("55P03" | "40P01")) =>
        {
            ApiError::busy(5)
        }
        Stopped::Failed(error) => ApiError::internal(context, error),
    }
}

fn person(
    principal: &Principal,
    full: Option<Extension<FullPersonSession>>,
) -> Result<(), ApiError> {
    require_human(principal, APP_SESSION_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(APP_SESSION_ONLY));
    }
    Ok(())
}

fn not_found() -> ApiError {
    ApiError::not_found("message or member not found")
}

fn own() -> ApiError {
    ApiError::coded(
        StatusCode::UNPROCESSABLE_ENTITY,
        "report_target_is_yours",
        "you cannot report your own message or yourself",
    )
}

fn named(target: &ModerationTarget, message: &'static str) -> Result<ReportTarget, ApiError> {
    let id = path_uuid(&target.id, message)?;
    Ok(match target.kind {
        ModerationTargetKind::Message => ReportTarget::Message(id),
        ModerationTargetKind::Member => ReportTarget::Member(id),
    })
}

/// The one line of a report. A blank one is none.
fn checked_note(
    reason: ModerationReason,
    note: Option<String>,
) -> Result<Option<String>, ApiError> {
    let Some(note) = note
        .map(|note| note.trim().to_string())
        .filter(|note| !note.is_empty())
    else {
        return Ok(None);
    };
    if note.chars().count() > NOTE_MAX_CHARS || note.contains('\0') {
        return Err(ApiError::bad_request(BAD_REPORT));
    }
    if reason != ModerationReason::Other {
        return Err(ApiError::coded(
            StatusCode::UNPROCESSABLE_ENTITY,
            "report_note_needs_other",
            "a note goes with the reason 'other' only",
        ));
    }
    Ok(Some(note))
}

/// What a report is about, once the caller proved they may read it.
struct Aim {
    /// Who wrote it, or who it is.
    whose: Uuid,
    entangled: Entangled,
    card_words: Vec<String>,
}

/// `check` and `report` ask this one function, so they refuse the same targets in the same words.
async fn aim_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    me: Uuid,
    target: ReportTarget,
) -> Result<Aim, Stopped> {
    let role = active_workspace_role(conn, workspace_id, me)
        .await?
        .ok_or_else(|| ApiError::forbidden(NOT_A_MEMBER))?;
    match target {
        ReportTarget::Message(message_id) => {
            let message = reportable_message_in_tx(conn, workspace_id, message_id, me, role)
                .await?
                .ok_or_else(not_found)?;
            let whose = message.author_member_id;
            if whose == me {
                return Err(own().into());
            }
            let entangled = if message.author_is_human {
                Entangled::default()
            } else if let Some(found) =
                connection_in_tx(conn, workspace_id, whose, Some(message.channel_id)).await?
            {
                found
            } else {
                let line = AgentLine {
                    message_id,
                    agent_member_id: whose,
                    proven_run_id: message
                        .run_id
                        .filter(|_| written_by_the_server(&message.props)),
                    edited: message.edited,
                };
                entangled_with_line_in_tx(conn, workspace_id, line).await?
            };
            Ok(Aim {
                whose,
                entangled,
                card_words: card_words(&message.props),
            })
        }
        ReportTarget::Member(member_id) => {
            if members_visible_to_viewer_in_tx(conn, workspace_id, me, &[member_id])
                .await?
                .is_empty()
                || !is_active_in_tx(conn, workspace_id, member_id).await?
            {
                return Err(not_found().into());
            }
            if member_id == me {
                return Err(own().into());
            }
            Ok(Aim {
                whose: member_id,
                entangled: connection_in_tx(conn, workspace_id, member_id, None)
                    .await?
                    .unwrap_or_default(),
                card_words: Vec::new(),
            })
        }
        // A team expression is reported where it always was: `routes::expressions::report`.
        ReportTarget::Expression(_) => Err(not_found().into()),
    }
}

/// The roster lists active members and nobody else.
async fn is_active_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM member WHERE workspace_id = $1 AND id = $2 AND status = 'active')",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// The name a webhook or GitHub writes under. Whoever holds the key writes the words, so everyone who made one is kept
/// out, and nobody can say which of them it was. `None` for any other member.
async fn connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    channel_id: Option<Uuid>,
) -> Result<Option<Entangled>, DbError> {
    let mut people =
        momo_webhook::installations::people_behind_author_in_tx(conn, workspace_id, member_id)
            .await?;
    if people.is_none() {
        people = momo_settings::github_ingress::people_behind_author_in_tx(
            conn,
            workspace_id,
            member_id,
            channel_id,
        )
        .await?;
    }
    Ok(people.map(|people| Entangled {
        people: people.into_iter().collect(),
        unknown: true,
    }))
}

/// `POST …/moderation/reports/check` — asked while the person picks a reason, so that the sheet can say beforehand
/// whether their name goes along. The database refuses to write in this transaction.
pub async fn check(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    body: Result<Json<ModerationCheckRequest>, JsonRejection>,
) -> Result<Json<ModerationCheckResponse>, ApiError> {
    person(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let Json(request) = body.map_err(|_| ApiError::bad_request(BAD_CHECK))?;
    let target = named(&request.target, BAD_CHECK)?;
    let me = principal.member_id;
    let name_hidden = with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |conn| Box::pin(async move { Ok(begin_preview_snapshot(conn).await?) }),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                let aim = aim_in_tx(conn, workspace_id, me, target).await?;
                Ok(aim.entangled.unknown
                    || member_is_unclear_in_tx(conn, workspace_id, aim.whose).await?)
            })
        },
    )
    .await
    .map_err(|why| stopped("moderation.check", why))?;
    Ok(Json(ModerationCheckResponse { name_hidden }))
}

/// `POST …/moderation/reports`.
pub async fn report(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    body: Result<Json<ModerationReportRequest>, JsonRejection>,
) -> Result<Json<ModerationReportResponse>, ApiError> {
    person(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let Json(request) = body.map_err(|_| ApiError::bad_request(BAD_REPORT))?;
    let target = named(&request.target, BAD_REPORT)?;
    let reason = request.reason;
    let note = checked_note(reason, request.note)?;
    let me = principal.member_id;
    let filed = with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |_conn| Box::pin(async move { Ok(()) }),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                let aim = aim_in_tx(conn, workspace_id, me, target).await?;
                let entangled: Vec<Uuid> = aim.entangled.people.into_iter().collect();
                let filed = file_report_in_tx(
                    conn,
                    workspace_id,
                    NewReport {
                        target,
                        reason: reason.as_str(),
                        note: note.as_deref(),
                        entangled: &entangled,
                        unknown: aim.entangled.unknown,
                        card_words: &aim.card_words,
                    },
                )
                .await?;
                match filed.outcome {
                    ReportOutcome::Sent | ReportOutcome::NoViewer => Ok(filed),
                    // It was deleted, or the caller left the room, since the look above.
                    ReportOutcome::NotFound => Err(not_found().into()),
                    ReportOutcome::Own => Err(own().into()),
                    ReportOutcome::OverLimit => Err(ApiError::coded(
                        StatusCode::TOO_MANY_REQUESTS,
                        "report_limit_reached",
                        "no more reports today: 20 a day, 5 about the same person",
                    )
                    .into()),
                }
            })
        },
    )
    .await
    .map_err(|why| stopped("moderation.report", why))?;
    let sent = filed.outcome == ReportOutcome::Sent;
    Ok(Json(ModerationReportResponse {
        sent,
        name_hidden: filed.name_hidden,
        note_dropped: filed.note_dropped,
        operator_contact_url: state.operator_contact_url.clone().filter(|_| !sent),
    }))
}

/// `GET …/moderation/reports/mine` — the material for hiding what I reported, on every device of mine, and the list in
/// the settings.
pub async fn mine(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<Json<MyModerationReportsResponse>, ApiError> {
    person(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let me = principal.member_id;
    let reports = with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |_conn| Box::pin(async move { Ok(()) }),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                if active_workspace_role(conn, workspace_id, me)
                    .await?
                    .is_none()
                {
                    return Err(ApiError::forbidden(NOT_A_MEMBER).into());
                }
                Ok(my_reports_in_tx(conn, workspace_id, me).await?)
            })
        },
    )
    .await
    .map_err(|why| stopped("moderation.mine", why))?;
    let contact = &state.operator_contact_url;
    Ok(Json(MyModerationReportsResponse {
        reports: reports
            .into_iter()
            .map(|report| {
                let (kind, id) = match report.target {
                    ReportTarget::Message(id) => ("message", id),
                    ReportTarget::Member(id) => ("member", id),
                    ReportTarget::Expression(id) => ("expression", id),
                };
                MyModerationReport {
                    target: MyModerationTarget {
                        kind,
                        id: id.to_string(),
                    },
                    reported_at_ms: report.reported_at_ms,
                    state: report.state,
                    operator_contact_url: contact.clone().filter(|_| report.contact_due),
                }
            })
            .collect(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Revert: drop the note without a word, or keep it with any reason, and one of the lines below is red.
    #[test]
    fn a_note_goes_with_the_other_reason_only_and_a_blank_one_is_none() {
        let note = |reason, note: &str| checked_note(reason, Some(note.to_string()));
        assert_eq!(checked_note(ModerationReason::Spam, None).unwrap(), None);
        assert_eq!(note(ModerationReason::Spam, " \n ").unwrap(), None);
        assert_eq!(
            note(ModerationReason::Other, "  어제부터요 ").unwrap(),
            Some("어제부터요".to_string())
        );
        let with_another_reason = note(ModerationReason::Privacy, "어제부터요").unwrap_err();
        assert_eq!(with_another_reason.status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(with_another_reason.code, Some("report_note_needs_other"));
        assert!(note(ModerationReason::Other, &"가".repeat(500)).is_ok());
        for refused in ["가".repeat(501), "a\0b".to_string()] {
            let refusal = note(ModerationReason::Other, &refused).unwrap_err();
            assert_eq!(refusal.status, StatusCode::BAD_REQUEST);
            assert!(!refusal.message.contains(&refused));
        }
    }
}
