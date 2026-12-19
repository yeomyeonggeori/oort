//! ADR-0229 R07/R08. A server personal agent keeps its original invocation_scope.
//! Neither a device alias nor an Agent Port connection inherits this permission.

use super::member_reads_channel_now_in_tx;
use crate::{resolve_execution_place, AgentExecutionPlace};
use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// The request paths that may spend a personal agent's model allowance.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Entry {
    Mention,
    DirectMessage,
    ThreadReply,
    Work,
    Delegation,
}

impl Entry {
    pub const ALL: [Self; 5] = [
        Self::Mention,
        Self::DirectMessage,
        Self::ThreadReply,
        Self::Work,
        Self::Delegation,
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Call {
    /// Apply the existing team, connector, device or hosted rules.
    Other,
    Closed,
    Allowed {
        owner: Uuid,
        caller: Uuid,
    },
}

impl Call {
    pub fn allowed(self) -> bool {
        matches!(self, Self::Allowed { .. })
    }
}

struct Target {
    owner: Uuid,
    active: bool,
    owner_pays: bool,
    enabled: bool,
}

impl Target {
    fn setting_for(&self, actor: Uuid, requested: Option<bool>) -> Option<Setting> {
        if actor != self.owner || !self.active {
            return None;
        }
        let enabled = requested.unwrap_or(self.enabled);
        Some(Setting {
            enabled,
            owner_pays: self.owner_pays,
            changed: enabled != self.enabled,
        })
    }

    fn permission(&self, caller: Uuid, reads_room: bool) -> Call {
        if !self.active || !reads_room || (caller != self.owner && !self.enabled) {
            return Call::Closed;
        }
        Call::Allowed {
            owner: self.owner,
            caller,
        }
    }
}

pub(crate) fn runs_on_server(place: AgentExecutionPlace) -> bool {
    matches!(
        place,
        AgentExecutionPlace::SameServer
            | AgentExecutionPlace::SharedRunner
            | AgentExecutionPlace::DedicatedRunner
    )
}

async fn target(conn: &mut PgConnection, ws: Uuid, agent: Uuid) -> Result<Option<Target>, DbError> {
    let Some(row) = sqlx::query(
        "SELECT a.owner_human_id, a.uses_owner_key, a.subscription_harness IS NOT NULL AS subscription, \
                a.personal_agent, COALESCE(a.config->>'execution_mode','') AS mode, a.base_url, \
                EXISTS (SELECT 1 FROM hosted_agent_connection h \
                         WHERE h.workspace_id=$1 AND h.agent_member_id=$2) AS hosted, \
                EXISTS (SELECT 1 FROM agent_card_registration c \
                         WHERE c.workspace_id=$1 AND c.agent_member_id=$2 AND c.status='confirmed') AS card, \
                (m.status='active' AND m.deleted_at IS NULL AND EXISTS ( \
                   SELECT 1 FROM member o JOIN workspace_membership wm \
                     ON wm.workspace_id=o.workspace_id AND wm.member_id=o.id \
                    WHERE o.workspace_id=$1 AND o.id=a.owner_human_id AND o.kind='human' \
                      AND o.status='active' AND o.deleted_at IS NULL AND wm.role<>'guest')) AS active, \
                t.enabled_since IS NOT NULL AS enabled \
           FROM agent a JOIN member m ON m.workspace_id=a.workspace_id AND m.id=a.member_id \
           LEFT JOIN agent_teammate_call t ON t.workspace_id=a.workspace_id \
             AND t.agent_member_id=a.member_id AND t.owner_member_id=a.owner_human_id \
          WHERE a.workspace_id=$1 AND a.member_id=$2 AND a.classification='personal' \
            AND a.classification_status='classified' AND a.personal_external_owner_id IS NULL \
            AND a.connector_owner_human_id IS NULL",
    )
    .bind(ws)
    .bind(agent)
    .fetch_optional(&mut *conn)
    .await? else {
        return Ok(None);
    };
    let place = resolve_execution_place(
        row.try_get("personal_agent")?,
        row.try_get("mode")?,
        row.try_get("base_url")?,
        false, // Both same-server and shared runner are server places.
        row.try_get("hosted")?,
        row.try_get("card")?,
    );
    if !runs_on_server(place) {
        return Ok(None);
    }
    Ok(Some(Target {
        owner: row.try_get("owner_human_id")?,
        active: row.try_get("active")?,
        owner_pays: row.try_get::<bool, _>("uses_owner_key")?
            || row.try_get::<bool, _>("subscription")?,
        enabled: row.try_get("enabled")?,
    }))
}

#[derive(Debug)]
pub struct Setting {
    pub enabled: bool,
    pub owner_pays: bool,
    pub changed: bool,
}

// Filter ownership and active non-guest eligibility before acquiring row locks
// so a non-owner PUT cannot contend on FOR UPDATE OF a.
const SETTING_LOCK_SQL: &str = "SELECT 1 FROM agent a \
    JOIN member m ON m.workspace_id=a.workspace_id AND m.id=a.member_id \
    JOIN member o ON o.workspace_id=a.workspace_id AND o.id=a.owner_human_id \
    JOIN workspace_membership wm ON wm.workspace_id=o.workspace_id AND wm.member_id=o.id \
   WHERE a.workspace_id=$1 AND a.member_id=$2 AND a.owner_human_id=$3 \
     AND a.classification='personal' AND a.classification_status='classified' \
     AND a.personal_external_owner_id IS NULL AND a.connector_owner_human_id IS NULL \
     AND m.status='active' AND m.deleted_at IS NULL \
     AND o.kind='human' AND o.status='active' AND o.deleted_at IS NULL \
     AND wm.role<>'guest' \
   FOR UPDATE OF a FOR SHARE OF o,wm";

/// The target row serializes even two first PUTs. Read the setting in the
/// next statement so a waiter observes the preceding writer's commit.
pub async fn setting_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    agent: Uuid,
    actor: Uuid,
    requested: Option<bool>,
) -> Result<Option<Setting>, DbError> {
    if requested.is_some() {
        let locked = sqlx::query(SETTING_LOCK_SQL)
            .bind(ws)
            .bind(agent)
            .bind(actor)
            .fetch_optional(&mut *conn)
            .await?;
        if locked.is_none() {
            return Ok(None);
        }
    }
    let Some(target) = target(conn, ws, agent).await? else {
        return Ok(None);
    };
    let Some(setting) = target.setting_for(actor, requested) else {
        return Ok(None);
    };
    if setting.changed {
        sqlx::query(
            "INSERT INTO agent_teammate_call (workspace_id, agent_member_id, owner_member_id, enabled_since) \
             VALUES ($1,$2,$3,CASE WHEN $4 THEN clock_timestamp() END) \
             ON CONFLICT (workspace_id, agent_member_id) DO UPDATE \
             SET owner_member_id=EXCLUDED.owner_member_id, enabled_since=EXCLUDED.enabled_since",
        )
        .bind(ws)
        .bind(agent)
        .bind(actor)
        .bind(setting.enabled)
        .execute(&mut *conn)
        .await?;
    }
    Ok(Some(setting))
}

async fn member_in_workspace_now_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM member m \
                          JOIN workspace_membership wm \
                            ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
                         WHERE m.workspace_id = $1 AND m.id = $2 \
                           AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL \
                           AND wm.role <> 'guest')",
    )
    .bind(ws)
    .bind(member_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)
}

