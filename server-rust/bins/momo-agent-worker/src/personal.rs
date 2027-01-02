//! The owner-key door: an `owner_only` agent whose brain is its owner's
//! personal API key (#3396, ADR-0147 증보 2026-10-03).
//!
//! This is deliberately **not** part of [`AgentWorker::resolve_transport`]. That
//! function is the team's door, and `personal_credential_isolation.rs` pins that
//! it names no fact of a person's runtime. A personal credential is resolved
//! here, from the agent's own row, for that agent's turn only, and the rules are
//! one-directional:
//!
//! * the key is found through the *agent* (`owner_only` + `uses_owner_key` +
//!   `agent.owner_human_id`), never through the person who asked — a turn that
//!   reaches this door for agent A can only ever see A's owner's key;
//! * a missing, revoked, unreadable or non-API-key credential means **no
//!   answer** ([`OwnerKeyTransport::Unavailable`]). It never means the team's
//!   env bearer, the team's `provider_link`, a chain hop or the 「기본 AI」 row:
//!   the caller does not even compute those for this turn (ADR-0135 D1, #2897);
//! * nothing is cached. A revoke is the next turn's refusal, not "after the TTL".

use momo_settings::{
    decrypt_personal_link_for_vault, has_revoked_owner_key_for_agent, read_owner_key_for_agent,
    url_host, LinkCredential,
};
use uuid::Uuid;

use crate::provider::{ProviderEndpoint, ProviderWire};
use crate::{with_tenant_tx, AgentWorker, ResolvedTransport};

/// `ProviderEndpoint::source` of a personal-key turn: the only provenance fact
/// that may be logged. It names a *kind*, never an owner or a key.
pub const PERSONAL_KEY_SOURCE: &str = "personal_key";

