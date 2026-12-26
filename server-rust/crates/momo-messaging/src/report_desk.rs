//! What the reports desk reads (ADR-0241 D3 · D4 · D7, #8175): the cases, one of them with its copies, and the files it holds.
//!
//! * **The database decides who sees a case.** Every statement here runs with the person bound and gets nothing of a case they
//!   are kept out of. The columns that say who is kept out cannot be read by the server at all, so they are not named.
//! * **A case whose time has come is not there any more**, even before the server's own loop has emptied it ([`STILL_THERE`]).
//! * **The list has no word, name or picture in it.** Those are in one case, and to ask for one is what the audit trail calls
//!   opening it.
//! * **Who reported it** is told only in a case that shows names. That is asked here and not left to the policy, which shows
//!   everybody their own line too: a case that hides names must read alike for all who see it.
//! * What became of a message since is two facts, whether it was changed and whether it is gone. Its new words stay out.

use momo_db::moderation::ReportTarget;
use momo_db::DbError;
use sqlx::postgres::PgRow;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::attachment::{load_reported_attachment_in_tx, Attachment};
use crate::identity::WorkspaceRole;
use crate::member_avatar::{load_reported_avatar_in_tx, MemberAvatarMedia};
use crate::report::card_words;

/// `c` is a case whose copies may still be read. The two periods are those of `purge_due` (migration 339): 30 days after it
/// was ended and never more than 180 after it was opened.
const STILL_THERE: &str = "c.purged_at IS NULL AND c.opened_at > now() - interval '180 days' \
                           AND (c.closed_at IS NULL OR c.closed_at > now() - interval '30 days')";

/// How many cases one page holds.
pub const CASES_PER_PAGE: i64 = 50;

/// Which half of the desk is read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaseList {
    /// What still waits. The oldest is on top.
    Open,
    /// What was handled and is not emptied yet. What was ended last is on top.
    Ended,
}

/// After which case the next page starts: when it was opened or ended (in microseconds), and which one it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CaseCursor {
    pub at_us: i64,
    pub id: Uuid,
}

/// One case in the list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaseLine {
    pub id: Uuid,
    pub kind: &'static str,
    pub opened_at_ms: i64,
    /// `moderation_case.outcome`. `None` while it is open.
    pub outcome: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CasePage {
    /// Every open case this person sees, on this page or not.
    pub open_count: i64,
    pub cases: Vec<CaseLine>,
    pub next: Option<CaseCursor>,
}

fn target_of(row: &PgRow) -> Result<ReportTarget, sqlx::Error> {
    match (
        row.try_get::<Option<Uuid>, _>("message_id")?,
        row.try_get::<Option<Uuid>, _>("member_id")?,
        row.try_get::<Option<Uuid>, _>("expression_id")?,
    ) {
        (Some(id), _, _) => Ok(ReportTarget::Message(id)),
        (_, Some(id), _) => Ok(ReportTarget::Member(id)),
        (_, _, Some(id)) => Ok(ReportTarget::Expression(id)),
        _ => Err(sqlx::Error::Decode("a case about nothing".into())),
    }
}

/// One page of the desk, as the transaction's requester sees it.
pub async fn list_cases_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    list: CaseList,
    after: Option<CaseCursor>,
) -> Result<CasePage, DbError> {
    let open_count = sqlx::query_scalar(&format!(
        "SELECT count(*) FROM moderation_case c \
          WHERE c.workspace_id = $1 AND c.closed_at IS NULL AND {STILL_THERE}"
    ))
    .bind(workspace_id)
    .fetch_one(&mut *conn)
    .await?;
    let (which, at, later, order) = match list {
        CaseList::Open => ("c.closed_at IS NULL", "c.opened_at", ">", "ASC"),
        CaseList::Ended => ("c.closed_at IS NOT NULL", "c.closed_at", "<", "DESC"),
    };
    let rows = sqlx::query(&format!(
        "SELECT * FROM ( \
           SELECT c.id, c.message_id, c.member_id, c.expression_id, c.outcome, \
                  floor(extract(epoch FROM c.opened_at) * 1000)::bigint AS opened_at_ms, \
                  (extract(epoch FROM {at}) * 1000000)::bigint AS at_us \
             FROM moderation_case c \
            WHERE c.workspace_id = $1 AND {which} AND {STILL_THERE} \
         ) AS seen \
          WHERE $2::bigint IS NULL OR (at_us, id) {later} ($2, $3) \
          ORDER BY at_us {order}, id {order} LIMIT $4"
    ))
    .bind(workspace_id)
    .bind(after.map(|cursor| cursor.at_us))
    .bind(after.map(|cursor| cursor.id))
    .bind(CASES_PER_PAGE + 1)
    .fetch_all(&mut *conn)
    .await?;
    let mut cases = Vec::with_capacity(rows.len());
    let mut last = None;
    for row in rows.iter().take(CASES_PER_PAGE as usize) {
        let id = row.try_get("id")?;
        last = Some(CaseCursor {
            at_us: row.try_get("at_us")?,
            id,
        });
        cases.push(CaseLine {
            id,
            kind: target_of(row)?.kind(),
            opened_at_ms: row.try_get("opened_at_ms")?,
            outcome: row.try_get("outcome")?,
        });
    }
    Ok(CasePage {
        open_count,
        next: last.filter(|_| rows.len() as i64 > CASES_PER_PAGE),
        cases,
    })
}

