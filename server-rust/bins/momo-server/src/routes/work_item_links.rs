//! 업무 링크 (#7265, ADR-0222 데이터 계약 「링크」 · D2 · D3 · D11) — 업무에 PR · 이슈 링크를 붙이고 떼고 확인한다.
//!
//! ```text
//! GET    /v1/workspaces/{ws}/work-items/{number}/links                     → 200 {links, signal?}
//! POST   /v1/workspaces/{ws}/work-items/{number}/links          {url, state?} → 201 {link}
//! POST   /v1/workspaces/{ws}/work-items/{number}/links/{id}/confirm           → 200 {link}
//! DELETE /v1/workspaces/{ws}/work-items/{number}/links/{id}                   → 204
//! ```
//!
//! * **Who.** Attach and detach: a non-guest person on the full app session who can see the item, or the
//!   item's doer agent (agent bearer; the doer only — a lease alone is not enough here). Confirm: a
//!   person only — the agent table has no confirm row and the handler refuses an agent principal too;
//!   the database trigger refuses a non-human confirmer even without either check. Read: a person.
//! * **The URL is the server's.** [`parse_link_url`] accepts `https` with a host exactly `github.com`
//!   or `linear.app` (no user info, port, trailing dot or look-alike) and stores a canonical form; the
//!   table's CHECK refuses any other host again. Anything else is one 400.
//! * **Status origin is the path's.** A person never sets a status. An agent may report one on attach
//!   (`state_origin = 'agent'`), which is the only way 「배포됨」 enters (D11). `external` is written only by the signed
//!   GitHub receiver: the table trigger refuses it without `app.github_ingress`.
//! * **An agent's link moves no signal until a person confirms it** ([`COUNTS_FOR_SIGNAL`]). The
//!   GitHub fact about a PR may be verified, but 「this is the item's PR」 is still the agent's word.
//! * Every attach, confirm and detach writes one progress row (origin from the path: `server` for a
//!   person, `agent` for the doer agent) and its thin `work_item.event` frame in the same transaction.
//!   The durable-row cap is checked before the link row is written, so a refusal writes nothing.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use chrono::{DateTime, Utc};
use momo_auth::{Principal, PrincipalKind};
use momo_db::sqlx;
use momo_db::PgConnection;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::EventOrigin;
use crate::error::ApiError;
use crate::routes::shared::{agent_tenant_tx, epoch_ms, workspace_scope, DbRejectable};
use crate::routes::work_item_events::{enforce_durable_event_cap_in_tx, record_link_event_in_tx};
use crate::routes::work_item_handoffs::settle_work_item_db;
use crate::routes::work_items::{
    emit_work_item_changed_frame_in_tx, item_for_write_in_tx, parse_number, person_session,
    visible_item_in_tx, Reach, HUMAN_ONLY, NOT_FOUND,
};
use crate::AppState;

pub const BAD_LINK_URL: &str =
    "url must be an https link on github.com (pull, issue, commit, branch, release) or linear.app (issue)";
const BAD_LINK_BODY: &str = "body must be {url, state?} and nothing else";
const BAD_LINK_STATE: &str =
    "state must be open, awaiting_review, ci_passed, ci_failed, merged, closed or deployed";
const HUMAN_STATE_FORBIDDEN: &str = "a person does not set a link status";
const GUEST_FORBIDDEN: &str = "workspace guests cannot change work item links";
const NOT_MEMBER_FORBIDDEN: &str = "only workspace members can change work item links";
pub const AGENT_NOT_DOER: &str = "only the work item's doer agent can change its links";
const AGENT_DETACH_FORBIDDEN: &str = "an agent detaches only its own unconfirmed links";
const LINK_NOT_FOUND: &str = "link not found";
pub const CODE_LINK_EXISTS: &str = "work_item_link_exists";
const URL_MAX_CHARS: usize = 512;
/// Links coding tools attached that one item holds at a time (ADR-0222 증보 K5 [추정]). A report writes no progress
/// row, so the log's cap does not count them, and the link list is read whole.
pub const MAX_TOOL_LINKS_PER_ITEM: i64 = 50;
/// 409: the item holds [`MAX_TOOL_LINKS_PER_ITEM`] of them.
pub const CODE_TOOL_LINKS_FULL: &str = "work_item_tool_links_full";

