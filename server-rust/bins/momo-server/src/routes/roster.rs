//! The workspace roster (B4.1).
//!
//!   `GET /v1/workspaces/{ws}/roster[?kind=&limit=]`
//!   `GET /v1/workspaces/{ws}/members`   (compat alias, same handler)
//!
//! Ports Swift `RosterRoutes` (`RosterRoutes.swift:17-70`). This is the
//! projection that turns an `author_member_id` into a name: without it the web
//! client's `useDirectory` falls back to an empty directory and every message,
//! mention and sidebar row is labelled with a uuid prefix
//! (`docs/planning/2026-08-01-b4-contract-diff.md` D-1). Nothing 404s — the
//! product simply stops saying who is talking, which is why this is the first
//! item in this batch rather than a nice-to-have.
//!
//! Two boundaries this module keeps:
//!   * **The guest narrowing is the query's, not a filter here.** `viewer_is_guest`
//!     is handed to `momo_messaging::list_workspace_roster`, which narrows the
//!     rows *and* the per-member channel counts/ids together. Post-filtering in
//!     Rust would leave the counts describing a workspace the guest cannot see.
//!   * **The channels of a row are the viewer's to see** (#8175): the rooms the viewer is in
//!     and the public ones listed in browse, ids and number alike, for an owner or admin too.
//!     The same query decides it, and `member_rooms_read_doors_pg` holds every read to it.
//!   * **No BYPASSRLS, ever.** Cross-tenant inspection is a platform-admin
//!     surface; this one reads through the ordinary tenant transaction, which is
//!     also why the workspace-role check runs inside it.
//!
//! ## goal SRV-R2 — `paused` on the row
//!
//! An agent list could not draw pause state. The only reader of
//! `agent_profile.paused` was `GET …/agents/{agent}/profile`, which is an
//! owner/agent-owner gate — so a plain member's agent tab got a 403 per agent,
//! and even an owner's tab needed **one request per agent** to render a column.
//! The roster is the list that already exists, so the field goes on the row.
//!
//! It is not a new disclosure, which is why it needs no ADR: mentioning a
//! sleeping agent already posts a **public system line** in the channel saying it
//! is paused (`momo_agent::paused_mention_body`), so every channel member can
//! learn this today by typing an `@`. What stays behind the profile gate is the
//! rest — `instructions`, `enabled_tools`, `triggers` — which is why exactly one
//! boolean crossed the line and not an embedded profile object.
//!
//! ## #4692 — `online` on a human row (ADR-0160 ② 가용성)
//!
//! Each human row carries `online`: does this person have a live connection to the
//! workspace right now. It is the **second input** of the dot a client draws
//! (`f(presenceStatus, online)`, D3); the wire never carries the effective value.
//!
//! Four properties, each of which is the point rather than a detail:
//!   * **It is read from the transport, never stored.** One `presence` call to
//!     Centrifugo ([`momo_ephemeral::PresenceReader`]); no column, no outbox row,
//!     no Postgres write (D1, guard 2).
//!   * **It rides the roster, so it cannot outrun the roster.** The set Centrifugo
//!     returns is only ever *looked up by the rows this query returned*; it is never
//!     iterated into the response. Whatever the guest narrowing in
//!     `list_workspace_roster` hides, availability hides with it, and a connected
//!     person the viewer cannot see leaves no trace in the body (guard 5).
//!   * **Humans only.** An agent row carries no `online` key (D4: 사람은 온라인,
//!     에이전트는 작업 중) — the same shape rule as `paused` and `presenceStatus`.
//!   * **Unknown is not offline.** When the instance has no transport credential or
//!     Centrifugo does not answer, **no row carries the key** and the roster is
//!     otherwise unchanged. Painting people offline because the broker was slow
//!     would be a lie told on the busiest read in the product.
//!
//! The read runs **beside** the Postgres read (`join!`), so a slow broker costs the
//! roster at most `PRESENCE_READ_TIMEOUT` and a healthy one costs it nothing.
//!
//! ## #5814 — suspended people, for an owner or admin who asks (ADR-0128 D3 증보)
//!
//! A request that says `?include=suspended`, from an owner or admin signed in on a
//! person's full app session, also gets the workspace's **suspended humans**, each
//! row saying `status: "suspended"`. Without them a suspension had no way back
//! from the screen: once the profile window closed, nothing listed the person to
//! reopen and reinstate.
//!
//! Both conditions, or the active roster exactly as before ([`roster_status_scope`]):
//!   * **The opt-in.** A request without it gets the same response as before #5814,
//!     whoever sends it, so an app that has not been updated (and does not filter
//!     rows by status) never meets a suspended row. Unknown `include` values are
//!     ignored.
//!   * **The viewer.** Only a person whose workspace role is owner or admin, read
//!     from the database on this request, on a credential that carries
//!     [`FullPersonSession`] — an allow list, so every narrow door (developer
//!     cards, the lock screen, the notification extension, agents, work hosts, and
//!     any door added later) gets the active roster. Anyone else who asks gets the
//!     active roster silently, not an error, so a client may always send it.
//!
//! Seeing is not undoing: an admin sees a suspended owner too, and the reinstate
//! route still refuses that by the role ladder. A suspended row carries no
//! `online`, and `humanCount`/`agentCount` count active rows only, so the numbers
//! mean the same thing for every viewer. Only this route widens; every other
//! caller of the roster query keeps the active-only `list_workspace_roster`.
//!
//! ## #6772 — `defaultIdentity` and `asleep` on the default identity's row
//!
//! A workspace born after #6772 seats its team AI as the default identity (코메토). Its row — and
//! no other — carries `defaultIdentity: true`, read from the two server-written settings keys in
//! the roster's own transaction, and `asleep`: the **recorded** verdict on whether the team AI key
//! opens (server-written key `team_ai_key_opens`, `momo_workspace_actions::team_ai::
//! default_identity_asleep`), read from the same settings snapshot. Every member reads them (the
//! screen draws the sleeping face for everyone), so they ride the roster rather than the
//! operator-only settings bag.
//!
//! **No key row is opened on a reader's request** (security review r1 of #6772, ADR-0201 증보
//! #6774 KM16 ①). The verdict is decided where a workspace's default identity is seated —
//! [`record_seat_time_key_verdict`], once, after the seating transaction commits — and later by the
//! worker's wake-up sweep, which writes the same key. The roster only reads a JSON boolean from
//! `workspace.settings`; when it is absent or not a boolean the row carries no `asleep` key. Every
//! viewer (member, guest, agent token) gets the same value: it says no more than the default
//! identity's own static line already says to whoever calls it.

use std::collections::HashSet;

use axum::extract::{Path, Query, RawQuery, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::{Principal, PrincipalKind};
use momo_db::{sqlx, with_provider_link_admin_readonly_tx, with_tenant_tx};
use momo_ephemeral::OnlineRead;
use momo_messaging::{
    active_workspace_role, clamp_roster_limit, list_workspace_roster_with_status,
    parse_roster_kind_filter, MemberKind, RosterMember, RosterStatusScope, WorkspaceRole,
};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dev_credential::DevCredential;
use crate::dto::{
    DevRosterMemberDto, DevRosterResponse, RosterAgentOverviewDto, RosterAgentOverviewGroupDto,
    RosterAgentOverviewItemDto, RosterAgentSectionDto, RosterMemberDto, RosterQuery,
    WorkspaceRosterResponse,
};
use crate::error::ApiError;
use crate::routes::shared::{agent_tenant_tx, settle_db, workspace_scope, DbRejectable};
use crate::AppState;

/// ADR-0228 · ADR-0229 「아8·아9 · 명부」 (#7424): maximum number of overview cards.
pub const ROSTER_OVERVIEW_MAX_CARDS: usize = 3;

/// Closed five-section partition of visible active agents (ADR-0229 「아8·아9 · 명부」, #7424):
/// 내 컴퓨터 · 우리 공간 · 팀원의 에이전트 · 팀 에이전트 · 다른 곳.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RosterAgentSection {
    LocalMachine,
    OurSpace,
    TeammateAgents,
    TeamAgents,
    External,
}

impl RosterAgentSection {
    pub const ALL: [Self; 5] = [
        Self::LocalMachine,
        Self::OurSpace,
        Self::TeammateAgents,
        Self::TeamAgents,
        Self::External,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LocalMachine => "local_machine",
            Self::OurSpace => "our_space",
            Self::TeammateAgents => "teammate_agents",
            Self::TeamAgents => "team_agents",
            Self::External => "external",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "local_machine" => Some(Self::LocalMachine),
            "our_space" => Some(Self::OurSpace),
            "teammate_agents" => Some(Self::TeammateAgents),
            "team_agents" => Some(Self::TeamAgents),
            "external" => Some(Self::External),
            _ => None,
        }
    }
}

