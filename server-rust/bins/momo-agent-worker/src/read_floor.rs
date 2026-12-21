//! ADR-0229 D3 · 검증 표 「접근 회수·기록」 (#7023 · #7437): the conversation a managed turn
//! hands its model is held to the agent's stored channel read tier **as it stands when the turn
//! runs**, and the tier is re-checked right before publishing the reply so a downgrade or
//! revocation that landed mid-turn withholds an answer built from wider context.
//!
//! The job was queued with a snapshot of the channel's recent messages (`recent_messages`) on a
//! first turn, or re-read live by `AgentWorker::hydrate_resume_context` (`src/lib.rs`) on an
//! approval resume. A tier narrowed or revoked before the turn runs must close the wide read too,
//! so the filter runs here, just before the turn reads the window — the same judgment the REST
//! gateway applies at hand-out (`agent_gateway.rs`) and the Agent Port applies to its pages:
//!
//! * the floor comes from [`momo_agent::worker_read_floor`] fed by
//!   `public.agent_channel_read_floor_for_worker` (the worker role holds no privilege on the table);
//! * the kept ids come from [`momo_messaging::message_ids_within_floor_in_tx`];
//! * the job's own trigger message always stays (it is the request being answered);
//! * an entry without a readable id is dropped once a floor applies;
//! * the workspace's team helper (the team AI) keeps the room it answers in — D3's helper exception;
//! * a DM, or a seat with no stored tier while the access layer is off, is untouched.

use chrono::{DateTime, Utc};
use momo_agent::AgentPortReadFloor;
use momo_db::sqlx;
use momo_db::{with_tenant_tx, DbError, PgConnection, PgPool};
use momo_messaging::ChannelPageReadFloor;
use uuid::Uuid;

use crate::payload::AgentJobPayload;

/// Snapshot of the agent's read floor captured when the turn's context window was filtered
/// (#7437, ADR-0229 D1-5 · D3). Re-checked right before publishing a reply.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadFloorSnapshot {
    /// DM, team AI helper (D3 helper exception), or a static server notice not built from channel
    /// context.
    Exempt,
    /// Public or private channel seat whose effective floor and grant presence were recorded at
    /// context build.
    Checked {
        floor: Option<AgentPortReadFloor>,
        has_live: bool,
        has_revoked: bool,
    },
}

/// Read the agent's current channel read-floor snapshot inside an already tenant-scoped
/// transaction through the worker's definer function and [`momo_agent::worker_read_floor`].
pub async fn read_floor_snapshot_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    access_layer_enabled: bool,
) -> Result<ReadFloorSnapshot, DbError> {
    let helper =
        momo_messaging::team_ai_alias::read_team_ai_member_in_tx(conn, workspace_id).await?;
    if helper.member_id == Some(agent_member_id) {
        return Ok(ReadFloorSnapshot::Exempt);
    }
    seat_read_floor_snapshot_in_tx(
        conn,
        workspace_id,
        channel_id,
        agent_member_id,
        access_layer_enabled,
    )
    .await
}

/// Read the raw channel read-floor snapshot for `(channel_id, agent_member_id)` through
/// `public.agent_channel_read_floor_for_worker`, without the helper-window `Exempt` short-circuit
/// (#7788): used to detect approval revocation or tier narrowing on channels read by helper tools
/// between read time and reply publish time.
pub async fn seat_read_floor_snapshot_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    access_layer_enabled: bool,
) -> Result<ReadFloorSnapshot, DbError> {
    let tiered: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM channel \
          WHERE workspace_id = $1 AND id = $2 AND kind IN ('public', 'private'))",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_one(&mut *conn)
    .await?;
    if !tiered {
        return Ok(ReadFloorSnapshot::Exempt);
    }
    let (live_tier, live_approved_at, has_revoked): (Option<String>, Option<DateTime<Utc>>, bool) =
        sqlx::query_as(
            "SELECT live_tier, live_approved_at, has_revoked \
               FROM public.agent_channel_read_floor_for_worker($1, $2, $3)",
        )
        .bind(workspace_id)
        .bind(channel_id)
        .bind(agent_member_id)
        .fetch_one(&mut *conn)
        .await?;
    let has_live = live_tier.is_some();
    let floor = momo_agent::worker_read_floor(
        live_tier.as_deref(),
        live_approved_at,
        has_revoked,
        access_layer_enabled,
    );
    Ok(ReadFloorSnapshot::Checked {
        floor,
        has_live,
        has_revoked,
    })
}

