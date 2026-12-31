//! Workspace message search — read-only, tenant-scoped, membership-filtered
//! (B1.2). Ports Swift `SearchRoutes.swift` (:19-214).
//!
//! ## Why `ILIKE` and not a tsvector
//!
//! `message_body_trgm_idx` (`001_init.sql:196`) is a `gin (body gin_trgm_ops)`
//! index over live, non-null bodies. `pg_trgm` answers **`ILIKE '%needle%'`** —
//! substring containment — from that index, which is the parity target: the
//! query matches inside words and across languages that do not tokenize on
//! spaces, and it needs no stemming configuration per language. A tsvector would
//! be a different product decision (and a migration), so it is deliberately not
//! made here.
//!
//! Three things keep the surface honest, all of them Swift's:
//!   * **`%`, `_`, `\` in the query are literal text** ([`literal_like_pattern`])
//!     — a user searching for `50%` is not writing a wildcard.
//!   * **Membership is a JOIN, not a filter applied afterwards** — a hit can only
//!     come from a channel the caller has not left, so search cannot become a
//!     read-side hole around private channels.
//!   * **The cursor is the full `(created_at, seq, id)` tuple**, matching the
//!     `ORDER BY`, so paging is total: no row is skipped or repeated when two
//!     messages share a timestamp.
//!
//! The pgvector *memory plane* (migrations 027/028) is a separate surface and is
//! deliberately out of scope.
//!
//! ## Scope (#1931 / BT-3)
//!
//! A search runs against one [`SearchScope`]: every channel the caller still
//! belongs to, or exactly one of them. Narrowing is a **predicate added to the
//! same membership JOIN**, never a filter over a workspace-wide result set, so a
//! channel-scoped page costs what it looks like it costs and the private-channel
//! guarantee above holds unchanged in both scopes.
//!
//! The scope is also **sealed into the cursor**. Paging keys on
//! `(created_at, seq, id)`, which says nothing about *which* rows were being
//! walked; replaying a channel-scoped cursor against the workspace scope (or
//! against a different channel) would silently resume a different result set at
//! a position that means nothing in it — pages would overlap or skip, and the
//! client would read it as a paging bug rather than as its own mistake. So the
//! cursor carries its channel and a mismatch is refused ([`SearchScope::accept_cursor`]).

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::{DateTime, Utc};
use momo_db::DbError;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::channel_restriction::ChannelRestriction;

/// Optional narrowing predicates for message search (#7700).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SearchFilters {
    pub author_member_id: Option<Uuid>,
    /// Inclusive lower bound (`m.created_at >= from`), epoch milliseconds.
    pub from_ms: Option<i64>,
    /// Exclusive upper bound (`m.created_at < to`), epoch milliseconds.
    pub to_ms: Option<i64>,
}

impl SearchFilters {
    pub fn is_empty(self) -> bool {
        self.author_member_id.is_none() && self.from_ms.is_none() && self.to_ms.is_none()
    }
}

/// Default page size (Swift `?? 20`).
pub const SEARCH_LIMIT_DEFAULT: i64 = 20;
/// Maximum page size (Swift `min(max(…, 1), 50)`).
pub const SEARCH_LIMIT_MAX: i64 = 50;
/// Minimum query length (Swift `query.count >= 2`).
pub const SEARCH_QUERY_MIN_CHARS: usize = 2;

/// What a search request is scoped to (#1931 / BT-3).
///
/// [`SearchScope::Channel`] carries a channel the **route has already
/// authorized** — this type is a query shape, not a permission. Membership is
/// still the JOIN in [`SEARCH_FROM`], so an unauthorized id narrows the result
/// set to nothing rather than widening it to something.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchScope {
    /// Every channel the caller has not left — the B1.2 default, and what a
    /// request without `channel=` still means.
    Workspace,
    /// One channel of the caller's.
    Channel(Uuid),
}

impl SearchScope {
    /// The channel this scope narrows to, or `None` for the workspace scope.
    pub fn channel_id(self) -> Option<Uuid> {
        match self {
            SearchScope::Workspace => None,
            SearchScope::Channel(channel_id) => Some(channel_id),
        }
    }

    /// Accept `cursor` only if it was minted under this same scope.
    ///
    /// A cursor from an older client carries no channel; under the workspace
    /// scope that is the same request it always was, so it is accepted. Under a
    /// channel scope it is not — an un-sealed position cannot be proven to
    /// belong to this narrower walk, and guessing is how pages start skipping
    /// rows.
    pub fn accept_cursor(self, cursor: SearchCursor) -> Result<SearchCursor, SearchRequestInvalid> {
        if cursor.scope_channel_id == self.channel_id() && cursor.scope_filters.is_none() {
            Ok(cursor)
        } else {
            Err(SearchRequestInvalid::CursorScopeMismatch)
        }
    }

    /// [`Self::accept_cursor`], and the cursor's restriction seal must be `restriction`'s
    /// (ADR-0216 증보 D20): a cursor minted with no restriction, or under another list, is a
    /// different walk in both directions. The seal is compared, never trusted — the rows are
    /// always narrowed by the restriction the credential carries on this request.
    pub fn accept_cursor_within(
        self,
        restriction: ChannelRestriction<'_>,
        cursor: SearchCursor,
    ) -> Result<SearchCursor, SearchRequestInvalid> {
        self.accept_cursor_for(restriction, SearchFilters::default(), cursor)
    }

    /// [`Self::accept_cursor_within`] plus the filter seal (#7700): a cursor minted under a
    /// different `author` / `from` / `to` combination is refused with `CursorScopeMismatch`.
    pub fn accept_cursor_for(
        self,
        restriction: ChannelRestriction<'_>,
        filters: SearchFilters,
        cursor: SearchCursor,
    ) -> Result<SearchCursor, SearchRequestInvalid> {
        if cursor.scope_within != restriction_seal(restriction)
            || cursor.scope_filters != filters_seal(filters)
            || cursor.scope_channel_id != self.channel_id()
        {
            return Err(SearchRequestInvalid::CursorScopeMismatch);
        }
        Ok(cursor)
    }
}

