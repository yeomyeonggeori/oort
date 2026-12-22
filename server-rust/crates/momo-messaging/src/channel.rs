//! Channel (minimal) — creation and lookup, plus the `channel_seq` counter row
//! that the message write path row-locks for its per-channel sequence.
//!
//! [`create_channel`] ports the Swift `ChannelRoutes.create` CTE
//! (`ChannelRoutes.swift:89-151`): one statement inserts the `channel`, seeds its
//! `channel_seq` row at `last_seq = 0`, and adds the creator as an `owner`
//! membership — all in the same tenant transaction, so a half-created channel
//! can never exist. The `channel_seq` seed is load-bearing: [`crate::message`]'s
//! gapless-seq spine `UPDATE … RETURNING`s that row, and a channel without it
//! could not accept messages.
//!
//! DM channels (which need a `dm_key`) are out of scope for B1 — this covers the
//! public/private channels the messaging spine exercises.

use chrono::{DateTime, Utc};
use momo_db::{with_tenant_tx, DbError, PgPool};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::channel_icon::{decode_channel_icon_column, ChannelIcon, CHANNEL_VISIBLE_ICON_SQL};
use crate::channel_restriction::ChannelRestriction;
use crate::error::MessagingError;

/// `channel_kind` enum (`001_init.sql:13`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelKind {
    Public,
    Private,
    Dm,
}

impl ChannelKind {
    pub fn as_db_label(self) -> &'static str {
        match self {
            ChannelKind::Public => "public",
            ChannelKind::Private => "private",
            ChannelKind::Dm => "dm",
        }
    }

    pub fn from_db_label(label: &str) -> Option<Self> {
        match label {
            "public" => Some(ChannelKind::Public),
            "private" => Some(ChannelKind::Private),
            "dm" => Some(ChannelKind::Dm),
            _ => None,
        }
    }
}

/// A channel (`001_init.sql:93`). Minimal projection for the spine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Channel {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub kind: ChannelKind,
    pub name: Option<String>,
    pub topic: Option<String>,
}

/// Input for [`create_channel`] — a public or private channel.
#[derive(Debug, Clone)]
pub struct NewChannel {
    pub kind: ChannelKind,
    pub name: String,
    pub topic: Option<String>,
    /// The member creating the channel; recorded as `created_by` and seeded as
    /// the channel's `owner` membership.
    pub created_by: Uuid,
}

/// A `membership` row as the channel write endpoints return it (Swift
/// `ChannelMembershipDTO`, `DTOs.swift:543-556`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelMembership {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub member_id: Uuid,
    /// `membership_role` label (`owner` for a creator).
    pub role: String,
    pub joined_at_ms: i64,
    pub left_at_ms: Option<i64>,
}

/// What `POST /v1/workspaces/{ws}/channels` returns (Swift
/// `CreateChannelResponse`): the channel **and** the creator's membership, so a
/// client knows it is already inside without a second read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatedChannel {
    pub channel: ChannelSummary,
    pub creator_membership: ChannelMembership,
}

fn decode_channel_membership(
    row: &sqlx::postgres::PgRow,
) -> Result<ChannelMembership, sqlx::Error> {
    Ok(ChannelMembership {
        id: row.try_get("membership_id")?,
        workspace_id: row.try_get("workspace_id")?,
        channel_id: row.try_get("id")?,
        member_id: row.try_get("member_id")?,
        role: row.try_get("membership_role")?,
        joined_at_ms: row.try_get("joined_at_ms")?,
        left_at_ms: row.try_get("left_at_ms")?,
    })
}

/// Outcome of [`create_channel_detailed_in_tx`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChannelCreateOutcome {
    /// Another live non-DM channel already holds the same folded name (ADR-0225 D3 · D6).
    NameTaken,
    /// Creating a channel whose folded name is `general` is locked (ADR-0225 D10):
    /// archiving the workspace's `general` channel never frees the slot for another channel.
    GeneralLocked,
    /// Channel, `channel_seq`, and creator `owner` membership were inserted atomically.
    Created(Box<CreatedChannel>),
}

/// Pure check for live channel-name uniqueness using ADR-0225 D3 folding
/// ([`fold_channel_name`]).
///
/// Shared by create, rename, and unarchive so legacy stored spellings
/// (uppercase, leading/trailing spaces, fullwidth forms, inner whitespace,
/// decomposed Hangul) are equated with their folded name and two live non-DM
/// channels can never share a folded name (#6550).
pub fn live_channel_names_conflict<S: AsRef<str>>(
    live_names: impl IntoIterator<Item = S>,
    candidate: &str,
) -> bool {
    let target = fold_channel_name(candidate);
    live_names
        .into_iter()
        .any(|existing| fold_channel_name(existing.as_ref()) == target)
}

/// Pure decision for the ADR-0225 D10 `general` lock on channel creation
/// ([`create_channel_detailed_in_tx`] and agent `channel.create`): any
/// creation request whose folded name is `"general"` is locked so archiving
/// the workspace's `general` channel never frees the name for another channel.
pub fn create_hits_general_lock(name: &str) -> bool {
    fold_channel_name(name) == LOCKED_CHANNEL_NAME
}

/// Serialize live non-DM channel-name acquisitions (create, rename, unarchive)
/// within one workspace until commit.
///
/// `channel_name_uniq` enforces `lower(name)`, which does not equate legacy
/// spellings that differ in whitespace, fullwidth characters, or Unicode
/// composition (for example `"  alpha "` vs `"alpha"` vs `"ａｌｐｈａ"`).
/// Taking this per-workspace advisory lock after any single-channel row lock
/// (`FOR UPDATE OF c`) and optional `channel_default` advisory lock keeps the
/// lock order strictly acyclic while ensuring concurrent writers observe every
/// previously committed live channel name.
async fn lock_workspace_channel_names_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 6550))")
        .bind(format!("channel_name:{workspace_id}"))
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Read every live non-DM channel name in `workspace_id`, optionally excluding
/// `exclude_channel_id`. Call after [`lock_workspace_channel_names_in_tx`]
/// when guarding a write.
///
/// Why folding stays in Rust rather than a PostgreSQL generated column or
/// expression index (#6594 AC 3):
///
/// 1. ADR-0225 D3 requires language-independent Unicode full lowercasing
///    (context-sensitive final sigma `ΟΔΟΣ` → `οδος`, 1-to-2 expansion
///    `İstanbul` → `i\u0307stanbul`, Kelvin sign `K` → `k`) plus preserving
///    German `ß` (`straße` ≠ `strasse`). PostgreSQL `lower(text)` depends on
///    DB/column collation (`C` leaves non-ASCII unchanged; glibc `C.UTF-8`
///    `towlower` is 1:1 and context-free; PG 18 `pg_unicode_fast` `lower()`
///    uses simple 1:1 mapping while `casefold()` folds `ß` → `ss`), and ICU
///    collation versions are not guaranteed across self-host/CI/hosted PG 18
///    builds without index rebuilds.
/// 2. ADR-0225 D6 explicitly keeps `channel.name` and `channel_name_uniq`
///    without a schema migration; the query predicate matches the partial
///    index `channel_name_uniq (workspace_id, lower(name)) WHERE kind <> 'dm'
///    AND archived_at IS NULL`, runs only on rare admin DDL writes (create,
///    rename, unarchive), and reads only one short `text` column per live
///    non-DM channel in the single workspace.
async fn live_non_dm_channel_names_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    exclude_channel_id: Option<Uuid>,
) -> Result<Vec<String>, DbError> {
    sqlx::query_scalar(
        "SELECT other.name \
           FROM channel other \
          WHERE other.workspace_id = $1 \
            AND other.kind <> 'dm' \
            AND other.archived_at IS NULL \
            AND other.name IS NOT NULL \
            AND ($2::uuid IS NULL OR other.id <> $2)",
    )
    .bind(workspace_id)
    .bind(exclude_channel_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(DbError::from)
}

/// Whether another archived non-DM channel in `workspace_id` already holds the
/// canonical `"general"` name (`name = 'general'`). Call after
/// [`lock_workspace_channel_names_in_tx`] so concurrent unarchives and archives
/// serialize.
async fn other_archived_canonical_general_exists_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    exclude_channel_id: Uuid,
) -> Result<bool, DbError> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
            SELECT 1 \
              FROM channel other \
             WHERE other.workspace_id = $1 \
               AND other.kind <> 'dm' \
               AND other.archived_at IS NOT NULL \
               AND other.id <> $2 \
               AND other.name = $3 \
         )",
    )
    .bind(workspace_id)
    .bind(exclude_channel_id)
    .bind(LOCKED_CHANNEL_NAME)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)
}

/// Create a public/private channel + its `channel_seq` row + the creator's
/// `owner` membership, atomically on `conn` (composable inside a larger tenant
/// transaction).
///
/// Checks live folded-name uniqueness first ([`ChannelCreateOutcome::NameTaken`]),
/// then enforces the ADR-0225 D10 `general` lock
/// ([`ChannelCreateOutcome::GeneralLocked`]) so archiving the workspace's
/// `general` channel never frees the name for a new channel (#6550).
///
/// The three inserts are one statement on purpose. A channel without its
/// `channel_seq` row cannot accept a message (the send spine `UPDATE …
/// RETURNING`s it), and a channel without its creator's membership is one
/// nobody can read — either half-state would be a channel that exists and does
/// not work.
///
/// A new **public** channel is created listed in channel browse
/// (`browse_listed`, ADR-0224 D2); a private one never is (the table's CHECK
/// says so too). It is never a default channel — that is an explicit choice made
/// elsewhere (D6). Every creator of a public/private channel goes through here:
/// the REST create route and the agent `channel.create` approval alike.
pub async fn create_channel_detailed_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    spec: &NewChannel,
) -> Result<ChannelCreateOutcome, DbError> {
    create_channel_detailed_inner_in_tx(conn, workspace_id, spec, true).await
}

async fn create_channel_detailed_inner_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    spec: &NewChannel,
    enforce_general_lock: bool,
) -> Result<ChannelCreateOutcome, DbError> {
    lock_workspace_channel_names_in_tx(conn, workspace_id).await?;
    let live_names = live_non_dm_channel_names_in_tx(conn, workspace_id, None).await?;
    if live_channel_names_conflict(&live_names, &spec.name) {
        return Ok(ChannelCreateOutcome::NameTaken);
    }
    if enforce_general_lock && create_hits_general_lock(&spec.name) {
        return Ok(ChannelCreateOutcome::GeneralLocked);
    }

    let row = sqlx::query(
        "WITH inserted_channel AS ( \
           INSERT INTO channel (workspace_id, kind, name, topic, created_by, browse_listed) \
           SELECT $1, $2::channel_kind, $3, $4, $5, ($2::channel_kind = 'public') \
            WHERE NOT EXISTS ( \
                  SELECT 1 FROM channel existing \
                   WHERE existing.workspace_id = $1 \
                     AND existing.kind <> 'dm' \
                     AND existing.archived_at IS NULL \
                     AND lower(existing.name) = lower($3)) \
           RETURNING id, workspace_id, kind, name, topic, dm_key, created_by, archived_at, \
                     browse_listed, is_default \
         ), \
         inserted_seq AS ( \
           INSERT INTO channel_seq (channel_id, workspace_id, last_seq) \
           SELECT id, workspace_id, 0 FROM inserted_channel \
           RETURNING channel_id \
         ), \
         inserted_membership AS ( \
           INSERT INTO membership (workspace_id, channel_id, member_id, role) \
           SELECT workspace_id, id, $5, 'owner'::membership_role FROM inserted_channel \
           RETURNING id, channel_id, member_id, role, joined_at, left_at \
         ) \
         SELECT c.id, \
                c.workspace_id, \
                c.kind::text AS kind, \
                c.name, \
                c.topic, \
                c.dm_key, \
                c.created_by, \
                CASE WHEN c.archived_at IS NULL THEN NULL \
                     ELSE floor(extract(epoch from c.archived_at) * 1000)::bigint \
                END AS archived_at_ms, \
                c.browse_listed, \
                c.is_default, \
                m.id AS membership_id, \
                m.member_id, \
                m.role::text AS membership_role, \
                floor(extract(epoch from m.joined_at) * 1000)::bigint AS joined_at_ms, \
                CASE WHEN m.left_at IS NULL THEN NULL \
                     ELSE floor(extract(epoch from m.left_at) * 1000)::bigint \
                END AS left_at_ms \
           FROM inserted_channel c \
           JOIN inserted_seq s ON s.channel_id = c.id \
           JOIN inserted_membership m ON m.channel_id = c.id",
    )
    .bind(workspace_id)
    .bind(spec.kind.as_db_label())
    .bind(&spec.name)
    .bind(&spec.topic)
    .bind(spec.created_by)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(ChannelCreateOutcome::NameTaken);
    };
    let kind_label: String = row.try_get("kind").map_err(DbError::from)?;
    let kind = ChannelKind::from_db_label(&kind_label).ok_or_else(|| {
        DbError::from(sqlx::Error::Decode(
            format!("unknown channel_kind '{kind_label}'").into(),
        ))
    })?;
    let channel = ChannelSummary {
        id: row.try_get("id").map_err(DbError::from)?,
        workspace_id: row.try_get("workspace_id").map_err(DbError::from)?,
        kind,
        name: row.try_get("name").map_err(DbError::from)?,
        topic: row.try_get("topic").map_err(DbError::from)?,
        dm_key: row.try_get("dm_key").map_err(DbError::from)?,
        is_group: false,
        // A brand-new channel has exactly one member and is not a DM, and Swift
        // hardcodes `'memberIds', '[]'` here for the same reason the list does:
        // a non-DM channel's roster is a separate read.
        member_ids: Vec::new(),
        created_by: row.try_get("created_by").map_err(DbError::from)?,
        archived_at_ms: row.try_get("archived_at_ms").map_err(DbError::from)?,
        browse_listed: row.try_get("browse_listed").map_err(DbError::from)?,
        is_default: row.try_get("is_default").map_err(DbError::from)?,
        // Nobody can have muted a channel that did not exist a statement ago.
        muted: false,
        muted_until_ms: None,
        // Nor started a huddle in it.
        active_huddle: None,
        // A freshly created channel starts with the default marker.
        icon: None,
    };
    let creator_membership = decode_channel_membership(&row).map_err(DbError::from)?;
    Ok(ChannelCreateOutcome::Created(Box::new(CreatedChannel {
        channel,
        creator_membership,
    })))
}