/// The one predicate for 「this link may move the item's server signal」 (ADR-0222 데이터 계약 「링크」):
/// a person attached it in the app, or a person confirmed it. A link a person's own coding tool
/// attached (`attached_via = 'dev'`, #8080 K5) waits for the confirmation like an agent's.
/// [`link_dto`] answers the same question for one row.
pub const COUNTS_FOR_SIGNAL: &str = "((l.attached_by_kind = 'human' AND l.attached_via IS NULL) \
      OR l.confirmed_by_member_id IS NOT NULL)";

const LINK_COLUMNS: &str =
    "l.id, l.system, l.kind, l.url, l.attached_by_kind, l.attached_by_member_id, \
    l.confirmed_by_member_id, l.confirmed_at, l.state, l.state_origin, l.state_at, l.created_at, \
    l.attached_via";

const LINK_STATES: [&str; 7] = [
    "open",
    "awaiting_review",
    "ci_passed",
    "ci_failed",
    "merged",
    "closed",
    "deployed",
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AttachLinkRequest {
    pub url: String,
    #[serde(default)]
    pub state: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemLinkDto {
    pub id: String,
    /// `github` | `linear`.
    pub system: String,
    /// `pr` | `branch` | `commit` | `issue` | `release`.
    pub kind: String,
    pub url: String,
    /// `human` | `agent` — an agent's link shows as 「에이전트가 붙인 링크」.
    pub attached_by_kind: String,
    pub attached_by_member_id: String,
    /// `dev` = the person's own coding tool attached it; shown as 「에이전트가 붙인 링크」 until a person
    /// confirms it in the app (#8080, ADR-0222 증보 K5).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attached_via: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmed_by_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmed_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    /// `agent` (에이전트 보고) | `external` (GitHub 기준).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_at_ms: Option<i64>,
    /// The server's answer to 「does this link move the item's signal」 ([`COUNTS_FOR_SIGNAL`]).
    pub counts_for_signal: bool,
    /// Left out of a coding tool's link for everyone but the person whose tool it is: when it was
    /// attached says when that person was at work (#8080, ADR-0222 증보 K5).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at_ms: Option<i64>,
}

/// The item's link signal: the latest status among links that count ([`COUNTS_FOR_SIGNAL`]).
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemLinkSignalDto {
    pub link_id: String,
    pub state: String,
    pub state_origin: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemLinkListResponse {
    pub links: Vec<WorkItemLinkDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal: Option<WorkItemLinkSignalDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemLinkResponse {
    pub link: WorkItemLinkDto,
}

/// A parsed, canonical link: `(system, kind, url)`.
#[derive(Debug, PartialEq, Eq)]
pub struct ParsedLink {
    pub system: &'static str,
    pub kind: &'static str,
    pub url: String,
}

fn hex_value(b: u8) -> Option<u8> {
    (b as char).to_digit(16).map(|v| v as u8)
}

/// One path segment in canonical form: percent-escapes decoded first, then the decoded segment must be
/// unreserved characters only (`A-Z a-z 0-9 . _ ~ -`) and not a dot segment. So `%2e%2e`, `%2f`,
/// `%5c`, a stray or malformed `%` and every other escape are refused, and the stored URL never holds
/// a `%` (the table CHECK refuses one too).
fn canonical_segment(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = if bytes[i] == b'%' {
            let hi = hex_value(*bytes.get(i + 1)?)?;
            let lo = hex_value(*bytes.get(i + 2)?)?;
            i += 3;
            hi * 16 + lo
        } else {
            i += 1;
            bytes[i - 1]
        };
        if !(b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'-')) {
            return None;
        }
        out.push(b as char);
    }
    (!out.is_empty() && out != "." && out != "..").then_some(out)
}

/// `https://<host>/<path>` with the host **exactly** `github.com` or `linear.app`. The query and fragment are
/// dropped; the path must name one known GitHub object or a Linear issue, and the stored URL is the
/// canonical prefix of it. `None` for anything else.
pub fn parse_link_url(raw: &str) -> Option<ParsedLink> {
    if raw.chars().count() > URL_MAX_CHARS
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    let rest = raw.strip_prefix("https://")?;
    let rest = rest.split(['#', '?']).next().unwrap_or("");
    let (host, path) = rest.split_once('/')?;
    if path.contains("//") {
        return None;
    }
    let mut segments = path
        .split('/')
        .filter(|s| !s.is_empty())
        .map(canonical_segment)
        .collect::<Option<Vec<String>>>()?;
    // GitHub owner and repository names (and commit hashes) are case-insensitive: store them lower-case
    // so one object has one stored URL. Branch and tag names keep their case.
    if host == "github.com" && segments.len() >= 4 {
        let lower_upto = if segments[2] == "commit" { 4 } else { 2 };
        for segment in &mut segments[..lower_upto] {
            *segment = segment.to_ascii_lowercase();
        }
    }
    let view: Vec<&str> = segments.iter().map(String::as_str).collect();
    let (system, kind, keep) = match (host, view.as_slice()) {
        ("github.com", [_, _, "pull", n, ..]) if n.bytes().all(|b| b.is_ascii_digit()) => {
            ("github", "pr", 4)
        }
        ("github.com", [_, _, "issues", n, ..]) if n.bytes().all(|b| b.is_ascii_digit()) => {
            ("github", "issue", 4)
        }
        ("github.com", [_, _, "commit", sha, ..]) if sha.bytes().all(|b| b.is_ascii_hexdigit()) => {
            ("github", "commit", 4)
        }
        ("github.com", [_, _, "tree", _, ..]) => ("github", "branch", view.len()),
        ("github.com", [_, _, "releases", "tag", _, ..]) => ("github", "release", 5),
        ("linear.app", [_, "issue", _, ..]) => ("linear", "issue", 3),
        _ => return None,
    };
    let url = format!("https://{host}/{}", segments[..keep].join("/"));
    (url.chars().count() <= URL_MAX_CHARS).then_some(ParsedLink { system, kind, url })
}

type LinkRow = (
    Uuid,
    String,
    String,
    String,
    String,
    Uuid,
    Option<Uuid>,
    Option<DateTime<Utc>>,
    Option<String>,
    Option<String>,
    Option<DateTime<Utc>>,
    DateTime<Utc>,
    Option<String>,
);

fn link_dto(row: LinkRow, viewer: Uuid) -> WorkItemLinkDto {
    let (
        id,
        system,
        kind,
        url,
        by_kind,
        by,
        confirmed_by,
        confirmed_at,
        state,
        origin,
        state_at,
        created,
        via,
    ) = row;
    let counts_for_signal = (by_kind == "human" && via.is_none()) || confirmed_by.is_some();
    let sees_when = via.is_none() || by == viewer;
    WorkItemLinkDto {
        id: id.to_string(),
        system,
        kind,
        url,
        attached_by_kind: by_kind,
        attached_by_member_id: by.to_string(),
        attached_via: via,
        confirmed_by_member_id: confirmed_by.map(|id| id.to_string()),
        confirmed_at_ms: confirmed_at.map(epoch_ms),
        state,
        state_origin: origin,
        state_at_ms: state_at.map(epoch_ms),
        counts_for_signal,
        created_at_ms: sees_when.then(|| epoch_ms(created)),
    }
}

/// The signal from links the server already filtered with [`COUNTS_FOR_SIGNAL`] in SQL: the latest status.
fn link_signal(rows: &[(Uuid, String, String)]) -> Option<WorkItemLinkSignalDto> {
    rows.first()
        .map(|(id, state, origin)| WorkItemLinkSignalDto {
            link_id: id.to_string(),
            state: state.clone(),
            state_origin: origin.clone(),
        })
}

/// Whether attaching `link` would put the item past [`MAX_TOOL_LINKS_PER_ITEM`]. A URL the item already holds adds
/// none. The caller holds the item's row lock, so no other report attaches in between.
pub(crate) async fn tool_links_full_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_id: Uuid,
    link: &ParsedLink,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT count(*) FILTER (WHERE attached_via = 'dev') >= $4 \
                AND NOT COALESCE(bool_or(url = $3), false) \
           FROM work_item_link \
          WHERE workspace_id = $1 AND work_item_id = $2 AND detached_at IS NULL",
    )
    .bind(workspace_id)
    .bind(work_item_id)
    .bind(&link.url)
    .bind(MAX_TOOL_LINKS_PER_ITEM)
    .fetch_one(&mut *conn)
    .await
}

