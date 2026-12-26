//! The calls into migrations 338 and 339 (ADR-0241, #8175): file a report, read one's own, press a button on the desk, and
//! what the server's own loop asks.
//!
//! They live here, as the audit writer does, because two domains file reports (messages and people from the server's
//! routes, team expressions from their own crate) and both must meet the same tables the same way.
//!
//! The reporter is never an argument, and neither is whoever presses a button on the desk: the functions read them from the
//! transaction's requester. Nothing `file_report` returns here says whether anybody reported the same thing before, and
//! who may see the report is for the notices alone ([`FiledReport::viewers`]).
//!
//! What a case says is read by `momo_messaging::report_desk`.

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
    pub fn kind(self) -> &'static str {
        match self {
            ReportTarget::Message(_) => "message",
            ReportTarget::Member(_) => "member",
            ReportTarget::Expression(_) => "expression",
        }
    }

    pub fn id(self) -> Uuid {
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FiledReport {
    pub outcome: ReportOutcome,
    pub name_hidden: bool,
    /// A note came along and was not kept, because it could give the hidden name away.
    pub note_dropped: bool,
    /// This report hides the expression. Whether it is hidden already is the caller's to look at.
    pub hide_expression: bool,
    /// Who may see this new report, the reporter among them when they run the workspace. Nobody when it was reported
    /// already. **For notices only: never in an answer, a log or an audit row.** Whoever reported it would learn from it
    /// who is kept out.
    pub viewers: Vec<Uuid>,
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
        "SELECT result, name_hidden, note_dropped, hide_expression, viewer_ids \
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
        viewers: row.try_get("viewer_ids")?,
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

// ---- the desk ------------------------------------------------------------------------------------------------------

/// What the app showed when the button was pressed. A case that is not there any more is `CaseClosed`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SeenCase {
    Open,
    /// Ended with 「그대로 두기」. That is the one end that can still be changed, until the case is emptied.
    Kept,
}

/// One button on the desk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeskPress<'a> {
    Keep(SeenCase),
    DeleteMessage(SeenCase),
    /// `delete_message`: 「이 글도 지우기」 was on.
    RemoveMember {
        seen: SeenCase,
        delete_message: bool,
    },
    RestoreExpression(SeenCase),
    DeleteExpression(SeenCase),
    /// Does not end the case. At most 500 characters.
    Note(&'a str),
}

impl<'a> DeskPress<'a> {
    fn arguments(self) -> (&'static str, Option<&'static str>, bool, Option<&'a str>) {
        let word = |seen| match seen {
            SeenCase::Open => Some("open"),
            SeenCase::Kept => Some("kept"),
        };
        match self {
            DeskPress::Keep(seen) => ("keep", word(seen), false, None),
            DeskPress::DeleteMessage(seen) => ("delete_message", word(seen), false, None),
            DeskPress::RemoveMember {
                seen,
                delete_message,
            } => ("remove_member", word(seen), delete_message, None),
            DeskPress::RestoreExpression(seen) => ("restore_expression", word(seen), false, None),
            DeskPress::DeleteExpression(seen) => ("delete_expression", word(seen), false, None),
            DeskPress::Note(note) => ("note", None, false, Some(note)),
        }
    }
}

/// What the caller still has to do, **in the same transaction**. The case says it was done, so a refusal on the way must
/// undo all of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeskWork {
    /// `moderation_case.outcome` as it stands now. `None`: a note on a case that is still open.
    pub outcome: Option<String>,
    pub message_to_delete: Option<Uuid>,
    /// Never set for somebody who left already.
    pub member_to_remove: Option<Uuid>,
    pub expression_to_change: Option<Uuid>,
    /// Whose apps should read again: the viewers, and after an end the reporters too. Which is which is not said.
    pub told: Vec<Uuid>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeskVerdict {
    Done(DeskWork),
    /// Not there, or not this person's to see.
    NotFound,
    /// Somebody else ended it first, or it was emptied.
    CaseClosed,
    /// Not something that can be done about what was reported.
    WrongTarget,
    /// They reported it themselves, and somebody else has to take it down.
    OwnReport,
    /// Reported for its rights or a face, not only for another reason: it does not come back.
    OtherReasons,
}

/// Press one button on the desk, as the transaction's requester. The case stays locked until the transaction ends.
///
/// The caller locks the membership before a removal and `expression_catalog` before an expression is changed, and rolls
/// the transaction back on every verdict but `Done`, and when the work that `Done` names does not go through.
pub async fn close_case_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    case_id: Uuid,
    press: DeskPress<'_>,
) -> Result<DeskVerdict, DbError> {
    let (action, seen, delete_message, note) = press.arguments();
    let row = sqlx::query(
        "SELECT result, now_ended_as, message_to_delete, member_to_remove, expression_to_change, told \
           FROM momo_moderation_private.close_case($1, $2, $3, $4, $5, $6)",
    )
    .bind(workspace_id)
    .bind(case_id)
    .bind(action)
    .bind(seen)
    .bind(delete_message)
    .bind(note)
    .fetch_one(&mut *conn)
    .await?;
    Ok(match row.try_get::<&str, _>("result")? {
        "done" => DeskVerdict::Done(DeskWork {
            outcome: row.try_get("now_ended_as")?,
            message_to_delete: row.try_get("message_to_delete")?,
            member_to_remove: row.try_get("member_to_remove")?,
            expression_to_change: row.try_get("expression_to_change")?,
            told: row.try_get("told")?,
        }),
        "not_found" => DeskVerdict::NotFound,
        "case_closed" => DeskVerdict::CaseClosed,
        "wrong_target" => DeskVerdict::WrongTarget,
        "own_report" => DeskVerdict::OwnReport,
        "other_reasons" => DeskVerdict::OtherReasons,
        other => {
            return Err(sqlx::Error::Decode(format!("unknown desk result '{other}'").into()).into())
        }
    })
}