/// Spine-level projection of channel creation used by messaging fixtures and
/// low-level tests; enforces folded-name uniqueness without the API-level
/// `general` creation lock so bare test workspaces can seed `#general`.
pub async fn create_channel_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    spec: &NewChannel,
) -> Result<Option<Channel>, DbError> {
    match create_channel_detailed_inner_in_tx(conn, workspace_id, spec, false).await? {
        ChannelCreateOutcome::Created(created) => Ok(Some(Channel {
            id: created.channel.id,
            workspace_id: created.channel.workspace_id,
            kind: created.channel.kind,
            name: created.channel.name,
            topic: created.channel.topic,
        })),
        ChannelCreateOutcome::NameTaken | ChannelCreateOutcome::GeneralLocked => Ok(None),
    }
}

// ---------------------------------------------------------------------------
// channel spec validation (B4.1 — Swift `ChannelRoutes.normalized*`, :391-424)
// ---------------------------------------------------------------------------

/// Channel name bound, counted in Unicode code points after normalization
/// (ADR-0225 D5) — not bytes: 80 Hangul syllables are 240 bytes.
pub const CHANNEL_NAME_MAX_CHARS: usize = 80;
/// Swift `normalizedTopic` bound.
pub const CHANNEL_TOPIC_MAX_CHARS: usize = 280;

/// Why a channel spec was refused. Each variant carries Swift's exact sentence,
/// because these strings reach a person typing a channel name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ChannelSpecInvalid {
    #[error("channel kind must be public or private")]
    Kind,
    #[error("channel name must be 1-80 characters")]
    NameLength,
    #[error(
        "channel name must use letters, numbers, hyphen, or underscore, and start with a letter or number"
    )]
    NameCharset,
    #[error("channel topic must be 280 characters or fewer")]
    TopicLength,
    #[error("membership role must be admin, member, or guest")]
    MembershipRole,
}

/// `public` | `private`, trimmed and lowercased. **`dm` is not creatable here**:
/// a DM's identity is its canonical participant pair, which `POST …/dms` derives
/// — minting one through this path would produce a DM with no `dm_key` and
/// therefore no idempotency.
pub fn normalize_channel_kind(raw: &str) -> Result<ChannelKind, ChannelSpecInvalid> {
    match raw.trim().to_lowercase().as_str() {
        "public" => Ok(ChannelKind::Public),
        "private" => Ok(ChannelKind::Private),
        _ => Err(ChannelSpecInvalid::Kind),
    }
}

/// Why [`judge_channel_name`] refused a name — the five reasons of the shared
/// vectors (`docs/api/channel-name.vectors.json`, ADR-0225 D11).
///
/// The HTTP and agent paths still answer with two errors (length, characters):
/// [`ChannelNameRefusal::spec_invalid`] is that mapping. The five exist so the
/// vectors can pin every check on its own — a hidden character that the charset
/// check would also refuse must still be refused *as hidden*, or deleting the
/// hidden check would stay green.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelNameRefusal {
    /// Nothing left after the blanks are dropped.
    Required,
    /// More than [`CHANNEL_NAME_MAX_CHARS`] code points after normalization.
    TooLong,
    /// A control, format, private-use or surrogate code point, or a letter/mark
    /// that renders as nothing (ADR-0225 D4).
    Hidden,
    /// Something that is not a letter, number, `-` or `_`, or a combining mark
    /// with no letter/number before it (D1).
    Unsupported,
    /// Starts or ends with `-` or `_` (D1).
    Edge,
}

impl ChannelNameRefusal {
    /// The `verdict` label this refusal carries in the shared vectors.
    pub fn vector_label(self) -> &'static str {
        match self {
            ChannelNameRefusal::Required => "required",
            ChannelNameRefusal::TooLong => "tooLong",
            ChannelNameRefusal::Hidden => "hidden",
            ChannelNameRefusal::Unsupported => "unsupported",
            ChannelNameRefusal::Edge => "edge",
        }
    }

    /// The server's answer: one length error, one character error (ADR-0225
    /// 「시험 벡터」 — telling the five apart is the screen's job).
    pub fn spec_invalid(self) -> ChannelSpecInvalid {
        match self {
            ChannelNameRefusal::Required | ChannelNameRefusal::TooLong => {
                ChannelSpecInvalid::NameLength
            }
            ChannelNameRefusal::Hidden
            | ChannelNameRefusal::Unsupported
            | ChannelNameRefusal::Edge => ChannelSpecInvalid::NameCharset,
        }
    }
}

/// Letters and marks that render as nothing (ADR-0225 D4, second bullet). The
/// control/format/private-use/surrogate half of D4 is decided by general
/// category instead, so it cannot miss a `Cf` code point the way a hand list can.
fn is_invisible_letter_or_mark(c: char) -> bool {
    matches!(
        u32::from(c),
        // Hangul fillers (Lo).
        0x115F | 0x1160 | 0x3164 | 0xFFA0
        // Combining grapheme joiner, Khmer inherent vowels, Mongolian free
        // variation selectors (Mn).
        | 0x034F | 0x17B4 | 0x17B5 | 0x180B..=0x180D | 0x180F
        // Variation selectors (Mn).
        | 0xFE00..=0xFE0F | 0xE0100..=0xE01EF
    )
}

/// ADR-0225 D3 steps 1-5: the value a name is stored and looked up as, with
/// no accept/refuse decision. [`judge_channel_name`] checks this value; a path
/// that only needs to *find* a channel by a typed name (the CLI, B3) folds with
/// this and compares.
///
/// 1. NFC — decomposed Hangul from a Mac composes.
/// 2. Fullwidth U+FF01..=U+FF5E → U+0021..=U+007E. Only this block: NFKC would
///    also turn compatibility jamo into conjoining ones.
/// 3. Blanks are Unicode `White_Space` (`char::is_whitespace`, the same set the
///    old `trim()` dropped). Edge runs go; an inner run becomes one `-`, or
///    nothing when a `-` or `_` already sits next to it.
/// 4. Lowercase the whole string (default rules, not per char: a final capital
///    sigma becomes `ς`).
/// 5. NFC again, for the rare lowercase mapping that leaves a decomposed pair.
pub fn fold_channel_name(raw: &str) -> String {
    use unicode_normalization::UnicodeNormalization as _;

    let folded: Vec<char> = raw
        .nfc()
        .map(|c| match u32::from(c) {
            code @ 0xFF01..=0xFF5E => char::from_u32(code - 0xFEE0).unwrap_or(c),
            _ => c,
        })
        .collect();
    let is_separator = |c: char| c == '-' || c == '_';
    let mut spaced = String::with_capacity(raw.len());
    let mut index = 0;
    while index < folded.len() {
        let c = folded[index];
        if !c.is_whitespace() {
            spaced.push(c);
            index += 1;
            continue;
        }
        let run_start = index;
        while index < folded.len() && folded[index].is_whitespace() {
            index += 1;
        }
        let Some(&next) = folded.get(index) else {
            break; // a trailing run: dropped
        };
        if run_start == 0 {
            continue; // a leading run: dropped
        }
        let beside_separator =
            spaced.chars().next_back().is_some_and(is_separator) || is_separator(next);
        if !beside_separator {
            spaced.push('-');
        }
    }
    spaced.to_lowercase().nfc().collect()
}

/// ADR-0225 D1-D5: fold the name ([`fold_channel_name`]) and decide. Checks run
/// length → hidden → characters → edges, so an over-long name is told it is too
/// long and a name with a zero-width space is told that, not "bad character".
pub fn judge_channel_name(raw: &str) -> Result<String, ChannelNameRefusal> {
    use unicode_properties::{GeneralCategory, GeneralCategoryGroup, UnicodeGeneralCategory as _};

    let value = fold_channel_name(raw);
    let length = value.chars().count();
    if length == 0 {
        return Err(ChannelNameRefusal::Required);
    }
    if length > CHANNEL_NAME_MAX_CHARS {
        return Err(ChannelNameRefusal::TooLong);
    }
    let hidden = |c: char| {
        matches!(
            c.general_category(),
            GeneralCategory::Control
                | GeneralCategory::Format
                | GeneralCategory::PrivateUse
                | GeneralCategory::Surrogate
        ) || is_invisible_letter_or_mark(c)
    };
    if value.chars().any(hidden) {
        return Err(ChannelNameRefusal::Hidden);
    }
    // A combining mark must lean on a letter or number (directly, or through
    // other marks) — never on `-`, `_` or the start of the name.
    let mut after_base = false;
    for c in value.chars() {
        match c.general_category_group() {
            GeneralCategoryGroup::Letter | GeneralCategoryGroup::Number => after_base = true,
            GeneralCategoryGroup::Mark if after_base => {}
            _ if c == '-' || c == '_' => after_base = false,
            _ => return Err(ChannelNameRefusal::Unsupported),
        }
    }
    let at_edge = |c: Option<char>| c.is_some_and(|c| c == '-' || c == '_');
    if at_edge(value.chars().next()) || at_edge(value.chars().next_back()) {
        return Err(ChannelNameRefusal::Edge);
    }
    Ok(value)
}

/// The channel name rule every path that stores or looks up a public/private
/// channel by name goes through (ADR-0225): REST create, the agent actions
/// (`channel.create`, `channel.member.add`, `hosted.channels.grant`). Letters
/// and numbers of any script, `-` and `_`; blanks become `-`; lowercase; at
/// most 80 code points. [`judge_channel_name`] is the same decision with the
/// five reasons the shared vectors name; this answers with the two errors the
/// API has always had.
pub fn normalize_channel_name(raw: &str) -> Result<String, ChannelSpecInvalid> {
    judge_channel_name(raw).map_err(ChannelNameRefusal::spec_invalid)
}

/// The channel name locked in both directions (ADR-0225 D10): it cannot be renamed and
/// nothing becomes it. The welcome message no longer looks the channel up by this name
/// (it follows the default-channel flag, ADR-0224 D6); the lock stays as decided.
pub const LOCKED_CHANNEL_NAME: &str = "general";

/// A channel as a rename leaves it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenamedChannel {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub kind: ChannelKind,
    pub name: String,
    pub topic: Option<String>,
}

/// A channel `PATCH …/channels/{ch}` may touch, read and row-locked by
/// [`lock_channel_edit_target_in_tx`]. Each field piece (`name`, `browseListed`,
/// `isDefault`, `icon`) judges its own kind rule on this one row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelEditTarget {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub kind: ChannelKind,
    pub name: String,
    pub topic: Option<String>,
    pub archived: bool,
    pub browse_listed: bool,
    pub is_default: bool,
    /// Validated stored `channel.icon` (passes [`crate::parse_channel_icon_json`],
    /// not filtered by expression liveness so clearing an icon that points to a
    /// later-hidden expression still sees the prior closed value). Invalid or
    /// corrupt stored values decode to `None` so they never leak into audit `old`.
    pub icon: Option<ChannelIcon>,
    /// True whenever `channel.icon` is SQL `IS NOT NULL`, even when the stored
    /// value fails closed-set decoding (`icon == None`), so clearing (`null`)
    /// still rewrites corrupt rows to `NULL` (#6575).
    pub icon_column_present: bool,
}

impl ChannelEditTarget {
    /// The `name` piece's rule: a live public or private channel.
    pub fn renamable(&self) -> bool {
        matches!(self.kind, ChannelKind::Public | ChannelKind::Private) && !self.archived
    }

    /// The `icon` piece's rule (ADR-0225 I2): a live public or private channel
    /// (`general` included; DMs, group DMs, and archived channels refused).
    pub fn iconable(&self) -> bool {
        self.renamable()
    }

    /// The `browseListed` piece's rule (ADR-0224 D2): a live public channel.
    pub fn listable(&self) -> bool {
        self.kind == ChannelKind::Public && !self.archived
    }

    /// The `isDefault` piece's rule (ADR-0224 D6): a live public channel, the same
    /// kind rule as the browse switch (the table CHECK allows only public).
    pub fn defaultable(&self) -> bool {
        self.listable()
    }
}