/// The outcome of resolving an owner-key agent's credential.
pub enum OwnerKeyTransport {
    /// The transport and the holder (`agent.owner_human_id`) it belongs to.
    Ready(Box<ResolvedTransport>, Uuid),
    /// The owner's personal key was revoked: close the run silently with 0 sends and 0 channel
    /// messages written (still audited; ADR-0228 D3 · 로5 #7790).
    Revoked(&'static str),
    /// No usable personal key for this agent: refuse the turn, say so, and do
    /// not borrow another credential.
    Unavailable(&'static str),
    /// The database could not be read. Retryable; still never a fallback.
    ReadFailed(String),
}

impl AgentWorker {
    pub(crate) async fn resolve_owner_key_transport(
        &self,
        workspace_id: Uuid,
        agent_member_id: Uuid,
    ) -> OwnerKeyTransport {
        if self.check_vault_epoch_gate().await.is_err() {
            return OwnerKeyTransport::Unavailable("vault restore sync required");
        }
        let Some(master_key) = self.config.provider_link_master_key.as_deref() else {
            return OwnerKeyTransport::Unavailable("no master key");
        };
        let stored = with_tenant_tx(&self.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // ADR-0198 증보 3 D8 (#6521): refuse personal-billed execution while
                // classification is still `Pending` (or not `Personal`), before
                // touching or decrypting any owner credential.
                let (classification, status) = momo_agent::load_agent_classification_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                )
                .await?
                .unwrap_or((None, momo_agent::AgentClassificationStatus::Pending));
                if !momo_agent::pending_guard_allows(
                    status,
                    classification,
                    momo_agent::PendingBlockedAction::PersonalBilledExecution,
                ) {
                    return Ok(Err("classification pending"));
                }
                // Serialize against any in-flight `UPDATE personal_provider_link SET revoked_at = now()`
                // so a concurrent revocation commits before we read the active owner key (#7790).
                let _: Vec<Uuid> = momo_db::sqlx::query_scalar(
                    "SELECT l.id \
                       FROM agent a \
                       JOIN personal_provider_link l \
                         ON l.workspace_id = a.workspace_id \
                        AND l.owner_member_id = a.owner_human_id \
                      WHERE a.workspace_id = $1 AND a.member_id = $2 \
                        AND a.invocation_scope = 'owner_only' AND a.uses_owner_key \
                      FOR SHARE OF l",
                )
                .bind(workspace_id)
                .bind(agent_member_id)
                .fetch_all(&mut *conn)
                .await?;
                if let Some(stored) =
                    read_owner_key_for_agent(conn, workspace_id, agent_member_id).await?
                {
                    return Ok(Ok(Ok(Some(stored))));
                }
                if has_revoked_owner_key_for_agent(conn, workspace_id, agent_member_id).await? {
                    return Ok(Ok(Err("personal_key_revoked")));
                }
                Ok(Ok(Ok(None)))
            })
        })
        .await;
        let stored = match stored {
            Ok(Ok(Ok(Some(stored)))) => stored,
            Ok(Ok(Ok(None))) => return OwnerKeyTransport::Unavailable("no active personal key"),
            Ok(Ok(Err("personal_key_revoked"))) => {
                return OwnerKeyTransport::Revoked("personal_key_revoked");
            }
            Ok(Ok(Err(reason))) | Ok(Err(reason)) => return OwnerKeyTransport::Unavailable(reason),
            Err(error) => return OwnerKeyTransport::ReadFailed(error.to_string()),
        };
        let reader = match self.model_vault_reader(master_key) {
            Ok(reader) => reader,
            Err(error) => {
                tracing::warn!(
                    agent_member_id = %agent_member_id,
                    error = %error,
                    "model vault reader unavailable for personal key; refusing the turn"
                );
                return OwnerKeyTransport::Unavailable("personal key unusable");
            }
        };
        let opened = match decrypt_personal_link_for_vault(&stored, workspace_id, &reader) {
            Ok(opened) => opened,
            Err(error) => {
                // The error text names no key material, only why it was refused.
                tracing::warn!(
                    agent_member_id = %agent_member_id,
                    error = %error,
                    "personal key present but not usable; refusing the turn"
                );
                return OwnerKeyTransport::Unavailable("personal key unusable");
            }
        };
        // The operator's own provider host and the local-host opt-ins are exempt
        // from the connect-time address check because the operator wrote them.
        // A key somebody else issued must not ride that exemption (SSRF into the
        // operator's network): such a key is not usable here, whatever the row says.
        if url_host(&opened.base_url).is_none_or(|host| self.config.egress.host_exempt(&host)) {
            tracing::warn!(
                agent_member_id = %agent_member_id,
                "personal key points at a host reserved for the operator; refusing the turn"
            );
            return OwnerKeyTransport::Unavailable("personal key endpoint reserved");
        }
        let endpoint = ProviderEndpoint {
            base_url: opened.base_url,
            bearer: opened.credential.presentable_bearer().to_string(),
            source: PERSONAL_KEY_SOURCE,
            wire: ProviderWire::for_credential(&opened.credential),
            account_id: None,
        };
        // A personal key is never an OAuth grant (decrypt refuses one), so the
        // refresh / re-seal machinery has nothing to do with it: `Bearer` or
        // `AnthropicKey` only, and no `provider_link` timestamp to write back to.
        debug_assert!(!matches!(opened.credential, LinkCredential::OpenAiOAuth(_)));
        OwnerKeyTransport::Ready(
            Box::new(ResolvedTransport {
                endpoint,
                credential: opened.credential,
                link_updated_at_ms: None,
                link_vault_meta: None,
                key_ref_id: Some(stored.link_id),
                relay: None,
            }),
            stored.owner_member_id,
        )
    }
}

/// The endpoint a refusal path hands to `settle_retryable` for its log label:
/// nothing of the team's, nothing of anyone's key. (Computing the team transport
/// there would read and decrypt the team link on a personal turn for no reason.)
pub(crate) fn neutral_endpoint() -> ProviderEndpoint {
    ProviderEndpoint {
        base_url: "personal-key".to_string(),
        bearer: String::new(),
        source: PERSONAL_KEY_SOURCE,
        wire: ProviderWire::ChatCompletions,
        account_id: None,
    }
}