/// The link of a report (#8080, ADR-0222 증보 K5): attached as the person, by way of their connection.
/// `None` when the URL is already on the item — the report goes on without it. No progress row: when a
/// tool attached a link is the person's own, and the confirmation in the app writes one.
pub(crate) async fn attach_reported_link_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_id: Uuid,
    author: Uuid,
    link: &ParsedLink,
) -> Result<Option<Uuid>, sqlx::Error> {
    sqlx::query_scalar(
        "INSERT INTO work_item_link (workspace_id, work_item_id, system, kind, url, \
                attached_by_kind, attached_by_member_id, attached_via) \
         VALUES ($1, $2, $3, $4, $5, 'human', $6, 'dev') \
         ON CONFLICT (workspace_id, work_item_id, url) WHERE detached_at IS NULL DO NOTHING \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(work_item_id)
    .bind(link.system)
    .bind(link.kind)
    .bind(&link.url)
    .bind(author)
    .fetch_optional(&mut *conn)
    .await
}

async fn load_link_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_id: Uuid,
    link_id: Uuid,
) -> Result<Option<LinkRow>, sqlx::Error> {
    let sql = format!(
        "SELECT {LINK_COLUMNS} FROM work_item_link l \
          WHERE l.workspace_id = $1 AND l.work_item_id = $2 AND l.id = $3 AND l.detached_at IS NULL"
    );
    sqlx::query_as::<_, LinkRow>(&sql)
        .bind(workspace_id)
        .bind(work_item_id)
        .bind(link_id)
        .fetch_optional(&mut *conn)
        .await
}