/// Who can take down what a case is about, seen by one of its viewers. Nobody does it alone about something they reported
/// themselves (ADR-0241 D7).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TakeDownBy {
    /// The one who asks.
    You,
    /// Not they: they reported it. Somebody else sees the case too. Whether that one reported it as well is not said: in a
    /// case that hides names it would name them.
    Another,
    /// They reported it and nobody else sees the case. It is for whoever runs the server.
    Nobody,
}

/// Asked for the screen, and once more right before the server takes anything down, after `close_case` judged the same by
/// itself. `None`: a case the transaction's requester may not see, or none.
pub async fn who_takes_down_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    case_id: Uuid,
) -> Result<Option<TakeDownBy>, DbError> {
    let who: Option<String> =
        sqlx::query_scalar("SELECT momo_moderation_private.who_takes_down($1, $2)")
            .bind(workspace_id)
            .bind(case_id)
            .fetch_one(&mut *conn)
            .await?;
    Ok(match who.as_deref() {
        None => None,
        Some("you") => Some(TakeDownBy::You),
        Some("another") => Some(TakeDownBy::Another),
        Some("nobody") => Some(TakeDownBy::Nobody),
        Some(other) => {
            return Err(sqlx::Error::Decode(format!("unknown answer '{other}'").into()).into())
        }
    })
}

/// `member_id` was just made an owner or an administrator, in this transaction: freeze the cases they are kept from to
/// whoever may see them now. Otherwise the administrators they seat next would read them (ADR-0241 D2).
///
/// It says nothing about whether there were any, not even by how long it takes: it waits for every report and every press
/// on the desk that is under way, whoever they are about. **Everything that raises a member's role calls it after the
/// change**, and the callers take the membership lock first.
pub async fn freeze_cases_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query("SELECT momo_moderation_private.freeze_cases($1, $2)")
        .bind(workspace_id)
        .bind(member_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

// ---- the server's own loop -------------------------------------------------------------------------------------------

/// A case, and the workspace to open the transaction in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CaseRef {
    pub workspace_id: Uuid,
    pub case_id: Uuid,
}

async fn case_refs(
    conn: &mut PgConnection,
    sql: &'static str,
    limit: i32,
) -> Result<Vec<CaseRef>, DbError> {
    let rows: Vec<(Uuid, Uuid)> = sqlx::query_as(sql)
        .bind(limit)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows
        .into_iter()
        .map(|(workspace_id, case_id)| CaseRef {
            workspace_id,
            case_id,
        })
        .collect())
}

/// The cases to empty. Asked outside any workspace.
pub async fn due_cases(conn: &mut PgConnection, limit: i32) -> Result<Vec<CaseRef>, DbError> {
    let sql = "SELECT workspace_id, case_id FROM momo_moderation_private.due_cases($1)";
    case_refs(conn, sql, limit).await
}

/// The emptied cases whose files are still in the archive, those named longest ago first ([`purge_due_in_tx`]). Asked
/// outside any workspace.
pub async fn due_files(conn: &mut PgConnection, limit: i32) -> Result<Vec<CaseRef>, DbError> {
    let sql = "SELECT workspace_id, case_id FROM momo_moderation_private.due_files($1)";
    case_refs(conn, sql, limit).await
}

/// The open cases that are due their one more reminder. Asked outside any workspace.
pub async fn due_reminders(conn: &mut PgConnection, limit: i32) -> Result<Vec<CaseRef>, DbError> {
    let sql = "SELECT workspace_id, case_id FROM momo_moderation_private.due_reminders($1)";
    case_refs(conn, sql, limit).await
}

/// Take the one pending reminder of a case and learn who may see it now. Whoever comes second gets nobody. **It is gone
/// after this**, so the notice is written in the same transaction.
pub async fn remind_case_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    case_id: Uuid,
) -> Result<Vec<Uuid>, DbError> {
    Ok(
        sqlx::query_scalar("SELECT viewer_id FROM momo_moderation_private.remind_case($1, $2)")
            .bind(workspace_id)
            .bind(case_id)
            .fetch_all(&mut *conn)
            .await?,
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Purged {
    /// Emptied by this call. A case that is not due, or was emptied before, is not.
    pub purged: bool,
    /// Files to delete from the archive together with their rows. `due_files` keeps naming the case until they are gone and
    /// this was asked once more. To be named here puts the case behind the others that wait.
    pub message_files: Vec<Uuid>,
}

/// Empty one case whose time has come.
pub async fn purge_due_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    case_id: Uuid,
) -> Result<Purged, DbError> {
    let (purged, message_files) = sqlx::query_as(
        "SELECT purged, message_files FROM momo_moderation_private.purge_due($1, $2)",
    )
    .bind(workspace_id)
    .bind(case_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(Purged {
        purged,
        message_files,
    })
}