fn filters_seal(f: SearchFilters) -> Option<Uuid> {
    if f.is_empty() {
        return None;
    }
    let mut h = Sha256::new();
    let mut feed = |bytes: Option<&[u8]>| match bytes {
        Some(b) => {
            h.update([1u8]);
            h.update(b);
        }
        None => h.update([0u8]),
    };
    feed(f.author_member_id.as_ref().map(|u| u.as_bytes().as_slice()));
    let (from_b, to_b) = (
        f.from_ms.map(i64::to_be_bytes),
        f.to_ms.map(i64::to_be_bytes),
    );
    feed(from_b.as_ref().map(<[u8; 8]>::as_slice));
    feed(to_b.as_ref().map(<[u8; 8]>::as_slice));
    Some(Uuid::from_bytes(h.finalize()[..16].try_into().unwrap()))
}

/// The seal a restricted walk writes into its cursors: the first 16 bytes of SHA-256 over the
/// sorted, de-duplicated channel list, or `None` without a restriction (so an unrestricted
/// cursor stays byte-identical to the one this server has always emitted).
fn restriction_seal(restriction: ChannelRestriction<'_>) -> Option<Uuid> {
    let listed = restriction.listed()?;
    let mut ids = listed.to_vec();
    ids.sort_unstable();
    ids.dedup();
    let mut hasher = Sha256::new();
    for id in &ids {
        hasher.update(id.as_bytes());
    }
    let digest = hasher.finalize();
    let mut seal = [0u8; 16];
    seal.copy_from_slice(&digest[..16]);
    Some(Uuid::from_bytes(seal))
}

/// One search hit (Swift `WorkspaceMessageSearchHitDTO`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchHit {
    pub channel_id: Uuid,
    pub message_id: Uuid,
    pub seq: i64,
    pub author_member_id: Uuid,
    /// Microseconds since the epoch. The wire DTO divides by 1000; the cursor
    /// keeps the full precision so paging cannot collapse two messages written
    /// in the same millisecond.
    pub created_at_micros: i64,
    /// Body window around the first match, bounded by the server.
    pub snippet: String,
    /// Zero-based offset of the match inside `snippet`.
    pub match_offset: i32,
}

impl SearchHit {
    /// The cursor that resumes paging *after* this hit, under `scope`.
    ///
    /// The scope is an argument rather than a field of the hit because it is a
    /// property of the *request*, not of the row: the same message is a legal
    /// hit under both scopes, and only the request knows which walk this page
    /// belongs to.
    pub fn cursor(&self, scope: SearchScope) -> SearchCursor {
        SearchCursor {
            created_at_micros: self.created_at_micros,
            seq: self.seq,
            message_id: self.message_id,
            scope_channel_id: scope.channel_id(),
            scope_within: None,
            scope_filters: None,
        }
    }
}

/// The opaque page cursor.
///
/// Field order and names are the Swift `SearchRoutes.Cursor` property order and
/// names, and `messageID` serializes as Foundation's **uppercase** UUID string,
/// because a cursor minted by one server must be accepted by the other. Decoding
/// stays case-insensitive (`Uuid::parse_str`), so a lowercase cursor from an
/// older client still works.
///
/// `scopeChannelID` (#1931) is the one addition, and it is written **only when a
/// channel scope minted the cursor**: a workspace-scoped cursor is byte-identical
/// to the one this server has always emitted, so no client and no Swift decoder
/// sees a new key on the page it already knew. Decoding defaults it to `None`,
/// so a cursor minted before this field existed still decodes — as the
/// workspace-scoped cursor it in fact was.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchCursor {
    #[serde(rename = "createdAtMicros")]
    pub created_at_micros: i64,
    pub seq: i64,
    #[serde(
        rename = "messageID",
        serialize_with = "serialize_uuid_uppercase",
        deserialize_with = "deserialize_uuid_any_case"
    )]
    pub message_id: Uuid,
    /// The channel this cursor was minted under, or `None` for the workspace
    /// scope. Uppercase like `messageID`, for the same Foundation reason.
    #[serde(
        rename = "scopeChannelID",
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_optional_uuid_uppercase",
        deserialize_with = "deserialize_optional_uuid_any_case"
    )]
    pub scope_channel_id: Option<Uuid>,
    /// The restriction seal of a developer token's restricted walk (ADR-0216 증보 D20), written
    /// only by one; absent for every other cursor.
    #[serde(
        rename = "scopeWithin",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub scope_within: Option<Uuid>,
    /// Seal of active `author`/`from`/`to` filters (#7700); absent when unfiltered.
    #[serde(
        rename = "scopeFilters",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub scope_filters: Option<Uuid>,
}

fn serialize_uuid_uppercase<S: Serializer>(id: &Uuid, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&id.to_string().to_uppercase())
}

fn deserialize_uuid_any_case<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Uuid, D::Error> {
    let raw = String::deserialize(deserializer)?;
    Uuid::parse_str(&raw).map_err(serde::de::Error::custom)
}

fn serialize_optional_uuid_uppercase<S: Serializer>(
    id: &Option<Uuid>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match id {
        // `skip_serializing_if` means this arm is unreachable through the
        // struct; it exists so the helper stays total.
        None => serializer.serialize_none(),
        Some(id) => serializer.serialize_str(&id.to_string().to_uppercase()),
    }
}