/// A case, before anything it holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Case {
    pub target: ReportTarget,
    pub names_shown: bool,
    pub opened_at_ms: i64,
    pub outcome: Option<String>,
    pub closed_at_ms: Option<i64>,
}

/// The case, if the transaction's requester may see it and its copies are still there. Anything else is one `None`.
pub async fn find_case_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    case_id: Uuid,
) -> Result<Option<Case>, DbError> {
    let row = sqlx::query(&format!(
        "SELECT c.message_id, c.member_id, c.expression_id, c.names_shown, c.outcome, \
                floor(extract(epoch FROM c.opened_at) * 1000)::bigint AS opened_at_ms, \
                floor(extract(epoch FROM c.closed_at) * 1000)::bigint AS closed_at_ms \
           FROM moderation_case c \
          WHERE c.workspace_id = $1 AND c.id = $2 AND {STILL_THERE}"
    ))
    .bind(workspace_id)
    .bind(case_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.map(|row| {
        Ok(Case {
            target: target_of(&row)?,
            names_shown: row.try_get("names_shown")?,
            opened_at_ms: row.try_get("opened_at_ms")?,
            outcome: row.try_get("outcome")?,
            closed_at_ms: row.try_get("closed_at_ms")?,
        })
    })
    .transpose()
    .map_err(|error: sqlx::Error| error.into())
}

/// Somebody, by the name they go by now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Someone {
    pub id: Uuid,
    pub name: String,
}

fn someone(row: &PgRow) -> Result<Option<Someone>, sqlx::Error> {
    let id: Option<Uuid> = row.try_get("person_id")?;
    let name: Option<String> = row.try_get("person_name")?;
    Ok(id.zip(name).map(|(id, name)| Someone { id, name }))
}

/// One report of a case: what was said about it, and the copy that was taken at that moment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CopiedReport {
    pub id: Uuid,
    pub reason: String,
    pub note: Option<String>,
    pub at_ms: i64,
    /// Nobody in a case that hides names, and when there is no line any more that says who it was.
    pub by: Option<Someone>,
    /// The name of the author, of the member or of the expression, as it was.
    pub name: String,
    pub message_type: Option<String>,
    pub body: Option<String>,
    pub card_words: Vec<String>,
    pub edited: bool,
    pub attachment_ids: Vec<Uuid>,
    /// What to ask [`case_file_in_tx`] for to see the picture of a member or an expression.
    pub picture: Option<Uuid>,
}

