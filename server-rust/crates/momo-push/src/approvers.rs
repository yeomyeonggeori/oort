//! Who may approve an approval — the decision route's rule, asked of one
//! person (ADR-0204 D7, #3928).
//!
//! An `approval_request` card used to push every human in its channel, including
//! the ones the decision route would refuse. On the lock screen that is a 승인
//! button that answers 403. The audience is now the people who **may approve**,
//! and `canDecide` on every read of approvals is the same answer (ADR-0186 v6 R-f).
//!
//! The notifier cannot inspect credentials. If a token alone was revoked while its
//! connection still says active, a push may arrive. Reads and decisions recheck it.
//!
//! ## One rule, two readers
//!
//! This module does not hold the rule. The rule is the decision route's
//! (`bins/momo-server/src/routes/approvals.rs`), and the part of it that is a
//! *choice* — which condition an approval puts on its decider — is a pure
//! function in `momo-agent` that the route itself dispatches on. The part that is
//! *evaluation* — is this person an admin, does that person own the agent — is
//! answered by **the function the route's own gate calls**, gate by gate:
//!
//! | what the route asks | where it is decided | what this module calls |
//! |---|---|---|
//! | active human member, in the room | the judgment SQL's own joins (`member.kind='human'`, `status='active'`, `membership.left_at IS NULL`) — the same predicates as `is_active_human_member_in_tx` / `is_active_channel_member_in_tx` | — |
//! | the role/owner condition | [`momo_agent::decider_gate`] | the same function, `approve = true` |
//! | an `agent_editor` card's subject | [`momo_agent::pinned_target_agent`] | the same function |
//! | the person a card is about (`requesting_member`, `dm_participant`, a question) | [`momo_agent::pinned_target_member`] | the same function |
//! | …who is not a guest, for a question | here: the route asks [`may_approve_in_tx`] | — |
//! | default machine | [`momo_agent::approval::default_execution_host`] | the same function |
//! | an admin gate (`require_admin`) | `momo_auth::active_workspace_role` → `is_admin()` | the same two calls |
//! | the owner gate of an admin invite (`require_owner`) | `momo_auth::active_workspace_role` → `Owner` | the same call |
//! | an agent-editor gate (`require_profile_editor_in_tx`) | `momo_agent::agent_editor_allows_in_tx` | [`momo_agent::agents_editable_by_in_tx`], which is that function for many agents |
//! | an `expression_adder` gate | `momo_expressions::store::adder_allows_in_tx` | the two halves of it |
//! | agent spawn on the default host | work host and tool rules | [`eligible_spawn_defaults_in_tx`] |
//! | official install policy | [`install_policy_allows`] | the same function |
//!
//! What is *choice* is data both sides read; what is *evaluation* lives behind
//! functions both sides call. The agreement between this answer and the route's
//! refusals is measured, not asserted: `approval_push_audience_conformance_pg`
//! drives the real decision route, the real judgment and the real reads over the
//! same fixtures and fails if they ever disagree about a person.
//!
//! A refusal that is **the same for everyone** (an archived channel, a name taken
//! since, a deadline) is not here: it is about the card, and the route says it.
//!
//! ## One card for many people, or many cards for one person
//!
//! The push asks the first, a list of approvals the second, and neither asks the
//! database twice for one fact. What depends on the card alone is resolved once per
//! card ([`CardAudience::resolve`]); what depends on the person is read once per
//! person, however many cards ask it (`Standing`); and `CardAudience::passes` — the
//! one place the condition is judged — reads nothing.
//!
//! ## The approve half is the audience
//!
//! A notification exists to ask for an 승인. A person who could only say no (a
//! room member looking at an admin-gated action) is not who it is for, so the
//! gate is [`decider_gate`] with `approve = true`.
//!
//! [`GatePlan::Operator`] is the workspace's owners and admins, exactly as the route
//! judges it: no token scope counts (ADR-0186 증보 2026-10-11 고침).
//!
//! A spawn is judged with its default unchanged. A new pick has its own validation on the press.