fn deserialize_optional_uuid_any_case<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Uuid>, D::Error> {
    let raw = Option::<String>::deserialize(deserializer)?;
    match raw {
        None => Ok(None),
        Some(raw) => Uuid::parse_str(&raw)
            .map(Some)
            .map_err(serde::de::Error::custom),
    }
}

/// Why a search request was refused before touching the database.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SearchRequestInvalid {
    /// Swift: 400 `q must contain at least 2 characters`. A one-character
    /// trigram query would scan the table, so this is a cost guard as much as a
    /// usability one.
    #[error("q must contain at least 2 characters")]
    QueryTooShort,
    /// Swift: 400 `invalid cursor` — unparseable, or carrying a negative
    /// position that no row can have.
    #[error("invalid cursor")]
    InvalidCursor,
    /// 400 (#1931): the cursor decoded, but it was minted under a different
    /// scope. Its own 400 rather than `InvalidCursor` because the cursor is not
    /// malformed — it is being replayed against the wrong result set, and a
    /// client that reads "invalid cursor" will look for a corruption bug it does
    /// not have. Nothing is leaked: the caller already holds both scopes.
    #[error("cursor was minted for a different search scope")]
    CursorScopeMismatch,
}

/// Trim and length-check the query (Swift `normalizedQuery`).
pub fn normalize_query(raw: Option<&str>) -> Result<String, SearchRequestInvalid> {
    let query = raw.unwrap_or("").trim().to_string();
    if query.chars().count() < SEARCH_QUERY_MIN_CHARS {
        return Err(SearchRequestInvalid::QueryTooShort);
    }
    Ok(query)
}

/// Clamp the page size to `1..=50`, defaulting to 20 (Swift's clamp).
pub fn clamp_search_limit(limit: Option<i64>) -> i64 {
    limit
        .unwrap_or(SEARCH_LIMIT_DEFAULT)
        .clamp(1, SEARCH_LIMIT_MAX)
}

/// Escape `\`, `%` and `_` so the query is matched as literal text, then wrap it
/// in `%…%` (Swift `literalLikePattern`).
pub fn literal_like_pattern(query: &str) -> String {
    let escaped = query
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    format!("%{escaped}%")
}

/// Encode a cursor for the wire: base64url, unpadded (Swift replaces `+`/`/`
/// and strips `=`, which is exactly base64url-no-pad).
pub fn encode_search_cursor(cursor: &SearchCursor) -> String {
    let json = serde_json::to_vec(cursor).expect("cursor serializes");
    URL_SAFE_NO_PAD.encode(json)
}

/// Decode a wire cursor, rejecting anything unparseable or negative.
pub fn decode_search_cursor(encoded: &str) -> Result<SearchCursor, SearchRequestInvalid> {
    // Swift re-pads before decoding, so a padded cursor from an older client is
    // still valid input; accept both spellings.
    let normalized = encoded.trim_end_matches('=');
    let bytes = URL_SAFE_NO_PAD
        .decode(normalized)
        .map_err(|_| SearchRequestInvalid::InvalidCursor)?;
    let cursor: SearchCursor =
        serde_json::from_slice(&bytes).map_err(|_| SearchRequestInvalid::InvalidCursor)?;
    if cursor.created_at_micros < 0 || cursor.seq < 0 {
        return Err(SearchRequestInvalid::InvalidCursor);
    }
    Ok(cursor)
}

/// A page of hits plus the cursor for the next one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchPage {
    pub hits: Vec<SearchHit>,
    pub next_cursor: Option<SearchCursor>,
    /// Total matching messages for channel-scoped search (#7700); `None` for workspace search.
    pub total_count: Option<i64>,
}

/// The `SELECT` list shared by the cursored and un-cursored queries. `$4` is the
/// raw query text (used for the snippet window), never the LIKE pattern (`$3`).
const SEARCH_COLS: &str = "m.channel_id AS channel_id, \
     m.id AS message_id, \
     m.seq AS seq, \
     m.author_member_id AS author_member_id, \
     round(extract(epoch FROM m.created_at) * 1000000)::bigint AS created_at_micros, \
     substring(effective.body FROM greatest(strpos(lower(effective.body), lower($4)) - 80, 1) \
                       FOR char_length($4) + 160) AS snippet, \
     (strpos(lower(effective.body), lower($4)) \
        - greatest(strpos(lower(effective.body), lower($4)) - 80, 1))::int AS match_offset, \
     strpos(lower(effective.body), lower($4)) AS match_at, \
     CASE WHEN strpos(lower(effective.body COLLATE \"C\"), 'momo_') > 0 \
            OR strpos(lower(effective.body COLLATE \"C\"), 'code=') > 0 \
            OR strpos(effective.body COLLATE \"C\", '%') > 0 \
            OR effective.body ~ '[\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2069\\uFEFF]' \
          THEN effective.body END AS link_body";

/// Characters of a body in front of the match, and around it, that a snippet carries ([`SEARCH_COLS`]).
const SNIPPET_LEAD: usize = 80;
const SNIPPET_AROUND: usize = 160;

