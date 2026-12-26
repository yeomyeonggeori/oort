//! ADR-0241 D3 · D4 · D7 (#8175) — reading the reports desk.
//!
//! ```text
//! GET /v1/workspaces/{ws}/moderation/cases?list=&cursor=       -> what waits, or what was handled: no word of it
//! GET /v1/workspaces/{ws}/moderation/cases/{case}              -> one case with its copies
//! GET /v1/workspaces/{ws}/moderation/cases/{case}/files/{file} -> one file it holds
//! ```
//!
//! * **A person's full app session**, and only of an owner or an administrator. The list is refused to everybody else; a case
//!   is not there for them.
//! * **Who may see a case is decided in the database** (`momo_messaging::report_desk`). One that the caller is kept out of, one
//!   whose time is over and one that never was are the same 404, and so is a file of any other case.
//! * **Asking for a case, or for a file of it, is opening it.** The audit trail gets one line for each person and case, with
//!   the number of the case and nothing it says. A list opens nothing.
//! * What a message says by now is compared with the copy and not told.

use axum::extract::{Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::{active_workspace_role, Principal, WorkspaceRole};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::moderation::{who_takes_down_in_tx, ReportTarget, TakeDownBy};
use momo_db::{sqlx, with_tenant_tx_prelude, DbError, PgConnection};
use momo_messaging::attachment::reported_attachments_in_tx;
use momo_messaging::report_desk::{
    case_file_in_tx, find_case_in_tx, history_of_case_in_tx, list_cases_in_tx, place_in_tx,
    reported_expression_now_in_tx, reported_message_now_in_tx, reports_of_case_in_tx, whose_in_tx,
    Case, CaseCursor, CaseFile, CaseList, MessageNow, Someone, Whose,
};
use serde_json::json;
use uuid::Uuid;

use super::message_delete::{restore_read_boundaries, set_read_boundaries_aside};
use super::moderation::{no_such_case, person, stopped, Stopped};
use crate::auth::FullPersonSession;
use crate::dto::{
    ModerationCaseLine, ModerationCaseListQuery, ModerationCaseListResponse,
    ModerationCaseResponse, ModerationCopy, ModerationFile, ModerationHandled, ModerationPerson,
    ModerationPlace, ModerationReportedBy, ModerationWhose, MyModerationTarget,
};
use crate::error::ApiError;
use crate::routes::attachment_bytes;
use crate::routes::shared::{audit_via_token_id, path_uuid, workspace_scope};
use crate::AppState;

const ADMINISTRATORS_ONLY: &str = "the reports desk is for owners and administrators";

/// `<microseconds>_<case id>`, opaque to a client.
fn cursor_word(cursor: CaseCursor) -> String {
    format!("{}_{}", cursor.at_us, cursor.id)
}

fn cursor_of(raw: &str) -> Result<CaseCursor, ApiError> {
    raw.split_once('_')
        .and_then(|(at, id)| {
            Some(CaseCursor {
                at_us: at.parse().ok()?,
                id: Uuid::parse_str(id).ok()?,
            })
        })
        .ok_or_else(|| ApiError::bad_request("invalid cursor"))
}

/// The caller's rank, when they run the workspace.
async fn rank_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    me: Uuid,
) -> Result<Option<WorkspaceRole>, DbError> {
    let role = active_workspace_role(conn, workspace_id, me).await?;
    Ok(role.filter(|role| matches!(role, WorkspaceRole::Owner | WorkspaceRole::Admin)))
}