use std::collections::{HashMap, HashSet};

use momo_agent::approval::{default_execution_host, offers_host_choice, PendingApproval};
use momo_agent::{
    agents_editable_by_in_tx, decider_gate, pinned_expression_subject, pinned_target_agent,
    pinned_target_member, GatePlan, ACTION_TYPE_QUESTION,
};
use momo_auth::WorkspaceRole;
use momo_db::DbError;
use momo_expressions::store::{adder_in_tx, Adder};
use momo_t3::{work_control::eligible_spawn_defaults_in_tx, T3Error};
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

/// The same installation policy used after manifest admission on the write path.
pub fn install_policy_allows(allowed: bool, roles: &[String], role: WorkspaceRole) -> bool {
    allowed && roles.iter().any(|r| r == role.as_db_label())
}

fn plugin_id(payload: &Value) -> Option<&str> {
    (payload["action"]["id"] == momo_agent::actions::ACTION_PLUGIN_INSTALL)
        .then(|| payload["action"]["args"]["pluginId"].as_str())
        .flatten()
}

/// Only push judgment may opt out of credential reads. The API and Live Activities
/// always use the strict public entry points.
#[derive(Clone, Copy, Default)]
enum AudienceUse {
    #[default]
    Strict,
    Push,
}

/// Live owners by (connection, agent). A connection is valid only for the agent that raised the card.
#[derive(Default)]
struct InitiativeOwners {
    confirmed: HashMap<(Uuid, Uuid), Uuid>,
    expressions: bool,
}
impl InitiativeOwners {
    async fn load(
        conn: &mut PgConnection,
        ws: Uuid,
        ids: &[Uuid],
        usage: AudienceUse,
    ) -> Result<Self, DbError> {
        use momo_agent::initiative;
        if ids.is_empty() {
            return Ok(Self::default());
        }
        let (enabled, expressions) = match usage {
            AudienceUse::Strict => {
                let settings: Option<Value> =
                    sqlx::query_scalar("SELECT settings FROM workspace WHERE id = $1")
                        .bind(ws)
                        .fetch_optional(&mut *conn)
                        .await?;
                (
                    initiative::switch_is_on(settings.as_ref()),
                    momo_expressions::self_register::switch_is_on(settings.as_ref()),
                )
            }
            AudienceUse::Push => sqlx::query_as::<_, (bool, bool)>(
                "SELECT initiative, expressions FROM public.notifier_initiative_switches($1)",
            )
            .bind(ws)
            .fetch_optional(&mut *conn)
            .await?
            .unwrap_or_default(),
        };
        if !enabled {
            return Ok(Self::default());
        }
        let live = match usage {
            AudienceUse::Strict => {
                momo_auth::hosted_connection::standing_connections_in_tx(conn, ws, ids).await?
            }
            AudienceUse::Push => sqlx::query_as::<_, (Uuid, Uuid)>(
                "SELECT id, agent_member_id FROM hosted_agent_connection \
                 WHERE workspace_id=$1 AND id=ANY($2) AND status='active'",
            )
            .bind(ws)
            .bind(ids)
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .collect(),
        };
        if live.is_empty() {
            return Ok(Self::default());
        }
        let scoped = initiative::initiative_connections_in_tx(
            conn,
            ws,
            ids,
            momo_auth::SCOPE_WORKSPACE_INITIATE,
        )
        .await?;
        let facts = initiative::initiative_facts_for_connections_in_tx(conn, ws, ids).await?;
        Ok(Self {
            confirmed: facts
                .into_iter()
                .filter(|(k, _)| live.contains(k) && scoped.contains(k))
                .map(|(k, f)| (k, f.owner_member_id))
                .collect(),
            expressions,
        })
    }