async fn decide(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Option<Uuid>,
    target: Target,
    caller: Option<Uuid>,
) -> Result<Call, DbError> {
    let Some(caller) = caller else {
        return Ok(Call::Closed);
    };
    let reads_room = match channel {
        Some(channel_id) => member_reads_channel_now_in_tx(conn, ws, channel_id, caller).await?,
        None => member_in_workspace_now_in_tx(conn, ws, caller).await?,
    };
    Ok(target.permission(caller, reads_room))
}

async fn call_with_room_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Option<Uuid>,
    agent: Uuid,
    entry: Entry,
    actor: Uuid,
) -> Result<Call, DbError> {
    // Hold the agent through enqueue. A concurrent disable either sees
    // this run at cleanup or commits before the following fresh read.
    if sqlx::query(
        "SELECT 1 FROM agent WHERE workspace_id=$1 AND member_id=$2 \
          AND classification='personal' AND classification_status='classified' FOR SHARE",
    )
    .bind(ws)
    .bind(agent)
    .fetch_optional(&mut *conn)
    .await?
    .is_none()
    {
        return Ok(Call::Other);
    }
    let Some(target) = target(conn, ws, agent).await? else {
        return Ok(Call::Other);
    };
    // An agent's own principal is never a teammate. Delegation requires
    // the human attached by the server to a parent run in the same room.
    let caller = match entry {
        Entry::Delegation => {
            let Some(channel_id) = channel else {
                return Ok(Call::Closed);
            };
            sqlx::query_scalar(
                "SELECT on_behalf_of_member_id FROM agent_run \
                  WHERE workspace_id=$1 AND channel_id=$2 AND id=$3",
            )
            .bind(ws)
            .bind(channel_id)
            .bind(actor)
            .fetch_optional(&mut *conn)
            .await?
            .flatten()
        }
        _ => Some(actor),
    };
    decide(conn, ws, channel, target, caller).await
}

