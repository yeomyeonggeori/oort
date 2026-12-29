//! Tenant provisioning — `POST /v1/workspaces` (MOMO-589 / ADR-0117 §D1-A).
//!
//! Port of Swift `Routes/WorkspaceRoutes.create` (:46-257). The *read* half of
//! that file (`GET /v1/workspaces/{ws}`) already landed in B4.1 and lives in
//! `momo_messaging::identity`; only provisioning is new here, and it is here
//! rather than there because it is an **operator** action on the instance, not a
//! membership read.
//!
//! ## The two things this transaction has to get right
//!
//! 1. **Two RLS scopes, in order.** Authorization reads the operator's own
//!    workspace; every seed INSERT must run under the *new* workspace, because
//!    the seeded tables carry the same FORCE policies as any other tenant row.
//!    The rebind goes through [`momo_db::rebind_tenant_guc`] so `app.workspace_id`
//!    still has exactly one setter in the tree (invariant #6).
//! 2. **The owner's password hash never enters the process.** It is copied from
//!    the operator's `human` row into a `TEMP TABLE … ON COMMIT DROP` and read
//!    back out by SQL alone (ADR-0117 §D5-A). A `SELECT password_hash` into a
//!    Rust `String` would put a credential in a heap the rest of this server can
//!    reach, for no gain.
//!
//! Slug re-use is an **explicit refusal (409)**, detected by the unique
//! constraint rather than a pre-read: under RLS a cross-tenant `SELECT` sees
//! nothing, so a check-then-insert would report "available" for every taken slug
//! on the instance.

use momo_db::audit::{write_audit, AuditEntry};
use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// What the caller gets back (Swift `CreateWorkspaceResponse`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatedWorkspace {
    pub workspace_id: Uuid,
    pub slug: String,
    pub name: String,
    pub owner_member_id: Uuid,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum WorkspaceSpecInvalid {
    #[error("workspace name must be 1-80 characters")]
    NameLength,
    #[error("workspace name contains unsupported characters")]
    NameControlCharacters,
    #[error(
        "workspace slug must be 1-63 chars of lowercase letters, digits, or hyphens \
         (no leading or trailing hyphen)"
    )]
    Slug,
}

/// In-transaction refusals that are not failures.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum WorkspaceProvisionRejected {
    #[error("operator account not found")]
    OperatorMissing,
    #[error("workspace slug already exists")]
    SlugTaken,
}

/// In-transaction refusals for `PATCH /v1/workspaces/{ws}` (ADR-0185 E1).
///
/// Distinct from [`WorkspaceProvisionRejected`]: rename never mints a tenant,
/// and a stale concurrency token is a 409 rather than a slug collision.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum WorkspaceRenameRejected {
    #[error("workspace not found")]
    NotFound,
    #[error("not a workspace member")]
    NotMember,
    #[error("workspace owner or admin required")]
    NotOperator,
    #[error("workspace has been updated; refetch and retry")]
    Stale,
}

/// Outcome of a successful rename. Slug is never in the SET list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceRenameApplied {
    pub previous_name: String,
}

/// Swift `normalizedName` (:395-404).
///
/// Control characters are refused rather than stripped: a name is displayed in
/// every sidebar, and a silently-altered one is a name the operator did not
/// choose.
pub fn normalized_workspace_name(raw: &str) -> Result<String, WorkspaceSpecInvalid> {
    let value = raw.trim();
    let length = value.chars().count();
    if !(1..=80).contains(&length) {
        return Err(WorkspaceSpecInvalid::NameLength);
    }
    if value.chars().any(|c| c.is_control()) {
        return Err(WorkspaceSpecInvalid::NameControlCharacters);
    }
    Ok(value.to_string())
}