/// The membership-scoped visible channel CTE shared by both cursored and
/// un-cursored search queries.
///
/// Empty group DMs (`dm_is_group(c)` with `last_readable_seq = 0`) stay hidden
/// from non-creators just like lists and `read-state` (ADR-0221 D8), so system
/// lines (`group_created`, `renamed`) do not surface an invisible room in search.
///
/// Why this sits inside a `MATERIALIZED` CTE with a `LATERAL (... LIMIT 1)` probe:
///   * `ms.workspace_id = $1 AND ms.member_id = $2 AND ms.left_at IS NULL` runs
///     first, and the `LATERAL` probe pins `c.workspace_id = $1` and
///     `cs.workspace_id = $1` before evaluating the hide predicate, so neither
///     other workspaces nor non-member channels can reach `dm_is_group(c)`.
///   * `LIMIT 1` prevents PostgreSQL from pulling up the `LATERAL` probe, and
///     `AS MATERIALIZED` prevents flattening the room filter into the `message`
///     join; without that fence, table growth in other workspaces can flip the
///     plan so `message` joins `channel` / `channel_seq` before
///     `effective.body ILIKE $4` (which depends on `LEFT JOIN workspace_membership`)
///     and invokes `dm_is_group(c)` once per system message row instead of at
///     most once per empty DM room.
///   * A `CASE WHEN` gates `dm_is_group(c)` behind the cheap column checks
///     (`COALESCE(cs.last_readable_seq, 0) = 0`, `c.kind = 'dm'`,
///     `c.created_by IS DISTINCT FROM $2`): PostgreSQL guarantees `CASE` does
///     not evaluate `THEN` when `WHEN` is false, whereas `AND` inside `NOT (...)`
///     can invoke the non-inlined `SET search_path` function on every room.
const SEARCH_VISIBLE_CHANNELS_HEAD: &str = "WITH visible_channels AS MATERIALIZED ( \
     SELECT ms.channel_id, ms.role AS membership_role \
       FROM membership ms \
       JOIN member caller \
         ON caller.id = ms.member_id \
        AND caller.workspace_id = $1 \
        AND caller.status = 'active' \
        AND caller.deleted_at IS NULL \
       JOIN LATERAL ( \
         SELECT c.id \
           FROM channel c \
           LEFT JOIN channel_seq cs \
             ON cs.channel_id = c.id \
            AND cs.workspace_id = $1 \
          WHERE c.id = ms.channel_id \
            AND c.workspace_id = $1 \
            AND CASE \
              WHEN COALESCE(cs.last_readable_seq, 0) = 0 \
               AND c.kind = 'dm' \
               AND c.created_by IS DISTINCT FROM $2 \
              THEN NOT dm_is_group(c) \
              ELSE TRUE \
            END \
          LIMIT 1 \
       ) visible_ch ON TRUE \
      WHERE ms.workspace_id = $1 \
        AND ms.member_id = $2 \
        AND ms.left_at IS NULL";

/// The message-matching FROM/WHERE both variants share (joining the
/// already-filtered `visible_channels` CTE).
///
/// #6521: for a guest caller (workspace guest or channel guest), server-written
/// `non_owner` / `connector_non_owner` notices project to their nameless copy
/// before matching and snippet extraction, so searching for a hidden owner's
/// display name yields 0 hits and snippets carry 0 chars of owner name/id.
const SEARCH_FROM: &str = "FROM message m \
     JOIN visible_channels vc \
       ON vc.channel_id = m.channel_id \
     LEFT JOIN workspace_membership caller_wm \
       ON caller_wm.workspace_id = $1 \
      AND caller_wm.member_id = $2 \
     CROSS JOIN LATERAL ( \
       SELECT CASE \
                WHEN (COALESCE(caller_wm.role = 'guest', false) OR vc.membership_role = 'guest') \
                 AND m.props->>'source' = 'server.subscription_agent.notice.v1' \
                 AND m.props->>'subscription_notice' = 'non_owner' \
                THEN '개인 에이전트예요. 팀이 함께 부르는 에이전트는 AI 화면에서 만들 수 있어요.' \
                WHEN (COALESCE(caller_wm.role = 'guest', false) OR vc.membership_role = 'guest') \
                 AND m.props->>'source' = 'server.subscription_agent.notice.v1' \
                 AND m.props->>'subscription_notice' = 'connector_non_owner' \
                THEN '이 에이전트는 주인의 앱 권한으로 움직여서, 주인만 부를 수 있어요.' \
                WHEN strpos(m.body, '{{ref:') = 0 THEN m.body \
                ELSE regexp_replace(m.body, '\\{\\{ref:[1-5]\\}\\}', '[참조]', 'g') \
              END AS body \
     ) effective \
    WHERE m.workspace_id = $1 \
      AND m.deleted_at IS NULL \
      AND m.body IS NOT NULL \
      AND (m.props->>'source') IS DISTINCT FROM 'server.project_news.v1' \
      AND effective.body ILIKE $3";

fn build_filter_sql(filters: SearchFilters, slot: &mut usize) -> String {
    let mut sql = String::new();
    for (active, col_op) in [
        (filters.author_member_id.is_some(), "m.author_member_id ="),
        (filters.from_ms.is_some(), "m.created_at >="),
        (filters.to_ms.is_some(), "m.created_at <"),
    ] {
        if active {
            sql.push_str(&format!(" AND {col_op} ${}", *slot));
            *slot += 1;
        }
    }
    sql
}

fn build_search_sql(
    scope: SearchScope,
    has_cursor: bool,
    restricted: bool,
    filters: SearchFilters,
) -> String {
    let order = "ORDER BY m.created_at DESC, m.seq DESC, m.id DESC LIMIT $5";
    let mut slot = if has_cursor { 9usize } else { 6usize };
    let (cte_scope, msg_scope) = match scope {
        SearchScope::Workspace => (String::new(), String::new()),
        SearchScope::Channel(_) => {
            let s = slot;
            slot += 1;
            (
                format!(" AND ms.channel_id = ${s}"),
                format!(" AND m.channel_id = ${s}"),
            )
        }
    };
    let within = if restricted {
        let s = slot;
        slot += 1;
        format!(" AND ms.channel_id = ANY(${s}::uuid[])")
    } else {
        String::new()
    };
    let filter_sql = build_filter_sql(filters, &mut slot);
    let cursor_clause = if has_cursor {
        " AND (m.created_at, m.seq, m.id) < ( \
            to_timestamp($6::double precision / 1000000.0), $7, $8)"
    } else {
        ""
    };
    format!(
        "{SEARCH_VISIBLE_CHANNELS_HEAD}{cte_scope}{within}) \
         SELECT {SEARCH_COLS} {SEARCH_FROM}{cursor_clause}{msg_scope}{filter_sql} {order}"
    )
}

