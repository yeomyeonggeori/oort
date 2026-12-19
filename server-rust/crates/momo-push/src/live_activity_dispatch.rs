//! ADR-0204 LA3. Only a purpose-bound registration can supply the token for this hop.
//! The caller owns permission checks, status reduction and scheduling (LA-E3).

use momo_db::DbError;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::live_activity::{
    expected_live_activity_topic, LiveActivityContentState, LiveActivityStatus,
};

pub(crate) fn stale_date(timestamp: i64, confirmed: i64) -> i64 {
    timestamp.max(confirmed + 300)
}

/// One delivery, deliberately neither Debug, Clone nor Deserialize. No raw-token constructor.
pub struct LiveActivityTarget {
    id: Uuid,
    token: String,
    environment: String,
    topic: String,
    state: LiveActivityContentState,
    ended_at: Option<i64>,
    pub(crate) recheck: bool,
    // Freeze the exact value also written to the registration at settlement.
    pub(crate) dispatch_timestamp: Option<i64>,
}

impl LiveActivityTarget {
    /// Call in the revalidated momo_app tenant transaction, before a terminal token scrub.
    /// An expired registration can only be dismissed without content. The purpose ledger
    /// covers other tenants without requiring a cross-tenant lookup or bypass role.
    /// Pass the terminal instant (Unix seconds) only for a normal run end, so a
    /// delayed send cannot restart the five-minute dismissal window.
    pub async fn load_in_tx(
        conn: &mut PgConnection,
        workspace: Uuid,
        registration: Uuid,
        run: Uuid,
        state: LiveActivityContentState,
        ended_at: Option<i64>,
    ) -> Result<Option<Self>, DbError> {
        let empty = state.status == LiveActivityStatus::Ended;
        let row = sqlx::query_as::<_, (String, String, String)>(
            "SELECT la.activity_push_token, la.apns_env::text, la.apns_topic
               FROM live_activity_registration la
               JOIN apns_token_purpose p
                 ON p.workspace_id = la.workspace_id AND p.apns_env = la.apns_env
                AND p.token_hash = la.token_hash AND p.purpose = 'live_activity'
               JOIN device d ON d.workspace_id = la.workspace_id AND d.id = la.device_id
                AND d.member_id = la.member_id AND d.platform = 'ios'
              WHERE la.workspace_id = $1 AND la.id = $2 AND la.run_id = $3
                AND la.ended_at IS NULL AND la.activity_push_token IS NOT NULL
                AND la.token_hash = sha256(convert_to(la.activity_push_token, 'UTF8'))
                AND ($4 OR (la.expires_at > clock_timestamp()
                     AND floor(extract(epoch FROM la.selected_at))::bigint = $5))
                AND NOT EXISTS (SELECT 1 FROM push_token t
                                 WHERE t.workspace_id = la.workspace_id
                                   AND t.apns_token = la.activity_push_token)
              FOR UPDATE OF la",
        )
        .bind(workspace)
        .bind(registration)
        .bind(run)
        .bind(empty)
        .bind(state.selected_at)
        .fetch_optional(conn)
        .await?;
        Ok(row.map(|(token, environment, topic)| Self {
            id: registration,
            token,
            environment,
            topic,
            state,
            ended_at,
            recheck: false,
            dispatch_timestamp: None,
        }))
    }