/// The one target condition of `PATCH …/channels/{ch}` (ADR-0224 D2, ADR-0225
/// D10): a channel of this workspace that the actor is a live member of, **or**
/// one open to people ([`crate::CHANNEL_OPEN_TO_PEOPLE_SQL`] — public, not
/// archived, listed in browse). Anything else — a private channel or a public
/// channel with browse off that the actor does not sit in, another workspace's
/// channel, an unknown id — is `None`, so the route answers it exactly like an
/// unknown id and an admin cannot learn of, or change, a channel they could not
/// see. The row is locked (`FOR UPDATE`) for the pieces that follow.
pub async fn lock_channel_edit_target_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    actor: Uuid,
) -> Result<Option<ChannelEditTarget>, DbError> {
    let sql = format!(
        "SELECT c.kind::text AS kind, c.name, c.topic, \
                c.archived_at IS NOT NULL AS archived, c.browse_listed, c.is_default, c.icon \
           FROM channel c \
          WHERE c.id = $1 AND c.workspace_id = $2 \
            AND (EXISTS ( \
                   SELECT 1 FROM membership m \
                    WHERE m.channel_id = c.id AND m.workspace_id = c.workspace_id \
                      AND m.member_id = $3 AND m.left_at IS NULL) \
                 OR ({open})) \
          FOR UPDATE OF c",
        open = crate::channel_browse::CHANNEL_OPEN_TO_PEOPLE_SQL,
    );
    let row = sqlx::query(&sql)
        .bind(channel_id)
        .bind(workspace_id)
        .bind(actor)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let kind_label: String = row.try_get("kind").map_err(DbError::from)?;
    let kind = ChannelKind::from_db_label(&kind_label).ok_or_else(|| {
        DbError::from(sqlx::Error::Decode(
            format!("unknown channel_kind '{kind_label}'").into(),
        ))
    })?;
    let name: Option<String> = row.try_get("name").map_err(DbError::from)?;
    let raw_icon: Option<serde_json::Value> = row.try_get("icon").map_err(DbError::from)?;
    let icon_column_present = raw_icon.is_some();
    Ok(Some(ChannelEditTarget {
        id: channel_id,
        workspace_id,
        kind,
        name: name.unwrap_or_default(),
        topic: row.try_get("topic").map_err(DbError::from)?,
        archived: row.try_get("archived").map_err(DbError::from)?,
        browse_listed: row.try_get("browse_listed").map_err(DbError::from)?,
        is_default: row.try_get("is_default").map_err(DbError::from)?,
        icon: decode_channel_icon_column(raw_icon),
        icon_column_present,
    }))
}

/// What [`rename_channel_in_tx`] decided.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChannelRenameOutcome {
    /// The target is a DM / group DM or archived. The route answers it with the
    /// same 404 as a channel outside the target condition.
    NotFound,
    /// The channel is `general`, or the new name is `general` (ADR-0225 D10).
    GeneralLocked,
    /// A live non-DM channel already carries the name.
    NameTaken,
    /// The folded name equals the stored one: nothing written.
    Unchanged(RenamedChannel),
    Renamed {
        previous_name: String,
        channel: RenamedChannel,
    },
}

/// Rename a public or private channel (ADR-0225 D10). `target` comes from
/// [`lock_channel_edit_target_in_tx`] in the same transaction (the row is locked
/// and inside the target condition); `new_name` must already have passed
/// [`normalize_channel_name`]. The caller has checked that the actor is a
/// workspace owner or admin. Every refusal comes before the only write.
///
/// Two renames that race to the same name both pass the pre-check; the loser
/// fails at the `channel_name_uniq` index with SQLSTATE 23505, which
/// [`is_channel_name_conflict`] recognises so the route can answer 409.
pub async fn rename_channel_in_tx(
    conn: &mut PgConnection,
    target: &ChannelEditTarget,
    new_name: &str,
) -> Result<ChannelRenameOutcome, DbError> {
    if !target.renamable() {
        return Ok(ChannelRenameOutcome::NotFound);
    }
    let channel_id = target.id;
    let workspace_id = target.workspace_id;
    let old_name = target.name.clone();
    let channel = |name: &str| RenamedChannel {
        id: channel_id,
        workspace_id,
        kind: target.kind,
        name: name.to_string(),
        topic: target.topic.clone(),
    };

    if old_name == new_name {
        return Ok(ChannelRenameOutcome::Unchanged(channel(&old_name)));
    }
    // Both names go through the create route's own fold, so a stored legacy
    // spelling (capitals, fullwidth, padded) is locked like the plain one.
    if fold_channel_name(&old_name) == LOCKED_CHANNEL_NAME
        || fold_channel_name(new_name) == LOCKED_CHANNEL_NAME
    {
        return Ok(ChannelRenameOutcome::GeneralLocked);
    }
    lock_workspace_channel_names_in_tx(conn, workspace_id).await?;
    let live_names = live_non_dm_channel_names_in_tx(conn, workspace_id, Some(channel_id)).await?;
    if live_channel_names_conflict(&live_names, new_name) {
        return Ok(ChannelRenameOutcome::NameTaken);
    }
    sqlx::query("UPDATE channel SET name = $3 WHERE id = $1 AND workspace_id = $2")
        .bind(channel_id)
        .bind(workspace_id)
        .bind(new_name)
        .execute(&mut *conn)
        .await?;
    Ok(ChannelRenameOutcome::Renamed {
        previous_name: old_name,
        channel: channel(new_name),
    })
}

/// What [`set_channel_browse_listed_in_tx`] decided.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowseListedChange {
    /// Not a live public channel (private, DM or archived): nothing written.
    NotListable,
    /// The flag already has that value: nothing written.
    Unchanged,
    /// The flag was switched.
    Changed { previous: bool },
}

/// Switch `channel.browse_listed` (ADR-0224 D2) on a target from
/// [`lock_channel_edit_target_in_tx`]. The kind rule is judged before the
/// "already that value" shortcut, so a private channel is refused whichever
/// value is asked. Memberships are not touched: people already in a channel
/// stay in it when it leaves browse.
pub async fn set_channel_browse_listed_in_tx(
    conn: &mut PgConnection,
    target: &ChannelEditTarget,
    listed: bool,
) -> Result<BrowseListedChange, DbError> {
    if !target.listable() {
        return Ok(BrowseListedChange::NotListable);
    }
    if target.browse_listed == listed {
        return Ok(BrowseListedChange::Unchanged);
    }
    sqlx::query("UPDATE channel SET browse_listed = $3 WHERE id = $1 AND workspace_id = $2")
        .bind(target.id)
        .bind(target.workspace_id)
        .bind(listed)
        .execute(&mut *conn)
        .await?;
    Ok(BrowseListedChange::Changed {
        previous: target.browse_listed,
    })
}

/// What [`check_channel_default_change_in_tx`] decided. Nothing is written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DefaultChannelCheck {
    /// Not a live public channel (private, DM or archived).
    NotDefaultable,
    /// Turning off the workspace's last live default channel.
    LastDefault,
    /// The flag already has that value.
    Unchanged,
    /// The flag will be switched; [`set_channel_default_in_tx`] writes it.
    Change { previous: bool },
}

/// Judge `isDefault` (ADR-0224 D6) on a target from
/// [`lock_channel_edit_target_in_tx`], before the request's first write. The kind
/// rule comes before the "already that value" shortcut, like the browse switch.
///
/// Turning a default channel off must leave another live default channel, or a
/// new person would have no channel to land in. Two requests that each turn off a
/// different one of two defaults would both count "one left" and leave none, so
/// the count runs under a per-workspace transaction advisory lock, taken after
/// the channel row lock by every caller (one order, no cycle) and held to the
/// commit. The count reads committed rows only, so the second request sees the
/// first one's result. Turning a default on needs no lock and adds nobody to the
/// channel: only people who join later land in it.
pub async fn check_channel_default_change_in_tx(
    conn: &mut PgConnection,
    target: &ChannelEditTarget,
    is_default: bool,
) -> Result<DefaultChannelCheck, DbError> {
    if !target.defaultable() {
        return Ok(DefaultChannelCheck::NotDefaultable);
    }
    if target.is_default == is_default {
        return Ok(DefaultChannelCheck::Unchanged);
    }
    if !is_default {
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 5841))")
            .bind(format!("channel_default:{}", target.workspace_id))
            .execute(&mut *conn)
            .await?;
        let others: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM channel \
              WHERE workspace_id = $1 AND is_default AND kind = 'public' \
                AND archived_at IS NULL AND id <> $2",
        )
        .bind(target.workspace_id)
        .bind(target.id)
        .fetch_one(&mut *conn)
        .await?;
        if others == 0 {
            return Ok(DefaultChannelCheck::LastDefault);
        }
    }
    Ok(DefaultChannelCheck::Change {
        previous: target.is_default,
    })
}

/// Write the `isDefault` switch [`check_channel_default_change_in_tx`] approved.
/// Memberships are not touched in either direction.
pub async fn set_channel_default_in_tx(
    conn: &mut PgConnection,
    target: &ChannelEditTarget,
    is_default: bool,
) -> Result<(), DbError> {
    sqlx::query("UPDATE channel SET is_default = $3 WHERE id = $1 AND workspace_id = $2")
        .bind(target.id)
        .bind(target.workspace_id)
        .bind(is_default)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Whether a rename or unarchive failed on the `channel_name_uniq` index (two
/// requests racing for one name).
pub fn is_channel_name_conflict(error: &DbError) -> bool {
    match error {
        DbError::Sqlx(sqlx::Error::Database(db)) => {
            db.is_unique_violation() && db.constraint() == Some("channel_name_uniq")
        }
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// channel archive and unarchive (ADR-0229 D1-8 · R19, ADR-0225, ADR-0224 D6)
// ---------------------------------------------------------------------------

/// Pure authorization and visibility verdict for channel archive / unarchive
/// (ADR-0229 R19).
///
/// Separated from SQL so every `(workspace_role, channel_kind, actor_channel_role)`
/// cell is pinned by unit tests without a database, while the query below feeds
/// the actor's live membership **for the target channel** into this one judgment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelArchiveAccess {
    /// Caller may archive or unarchive this channel.
    Allowed,
    /// Caller is outside the channel's visibility boundary (DM, private channel
    /// the caller does not sit in, or non-member non-admin): answered with the
    /// same 404 as an unknown channel id so private channel existence never leaks.
    NotFound,
    /// Caller is a workspace guest, or a live non-admin member of a visible
    /// channel: answered 403.
    Forbidden,
}

/// Judge archive / unarchive access for an active workspace member (ADR-0229 R19).
///
/// * DMs and group DMs are always `NotFound` (indistinguishable from an unknown id).
/// * Workspace guests are always `Forbidden`, even if a stale channel membership
///   row still carries `admin` or `owner`.
/// * Workspace owners and admins (`is_admin`) may act on any public channel and
///   any private channel they currently sit in; a private channel they do not sit
///   in is `NotFound` (zero existence difference for people outside the channel).
/// * Ordinary workspace members may act only when they hold a live `owner` or
///   `admin` membership **in the target channel**; non-members get `NotFound`,
///   and live non-admin members get `Forbidden`.
pub fn judge_channel_archive_access(
    workspace_role: momo_auth::WorkspaceRole,
    channel_kind: ChannelKind,
    actor_channel_role: Option<momo_auth::WorkspaceRole>,
) -> ChannelArchiveAccess {
    if channel_kind == ChannelKind::Dm {
        return ChannelArchiveAccess::NotFound;
    }
    if workspace_role == momo_auth::WorkspaceRole::Guest {
        return ChannelArchiveAccess::Forbidden;
    }
    if workspace_role.is_admin() {
        return match channel_kind {
            ChannelKind::Public => ChannelArchiveAccess::Allowed,
            ChannelKind::Private => {
                if actor_channel_role.is_some() {
                    ChannelArchiveAccess::Allowed
                } else {
                    ChannelArchiveAccess::NotFound
                }
            }
            ChannelKind::Dm => ChannelArchiveAccess::NotFound,
        };
    }
    match actor_channel_role {
        None => ChannelArchiveAccess::NotFound,
        Some(role) if role.is_admin() => ChannelArchiveAccess::Allowed,
        Some(_) => ChannelArchiveAccess::Forbidden,
    }
}

/// A channel row locked (`FOR UPDATE`) for archive or unarchive after access
/// judgment succeeded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelArchiveTarget {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub kind: ChannelKind,
    pub name: String,
    pub archived: bool,
    pub is_default: bool,
}

/// Outcome of locking and authorizing a channel for archive / unarchive.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChannelArchiveLockOutcome {
    /// Caller is not an active workspace member (403).
    NotWorkspaceMember,
    /// Caller is a guest or a non-admin channel member (403).
    Forbidden,
    /// Target is unknown, in another workspace, a DM/group DM, or outside
    /// visibility (404, byte-for-byte identical across all four cases).
    NotFound,
    /// Target is locked (`FOR UPDATE OF c`) and authorized.
    Authorized(ChannelArchiveTarget),
}

/// Read and judge channel archive / unarchive access for `actor_id` on `channel_id`.
///
/// When `for_update` is `false`, performs an unlocked read used as a preflight gate
/// before taking `L0` (`lock_membership_mutation`) so unauthorized callers and
/// missing / DM / invisible targets are refused without queueing or locking rows.
/// When `for_update` is `true`, locks the actor's workspace membership (`FOR UPDATE OF wm`)
/// and member (`FOR NO KEY UPDATE OF m`) rows and the target channel (`FOR UPDATE OF c`)
/// under `L0` to produce the authoritative judgment.
///
/// Both passes share [`judge_channel_archive_access`] and refuse workspace guests before
/// reading `channel`, so refusal status and body never diverge and never leak existence.
async fn judge_channel_archive_target_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    actor_id: Uuid,
    for_update: bool,
) -> Result<ChannelArchiveLockOutcome, DbError> {
    let workspace_role = if for_update {
        momo_auth::active_workspace_role_for_update(conn, workspace_id, actor_id).await?
    } else {
        momo_auth::active_workspace_role(conn, workspace_id, actor_id).await?
    };
    let Some(workspace_role) = workspace_role else {
        return Ok(ChannelArchiveLockOutcome::NotWorkspaceMember);
    };
    if workspace_role == momo_auth::WorkspaceRole::Guest {
        return Ok(ChannelArchiveLockOutcome::Forbidden);
    }

    let lock_clause = if for_update { " FOR UPDATE OF c" } else { "" };
    let query = format!(
        "SELECT c.kind::text AS kind, \
                c.name, \
                c.archived_at IS NOT NULL AS archived, \
                c.is_default, \
                actor.role::text AS actor_channel_role \
           FROM channel c \
           LEFT JOIN membership actor \
             ON actor.workspace_id = c.workspace_id \
            AND actor.channel_id = c.id \
            AND actor.member_id = $3 \
            AND actor.left_at IS NULL \
          WHERE c.id = $1 \
            AND c.workspace_id = $2 \
            AND c.kind IN ('public', 'private'){lock_clause}"
    );
    let row = sqlx::query(&query)
        .bind(channel_id)
        .bind(workspace_id)
        .bind(actor_id)
        .fetch_optional(&mut *conn)
        .await?;

    let Some(row) = row else {
        return Ok(ChannelArchiveLockOutcome::NotFound);
    };
    let kind_label: String = row.try_get("kind").map_err(DbError::from)?;
    let kind = ChannelKind::from_db_label(&kind_label).ok_or_else(|| {
        DbError::from(sqlx::Error::Decode(
            format!("unknown channel_kind '{kind_label}'").into(),
        ))
    })?;
    let actor_channel_role_raw: Option<String> =
        row.try_get("actor_channel_role").map_err(DbError::from)?;
    let actor_channel_role = actor_channel_role_raw
        .as_deref()
        .and_then(momo_auth::WorkspaceRole::from_db_label);

    match judge_channel_archive_access(workspace_role, kind, actor_channel_role) {
        ChannelArchiveAccess::Allowed => {
            let name: Option<String> = row.try_get("name").map_err(DbError::from)?;
            Ok(ChannelArchiveLockOutcome::Authorized(
                ChannelArchiveTarget {
                    id: channel_id,
                    workspace_id,
                    kind,
                    name: name.unwrap_or_default(),
                    archived: row.try_get("archived").map_err(DbError::from)?,
                    is_default: row.try_get("is_default").map_err(DbError::from)?,
                },
            ))
        }
        ChannelArchiveAccess::NotFound => Ok(ChannelArchiveLockOutcome::NotFound),
        ChannelArchiveAccess::Forbidden => Ok(ChannelArchiveLockOutcome::Forbidden),
    }
}