fn build_search_count_sql(restricted: bool, filters: SearchFilters) -> String {
    let mut slot = 5usize;
    let within = if restricted {
        let s = slot;
        slot += 1;
        format!(" AND ms.channel_id = ANY(${s}::uuid[])")
    } else {
        String::new()
    };
    let filter_sql = build_filter_sql(filters, &mut slot);
    format!(
        "{SEARCH_VISIBLE_CHANNELS_HEAD} AND ms.channel_id = $4{within}) \
         SELECT COUNT(*)::bigint {SEARCH_FROM} AND m.channel_id = $4{filter_sql}"
    )
}

fn bind_filters<'q>(
    mut stmt: sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments>,
    filters: SearchFilters,
) -> Result<sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments>, DbError> {
    if let Some(author) = filters.author_member_id {
        stmt = stmt.bind(author);
    }
    for ms in [filters.from_ms, filters.to_ms].into_iter().flatten() {
        let ts = DateTime::<Utc>::from_timestamp_millis(ms).ok_or_else(|| {
            DbError::Sqlx(sqlx::Error::Protocol(
                "search timestamp out of range".into(),
            ))
        })?;
        stmt = stmt.bind(ts);
    }
    Ok(stmt)
}

/// The snippet of a body that may spell an invite (#4965, #8079): the same window, cut from the **masked** body.
/// The database's own window may begin inside a link or a code, where nothing says any more that it is one. The
/// statement sends every body with one of the four things an invite is not written without — `momo_`, `code=`, the
/// percent sign of an encoded one, an invisible character inside one — and `momo_wire::invite_link` judges it.
/// `match_at` is `strpos`'s: 1-based, 0 for none.
fn masked_snippet(body: &str, match_at: i32, query_chars: usize) -> (String, i32) {
    let at = usize::try_from(match_at - 1).unwrap_or(0);
    let (masked, at) = crate::invite_link::mask_links_at(body, at);
    let from = at.saturating_sub(SNIPPET_LEAD);
    let snippet = masked
        .chars()
        .skip(from)
        .take(query_chars + SNIPPET_AROUND)
        .collect();
    let offset = if match_at > 0 { (at - from) as i32 } else { -1 };
    (snippet, offset)
}

fn decode_hit(row: &sqlx::postgres::PgRow, query_chars: usize) -> Result<SearchHit, sqlx::Error> {
    let (snippet, match_offset) = match row.try_get::<Option<String>, _>("link_body")? {
        Some(body) => masked_snippet(&body, row.try_get("match_at")?, query_chars),
        None => (row.try_get("snippet")?, row.try_get("match_offset")?),
    };
    Ok(SearchHit {
        channel_id: row.try_get("channel_id")?,
        message_id: row.try_get("message_id")?,
        seq: row.try_get("seq")?,
        author_member_id: row.try_get("author_member_id")?,
        created_at_micros: row.try_get("created_at_micros")?,
        snippet,
        match_offset,
    })
}

/// Search the caller's readable messages under `scope`, newest first.
///
/// `limit` is the page size; one extra row is fetched to decide whether a next
/// cursor exists, and is not returned.
///
/// `scope` must already be authorized by the caller (see
/// `routes::search::messages`): this function narrows, it does not admit.
pub async fn search_messages(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    scope: SearchScope,
    query: &str,
    cursor: Option<SearchCursor>,
    limit: i64,
) -> Result<SearchPage, DbError> {
    search_messages_within(
        conn,
        workspace_id,
        member_id,
        scope,
        ChannelRestriction::Unrestricted,
        SearchFilters::default(),
        query,
        cursor,
        limit,
    )
    .await
}