/// `GET …/moderation/cases`.
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    Query(query): Query<ModerationCaseListQuery>,
) -> Result<Json<ModerationCaseListResponse>, ApiError> {
    person(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let half = match query.list.as_deref() {
        None | Some("open") => CaseList::Open,
        Some("ended") => CaseList::Ended,
        Some(_) => return Err(ApiError::bad_request("list must be open or ended")),
    };
    let after = query.cursor.as_deref().map(cursor_of).transpose()?;
    let me = principal.member_id;
    let page = with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |_conn| Box::pin(async move { Ok(()) }),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                if rank_in_tx(conn, workspace_id, me).await?.is_none() {
                    return Err(Stopped::from(ApiError::forbidden(ADMINISTRATORS_ONLY)));
                }
                Ok(list_cases_in_tx(conn, workspace_id, half, after).await?)
            })
        },
    )
    .await
    .map_err(|why| stopped("moderation.cases", why))?;
    Ok(Json(ModerationCaseListResponse {
        open_count: page.open_count,
        cases: page
            .cases
            .into_iter()
            .map(|case| ModerationCaseLine {
                id: case.id.to_string(),
                kind: case.kind,
                opened_at_ms: case.opened_at_ms,
                outcome: case.outcome,
            })
            .collect(),
        next_cursor: page.next.map(cursor_word),
    }))
}

/// Open a case: the caller runs the workspace, the database shows it to them, and the audit trail knows.
async fn open_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    case_id: Uuid,
    me: Uuid,
    via_token: Option<Uuid>,
) -> Result<(WorkspaceRole, Case), Stopped> {
    let Some(rank) = rank_in_tx(conn, workspace_id, me).await? else {
        return Err(no_such_case().into());
    };
    let case = find_case_in_tx(conn, workspace_id, case_id)
        .await?
        .ok_or_else(no_such_case)?;
    if !was_opened_in_tx(conn, workspace_id, case_id, me).await? {
        // Two of their devices may show the card for the first time at once. The second waits here and then finds the line.
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('momo.moderation.opened:' || $1::text || $2::text, 0))")
            .bind(case_id)
            .bind(me)
            .execute(&mut *conn)
            .await?;
        if !was_opened_in_tx(conn, workspace_id, case_id, me).await? {
            write_audit(
                conn,
                &AuditEntry::new(workspace_id, OPENED)
                    .by(me)
                    .target("moderation_case", case_id)
                    .via_token(via_token)
                    .with_schema("momo.moderation.case_opened.v1", json!({})),
            )
            .await?;
        }
    }
    Ok((rank, case))
}

const OPENED: &str = "moderation.case_opened";

async fn was_opened_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    case_id: Uuid,
    me: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM audit_log \
                         WHERE target_type = 'moderation_case' AND target_id = $2 \
                           AND workspace_id = $1 AND actor_member_id = $3 AND action = $4)",
    )
    .bind(workspace_id)
    .bind(case_id)
    .bind(me)
    .bind(OPENED)
    .fetch_one(&mut *conn)
    .await?)
}

fn person_of(someone: Someone) -> ModerationPerson {
    ModerationPerson {
        member_id: someone.id.to_string(),
        name: someone.name,
    }
}

/// Can somebody of this rank remove the person behind it? The words of `remove_in_tx`'s own ladder, asked beforehand.
fn removal(rank: WorkspaceRole, whose: &Whose) -> &'static str {
    match whose
        .role
        .and_then(|role| WorkspaceRole::parse(role.as_db_label()))
    {
        None => "left",
        Some(WorkspaceRole::Owner) => "owner",
        Some(role) if rank.can_remove(role) => "allowed",
        Some(_) => "rank",
    }
}

/// `GET …/moderation/cases/{case}`.
pub async fn get(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, case)): Path<(String, String)>,
) -> Result<Json<ModerationCaseResponse>, ApiError> {
    person(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let case_id = path_uuid(&case, "invalid case id")?;
    let me = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let shown = with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |_conn| Box::pin(async move { Ok(()) }),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                let (rank, case) = open_in_tx(conn, workspace_id, case_id, me, via_token).await?;
                case_in_tx(conn, workspace_id, case_id, me, rank, case).await
            })
        },
    )
    .await
    .map_err(|why| stopped("moderation.case", why))?;
    Ok(Json(shown))
}