    fn owner(&self, agent: Uuid, payload: &Value) -> Option<Uuid> {
        use momo_agent::{actions, initiative};
        if !initiative::is_agent_initiated(payload) {
            return None;
        }
        let id = payload["action"]["id"].as_str()?;
        if !actions::action_by_id(id)?.initiative
            || (id == actions::ACTION_EXPRESSION_CREATE && !self.expressions)
        {
            return None;
        }
        self.confirmed
            .get(&(initiative::card_connection_id(payload)?, agent))
            .copied()
    }
}

/// The approval a push candidate is the card of, as the judgment read it.
///
/// `payload` is the **routing projection** of `approval.payload` — only the paths
/// the shared functions read (`action.id`, `action.pins`, `execution`, `origin`, and for
/// `opens_in_app` the tool's name and a bare avatar marker), never the card's arguments
/// or rationale. See `judgment.rs`.
#[derive(Debug, Clone)]
pub struct ApprovalCard {
    pub approval_id: Uuid,
    pub action_type: String,
    pub payload: Value,
}

/// What an approval card puts on whoever decides it, resolved once.
#[derive(Debug, Clone)]
pub struct CardAudience {
    plan: GatePlan,
    /// A work item's question: its person must also not be a guest (ADR-0222 D4).
    question: bool,
    /// The `agent_editor` card's subject (`action.pins.target`).
    target_agent: Option<Uuid>,
    /// The person a card is about (`action.pins.target`), for a gate that is one person.
    target_member: Option<Uuid>,
    /// The face an `expression.create` card names (`action.pins.subject`), if any.
    expression_subject: Option<Uuid>,
    available: bool,
    install: Option<(bool, Vec<String>)>,
    initiative_owner: Option<Uuid>,
}

impl CardAudience {
    /// Resolve live conditions for a read or decision, including credential checks.
    pub async fn resolve(
        conn: &mut PgConnection,
        workspace_id: Uuid,
        card: &ApprovalCard,
    ) -> Result<CardAudience, DbError> {
        Self::resolve_one(conn, workspace_id, card, AudienceUse::default()).await
    }

    pub(crate) async fn resolve_for_push(
        conn: &mut PgConnection,
        workspace_id: Uuid,
        card: &ApprovalCard,
    ) -> Result<CardAudience, DbError> {
        Self::resolve_one(conn, workspace_id, card, AudienceUse::Push).await
    }

    async fn resolve_one(
        conn: &mut PgConnection,
        workspace_id: Uuid,
        card: &ApprovalCard,
        usage: AudienceUse,
    ) -> Result<CardAudience, DbError> {
        let agent = if offers_host_choice(&card.payload)
            || momo_agent::initiative::is_agent_initiated(&card.payload)
        {
            sqlx::query_scalar("SELECT requested_by FROM approval WHERE workspace_id=$1 AND id=$2")
                .bind(workspace_id)
                .bind(card.approval_id)
                .fetch_optional(&mut *conn)
                .await?
                .unwrap_or_default()
        } else {
            Uuid::nil()
        };
        let cards = [(card.action_type.as_str(), &card.payload, agent)];
        let mut resolved =
            CardAudience::resolve_all(conn, workspace_id, &cards, false, usage).await?;
        Ok(resolved.remove(0))
    }