/// Authorize the caller and row-lock the target channel for archive / unarchive
/// in a single tenant transaction (ADR-0229 R19).
///
/// Lock order: unlocked preflight (`judge_channel_archive_target_in_tx(..., false)`)
/// rejects non-members, guests, non-admin members, and missing / DM / invisible
/// channels without queueing on `L0` or locking any row; only authorized callers
/// proceed to workspace-scoped `lock_membership_mutation` (`L0`), then authoritative
/// re-judgment and row locks (`active_workspace_role_for_update`: `FOR UPDATE OF wm`,
/// `FOR NO KEY UPDATE OF m`, then `FOR UPDATE OF c`). Taking `L0` before any row
/// lock serializes channel archive/unarchive with membership lifecycle mutations
/// (including channel leave, which holds `channel` before locking candidate `member`
/// rows). Guests are refused before reading `channel`, so their response never
/// depends on channel existence.
pub async fn lock_channel_archive_target_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    actor_id: Uuid,
) -> Result<ChannelArchiveLockOutcome, DbError> {
    match judge_channel_archive_target_in_tx(conn, workspace_id, channel_id, actor_id, false)
        .await?
    {
        ChannelArchiveLockOutcome::Authorized(_) => {}
        preflight_refused => return Ok(preflight_refused),
    }

    momo_settings::lock_membership_mutation(conn, workspace_id).await?;

    judge_channel_archive_target_in_tx(conn, workspace_id, channel_id, actor_id, true).await
}

/// Outcome of [`archive_channel_in_tx`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChannelArchiveOutcome {
    /// Already archived: nothing written, original `archived_at` preserved, no audit row.
    AlreadyArchived { name: String },
    /// Live default channel cannot be archived (ADR-0224 D6).
    DefaultChannelLocked,
    /// Newly archived in this transaction (`archived_at = now()`).
    Archived { name: String },
}

/// Archive a locked public or private channel (ADR-0229 D1-8 · R19).
///
/// Only `channel.archived_at` and `channel.updated_at` are updated. Human and
/// agent `membership` rows, messages, and channel approvals are left untouched.
pub async fn archive_channel_in_tx(
    conn: &mut PgConnection,
    target: &ChannelArchiveTarget,
) -> Result<ChannelArchiveOutcome, DbError> {
    if target.archived {
        return Ok(ChannelArchiveOutcome::AlreadyArchived {
            name: target.name.clone(),
        });
    }
    if target.is_default {
        return Ok(ChannelArchiveOutcome::DefaultChannelLocked);
    }
    let updated = sqlx::query(
        "UPDATE channel \
            SET archived_at = now(), updated_at = now() \
          WHERE id = $1 \
            AND workspace_id = $2 \
            AND archived_at IS NULL",
    )
    .bind(target.id)
    .bind(target.workspace_id)
    .execute(&mut *conn)
    .await?;
    if updated.rows_affected() == 0 {
        return Ok(ChannelArchiveOutcome::AlreadyArchived {
            name: target.name.clone(),
        });
    }
    Ok(ChannelArchiveOutcome::Archived {
        name: target.name.clone(),
    })
}

/// Outcome of [`unarchive_channel_in_tx`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChannelUnarchiveOutcome {
    /// Channel is not archived: nothing written, no audit row.
    NotArchived,
    /// Unarchive with `name` attempts to rename `general` or take `general` as a name (ADR-0225 D10).
    GeneralLocked,
    /// Another live non-DM channel already uses the target name.
    NameConflict,
    /// Unarchived in this transaction (`archived_at = NULL`, same channel id).
    Unarchived {
        previous_name: String,
        new_name: String,
    },
}

/// Pure decision for the ADR-0225 D10 bidirectional `general` lock during
/// channel unarchive ([`unarchive_channel_in_tx`]).
///
/// Both omitting `name` (`requested_name == None`, where `desired_name =
/// previous_name`) and supplying `name` (`requested_name == Some(new_name)`)
/// go through the exact same decision (#6594):
///
/// * Another channel (`previous_name` does not fold to `general`) requesting a
///   name that folds to `general` is **always** `GeneralLocked` (cannot steal
///   `general`).
/// * Restoring under a name folding to `general` (`prev_is_general &&
///   desired_is_general`, whether `name` is omitted or supplied):
///   - If another **live** non-DM channel already holds a name folding to
///     `general` (`other_live_holds_general == true`), defer to live
///     `NameConflict`.
///   - If this channel is a **legacy non-canonical spelling**
///     (`previous_name != "general"`, such as `"General"`, `"  general "`, or
///     fullwidth `ｇｅｎｅｒａｌ`) and another archived non-DM channel holds
///     canonical `"general"` (`other_archived_holds_canonical_general == true`),
///     return `GeneralLocked` so the legacy channel cannot steal the archived
///     `"general"` slot (and then unlock renaming `"general"` away), whether
///     `name` is omitted or supplied.
///   - Otherwise (canonical `"general"` itself, or a legacy spelling when no
///     canonical `"general"` exists), allow through to live-name uniqueness.
/// * A `general` channel (canonical or legacy spelling) requesting a
///   **different** (non-`general`) name is `GeneralLocked` **unless** another
///   live non-DM channel already holds a name folding to `general`
///   (`other_live_holds_general == true`), so an archived `general` or
///   legacy-spelled `general` is never trapped when a live `general` (or live
///   legacy-spelled `general`) already occupies the folded name.
pub fn unarchive_hits_general_lock(
    previous_name: &str,
    requested_name: Option<&str>,
    other_live_holds_general: bool,
    other_archived_holds_canonical_general: bool,
) -> bool {
    let desired_name = requested_name.unwrap_or(previous_name);
    let prev_is_general = fold_channel_name(previous_name) == LOCKED_CHANNEL_NAME;
    let desired_is_general = fold_channel_name(desired_name) == LOCKED_CHANNEL_NAME;
    match (prev_is_general, desired_is_general) {
        (false, true) => true,
        (true, true) => {
            !other_live_holds_general
                && previous_name != LOCKED_CHANNEL_NAME
                && other_archived_holds_canonical_general
        }
        (true, false) => !other_live_holds_general,
        (false, false) => false,
    }
}

/// Unarchive a locked archived public or private channel (ADR-0229 D1-8 · R19).
///
/// `requested_name`, when `Some`, must already have passed [`normalize_channel_name`].
/// If another live non-DM channel holds the target name, returns
/// [`ChannelUnarchiveOutcome::NameConflict`] without touching either channel.
/// Two concurrent unarchives racing for the same name hit the `channel_name_uniq`
/// unique index; the loser fails with SQLSTATE 23505 (recognised by
/// [`is_channel_name_conflict`]) and rolls back.
pub async fn unarchive_channel_in_tx(
    conn: &mut PgConnection,
    target: &ChannelArchiveTarget,
    requested_name: Option<&str>,
) -> Result<ChannelUnarchiveOutcome, DbError> {
    if !target.archived {
        return Ok(ChannelUnarchiveOutcome::NotArchived);
    }
    let previous_name = target.name.clone();
    let desired_name = requested_name.unwrap_or(target.name.as_str());

    lock_workspace_channel_names_in_tx(conn, target.workspace_id).await?;
    let live_names =
        live_non_dm_channel_names_in_tx(conn, target.workspace_id, Some(target.id)).await?;

    // ADR-0225 D10 (#6457 · #6489 · #6550 · #6594): bidirectional `general` lock
    // evaluated identically whether `name` is omitted or supplied:
    //   1. Restoring archived canonical `"general"` (without `name` or with the
    //      same folded name `"general"`) is allowed through to live-name uniqueness.
    //   2. Restoring another archived channel whose legacy spelling folds to
    //      `"general"` while canonical `"general"` is archived (and no live
    //      `general` exists) is locked whether `name` is omitted or `"general"`,
    //      so it cannot steal the archived `"general"` slot.
    //   3. Renaming archived `general` (or a legacy spelling) to another name is
    //      unlocked only when another live non-DM channel already holds a name
    //      folding to `general`, so it is never trapped between
    //      `channel_name_conflict` and `general_channel_locked`.
    let other_live_holds_general = live_channel_names_conflict(&live_names, LOCKED_CHANNEL_NAME);
    let other_archived_holds_canonical_general = if !other_live_holds_general
        && previous_name != LOCKED_CHANNEL_NAME
        && fold_channel_name(&previous_name) == LOCKED_CHANNEL_NAME
    {
        other_archived_canonical_general_exists_in_tx(conn, target.workspace_id, target.id).await?
    } else {
        false
    };
    if unarchive_hits_general_lock(
        &previous_name,
        requested_name,
        other_live_holds_general,
        other_archived_holds_canonical_general,
    ) {
        return Ok(ChannelUnarchiveOutcome::GeneralLocked);
    }

    if live_channel_names_conflict(&live_names, desired_name) {
        return Ok(ChannelUnarchiveOutcome::NameConflict);
    }

    let updated = sqlx::query(
        "UPDATE channel \
            SET archived_at = NULL, name = $3, updated_at = now() \
          WHERE id = $1 \
            AND workspace_id = $2 \
            AND archived_at IS NOT NULL",
    )
    .bind(target.id)
    .bind(target.workspace_id)
    .bind(desired_name)
    .execute(&mut *conn)
    .await?;
    if updated.rows_affected() == 0 {
        return Ok(ChannelUnarchiveOutcome::NotArchived);
    }

    Ok(ChannelUnarchiveOutcome::Unarchived {
        previous_name,
        new_name: desired_name.to_string(),
    })
}

/// Trim a topic; an empty one is `None`, not `Some("")` — Swift reads a blank
/// topic as "no topic" rather than storing an empty string.
pub fn normalize_channel_topic(raw: Option<&str>) -> Result<Option<String>, ChannelSpecInvalid> {
    let Some(raw) = raw else { return Ok(None) };
    let value = raw.trim();
    if value.is_empty() {
        return Ok(None);
    }
    if value.chars().count() > CHANNEL_TOPIC_MAX_CHARS {
        return Err(ChannelSpecInvalid::TopicLength);
    }
    Ok(Some(value.to_string()))
}