pub async fn call_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Uuid,
    agent: Uuid,
    entry: Entry,
    actor: Uuid,
) -> Result<Call, DbError> {
    call_with_room_in_tx(conn, ws, Some(channel), agent, entry, actor).await
}

/// Judge whether `actor` may invite `agent` into a DM — an existing DM when
/// `channel` is `Some`, or a group DM before room creation when `channel` is
/// `None`. Shares [`call_in_tx`]'s target lock, eligibility and permission check.
pub async fn dm_admission_call_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    channel: Option<Uuid>,
    agent: Uuid,
    actor: Uuid,
) -> Result<Call, DbError> {
    call_with_room_in_tx(conn, ws, channel, agent, Entry::DirectMessage, actor).await
}

// Thread wakes and work runs deliberately have no on_behalf_of_member_id.
// Recover only the caller for this permission, never grant delegated authority.
// The third field of RunTrigger::Work's server-built key is the authenticated
// actor. Neither the input object nor the job's proposed author is evidence.
const RUN_CALLER: &str =
    "CASE WHEN r.parent_run_id IS NOT NULL THEN r.on_behalf_of_member_id::text \
    WHEN (r.idempotency_key LIKE 'mention:%' OR r.idempotency_key LIKE 'thread_reply:%') \
         AND m.sent_via IS DISTINCT FROM 'server_template' THEN m.author_member_id::text \
    WHEN r.idempotency_key LIKE 'work:%' THEN lower(split_part(r.idempotency_key, ':', 3)) END";

/// The queued sample must belong to the current enabled interval, even
/// after an off/on cycle. An owner's request never depends on that interval.
pub async fn queued_call_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    agent: Uuid,
    run: Option<Uuid>,
) -> Result<Call, DbError> {
    let Some(mut target) = target(conn, ws, agent).await? else {
        return Ok(Call::Other);
    };
    let row = sqlx::query(&format!(
        "SELECT r.channel_id, {RUN_CALLER} AS caller, \
                COALESCE(r.created_at >= t.enabled_since,false) AS current_grant \
           FROM agent_run r LEFT JOIN message m ON m.workspace_id=r.workspace_id \
             AND m.channel_id=r.channel_id AND m.id=r.trigger_message_id \
           LEFT JOIN agent_teammate_call t ON t.workspace_id=r.workspace_id \
             AND t.agent_member_id=r.agent_member_id AND t.owner_member_id=$4 \
          WHERE r.workspace_id=$1 AND r.agent_member_id=$2 AND r.id=$3 \
            AND EXISTS (SELECT 1 FROM membership ms WHERE ms.workspace_id=r.workspace_id \
              AND ms.channel_id=r.channel_id AND ms.member_id=r.agent_member_id AND ms.left_at IS NULL)"
    ))
    .bind(ws)
    .bind(agent)
    .bind(run)
    .bind(target.owner)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(Call::Closed);
    };
    let caller = row
        .try_get::<Option<&str>, _>("caller")?
        .and_then(|s| Uuid::parse_str(s).ok());
    target.enabled &= row.try_get::<bool, _>("current_grant")?;
    decide(conn, ws, Some(row.try_get("channel_id")?), target, caller).await
}