/// Swift `normalizedSlug` (:410-420), which is itself the rule
/// `infra/prod/create_workspace.sql` applies: 1..63 chars of `[a-z0-9-]`, no
/// leading or trailing hyphen. Lower-cased and trimmed first, so the REST surface
/// and the migrate-image command accept identical inputs.
///
/// **Not the shape of a workspace id** (#6175, ADR-0227 D9): login reads its workspace
/// box as an id first and as a name only when it is not one, so a slug that parses as a
/// uuid (hyphenated, or 32 hex digits) could never be signed into by name. It is refused.
pub fn normalized_workspace_slug(raw: &str) -> Result<String, WorkspaceSpecInvalid> {
    let value = raw.trim().to_ascii_lowercase();
    let length = value.chars().count();
    let charset_ok = value
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    let edges_ok = !value.starts_with('-') && !value.ends_with('-');
    let not_an_id = Uuid::parse_str(&value).is_err();
    if (1..=63).contains(&length) && charset_ok && edges_ok && not_an_id {
        Ok(value)
    } else {
        Err(WorkspaceSpecInvalid::Slug)
    }
}

/// Provision one tenant inside the caller's already-open transaction.
///
/// The transaction must have been opened on `operator_workspace_id`; this
/// function rebinds the GUC to the new workspace before the first seed INSERT and
/// leaves it there — the caller writes nothing else afterwards.
///
/// Returns `Ok(Err(_))` for the two refusals a client can cause and `Err(_)` only
/// for genuine failures, so the caller's transaction rolls back exactly when
/// something actually broke.
#[allow(clippy::too_many_arguments)]
pub async fn create_workspace_in_tx(
    conn: &mut PgConnection,
    operator_workspace_id: Uuid,
    operator_member_id: Uuid,
    slug: &str,
    name: &str,
) -> Result<Result<CreatedWorkspace, WorkspaceProvisionRejected>, DbError> {
    // 1) Pre-generate the tenant identifiers. `uuidv7` for time-ordering, the
    //    same generator `create_workspace.sql` uses. The workspace id has to
    //    exist before the GUC rebind because the workspace policy is id-based.
    let (new_workspace_id, owner_id, channel_id): (Uuid, Uuid, Uuid) =
        sqlx::query_as("SELECT uuidv7(), uuidv7(), uuidv7()")
            .fetch_one(&mut *conn)
            .await?;

    // 2) Snapshot the operator's identity for replication, still under the
    //    operator's own RLS scope. ON COMMIT DROP keeps the copied
    //    `password_hash` inside this transaction and out of the process.
    let seeded: u64 = sqlx::query(
        "CREATE TEMP TABLE momo_ws_seed ON COMMIT DROP AS \
         SELECT m.display_name, m.handle, h.email, h.email_verified, h.password_hash \
           FROM member m \
           JOIN human h \
             ON h.member_id = m.id \
            AND h.workspace_id = m.workspace_id \
          WHERE m.id = $1 \
            AND m.workspace_id = $2 \
            AND m.kind = 'human' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL",
    )
    .bind(operator_member_id)
    .bind(operator_workspace_id)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    if seeded == 0 {
        return Ok(Err(WorkspaceProvisionRejected::OperatorMissing));
    }

    // 3) Re-bind the RLS scope to the new tenant for every seed INSERT below.
    momo_db::rebind_tenant_guc(&mut *conn, new_workspace_id).await?;

    // 4) The workspace row. The unique constraint is the authoritative, race-free
    //    slug detector — a pre-read would see nothing across tenants under RLS.
    let inserted = sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $3)")
        .bind(new_workspace_id)
        .bind(slug)
        .bind(name)
        .execute(&mut *conn)
        .await;
    if let Err(error) = inserted {
        if is_unique_violation(&error) {
            return Ok(Err(WorkspaceProvisionRejected::SlugTaken));
        }
        return Err(DbError::from(error));
    }
    sqlx::query("INSERT INTO workspace_credit (workspace_id, balance_micro_usd) VALUES ($1, 0)")
        .bind(new_workspace_id)
        .execute(&mut *conn)
        .await?;

    // 5) Owner member + human profile (D5-A: same email and password hash, copied
    //    entirely inside SQL).
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         SELECT $1, $2, 'human', 'active', s.display_name, s.handle FROM momo_ws_seed s",
    )
    .bind(owner_id)
    .bind(new_workspace_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         SELECT $1, $2, s.email, s.email_verified, s.password_hash FROM momo_ws_seed s",
    )
    .bind(owner_id)
    .bind(new_workspace_id)
    .execute(&mut *conn)
    .await?;

    // 6) Workspace-level owner role (ADR-0128 — workspace authority is its own row).
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'owner')",
    )
    .bind(new_workspace_id)
    .bind(owner_id)
    .execute(&mut *conn)
    .await?;

    // 7) The default #general channel, its gapless seq counter, and the owner's
    //    membership. All three together: a channel without `channel_seq` is a
    //    channel the send path answers 404 for (invariant #4). It is born the
    //    workspace's default channel and listed in channel browse (ADR-0224 D2·D6):
    //    invite joins land in it, and someone who left can find it again.
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by, \
                              is_default, browse_listed) \
         VALUES ($1, $2, 'public', 'general', 'Team general channel', $3, true, true)",
    )
    .bind(channel_id)
    .bind(new_workspace_id)
    .bind(owner_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel_id)
        .bind(new_workspace_id)
        .execute(&mut *conn)
        .await?;
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'owner')",
    )
    .bind(new_workspace_id)
    .bind(channel_id)
    .bind(owner_id)
    .execute(&mut *conn)
    .await?;

    Ok(Ok(CreatedWorkspace {
        workspace_id: new_workspace_id,
        slug: slug.to_string(),
        name: name.to_string(),
        owner_member_id: owner_id,
    }))
}