    /// E1 closes and clears the active binding atomically. A short-lived dismissal
    /// capability can only build the fixed empty end, never a progress update.
    pub(crate) async fn dismissal_in_tx(
        conn: &mut PgConnection,
        workspace: Uuid,
        registration: Uuid,
    ) -> Result<Option<Self>, DbError> {
        let row = sqlx::query_as::<_, (String, String, String)>(
            "SELECT la.pending_end_token, la.apns_env::text, la.apns_topic
               FROM live_activity_registration la
               JOIN apns_token_purpose p ON p.workspace_id = la.workspace_id
                AND p.apns_env = la.apns_env AND p.purpose = 'live_activity'
                AND p.token_hash = sha256(convert_to(la.pending_end_token, 'UTF8'))
              WHERE la.workspace_id = $1 AND la.id = $2
                AND la.ended_at > clock_timestamp() - interval '5 minutes'
                AND la.activity_push_token IS NULL AND la.token_hash IS NULL
                AND la.end_reason IN ('session_ended','permission_revoked','device_revoked',
                                      'replaced','stopped_by_user','ttl_expired')
                AND NOT EXISTS (SELECT 1 FROM push_token t WHERE t.workspace_id = $1
                                  AND t.apns_token = la.pending_end_token)
                AND NOT EXISTS (SELECT 1 FROM live_activity_registration other
                                 WHERE other.workspace_id = $1 AND other.ended_at IS NULL
                                   AND other.apns_env = la.apns_env AND other.token_hash = p.token_hash)
              FOR UPDATE OF la",
        ).bind(workspace).bind(registration).fetch_optional(conn).await?;
        Ok(row.map(|(token, environment, topic)| Self {
            id: registration,
            token,
            environment,
            topic,
            state: crate::ended_live_activity_content_state(),
            ended_at: None,
            recheck: false,
            dispatch_timestamp: None,
        }))
    }

    pub fn approval_recheck(&self) -> bool {
        self.recheck && self.state.status == LiveActivityStatus::AwaitingApproval
    }

    /// Serialize once. The notifier signs these exact bytes at dispatch time.
    pub fn into_body(
        self,
        server_id: &str,
        environment: &str,
        bundle: &str,
        timestamp: i64,
    ) -> Option<Vec<u8>> {
        use LiveActivityStatus::{AwaitingApproval, Delayed, Ended};
        let timestamp = self.dispatch_timestamp.unwrap_or(timestamp);
        let state = self.state;
        if server_id.is_empty()
            || !matches!(environment, "sandbox" | "production")
            || self.environment != environment
            || bundle.is_empty()
            || self.topic != expected_live_activity_topic(bundle)
            || !(16..=512).contains(&self.token.len())
            || !self.token.bytes().all(|b| b.is_ascii_hexdigit())
            || !(1..=253_402_300_799).contains(&timestamp)
        {
            return None;
        }
        if state.status == Ended {
            if state.selected_at != 0 || state.last_confirmed_at != 0 {
                return None;
            }
        } else if state.selected_at <= 0
            || state.selected_at > state.last_confirmed_at
            || state.last_confirmed_at > timestamp
        {
            return None;
        }

        let end = state.status.is_terminal();
        let (date_key, date) = match (state.status, self.ended_at) {
            (Ended, None) => ("dismissal_date", timestamp),
            (_, Some(at))
                if end
                    && state.status != Ended
                    && (state.selected_at..=timestamp).contains(&at) =>
            {
                ("dismissal_date", timestamp.max(at + 300))
            }
            (Delayed, None) => ("stale_date", timestamp),
            (_, None) if !end => ("stale_date", stale_date(timestamp, state.last_confirmed_at)),
            _ => return None,
        };
        let body = json!({
            "schema": "momo.push.live_activity.v1",
            "server_id": server_id,
            "apns_token": self.token,
            "apns_env": self.environment,
            "apns_topic": self.topic,
            "collapse_id": format!("la:{}", self.id),
            "priority": if end || (state.status == AwaitingApproval && !self.recheck) { 10 } else { 5 },
            "event": if end { "end" } else { "update" },
            "timestamp": timestamp,
            (date_key): date,
            "content_state": state,
        });
        serde_json::to_vec(&body).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ended_live_activity_content_state, DEFAULT_IOS_BUNDLE_ID};
    use serde_json::Value;

    fn target(status: LiveActivityStatus) -> LiveActivityTarget {
        LiveActivityTarget {
            id: Uuid::parse_str("019b2c10-4b2a-7c10-8a11-000000000001").unwrap(),
            token: "0".repeat(64),
            environment: "production".into(),
            topic: "app.momo.ios.push-type.liveactivity".into(),
            ended_at: None,
            recheck: false,
            dispatch_timestamp: None,
            state: LiveActivityContentState {
                status,
                selected_at: 1797340800,
                last_confirmed_at: 1797340920,
            },
        }
    }