/// [`search_messages`], narrowed by a developer token's channel restriction (ADR-0216 증보
/// D20) and optional `author`/`from`/`to` filters (#7700). Channel-scoped searches also return
/// `total_count` using the same visibility CTE and predicates.
#[allow(clippy::too_many_arguments)]
pub async fn search_messages_within(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    scope: SearchScope,
    restriction: ChannelRestriction<'_>,
    filters: SearchFilters,
    query: &str,
    cursor: Option<SearchCursor>,
    limit: i64,
) -> Result<SearchPage, DbError> {
    let pattern = literal_like_pattern(query);
    let listed = restriction.listed();
    let sql = build_search_sql(scope, cursor.is_some(), listed.is_some(), filters);

    let mut statement = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(member_id)
        .bind(&pattern)
        .bind(query)
        .bind(limit + 1);
    if let Some(cursor) = cursor {
        statement = statement
            .bind(cursor.created_at_micros)
            .bind(cursor.seq)
            .bind(cursor.message_id);
    }
    if let Some(channel_id) = scope.channel_id() {
        statement = statement.bind(channel_id);
    }
    if let Some(ids) = listed {
        statement = statement.bind(ids);
    }
    let rows = bind_filters(statement, filters)?
        .fetch_all(&mut *conn)
        .await?;

    let total_count = match scope.channel_id() {
        None => None,
        Some(channel_id) => {
            let count_sql = build_search_count_sql(listed.is_some(), filters);
            let mut stmt = sqlx::query(&count_sql)
                .bind(workspace_id)
                .bind(member_id)
                .bind(&pattern)
                .bind(channel_id);
            if let Some(ids) = listed {
                stmt = stmt.bind(ids);
            }
            let row = bind_filters(stmt, filters)?.fetch_one(&mut *conn).await?;
            Some(row.try_get::<i64, _>(0).map_err(DbError::from)?)
        }
    };

    let decoded: Vec<SearchHit> = rows
        .iter()
        .map(|row| decode_hit(row, query.chars().count()))
        .collect::<Result<_, _>>()
        .map_err(DbError::from)?;
    let has_more = decoded.len() as i64 > limit;
    let hits: Vec<SearchHit> = decoded.into_iter().take(limit as usize).collect();
    let next_cursor = if has_more {
        hits.last().map(|hit| SearchCursor {
            scope_within: restriction_seal(restriction),
            scope_filters: filters_seal(filters),
            ..hit.cursor(scope)
        })
    } else {
        None
    };
    Ok(SearchPage {
        hits,
        next_cursor,
        total_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_one_character_query_is_refused() {
        assert_eq!(
            normalize_query(Some(" a ")),
            Err(SearchRequestInvalid::QueryTooShort)
        );
        assert_eq!(
            normalize_query(None),
            Err(SearchRequestInvalid::QueryTooShort)
        );
        assert_eq!(normalize_query(Some("  ab  ")), Ok("ab".to_string()));
    }

    #[test]
    fn limits_clamp_to_the_swift_bounds() {
        assert_eq!(clamp_search_limit(None), 20);
        assert_eq!(clamp_search_limit(Some(0)), 1);
        assert_eq!(clamp_search_limit(Some(-3)), 1);
        assert_eq!(clamp_search_limit(Some(30)), 30);
        assert_eq!(clamp_search_limit(Some(9_000)), 50);
    }

    #[test]
    fn a_snippet_holds_no_part_of_an_invite_link_wherever_the_match_is() {
        for link in [
            format!(
                "https://oort.example/join?code=Ab3-_xQ7zK9&server={}",
                "s".repeat(120)
            ),
            format!(
                "https://oort.example/?server={}&code=Ab3-_xQ7zK9mN8vB4xCzK9",
                "s".repeat(120)
            ),
        ] {
            let body = format!("초대 링크예요 {link} 끝말 {}", "가".repeat(200));
            let length = body.chars().count();
            for at in 0..length {
                let (snippet, offset) = masked_snippet(&body, at as i32 + 1, 2);
                for part in ["Ab3", "zK9", "code", "ssss"] {
                    assert!(!snippet.contains(part), "{at}: {snippet}");
                }
                assert!(snippet.chars().count() <= 2 + SNIPPET_AROUND);
                assert!(
                    (0..=SNIPPET_LEAD as i32).contains(&offset),
                    "{at}: {offset}"
                );
            }
            let at = body[..body.find("끝말").unwrap()].chars().count();
            let (snippet, offset) = masked_snippet(&body, at as i32 + 1, 2);
            let matched: String = snippet.chars().skip(offset as usize).take(2).collect();
            assert_eq!(matched, "끝말");
            assert_eq!(masked_snippet(&body, 0, 2).1, -1);
        }
        // Every shape the app takes for an invite (ADR-0243 D12), with the window at each character of it.
        let windows = |text: &str| {
            let length = text.chars().count() as i32;
            let snippets = (1..=length).map(|at| masked_snippet(text, at, 2).0);
            snippets.collect::<Vec<_>>().join("\n")
        };
        let shown = momo_test_support::shapes_shown_by(windows);
        assert_eq!(shown, Vec::<String>::new());
    }

    /// A user searching for `100%` or `foo_bar` is searching for text, not
    /// writing a pattern. Drop the escaping and both become wildcards.
    #[test]
    fn like_metacharacters_are_matched_literally() {
        assert_eq!(literal_like_pattern("100%"), "%100\\%%");
        assert_eq!(literal_like_pattern("foo_bar"), "%foo\\_bar%");
        assert_eq!(literal_like_pattern("a\\b"), "%a\\\\b%");
        assert_eq!(literal_like_pattern("plain"), "%plain%");
    }

    #[test]
    fn cursors_round_trip_and_carry_swift_key_names() {
        let cursor = SearchCursor {
            created_at_micros: 1_764_547_200_123_456,
            seq: 42,
            message_id: Uuid::from_u128(0xfeed),
            scope_channel_id: None,
            scope_within: None,
            scope_filters: None,
        };
        let encoded = encode_search_cursor(&cursor);
        assert_eq!(decode_search_cursor(&encoded), Ok(cursor));

        // base64url, unpadded — the exact alphabet Swift produces.
        assert!(!encoded.contains('+') && !encoded.contains('/') && !encoded.contains('='));

        let json = String::from_utf8(URL_SAFE_NO_PAD.decode(&encoded).unwrap()).unwrap();
        assert!(json.contains("\"createdAtMicros\""), "{json}");
        assert!(json.contains("\"messageID\""), "{json}");
        assert!(
            json.contains(&cursor.message_id.to_string().to_uppercase()),
            "Foundation renders UUIDs uppercase; a lowercase cursor would not \
             round-trip through the Swift server: {json}"
        );
        assert!(
            !json.contains("scopeChannelID"),
            "a workspace-scoped cursor must stay byte-identical to the pre-#1931 \
             wire — a new key here is a decoder surprise for every older \
             client: {json}"
        );
    }

    #[test]
    fn a_padded_or_lowercase_cursor_still_decodes() {
        let cursor = SearchCursor {
            created_at_micros: 1,
            seq: 2,
            message_id: Uuid::from_u128(3),
            scope_channel_id: None,
            scope_within: None,
            scope_filters: None,
        };
        let padded = format!("{}==", encode_search_cursor(&cursor));
        assert_eq!(decode_search_cursor(&padded), Ok(cursor));

        let lowercase = URL_SAFE_NO_PAD.encode(
            serde_json::json!({
                "createdAtMicros": 1,
                "seq": 2,
                "messageID": cursor.message_id.to_string(),
            })
            .to_string(),
        );
        assert_eq!(decode_search_cursor(&lowercase), Ok(cursor));
    }

    #[test]
    fn a_garbage_or_negative_cursor_is_a_rejection_not_a_scan() {
        assert_eq!(
            decode_search_cursor("!!!not-base64!!!"),
            Err(SearchRequestInvalid::InvalidCursor)
        );
        let negative = URL_SAFE_NO_PAD.encode(
            serde_json::json!({
                "createdAtMicros": -1,
                "seq": 0,
                "messageID": Uuid::nil().to_string().to_uppercase(),
            })
            .to_string(),
        );
        assert_eq!(
            decode_search_cursor(&negative),
            Err(SearchRequestInvalid::InvalidCursor)
        );
    }
    /// The sealed half of the scope contract (#1931): the channel rides in the
    /// cursor, and a cursor from the other scope is refused rather than walked.
    #[test]
    fn a_channel_scoped_cursor_carries_its_channel_and_refuses_the_other_scope() {
        let channel = Uuid::from_u128(0xc0ffee);
        let other = Uuid::from_u128(0xbeef);
        let hit = SearchHit {
            channel_id: channel,
            message_id: Uuid::from_u128(7),
            seq: 3,
            author_member_id: Uuid::from_u128(9),
            created_at_micros: 1_764_547_200_000_000,
            snippet: "…".into(),
            match_offset: 0,
        };

        let scoped = hit.cursor(SearchScope::Channel(channel));
        assert_eq!(scoped.scope_channel_id, Some(channel));
        let encoded = encode_search_cursor(&scoped);
        let decoded = decode_search_cursor(&encoded).expect("round-trips");
        assert_eq!(decoded, scoped);
        let json = String::from_utf8(URL_SAFE_NO_PAD.decode(&encoded).unwrap()).unwrap();
        assert!(
            json.contains(&channel.to_string().to_uppercase()),
            "the sealed channel is uppercase like messageID: {json}"
        );

        // Same position, three different walks: only its own is resumed.
        assert_eq!(
            SearchScope::Channel(channel).accept_cursor(decoded),
            Ok(decoded)
        );
        assert_eq!(
            SearchScope::Workspace.accept_cursor(decoded),
            Err(SearchRequestInvalid::CursorScopeMismatch),
            "widening the scope mid-page would resume a bigger result set at a \
             position that means nothing in it"
        );
        assert_eq!(
            SearchScope::Channel(other).accept_cursor(decoded),
            Err(SearchRequestInvalid::CursorScopeMismatch)
        );

        // And the mirror: a workspace cursor may not be narrowed mid-page.
        let unscoped = hit.cursor(SearchScope::Workspace);
        assert_eq!(unscoped.scope_channel_id, None);
        assert_eq!(SearchScope::Workspace.accept_cursor(unscoped), Ok(unscoped));
        assert_eq!(
            SearchScope::Channel(channel).accept_cursor(unscoped),
            Err(SearchRequestInvalid::CursorScopeMismatch)
        );
    }

    /// A cursor minted before #1931 has no `scopeChannelID` at all. It is still
    /// a workspace-scoped cursor, so the workspace scope must keep accepting it
    /// — this is the compatibility half of the seal.
    #[test]
    fn a_pre_scope_cursor_still_pages_the_workspace() {
        let legacy = URL_SAFE_NO_PAD.encode(
            serde_json::json!({
                "createdAtMicros": 1_764_547_200_123_456i64,
                "seq": 5,
                "messageID": Uuid::from_u128(11).to_string().to_uppercase(),
            })
            .to_string(),
        );
        let decoded = decode_search_cursor(&legacy).expect("an older cursor still decodes");
        assert_eq!(decoded.scope_channel_id, None);
        assert!(SearchScope::Workspace.accept_cursor(decoded).is_ok());
    }

    #[test]
    fn the_scope_reports_its_channel() {
        let channel = Uuid::from_u128(42);
        assert_eq!(SearchScope::Workspace.channel_id(), None);
        assert_eq!(SearchScope::Channel(channel).channel_id(), Some(channel));
    }

    /// #6547 Acceptance #1 + room-level fence: the assembled search SQL must
    /// evaluate `dm_is_group(c)` inside a `MATERIALIZED` per-room CTE behind
    /// workspace/membership filters and a `CASE WHEN` whose cheap
    /// `COALESCE(cs.last_readable_seq, 0) = 0` check runs first, so non-empty
    /// rooms never pay for `dm_is_group(c)` and empty rooms pay at most once
    /// per room regardless of how many system messages or other-workspace rows
    /// exist.
    #[test]
    fn empty_group_dm_guard_checks_readable_seq_before_dm_is_group() {
        let sql = build_search_sql(
            SearchScope::Workspace,
            false,
            false,
            SearchFilters::default(),
        );
        let cte_pos = sql
            .find("WITH visible_channels AS MATERIALIZED")
            .expect("search SQL must isolate per-room visibility inside a MATERIALIZED CTE");
        let lateral_pos = sql
            .find("JOIN LATERAL")
            .expect("visible_channels must probe channel/channel_seq per membership via LATERAL");
        let ws_pin_pos = sql[lateral_pos..]
            .find("AND c.workspace_id = $1")
            .map(|p| lateral_pos + p)
            .expect("LATERAL probe must explicitly pin c.workspace_id = $1");
        let case_pos = sql
            .find("AND CASE")
            .expect("search SQL must guard dm_is_group(c) with CASE WHEN");
        let guard = &sql[case_pos..];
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
        let limit_pos = guard
            .find("LIMIT 1")
            .expect("LATERAL probe must keep LIMIT 1 to prevent subquery pull-up");
        let msg_from_pos = sql
            .find("FROM message m")
            .expect("outer query must read FROM message m after visible_channels");
        assert!(cte_pos < lateral_pos);
        assert!(lateral_pos < ws_pin_pos);
        assert!(ws_pin_pos < case_pos);
        assert!(readable_pos < kind_pos);
        assert!(kind_pos < creator_pos);
        assert!(creator_pos < then_pos);
        assert!(then_pos < else_pos);
        assert!(else_pos < limit_pos);
        assert!(case_pos + limit_pos < msg_from_pos);
        assert_eq!(
            sql.matches("dm_is_group").count(),
            1,
            "dm_is_group must not appear outside the guarded THEN branch"
        );
        assert_eq!(
            SEARCH_FROM.matches("dm_is_group").count(),
            0,
            "dm_is_group must stay inside visible_channels, never in the message join"
        );

        let scoped = build_search_sql(
            SearchScope::Channel(Uuid::from_u128(1)),
            false,
            false,
            SearchFilters::default(),
        );
        assert!(scoped.contains("AND ms.channel_id = $6)"));
        assert!(scoped.contains("AND m.channel_id = $6 ORDER BY"));

        let scoped_cursored = build_search_sql(
            SearchScope::Channel(Uuid::from_u128(1)),
            true,
            false,
            SearchFilters::default(),
        );
        assert!(scoped_cursored.contains("AND ms.channel_id = $9)"));
        assert!(scoped_cursored.contains("AND m.channel_id = $9 ORDER BY"));
    }

    /// ADR-0216 증보 D20: a restriction is a predicate of the visible-channel CTE in the next
    /// free bind, and its seal makes a cursor from another range a 400 in both directions.
    #[test]
    fn a_restriction_narrows_the_range_and_seals_the_cursor() {
        let channel = SearchScope::Channel(Uuid::from_u128(1));
        let in_cte = |sql: String, slot: &str| sql.contains(&format!("= ANY({slot}::uuid[]))"));
        let none = SearchFilters::default();
        assert!(in_cte(
            build_search_sql(SearchScope::Workspace, false, true, none),
            "$6"
        ));
        assert!(in_cte(
            build_search_sql(SearchScope::Workspace, true, true, none),
            "$9"
        ));
        assert!(in_cte(build_search_sql(channel, true, true, none), "$10"));
        assert!(!build_search_sql(channel, true, false, none).contains("ANY("));

        let listed = [Uuid::from_u128(7), Uuid::from_u128(8)];
        let within = ChannelRestriction::Within(&listed);
        let other = [Uuid::from_u128(7)];
        let sealed = SearchCursor {
            created_at_micros: 1,
            seq: 1,
            message_id: Uuid::from_u128(3),
            scope_channel_id: None,
            scope_within: restriction_seal(within),
            scope_filters: None,
        };
        let open = SearchCursor {
            scope_within: None,
            ..sealed
        };
        let scope = SearchScope::Workspace;
        assert_eq!(scope.accept_cursor_within(within, sealed), Ok(sealed));
        let reordered = [listed[1], listed[0]];
        let same = ChannelRestriction::Within(&reordered);
        assert_eq!(scope.accept_cursor_within(same, sealed), Ok(sealed));
        for (restriction, cursor) in [
            (ChannelRestriction::Unrestricted, sealed),
            (within, open),
            (ChannelRestriction::Within(&other), sealed),
        ] {
            assert_eq!(
                scope.accept_cursor_within(restriction, cursor),
                Err(SearchRequestInvalid::CursorScopeMismatch)
            );
        }
        let wire = encode_search_cursor(&open);
        let wire_json = String::from_utf8(URL_SAFE_NO_PAD.decode(wire).unwrap()).unwrap();
        assert!(!wire_json.contains("scopeWithin"));
        assert!(!wire_json.contains("scopeFilters"));
    }

    #[test]
    fn filters_seal_into_cursor_and_append_to_hits_and_count_sql() {
        let ch = SearchScope::Channel(Uuid::from_u128(1));
        let author_a = Uuid::from_u128(0xaa);
        let author_b = Uuid::from_u128(0xbb);
        let full = SearchFilters {
            author_member_id: Some(author_a),
            from_ms: Some(1_000),
            to_ms: Some(2_000),
        };
        let hits_sql = build_search_sql(ch, false, false, full);
        assert!(hits_sql.contains("AND m.channel_id = $6 AND m.author_member_id = $7 AND m.created_at >= $8 AND m.created_at < $9 ORDER BY"));
        let count_sql = build_search_count_sql(false, full);
        assert!(count_sql.contains("JOIN visible_channels vc"));
        assert!(count_sql.contains("AND ms.channel_id = $4)"));
        assert!(count_sql.contains("AND m.channel_id = $4 AND m.author_member_id = $5 AND m.created_at >= $6 AND m.created_at < $7"));

        let sealed = SearchCursor {
            created_at_micros: 1,
            seq: 1,
            message_id: Uuid::from_u128(3),
            scope_channel_id: ch.channel_id(),
            scope_within: None,
            scope_filters: filters_seal(full),
        };
        assert!(ch
            .accept_cursor_for(ChannelRestriction::Unrestricted, full, sealed)
            .is_ok());
        for different in [
            SearchFilters::default(),
            SearchFilters {
                author_member_id: Some(author_b),
                ..full
            },
            SearchFilters {
                from_ms: Some(1_001),
                ..full
            },
            SearchFilters {
                to_ms: Some(2_001),
                ..full
            },
            SearchFilters {
                from_ms: None,
                to_ms: Some(1_000),
                author_member_id: None,
            },
        ] {
            assert_eq!(
                ch.accept_cursor_for(ChannelRestriction::Unrestricted, different, sealed),
                Err(SearchRequestInvalid::CursorScopeMismatch)
            );
        }
    }
}