/// Who is calling, judged before any body or connection. `true` = agent bearer.
fn caller_is_agent(
    principal: &Principal,
    full: &Option<Extension<FullPersonSession>>,
) -> Result<bool, ApiError> {
    match principal.kind {
        PrincipalKind::Human if full.is_some() => Ok(false),
        PrincipalKind::Agent => Ok(true),
        _ => Err(ApiError::forbidden(HUMAN_ONLY)),
    }
}

/// The visible item for a writer: a non-guest person, or the item's doer agent. An agent reaches no item
/// of a project, whatever its doer column says (ADR-0236 D4). `(item id, number)`.
async fn writable_item_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    reach: Reach<'_>,
    caller: Uuid,
    is_agent: bool,
    number: i64,
) -> DbRejectable<(Uuid, i64)> {
    if !is_agent {
        match momo_auth::active_workspace_role(conn, workspace_id, caller).await? {
            Some(momo_auth::WorkspaceRole::Guest) => {
                return Ok(Err(ApiError::forbidden(GUEST_FORBIDDEN)))
            }
            None => return Ok(Err(ApiError::forbidden(NOT_MEMBER_FORBIDDEN))),
            Some(_) => {}
        }
    }
    let item = match item_for_write_in_tx(conn, workspace_id, reach, caller, number).await? {
        Ok(item) => item,
        Err(refusal) => return Ok(Err(refusal)),
    };
    if is_agent && item.6 != Some(caller) {
        return Ok(Err(ApiError::forbidden(AGENT_NOT_DOER)));
    }
    Ok(Ok((item.0, item.1)))
}

fn path_reach(state: &AppState, is_agent: bool) -> Reach<'static> {
    if is_agent {
        Reach::Agent
    } else {
        Reach::App {
            projects: state.projects_enabled,
        }
    }
}

fn path_origin(is_agent: bool) -> EventOrigin {
    if is_agent {
        EventOrigin::Agent
    } else {
        EventOrigin::Server
    }
}

/// `GET …/links` — a person's full app session; the same 404 as `GET /work-items/{number}`.
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number)): Path<(String, String)>,
) -> Result<Json<WorkItemLinkListResponse>, ApiError> {
    person_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let number = parse_number(&number)?;
    let viewer = principal.member_id;
    let reach = path_reach(&state, false);
    let response = settle_work_item_db(
        "work_item_links.list",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(item) =
                    visible_item_in_tx(conn, workspace_id, reach, viewer, number).await?
                else {
                    return Ok(Err(ApiError::not_found(NOT_FOUND)));
                };
                let sql = format!(
                    "SELECT {LINK_COLUMNS} FROM work_item_link l \
                      WHERE l.workspace_id = $1 AND l.work_item_id = $2 AND l.detached_at IS NULL \
                      ORDER BY l.created_at, l.id"
                );
                let rows = sqlx::query_as::<_, LinkRow>(&sql)
                    .bind(workspace_id)
                    .bind(item.0)
                    .fetch_all(&mut *conn)
                    .await?;
                let signal_sql = format!(
                    "SELECT l.id, l.state, l.state_origin FROM work_item_link l \
                      WHERE l.workspace_id = $1 AND l.work_item_id = $2 AND l.detached_at IS NULL \
                        AND l.state IS NOT NULL AND {COUNTS_FOR_SIGNAL} \
                      ORDER BY l.state_at DESC, l.id DESC LIMIT 1"
                );
                let signal_rows = sqlx::query_as::<_, (Uuid, String, String)>(&signal_sql)
                    .bind(workspace_id)
                    .bind(item.0)
                    .fetch_all(&mut *conn)
                    .await?;
                Ok(Ok(WorkItemLinkListResponse {
                    links: rows.into_iter().map(|row| link_dto(row, viewer)).collect(),
                    signal: link_signal(&signal_rows),
                }))
            })
        })
        .await,
    )?;
    Ok(Json(response))
}