// ---------------------------------------------------------------------------
// channel membership writes (B5.3a — Swift `ChannelRoutes.addMember` :168-236
// and `removeMember` :318-373)
//
// This is the pair B5.2 left as a gap, and it is the hinge of agent onboarding
// rather than a CRUD convenience: creating an agent stops at the workspace
// identity boundary, so an agent is not *mentionable* until it holds a
// `membership` row in some channel — which is exactly what
// `mention::MentionCandidate::is_channel_member` reports on, and what decides
// between a queued run and an `agent_not_channel_member` no-op.
//
// There is deliberately no agent branch in either statement (invariant #5): a
// human and an agent join a channel through the same row.
// ---------------------------------------------------------------------------

/// Swift `ChannelRoutes.normalizedMembershipRole` (:426-434). Absent = `member`.
///
/// `owner` is **not** accepted even though the enum has it: ownership is minted
/// by channel creation, and letting an admin hand it out through the member
/// route would make "who created this channel" a mutable claim.
pub fn normalize_membership_role(raw: Option<&str>) -> Result<&'static str, ChannelSpecInvalid> {
    match raw.unwrap_or("member").trim().to_lowercase().as_str() {
        "admin" => Ok("admin"),
        "member" => Ok("member"),
        "guest" => Ok("guest"),
        _ => Err(ChannelSpecInvalid::MembershipRole),
    }
}

/// Add (or re-add) a member to a public/private channel — Swift `addMember`.
///
/// `Ok(None)` is the 404, and the reasons it can be `None` are all inside the
/// statement rather than in a pre-read: the channel must be live and non-DM (a
/// DM's roster is its identity — adding a third party would silently redefine
/// the pair), and the target must be an **active, non-deleted member of this
/// workspace** who already holds a `workspace_membership`. A pre-read would let
/// a member deactivated between the check and the insert still be added.
///
/// `ON CONFLICT … DO UPDATE SET role, left_at = NULL` makes re-adding someone who
/// left a normal, idempotent act rather than a `membership_uniq` violation — and
/// it is why re-inviting a paused-then-removed agent works on the first try.
pub async fn add_channel_member_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
    role: &str,
) -> Result<Option<ChannelMembership>, DbError> {
    let row = sqlx::query(
        "WITH target AS ( \
           SELECT c.id AS channel_id, c.workspace_id, m.id AS member_id \
             FROM channel c \
             JOIN member m \
               ON m.workspace_id = c.workspace_id \
              AND m.id = $3 \
              AND m.status = 'active' \
              AND m.deleted_at IS NULL \
             JOIN workspace_membership wm \
               ON wm.workspace_id = m.workspace_id \
              AND wm.member_id = m.id \
            WHERE c.id = $2 \
              AND c.workspace_id = $1 \
              AND c.kind IN ('public', 'private') \
              AND c.archived_at IS NULL \
         ), \
         upserted AS ( \
           INSERT INTO membership (workspace_id, channel_id, member_id, role) \
           SELECT workspace_id, channel_id, member_id, $4::membership_role FROM target \
           ON CONFLICT (channel_id, member_id) \
           DO UPDATE SET role = EXCLUDED.role, left_at = NULL \
           RETURNING id, workspace_id, channel_id, member_id, role, joined_at, left_at \
         ) \
         SELECT ms.id AS membership_id, \
                ms.workspace_id, \
                ms.channel_id AS id, \
                ms.member_id, \
                ms.role::text AS membership_role, \
                floor(extract(epoch from ms.joined_at) * 1000)::bigint AS joined_at_ms, \
                CASE WHEN ms.left_at IS NULL THEN NULL \
                     ELSE floor(extract(epoch from ms.left_at) * 1000)::bigint \
                END AS left_at_ms \
           FROM upserted ms",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .bind(role)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref()
        .map(decode_channel_membership)
        .transpose()
        .map_err(DbError::from)
}

/// Remove a member from a channel — Swift `removeMember`.
///
/// A **soft** leave (`left_at = now()`), not a delete, because every read that
/// decides access already spells `left_at IS NULL` and the row is the evidence
/// that the member was once there. `COALESCE(ms.left_at, now())` keeps a repeat
/// removal from rewriting the original departure time; the `left_at IS NULL`
/// predicate means the second call answers 404 instead, which is what tells a
/// caller the removal it just asked for was not the one that happened.
pub async fn remove_channel_member_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
) -> Result<Option<ChannelMembership>, DbError> {
    let row = sqlx::query(
        "WITH updated AS ( \
           UPDATE membership ms \
              SET left_at = COALESCE(ms.left_at, now()) \
             FROM channel c \
            WHERE c.id = $2 \
              AND c.workspace_id = $1 \
              AND c.kind IN ('public', 'private') \
              AND c.archived_at IS NULL \
              AND ms.channel_id = c.id \
              AND ms.member_id = $3 \
              AND ms.left_at IS NULL \
           RETURNING ms.id, ms.workspace_id, ms.channel_id, ms.member_id, \
                     ms.role, ms.joined_at, ms.left_at \
         ) \
         SELECT ms.id AS membership_id, \
                ms.workspace_id, \
                ms.channel_id AS id, \
                ms.member_id, \
                ms.role::text AS membership_role, \
                floor(extract(epoch from ms.joined_at) * 1000)::bigint AS joined_at_ms, \
                CASE WHEN ms.left_at IS NULL THEN NULL \
                     ELSE floor(extract(epoch from ms.left_at) * 1000)::bigint \
                END AS left_at_ms \
           FROM updated ms",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    if row.is_some() {
        momo_outbox::emit_room_release_in_tx(conn, workspace_id, channel_id, member_id).await?;
    }
    row.as_ref()
        .map(decode_channel_membership)
        .transpose()
        .map_err(DbError::from)
}

// ---------------------------------------------------------------------------
// notification preference (B4.1 — Swift `ChannelRoutes.updateNotificationPref`)
// ---------------------------------------------------------------------------

/// The longest a timed mute may run: 366 days, a leap year's worth, so "until this day next
/// year" is never refused on the 29th of February (ADR-0206 D12).
pub const CHANNEL_MUTE_MAX_DAYS: i64 = 366;

/// What a member writes to one channel's mute (`PUT …/notification-pref`).
///
/// `Mute` carries its end as an instant, or none for an open-ended mute — what `{muted: true}`
/// has always meant. The shape leaves no room for the one refused pairing, a deadline on an
/// un-mute; [`validate_channel_mute`] is where the wire pair becomes one of these.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelMuteWrite {
    /// Delete the row: the default, nothing muted.
    Unmute,
    /// Upsert the row with this end (`None` = open-ended), replacing whatever it held.
    Mute { until: Option<DateTime<Utc>> },
}

/// A member's mute on one channel as it reads **now**: the answer of a write, and the same two
/// values each channel-list row carries.
///
/// `muted_until_ms` is set only for a timed mute still in progress. An open-ended mute has no end
/// to report, and one whose end has passed is not a mute at all — nothing sweeps the row, every
/// reader compares `muted_until` against `now()` itself (ADR-0206 D12).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChannelMute {
    pub muted: bool,
    pub muted_until_ms: Option<i64>,
}

/// Why a mute write was refused (ADR-0206 D12). Every one is a 400. The first two carry a machine
/// code a client branches on; a deadline on an un-mute carries none — no client is built to send
/// one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum MutedUntilInvalid {
    #[error("mutedUntilMs must be in the future")]
    InPast,
    #[error("mutedUntilMs must be within 366 days from now")]
    TooFar,
    #[error("mutedUntilMs is only valid with muted: true")]
    NotMuted,
}

impl MutedUntilInvalid {
    /// The wire `error.code`, for the refusals that have one.
    pub fn code(self) -> Option<&'static str> {
        match self {
            MutedUntilInvalid::InPast => Some("muted_until_in_past"),
            MutedUntilInvalid::TooFar => Some("muted_until_too_far"),
            MutedUntilInvalid::NotMuted => None,
        }
    }
}

/// The wire pair `(muted, mutedUntilMs)` → what to write. `now` is the **database** clock
/// ([`crate::db_now_in_tx`]) — the one every reader compares `muted_until` against — injected so a
/// test can freeze it.
///
/// A deadline must fall in `(now, now + 366 days]`. One at `now` is already over (readers treat
/// `muted_until <= now()` as unmuted), so it is refused as past rather than stored as a mute nobody
/// could see. `None` is open-ended, so `{muted: true}` alone keeps meaning what it always did.
pub fn validate_channel_mute(
    muted: bool,
    muted_until_ms: Option<i64>,
    now: DateTime<Utc>,
) -> Result<ChannelMuteWrite, MutedUntilInvalid> {
    let Some(ms) = muted_until_ms else {
        return Ok(if muted {
            ChannelMuteWrite::Mute { until: None }
        } else {
            ChannelMuteWrite::Unmute
        });
    };
    if !muted {
        return Err(MutedUntilInvalid::NotMuted);
    }
    // A value chrono cannot even represent is as far in the past or the future as a value can be.
    let Some(until) = DateTime::from_timestamp_millis(ms) else {
        return Err(if ms < 0 {
            MutedUntilInvalid::InPast
        } else {
            MutedUntilInvalid::TooFar
        });
    };
    if until <= now {
        return Err(MutedUntilInvalid::InPast);
    }
    if until > now + chrono::Duration::days(CHANNEL_MUTE_MAX_DAYS) {
        return Err(MutedUntilInvalid::TooFar);
    }
    Ok(ChannelMuteWrite::Mute { until: Some(until) })
}

/// The write half of the `muted` flag every channel-list row already carries (ADR-0124), with an
/// optional end (ADR-0206 D12, #4343). Returns `None` when the caller has no active membership in
/// a live channel — the route turns that into Swift's 403 — and otherwise the mute **as it now
/// reads**, not an echo of the request: the same predicate the readers use (`muted_until IS NULL OR
/// muted_until > now()`) is evaluated on the row just stored, so a deadline that is already behind
/// `now()` answers `muted: false` and no `mutedUntilMs`.
///
/// This function stores what it is given; the window of an acceptable deadline is
/// [`validate_channel_mute`]'s, applied by the route before the first write.
///
/// An open-ended mute is `muted_until = NULL`, and un-muting **deletes** the row, which is why
/// `muted` reads as `EXISTS(...)` rather than a boolean column: absence is the default, so a member
/// who never touched the setting owns no row at all. A second `Mute` replaces the first whole — a
/// plain `{muted: true}` over a timed mute makes it open-ended, as it always overwrote.
pub async fn set_notification_pref_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
    write: ChannelMuteWrite,
) -> Result<Option<ChannelMute>, DbError> {
    let allowed: bool = sqlx::query_scalar(
        "SELECT EXISTS( \
           SELECT 1 \
             FROM membership ms \
             JOIN channel c \
               ON c.id = ms.channel_id AND c.workspace_id = ms.workspace_id \
            WHERE ms.workspace_id = $1 \
              AND ms.channel_id = $2 \
              AND ms.member_id = $3 \
              AND ms.left_at IS NULL \
              AND c.archived_at IS NULL)",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .fetch_one(&mut *conn)
    .await?;
    if !allowed {
        return Ok(None);
    }

    match write {
        ChannelMuteWrite::Mute { until } => {
            let row = sqlx::query(
                "INSERT INTO notification_pref \
                   (workspace_id, member_id, channel_id, muted_until) \
                 VALUES ($1, $3, $2, $4) \
                 ON CONFLICT (workspace_id, member_id, channel_id) \
                 DO UPDATE SET muted_until = EXCLUDED.muted_until, updated_at = now() \
                 RETURNING (muted_until IS NULL OR muted_until > now()) AS muted, \
                           CASE WHEN muted_until > now() \
                                THEN floor(extract(epoch from muted_until) * 1000)::bigint \
                           END AS muted_until_ms",
            )
            .bind(workspace_id)
            .bind(channel_id)
            .bind(member_id)
            .bind(until)
            .fetch_one(&mut *conn)
            .await?;
            Ok(Some(ChannelMute {
                muted: row.try_get("muted")?,
                muted_until_ms: row.try_get("muted_until_ms")?,
            }))
        }
        ChannelMuteWrite::Unmute => {
            sqlx::query(
                "DELETE FROM notification_pref \
                  WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
            )
            .bind(workspace_id)
            .bind(channel_id)
            .bind(member_id)
            .execute(&mut *conn)
            .await?;
            Ok(Some(ChannelMute {
                muted: false,
                muted_until_ms: None,
            }))
        }
    }
}

/// Pool-level [`create_channel_in_tx`] wrapped in the tenant transaction.
/// Errors with [`MessagingError::ChannelNameConflict`] on a name collision.
pub async fn create_channel(
    pool: &PgPool,
    workspace_id: Uuid,
    spec: NewChannel,
) -> Result<Channel, MessagingError> {
    let created = with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move { create_channel_in_tx(conn, workspace_id, &spec).await })
    })
    .await?;
    created.ok_or(MessagingError::ChannelNameConflict)
}