/// The reports of a case, the first one first.
pub async fn reports_of_case_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    case_id: Uuid,
) -> Result<Vec<CopiedReport>, DbError> {
    let rows = sqlx::query(
        "SELECT r.id, r.reason, r.note, floor(extract(epoch FROM r.reported_at) * 1000)::bigint AS at_ms, \
                r.subject_name, r.message_type, r.body, r.card_words, r.edited, r.attachment_ids, \
                coalesce(r.avatar_media_id, CASE WHEN r.image_mime IS NOT NULL THEN r.id END) AS picture, \
                p.id AS person_id, p.display_name AS person_name \
           FROM moderation_report r \
           JOIN moderation_case c ON c.workspace_id = r.workspace_id AND c.id = r.case_id \
           LEFT JOIN moderation_reporter l \
             ON c.names_shown AND l.workspace_id = r.workspace_id AND l.report_id = r.id \
           LEFT JOIN member p ON p.workspace_id = l.workspace_id AND p.id = l.reporter_id \
          WHERE r.workspace_id = $1 AND r.case_id = $2 \
          ORDER BY r.reported_at, r.id",
    )
    .bind(workspace_id)
    .bind(case_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(CopiedReport {
                id: row.try_get("id")?,
                reason: row.try_get("reason")?,
                note: row.try_get("note")?,
                at_ms: row.try_get("at_ms")?,
                by: someone(row)?,
                name: row.try_get("subject_name")?,
                message_type: row.try_get("message_type")?,
                body: row.try_get("body")?,
                card_words: row.try_get("card_words")?,
                edited: row.try_get("edited")?,
                attachment_ids: row.try_get("attachment_ids")?,
                picture: row.try_get("picture")?,
            })
        })
        .collect::<Result<_, sqlx::Error>>()
        .map_err(DbError::from)
}

/// Something an administrator did about a case.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Handled {
    /// `moderation_action.action`.
    pub action: String,
    /// They took the message down together with a removal.
    pub message_deleted: bool,
    pub note: Option<String>,
    pub at_ms: i64,
    pub by: Option<Someone>,
}

/// What was done about a case, the first thing first.
pub async fn history_of_case_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    case_id: Uuid,
) -> Result<Vec<Handled>, DbError> {
    let rows = sqlx::query(
        "SELECT a.action, a.message_deleted, a.note, \
                floor(extract(epoch FROM a.acted_at) * 1000)::bigint AS at_ms, \
                p.id AS person_id, p.display_name AS person_name \
           FROM moderation_action a \
           LEFT JOIN member p ON p.workspace_id = a.workspace_id AND p.id = a.actor_id \
          WHERE a.workspace_id = $1 AND a.case_id = $2 \
          ORDER BY a.acted_at, a.id",
    )
    .bind(workspace_id)
    .bind(case_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(Handled {
                action: row.try_get("action")?,
                message_deleted: row.try_get("message_deleted")?,
                note: row.try_get("note")?,
                at_ms: row.try_get("at_ms")?,
                by: someone(row)?,
            })
        })
        .collect::<Result<_, sqlx::Error>>()
        .map_err(DbError::from)
}

/// The reported message as it stands now, to compare a copy with. It is not for an answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessageNow {
    pub channel_id: Uuid,
    pub author_member_id: Uuid,
    pub deleted: bool,
    body: Option<String>,
    card_words: Vec<String>,
}

impl MessageNow {
    /// Does it say something else than when it was reported? One that is gone says nothing, and that is not a change.
    pub fn differs_from(&self, copy: &CopiedReport) -> bool {
        !self.deleted && (self.body != copy.body || self.card_words != copy.card_words)
    }
}

/// The message a case is about, wherever it is. **The caller sets both read boundaries aside** for this one statement: whoever
/// is at the desk may not sit in that conversation, or their view of it may start after the message, and it would look gone.
pub async fn reported_message_now_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<Option<MessageNow>, DbError> {
    type Line = (Uuid, Uuid, bool, Option<String>, Option<serde_json::Value>);
    let row: Option<Line> = sqlx::query_as(
        "SELECT m.channel_id, m.author_member_id, m.state = 'deleted' OR m.deleted_at IS NOT NULL, m.body, m.props \
           FROM message m WHERE m.workspace_id = $1 AND m.id = $2",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(
        |(channel_id, author_member_id, deleted, body, props)| MessageNow {
            channel_id,
            author_member_id,
            deleted,
            body,
            card_words: props.as_ref().map(card_words).unwrap_or_default(),
        },
    ))
}

/// Where a reported message was written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Place {
    /// `public` · `private` · `direct` (a conversation of two) · `group`.
    pub kind: &'static str,
    /// Which one, and its name when it has one. Only of a public channel, or for somebody who sits in it.
    pub channel: Option<(Uuid, Option<String>)>,
}