/// Closed three-group overview order (ADR-0229 「아8·아9 · 명부」, #7424):
/// 내 것 (`mine`) → 팀 것 (`team`) → 팀원의 것 (`teammates`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RosterOverviewGroup {
    Mine,
    Team,
    Teammates,
}

impl RosterOverviewGroup {
    pub const ALL: [Self; 3] = [Self::Mine, Self::Team, Self::Teammates];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Mine => "mine",
            Self::Team => "team",
            Self::Teammates => "teammates",
        }
    }
}

/// Parse `?section=` on `GET …/roster`. Blank/absent = no filter; unknown = 400.
pub fn parse_roster_section_filter(
    raw: Option<&str>,
) -> Result<Option<RosterAgentSection>, ApiError> {
    let Some(raw) = raw else { return Ok(None) };
    let normalized = raw.trim().to_lowercase();
    if normalized.is_empty() {
        return Ok(None);
    }
    RosterAgentSection::parse(&normalized)
        .map(Some)
        .ok_or_else(|| {
            ApiError::bad_request(
            "section must be local_machine, our_space, teammate_agents, team_agents, or external",
        )
        })
}

/// Whether `role` may read `section` at all (ADR-0229 R02 · R12, ADR-0193 D26).
/// A guest has no personal local/workspace agent sections (`local_machine`, `our_space`), so
/// asking for them is a permission refusal (`403`), distinct from an empty `200` list.
pub fn section_allowed_for_role(section: RosterAgentSection, role: WorkspaceRole) -> bool {
    match role {
        WorkspaceRole::Owner | WorkspaceRole::Admin | WorkspaceRole::Member => true,
        WorkspaceRole::Guest => !matches!(
            section,
            RosterAgentSection::LocalMachine | RosterAgentSection::OurSpace
        ),
    }
}

/// Assign one active visible agent to exactly one of the five roster sections and one of the
/// three overview groups. Every agent maps to exactly one bucket so it is never counted twice.
pub fn classify_agent_for_roster_view(
    member: &RosterMember,
    facts: Option<&momo_agent::AgentReadFacts>,
    viewer: Uuid,
) -> (RosterAgentSection, RosterOverviewGroup) {
    let owner_id = facts
        .and_then(|f| f.owner.as_ref().map(|(id, _)| *id))
        .or(member.owner_human_id);
    let is_personal = match facts {
        Some(f)
            if f.axes.classification_status
                == momo_agent::AgentClassificationStatus::Classified =>
        {
            f.axes.classification == Some(momo_agent::AgentClassification::Personal)
        }
        Some(f) => f.callable_by == momo_agent::CALLABLE_BY_OWNER_ONLY,
        None => false,
    };
    let execution_place = facts.map(|f| f.axes.execution_place);
    if is_personal && owner_id == Some(viewer) {
        let section = match execution_place {
            Some(momo_agent::AgentExecutionPlace::LocalMachine) => RosterAgentSection::LocalMachine,
            Some(momo_agent::AgentExecutionPlace::ExternalConnection) => {
                RosterAgentSection::External
            }
            _ => RosterAgentSection::OurSpace,
        };
        (section, RosterOverviewGroup::Mine)
    } else if is_personal {
        (
            RosterAgentSection::TeammateAgents,
            RosterOverviewGroup::Teammates,
        )
    } else {
        let section = match execution_place {
            Some(momo_agent::AgentExecutionPlace::ExternalConnection) => {
                RosterAgentSection::External
            }
            _ => RosterAgentSection::TeamAgents,
        };
        (section, RosterOverviewGroup::Team)
    }
}

/// Build the five-section partition and the overview projection over **unique** active agents
/// already narrowed by the reader verdict. Duplicate member rows are deduplicated by `member.id`
/// before any grouping, ordering, or counting.
pub fn build_agent_sections_and_overview(
    members: &[RosterMember],
    facts: &[momo_agent::AgentReadFacts],
    viewer: Uuid,
    viewer_role: WorkspaceRole,
) -> (Vec<RosterAgentSectionDto>, RosterAgentOverviewDto) {
    let mut seen = HashSet::new();
    let mut unique_agents: Vec<&RosterMember> = Vec::new();
    for member in members {
        if member.kind == MemberKind::Agent && member.status == "active" && seen.insert(member.id) {
            unique_agents.push(member);
        }
    }
    unique_agents.sort_by(|a, b| a.handle.cmp(&b.handle).then_with(|| a.id.cmp(&b.id)));

    let mut by_section: [Vec<String>; 5] = Default::default();
    let mut by_group: [Vec<String>; 3] = Default::default();

    for member in &unique_agents {
        let agent_facts = facts.iter().find(|f| f.agent_member_id == member.id);
        let (section, group) = classify_agent_for_roster_view(member, agent_facts, viewer);
        let section_idx = match section {
            RosterAgentSection::LocalMachine => 0,
            RosterAgentSection::OurSpace => 1,
            RosterAgentSection::TeammateAgents => 2,
            RosterAgentSection::TeamAgents => 3,
            RosterAgentSection::External => 4,
        };
        let group_idx = match group {
            RosterOverviewGroup::Mine => 0,
            RosterOverviewGroup::Team => 1,
            RosterOverviewGroup::Teammates => 2,
        };
        let id = member.id.to_string();
        if section_allowed_for_role(section, viewer_role) {
            by_section[section_idx].push(id.clone());
        }
        by_group[group_idx].push(id);
    }

    let sections = RosterAgentSection::ALL
        .iter()
        .enumerate()
        .map(|(idx, section)| {
            let allowed = section_allowed_for_role(*section, viewer_role);
            let ids = if allowed {
                std::mem::take(&mut by_section[idx])
            } else {
                Vec::new()
            };
            RosterAgentSectionDto {
                section: section.as_str(),
                status: if allowed { "ok" } else { "forbidden" },
                count: ids.len(),
                agent_member_ids: ids,
            }
        })
        .collect();

    let mut items = Vec::with_capacity(ROSTER_OVERVIEW_MAX_CARDS);
    let mut groups = Vec::new();
    for (idx, group) in RosterOverviewGroup::ALL.iter().enumerate() {
        let ids = std::mem::take(&mut by_group[idx]);
        if ids.is_empty() {
            continue;
        }
        for id in &ids {
            if items.len() < ROSTER_OVERVIEW_MAX_CARDS {
                items.push(RosterAgentOverviewItemDto {
                    agent_member_id: id.clone(),
                    group: group.as_str(),
                });
            }
        }
        groups.push(RosterAgentOverviewGroupDto {
            group: group.as_str(),
            count: ids.len(),
            agent_member_ids: ids,
        });
    }

    let overview = RosterAgentOverviewDto {
        total_count: unique_agents.len(),
        max_cards: ROSTER_OVERVIEW_MAX_CARDS,
        items,
        groups,
    };
    (sections, overview)
}

impl RosterQuery {
    /// Swift reads `kind` first and `member_kind` as the alias.
    fn kind_raw(&self) -> Option<&str> {
        self.kind.as_deref().or(self.member_kind.as_deref())
    }

    fn limit(&self) -> i64 {
        clamp_roster_limit(self.limit.as_deref().and_then(|raw| raw.parse().ok()))
    }

    /// #5814: did the request opt in to suspended people (`include=suspended`,
    /// one item of a comma-separated list)? Other items are ignored.
    fn include_suspended(&self) -> bool {
        self.include
            .as_deref()
            .is_some_and(|raw| raw.split(',').any(|item| item.trim() == "suspended"))
    }
}

fn roster_dto(member: &RosterMember) -> RosterMemberDto {
    RosterMemberDto {
        ai_consent_targets: None,
        id: member.id.to_string(),
        workspace_id: member.workspace_id.to_string(),
        kind: member.kind.as_db_label().to_string(),
        status: member.status.clone(),
        display_name: member.display_name.clone(),
        handle: member.handle.clone(),
        // ADR-0161 증보: an uploaded avatar wins over the legacy bare column.
        avatar_url: crate::routes::member_avatar::resolved_member_avatar_url(
            member.workspace_id,
            member.id,
            member.avatar_media_id,
            member.avatar_url.as_deref(),
        ),
        role: member.role.map(|role| role.as_db_label().to_string()),
        channel_count: member.channel_count,
        channel_ids: member
            .channel_ids
            .iter()
            .map(|id| id.to_string())
            .collect::<Vec<_>>(),
        capabilities: member.capabilities.clone(),
        origin: member.origin.clone(),
        product: member.product.clone(),
        email: member.email.clone(),
        time_zone: member.time_zone.clone(),
        agent_model: member.agent_model.clone(),
        tagline: member.agent_tagline.clone(),
        role_label: member.agent_role_label.clone(),
        avatar_preset: member.agent_avatar_preset.clone(),
        owner_human_id: member.owner_human_id.map(|id| id.to_string()),
        max_concurrent_runs: member.max_concurrent_runs,
        max_run_steps: member.max_run_steps,
        paused: member.paused,
        // #6772: set by `apply_default_identity` on the one row it names.
        default_identity: None,
        asleep: None,
        presence_status: member
            .presence_status
            .map(|status| status.as_db_label().to_string()),
        status_emoji: member.status_emoji.clone(),
        status_text: member.status_text.clone(),
        dnd_until_ms: member.dnd_until_ms,
        // Availability is not a column: `roster` fills it from the transport after
        // the roster query, for human rows only (`apply_availability`).
        online: None,
        status_expires_at_ms: member.status_expires_at_ms,
        created_at_ms: member.created_at_ms,
        updated_at_ms: member.updated_at_ms,
        brain: None,
        callable_by: None,
        owner: None,
        host_online: None,
        brain_unavailable_reason: None,
        personal_agent: None,
        subscription_retired: None,
        classification: None,
        classification_status: None,
        execution_place: None,
        auth_location: None,
    }
}

