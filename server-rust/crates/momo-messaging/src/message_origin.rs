//! Server-derived message origin for agent read surfaces (ADR-0162 addendum, #6710).
//!
//! Agents reading conversations (`oort_conversation_read`, `oort_job_start`, `oort_jobs_claim`)
//! and their hosted inbox (`oort_inbox_read`) need to tell human messages, agent messages, and
//! externally ingested service messages (incoming webhooks, GitHub App repository notifications)
//! apart so external text can be treated strictly as untrusted data.
//!
//! ## Single rule — server-stored identity facts only
//!
//! Classification follows the same stored-relation discipline as ADR-0170 (#5872):
//!
//! 1. `(workspace_id, author_member_id)` in `webhook_installation` → `service`, `external: true`,
//!    `ingressKind: "webhook"`, `sourceName: webhook_installation.label` (admin-set, never from the
//!    webhook body or caller props; `webhook_secret_key` is never touched).
//! 2. `(workspace_id, author_member_id)` in `github_workspace_author` → `service`, `external: true`,
//!    `ingressKind: "github"`, `sourceName: validated(message.props->>'github_repository')` (written
//!    only by the signature-verified GitHub App receiver; `props` is never read for any other
//!    author).
//! 3. `member.kind = 'human'` → `human`, `external: false`.
//! 4. `member.kind = 'agent'` → `agent`, `external: false`.
//! 5. Any unreadable/unknown author (unreachable under FK) fails closed to `service`,
//!    `external: true` — never promoted to `human`.
//!
//! `message.body`, client-supplied `props` (`source: "external_webhook"`, `webhook_label`,
//! `origin`, …), and tool arguments never feed into [`MessageOrigin`].

use std::collections::BTreeMap;

use momo_db::DbError;
use serde::Serialize;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// Maximum Unicode scalar values for a webhook installation label (`webhook_installation_label_ck`).
pub const MAX_WEBHOOK_LABEL_CHARS: usize = 80;

/// Closed author category of a message, derived solely from server-stored relations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageAuthorKind {
    Human,
    Agent,
    Service,
}

impl MessageAuthorKind {
    pub fn as_wire_label(self) -> &'static str {
        match self {
            MessageAuthorKind::Human => "human",
            MessageAuthorKind::Agent => "agent",
            MessageAuthorKind::Service => "service",
        }
    }
}

/// Closed external ingress kind for messages that entered oort from an external service.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ExternalIngressKind {
    Webhook,
    Github,
}

impl ExternalIngressKind {
    pub fn as_wire_label(self) -> &'static str {
        match self {
            ExternalIngressKind::Webhook => "webhook",
            ExternalIngressKind::Github => "github",
        }
    }
}

/// Server-computed origin attached to each message on agent read surfaces.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageOrigin {
    pub author_kind: MessageAuthorKind,
    pub external: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ingress_kind: Option<ExternalIngressKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_name: Option<String>,
}

impl MessageOrigin {
    pub fn human() -> Self {
        MessageOrigin {
            author_kind: MessageAuthorKind::Human,
            external: false,
            ingress_kind: None,
            source_name: None,
        }
    }

    pub fn agent() -> Self {
        MessageOrigin {
            author_kind: MessageAuthorKind::Agent,
            external: false,
            ingress_kind: None,
            source_name: None,
        }
    }

    pub fn webhook(source_name: Option<String>) -> Self {
        MessageOrigin {
            author_kind: MessageAuthorKind::Service,
            external: true,
            ingress_kind: Some(ExternalIngressKind::Webhook),
            source_name,
        }
    }

    pub fn github(source_name: Option<String>) -> Self {
        MessageOrigin {
            author_kind: MessageAuthorKind::Service,
            external: true,
            ingress_kind: Some(ExternalIngressKind::Github),
            source_name,
        }
    }

    /// Fail-closed fallback when an author relation cannot be resolved: never treated as human.
    pub fn unknown_external() -> Self {
        MessageOrigin {
            author_kind: MessageAuthorKind::Service,
            external: true,
            ingress_kind: None,
            source_name: None,
        }
    }
}