/// `POST …/links` → 201 `{link}`. A live duplicate URL on the item is 409 `work_item_link_exists`.
pub async fn attach(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number)): Path<(String, String)>,
    body: Result<Json<AttachLinkRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<WorkItemLinkResponse>), ApiError> {
    let is_agent = caller_is_agent(&principal, &full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let number = parse_number(&number)?;
    let Json(request) = body.map_err(|_| ApiError::bad_request(BAD_LINK_BODY))?;
    let parsed = parse_link_url(&request.url).ok_or_else(|| ApiError::bad_request(BAD_LINK_URL))?;
    let reported = match request.state.as_deref() {
        None => None,
        Some(_) if !is_agent => return Err(ApiError::bad_request(HUMAN_STATE_FORBIDDEN)),
        Some(raw) => Some(
            LINK_STATES
                .into_iter()
                .find(|s| *s == raw)
                .ok_or_else(|| ApiError::bad_request(BAD_LINK_STATE))?,
        ),
    };
    let caller = principal.member_id;
    let reach = path_reach(&state, is_agent);
    let link = settle_work_item_db(
        "work_item_links.attach",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let (item_id, item_number) =
                    match writable_item_in_tx(conn, workspace_id, reach, caller, is_agent, number).await? {
                        Ok(item) => item,
                        Err(refusal) => return Ok(Err(refusal)),
                    };
                let origin = path_origin(is_agent);
                if let Err(refusal) =
                    enforce_durable_event_cap_in_tx(conn, workspace_id, item_id, origin, false).await?
                {
                    return Ok(Err(refusal));
                }
                let sql = format!(
                    "WITH l AS ( \
                       INSERT INTO work_item_link (workspace_id, work_item_id, system, kind, url, \
                              attached_by_kind, attached_by_member_id, state, state_origin, state_at) \
                       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, \
                               CASE WHEN $8::text IS NULL THEN NULL ELSE 'agent' END, \
                               CASE WHEN $8::text IS NULL THEN NULL ELSE now() END) \
                       ON CONFLICT (workspace_id, work_item_id, url) WHERE detached_at IS NULL DO NOTHING \
                       RETURNING * ) \
                     SELECT {LINK_COLUMNS} FROM l"
                );
                let Some(row) = sqlx::query_as::<_, LinkRow>(&sql)
                    .bind(workspace_id)
                    .bind(item_id)
                    .bind(parsed.system)
                    .bind(parsed.kind)
                    .bind(&parsed.url)
                    .bind(if is_agent { "agent" } else { "human" })
                    .bind(caller)
                    .bind(reported)
                    .fetch_optional(&mut *conn)
                    .await?
                else {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        CODE_LINK_EXISTS,
                        "this link is already on the work item",
                    )));
                };
                let recorded = record_link_event_in_tx(
                    conn, workspace_id, item_id, item_number, origin, caller, "link_attached", row.0,
                )
                .await?;
                if let Err(refusal) = recorded {
                    return Ok(Err(refusal));
                }
                emit_work_item_changed_frame_in_tx(conn, workspace_id, item_id, item_number).await?;
                Ok(Ok(link_dto(row, caller)))
            })
        })
        .await,
    )?;
    Ok((StatusCode::CREATED, Json(WorkItemLinkResponse { link })))
}

