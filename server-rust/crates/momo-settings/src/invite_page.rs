//! What the page an invite link opens may say about the invite (ADR-0243 D2 · D4, #4253).
//!
//! Reads only. Whether the invite can be used is [`read_invite_life`]'s to say, the question every other door asks. What
//! comes back is what the page and the card may show and nothing else: an invite that cannot be used is `None`, whatever
//! ended it, and the type has no place for its role, for how many people used it or for an id.

use std::time::Duration;

use momo_db::{with_tenant_tx, DbError};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::invite_rules::{read_invite_life, InviteKey};
use crate::join::resolve_invite_workspace;

/// An invite that can be used, as somebody who opens its link sees it. The names are as they are stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvitePage {
    pub workspace: String,
    /// The language of the app that made it.
    pub locale: Option<&'static str>,
    /// `None` unless that app sent both its language and its time zone. An invite a server or a command made says the
    /// workspace's name and no more (D2).
    pub said: Option<InvitePageSaid>,
}

/// What an app that showed its person the card beforehand lets the card and the page say.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvitePageSaid {
    /// Who made the invite.
    pub maker: String,
    /// How many people it was made for. Not how many are left.
    pub people: i32,
    pub ends_at_ms: i64,
    /// The month and the day it ends on in the time zone of the app that made it.
    pub ends_on: (u32, u32),
}

/// What may be said about the invite `code` opens. `None` when nobody can use it: no such code, or one that is over.
///
/// Neither transaction can write, and the database gives up on a statement after `within`. `code` is normalised
/// ([`crate::normalized_invite_code`]). A code nobody made is looked for all the same, in a workspace that is not
/// there: it is not to come back sooner than one that is over.
pub async fn look_up_invite_page(
    pool: &PgPool,
    code: &str,
    within: Duration,
) -> Result<Option<InvitePage>, DbError> {
    let mut tx = pool.begin().await?;
    read_only_within(&mut tx, within).await?;
    let found = resolve_invite_workspace(&mut tx, code).await?;
    tx.commit().await?;
    let workspace_id = found.unwrap_or(Uuid::nil());

    let code = code.to_string();
    with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            read_only_within(conn, within).await?;
            let life = read_invite_life(conn, workspace_id, InviteKey::Code(&code)).await?;
            let Some(life) = life.filter(|life| life.is_live()) else {
                return Ok(None);
            };
            // The zone is one the database knew when the invite was made. Were it to forget it, this is an error and the
            // page is drawn without names.
            let zone = life
                .card
                .time_zone()
                .filter(|_| life.card.locale().is_some());
            let (workspace, maker, month, day): (String, Option<String>, Option<i32>, Option<i32>) =
                sqlx::query_as(
                    "SELECT w.name, \
                            CASE WHEN $3::text IS NOT NULL THEN m.display_name END, \
                            extract(month FROM ends.at AT TIME ZONE $3)::int, \
                            extract(day FROM ends.at AT TIME ZONE $3)::int \
                       FROM workspace w \
                      CROSS JOIN (SELECT to_timestamp($4::bigint / 1000.0) AS at) ends \
                       LEFT JOIN member m ON m.workspace_id = w.id AND m.id = $2 \
                      WHERE w.id = $1",
                )
                .bind(workspace_id)
                .bind(life.created_by)
                .bind(zone)
                .bind(life.expires_at_ms)
                .fetch_one(&mut *conn)
                .await?;
            let day_of_year = |part: Option<i32>| part.and_then(|part| u32::try_from(part).ok());
            Ok(Some(InvitePage {
                workspace,
                locale: life.card.locale(),
                said: maker.zip(day_of_year(month).zip(day_of_year(day))).map(
                    |(maker, ends_on)| InvitePageSaid {
                        maker,
                        people: life.max_uses,
                        ends_at_ms: life.expires_at_ms,
                        ends_on,
                    },
                ),
            }))
        })
    })
    .await
}

/// For the rest of this transaction: nothing can be written, and no statement runs longer than `within`.
async fn read_only_within(conn: &mut PgConnection, within: Duration) -> Result<(), DbError> {
    sqlx::query(
        "SELECT set_config('transaction_read_only', 'on', true), \
                set_config('statement_timeout', $1, true)",
    )
    .bind(format!("{}ms", within.as_millis().max(1)))
    .execute(&mut *conn)
    .await?;
    Ok(())
}