    /// Load one set of facts for each condition used on the page.
    async fn resolve_all(
        conn: &mut PgConnection,
        workspace_id: Uuid,
        cards: &[(&str, &Value, Uuid)],
        claude_enabled: bool,
        usage: AudienceUse,
    ) -> Result<Vec<CardAudience>, DbError> {
        use momo_agent::initiative::{card_connection_id, is_agent_initiated};
        let choices: Vec<_> = cards
            .iter()
            .filter(|(_, p, _)| offers_host_choice(p))
            .map(|&(_, p, agent)| {
                (
                    agent,
                    default_execution_host(p).unwrap_or_default(),
                    p.pointer("/execution/tool")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                )
            })
            .collect();
        let mut eligible =
            eligible_spawn_defaults_in_tx(conn, workspace_id, &choices, claude_enabled)
                .await
                .map_err(t3_to_db)?
                .into_iter();
        let plugins: Vec<_> = cards.iter().filter_map(|(_, p, _)| plugin_id(p)).collect();
        let mut policies = HashMap::new();
        if !plugins.is_empty() {
            let rows: Vec<(String,Value)> = sqlx::query_as(
                "SELECT plugin_id,manifest #> '{momo,serverPolicy}' FROM plugin_registry \
                 WHERE official AND revoked_at IS NULL AND plugin_id=ANY($1) \
                   AND manifest_digest='sha256:' || encode(sha256(convert_to(manifest::text,'UTF8')), 'hex')")
                .bind(plugins).fetch_all(&mut *conn).await?;
            for (id, policy) in rows {
                let roles: Vec<String> =
                    serde_json::from_value(policy["allowedRoles"].clone()).unwrap_or_default();
                policies.insert(id, (policy["installAllowed"] == true, roles));
            }
        }
        let ids: Vec<_> = cards
            .iter()
            .filter(|(_, p, _)| is_agent_initiated(p))
            .filter_map(|(_, p, _)| card_connection_id(p))
            .collect();
        let initiative = InitiativeOwners::load(conn, workspace_id, &ids, usage).await?;
        Ok(cards
            .iter()
            .map(|&(action_type, payload, agent)| {
                let owner = initiative.owner(agent, payload);
                let install = plugin_id(payload).and_then(|id| policies.get(id)).cloned();
                let available = (!offers_host_choice(payload) || eligible.next() == Some(true))
                    && (!is_agent_initiated(payload) || owner.is_some())
                    && (payload["action"]["id"] != momo_agent::actions::ACTION_PLUGIN_INSTALL
                        || install.is_some());
                CardAudience {
                    plan: decider_gate(action_type, payload, true),
                    question: action_type == ACTION_TYPE_QUESTION,
                    target_agent: pinned_target_agent(payload),
                    target_member: pinned_target_member(payload),
                    expression_subject: pinned_expression_subject(payload),
                    available,
                    install,
                    initiative_owner: owner,
                }
            })
            .collect())
    }

    /// May `member_id` approve this card — i.e. would the decision route's gates let
    /// them through? Read-only.
    ///
    /// The caller has already established that the member is an active human in the
    /// approval's channel (the judgment's own joins); this is everything after that.
    pub async fn allows(
        &self,
        conn: &mut PgConnection,
        workspace_id: Uuid,
        member_id: Uuid,
    ) -> Result<bool, DbError> {
        let cards = std::slice::from_ref(self);
        Ok(self.passes(&Standing::read(conn, workspace_id, member_id, cards).await?))
    }

    /// The condition itself, over what was read of the person.
    fn passes(&self, person: &Standing) -> bool {
        if !self.available || self.initiative_owner.is_some_and(|id| id != person.id) {
            return false;
        }
        if let Some((allowed, roles)) = &self.install {
            if !person
                .role
                .is_some_and(|role| install_policy_allows(*allowed, roles, role))
            {
                return false;
            }
        }

        // ---- the role / owner condition ----------------------------------------
        match self.plan {
            GatePlan::ChannelMember => true,
            // Operator is the same owner/admin set (see the module docs).
            GatePlan::Admin | GatePlan::Operator => person.role.is_some_and(|role| role.is_admin()),
            // `invite.create` of an admin.
            GatePlan::Owner => person.role == Some(WorkspaceRole::Owner),
            // The person the card was drawn for, and only them: a card that pinned nobody
            // has nobody to ask (and the route fails it closed).
            GatePlan::RequestingMember => {
                self.target_member == Some(person.id)
                    && (!self.question
                        || person.role.is_some_and(|role| role != WorkspaceRole::Guest))
            }
            // A human, not a guest, within the add policy as it is now and, for a face,
            // that very person. No admin proxy.
            GatePlan::ExpressionAdder => person
                .adder
                .as_ref()
                .is_some_and(|adder| adder.allows(self.expression_subject)),
            // #6651 · ADR-0229 R03 · ADR-0186 v11 Q1: for a personal agent, ONLY the
            // active non-guest owner (non-owner workspace admins are excluded).
            GatePlan::TargetAgent => self
                .target_agent
                .is_some_and(|agent| person.edits.contains(&agent)),
        }
    }

