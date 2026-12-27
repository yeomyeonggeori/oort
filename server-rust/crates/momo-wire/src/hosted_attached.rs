//! The one definition of "this hosted connection is attached" (ADR-0162 증보 21 DP2).
//!
//! A connection made by signing in holds two credentials: an access token that lives 30 minutes and
//! a refresh token that lives 30 days. A host renews the first one when it next calls, so between
//! two calls the access token is routinely past its end while the connection is as good as it was.
//! Reading "attached" off the access token alone would tell a person the agent is gone half an hour
//! after it last spoke, and would never ring the one bell that makes it renew.
//!
//! So a connection is attached while its current credential was not revoked and either has not
//! ended, or can still be renewed: a sign-in connection whose refresh token is live. A connection
//! that carries one long-lived key has nothing to renew with; its key's own end is the end.
//!
//! **Who asks this.** Whoever has no bearer in hand and wants to know whether the agent can be
//! reached: a call in a conversation, a 1:1, a work request, the lines of the agent's inbox, the
//! welcome. **Who does not.** A door judging a presented bearer: an expired bearer is refused there,
//! whatever else the connection holds (`resolve_hosted_oauth_access_in_tx`,
//! `resolve_hosted_tool_identity_in_tx`, `prove_hosted_binding_in_tx`, the inbox page read, the job
//! claim, the event door).
//!
//! These are macros, not constants, so `concat!` can splice them into a query text. They live in
//! `momo-wire` because `momo-auth`, `momo-agent`, `momo-messaging` and `momo-webhook` all depend on
//! it and not all on each other (as [`crate::work_host_online`]).

/// SQL boolean expression: the connection's current credential still stands — not revoked, and
/// either unexpired or renewable. Aliases: `hc` = `hosted_agent_connection`, `t` = the `token` row
/// `hc.active_token_id` names. Never NULL.
///
/// [`hosted_attached_sql`] is this plus the connection's own facts. The credential reconciliation
/// (`momo_auth::hosted_disconnect`) asks its negation, so a connection is taken down for a dead
/// credential exactly when it stops reading as attached.
#[macro_export]
macro_rules! hosted_credential_stands_sql {
    () => {
        "(t.revoked_at IS NULL \
          AND (t.expires_at IS NULL OR t.expires_at > now() \
               OR (hc.auth_mode = 'oauth' \
                   AND EXISTS (SELECT 1 FROM token rt \
                                WHERE rt.workspace_id = hc.workspace_id \
                                  AND rt.hosted_connection_id = hc.id \
                                  AND rt.actor_member_id = hc.agent_member_id \
                                  AND rt.kind = 'agent_bearer' \
                                  AND rt.credential_class = 'hosted_oauth_refresh' \
                                  AND rt.revoked_at IS NULL \
                                  AND rt.expires_at > now()))))"
    };
}

/// SQL boolean expression: the connection is attached (module doc). Aliases as
/// [`hosted_credential_stands_sql`]; the caller joins `t` on `t.workspace_id = hc.workspace_id AND
/// t.id = hc.active_token_id` and adds its own question (which channel, which scope).
#[macro_export]
macro_rules! hosted_attached_sql {
    () => {
        concat!(
            "(hc.status = 'active' AND hc.proved_at IS NOT NULL \
              AND t.kind = 'agent_bearer' \
              AND t.credential_class IN ('hosted_active', 'hosted_oauth_access') \
              AND t.hosted_connection_id = hc.id \
              AND t.actor_member_id = hc.agent_member_id \
              AND t.audience = '/v1/mcp/agent-port' \
              AND ",
            $crate::hosted_credential_stands_sql!(),
            ")"
        )
    };
}