/// `POST …/links/{id}/confirm` → 200 `{link}`. A person only (ADR-0222 「확인한 사람은 사람만」). Confirming an
/// already-confirmed link answers it unchanged and writes nothing.
pub async fn confirm(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number, link)): Path<(String, String, String)>,
) -> Result<Json<WorkItemLinkResponse>, ApiError> {
    person_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let number = parse_number(&number)?;
    let link_id = Uuid::parse_str(&link).map_err(|_| ApiError::not_found(LINK_NOT_FOUND))?;
    let caller = principal.member_id;
    let reach = path_reach(&state, false);
    let link = settle_work_item_db(
        "work_item_links.confirm",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let (item_id, item_number) =
                    match writable_item_in_tx(conn, workspace_id, reach, caller, false, number)
                        .await?
                    {
                        Ok(item) => item,
                        Err(refusal) => return Ok(Err(refusal)),
                    };
                let Some(current) = load_link_in_tx(conn, workspace_id, item_id, link_id).await?
                else {
                    return Ok(Err(ApiError::not_found(LINK_NOT_FOUND)));
                };
                if current.6.is_some() {
                    return Ok(Ok(link_dto(current, caller)));
                }
                if let Err(refusal) = enforce_durable_event_cap_in_tx(
                    conn,
                    workspace_id,
                    item_id,
                    EventOrigin::Server,
                    false,
                )
                .await?
                {
                    return Ok(Err(refusal));
                }
                sqlx::query(
                    "UPDATE work_item_link SET confirmed_by_member_id = $3, confirmed_at = now() \
                      WHERE workspace_id = $1 AND id = $2 AND confirmed_by_member_id IS NULL",
                )
                .bind(workspace_id)
                .bind(link_id)
                .bind(caller)
                .execute(&mut *conn)
                .await?;
                let recorded = record_link_event_in_tx(
                    conn,
                    workspace_id,
                    item_id,
                    item_number,
                    EventOrigin::Server,
                    caller,
                    "link_confirmed",
                    link_id,
                )
                .await?;
                if let Err(refusal) = recorded {
                    return Ok(Err(refusal));
                }
                emit_work_item_changed_frame_in_tx(conn, workspace_id, item_id, item_number)
                    .await?;
                let row = load_link_in_tx(conn, workspace_id, item_id, link_id)
                    .await?
                    .ok_or(sqlx::Error::RowNotFound)?;
                Ok(Ok(link_dto(row, caller)))
            })
        })
        .await,
    )?;
    Ok(Json(WorkItemLinkResponse { link }))
}