    /// Does this card ask what the person's workspace role is?
    fn asks_the_role(&self) -> bool {
        self.question
            || matches!(
                self.plan,
                GatePlan::Admin | GatePlan::Operator | GatePlan::Owner
            )
    }
}

/// What some cards ask of one person, each read once and only if a card asks it.
struct Standing {
    id: Uuid,
    role: Option<WorkspaceRole>,
    /// The agents they may edit, among the ones the cards are about.
    edits: HashSet<Uuid>,
    adder: Option<Adder>,
}

impl Standing {
    async fn read(
        conn: &mut PgConnection,
        workspace_id: Uuid,
        member_id: Uuid,
        cards: &[CardAudience],
    ) -> Result<Standing, DbError> {
        let role = if cards.iter().any(CardAudience::asks_the_role) {
            momo_auth::active_workspace_role(conn, workspace_id, member_id)
                .await
                .map_err(DbError::from)?
        } else {
            None
        };
        let agents: Vec<Uuid> = cards
            .iter()
            .filter(|card| card.plan == GatePlan::TargetAgent)
            .filter_map(|card| card.target_agent)
            .collect();
        let edits = agents_editable_by_in_tx(conn, workspace_id, &agents, member_id).await?;
        let adder = if cards
            .iter()
            .any(|card| card.plan == GatePlan::ExpressionAdder)
        {
            adder_in_tx(conn, workspace_id, member_id)
                .await
                .map_err(|error| match error {
                    momo_expressions::Error::Db(error) => error,
                    other => DbError::Sqlx(sqlx::Error::Protocol(format!(
                        "expression adder judgment failed: {other}"
                    ))),
                })?
        } else {
            None
        };
        Ok(Standing {
            id: member_id,
            role,
            edits,
            adder,
        })
    }
}

/// May `member_id` approve this card? One-shot form of [`CardAudience`] for a caller
/// with a single person to ask; the judgment, which asks many, resolves the card once.
pub async fn may_approve_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    card: &ApprovalCard,
    member_id: Uuid,
) -> Result<bool, DbError> {
    CardAudience::resolve(conn, workspace_id, card)
        .await?
        .allows(conn, workspace_id, member_id)
        .await
}

/// The ids of the `approvals` that `member_id` may approve: [`may_approve_in_tx`] of each, for
/// the same few statements however many there are.
pub async fn may_approve_each_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    approvals: &[PendingApproval],
    claude_enabled: bool,
    member_id: Uuid,
) -> Result<HashSet<Uuid>, DbError> {
    let cards: Vec<(&str, &Value, Uuid)> = approvals
        .iter()
        .map(|approval| {
            (
                approval.action_type.as_str(),
                &approval.payload,
                approval.requested_by,
            )
        })
        .collect();
    let audiences = CardAudience::resolve_all(
        conn,
        workspace_id,
        &cards,
        claude_enabled,
        AudienceUse::default(),
    )
    .await?;
    let person = Standing::read(conn, workspace_id, member_id, &audiences).await?;
    Ok(approvals
        .iter()
        .zip(&audiences)
        .filter(|(_, audience)| audience.passes(&person))
        .map(|(approval, _)| approval.id)
        .collect())
}

/// `eligible_spawn_defaults_in_tx` can only fail with a database error; anything else
/// would be a new `T3Error` variant this read cannot produce, surfaced as one.
fn t3_to_db(error: T3Error) -> DbError {
    match error {
        T3Error::Db(error) => error,
        other => DbError::Sqlx(sqlx::Error::Protocol(format!(
            "eligible_spawn_defaults_in_tx failed: {other}"
        ))),
    }
}
