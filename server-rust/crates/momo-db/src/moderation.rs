//! The calls into migration 338 (ADR-0241, #8175): file a report, and read one's own.
//!
//! They live here, as the audit writer does, because two domains file reports (messages and people from the server's
//! routes, team expressions from their own crate) and both must meet the same tables the same way.
//!
//! The reporter is never an argument. `file_report` reads it from the transaction's requester, and nothing returned
//! here says who may see a report or whether anybody reported the same thing before.

use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::DbError;

/// What a report names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReportTarget {
    Message(Uuid),
    Member(Uuid),
    Expression(Uuid),
}

impl ReportTarget {
    fn kind(self) -> &'static str {
        match self {
            ReportTarget::Message(_) => "message",
            ReportTarget::Member(_) => "member",
            ReportTarget::Expression(_) => "expression",
        }
    }

    fn id(self) -> Uuid {
        match self {
            ReportTarget::Message(id) | ReportTarget::Member(id) | ReportTarget::Expression(id) => {
                id
            }
        }
    }
}

/// One report, checked by the caller: the words belong to the closed list and the reporter may read the target.
#[derive(Debug, Clone, Copy)]
pub struct NewReport<'a> {
    pub target: ReportTarget,
    pub reason: &'a str,
    pub note: Option<&'a str>,
    /// Who must not see it, beside the author and the owner of a personal agent: the database adds those itself.
    pub entangled: &'a [Uuid],
    /// The server cannot say that `entangled` is everyone. The reporter's name and note are then kept from everybody.
    pub unknown: bool,
    /// What a message's card says, for the copy. Ignored for anything but a message.
    pub card_words: &'a [String],
}

/// How a report ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReportOutcome {
    /// Somebody can see it. Reporting the same thing again while it is open answers the same.
    Sent,
    /// Nobody may see it, so there is no case and no copy: only the reporter's own line, which hides the thing on
    /// their screen.
    NoViewer,
    /// Over the day's limit. Nothing is left behind.
    OverLimit,
    /// Missing, deleted or not theirs to read.
    NotFound,
    /// Their own message, or themselves.
    Own,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FiledReport {
    pub outcome: ReportOutcome,
    pub name_hidden: bool,
    /// A note came along and was not kept, because it could give the hidden name away.
    pub note_dropped: bool,
    /// This report hides the expression. Whether it is hidden already is the caller's to look at.
    pub hide_expression: bool,
}

/// File one report as the transaction's requester. An expression's caller locks `expression_catalog` first.
///
/// Every outcome but `Sent` and `NoViewer` must roll the transaction back: the function may already have closed a case
/// that ran out of time.
pub async fn file_report_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    report: NewReport<'_>,
) -> Result<FiledReport, DbError> {
    let row = sqlx::query(
        "SELECT result, name_hidden, note_dropped, hide_expression \
           FROM momo_moderation_private.file_report($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(workspace_id)
    .bind(report.target.kind())
    .bind(report.target.id())
    .bind(report.reason)
    .bind(report.note)
    .bind(report.entangled)
    .bind(report.unknown)
    .bind(report.card_words)
    .fetch_one(&mut *conn)
    .await?;
    let outcome = match row.try_get::<&str, _>("result")? {
        "sent" => ReportOutcome::Sent,
        "no_viewer" => ReportOutcome::NoViewer,
        "over_limit" => ReportOutcome::OverLimit,
        "not_found" => ReportOutcome::NotFound,
        "own" => ReportOutcome::Own,
        other => {
            return Err(
                sqlx::Error::Decode(format!("unknown report result '{other}'").into()).into(),
            )
        }
    };
    Ok(FiledReport {
        outcome,
        name_hidden: row.try_get("name_hidden")?,
        note_dropped: row.try_get("note_dropped")?,
        hide_expression: row.try_get("hide_expression")?,
    })
}

/// Is it unclear who stands behind this member? `file_report` asks the same function, so a person who asks before
/// reporting is told what the report will then do.
pub async fn member_is_unclear_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT COALESCE(bool_or(is_unknown), true) FROM momo_moderation_private.behind_member($1, $2)",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_one(&mut *conn)
    .await?)
}

/// One line of 「내가 한 신고」. Neither the reason nor the note comes back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MyReport {
    pub target: ReportTarget,
    /// `received` · `handled` · `no_viewer` · `expired`. The 180 days of `expired` count from this person's own report,
    /// like the day of `contact_due`: a case somebody else opened runs out earlier.
    pub state: String,
    pub reported_at_ms: i64,
    /// Time to point at the server's operator: nobody can see it, it ran out, or a day went by. The day counts from this
    /// person's own report. Counted from the case, it would say that somebody had reported the same thing before.
    pub contact_due: bool,
}

/// Every report `reporter_id` made, newest first. All of them: the screen hides what is listed here, so a list cut
/// short would bring a reported message back.
///
/// The filter on the reporter is not left to the row policy, which also shows a viewer the lines of others.
pub async fn my_reports_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    reporter_id: Uuid,
) -> Result<Vec<MyReport>, DbError> {
    let rows = sqlx::query(
        "SELECT l.message_id, l.member_id, l.expression_id, told.state, \
                floor(extract(epoch from l.reported_at) * 1000)::bigint AS reported_at_ms, \
                told.state IN ('no_viewer', 'expired') \
                OR (told.state = 'received' AND l.reported_at <= now() - interval '1 day') AS contact_due \
           FROM moderation_reporter l \
          CROSS JOIN LATERAL (SELECT CASE WHEN l.state = 'expired' AND l.reported_at > now() - interval '180 days' \
                                          THEN 'received' ELSE l.state END) AS told(state) \
          WHERE l.workspace_id = $1 AND l.reporter_id = $2 \
          ORDER BY l.reported_at DESC, l.id",
    )
    .bind(workspace_id)
    .bind(reporter_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            let target = match (
                row.try_get::<Option<Uuid>, _>("message_id")?,
                row.try_get::<Option<Uuid>, _>("member_id")?,
                row.try_get::<Option<Uuid>, _>("expression_id")?,
            ) {
                (Some(id), _, _) => ReportTarget::Message(id),
                (_, Some(id), _) => ReportTarget::Member(id),
                (_, _, Some(id)) => ReportTarget::Expression(id),
                _ => return Err(sqlx::Error::Decode("a report that names nothing".into())),
            };
            Ok(MyReport {
                target,
                state: row.try_get("state")?,
                reported_at_ms: row.try_get("reported_at_ms")?,
                contact_due: row.try_get("contact_due")?,
            })
        })
        .collect::<Result<_, sqlx::Error>>()
        .map_err(DbError::from)
}