pub async fn place_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    viewer_member_id: Uuid,
) -> Result<Option<Place>, DbError> {
    let row: Option<(String, bool, Option<String>, bool)> = sqlx::query_as(
        "SELECT c.kind::text, c.kind = 'dm' AND public.dm_is_group(c), c.name, \
                EXISTS (SELECT 1 FROM membership s \
                         WHERE s.workspace_id = c.workspace_id AND s.channel_id = c.id \
                           AND s.member_id = $3 AND s.left_at IS NULL) \
           FROM channel c WHERE c.workspace_id = $1 AND c.id = $2",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(viewer_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(|(kind, group, name, seated)| {
        let kind = match (kind.as_str(), group) {
            ("public", _) => "public",
            ("dm", true) => "group",
            ("dm", false) => "direct",
            _ => "private",
        };
        Place {
            kind,
            channel: (seated || kind == "public").then_some((channel_id, name)),
        }
    }))
}

/// Whose it is: the author, the member, or whoever uploaded the expression.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Whose {
    pub who: Someone,
    pub is_human: bool,
    /// `None`: not in the workspace any more.
    pub role: Option<WorkspaceRole>,
}

pub async fn whose_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Option<Whose>, DbError> {
    let row: Option<(String, bool, Option<String>)> = sqlx::query_as(
        "SELECT m.display_name, m.kind = 'human', \
                (SELECT w.role::text FROM workspace_membership w \
                  WHERE w.workspace_id = m.workspace_id AND w.member_id = m.id) \
           FROM member m WHERE m.workspace_id = $1 AND m.id = $2",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(|(name, is_human, role)| Whose {
        who: Someone {
            id: member_id,
            name,
        },
        is_human,
        role: role.as_deref().and_then(WorkspaceRole::from_db_label),
    }))
}

/// Who uploaded a reported expression, and whether it was deleted.
pub async fn reported_expression_now_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    expression_id: Uuid,
) -> Result<Option<(Uuid, bool)>, DbError> {
    Ok(sqlx::query_as(
        "SELECT created_by, status = 'deleted' FROM expression WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(expression_id)
    .fetch_optional(&mut *conn)
    .await?)
}

/// One of the files a report holds.
#[derive(Debug, Clone, PartialEq)]
pub enum CaseFile {
    /// A file of the reported message, whether the message is still there or not.
    Attachment(Attachment),
    /// The photo a person had when they were reported.
    Photo(MemberAvatarMedia),
    /// The picture of an expression or an agent, out of the copy itself.
    Picture { mime: String, bytes: Vec<u8> },
}

/// Open one file of a case the transaction's requester may see. A file that no report of this very case holds is `None`, like
/// one that is not there.
pub async fn case_file_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    case_id: Uuid,
    file_id: Uuid,
) -> Result<Option<CaseFile>, DbError> {
    let held: Option<(bool, bool, Option<String>)> = sqlx::query_as(&format!(
        "SELECT $3 = ANY (r.attachment_ids), r.avatar_media_id IS NOT DISTINCT FROM $3, \
                CASE WHEN r.id = $3 THEN r.image_mime END \
           FROM moderation_report r \
           JOIN moderation_case c ON c.workspace_id = r.workspace_id AND c.id = r.case_id \
          WHERE r.workspace_id = $1 AND r.case_id = $2 AND {STILL_THERE} \
            AND ($3 = ANY (r.attachment_ids) OR r.avatar_media_id = $3 \
                 OR (r.id = $3 AND r.image_mime IS NOT NULL)) \
          LIMIT 1"
    ))
    .bind(workspace_id)
    .bind(case_id)
    .bind(file_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(match held {
        None => None,
        Some((true, _, _)) => load_reported_attachment_in_tx(conn, workspace_id, file_id)
            .await?
            .map(CaseFile::Attachment),
        Some((_, true, _)) => load_reported_avatar_in_tx(conn, workspace_id, file_id)
            .await?
            .map(CaseFile::Photo),
        Some((_, _, None)) => None,
        Some((_, _, Some(mime))) => sqlx::query_scalar::<_, Option<Vec<u8>>>(
            "SELECT image FROM moderation_report WHERE workspace_id = $1 AND case_id = $2 AND id = $3",
        )
        .bind(workspace_id)
        .bind(case_id)
        .bind(file_id)
        .fetch_optional(&mut *conn)
        .await?
        .flatten()
        .map(|bytes| CaseFile::Picture { mime, bytes }),
    })
}