/// Server-stored facts read for one message by [`list_message_origins_in_tx`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredMessageOriginFacts {
    pub member_kind: Option<String>,
    pub is_webhook_author: bool,
    pub webhook_label: Option<String>,
    pub is_github_author: bool,
    pub github_repository: Option<String>,
}

/// Validate a server-stored `webhook_installation.label` (1..=80 chars, no control characters).
pub fn normalized_webhook_label(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_WEBHOOK_LABEL_CHARS
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// Validate a server-stamped `owner/name` GitHub repository identifier.
///
/// Mirrors the server subscription validator (`routes/github_ingress.rs::is_repository_name`) and
/// the core GitHub notice validator (`packages/momo-core/src/features/github/model.ts`).
pub fn validated_github_repository(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let (owner, name) = trimmed.split_once('/')?;
    let owner_ok = (1..=39).contains(&owner.len())
        && owner
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
    let name_ok = (1..=100).contains(&name.len())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        && name != "."
        && name != "..";
    (owner_ok && name_ok).then(|| trimmed.to_string())
}

/// Turn server-stored identity/ingress facts into the closed [`MessageOrigin`] projection.
///
/// Precedence fails closed toward external service: if a member is bound to an external ingress
/// relation (`webhook_installation` or `github_workspace_author`), it is always marked
/// `service` + `external: true`. `github_repository` is only honored when `is_github_author` is
/// true, so no human, agent, or webhook can spoof a repository origin.
pub fn classify_message_origin(facts: &StoredMessageOriginFacts) -> MessageOrigin {
    if facts.is_webhook_author {
        let label = facts
            .webhook_label
            .as_deref()
            .and_then(normalized_webhook_label);
        return MessageOrigin::webhook(label);
    }
    if facts.is_github_author {
        let repo = facts
            .github_repository
            .as_deref()
            .and_then(validated_github_repository);
        return MessageOrigin::github(repo);
    }
    match facts.member_kind.as_deref() {
        Some("human") => MessageOrigin::human(),
        Some("agent") => MessageOrigin::agent(),
        _ => MessageOrigin::unknown_external(),
    }
}

/// The single SQL statement that loads origin facts for a batch of already-authorized message ids.
///
/// Public so contract tests can assert:
/// * `msg.body` is never selected;
/// * `msg.props` is only read inside `CASE WHEN gwa.author_member_id IS NOT NULL` (and only the
///   single `github_repository` key);
/// * `webhook_installation` and `github_workspace_author` are both joined with `workspace_id`;
/// * `webhook_secret_key` is never touched.
pub const MESSAGE_ORIGIN_SQL: &str = "\
SELECT msg.id, \
       mem.kind::text AS member_kind, \
       (wi.id IS NOT NULL) AS is_webhook_author, \
       wi.label AS webhook_label, \
       (gwa.author_member_id IS NOT NULL) AS is_github_author, \
       CASE WHEN gwa.author_member_id IS NOT NULL \
            THEN msg.props->>'github_repository' \
            ELSE NULL \
       END AS github_repository \
  FROM message msg \
  LEFT JOIN member mem \
    ON mem.workspace_id = msg.workspace_id \
   AND mem.id = msg.author_member_id \
  LEFT JOIN LATERAL ( \
    SELECT w.id, w.label \
      FROM webhook_installation w \
     WHERE w.workspace_id = msg.workspace_id \
       AND w.author_member_id = msg.author_member_id \
     ORDER BY w.created_at ASC, w.id ASC \
     LIMIT 1 \
  ) wi ON TRUE \
  LEFT JOIN github_workspace_author gwa \
    ON gwa.workspace_id = msg.workspace_id \
   AND gwa.author_member_id = msg.author_member_id \
 WHERE msg.workspace_id = $1 \
   AND msg.id = ANY($2)";

/// Resolve [`MessageOrigin`] for each readable message in `message_ids` inside the caller's
/// tenant transaction.
///
/// Callers must pass only message ids they have already authorized for the current agent
/// (`list_channel_page` under `gated_channel_page`, or visible message events from
/// `list_hosted_inbox_in_tx`). Because this reads `message` under the transaction's bound
/// `app.workspace_id` and `app.agent_member_id`, RLS policies (`ws_isolation`,
/// `dm_agent_read_boundary`) still apply to every row.
pub async fn list_message_origins_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_ids: &[Uuid],
) -> Result<BTreeMap<Uuid, MessageOrigin>, DbError> {
    let mut out = BTreeMap::new();
    if message_ids.is_empty() {
        return Ok(out);
    }
    let rows = sqlx::query(MESSAGE_ORIGIN_SQL)
        .bind(workspace_id)
        .bind(message_ids)
        .fetch_all(&mut *conn)
        .await?;
    for row in rows {
        let message_id: Uuid = row.try_get("id")?;
        let facts = StoredMessageOriginFacts {
            member_kind: row.try_get("member_kind")?,
            is_webhook_author: row.try_get("is_webhook_author")?,
            webhook_label: row.try_get("webhook_label")?,
            is_github_author: row.try_get("is_github_author")?,
            github_repository: row.try_get("github_repository")?,
        };
        out.insert(message_id, classify_message_origin(&facts));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn four_canonical_message_origins_are_pairwise_distinct_and_exact() {
        let human = classify_message_origin(&StoredMessageOriginFacts {
            member_kind: Some("human".into()),
            is_webhook_author: false,
            webhook_label: None,
            is_github_author: false,
            github_repository: None,
        });
        let agent = classify_message_origin(&StoredMessageOriginFacts {
            member_kind: Some("agent".into()),
            is_webhook_author: false,
            webhook_label: None,
            is_github_author: false,
            github_repository: None,
        });
        let webhook = classify_message_origin(&StoredMessageOriginFacts {
            member_kind: Some("agent".into()),
            is_webhook_author: true,
            webhook_label: Some("CI Alerts".into()),
            is_github_author: false,
            github_repository: None,
        });
        let github = classify_message_origin(&StoredMessageOriginFacts {
            member_kind: Some("agent".into()),
            is_webhook_author: false,
            webhook_label: None,
            is_github_author: true,
            github_repository: Some("yeomyeonggeori/oort".into()),
        });

        assert_eq!(
            serde_json::to_value(&human).unwrap(),
            json!({"authorKind": "human", "external": false})
        );
        assert_eq!(
            serde_json::to_value(&agent).unwrap(),
            json!({"authorKind": "agent", "external": false})
        );
        assert_eq!(
            serde_json::to_value(&webhook).unwrap(),
            json!({
                "authorKind": "service",
                "external": true,
                "ingressKind": "webhook",
                "sourceName": "CI Alerts"
            })
        );
        assert_eq!(
            serde_json::to_value(&github).unwrap(),
            json!({
                "authorKind": "service",
                "external": true,
                "ingressKind": "github",
                "sourceName": "yeomyeonggeori/oort"
            })
        );

        let all = [&human, &agent, &webhook, &github];
        for i in 0..all.len() {
            for j in (i + 1)..all.len() {
                assert_ne!(all[i], all[j], "origin {i} and {j} must be distinct");
            }
        }
    }

    #[test]
    fn non_github_or_non_webhook_authors_ignore_stray_ingress_strings() {
        // Even if a human or agent row somehow carried stray label/repository strings in facts,
        // without the server-owned `is_webhook_author` / `is_github_author` relation they stay
        // non-external human / agent with no ingressKind or sourceName.
        let human = classify_message_origin(&StoredMessageOriginFacts {
            member_kind: Some("human".into()),
            is_webhook_author: false,
            webhook_label: Some("Spoofed Webhook".into()),
            is_github_author: false,
            github_repository: Some("spoofed/repo".into()),
        });
        assert_eq!(human, MessageOrigin::human());

        let agent = classify_message_origin(&StoredMessageOriginFacts {
            member_kind: Some("agent".into()),
            is_webhook_author: false,
            webhook_label: Some("Spoofed Webhook".into()),
            is_github_author: false,
            github_repository: Some("spoofed/repo".into()),
        });
        assert_eq!(agent, MessageOrigin::agent());
    }

    #[test]
    fn external_relations_fail_closed_even_without_valid_source_name_or_with_unexpected_kind() {
        // A webhook relation always stays external service even if label is malformed or kind drifted.
        let webhook_bad_label = classify_message_origin(&StoredMessageOriginFacts {
            member_kind: Some("human".into()),
            is_webhook_author: true,
            webhook_label: Some("bad\nlabel".into()),
            is_github_author: false,
            github_repository: None,
        });
        assert_eq!(
            serde_json::to_value(&webhook_bad_label).unwrap(),
            json!({"authorKind": "service", "external": true, "ingressKind": "webhook"})
        );

        // A GitHub relation with missing or malformed repo name stays external github without sourceName.
        for bad_repo in [
            None,
            Some("not-a-repo"),
            Some("a/b/c"),
            Some("org/.."),
            Some("org/repo with space"),
        ] {
            let github = classify_message_origin(&StoredMessageOriginFacts {
                member_kind: Some("agent".into()),
                is_webhook_author: false,
                webhook_label: None,
                is_github_author: true,
                github_repository: bad_repo.map(str::to_string),
            });
            assert_eq!(
                serde_json::to_value(&github).unwrap(),
                json!({"authorKind": "service", "external": true, "ingressKind": "github"}),
                "bad_repo={bad_repo:?}"
            );
        }

        // Unreadable or unknown member kind never promotes to human.
        for kind in [None, Some("unknown"), Some("")] {
            let unknown = classify_message_origin(&StoredMessageOriginFacts {
                member_kind: kind.map(str::to_string),
                is_webhook_author: false,
                webhook_label: None,
                is_github_author: false,
                github_repository: None,
            });
            assert_eq!(unknown, MessageOrigin::unknown_external());
            assert_ne!(unknown.author_kind, MessageAuthorKind::Human);
            assert!(unknown.external);
        }
    }

    #[test]
    fn label_and_repository_validators_enforce_bounds_and_character_sets() {
        assert_eq!(
            normalized_webhook_label("  CI Alerts  "),
            Some("CI Alerts".into())
        );
        assert_eq!(normalized_webhook_label(""), None);
        assert_eq!(normalized_webhook_label("   "), None);
        assert_eq!(normalized_webhook_label("line1\nline2"), None);
        assert_eq!(
            normalized_webhook_label(&"a".repeat(80)),
            Some("a".repeat(80))
        );
        assert_eq!(normalized_webhook_label(&"a".repeat(81)), None);

        assert_eq!(
            validated_github_repository("yeomyeonggeori/oort"),
            Some("yeomyeonggeori/oort".into())
        );
        assert_eq!(
            validated_github_repository("my-org/repo_1.2-beta"),
            Some("my-org/repo_1.2-beta".into())
        );
        assert_eq!(validated_github_repository("no-slash"), None);
        assert_eq!(validated_github_repository("org/."), None);
        assert_eq!(validated_github_repository("org/.."), None);
        assert_eq!(validated_github_repository("org/a/b"), None);
        assert_eq!(validated_github_repository("org/bad name"), None);
        assert_eq!(validated_github_repository("bad_org/repo"), None);
        assert_eq!(
            validated_github_repository(&format!("{}/repo", "a".repeat(40))),
            None
        );
        assert_eq!(
            validated_github_repository(&format!("org/{}", "a".repeat(101))),
            None
        );
    }

    #[test]
    fn origin_sql_never_reads_body_or_secrets_and_gates_props_to_github_author() {
        let lower = MESSAGE_ORIGIN_SQL.to_ascii_lowercase();
        assert!(
            !lower.contains("msg.body"),
            "SQL must never read message body"
        );
        assert!(
            !lower.contains("webhook_secret_key"),
            "SQL must never touch webhook_secret_key"
        );
        assert!(
            !lower.contains("webhook_label'"),
            "SQL must never read client/webhook props webhook_label"
        );
        assert!(
            !lower.contains("'source'"),
            "SQL must never classify from message.props->>'source'"
        );
        assert!(
            lower.contains("case when gwa.author_member_id is not null"),
            "github_repository must only be read when github_workspace_author matched"
        );
        assert!(
            lower.contains("w.workspace_id = msg.workspace_id"),
            "webhook_installation join must be tenant-scoped"
        );
        assert!(
            lower.contains("gwa.workspace_id = msg.workspace_id"),
            "github_workspace_author join must be tenant-scoped"
        );
    }
}