async fn case_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    case_id: Uuid,
    me: Uuid,
    rank: WorkspaceRole,
    case: Case,
) -> Result<ModerationCaseResponse, Stopped> {
    let reports = reports_of_case_in_tx(conn, workspace_id, case_id).await?;
    // It was emptied since the case was found.
    let first = reports.first().ok_or_else(no_such_case)?;
    let first_name = first.name.clone();

    let mut message: Option<MessageNow> = None;
    let (whose_id, mut gone) = match case.target {
        ReportTarget::Message(message_id) => {
            let boundaries = set_read_boundaries_aside(conn).await?;
            let now = reported_message_now_in_tx(conn, workspace_id, message_id).await?;
            restore_read_boundaries(conn, boundaries).await?;
            let now = now.ok_or(sqlx::Error::RowNotFound)?;
            let found = (now.author_member_id, now.deleted);
            message = Some(now);
            found
        }
        ReportTarget::Member(member_id) => (member_id, false),
        ReportTarget::Expression(expression_id) => {
            reported_expression_now_in_tx(conn, workspace_id, expression_id)
                .await?
                .ok_or(sqlx::Error::RowNotFound)?
        }
    };
    let whose = whose_in_tx(conn, workspace_id, whose_id)
        .await?
        .ok_or(sqlx::Error::RowNotFound)?;
    if matches!(case.target, ReportTarget::Member(_)) {
        gone = whose.role.is_none();
    }
    let is_expression = matches!(case.target, ReportTarget::Expression(_));
    let place = match &message {
        Some(now) => place_in_tx(conn, workspace_id, now.channel_id, me).await?,
        None => None,
    };
    let take_down = match case.target {
        ReportTarget::Member(_) => None,
        _ => who_takes_down_in_tx(conn, workspace_id, case_id).await?,
    };

    let mut told = Vec::with_capacity(reports.len());
    for report in reports {
        let files = reported_attachments_in_tx(conn, workspace_id, &report.attachment_ids).await?;
        told.push(ModerationReportedBy {
            changed: message
                .as_ref()
                .is_some_and(|now| now.differs_from(&report)),
            id: report.id.to_string(),
            reason: report.reason,
            note: report.note,
            reported_at_ms: report.at_ms,
            by: report.by.map(person_of),
            copy: ModerationCopy {
                name: report.name,
                message_type: report.message_type,
                body: report.body,
                card_words: report.card_words,
                edited: report.edited,
                files: files
                    .into_iter()
                    .map(|file| ModerationFile {
                        id: file.id.to_string(),
                        name: file.name,
                        mime: file.mime,
                        size_bytes: file.size_bytes,
                    })
                    .collect(),
                picture_id: report.picture.map(|id| id.to_string()),
            },
        });
    }
    let history = history_of_case_in_tx(conn, workspace_id, case_id).await?;
    Ok(ModerationCaseResponse {
        id: case_id.to_string(),
        target: MyModerationTarget {
            kind: case.target.kind(),
            id: case.target.id().to_string(),
        },
        opened_at_ms: case.opened_at_ms,
        outcome: case.outcome,
        name_hidden: !case.names_shown,
        gone,
        removal: (whose.is_human && !is_expression).then(|| removal(rank, &whose)),
        whose: ModerationWhose {
            member_id: whose_id.to_string(),
            kind: if whose.is_human { "human" } else { "agent" },
            name: if is_expression {
                whose.who.name
            } else {
                first_name
            },
        },
        place: place.map(|place| {
            let (channel_id, name) = place.channel.unzip();
            ModerationPlace {
                kind: place.kind,
                channel_id: channel_id.map(|id: Uuid| id.to_string()),
                name: name.flatten(),
            }
        }),
        reports: told,
        take_down: take_down.map(|who| match who {
            TakeDownBy::You => "you",
            TakeDownBy::Another => "another",
            TakeDownBy::Nobody => "nobody",
        }),
        history: history
            .into_iter()
            .map(|done| ModerationHandled {
                action: done.action,
                by: done.by.map(person_of),
                at_ms: done.at_ms,
                message_deleted: done.message_deleted,
                note: done.note,
            })
            .collect(),
    })
}