// ---------------------------------------------------------------------------
// Workspace rename (ADR-0185 E1 — `PATCH /v1/workspaces/{ws}`)
// ---------------------------------------------------------------------------

/// Set `workspace.name` (never slug) under the same optimistic-concurrency
/// token `GET /v1/workspaces/{ws}` already hands out as `updatedAtMs`.
///
/// The comparison is the load-bearing 409: a second writer who presents a
/// stale token must not clobber the first. Owner/admin is decided here, inside
/// the locked row, so a demotion racing the write cannot sneak through a
/// route-layer check that already returned.
pub async fn rename_workspace_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_id: Uuid,
    name: &str,
    expected_updated_at_ms: i64,
) -> Result<Result<WorkspaceRenameApplied, WorkspaceRenameRejected>, DbError> {
    // Lock the workspace row itself. A LEFT JOIN + `FOR UPDATE OF w` is
    // illegal (`FOR UPDATE cannot be applied to the nullable side of an
    // outer join`) and would 500 every write, including the 403/409 paths.
    let row = sqlx::query(
        "SELECT name, \
                floor(extract(epoch from updated_at) * 1000)::bigint AS updated_at_ms \
           FROM workspace \
          WHERE id = $1 \
            AND deleted_at IS NULL \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(Err(WorkspaceRenameRejected::NotFound));
    };
    let previous_name: String = row.try_get("name")?;
    let stored_updated_at_ms: i64 = row.try_get("updated_at_ms")?;

    let role: Option<String> = sqlx::query_scalar(
        "SELECT wm.role::text \
           FROM workspace_membership wm \
           JOIN member m \
             ON m.id = wm.member_id \
            AND m.workspace_id = wm.workspace_id \
          WHERE wm.workspace_id = $1 \
            AND wm.member_id = $2 \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(actor_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(role) = role else {
        return Ok(Err(WorkspaceRenameRejected::NotMember));
    };
    if !matches!(role.as_str(), "owner" | "admin") {
        return Ok(Err(WorkspaceRenameRejected::NotOperator));
    }
    // Load-bearing 409. Sabotage: delete this comparison and the stale test
    // must go RED — a second writer would otherwise overwrite the first.
    if stored_updated_at_ms != expected_updated_at_ms {
        return Ok(Err(WorkspaceRenameRejected::Stale));
    }

    let updated = sqlx::query(
        "UPDATE workspace \
            SET name = $1, \
                updated_at = now() \
          WHERE id = $2 \
            AND deleted_at IS NULL \
        RETURNING name",
    )
    .bind(name)
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    if updated.is_none() {
        return Ok(Err(WorkspaceRenameRejected::NotFound));
    }
    Ok(Ok(WorkspaceRenameApplied { previous_name }))
}