// ---------------------------------------------------------------------------
// the workspace channel list (B4 — Swift `ChannelRoutes.fetchChannels` :401-460)
// ---------------------------------------------------------------------------

/// Swift `ChannelRoutes.validatedLimit` bounds (`ChannelRoutes.swift`): default
/// 200, hard ceiling 500.
pub const CHANNEL_LIST_LIMIT_DEFAULT: i64 = 200;
pub const CHANNEL_LIST_LIMIT_MAX: i64 = 500;

/// Clamp a requested page size into `1..=CHANNEL_LIST_LIMIT_MAX`, falling back to
/// the default for anything absent or unparseable (Swift `Int($0) ?? 200`).
pub fn clamp_channel_list_limit(requested: Option<i64>) -> i64 {
    match requested {
        Some(value) if value > 0 => value.min(CHANNEL_LIST_LIMIT_MAX),
        _ => CHANNEL_LIST_LIMIT_DEFAULT,
    }
}

/// One row of `GET /v1/workspaces/{ws}/channels` — every channel the CALLER is
/// a current member of, DMs included.
///
/// Two fields are about the caller rather than the channel and must stay that
/// way: `muted` is this member's `notification_pref` row (ADR-0124 — muting is
/// per-member, never channel-wide), and `member_ids` is populated **only for
/// DMs**, matching Swift, because a DM's identity is its pair while a public
/// channel's roster is a separate read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelSummary {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub kind: ChannelKind,
    pub name: Option<String>,
    pub topic: Option<String>,
    pub dm_key: Option<String>,
    /// Whether this channel is a group DM (`dm_is_group(c)`, ADR-0221 D1).
    pub is_group: bool,
    /// Active participants — DMs only; empty for public/private channels.
    pub member_ids: Vec<Uuid>,
    pub created_by: Option<Uuid>,
    /// Milliseconds since the epoch, or `None` for a live channel.
    pub archived_at_ms: Option<i64>,
    /// `channel.browse_listed` — listed in channel browse (ADR-0224 D2). Only a
    /// public channel can carry `true`.
    pub browse_listed: bool,
    /// `channel.is_default` — a person joining by invite lands here (ADR-0224
    /// D6·D7). Only a public channel can carry `true`.
    pub is_default: bool,
    /// The CALLING member's push-suppression preference for this channel.
    pub muted: bool,
    /// End of the CALLING member's timed mute, epoch ms — set **only while a timed mute is in
    /// progress** (ADR-0206 D12, #4343). An open-ended mute and an expired one have none.
    pub muted_until_ms: Option<i64>,
    /// The channel's live huddle as the sidebar shows it (ADR-0122 증보 D-H6, #2763). `None`
    /// when there is none, when the channel is archived, and whenever the VIEWING member is not
    /// a live member of the channel — the projection itself is gated, so a caller that answers
    /// a non-member (the PATCH of an admin outside the channel) cannot leak it.
    pub active_huddle: Option<ActiveHuddleSummary>,
    /// ADR-0225 증보 I1·I3 (#6548) — closed channel icon visible to every member.
    /// `None` when unset or when a referenced team expression is no longer active.
    pub icon: Option<ChannelIcon>,
}

/// ADR-0122 증보 D-H6 — the live-huddle fields of one channel row.
///
/// `participant_count` and `member_ids` count only participants who still sit in the channel
/// as live, active members: leaving a channel does not end a huddle seat, and a person the
/// viewer can no longer see in the channel must not be named by it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveHuddleSummary {
    pub huddle_id: Uuid,
    pub started_at: DateTime<Utc>,
    pub participant_count: i64,
    /// At most three (D-H6), in join order; `participant_count` is the full count.
    pub member_ids: Vec<Uuid>,
}

fn decode_channel_summary(row: &sqlx::postgres::PgRow) -> Result<ChannelSummary, sqlx::Error> {
    let kind_label: String = row.try_get("kind")?;
    let kind = ChannelKind::from_db_label(&kind_label).ok_or_else(|| {
        sqlx::Error::Decode(format!("unknown channel_kind '{kind_label}'").into())
    })?;
    Ok(ChannelSummary {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        kind,
        name: row.try_get("name")?,
        topic: row.try_get("topic")?,
        dm_key: row.try_get("dm_key")?,
        is_group: row.try_get("is_group")?,
        member_ids: row.try_get("member_ids")?,
        created_by: row.try_get("created_by")?,
        archived_at_ms: row.try_get("archived_at_ms")?,
        browse_listed: row.try_get("browse_listed")?,
        is_default: row.try_get("is_default")?,
        muted: row.try_get("muted")?,
        muted_until_ms: row.try_get("muted_until_ms")?,
        active_huddle: match row.try_get::<Option<Uuid>, _>("active_huddle_id")? {
            Some(huddle_id) => Some(ActiveHuddleSummary {
                huddle_id,
                started_at: row.try_get("active_huddle_started_at")?,
                participant_count: row.try_get("active_huddle_participant_count")?,
                member_ids: row.try_get("active_huddle_member_ids")?,
            }),
            None => None,
        },
        icon: decode_channel_icon_column(row.try_get("icon")?),
    })
}

/// The columns of one [`ChannelSummary`] row over the channel alias `c`, with the
/// viewing member bound as `$2` (their own mute). Shared by the channel list and
/// [`channel_summary_in_tx`] so the two answers cannot drift apart.
const CHANNEL_SUMMARY_COLUMNS: &str = "c.id, \
                c.workspace_id, \
                c.kind::text AS kind, \
                c.name, \
                c.topic, \
                c.dm_key, \
                CASE WHEN c.kind = 'dm' THEN dm_is_group(c) ELSE FALSE END AS is_group, \
                c.created_by, \
                CASE WHEN c.archived_at IS NULL THEN NULL \
                     ELSE floor(extract(epoch from c.archived_at) * 1000)::bigint \
                END AS archived_at_ms, \
                c.browse_listed, \
                c.is_default, \
                CASE WHEN c.kind = 'dm' THEN COALESCE(( \
                       SELECT array_agg(participant.member_id ORDER BY participant.member_id::text) \
                         FROM membership participant \
                        WHERE participant.channel_id = c.id \
                          AND participant.left_at IS NULL \
                     ), '{}'::uuid[]) \
                     ELSE '{}'::uuid[] \
                END AS member_ids, \
                EXISTS ( \
                  SELECT 1 FROM notification_pref np \
                   WHERE np.workspace_id = c.workspace_id \
                     AND np.channel_id = c.id \
                     AND np.member_id = $2 \
                     AND (np.muted_until IS NULL OR np.muted_until > now()) \
                ) AS muted, \
                ( SELECT floor(extract(epoch from np.muted_until) * 1000)::bigint \
                    FROM notification_pref np \
                   WHERE np.workspace_id = c.workspace_id \
                     AND np.channel_id = c.id \
                     AND np.member_id = $2 \
                     AND np.muted_until > now() \
                ) AS muted_until_ms, \
                ah.id AS active_huddle_id, \
                ah.started_at AS active_huddle_started_at, \
                ah.participant_count AS active_huddle_participant_count, \
                ah.member_ids AS active_huddle_member_ids";

/// The live huddle of the channel alias `c` (ADR-0122 증보 D-H6), as a `LEFT JOIN LATERAL`
/// beside [`CHANNEL_SUMMARY_COLUMNS`] — one statement for the whole list however many channels
/// it has (the partial unique index on `huddle (channel_id) WHERE ended_at IS NULL` serves the
/// probe). The viewer (`$2`) must be a live member of a live channel, the same rule the huddle
/// routes apply (`require_channel_member`); otherwise no row and the field is `null`.
const ACTIVE_HUDDLE_JOIN: &str = "LEFT JOIN LATERAL ( \
           SELECT h.id, h.started_at, \
                  count(p.member_id) AS participant_count, \
                  COALESCE((array_agg(p.member_id ORDER BY p.joined_at, p.member_id) \
                              FILTER (WHERE p.member_id IS NOT NULL))[1:3], \
                           '{}'::uuid[]) AS member_ids \
             FROM huddle h \
             LEFT JOIN LATERAL ( \
               SELECT hp.member_id, hp.joined_at \
                 FROM huddle_participant hp \
                 JOIN membership pm ON pm.channel_id = h.channel_id \
                  AND pm.member_id = hp.member_id AND pm.left_at IS NULL \
                 JOIN member pmem ON pmem.id = hp.member_id \
                  AND pmem.workspace_id = h.workspace_id \
                  AND pmem.status = 'active' AND pmem.deleted_at IS NULL \
                WHERE hp.huddle_id = h.id AND hp.left_at IS NULL \
             ) p ON true \
            WHERE h.channel_id = c.id AND h.workspace_id = c.workspace_id \
              AND h.ended_at IS NULL \
              AND c.archived_at IS NULL \
              AND EXISTS ( \
                SELECT 1 FROM membership viewer \
                 WHERE viewer.channel_id = c.id AND viewer.member_id = $2 \
                   AND viewer.left_at IS NULL) \
            GROUP BY h.id, h.started_at \
         ) ah ON true";