/// What this request may say about availability: the broker's answer, or nothing.
///
/// `None` is **unknown**, and it is what every non-answer becomes: an instance with
/// no `CENT_API_*`, a refused connection, a timeout, a body this reader does not
/// understand. It is deliberately not an empty set (see [`OnlineRead`]).
async fn read_availability(
    state: &AppState,
    workspace_id: Uuid,
    kind_filter: Option<MemberKind>,
) -> Option<HashSet<Uuid>> {
    // An agents-only listing has no human row to annotate: do not ask the broker.
    if kind_filter == Some(MemberKind::Agent) {
        return None;
    }
    let reader = state.ephemeral.presence_reader.as_ref()?;
    match reader.online_members(workspace_id).await {
        OnlineRead::Known(members) => Some(members),
        OnlineRead::Unavailable(reason) => {
            tracing::warn!(%reason, "roster availability unavailable; rows carry no `online`");
            None
        }
    }
}

/// Set `online` on a row that may carry it. **A lookup, never a source of rows**:
/// `connected` is only ever asked about a member the roster query returned.
///
/// Humans only (ADR-0160 D4) and only `active` ones — the same predicate the
/// `online:` subscribe rule uses (`momo_messaging::is_active_human_member`), so a
/// person the roster would not list can neither be in the roll-call nor be
/// reported from it.
fn apply_availability(
    dto: &mut RosterMemberDto,
    member: &RosterMember,
    connected: Option<&HashSet<Uuid>>,
) {
    if member.kind != MemberKind::Human || member.status != "active" {
        return;
    }
    if let Some(connected) = connected {
        dto.online = Some(connected.contains(&member.id));
    }
}

/// #5814 — which lifecycle states this viewer's roster carries.
///
/// Suspended humans only when the request **asked** (`include=suspended`) and the
/// viewer is a **person** on a **full app session** ([`FullPersonSession`], an
/// allow list) whose workspace role, read on this request, is owner or admin.
/// Anything else is the active roster: no opt-in (an app that predates it), an
/// agent or a work host whatever its membership row says, and every narrow door.
fn roster_status_scope(
    include_suspended: bool,
    full_person_session: bool,
    kind: PrincipalKind,
    role: WorkspaceRole,
) -> RosterStatusScope {
    if include_suspended && full_person_session && kind == PrincipalKind::Human && role.is_admin() {
        RosterStatusScope::ActiveAndSuspendedHumans
    } else {
        RosterStatusScope::Active
    }
}

/// Apply agent read facts and guest-viewer redaction to one roster row.
///
/// Security review F2 & #6470 M5: a guest sees only what it shares. Liveness is
/// never shown to guests, and when the owner is not itself on the guest's
/// roster, `owner`, `personal_agent`, `execution_place`, and `auth_location`
/// are all cleared together so hidden owner or execution-place details are not
/// disclosed through the additive read fields. The bare `owner_human_id` follows
/// the same rule: it stays only when that owner is on the guest's roster.
fn apply_agent_roster_facts(
    dto: &mut RosterMemberDto,
    facts: &momo_agent::AgentReadFacts,
    viewer: Uuid,
    viewer_is_guest: bool,
    visible_member_ids: &HashSet<Uuid>,
    claude_enabled: bool,
) {
    dto.apply_read_facts(facts, claude_enabled);
    dto.apply_personal_facts(facts, viewer);
    // #6651 (ADR-0229 D1-3 · R04 · ADR-0162 N1 · Acceptance #7): for a
    // `Classified + Personal` agent, strip configured model & execution-knob
    // settings (`agentModel`, `maxConcurrentRuns`, `maxRunSteps`) from every
    // non-owner viewer (both workspace admin and regular teammate), while
    // preserving the public roster display fields (`displayName`, `tagline`,
    // `roleLabel`, `avatarPreset`, `owner`, `classification`, `executionPlace`,
    // `paused`, etc.).
    let is_personal_classified = facts.axes.classification_status
        == momo_agent::AgentClassificationStatus::Classified
        && facts.axes.classification == Some(momo_agent::AgentClassification::Personal);
    if is_personal_classified {
        let viewer_is_owner = facts
            .owner
            .as_ref()
            .is_some_and(|(owner_id, _)| *owner_id == viewer)
            || dto
                .owner_human_id
                .as_deref()
                .is_some_and(|id| Uuid::parse_str(id).ok() == Some(viewer));
        if !viewer_is_owner {
            dto.agent_model = None;
            dto.max_concurrent_runs = None;
            dto.max_run_steps = None;
        }
    }
    if viewer_is_guest {
        dto.host_online = None;
        let owner_visible = dto.owner.as_ref().is_some_and(|owner| {
            Uuid::parse_str(&owner.id).is_ok_and(|id| visible_member_ids.contains(&id))
        });
        if !owner_visible {
            dto.owner = None;
            dto.personal_agent = None;
            dto.execution_place = None;
            dto.auth_location = None;
        }
        // The bare owner id is the same disclosure as the owner object: a guest
        // gets it only when that owner is itself on the guest's roster.
        let owner_id_visible = dto.owner_human_id.as_deref().is_some_and(|owner_id| {
            Uuid::parse_str(owner_id).is_ok_and(|id| visible_member_ids.contains(&id))
        });
        if !owner_id_visible {
            dto.owner_human_id = None;
        }
    }
}

/// #6772: mark the default identity's row — and only it — with `defaultIdentity: true` and, when
/// a verdict is recorded, `asleep`. `default_identity` is the member both server-written settings
/// keys name (`momo_workspace_actions::team_ai::is_default_identity`); `asleep` is the recorded
/// verdict (`momo_workspace_actions::team_ai::default_identity_asleep`).
fn apply_default_identity(
    dto: &mut RosterMemberDto,
    member: &RosterMember,
    default_identity: Option<Uuid>,
    asleep: Option<bool>,
) {
    if member.kind != MemberKind::Agent || default_identity != Some(member.id) {
        return;
    }
    dto.default_identity = Some(true);
    dto.asleep = asleep;
}

/// #6772: is this seat outcome a seat? Logs a failed seat (the audit row is already written, with
/// its SQLSTATE; the log carries no error text).
pub(crate) fn seat_outcome_is_seated(
    outcome: momo_workspace_actions::team_ai::SeatOutcome,
    workspace_id: Uuid,
) -> bool {
    use momo_workspace_actions::team_ai::SeatOutcome;
    match outcome {
        SeatOutcome::Seated { .. } => true,
        SeatOutcome::Failed => {
            tracing::warn!(
                %workspace_id,
                "default identity: seating failed and was rolled back to its savepoint"
            );
            false
        }
        SeatOutcome::AlreadyPresent | SeatOutcome::HandleTaken | SeatOutcome::OwnerNotEligible => {
            false
        }
    }
}