// ---------------------------------------------------------------------------
// Self-leave (ADR-0161 D4 — Swift `MemberLifecycleRoutes.leaveWorkspace`, :234)
// ---------------------------------------------------------------------------

/// Serialize every membership mutation in a workspace against the others (Swift
/// `WorkspaceAuthorization.lockMembershipMutation`, :82). This is the guard the
/// last-owner check leans on: without it two owners leaving at the same instant
/// would each read "another owner exists" (the other one) and both commit,
/// orphaning the workspace. Must be the transaction's first statement, before any
/// read whose result a concurrent write could change.
pub async fn lock_membership_mutation(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 128))")
        .bind(workspace_id.to_string())
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Take the membership-mutation lock **in shared mode, without waiting**, for a
/// transaction that reads a member's standing and then acts on it — the doors that sign
/// someone in under a read of the account (login, the public join). `Ok(true)` means the
/// lock is held from here to the end of the transaction; `Ok(false)` means it could not
/// be granted at once and nothing is held.
///
/// Every mutation that changes who is in a workspace (suspend, reinstate, remove,
/// self-leave, both role changes) and every door that writes a credential and ends the
/// member's sessions (claim, password change) takes [`lock_membership_mutation`]
/// exclusively as its first statement. Shared readers do not wait for each other, but a
/// mutation waits for every shared holder to finish, so a holder sees the workspace
/// either wholly before a mutation or wholly after it — never between its first and last
/// write. The lock is the same advisory key, so there is no row-lock order to get wrong:
/// a mutation that takes its row locks in any order is safe, because it takes this one
/// first. (A row-level `FOR SHARE` on the member was tried first and deadlocked with
/// self-leave, which deletes the membership rows before it touches the member.)
///
/// **Why it does not wait.** The doors that use this are open to anyone, and waiting for
/// the lock keeps a pooled connection while waiting: a change that holds the lock for
/// long (a large member's suspension, a credential change that sweeps many sessions)
/// would make every caller queue for a connection, and every other request on the
/// instance queue behind them. A shared request is also refused while an exclusive one
/// is *queued* (it never overtakes it), so `false` means "a change holds the lock or is
/// next for it". The caller answers that with a 503 and a `Retry-After` — nothing was
/// read or written, so the retry is safe — instead of holding a connection.
///
/// Take it before the first read whose answer the transaction relies on, and keep it
/// until commit; it is released with the transaction.
/// Take the workspace membership-mutation lock in shared mode, waiting for any in-flight
/// exclusive [`lock_membership_mutation`] to commit first.
///
/// Used by narrow read-only roles (such as `momo_workspace_key_worker`, which holds column-level
/// `SELECT` and zero `UPDATE` privilege on `workspace_membership`/`member`) that must serialize
/// an authorization check against concurrent demotion, suspension, or removal without row-level
/// `FOR SHARE` (which requires `UPDATE` privilege in PostgreSQL).
pub async fn lock_membership_state_shared(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1::text, 128))")
        .bind(workspace_id.to_string())
        .execute(&mut *conn)
        .await?;
    Ok(())
}

pub async fn try_share_membership_state(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<bool, DbError> {
    let granted: bool = sqlx::query_scalar(
        "SELECT pg_try_advisory_xact_lock_shared(hashtextextended($1::text, 128))",
    )
    .bind(workspace_id.to_string())
    .fetch_one(&mut *conn)
    .await?;
    Ok(granted)
}

/// Is there another **active** owner besides `excluding` (Swift
/// `requireAnotherOwner`, :566). The workspace must always retain one owner, so a
/// last owner's self-leave is refused (409) — ownership transfer is a separate,
/// deliberate act (ADR-0117 D3). Reads `workspace_membership.role`, the
/// per-workspace authority row (independent of any channel role).
pub async fn workspace_has_another_active_owner(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    excluding_member_id: Uuid,
) -> Result<bool, DbError> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM workspace_membership wm \
             JOIN member m ON m.workspace_id = wm.workspace_id AND m.id = wm.member_id \
            WHERE wm.workspace_id = $1 \
              AND wm.role = 'owner' \
              AND wm.member_id <> $2 \
              AND m.status = 'active' \
              AND m.deleted_at IS NULL)",
    )
    .bind(workspace_id)
    .bind(excluding_member_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(exists)
}