/// One channel of `workspace_id` in the channel list's row shape, **without** the
/// list's membership join: the caller has already decided the viewer may see it
/// (`PATCH …/channels/{ch}` answers an admin who edits a channel open to people
/// without sitting in it). `muted` is the viewer's own preference.
pub async fn channel_summary_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    channel_id: Uuid,
) -> Result<Option<ChannelSummary>, DbError> {
    let sql = format!(
        "SELECT {columns}, {icon} AS icon FROM channel c {huddle} WHERE c.workspace_id = $1 AND c.id = $3",
        columns = CHANNEL_SUMMARY_COLUMNS,
        icon = CHANNEL_VISIBLE_ICON_SQL,
        huddle = ACTIVE_HUDDLE_JOIN,
    );
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(viewer_member_id)
        .bind(channel_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(decode_channel_summary)
        .transpose()
        .map_err(DbError::from)
}

/// Every channel `member_id` currently belongs to in `workspace_id`, ordered the
/// way Swift orders them: public, then private, then DM, each group by
/// case-folded name.
///
/// The `JOIN membership` is the access control, not a filter: there is no branch
/// here that could return a channel the caller has left, and RLS scopes the
/// whole statement to the tenant on top of that. Archived channels are excluded
/// unless asked for, because the sidebar's default question is "where can I
/// talk", not "what has ever existed".
pub async fn list_workspace_channels(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    include_archived: bool,
    limit: i64,
) -> Result<Vec<ChannelSummary>, DbError> {
    list_workspace_channels_within(
        conn,
        workspace_id,
        member_id,
        include_archived,
        limit,
        ChannelRestriction::Unrestricted,
    )
    .await
}

/// ADR-0221 D8 empty-group-DM hide guard for [`list_workspace_channels_within`].
///
/// A `CASE WHEN` gates `dm_is_group(c)` behind the cheap column checks
/// (`COALESCE(cs.last_readable_seq, 0) = 0`, `c.kind = 'dm'`,
/// `c.created_by IS DISTINCT FROM $2`): PostgreSQL guarantees `CASE` does not
/// evaluate `THEN` when `WHEN` is false, so non-DM channels, active rooms, and
/// the creator's own empty rooms never invoke `dm_is_group(c)` (#6585).
const CHANNEL_LIST_D8_GUARD_SQL: &str = "AND CASE \
              WHEN COALESCE(cs.last_readable_seq, 0) = 0 \
               AND c.kind = 'dm' \
               AND c.created_by IS DISTINCT FROM $2 \
              THEN NOT dm_is_group(c) \
              ELSE TRUE \
            END";

/// [`list_workspace_channels`], narrowed by a developer token's channel restriction
/// (ADR-0216 D4 · R11, #4660).
///
/// The restriction is a **predicate in the statement**, beside the membership join that
/// already is the access control, so the list is the intersection of the token's channels
/// with the member's live memberships — a listed channel the member has since left is not
/// in it. It is not a filter applied to the result: `LIMIT` has to count only the channels
/// the caller may see, or a restricted list would come back short (or empty) whenever the
/// member belongs to more than `limit` channels.
///
/// [`ChannelRestriction::Unrestricted`] runs the statement [`list_workspace_channels`]
/// always ran, byte for byte: the predicate and its bind exist only for a restriction.
pub async fn list_workspace_channels_within(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    include_archived: bool,
    limit: i64,
    restriction: ChannelRestriction<'_>,
) -> Result<Vec<ChannelSummary>, DbError> {
    let listed = restriction.listed();
    let restriction_sql = if listed.is_some() {
        "AND c.id = ANY($5::uuid[]) "
    } else {
        ""
    };
    let sql = format!(
        "SELECT {columns}, {icon} AS icon \
           FROM channel c \
           {huddle} \
           JOIN membership actor_membership \
             ON actor_membership.channel_id = c.id \
            AND actor_membership.member_id = $2 \
            AND actor_membership.left_at IS NULL \
           LEFT JOIN channel_seq cs \
             ON cs.workspace_id = c.workspace_id \
            AND cs.channel_id = c.id \
          WHERE c.workspace_id = $1 \
            AND ($3 OR c.archived_at IS NULL) \
            {d8_guard} \
          {restriction_sql}ORDER BY CASE c.kind::text \
                     WHEN 'public' THEN 0 \
                     WHEN 'private' THEN 1 \
                     ELSE 2 \
                   END, \
                   lower(COALESCE(c.name, '')), \
                   c.id \
          LIMIT $4",
        columns = CHANNEL_SUMMARY_COLUMNS,
        icon = CHANNEL_VISIBLE_ICON_SQL,
        huddle = ACTIVE_HUDDLE_JOIN,
        d8_guard = CHANNEL_LIST_D8_GUARD_SQL,
    );
    let mut query = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(member_id)
        .bind(include_archived)
        .bind(limit);
    if let Some(channel_ids) = listed {
        query = query.bind(channel_ids);
    }
    let rows = query.fetch_all(&mut *conn).await?;
    rows.iter()
        .map(decode_channel_summary)
        .collect::<Result<_, _>>()
        .map_err(DbError::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_channel_list_limit_is_clamped_not_trusted() {
        assert_eq!(clamp_channel_list_limit(None), CHANNEL_LIST_LIMIT_DEFAULT);
        assert_eq!(
            clamp_channel_list_limit(Some(0)),
            CHANNEL_LIST_LIMIT_DEFAULT
        );
        assert_eq!(
            clamp_channel_list_limit(Some(-4)),
            CHANNEL_LIST_LIMIT_DEFAULT
        );
        assert_eq!(clamp_channel_list_limit(Some(12)), 12);
        assert_eq!(
            clamp_channel_list_limit(Some(10_000)),
            CHANNEL_LIST_LIMIT_MAX,
            "a client cannot ask for an unbounded page"
        );
    }

    #[test]
    fn channel_kind_labels_round_trip() {
        for kind in [ChannelKind::Public, ChannelKind::Private, ChannelKind::Dm] {
            assert_eq!(ChannelKind::from_db_label(kind.as_db_label()), Some(kind));
        }
        assert_eq!(ChannelKind::from_db_label("broadcast"), None);
    }

    /// A DM created through the channel endpoint would have no `dm_key`, and a
    /// DM without a `dm_key` is a pair that can be opened twice.
    #[test]
    fn a_dm_cannot_be_minted_through_the_channel_creation_path() {
        assert_eq!(normalize_channel_kind("public"), Ok(ChannelKind::Public));
        assert_eq!(
            normalize_channel_kind(" Private "),
            Ok(ChannelKind::Private)
        );
        assert_eq!(normalize_channel_kind("dm"), Err(ChannelSpecInvalid::Kind));
        assert_eq!(
            normalize_channel_kind("").unwrap_err().to_string(),
            "channel kind must be public or private"
        );
    }

    /// The old-rule edges the shared vectors (`tests/channel_name_vectors.rs`)
    /// do not list, plus the two answers ADR-0225 changed.
    #[test]
    fn channel_names_keep_the_old_edges_and_take_any_script() {
        assert_eq!(normalize_channel_name("  General  "), Ok("general".into()));
        assert_eq!(normalize_channel_name("a"), Ok("a".into()));
        assert_eq!(normalize_channel_name("9"), Ok("9".into()));
        assert_eq!(
            normalize_channel_name("eng-team_2"),
            Ok("eng-team_2".into())
        );

        // Edges must be a letter or number; the middle may carry - and _.
        for rejected in ["-lead", "lead-", "_x", "x_", "-", "_"] {
            assert_eq!(
                normalize_channel_name(rejected),
                Err(ChannelSpecInvalid::NameCharset),
                "{rejected} must be refused"
            );
        }
        // ADR-0225 D1: letters of any script (the old rule refused this).
        assert_eq!(normalize_channel_name("도그푸딩"), Ok("도그푸딩".into()));
        // ADR-0225 D2: an inner blank becomes `-` (the old rule refused this).
        assert_eq!(normalize_channel_name("a b"), Ok("a-b".into()));
        // ADR-0225 D3 step 5: a pair only the fullwidth fold and lowercasing
        // make composable (fullwidth E + combining acute) is composed again.
        // No row of the shared vectors needs step 5, so it is pinned here.
        assert_eq!(
            normalize_channel_name("\u{FF25}\u{301}quipe"),
            Ok("\u{E9}quipe".into())
        );
        assert_eq!(
            normalize_channel_name("a!").unwrap_err().to_string(),
            "channel name must use letters, numbers, hyphen, or underscore, and start with a letter or number"
        );

        // Length is answered before the charset, so an over-long name is told
        // the true reason.
        assert_eq!(
            normalize_channel_name("   "),
            Err(ChannelSpecInvalid::NameLength)
        );
        let too_long = "a".repeat(CHANNEL_NAME_MAX_CHARS + 1);
        assert_eq!(
            normalize_channel_name(&too_long),
            Err(ChannelSpecInvalid::NameLength)
        );
        assert!(normalize_channel_name(&"a".repeat(CHANNEL_NAME_MAX_CHARS)).is_ok());
    }

    /// `owner` is minted by creation and nowhere else, so the member route
    /// cannot hand it out — and an unknown role is refused by name rather than
    /// silently downgraded to `member`.
    #[test]
    fn a_membership_role_defaults_to_member_and_never_grants_ownership() {
        assert_eq!(normalize_membership_role(None), Ok("member"));
        assert_eq!(normalize_membership_role(Some("  Admin ")), Ok("admin"));
        assert_eq!(normalize_membership_role(Some("guest")), Ok("guest"));
        assert_eq!(
            normalize_membership_role(Some("owner")),
            Err(ChannelSpecInvalid::MembershipRole),
            "ownership is not transferable through the member route"
        );
        assert_eq!(
            normalize_membership_role(Some("superuser"))
                .unwrap_err()
                .to_string(),
            "membership role must be admin, member, or guest"
        );
    }

    fn at(ms: i64) -> DateTime<Utc> {
        DateTime::from_timestamp_millis(ms).expect("representable instant")
    }

    /// ADR-0206 D12 (#4343). The window is `(now, now + 366 days]`; every edge is pinned, because
    /// the two it is easiest to get wrong — a deadline *at* now, and exactly 366 days out — are
    /// the ones a boundary written with `<` or `<=` flips silently.
    #[test]
    fn a_mute_deadline_must_fall_after_now_and_within_366_days() {
        const DAY_MS: i64 = 86_400_000;
        let now = at(1_800_000_000_000);
        let now_ms = now.timestamp_millis();

        assert_eq!(
            validate_channel_mute(true, Some(now_ms - 1), now),
            Err(MutedUntilInvalid::InPast)
        );
        assert_eq!(
            validate_channel_mute(true, Some(now_ms), now),
            Err(MutedUntilInvalid::InPast),
            "a deadline at now is already over: readers treat `muted_until <= now()` as unmuted"
        );
        assert_eq!(
            validate_channel_mute(true, Some(now_ms + 1), now),
            Ok(ChannelMuteWrite::Mute {
                until: Some(at(now_ms + 1))
            })
        );
        assert_eq!(
            validate_channel_mute(true, Some(now_ms + 366 * DAY_MS), now),
            Ok(ChannelMuteWrite::Mute {
                until: Some(at(now_ms + 366 * DAY_MS))
            }),
            "366 days exactly is the last accepted deadline"
        );
        assert_eq!(
            validate_channel_mute(true, Some(now_ms + 366 * DAY_MS + 1), now),
            Err(MutedUntilInvalid::TooFar)
        );
        assert_eq!(CHANNEL_MUTE_MAX_DAYS, 366);

        // A number chrono cannot represent is as far from now as a number gets.
        assert_eq!(
            validate_channel_mute(true, Some(i64::MAX), now),
            Err(MutedUntilInvalid::TooFar)
        );
        assert_eq!(
            validate_channel_mute(true, Some(i64::MIN), now),
            Err(MutedUntilInvalid::InPast)
        );
    }

    /// No deadline is the old body, unchanged: `{muted: true}` stays an open-ended mute and
    /// `{muted: false}` an un-mute. A deadline on an un-mute is the one pairing refused outright,
    /// whatever the deadline is.
    #[test]
    fn no_deadline_keeps_the_old_meaning_and_an_unmute_takes_none() {
        let now = at(1_800_000_000_000);
        let future = now.timestamp_millis() + 60_000;
        assert_eq!(
            validate_channel_mute(true, None, now),
            Ok(ChannelMuteWrite::Mute { until: None })
        );
        assert_eq!(
            validate_channel_mute(false, None, now),
            Ok(ChannelMuteWrite::Unmute)
        );
        for until in [future, 0, i64::MAX] {
            assert_eq!(
                validate_channel_mute(false, Some(until), now),
                Err(MutedUntilInvalid::NotMuted),
                "an un-mute has no end, so `{until}` must not be quietly dropped"
            );
        }
    }

    #[test]
    fn the_refusals_a_client_branches_on_carry_a_code_and_the_other_does_not() {
        assert_eq!(
            MutedUntilInvalid::InPast.code(),
            Some("muted_until_in_past")
        );
        assert_eq!(
            MutedUntilInvalid::TooFar.code(),
            Some("muted_until_too_far")
        );
        assert_eq!(MutedUntilInvalid::NotMuted.code(), None);
    }

    #[test]
    fn a_blank_topic_is_absent_rather_than_empty() {
        assert_eq!(normalize_channel_topic(None), Ok(None));
        assert_eq!(normalize_channel_topic(Some("   ")), Ok(None));
        assert_eq!(
            normalize_channel_topic(Some("  도그푸딩 1차  ")),
            Ok(Some("도그푸딩 1차".into()))
        );
        assert_eq!(
            normalize_channel_topic(Some(&"긴".repeat(CHANNEL_TOPIC_MAX_CHARS + 1))),
            Err(ChannelSpecInvalid::TopicLength),
            "the bound is characters, not bytes"
        );
        assert!(normalize_channel_topic(Some(&"긴".repeat(CHANNEL_TOPIC_MAX_CHARS))).is_ok());
    }

    /// ADR-0225 D4, second bullet: every letter or mark that renders as nothing
    /// is refused *as hidden*, one code point at a time. The list is a `matches!`
    /// of ranges, so a test over whole names cannot tell which entry is missing;
    /// this walks each listed code point and each end of each range. Each one is
    /// a letter or a mark, so without its entry the charset check would take it
    /// — dropping any single entry makes its row below accept the name.
    #[test]
    fn every_listed_invisible_letter_or_mark_is_refused_as_hidden() {
        let listed: Vec<u32> = [
            0x115F_u32, 0x1160, 0x3164, 0xFFA0, 0x034F, 0x17B4, 0x17B5, 0x180F,
        ]
        .into_iter()
        .chain(0x180B..=0x180D)
        .chain(0xFE00..=0xFE0F)
        .chain(0xE0100..=0xE01EF)
        .collect();
        assert_eq!(listed.len(), 8 + 3 + 16 + 240);
        for code in listed {
            let c = char::from_u32(code).expect("a scalar value");
            let name = format!("가{c}나");
            assert_eq!(
                judge_channel_name(&name),
                Err(ChannelNameRefusal::Hidden),
                "U+{code:04X} must be refused as hidden"
            );
        }
    }

    /// The neighbours of each listed range are *not* hidden: the list is exact,
    /// so a range widened by one (U+FE10, U+E01F0, U+1161 …) is caught too.
    /// U+180E is left out: it is a format character, hidden by category rather than by
    /// the list.
    #[test]
    fn the_code_points_next_to_the_invisible_list_are_ordinary() {
        for code in [
            0x115E_u32, 0x1161, 0x3163, 0x3165, 0xFF9F, 0xFFA1, 0x034E, 0x0350, 0x17B3, 0x17B6,
            0x180A, 0xFE10, 0xE00FF, 0xE01F0,
        ] {
            let c = char::from_u32(code).expect("a scalar value");
            assert_ne!(
                judge_channel_name(&format!("가{c}나")),
                Err(ChannelNameRefusal::Hidden),
                "U+{code:04X} is not on the invisible list"
            );
        }
    }

    /// ADR-0229 R19 (#6457): every `(workspace_role, channel_kind, actor_channel_role)`
    /// cell is pinned. Positive controls (workspace owner/admin on public or joined
    /// private; workspace member who is channel owner/admin) and negative controls
    /// (DM always NotFound, outsider on private always NotFound, ordinary member
    /// Forbidden, guest always Forbidden even with stale channel admin role).
    #[test]
    fn channel_archive_access_matrix_pins_every_role_and_visibility_boundary() {
        use momo_auth::WorkspaceRole as R;

        // DM / group DM is always NotFound regardless of workspace or channel role.
        for ws_role in [R::Owner, R::Admin, R::Member, R::Guest] {
            for ch_role in [
                None,
                Some(R::Owner),
                Some(R::Admin),
                Some(R::Member),
                Some(R::Guest),
            ] {
                assert_eq!(
                    judge_channel_archive_access(ws_role, ChannelKind::Dm, ch_role),
                    ChannelArchiveAccess::NotFound,
                    "DM must look like NotFound for ws={ws_role:?} ch={ch_role:?}"
                );
            }
        }

        // Workspace guest is always Forbidden on public/private, even with a stale
        // channel owner/admin row.
        for kind in [ChannelKind::Public, ChannelKind::Private] {
            for ch_role in [
                None,
                Some(R::Owner),
                Some(R::Admin),
                Some(R::Member),
                Some(R::Guest),
            ] {
                assert_eq!(
                    judge_channel_archive_access(R::Guest, kind, ch_role),
                    ChannelArchiveAccess::Forbidden,
                    "guest must be Forbidden on {kind:?} even with ch={ch_role:?}"
                );
            }
        }

        // Workspace owner/admin: allowed on any public channel and any joined private
        // channel; NotFound on a private channel they do not sit in (zero existence leak).
        for ws_role in [R::Owner, R::Admin] {
            for ch_role in [
                None,
                Some(R::Owner),
                Some(R::Admin),
                Some(R::Member),
                Some(R::Guest),
            ] {
                assert_eq!(
                    judge_channel_archive_access(ws_role, ChannelKind::Public, ch_role),
                    ChannelArchiveAccess::Allowed,
                    "ws {ws_role:?} allowed on public channel with ch={ch_role:?}"
                );
            }
            assert_eq!(
                judge_channel_archive_access(ws_role, ChannelKind::Private, None),
                ChannelArchiveAccess::NotFound,
                "ws {ws_role:?} outside private channel must get NotFound"
            );
            for ch_role in [Some(R::Owner), Some(R::Admin), Some(R::Member)] {
                assert_eq!(
                    judge_channel_archive_access(ws_role, ChannelKind::Private, ch_role),
                    ChannelArchiveAccess::Allowed,
                    "ws {ws_role:?} inside private channel allowed with ch={ch_role:?}"
                );
            }
        }

        // Workspace member: allowed ONLY when live channel owner/admin of THIS channel;
        // NotFound outside the channel; Forbidden as ordinary member/guest inside.
        for kind in [ChannelKind::Public, ChannelKind::Private] {
            assert_eq!(
                judge_channel_archive_access(R::Member, kind, None),
                ChannelArchiveAccess::NotFound,
                "non-member on {kind:?} must get NotFound"
            );
            for admin_ch in [Some(R::Owner), Some(R::Admin)] {
                assert_eq!(
                    judge_channel_archive_access(R::Member, kind, admin_ch),
                    ChannelArchiveAccess::Allowed,
                    "channel {admin_ch:?} on {kind:?} must be Allowed"
                );
            }
            for non_admin_ch in [Some(R::Member), Some(R::Guest)] {
                assert_eq!(
                    judge_channel_archive_access(R::Member, kind, non_admin_ch),
                    ChannelArchiveAccess::Forbidden,
                    "channel {non_admin_ch:?} on {kind:?} must be Forbidden"
                );
            }
        }
    }

    /// ADR-0225 D10 · ADR-0229 R19 (#6489 · #6594): pin both `general` unarchive
    /// edge cases, the bidirectional lock controls, and the no-name legacy `general`
    /// lock when canonical `"general"` is archived, without requiring a database.
    #[test]
    fn unarchive_general_lock_allows_same_name_and_untraps_conflicting_legacy_spellings() {
        let general_spellings = [
            "general",
            "General",
            "  general ",
            "\u{FF47}\u{FF45}\u{FF4E}\u{FF45}\u{FF52}\u{FF41}\u{FF4C}",
        ];

        for stored in general_spellings {
            // When no other archived canonical `"general"` exists:
            // omitting `name` never hits the `general` lock.
            assert!(
                !unarchive_hits_general_lock(stored, None, false, false),
                "stored={stored:?} without name must not hit general lock when no archived canonical general exists"
            );
            assert!(
                !unarchive_hits_general_lock(stored, None, true, false),
                "stored={stored:?} without name must not hit general lock with live conflict"
            );

            // Edge case 1: restoring `general` (or a legacy spelling when no archived
            // canonical `general` exists) with the same folded name passes the lock.
            for same_req in general_spellings {
                assert!(
                    !unarchive_hits_general_lock(stored, Some(same_req), false, false),
                    "stored={stored:?} requested={same_req:?} must pass general lock"
                );
                assert!(
                    !unarchive_hits_general_lock(stored, Some(same_req), true, false),
                    "stored={stored:?} requested={same_req:?} must pass to conflict check"
                );
            }

            // Negative control: when no live channel blocks it, renaming away stays locked.
            assert!(
                unarchive_hits_general_lock(stored, Some("general-renamed"), false, false),
                "stored={stored:?} renamed away without live conflict must stay locked"
            );
            assert!(
                unarchive_hits_general_lock(stored, Some("general-renamed"), false, true),
                "stored={stored:?} renamed away while archived canonical general exists must stay locked"
            );

            // Edge case 2: when another live channel already holds the stored name or
            // `general`, renaming to a non-`general` name unlocks so the channel is not trapped.
            assert!(
                !unarchive_hits_general_lock(stored, Some("general-renamed"), true, false),
                "stored={stored:?} renamed away with live conflict must unlock"
            );
            assert!(
                !unarchive_hits_general_lock(stored, Some("general-renamed"), true, true),
                "stored={stored:?} renamed away with live conflict must unlock even if another archived general exists"
            );
        }

        // #6594 AC 2: when another archived channel holds canonical `"general"` and no
        // live `general` exists, restoring a legacy-spelled channel WITHOUT `name` or
        // WITH `name: "general"` both hit `GeneralLocked` (identical judgment), while
        // restoring canonical `"general"` itself stays allowed and live conflicts still
        // defer to `NameConflict`.
        assert!(
            !unarchive_hits_general_lock("general", None, false, true),
            "canonical general without name stays allowed"
        );
        assert!(
            !unarchive_hits_general_lock("general", Some("general"), false, true),
            "canonical general with same name stays allowed"
        );
        for legacy in [
            "General",
            "  general ",
            "\u{FF47}\u{FF45}\u{FF4E}\u{FF45}\u{FF52}\u{FF41}\u{FF4C}",
        ] {
            assert!(
                unarchive_hits_general_lock(legacy, None, false, true),
                "legacy={legacy:?} without name must hit general lock while canonical general is archived"
            );
            assert!(
                unarchive_hits_general_lock(legacy, Some("general"), false, true),
                "legacy={legacy:?} with name=general must hit general lock while canonical general is archived"
            );
            assert!(
                !unarchive_hits_general_lock(legacy, None, true, true),
                "legacy={legacy:?} without name defers to live NameConflict when general is live"
            );
            assert!(
                !unarchive_hits_general_lock(legacy, Some("general"), true, true),
                "legacy={legacy:?} with name=general defers to live NameConflict when general is live"
            );
        }

        // Negative control (Direction 2): another channel taking `general` stays locked
        // regardless of whether a live or archived `general` exists.
        for take_req in general_spellings {
            for other_live in [false, true] {
                for other_archived in [false, true] {
                    assert!(
                        unarchive_hits_general_lock(
                            "lounge",
                            Some(take_req),
                            other_live,
                            other_archived
                        ),
                        "lounge taking {take_req:?} must stay locked (live={other_live}, archived={other_archived})"
                    );
                }
            }
        }

        // Positive control: unrelated channels restoring without `name` or renaming to
        // unrelated names never hit the lock.
        for other_live in [false, true] {
            for other_archived in [false, true] {
                assert!(!unarchive_hits_general_lock(
                    "lounge",
                    None,
                    other_live,
                    other_archived
                ));
                assert!(!unarchive_hits_general_lock(
                    "lounge",
                    Some("lounge-2"),
                    other_live,
                    other_archived
                ));
            }
        }
    }

    /// #6585 Acceptance #2: `CHANNEL_LIST_D8_GUARD_SQL` must gate `dm_is_group(c)`
    /// inside a `CASE WHEN` whose cheap `COALESCE(cs.last_readable_seq, 0) = 0`
    /// check runs first, and `CHANNEL_SUMMARY_COLUMNS` must gate `is_group`
    /// behind `c.kind = 'dm'` so public/private channels never call `dm_is_group(c)`.
    #[test]
    fn channel_list_guard_checks_readable_seq_before_dm_is_group() {
        let case_pos = CHANNEL_LIST_D8_GUARD_SQL
            .find("AND CASE")
            .expect("CHANNEL_LIST_D8_GUARD_SQL must guard dm_is_group(c) with CASE WHEN");
        let guard = &CHANNEL_LIST_D8_GUARD_SQL[case_pos..];
        let readable_pos = guard
            .find("WHEN COALESCE(cs.last_readable_seq, 0) = 0")
            .expect("CASE WHEN must check last_readable_seq = 0 first");
        let kind_pos = guard
            .find("AND c.kind = 'dm'")
            .expect("CASE WHEN must narrow to c.kind = 'dm'");
        let creator_pos = guard
            .find("AND c.created_by IS DISTINCT FROM $2")
            .expect("CASE WHEN must exclude creator before calling dm_is_group(c)");
        let then_pos = guard
            .find("THEN NOT dm_is_group(c)")
            .expect("dm_is_group(c) must sit in the THEN branch");
        let else_pos = guard
            .find("ELSE TRUE")
            .expect("CASE must fall through to ELSE TRUE");
        assert!(readable_pos < kind_pos);
        assert!(kind_pos < creator_pos);
        assert!(creator_pos < then_pos);
        assert!(then_pos < else_pos);
        assert_eq!(
            CHANNEL_LIST_D8_GUARD_SQL.matches("dm_is_group").count(),
            1,
            "dm_is_group must not appear outside the guarded THEN branch"
        );

        assert!(
            CHANNEL_SUMMARY_COLUMNS
                .contains("CASE WHEN c.kind = 'dm' THEN dm_is_group(c) ELSE FALSE END AS is_group"),
            "CHANNEL_SUMMARY_COLUMNS must gate is_group projection behind c.kind = 'dm'"
        );
        assert_eq!(
            CHANNEL_SUMMARY_COLUMNS.matches("dm_is_group").count(),
            1,
            "dm_is_group must appear only inside the guarded is_group projection"
        );
    }

    /// ADR-0225 D3 · D6 (#6550): folded live-name collision equates legacy spellings
    /// (case, leading/trailing spaces, fullwidth, inner space, decomposed Hangul) in
    /// every direction, including legacy-only `general` spellings.
    #[test]
    fn folded_live_channel_name_conflict_equates_legacy_spellings() {
        let nfd_hangul = "\u{1112}\u{1161}\u{11AB}\u{1100}\u{1173}\u{11AF}";
        let nfc_hangul = "\u{D55C}\u{AE00}";
        let fullwidth_alpha = "\u{FF41}\u{FF4C}\u{FF50}\u{FF48}\u{FF41}";
        let fullwidth_general = "\u{FF47}\u{FF45}\u{FF4E}\u{FF45}\u{FF52}\u{FF41}\u{FF4C}";

        let equivalent_pairs = [
            ("Alpha", "alpha"),
            ("  alpha ", "alpha"),
            ("\u{3000}alpha\u{3000}", "alpha"),
            (fullwidth_alpha, "alpha"),
            ("  alpha ", fullwidth_alpha),
            ("design review", "design-review"),
            ("디자인\u{3000}리뷰", "디자인-리뷰"),
            (nfd_hangul, nfc_hangul),
            ("\u{FF25}\u{0301}quipe", "équipe"),
            // AC 4: live legacy-only `general` spellings must match `LOCKED_CHANNEL_NAME`.
            ("  general ", LOCKED_CHANNEL_NAME),
            (fullwidth_general, LOCKED_CHANNEL_NAME),
            ("General", LOCKED_CHANNEL_NAME),
            ("  general ", fullwidth_general),
        ];

        for (stored, candidate) in equivalent_pairs {
            assert!(
                live_channel_names_conflict([stored], candidate),
                "stored={stored:?} must conflict with candidate={candidate:?}"
            );
            assert!(
                live_channel_names_conflict([candidate], stored),
                "stored={candidate:?} must conflict with candidate={stored:?}"
            );
        }

        // Positive controls: distinct folded names and empty live sets never conflict.
        assert!(!live_channel_names_conflict(Vec::<String>::new(), "alpha"));
        for (stored, candidate) in [
            ("alpha", "alpha-2"),
            ("  general ", "general-2"),
            (fullwidth_general, "general-renamed"),
            ("设计", "設計"),
        ] {
            assert!(
                !live_channel_names_conflict([stored], candidate),
                "stored={stored:?} must not conflict with distinct candidate={candidate:?}"
            );
        }
    }

    /// ADR-0225 D10 (#6550): channel creation locks every spelling folding to `general`
    /// while leaving unrelated names and lookalikes (handled by D7) unlocked.
    #[test]
    fn create_general_lock_blocks_every_folded_spelling_and_allows_others() {
        for locked in [
            "general",
            "General",
            "GENERAL",
            "  general ",
            "\u{3000}General\u{3000}",
            "\u{FF47}\u{FF45}\u{FF4E}\u{FF45}\u{FF52}\u{FF41}\u{FF4C}",
            "\u{FF27}\u{FF45}\u{FF4E}\u{FF45}\u{FF52}\u{FF41}\u{FF4C}",
        ] {
            assert!(
                create_hits_general_lock(locked),
                "create_hits_general_lock({locked:?}) must be true"
            );
        }
        for allowed in [
            "general-2",
            "general_chat",
            "lounge",
            "일반",
            // Cyrillic U+0435 is a distinct script character handled by D7 lookalike guard.
            "g\u{0435}neral",
        ] {
            assert!(
                !create_hits_general_lock(allowed),
                "create_hits_general_lock({allowed:?}) must be false"
            );
        }
    }
}