/// #6772: record the first verdict on whether the team AI key opens, for a workspace whose default
/// identity was **just seated** — the caller runs this after the seating transaction committed and
/// only when the seat returned `Seated`, so it happens once per workspace, never on a read. The one
/// caller that repeats it is an admin's own request to seat it (#8164,
/// `routes::default_identity::seat`): each press judges the key again.
///
/// Reads the `provider_link` singleton and its masked state (recorded by the sealing worker) in a
/// short **read-only** transaction and asks [`momo_settings::team_key_opens_from_mask`] with this
/// process's env trio — **no envelope is opened and no master key is used** (#7235, ADR-0228 D4) —
/// then writes the boolean through `momo_workspace_actions::team_ai::record_team_key_opens_in_tx`
/// in a plain tenant transaction. A row sealed before its masked state was recorded is undecided:
/// nothing is written. Only the boolean is kept; nothing is returned or logged, and no provider is
/// called. Any failure leaves the value absent (the roster then says nothing about sleep) and does
/// not fail the request that seated.
///
/// Returns the verdict it decided (#8164: a person who seated the default identity is told at once
/// whether the team key is missing), `None` when it could not decide.
pub(crate) async fn record_seat_time_key_verdict(
    state: &AppState,
    workspace_id: Uuid,
) -> Option<bool> {
    let stored = with_provider_link_admin_readonly_tx(&state.pool, workspace_id, |conn| {
        Box::pin(async move {
            let link = momo_settings::read_link_metadata(conn).await?;
            let mask = momo_settings::read_link_mask(conn).await?;
            Ok((link, mask))
        })
    })
    .await;
    let opens = match stored {
        Ok((link, mask)) => match momo_settings::team_key_opens_from_mask(
            link.as_ref(),
            mask.as_ref(),
            &state.settings.env_provider,
        ) {
            Some(opens) => opens,
            None => {
                tracing::info!("default identity: team key masked state not recorded; no verdict");
                return None;
            }
        },
        Err(error) => {
            tracing::warn!(error = %error, "default identity: team key read failed; no verdict recorded");
            return None;
        }
    };
    let written = with_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            momo_workspace_actions::team_ai::record_team_key_opens_in_tx(conn, workspace_id, opens)
                .await
        })
    })
    .await;
    if let Err(error) = written {
        tracing::warn!(error = %error, "default identity: verdict write failed; no verdict recorded");
    }
    Some(opens)
}

/// What the roster's tenant transaction reads: the rows, their agent facts, the viewer's active
/// workspace role, and the default identity with its recorded `asleep` (#6772).
type RosterRead = (
    Vec<RosterMember>,
    Vec<momo_agent::AgentReadFacts>,
    WorkspaceRole,
    Option<Uuid>,
    Option<bool>,
    Option<super::ai_consent::RosterTargets>,
);

/// ADR-0216 증보 D28 · I-13: one roster row as a developer token reads it — built field by field
/// from the stored row, so a column added to the app's roster stays off this one.
fn dev_roster_dto(member: &RosterMember) -> DevRosterMemberDto {
    let agent = member.kind == MemberKind::Agent;
    DevRosterMemberDto {
        id: member.id.to_string(),
        kind: member.kind.as_db_label().to_string(),
        display_name: member.display_name.clone(),
        handle: member.handle.clone(),
        role: member.role.map(|role| role.as_db_label().to_string()),
        tagline: member.agent_tagline.clone().filter(|_| agent),
        role_label: member.agent_role_label.clone().filter(|_| agent),
        paused: member.paused.filter(|_| agent),
    }
}

/// The only query keys a developer token's roster read carries (증보 D18 5 · D28).
const DEV_ROSTER_QUERY_KEYS: [&str; 2] = ["kind", "limit"];

/// L19 for a developer token (증보 D28): active members only (never the suspended, whatever the
/// query asks), no presence read, the narrowed rows. A token limited to chosen channels cannot
/// carry this scope (D15); refused here as well, before the database.
pub(crate) async fn dev_roster(
    state: &AppState,
    principal: &Principal,
    workspace_id: Uuid,
    credential: &DevCredential,
    raw_query: Option<&str>,
    query: &RosterQuery,
) -> Result<Json<DevRosterResponse>, ApiError> {
    let outside = raw_query
        .unwrap_or("")
        .split('&')
        .filter(|pair| !pair.is_empty())
        .any(|pair| !DEV_ROSTER_QUERY_KEYS.contains(&pair.split('=').next().unwrap_or(pair)));
    if outside {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            "dev_field_not_allowed",
            "a developer token may read the roster only with kind and limit",
        ));
    }
    if credential.is_channel_restricted() {
        return Err(ApiError::forbidden(
            "a connection limited to chosen channels cannot read the roster",
        ));
    }
    let kind_filter = parse_roster_kind_filter(query.kind_raw())
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;
    let limit = query.limit();
    let member_id = principal.member_id;
    let outcome: DbRejectable<Vec<RosterMember>> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(role) = active_workspace_role(conn, workspace_id, member_id).await? else {
                    return Ok(Err(ApiError::forbidden("not a workspace member")));
                };
                let members = list_workspace_roster_with_status(
                    conn,
                    workspace_id,
                    member_id,
                    role == WorkspaceRole::Guest,
                    kind_filter,
                    limit,
                    RosterStatusScope::Active,
                )
                .await?;
                Ok(Ok(members))
            })
        })
        .await;
    let members = settle_db("roster.dev", outcome)?;
    let active = |kind: MemberKind| {
        members
            .iter()
            .filter(|member| member.kind == kind && member.status == "active")
            .count()
    };
    Ok(Json(DevRosterResponse {
        human_count: active(MemberKind::Human),
        agent_count: active(MemberKind::Agent),
        members: members
            .iter()
            .filter(|member| member.status == "active")
            .map(dev_roster_dto)
            .collect(),
    }))
}