/// Has the seat's channel read grant narrowed or been revoked since `before` was recorded?
/// Compares two [`ReadFloorSnapshot`]s produced by [`momo_agent::worker_read_floor`].
pub fn floor_narrowed(before: ReadFloorSnapshot, after: ReadFloorSnapshot) -> bool {
    let (
        ReadFloorSnapshot::Checked {
            floor: before_floor,
            has_live: before_live,
            has_revoked: before_revoked,
        },
        ReadFloorSnapshot::Checked {
            floor: after_floor,
            has_live: after_live,
            has_revoked: after_revoked,
        },
    ) = (before, after)
    else {
        return false;
    };
    if (after_revoked && !before_revoked) || (before_live && !after_live) {
        return true;
    }
    match (before_floor, after_floor) {
        (None, Some(_)) => true,
        (
            Some(AgentPortReadFloor::MentionThreadsOrSince(_)),
            Some(AgentPortReadFloor::MentionThreads),
        ) => true,
        (
            Some(AgentPortReadFloor::MentionThreadsOrSince(before_at)),
            Some(AgentPortReadFloor::MentionThreadsOrSince(after_at)),
        ) => after_at > before_at,
        _ => false,
    }
}

/// Pre-publish re-check (ADR-0229 D1-5 · 위협 표 「회수 · 보관 뒤에도 읽기 · 전달 · 게시가
/// 이어짐」, #7437): returns `true` when the seat's tier was downgraded or revoked after
/// `initial` was captured at context build.
pub async fn is_read_floor_narrowed_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    access_layer_enabled: bool,
    initial: ReadFloorSnapshot,
) -> Result<bool, DbError> {
    if matches!(initial, ReadFloorSnapshot::Exempt) {
        return Ok(false);
    }
    let current = read_floor_snapshot_in_tx(
        conn,
        workspace_id,
        channel_id,
        agent_member_id,
        access_layer_enabled,
    )
    .await?;
    Ok(floor_narrowed(initial, current))
}