/// `GET …/moderation/cases/{case}/files/{file}`: a file of the reported message, the photo of the reported person, or the
/// picture in the copy. Answered like any attachment: a download that no browser opens by itself.
pub async fn file(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, case, file)): Path<(String, String, String)>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    person(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let case_id = path_uuid(&case, "invalid case id")?;
    let file_id = path_uuid(&file, "invalid file id")?;
    let me = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let found = with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |_conn| Box::pin(async move { Ok(()) }),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                open_in_tx(conn, workspace_id, case_id, me, via_token).await?;
                case_file_in_tx(conn, workspace_id, case_id, file_id)
                    .await?
                    .ok_or_else(|| Stopped::from(no_such_case()))
            })
        },
    )
    .await
    .map_err(|why| stopped("moderation.case_file", why))?;
    let (drive_file_id, mime, size_bytes) = match found {
        CaseFile::Attachment(file) => (file.drive_file_id, file.mime, file.size_bytes),
        CaseFile::Photo(photo) => (photo.drive_file_id, photo.mime, photo.size_bytes),
        CaseFile::Picture { mime, bytes } => return picture(&mime, bytes),
    };
    let drive_file_id = drive_file_id.ok_or_else(no_such_case)?;
    attachment_bytes::respond_as(
        &*state.drive,
        (&mime, size_bytes),
        &drive_file_id,
        &headers,
        method == Method::HEAD,
    )
    .await
}

/// A picture out of the copy itself. It is a few kilobytes and comes whole.
fn picture(mime: &str, bytes: Vec<u8>) -> Result<Response, ApiError> {
    let mime = HeaderValue::from_str(mime)
        .map_err(|error| ApiError::internal("moderation.case_file.mime", error))?;
    let fixed = [
        (header::CONTENT_TYPE, mime),
        (
            header::CONTENT_DISPOSITION,
            HeaderValue::from_static("attachment"),
        ),
        (
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ),
    ];
    Ok((fixed, bytes).into_response())
}

/// `no-store` for every answer that does not say so itself. A file does, together with `no-transform`: its ranges count bytes,
/// and nothing on the way may change them.
pub async fn never_stored(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    let says_so =
        |value: &HeaderValue| value.to_str().is_ok_and(|value| value.contains("no-store"));
    let headers = response.headers_mut();
    if !headers.get(header::CACHE_CONTROL).is_some_and(says_so) {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Revert: accept half a cursor, and a page starts anywhere.
    #[test]
    fn a_cursor_reads_back_and_nothing_else_does() {
        let cursor = CaseCursor {
            at_us: 1_766_700_000_123_456,
            id: Uuid::from_u128(7),
        };
        assert_eq!(cursor_of(&cursor_word(cursor)).expect("a cursor"), cursor);
        for bad in [
            "",
            "_",
            "1",
            "1_",
            "x_00000000-0000-0000-0000-000000000007",
            "1_7",
        ] {
            assert!(cursor_of(bad).is_err(), "{bad}");
        }
    }

    /// Revert: ask `can_manage_target` the other way round, or forget that nobody removes an owner.
    #[test]
    fn the_button_follows_the_ladder_of_a_removal() {
        use momo_messaging::WorkspaceRole as Role;
        let of = |rank, role| {
            let whose = Whose {
                who: Someone {
                    id: Uuid::nil(),
                    name: String::new(),
                },
                is_human: true,
                role,
            };
            removal(rank, &whose)
        };
        for (role, owner, admin) in [
            (Some(Role::Owner), "owner", "owner"),
            (Some(Role::Admin), "allowed", "rank"),
            (Some(Role::Member), "allowed", "allowed"),
            (Some(Role::Guest), "allowed", "allowed"),
            (None, "left", "left"),
        ] {
            assert_eq!(of(WorkspaceRole::Owner, role), owner, "{role:?}");
            assert_eq!(of(WorkspaceRole::Admin, role), admin, "{role:?}");
        }
    }
}