pub async fn roster(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    Query(query): Query<RosterQuery>,
    // ADR-0216 증보 D28: present only for a developer token, and only able to narrow.
    dev_credential: Option<Extension<DevCredential>>,
    RawQuery(raw_query): RawQuery,
) -> Result<Response, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    if let Some(Extension(credential)) = dev_credential {
        let narrowed = dev_roster(
            &state,
            &principal,
            workspace_id,
            &credential,
            raw_query.as_deref(),
            &query,
        )
        .await?;
        return Ok(narrowed.into_response());
    }
    // Refused before the transaction opens: an unparseable filter is a client
    // fault, and answering it with the full roster would silently widen the
    // question that was asked.
    let kind_filter = parse_roster_kind_filter(query.kind_raw())
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;
    let section_filter = parse_roster_section_filter(query.section.as_deref())?;
    let limit = query.limit();
    let viewer = principal.member_id;
    let viewer_kind = principal.kind;
    let full_person_session = full_person_session.is_some();
    let include_suspended = query.include_suspended();

    let consent = super::ai_consent::Config::from_state(&state);
    let roster_read = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            let Some(role) = active_workspace_role(conn, workspace_id, principal.member_id).await?
            else {
                return Ok(Err(ApiError::forbidden("not a workspace member")));
            };
            if let Some(section) = section_filter {
                if !section_allowed_for_role(section, role) {
                    return Ok(Err(ApiError::coded(
                        StatusCode::FORBIDDEN,
                        "roster_section_forbidden",
                        "not allowed to read this agent roster section",
                    )));
                }
            }
            let members = list_workspace_roster_with_status(
                conn,
                workspace_id,
                principal.member_id,
                role == WorkspaceRole::Guest,
                kind_filter,
                limit,
                roster_status_scope(include_suspended, full_person_session, viewer_kind, role),
            )
            .await?;
            // #3392 AIH-2 — the read contract for the agents this viewer may
            // see (the guest narrowing above already decided which). Same
            // transaction, so a row and its facts are one snapshot.
            let agent_ids: Vec<uuid::Uuid> = members
                .iter()
                .filter(|member| member.kind == MemberKind::Agent)
                .map(|member| member.id)
                .collect();
            let facts =
                momo_agent::load_agent_read_facts_in_tx(conn, workspace_id, &agent_ids).await?;
            // #6772: the default identity, from the server-written settings keys, in the same
            // snapshot as the rows.
            let settings: Option<serde_json::Value> =
                sqlx::query_scalar("SELECT settings FROM workspace WHERE id = $1")
                    .bind(workspace_id)
                    .fetch_optional(&mut *conn)
                    .await?;
            let default_identity = settings.as_ref().and_then(|settings| {
                agent_ids
                    .iter()
                    .copied()
                    .find(|id| momo_workspace_actions::team_ai::is_default_identity(settings, *id))
            });
            // The recorded verdict only (see the module docs): no key row is read here.
            let asleep = default_identity
                .and(settings.as_ref())
                .and_then(momo_workspace_actions::team_ai::default_identity_asleep);
            let targets = if !agent_ids.is_empty() && full_person_session {
                consent
                    .roster_in_tx(conn, workspace_id, viewer, &agent_ids)
                    .await?
            } else {
                None
            };
            Ok(Ok((
                members,
                facts,
                role,
                default_identity,
                asleep,
                targets,
            )))
        })
    });
    // Beside the Postgres read, not after it (see the module docs).
    let (outcome, connected) = tokio::join!(
        roster_read,
        read_availability(&state, workspace_id, kind_filter)
    );
    let outcome: DbRejectable<RosterRead> = outcome;

    let claude_enabled = state.agent_port.config.claude_subscription_agents_enabled;
    let (members, facts, viewer_role, default_identity, asleep, mut targets) =
        settle_db("roster.list", outcome)?;
    let viewer_is_guest = viewer_role == WorkspaceRole::Guest;
    // Compute visible member set BEFORE optional section filtering so guest owner-redaction still
    // knows which humans the guest shares a channel with.
    let visible_member_ids: HashSet<Uuid> = members.iter().map(|m| m.id).collect();
    // Deduplicate by member id so a member reachable through multiple channels is always listed
    // and counted once (ADR-0229 「아8·아9 · 명부」).
    let mut seen_ids = HashSet::with_capacity(members.len());
    let unique_members: Vec<&RosterMember> = members
        .iter()
        .filter(|member| seen_ids.insert(member.id))
        .collect();
    let filtered_members: Vec<&RosterMember> = match section_filter {
        Some(wanted) => unique_members
            .iter()
            .copied()
            .filter(|member| {
                if member.kind != MemberKind::Agent || member.status != "active" {
                    return false;
                }
                let agent_facts = facts.iter().find(|f| f.agent_member_id == member.id);
                classify_agent_for_roster_view(member, agent_facts, viewer).0 == wanted
            })
            .collect(),
        None => unique_members,
    };
    // Active rows only (#5814): a suspended row in an owner/admin view is listed,
    // not counted, so the counts mean the same thing for every viewer.
    let human_count = filtered_members
        .iter()
        .filter(|member| member.kind == MemberKind::Human && member.status == "active")
        .count();
    let agent_count = filtered_members
        .iter()
        .filter(|member| member.kind == MemberKind::Agent && member.status == "active")
        .count();
    // Additive sections + overview are omitted for guests (zero field growth for guests) and for
    // human-only queries.
    let (agent_sections, agent_overview) = if !viewer_is_guest
        && kind_filter != Some(MemberKind::Human)
    {
        let section_source: Vec<RosterMember> = filtered_members.iter().copied().cloned().collect();
        let (sections, overview) =
            build_agent_sections_and_overview(&section_source, &facts, viewer, viewer_role);
        (Some(sections), Some(overview))
    } else {
        (None, None)
    };
    Ok(Json(WorkspaceRosterResponse {
        members: filtered_members
            .iter()
            .map(|member| {
                let mut dto = roster_dto(member);
                if member.kind == MemberKind::Agent {
                    dto.ai_consent_targets = targets
                        .as_mut()
                        .map(|t| t.remove(&member.id).unwrap_or_default());
                }
                apply_availability(&mut dto, member, connected.as_ref());
                apply_default_identity(&mut dto, member, default_identity, asleep);
                if let Some(facts) = facts.iter().find(|f| f.agent_member_id == member.id) {
                    apply_agent_roster_facts(
                        &mut dto,
                        facts,
                        viewer,
                        viewer_is_guest,
                        &visible_member_ids,
                        claude_enabled,
                    );
                }
                dto
            })
            .collect(),
        human_count,
        agent_count,
        agent_sections,
        agent_overview,
    })
    .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_messaging::{PresenceStatus, ROSTER_LIMIT_DEFAULT, ROSTER_LIMIT_MAX};
    use uuid::Uuid;

    fn query(kind: Option<&str>, member_kind: Option<&str>, limit: Option<&str>) -> RosterQuery {
        RosterQuery {
            kind: kind.map(str::to_string),
            member_kind: member_kind.map(str::to_string),
            limit: limit.map(str::to_string),
            include: None,
            section: None,
        }
    }

    /// #6772: `defaultIdentity` and `asleep` land on the one agent row the settings keys name, and
    /// on no other row. `asleep` that could not be decided is absent, not `false`.
    #[test]
    fn the_default_identity_marks_only_its_own_row() {
        let cometto = member(MemberKind::Agent);
        let mut other_agent = member(MemberKind::Agent);
        other_agent.id = Uuid::from_u128(99);
        let person = member(MemberKind::Human);

        for asleep in [Some(true), Some(false)] {
            let mut dto = roster_dto(&cometto);
            apply_default_identity(&mut dto, &cometto, Some(cometto.id), asleep);
            let json = serde_json::to_value(&dto).expect("serialize");
            assert_eq!(json["defaultIdentity"], serde_json::json!(true), "{json}");
            assert_eq!(json["asleep"], serde_json::json!(asleep), "{json}");
        }

        let mut undecided = roster_dto(&cometto);
        apply_default_identity(&mut undecided, &cometto, Some(cometto.id), None);
        let json = serde_json::to_value(&undecided).expect("serialize");
        assert_eq!(json["defaultIdentity"], serde_json::json!(true));
        assert!(json.get("asleep").is_none(), "unknown is not false: {json}");

        for (row, label) in [(&other_agent, "another agent"), (&person, "a person")] {
            let mut dto = roster_dto(row);
            apply_default_identity(&mut dto, row, Some(cometto.id), Some(true));
            let json = serde_json::to_value(&dto).expect("serialize");
            assert!(json.get("defaultIdentity").is_none(), "{label}: {json}");
            assert!(json.get("asleep").is_none(), "{label}: {json}");
        }

        let mut no_identity = roster_dto(&cometto);
        apply_default_identity(&mut no_identity, &cometto, None, Some(true));
        let json = serde_json::to_value(&no_identity).expect("serialize");
        assert!(json.get("defaultIdentity").is_none(), "{json}");
        assert!(json.get("asleep").is_none(), "{json}");
    }

    #[test]
    fn the_roster_limit_falls_back_rather_than_rejecting() {
        assert_eq!(query(None, None, None).limit(), ROSTER_LIMIT_DEFAULT);
        assert_eq!(
            query(None, None, Some("nope")).limit(),
            ROSTER_LIMIT_DEFAULT,
            "Swift's `Int($0) ?? 200` never 400s on a bad limit"
        );
        assert_eq!(query(None, None, Some("40")).limit(), 40);
        assert_eq!(query(None, None, Some("99999")).limit(), ROSTER_LIMIT_MAX);
    }

    #[test]
    fn both_kind_spellings_are_accepted_and_kind_wins() {
        assert_eq!(query(Some("agent"), None, None).kind_raw(), Some("agent"));
        assert_eq!(query(None, Some("human"), None).kind_raw(), Some("human"));
        assert_eq!(
            query(Some("agent"), Some("human"), None).kind_raw(),
            Some("agent"),
            "Swift reads `kind` first"
        );
    }

    fn member(kind: MemberKind) -> RosterMember {
        RosterMember {
            id: Uuid::from_u128(1),
            workspace_id: Uuid::from_u128(2),
            kind,
            status: "active".into(),
            display_name: "김인턴".into(),
            handle: "intern".into(),
            avatar_url: None,
            avatar_media_id: None,
            role: Some(WorkspaceRole::Member),
            channel_count: 2,
            channel_ids: vec![Uuid::from_u128(3), Uuid::from_u128(4)],
            capabilities: vec![],
            product: None,
            origin: (kind == MemberKind::Agent).then(|| "local".to_string()),
            email: None,
            time_zone: None,
            agent_model: None,
            agent_tagline: None,
            agent_role_label: None,
            agent_avatar_preset: None,
            owner_human_id: None,
            max_concurrent_runs: None,
            max_run_steps: None,
            // The query projects NULL for a human and a boolean for an agent
            // (`CASE WHEN m.kind = 'agent' …`), so the fixture mirrors that
            // rather than defaulting both kinds to the same thing.
            paused: (kind == MemberKind::Agent).then_some(false),
            // Presence is the mirror image: a human carries a declared status,
            // an agent carries NULL here (프레즌스 사람 전용, ADR-0160 D4).
            presence_status: (kind == MemberKind::Human).then_some(PresenceStatus::Auto),
            status_emoji: None,
            status_text: None,
            dnd_until_ms: None,
            status_expires_at_ms: None,
            created_at_ms: 1_700_000_000_000,
            updated_at_ms: 1_700_000_000_001,
        }
    }

    /// The web client drops any roster row that fails `isRosterMember`
    /// (`lib/api.ts:91-108`). Every key that validator requires must therefore
    /// be present even when it is empty — an omitted `capabilities: []` deletes
    /// the member from the timeline's name table instead of showing them with no
    /// capabilities.
    #[test]
    fn an_empty_agent_row_still_carries_every_key_the_client_validates() {
        let json = serde_json::to_value(roster_dto(&member(MemberKind::Agent))).expect("serialize");
        for required in [
            "id",
            "workspaceId",
            "kind",
            "status",
            "displayName",
            "handle",
            "channelCount",
            "channelIds",
            "capabilities",
            "createdAtMs",
            "updatedAtMs",
        ] {
            assert!(
                json.get(required).is_some(),
                "`{required}` is required by isRosterMember: {json}"
            );
        }
        assert_eq!(json["kind"], "agent");
        assert_eq!(json["origin"], "local");
        assert_eq!(json["capabilities"].as_array().expect("array").len(), 0);
        assert_eq!(json["channelIds"].as_array().expect("array").len(), 2);
        // Null optionals are omitted, matching Swift's `encodeIfPresent`.
        assert!(json.get("avatarUrl").is_none(), "{json}");
        assert!(json.get("email").is_none(), "{json}");
        assert!(json.get("ownerHumanId").is_none(), "{json}");
    }

    /// A human row must never grow an agent's origin label: the sidebar splits
    /// people from agents on `kind`, and `origin` is what the agent hub reads to
    /// say where an agent came from.
    #[test]
    fn a_human_row_carries_no_agent_origin() {
        let json = serde_json::to_value(roster_dto(&member(MemberKind::Human))).expect("serialize");
        assert_eq!(json["kind"], "human");
        assert!(json.get("origin").is_none(), "{json}");
        assert_eq!(json["role"], "member");
    }

    /// ADR-0160 D4: 프레즌스 is 사람 전용. A human row carries `presenceStatus`,
    /// an agent row omits it entirely — the exact mirror of how `paused` is
    /// agent-only. A booting client reads a co-member's declared status from this
    /// field without a second request.
    #[test]
    fn only_a_human_row_reports_presence_status() {
        let human =
            serde_json::to_value(roster_dto(&member(MemberKind::Human))).expect("serialize");
        assert_eq!(
            human["presenceStatus"],
            serde_json::json!("auto"),
            "a person carries their declared status: {human}"
        );

        let mut away = member(MemberKind::Human);
        away.presence_status = Some(PresenceStatus::Away);
        let away = serde_json::to_value(roster_dto(&away)).expect("serialize");
        assert_eq!(away["presenceStatus"], serde_json::json!("away"));

        let agent =
            serde_json::to_value(roster_dto(&member(MemberKind::Agent))).expect("serialize");
        assert!(
            agent.get("presenceStatus").is_none(),
            "an agent has no declared presence, its liveness is agent_run: {agent}"
        );
        assert!(agent.get("statusEmoji").is_none(), "{agent}");
        assert!(agent.get("statusText").is_none(), "{agent}");
    }

    #[test]
    fn a_human_custom_status_is_omitted_when_empty_and_present_when_set() {
        let empty =
            serde_json::to_value(roster_dto(&member(MemberKind::Human))).expect("serialize");
        assert!(empty.get("statusEmoji").is_none(), "{empty}");
        assert!(empty.get("statusText").is_none(), "{empty}");

        let mut busy = member(MemberKind::Human);
        busy.status_emoji = Some("📅".into());
        busy.status_text = Some("회의 중".into());
        busy.status_expires_at_ms = Some(1_700_000_000_000);
        let json = serde_json::to_value(roster_dto(&busy)).expect("serialize");
        assert_eq!(json["statusEmoji"], "📅");
        assert_eq!(json["statusText"], "회의 중");
        assert_eq!(json["statusExpiresAtMs"], 1_700_000_000_000i64);
    }

    /// goal SRV-R2: an agent row always carries `paused`, **including when it is
    /// `false`**, and a human row never does.
    ///
    /// The `false` case is the load-bearing one. A list that draws a sleep badge
    /// has to tell "this agent is awake" apart from "this server does not report
    /// pause state", and `skip_serializing_if` on a plain `bool` would have
    /// collapsed the two — leaving a paused agent looking awake on any row whose
    /// profile happened to be default.
    #[test]
    fn only_an_agent_row_reports_paused_and_it_reports_false_too() {
        let awake =
            serde_json::to_value(roster_dto(&member(MemberKind::Agent))).expect("serialize");
        assert_eq!(
            awake["paused"],
            serde_json::json!(false),
            "an awake agent says so explicitly, rather than omitting the key: {awake}"
        );

        let mut asleep = member(MemberKind::Agent);
        asleep.paused = Some(true);
        let asleep = serde_json::to_value(roster_dto(&asleep)).expect("serialize");
        assert_eq!(asleep["paused"], serde_json::json!(true));

        let human =
            serde_json::to_value(roster_dto(&member(MemberKind::Human))).expect("serialize");
        assert!(
            human.get("paused").is_none(),
            "a person is not a thing that can be paused: {human}"
        );
    }

    /// #5814: suspended humans only for a request that opted in, from a person on
    /// a full app session whose role is owner or admin — every principal kind ×
    /// role × opt-in × full session or not.
    #[test]
    fn only_an_opted_in_owner_or_admin_person_on_a_full_session_gets_suspended_rows() {
        use WorkspaceRole::{Admin, Guest, Member, Owner};
        for kind in [
            PrincipalKind::Human,
            PrincipalKind::Agent,
            PrincipalKind::WorkHost,
        ] {
            // No `_` arm: a new principal kind fails this build until it is placed.
            let person = match kind {
                PrincipalKind::Human => true,
                PrincipalKind::Agent | PrincipalKind::WorkHost => false,
            };
            for role in [Owner, Admin, Member, Guest] {
                let manages = match role {
                    Owner | Admin => true,
                    Member | Guest => false,
                };
                for include in [false, true] {
                    for full in [false, true] {
                        let expected = if include && full && person && manages {
                            RosterStatusScope::ActiveAndSuspendedHumans
                        } else {
                            RosterStatusScope::Active
                        };
                        assert_eq!(
                            roster_status_scope(include, full, kind, role),
                            expected,
                            "{kind:?} {role:?} include={include} full_session={full}"
                        );
                    }
                }
            }
        }
    }

    /// #5814: the opt-in is one item of a comma-separated list, matched exactly;
    /// anything else (absent, empty, unknown, a near miss) is no opt-in.
    #[test]
    fn include_suspended_is_an_exact_item_of_the_list() {
        let with = |raw: Option<&str>| RosterQuery {
            include: raw.map(str::to_string),
            ..RosterQuery::default()
        };
        for (raw, expected) in [
            (None, false),
            (Some(""), false),
            (Some("suspended"), true),
            (Some("everything,suspended"), true),
            (Some("suspended, everything"), true),
            (Some(" suspended "), true),
            (Some("everything"), false),
            (Some("Suspended"), false),
            (Some("suspended_people"), false),
            (Some("deleted,invited"), false),
        ] {
            assert_eq!(with(raw).include_suspended(), expected, "{raw:?}");
        }
    }

    /// #5814: a suspended row in the owner/admin view never carries `online`,
    /// even when the broker says the account is connected.
    #[test]
    fn a_suspended_row_carries_no_availability() {
        let mut suspended = member(MemberKind::Human);
        suspended.status = "suspended".into();
        let connected = HashSet::from([suspended.id]);
        let mut dto = roster_dto(&suspended);
        apply_availability(&mut dto, &suspended, Some(&connected));
        assert_eq!(dto.online, None);

        let active = member(MemberKind::Human);
        let mut dto = roster_dto(&active);
        apply_availability(&mut dto, &active, Some(&connected));
        assert_eq!(
            dto.online,
            Some(true),
            "the same lookup does fill an active row"
        );
    }

    /// #6470 (Acceptance #7 · M5 · L1): exercises the production
    /// `apply_agent_roster_facts` path directly and asserts that when an agent's
    /// owner is hidden from a guest viewer, `owner`, `personalAgent`,
    /// `hostOnline`, `executionPlace`, and `authLocation` are all omitted while
    /// non-guest viewers (and guests who share a room with the owner) still
    /// receive `executionPlace` and `authLocation`.
    #[test]
    fn guest_roster_hides_execution_place_and_auth_location_when_owner_is_not_visible() {
        let owner_id = Uuid::from_u128(0xABCD_1234);
        let owner_name = "비공개주인이름";
        let viewer_guest = Uuid::from_u128(0x9999);
        let viewer_member = Uuid::from_u128(0x8888);
        let mut agent_row = member(MemberKind::Agent);
        agent_row.owner_human_id = Some(owner_id);
        let facts = momo_agent::AgentReadFacts {
            agent_member_id: agent_row.id,
            brain: momo_agent::AgentBrain::Subscription,
            callable_by: momo_agent::CALLABLE_BY_OWNER_ONLY,
            owner: Some((owner_id, owner_name.to_string())),
            host_online: Some(true),
            subscription_harness: Some(momo_agent::SubscriptionHarness::Codex),
            personal: Some(momo_agent::PersonalAgentFacts {
                harness: momo_agent::SubscriptionHarness::Codex,
                enabled: true,
            }),
            subscription_retired: false,
            axes: momo_agent::AgentReadAxes {
                classification: Some(momo_agent::AgentClassification::Personal),
                classification_status: momo_agent::AgentClassificationStatus::Classified,
                invocation_scope: momo_agent::AgentInvocationScope::OwnerOnly,
                execution_place: momo_agent::AgentExecutionPlace::LocalMachine,
                auth_location: momo_agent::AgentAuthLocation::LocalDevice,
            },
            co_managing_owner_id: Some(owner_id),
        };

        // 1. Guest whose visible roster does NOT include the owner:
        //    owner, personalAgent, hostOnline, executionPlace, authLocation are all omitted.
        let guest_visible_without_owner = HashSet::from([viewer_guest, agent_row.id]);
        let mut guest_hidden = roster_dto(&agent_row);
        apply_agent_roster_facts(
            &mut guest_hidden,
            &facts,
            viewer_guest,
            true,
            &guest_visible_without_owner,
            true,
        );
        let wire = serde_json::to_value(&guest_hidden).expect("serialize");
        assert_eq!(wire["classification"], "personal");
        assert_eq!(wire["classificationStatus"], "classified");
        assert!(wire.get("owner").is_none(), "{wire}");
        assert!(wire.get("ownerHumanId").is_none(), "{wire}");
        assert!(wire.get("personalAgent").is_none(), "{wire}");
        assert!(wire.get("hostOnline").is_none(), "{wire}");
        assert!(
            wire.get("executionPlace").is_none(),
            "guest without visible owner must not see executionPlace: {wire}"
        );
        assert!(
            wire.get("authLocation").is_none(),
            "guest without visible owner must not see authLocation: {wire}"
        );
        let serialized = wire.to_string();
        assert!(!serialized.contains(owner_name), "{serialized}");
        assert!(!serialized.contains(&owner_id.to_string()), "{serialized}");

        // 2. Guest whose visible roster DOES include the owner (#6521 positive control):
        //    owner, ownerHumanId, personalAgent, executionPlace, and authLocation remain
        //    visible, while hostOnline remains hidden.
        let guest_visible_with_owner = HashSet::from([viewer_guest, agent_row.id, owner_id]);
        let mut guest_shared = roster_dto(&agent_row);
        apply_agent_roster_facts(
            &mut guest_shared,
            &facts,
            viewer_guest,
            true,
            &guest_visible_with_owner,
            true,
        );
        let shared_wire = serde_json::to_value(&guest_shared).expect("serialize");
        assert_eq!(
            shared_wire["owner"]["id"],
            owner_id.to_string(),
            "{shared_wire}"
        );
        assert_eq!(
            shared_wire["owner"]["displayName"], owner_name,
            "{shared_wire}"
        );
        assert_eq!(
            shared_wire["ownerHumanId"],
            owner_id.to_string(),
            "{shared_wire}"
        );
        assert!(shared_wire.get("personalAgent").is_some(), "{shared_wire}");
        assert!(shared_wire.get("hostOnline").is_none(), "{shared_wire}");
        assert_eq!(shared_wire["executionPlace"], "local_machine");
        assert_eq!(shared_wire["authLocation"], "local_device");

        // 3. Regular workspace member sees all additive read fields.
        let member_visible = HashSet::from([viewer_member, agent_row.id, owner_id]);
        let mut member_dto = roster_dto(&agent_row);
        apply_agent_roster_facts(
            &mut member_dto,
            &facts,
            viewer_member,
            false,
            &member_visible,
            true,
        );
        let member_wire = serde_json::to_value(&member_dto).expect("serialize");
        assert_eq!(member_wire["executionPlace"], "local_machine");
        assert_eq!(member_wire["authLocation"], "local_device");
        assert_eq!(member_wire["hostOnline"], true);
    }

    /// #6651 (Acceptance #7): reading the same personal agent as owner,
    /// non-owner workspace admin, and regular member strips hidden model &
    /// execution settings (`agentModel`, `maxConcurrentRuns`, `maxRunSteps`)
    /// from admin and member responses while preserving display fields and
    /// leaving team agents untouched.
    #[test]
    fn personal_agent_roster_hides_model_and_run_limits_from_non_owners_only() {
        let owner_id = Uuid::from_u128(0x1111);
        let admin_id = Uuid::from_u128(0x2222);
        let member_id = Uuid::from_u128(0x3333);

        let mut personal_row = member(MemberKind::Agent);
        personal_row.owner_human_id = Some(owner_id);
        personal_row.agent_model = Some("claude-sonnet-secret-model".into());
        personal_row.agent_tagline = Some("개인 비서 소개".into());
        personal_row.agent_role_label = Some("개인 도우미".into());
        personal_row.agent_avatar_preset = Some("preset-fox".into());
        personal_row.max_concurrent_runs = Some(2);
        personal_row.max_run_steps = Some(12);

        let personal_facts = momo_agent::AgentReadFacts {
            agent_member_id: personal_row.id,
            brain: momo_agent::AgentBrain::PersonalKey,
            callable_by: momo_agent::CALLABLE_BY_OWNER_ONLY,
            owner: Some((owner_id, "주인".into())),
            host_online: None,
            subscription_harness: None,
            personal: None,
            subscription_retired: false,
            axes: momo_agent::AgentReadAxes {
                classification: Some(momo_agent::AgentClassification::Personal),
                classification_status: momo_agent::AgentClassificationStatus::Classified,
                invocation_scope: momo_agent::AgentInvocationScope::OwnerOnly,
                execution_place: momo_agent::AgentExecutionPlace::SharedRunner,
                auth_location: momo_agent::AgentAuthLocation::ServerVault,
            },
            co_managing_owner_id: None,
        };
        let visible = HashSet::from([owner_id, admin_id, member_id, personal_row.id]);

        // Owner keeps model & run settings plus display fields.
        let mut owner_dto = roster_dto(&personal_row);
        apply_agent_roster_facts(
            &mut owner_dto,
            &personal_facts,
            owner_id,
            false,
            &visible,
            true,
        );
        let owner_wire = serde_json::to_value(&owner_dto).expect("owner json");
        assert_eq!(owner_wire["agentModel"], "claude-sonnet-secret-model");
        assert_eq!(owner_wire["maxConcurrentRuns"], 2);
        assert_eq!(owner_wire["maxRunSteps"], 12);
        assert_eq!(owner_wire["tagline"], "개인 비서 소개");
        assert_eq!(owner_wire["roleLabel"], "개인 도우미");
        assert_eq!(owner_wire["avatarPreset"], "preset-fox");

        // Non-owner admin and regular teammate: hidden model/config fields are 0, display fields remain.
        for (label, viewer) in [("non-owner admin", admin_id), ("regular member", member_id)] {
            let mut dto = roster_dto(&personal_row);
            apply_agent_roster_facts(&mut dto, &personal_facts, viewer, false, &visible, true);
            let wire = serde_json::to_value(&dto).expect("viewer json");
            assert!(
                wire.get("agentModel").is_none(),
                "{label} must not receive agentModel: {wire}"
            );
            assert!(
                wire.get("maxConcurrentRuns").is_none(),
                "{label} must not receive maxConcurrentRuns: {wire}"
            );
            assert!(
                wire.get("maxRunSteps").is_none(),
                "{label} must not receive maxRunSteps: {wire}"
            );
            assert_eq!(wire["displayName"], "김인턴");
            assert_eq!(wire["tagline"], "개인 비서 소개");
            assert_eq!(wire["roleLabel"], "개인 도우미");
            assert_eq!(wire["avatarPreset"], "preset-fox");
            assert_eq!(wire["classification"], "personal");
        }

        // Regression control: Team agent keeps `agentModel` for non-owner viewers.
        let team_facts = momo_agent::AgentReadFacts {
            axes: momo_agent::AgentReadAxes {
                classification: Some(momo_agent::AgentClassification::Team),
                ..personal_facts.axes
            },
            ..personal_facts
        };
        let mut team_for_member = roster_dto(&personal_row);
        apply_agent_roster_facts(
            &mut team_for_member,
            &team_facts,
            member_id,
            false,
            &visible,
            true,
        );
        let team_wire = serde_json::to_value(&team_for_member).expect("team json");
        assert_eq!(team_wire["agentModel"], "claude-sonnet-secret-model");
    }

    /// #6772 security review r1: the roster opens no key row on a reader's request. The only
    /// key-row read in this file is the seat-time verdict, and it uses the read-only door.
    #[test]
    fn the_roster_read_opens_no_key_row() {
        let source = include_str!("roster.rs");
        let read_write_door = concat!("with_provider_link", "_admin_tx(");
        let gucs = concat!("app.provider_link", "_admin");
        for (number, line) in source.lines().enumerate() {
            let code = line.trim_start();
            if code.starts_with("//") {
                continue;
            }
            assert!(
                !code.contains(read_write_door),
                "line {}: {line}",
                number + 1
            );
            assert!(!code.contains(gucs), "line {}: {line}", number + 1);
        }
        let handler = source
            .split("pub async fn roster(")
            .nth(1)
            .and_then(|rest| rest.split("#[cfg(test)]").next())
            .expect("the roster handler");
        for forbidden in [
            concat!("with_provider_link", "_admin_readonly_tx"),
            concat!("record_seat_time", "_key_verdict"),
            concat!("team_key", "_opens"),
            concat!("read", "_link"),
        ] {
            assert!(
                !handler.contains(forbidden),
                "the roster handler calls {forbidden}"
            );
        }
    }

    fn agent_row_with_id(id: Uuid, handle: &str, owner: Option<Uuid>) -> RosterMember {
        let mut row = member(MemberKind::Agent);
        row.id = id;
        row.handle = handle.to_string();
        row.display_name = handle.to_string();
        row.owner_human_id = owner;
        row
    }

    fn agent_facts(
        id: Uuid,
        owner: Option<Uuid>,
        classification: Option<momo_agent::AgentClassification>,
        execution_place: momo_agent::AgentExecutionPlace,
        callable_by: &'static str,
    ) -> momo_agent::AgentReadFacts {
        momo_agent::AgentReadFacts {
            agent_member_id: id,
            brain: momo_agent::AgentBrain::TeamKey,
            callable_by,
            owner: owner.map(|oid| (oid, "Owner".to_string())),
            host_online: None,
            subscription_harness: None,
            personal: None,
            subscription_retired: false,
            axes: momo_agent::AgentReadAxes {
                classification,
                classification_status: if classification.is_some() {
                    momo_agent::AgentClassificationStatus::Classified
                } else {
                    momo_agent::AgentClassificationStatus::Pending
                },
                invocation_scope: if callable_by == momo_agent::CALLABLE_BY_OWNER_ONLY {
                    momo_agent::AgentInvocationScope::OwnerOnly
                } else {
                    momo_agent::AgentInvocationScope::Workspace
                },
                execution_place,
                auth_location: momo_agent::AgentAuthLocation::ServerVault,
            },
            co_managing_owner_id: None,
        }
    }

    /// #7424 (ADR-0228 · ADR-0229 「아8·아9 · 명부」): 0 · 1 · 4 unique visible agents yield
    /// 0 · 1 · 3 overview cards in `mine` → `team` → `teammates` order, duplicates are counted
    /// once, and all five sections partition unique active agents with zero overlap.
    #[test]
    fn roster_sections_and_overview_order_cap_and_deduplicate() {
        let viewer = Uuid::from_u128(0x10);
        let teammate = Uuid::from_u128(0x20);

        let a_local = Uuid::from_u128(0x101);
        let a_space = Uuid::from_u128(0x102);
        let a_team = Uuid::from_u128(0x103);
        let a_mate = Uuid::from_u128(0x104);
        let a_ext = Uuid::from_u128(0x105);

        let all_rows = vec![
            agent_row_with_id(a_local, "my-mac", Some(viewer)),
            agent_row_with_id(a_space, "my-runner", Some(viewer)),
            agent_row_with_id(a_team, "team-bot", Some(teammate)),
            agent_row_with_id(a_mate, "mate-bot", Some(teammate)),
            agent_row_with_id(a_ext, "ext-team", Some(teammate)),
        ];
        let all_facts = vec![
            agent_facts(
                a_local,
                Some(viewer),
                Some(momo_agent::AgentClassification::Personal),
                momo_agent::AgentExecutionPlace::LocalMachine,
                momo_agent::CALLABLE_BY_OWNER_ONLY,
            ),
            agent_facts(
                a_space,
                Some(viewer),
                Some(momo_agent::AgentClassification::Personal),
                momo_agent::AgentExecutionPlace::SharedRunner,
                momo_agent::CALLABLE_BY_OWNER_ONLY,
            ),
            agent_facts(
                a_team,
                Some(teammate),
                Some(momo_agent::AgentClassification::Team),
                momo_agent::AgentExecutionPlace::SameServer,
                momo_agent::CALLABLE_BY_EVERYONE,
            ),
            agent_facts(
                a_mate,
                Some(teammate),
                Some(momo_agent::AgentClassification::Personal),
                momo_agent::AgentExecutionPlace::LocalMachine,
                momo_agent::CALLABLE_BY_OWNER_ONLY,
            ),
            agent_facts(
                a_ext,
                Some(teammate),
                Some(momo_agent::AgentClassification::Team),
                momo_agent::AgentExecutionPlace::ExternalConnection,
                momo_agent::CALLABLE_BY_EVERYONE,
            ),
        ];

        // 0 visible unique agents → 0 overview items / groups, all 5 sections empty with status="ok".
        let (sec0, ov0) =
            build_agent_sections_and_overview(&[], &all_facts, viewer, WorkspaceRole::Member);
        assert_eq!(ov0.total_count, 0);
        assert_eq!(ov0.items.len(), 0);
        assert_eq!(ov0.groups.len(), 0);
        assert_eq!(sec0.len(), 5);
        assert!(sec0.iter().all(|s| s.status == "ok" && s.count == 0));

        // 1 visible unique agent (even if duplicated in input) → 1 overview item & group.
        let one_dup = vec![all_rows[2].clone(), all_rows[2].clone()];
        let (sec1, ov1) =
            build_agent_sections_and_overview(&one_dup, &all_facts, viewer, WorkspaceRole::Member);
        assert_eq!(ov1.total_count, 1);
        assert_eq!(ov1.items.len(), 1);
        assert_eq!(ov1.items[0].group, "team");
        assert_eq!(ov1.groups.len(), 1);
        assert_eq!(sec1.iter().map(|s| s.count).sum::<usize>(), 1);

        // 4 visible unique agents (1 mine + 1 team + 2 teammates) → 3 overview cards in exact
        // `mine` → `team` → `teammates` order, plus a duplicate row still counted once.
        let a_mate_2 = Uuid::from_u128(0x106);
        let four_rows = vec![
            all_rows[3].clone(), // mate-bot (teammates)
            all_rows[2].clone(), // team-bot (team)
            all_rows[0].clone(), // my-mac (mine)
            agent_row_with_id(a_mate_2, "mate-bot-2", Some(teammate)),
            all_rows[0].clone(), // duplicate of my-mac
        ];
        let mut four_facts = all_facts.clone();
        four_facts.push(agent_facts(
            a_mate_2,
            Some(teammate),
            Some(momo_agent::AgentClassification::Personal),
            momo_agent::AgentExecutionPlace::SharedRunner,
            momo_agent::CALLABLE_BY_OWNER_ONLY,
        ));
        let (sec4, ov4) = build_agent_sections_and_overview(
            &four_rows,
            &four_facts,
            viewer,
            WorkspaceRole::Member,
        );
        assert_eq!(ov4.total_count, 4);
        assert_eq!(ov4.max_cards, 3);
        assert_eq!(ov4.items.len(), 3);
        let item_groups: Vec<&str> = ov4.items.iter().map(|i| i.group).collect();
        assert_eq!(item_groups, vec!["mine", "team", "teammates"]);
        let group_order: Vec<&str> = ov4.groups.iter().map(|g| g.group).collect();
        assert_eq!(group_order, vec!["mine", "team", "teammates"]);
        assert_eq!(sec4.iter().map(|s| s.count).sum::<usize>(), 4);

        // All 5 sections populated cleanly with 1 agent each.
        let (sec5, _) =
            build_agent_sections_and_overview(&all_rows, &all_facts, viewer, WorkspaceRole::Member);
        let section_summary: Vec<(&str, &str, usize)> = sec5
            .iter()
            .map(|s| (s.section, s.status, s.count))
            .collect();
        assert_eq!(
            section_summary,
            vec![
                ("local_machine", "ok", 1),
                ("our_space", "ok", 1),
                ("teammate_agents", "ok", 1),
                ("team_agents", "ok", 1),
                ("external", "ok", 1),
            ]
        );
    }

    #[test]
    fn section_filter_and_guest_zero_field_growth_hold() {
        for raw in [
            "local_machine",
            "our_space",
            "teammate_agents",
            "team_agents",
            "external",
        ] {
            let parsed = parse_roster_section_filter(Some(raw)).expect("valid section");
            assert_eq!(parsed.unwrap().as_str(), raw);
        }
        assert!(parse_roster_section_filter(Some("unknown")).is_err());
        assert_eq!(parse_roster_section_filter(None).unwrap(), None);

        // Guest is refused on personal local/workspace sections; allowed (narrowed) on the rest.
        assert!(!section_allowed_for_role(
            RosterAgentSection::LocalMachine,
            WorkspaceRole::Guest
        ));
        assert!(!section_allowed_for_role(
            RosterAgentSection::OurSpace,
            WorkspaceRole::Guest
        ));
        assert!(section_allowed_for_role(
            RosterAgentSection::TeamAgents,
            WorkspaceRole::Guest
        ));

        // When omitted (guest view), WorkspaceRosterResponse keeps its exact 3 legacy keys.
        let guest_resp = WorkspaceRosterResponse {
            members: vec![],
            human_count: 0,
            agent_count: 0,
            agent_sections: None,
            agent_overview: None,
        };
        let wire = serde_json::to_value(&guest_resp).expect("serialize");
        let mut keys: Vec<&str> = wire
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, vec!["agentCount", "humanCount", "members"]);
    }
}