/// Lock pending calls before the route retires their jobs and approvals.
pub async fn pending_teammate_runs_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    agent: Uuid,
    owner: Uuid,
) -> Result<Vec<(Uuid, Uuid)>, DbError> {
    Ok(sqlx::query_as(&format!(
        "SELECT r.id, r.channel_id FROM agent_run r \
           LEFT JOIN message m ON m.workspace_id=r.workspace_id AND m.channel_id=r.channel_id \
             AND m.id=r.trigger_message_id \
          WHERE r.workspace_id=$1 AND r.agent_member_id=$2 \
            AND r.status IN ('queued','paused','awaiting_approval') \
            AND (r.parent_run_id IS NOT NULL OR r.idempotency_key LIKE 'mention:%' \
                 OR r.idempotency_key LIKE 'thread_reply:%' OR r.idempotency_key LIKE 'work:%') \
            AND ({RUN_CALLER}) IS DISTINCT FROM $3::uuid::text \
          ORDER BY r.id FOR UPDATE OF r"
    ))
    .bind(ws)
    .bind(agent)
    .bind(owner)
    .fetch_all(&mut *conn)
    .await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_owner_can_read_or_change_a_setting() {
        let mut target = Target {
            owner: Uuid::from_u128(1),
            active: true,
            owner_pays: true,
            enabled: false,
        };
        let other = Uuid::from_u128(2);
        for requested in [None, Some(true), Some(false)] {
            assert!(target.setting_for(other, requested).is_none());
            let setting = target.setting_for(target.owner, requested).unwrap();
            assert_eq!(setting.changed, requested == Some(true));
            assert!(setting.owner_pays);
        }
        target.active = false;
        assert!(target.setting_for(target.owner, Some(true)).is_none());
    }

    #[test]
    fn opening_calls_keeps_the_room_and_active_owner_checks() {
        let mut target = Target {
            owner: Uuid::from_u128(1),
            active: true,
            owner_pays: false,
            enabled: false,
        };
        let teammate = Uuid::from_u128(2);
        assert!(target.permission(target.owner, true).allowed());
        assert_eq!(target.permission(teammate, true), Call::Closed);
        target.enabled = true;
        assert!(target.permission(teammate, true).allowed());
        assert_eq!(target.permission(teammate, false), Call::Closed);
        assert_eq!(target.permission(target.owner, false), Call::Closed);
        assert!(
            !target
                .setting_for(target.owner, Some(true))
                .unwrap()
                .changed
        );
        target.active = false;
        assert_eq!(target.permission(teammate, true), Call::Closed);
    }

    #[test]
    fn put_lock_query_filters_owner_and_eligibility_before_for_update() {
        assert!(SETTING_LOCK_SQL.contains("a.owner_human_id=$3"));
        assert!(SETTING_LOCK_SQL.contains("a.classification='personal'"));
        assert!(SETTING_LOCK_SQL.contains("a.classification_status='classified'"));
        assert!(SETTING_LOCK_SQL.contains("wm.role<>'guest'"));
        assert!(SETTING_LOCK_SQL.contains("FOR UPDATE OF a FOR SHARE OF o,wm"));
    }
}