/// `DELETE …/links/{id}` → 204. Soft: the row stays (progress rows point at it) with `detached_at`.
pub async fn detach(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number, link)): Path<(String, String, String)>,
) -> Result<StatusCode, ApiError> {
    let is_agent = caller_is_agent(&principal, &full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let number = parse_number(&number)?;
    let link_id = Uuid::parse_str(&link).map_err(|_| ApiError::not_found(LINK_NOT_FOUND))?;
    let caller = principal.member_id;
    let reach = path_reach(&state, is_agent);
    settle_work_item_db(
        "work_item_links.detach",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let (item_id, item_number) =
                    match writable_item_in_tx(conn, workspace_id, reach, caller, is_agent, number)
                        .await?
                    {
                        Ok(item) => item,
                        Err(refusal) => return Ok(Err(refusal)),
                    };
                let Some(current) = load_link_in_tx(conn, workspace_id, item_id, link_id).await?
                else {
                    return Ok(Err(ApiError::not_found(LINK_NOT_FOUND)));
                };
                if is_agent && (current.5 != caller || current.6.is_some()) {
                    return Ok(Err(ApiError::forbidden(AGENT_DETACH_FORBIDDEN)));
                }
                let origin = path_origin(is_agent);
                if let Err(refusal) =
                    enforce_durable_event_cap_in_tx(conn, workspace_id, item_id, origin, false)
                        .await?
                {
                    return Ok(Err(refusal));
                }
                sqlx::query(
                    "UPDATE work_item_link SET detached_at = now(), detached_by_member_id = $3 \
                      WHERE workspace_id = $1 AND id = $2 AND detached_at IS NULL",
                )
                .bind(workspace_id)
                .bind(link_id)
                .bind(caller)
                .execute(&mut *conn)
                .await?;
                let recorded = record_link_event_in_tx(
                    conn,
                    workspace_id,
                    item_id,
                    item_number,
                    origin,
                    caller,
                    "link_detached",
                    link_id,
                )
                .await?;
                if let Err(refusal) = recorded {
                    return Ok(Err(refusal));
                }
                emit_work_item_changed_frame_in_tx(conn, workspace_id, item_id, item_number)
                    .await?;
                Ok(Ok(()))
            })
        })
        .await,
    )?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_exact_allowed_hosts_parse() {
        let ok = parse_link_url("https://github.com/acme/app/pull/12/files?x=1#r").unwrap();
        assert_eq!(
            ok,
            ParsedLink {
                system: "github",
                kind: "pr",
                url: "https://github.com/acme/app/pull/12".into()
            }
        );
        assert_eq!(
            parse_link_url("https://github.com/acme/app/issues/3")
                .unwrap()
                .kind,
            "issue"
        );
        assert_eq!(
            parse_link_url("https://github.com/acme/app/commit/abc123")
                .unwrap()
                .kind,
            "commit"
        );
        assert_eq!(
            parse_link_url("https://github.com/acme/app/tree/feat/x")
                .unwrap()
                .kind,
            "branch"
        );
        assert_eq!(
            parse_link_url("https://github.com/acme/app/releases/tag/v1.2")
                .unwrap()
                .kind,
            "release"
        );
        let linear = parse_link_url("https://linear.app/acme/issue/ENG-12/some-title").unwrap();
        assert_eq!(linear.url, "https://linear.app/acme/issue/ENG-12");
        for bad in [
            "http://github.com/acme/app/pull/1",
            "https://github.com.evil.test/acme/app/pull/1",
            "https://evilgithub.com/acme/app/pull/1",
            "https://GitHub.com/acme/app/pull/1",
            "https://github.com./acme/app/pull/1",
            "https://github.com:443/acme/app/pull/1",
            "https://user@github.com/acme/app/pull/1",
            "https://gist.github.com/acme/1",
            "https://github.com/acme/app/pull/1x",
            "https://github.com/acme/app",
            "https://github.com/acme/../pull/1",
            "https://github.com/acme/app/pull/1 ",
            "https://linear.app/acme/project/x",
            "https://linear.app.evil.test/acme/issue/E-1",
        ] {
            assert_eq!(parse_link_url(bad), None, "{bad}");
        }
    }

    /// Review r1 M4: escapes are decoded before the checks, so an encoded dot segment, slash or
    /// backslash is refused like the literal one, and the stored URL is the one canonical form.
    #[test]
    fn encoded_segments_are_decoded_before_the_checks_and_stored_canonically() {
        for bad in [
            "https://github.com/acme/app/tree/%2e%2e",
            "https://github.com/acme/app/tree/%2E%2E",
            "https://github.com/acme/%2e%2e/pull/1",
            "https://github.com/acme/app/tree/.%2e",
            "https://github.com/acme/app/tree/%2e",
            "https://github.com/acme/app/tree/a%2fb",
            "https://github.com/acme/app/tree/a%2Fb",
            "https://github.com/acme/app/tree/a%5cb",
            "https://github.com/acme/app/tree/a%",
            "https://github.com/acme/app/tree/a%2",
            "https://github.com/acme/app/tree/a%zz",
            "https://github.com/acme/app/tree/a%+1",
            "https://github.com/acme/app/tree/a%40b",
            "https://github.com/acme/app/tree/a%3a443",
            "https://github.com/acme/app//pull/1",
            "https://github.com/acme/app/tree/a\\b",
        ] {
            assert_eq!(parse_link_url(bad), None, "{bad}");
        }
        for (raw, stored) in [
            (
                "https://github.com/Acme/App/pull/12",
                "https://github.com/acme/app/pull/12",
            ),
            (
                "https://github.com/acme/app/pull/%31%32",
                "https://github.com/acme/app/pull/12",
            ),
            (
                "https://github.com/ACME/app/commit/ABC123",
                "https://github.com/acme/app/commit/abc123",
            ),
            (
                "https://github.com/acme/app/tree/Feat%2Dx",
                "https://github.com/acme/app/tree/Feat-x",
            ),
            (
                "https://github.com/acme/app/releases/tag/V1.2",
                "https://github.com/acme/app/releases/tag/V1.2",
            ),
        ] {
            assert_eq!(
                parse_link_url(raw).map(|p| p.url).as_deref(),
                Some(stored),
                "{raw}"
            );
        }
    }

    #[test]
    fn the_signal_predicate_names_a_person() {
        assert!(COUNTS_FOR_SIGNAL.contains("attached_by_kind = 'human' AND l.attached_via IS NULL"));
        assert!(COUNTS_FOR_SIGNAL.contains("confirmed_by_member_id IS NOT NULL"));
    }
}