/// How many tokens a self-leave revoked, split so the audit can name the agent
/// credentials that went with the human (Swift `revokeTokens`, :595).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct RevokedTokens {
    pub total: i64,
    pub agent_bearers: i64,
}

/// Revoke every live token the leaving member authenticates with or is the
/// subject of, and report the split. `COALESCE(revoked_at, now())` keeps an
/// already-revoked token's original timestamp (Swift parity).
///
/// Every session of the member ends here, so the route that commits this must
/// also invalidate the member's push registrations in the same transaction
/// (`momo_push::invalidate_member_push_tokens_in_tx`, #2677) — this crate does
/// not own `push_token` SQL.
pub async fn revoke_member_tokens_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<RevokedTokens, DbError> {
    let kinds: Vec<String> = sqlx::query_scalar(
        "UPDATE token SET revoked_at = COALESCE(revoked_at, now()) \
          WHERE workspace_id = $1 \
            AND (actor_member_id = $2 OR subject_member_id = $2) \
            AND revoked_at IS NULL \
        RETURNING kind::text",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_all(&mut *conn)
    .await?;
    let agent_bearers = kinds
        .iter()
        .filter(|k| k.as_str() == "agent_bearer")
        .count() as i64;
    Ok(RevokedTokens {
        total: kinds.len() as i64,
        agent_bearers,
    })
}

/// End the member's whole presence in the workspace (Swift `leaveWorkspace`
/// writes, :254-265): every channel membership, the workspace-authority row, and
/// the member row's soft-delete. All three together, in the caller's transaction,
/// **after** the last-owner refusal — a rejected leave must not have written any
/// of these. The member's realtime connections end with it (#5393), and so does
/// every project seat they held ([`leave_projects_on_departure_in_tx`], #8123).
/// Returns the channels actually left so the caller can notify remaining DM members in this tx.
pub async fn terminate_workspace_membership_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Vec<Uuid>, DbError> {
    // Before the delete: the membership rows are the list of rooms to release (#5393).
    momo_outbox::emit_workspace_release_in_tx(conn, workspace_id, member_id).await?;
    let left_channels = sqlx::query_scalar(
        "WITH removed AS ( \
            DELETE FROM membership WHERE workspace_id = $1 AND member_id = $2 \
            RETURNING channel_id, left_at \
         ) SELECT channel_id FROM removed WHERE left_at IS NULL",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_all(&mut *conn)
    .await?;
    sqlx::query("DELETE FROM workspace_membership WHERE workspace_id = $1 AND member_id = $2")
        .bind(workspace_id)
        .bind(member_id)
        .execute(&mut *conn)
        .await?;
    sqlx::query("UPDATE member SET status = 'deleted', updated_at = now() WHERE id = $1")
        .bind(member_id)
        .execute(&mut *conn)
        .await?;
    leave_projects_on_departure_in_tx(conn, workspace_id, member_id).await?;
    Ok(left_channels)
}

/// ADR-0236 D3 (#8123): leaving the workspace, or being removed from it, closes every project
/// seat of the member in the same transaction. Coming back to the workspace does not reopen one.
///
/// Here and not in the routes, so no way out of the workspace can forget it, and behind no
/// switch: not the handoff-notification one, not the projects one. It never refuses — the last
/// lead of a project may leave the workspace; the project is then one without an active lead.
/// Suspension and becoming a guest do not come through here: those seats stay and only stop
/// being visible.
///
/// Lock order (ADR-0236 「잠금 순서」): membership → member (both written above) → `project` in id
/// order → `project_member`. A seat being added to this member right now holds the member row
/// `FOR SHARE`, so it either commits before the member UPDATE above and is closed here, or waits
/// and is refused.
async fn leave_projects_on_departure_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<(), DbError> {
    let projects: Vec<Uuid> = sqlx::query_scalar(
        "SELECT p.id FROM project p \
          WHERE p.workspace_id = $1 \
            AND EXISTS (SELECT 1 FROM project_member pm \
                         WHERE pm.workspace_id = p.workspace_id AND pm.project_id = p.id \
                           AND pm.member_id = $2 AND pm.left_at IS NULL) \
          ORDER BY p.id \
            FOR NO KEY UPDATE",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_all(&mut *conn)
    .await?;
    if projects.is_empty() {
        return Ok(());
    }
    let left: Vec<Uuid> = sqlx::query_scalar(
        "UPDATE project_member SET left_at = now(), role = 'member' \
          WHERE workspace_id = $1 AND member_id = $2 AND left_at IS NULL \
        RETURNING project_id",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_all(&mut *conn)
    .await?;
    for project_id in left {
        write_audit(
            &mut *conn,
            &AuditEntry::new(workspace_id, "project.member_left")
                .about(member_id)
                .target("project", project_id)
                .with_schema(
                    "momo.project.member_left.v1",
                    serde_json::json!({ "reason": "workspace_departure" }),
                ),
        )
        .await?;
    }
    Ok(())
}

/// `23505` — the unique-violation SQLSTATE Swift matches on (:165).
fn is_unique_violation(error: &sqlx::Error) -> bool {
    matches!(
        error
            .as_database_error()
            .and_then(|db| db.code())
            .as_deref(),
        Some("23505")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_slug_rule_is_create_workspace_sqls_rule() {
        assert_eq!(
            normalized_workspace_slug("  MoMo-Team  ").expect("ok"),
            "momo-team"
        );
        assert_eq!(normalized_workspace_slug("a").expect("single char"), "a");
        assert_eq!(
            normalized_workspace_slug(&"a".repeat(63)).expect("63"),
            "a".repeat(63)
        );
        for bad in [
            "",
            "-momo",
            "momo-",
            "mo mo",
            "모모",
            "momo_team",
            &"a".repeat(64),
        ] {
            assert_eq!(
                normalized_workspace_slug(bad),
                Err(WorkspaceSpecInvalid::Slug),
                "{bad}"
            );
        }
    }

    /// #6175 (ADR-0227 D9): login reads an id before a name, so a slug in either shape the
    /// uuid parser reads would be a workspace nobody can sign into by name. Both are refused;
    /// a 32-character slug that is not hex, and a uuid with one letter out of hex, are not.
    #[test]
    fn a_slug_in_the_shape_of_a_workspace_id_is_refused() {
        for id_shaped in [
            "0199aa11-2222-7000-8000-0000000000d1",
            "0199AA11-2222-7000-8000-0000000000D1",
            "0199aa1122227000800000000000000d1".get(..32).expect("32"),
            "00000000000000000000000000000000",
        ] {
            assert_eq!(
                normalized_workspace_slug(id_shaped),
                Err(WorkspaceSpecInvalid::Slug),
                "{id_shaped}"
            );
        }
        for not_an_id in [
            "z".repeat(32),
            "0199aa11-2222-7000-8000-0000000000g1".to_string(),
        ] {
            assert!(normalized_workspace_slug(&not_an_id).is_ok(), "{not_an_id}");
        }
    }

    #[test]
    fn a_name_is_trimmed_bounded_and_never_silently_stripped() {
        assert_eq!(
            normalized_workspace_name("  모모 팀  ").expect("ok"),
            "모모 팀"
        );
        assert_eq!(
            normalized_workspace_name("모").expect("one char counts as one"),
            "모",
            "the bound is characters, not bytes"
        );
        assert_eq!(
            normalized_workspace_name(&"모".repeat(80)).expect("80 chars"),
            "모".repeat(80)
        );
        assert_eq!(
            normalized_workspace_name(&"모".repeat(81)),
            Err(WorkspaceSpecInvalid::NameLength)
        );
        assert_eq!(
            normalized_workspace_name("   "),
            Err(WorkspaceSpecInvalid::NameLength)
        );
        assert_eq!(
            normalized_workspace_name("momo\u{7}team"),
            Err(WorkspaceSpecInvalid::NameControlCharacters),
            "a control character is refused, not stripped into a name nobody chose"
        );
    }
}