/// Hold `payload.recent_messages` to the agent's read floor in the job's channel and return the
/// captured [`ReadFloorSnapshot`] for the pre-publish re-check. An error leaves the payload
/// untouched and must not be run past: the caller retries the job instead.
pub async fn hold_recent_messages_to_read_floor(
    pool: &PgPool,
    workspace_id: Uuid,
    payload: &mut AgentJobPayload,
    access_layer_enabled: bool,
) -> Result<ReadFloorSnapshot, DbError> {
    let agent_member_id = payload.agent_member_id;
    let channel_id = payload.channel_id;
    let run_id = payload.run_id;
    let payload_is_signal = payload.is_signal();
    let ids: Vec<Uuid> = payload
        .recent_messages
        .iter()
        .filter_map(|message| message.message_id)
        .collect();
    let (snapshot, readable, is_signal) = with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            let snapshot = read_floor_snapshot_in_tx(
                conn,
                workspace_id,
                channel_id,
                agent_member_id,
                access_layer_enabled,
            )
            .await?;
            // ADR-0235 D8 · ADR-0229 R84 (#7755): signal runs narrow `payload.recent_messages`
            // strictly to the signal's own thread regardless of read tier or access-layer switch
            // (and sync from `agent_run.input` so a payload omitting `wake_reason` cannot widen).
            let is_signal = payload_is_signal
                || match run_id {
                    Some(rid) => {
                        momo_agent::signal::is_signal_run_in_tx(conn, workspace_id, rid).await?
                    }
                    None => false,
                };
            if is_signal {
                let Some(rid) = run_id else {
                    return Ok((snapshot, Some(std::collections::HashSet::new()), true));
                };
                let Some(sig) = momo_agent::signal::load_signal_run_scope_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    rid,
                )
                .await?
                else {
                    return Ok((snapshot, Some(std::collections::HashSet::new()), true));
                };
                if ids.is_empty() {
                    return Ok((snapshot, Some(std::collections::HashSet::new()), true));
                }
                let in_thread = momo_messaging::message_ids_in_thread_in_tx(
                    conn,
                    sig.channel_id,
                    sig.thread_root_id,
                    &ids,
                )
                .await?;
                return Ok((snapshot, Some(in_thread), true));
            }
            let ReadFloorSnapshot::Checked {
                floor: Some(floor), ..
            } = snapshot
            else {
                return Ok((snapshot, None, false));
            };
            if ids.is_empty() {
                return Ok((snapshot, Some(std::collections::HashSet::new()), false));
            }
            let floor = match floor {
                AgentPortReadFloor::MentionThreads => {
                    ChannelPageReadFloor::MentionThreads { agent_member_id }
                }
                AgentPortReadFloor::MentionThreadsOrSince(approved_at) => {
                    ChannelPageReadFloor::MentionThreadsOrSince {
                        agent_member_id,
                        approved_at,
                    }
                }
            };
            let readable =
                momo_messaging::message_ids_within_floor_in_tx(conn, channel_id, &ids, floor)
                    .await?;
            Ok((snapshot, Some(readable), false))
        })
    })
    .await?;
    if is_signal && !payload.is_signal() {
        payload.wake_reason = Some(momo_agent::SIGNAL_WAKE_REASON.to_string());
    }
    if let Some(readable) = readable {
        let trigger = if is_signal {
            None
        } else {
            payload.trigger_message_id
        };
        payload.recent_messages.retain(|message| {
            message
                .message_id
                .is_some_and(|id| readable.contains(&id) || trigger == Some(id))
        });
    }
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;

    fn ts(ms: i64) -> DateTime<Utc> {
        DateTime::from_timestamp_millis(ms).expect("timestamp")
    }

    #[test]
    fn floor_narrowed_catches_downgrades_and_revocations_while_allowing_unchanged_or_wider() {
        let t1 = ts(1_796_000_000_000);
        let t2 = t1 + Duration::seconds(60);

        let tier3 = ReadFloorSnapshot::Checked {
            floor: None,
            has_live: true,
            has_revoked: false,
        };
        let tier2 = ReadFloorSnapshot::Checked {
            floor: Some(AgentPortReadFloor::MentionThreadsOrSince(t1)),
            has_live: true,
            has_revoked: false,
        };
        let tier2_later = ReadFloorSnapshot::Checked {
            floor: Some(AgentPortReadFloor::MentionThreadsOrSince(t2)),
            has_live: true,
            has_revoked: false,
        };
        let tier1 = ReadFloorSnapshot::Checked {
            floor: Some(AgentPortReadFloor::MentionThreads),
            has_live: true,
            has_revoked: false,
        };
        let revoked = ReadFloorSnapshot::Checked {
            floor: Some(AgentPortReadFloor::MentionThreads),
            has_live: false,
            has_revoked: true,
        };

        // Unchanged states pass (positive control).
        assert!(!floor_narrowed(tier3, tier3));
        assert!(!floor_narrowed(tier2, tier2));
        assert!(!floor_narrowed(tier1, tier1));
        assert!(!floor_narrowed(ReadFloorSnapshot::Exempt, revoked));

        // Widening passes.
        assert!(!floor_narrowed(tier1, tier2));
        assert!(!floor_narrowed(tier2, tier3));

        // Narrowing and revocations fail closed.
        assert!(floor_narrowed(tier3, tier2), "③ → ② must block publish");
        assert!(floor_narrowed(tier3, tier1), "③ → ① must block publish");
        assert!(
            floor_narrowed(tier3, revoked),
            "③ → revoked must block publish"
        );
        assert!(floor_narrowed(tier2, tier1), "② → ① must block publish");
        assert!(
            floor_narrowed(tier2, revoked),
            "② → revoked must block publish"
        );
        assert!(
            floor_narrowed(tier2, tier2_later),
            "later approval timestamp narrows ② and must block publish"
        );
        assert!(
            floor_narrowed(tier1, revoked),
            "① → revoked must block publish"
        );
    }
}