    #[test]
    fn activity_dispatch_matches_shared_examples_and_closes_delayed_and_claimed() {
        use LiveActivityStatus::*;
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../bins/momo-push-relay/tests/fixtures/live_activity.json"
        ))
        .unwrap();
        for (i, status) in [Running, AwaitingApproval, Succeeded, Ended]
            .into_iter()
            .enumerate()
        {
            let aps = &fixture["payloads"][i]["aps"];
            let now = aps["timestamp"].as_i64().unwrap();
            let mut delivery = target(status);
            delivery.state.last_confirmed_at = now;
            delivery.ended_at = (status == Succeeded).then_some(now);
            if status == Ended {
                delivery.state = ended_live_activity_content_state();
            }
            let bytes = delivery
                .into_body("srv-01", "production", DEFAULT_IOS_BUNDLE_ID, now)
                .unwrap();
            let mut expected = fixture["request"].clone();
            let (key, date) = if i < 2 {
                ("stale_date", "stale-date")
            } else {
                expected.as_object_mut().unwrap().remove("stale_date");
                ("dismissal_date", "dismissal-date")
            };
            expected["event"] = aps["event"].clone();
            expected["content_state"] = aps["content-state"].clone();
            expected["timestamp"] = aps["timestamp"].clone();
            expected[key] = aps[date].clone();
            expected["priority"] = json!(if i == 0 { 5 } else { 10 });
            assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), expected);
        }
        for (status, code, stale) in [
            (Delayed, "delayed", 1797340950),
            (Claimed, "claimed", 1797341220),
        ] {
            let bytes = target(status)
                .into_body("srv-01", "production", DEFAULT_IOS_BUNDLE_ID, 1797340950)
                .unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["content_state"]["status"], code);
            assert_eq!(body["content_state"]["last_confirmed_at"], 1797340920);
            assert_eq!(body["stale_date"], stale);
            assert_eq!(body["priority"], 5);
        }
    }

    #[test]
    fn live_activity_heartbeat_keeps_the_status_and_end_wins_the_same_second() {
        let now = 1_797_341_040;
        let encode = |delivery: LiveActivityTarget| -> Value {
            serde_json::from_slice(
                &delivery
                    .into_body("srv-01", "production", DEFAULT_IOS_BUNDLE_ID, now)
                    .unwrap(),
            )
            .unwrap()
        };
        let mut heartbeat = target(LiveActivityStatus::AwaitingApproval);
        heartbeat.state.last_confirmed_at = now;
        heartbeat.recheck = true;
        assert!(heartbeat.approval_recheck());
        let body = encode(heartbeat);
        assert_eq!(body["priority"], 5);
        assert_eq!(body["content_state"]["status"], "awaiting_approval");
        assert_eq!(body["stale_date"], now + 300);
        let mut end = target(LiveActivityStatus::Succeeded);
        end.dispatch_timestamp = Some(now + 1);
        end.ended_at = Some(now);
        let body = encode(end);
        assert_eq!(body["event"], "end");
        assert_eq!(body["priority"], 10);
        assert_eq!(body["timestamp"], now + 1);
        assert_eq!(body["dismissal_date"], now + 300);
    }

    #[test]
    fn late_normal_end_does_not_extend_the_dismissal_window() {
        for (sent, expected) in [(1797341560, 1797341800), (1797341900, 1797341900)] {
            let mut delivery = target(LiveActivityStatus::Succeeded);
            delivery.ended_at = Some(1797341500);
            delivery.state.last_confirmed_at = sent;
            let bytes = delivery
                .into_body("srv-01", "production", DEFAULT_IOS_BUNDLE_ID, sent)
                .unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["timestamp"], sent);
            assert_eq!(body["dismissal_date"], expected);
        }
    }

    #[test]
    fn activity_dispatch_refuses_mismatched_destinations_and_nonempty_immediate_end() {
        use LiveActivityStatus::*;
        for (status, env, bundle) in [
            (Running, "sandbox", DEFAULT_IOS_BUNDLE_ID),
            (Running, "production", "another.ios"),
            (Ended, "production", DEFAULT_IOS_BUNDLE_ID),
            (Succeeded, "production", DEFAULT_IOS_BUNDLE_ID),
        ] {
            assert!(target(status)
                .into_body("srv-01", env, bundle, 1797340920)
                .is_none());
        }
    }
}
