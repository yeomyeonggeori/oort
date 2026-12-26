//! What makes an invite usable, who may make one, and what ends it (ADR-0243 D3).
//!
//! One table, [`mintable_invite_roles`], says which invites a person may make with the standing they hold. Minting asks
//! it before it writes, [`read_invite_life`] asks it again whenever an invite is looked at, and
//! [`end_invites_beyond_standing_in_tx`] asks it in the transaction that changes somebody's standing.
//!
//! **Every door that looks at an invite asks [`read_invite_life`]**: the public join, a member spending a code for
//! themselves, an outside agent collecting the code of an approved invite, and the page an invite link opens. It reads
//! and changes nothing. A door that is about to use an invite asks through [`hold_live_invite`]: it locks the row, asks
//! the same question after the lock, and answers with a [`LiveInvite`]. [`spend_invite`] and
//! [`crate::invite::reissue_invite`] take that and nothing else, so no door can spend what this module did not judge.
//!
//! **Standing is judged under the workspace's membership lock**, in shared mode
//! ([`crate::workspace::lock_membership_state_shared`]). Every change of who is in the workspace holds it exclusively, so
//! an invite is made or spent wholly before such a change, and the change then ends it, or wholly after, and is refused.
//! A caller that locks a row first takes this lock before that row.

use momo_auth::{active_workspace_role, WorkspaceRole};
use momo_db::DbError;
use serde_json::{json, Map, Value};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::invite::{invite_role_paused, InviteSpecInvalid};
use crate::workspace::lock_membership_state_shared;

// ---------------------------------------------------------------------------
// who may make what, and how large
// ---------------------------------------------------------------------------

/// The roles an invite may carry when somebody of this standing makes it. An invite that brings an admin in is the
/// owner's to make, as appointing one is (ADR-0128 D2). `None` is somebody with no active place in the workspace.
pub fn mintable_invite_roles(standing: Option<WorkspaceRole>) -> &'static [&'static str] {
    match standing {
        Some(WorkspaceRole::Owner) => &["admin", "member", "guest"],
        Some(WorkspaceRole::Admin) => &["member", "guest"],
        Some(WorkspaceRole::Member | WorkspaceRole::Guest) | None => &[],
    }
}

/// May somebody of this standing make an invite with this role, today?
pub fn may_mint_invite(standing: Option<WorkspaceRole>, invite_role: &str) -> bool {
    mintable_invite_roles(standing).contains(&invite_role)
}

/// The role of an invite that brings an admin in.
const ADMIN: &str = "admin";

/// An invite that brings an admin in is for one person.
pub const ADMIN_INVITE_MAX_USES: i32 = 1;
/// It is over this many days after it was made.
pub const ADMIN_INVITE_DAYS: i64 = 7;
/// The longest any other invite may stand: the longest a screen offers.
pub const INVITE_DAYS_MAX: i64 = 30;
/// The most people any other invite may bring (the column's own ceiling, migration 003).
pub const INVITE_MAX_USES_MAX: i32 = 10_000;

const DAY_MS: i64 = 86_400_000;

/// An expiry is an instant somebody reckoned by their own clock. One that is this little past the longest allowed is a
/// clock running ahead, and is stored as the longest allowed.
const EXPIRY_LEEWAY_MS: i64 = 5 * 60 * 1000;

/// The most people an invite with this role may bring.
pub fn invite_max_uses_ceiling(role: &str) -> i32 {
    if role == ADMIN {
        ADMIN_INVITE_MAX_USES
    } else {
        INVITE_MAX_USES_MAX
    }
}

/// The most days an invite with this role may stand.
pub fn invite_days_ceiling(role: &str) -> i64 {
    if role == ADMIN {
        ADMIN_INVITE_DAYS
    } else {
        INVITE_DAYS_MAX
    }
}

/// What was asked for, against what the role allows. Answers the expiry to store: `None` lets the column's default
/// (seven days) stand, which every role allows.
///
/// [`crate::create_invite`] asks this for every invite that is made; the resolver of a proposed one asks it too, so a
/// card nobody could approve is not raised.
pub fn checked_invite_terms(
    role: &str,
    max_uses: i32,
    expires_at_ms: Option<i64>,
    now_ms: i64,
) -> Result<Option<i64>, InviteSpecInvalid> {
    if !(1..=INVITE_MAX_USES_MAX).contains(&max_uses) {
        return Err(InviteSpecInvalid::MaxUses);
    }
    if max_uses > invite_max_uses_ceiling(role) {
        return Err(InviteSpecInvalid::AdminMaxUses);
    }
    let Some(asked) = expires_at_ms else {
        return Ok(None);
    };
    if asked <= now_ms {
        return Err(InviteSpecInvalid::ExpiresAtMs);
    }
    let latest = now_ms.saturating_add(invite_days_ceiling(role) * DAY_MS);
    if asked > latest.saturating_add(EXPIRY_LEEWAY_MS) {
        return Err(if role == ADMIN {
            InviteSpecInvalid::AdminExpiresAtMs
        } else {
            InviteSpecInvalid::ExpiresTooFar
        });
    }
    Ok(Some(asked.min(latest)))
}

// ---------------------------------------------------------------------------
// what the row itself says
// ---------------------------------------------------------------------------

/// When the invite `i` is over. What is written on an admin invite does not make it last longer than
/// [`ADMIN_INVITE_DAYS`].
pub(crate) fn ends_at_sql() -> String {
    format!(
        "(CASE WHEN i.role = '{ADMIN}' \
               THEN least(i.expires_at, i.created_at + interval '{ADMIN_INVITE_DAYS} days') \
               ELSE i.expires_at END)"
    )
}

/// How many people the invite `i` brings. What is written on an admin invite does not make it more than
/// [`ADMIN_INVITE_MAX_USES`].
pub(crate) fn seats_sql() -> String {
    format!(
        "(CASE WHEN i.role = '{ADMIN}' \
               THEN least(i.max_uses, {ADMIN_INVITE_MAX_USES}) \
               ELSE i.max_uses END)"
    )
}

/// Why the row `i` by itself is over, `NULL` while it is not.
fn row_end_sql() -> String {
    format!(
        "(CASE WHEN i.revoked_at IS NOT NULL THEN 'revoked' \
               WHEN {ends_at} <= now() THEN 'expired' \
               WHEN i.used_count >= {seats} THEN 'exhausted' END)",
        ends_at = ends_at_sql(),
        seats = seats_sql(),
    )
}

// ---------------------------------------------------------------------------
// the card's language and time zone
// ---------------------------------------------------------------------------

/// The languages of the app: `supportedLocales` of `packages/momo-core/src/i18n/locale.ts`, and the contract's
/// `InviteCardLocale`.
pub const INVITE_CARD_LOCALES: [&str; 7] = [
    "ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR",
];

/// `invite_code.metadata` is `{"card": {"locale": …, "timeZone": …}}`, or `{}` when neither was said (ADR-0243, the
/// data contract). There is no other key and no way to hand one in: this is the only thing that writes the column.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct InviteCard {
    locale: Option<&'static str>,
    time_zone: Option<String>,
}

impl InviteCard {
    /// What a request says. A blank value is an absent one; a language the app does not speak is refused here, a time
    /// zone the database does not know when the invite is made.
    pub fn from_request(
        locale: Option<&str>,
        time_zone: Option<&str>,
    ) -> Result<InviteCard, InviteSpecInvalid> {
        let said = |value: Option<&str>| {
            value
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
        };
        let locale = match said(locale) {
            None => None,
            Some(tag) => Some(known_locale(&tag).ok_or(InviteSpecInvalid::Locale)?),
        };
        Ok(InviteCard {
            locale,
            time_zone: said(time_zone),
        })
    }

    pub fn locale(&self) -> Option<&'static str> {
        self.locale
    }

    pub fn time_zone(&self) -> Option<&str> {
        self.time_zone.as_deref()
    }

    pub(crate) fn metadata(&self) -> Value {
        let mut card = Map::new();
        if let Some(locale) = self.locale {
            card.insert("locale".into(), json!(locale));
        }
        if let Some(time_zone) = &self.time_zone {
            card.insert("timeZone".into(), json!(time_zone));
        }
        if card.is_empty() {
            json!({})
        } else {
            json!({ "card": card })
        }
    }

    /// The card of a stored invite. An invite from before there was one, and anything that is not of the shape above,
    /// says neither.
    fn from_metadata(metadata: &Value) -> InviteCard {
        let said = |key: &str| metadata.get("card")?.get(key)?.as_str();
        InviteCard {
            locale: said("locale").and_then(known_locale),
            time_zone: said("timeZone").map(str::to_string),
        }
    }
}

fn known_locale(tag: &str) -> Option<&'static str> {
    INVITE_CARD_LOCALES.into_iter().find(|known| *known == tag)
}

// ---------------------------------------------------------------------------
// is it alive
// ---------------------------------------------------------------------------

/// How a door names the invite it asks about. It has no `Debug`: a code is not to be printed.
#[derive(Clone, Copy)]
pub enum InviteKey<'a> {
    /// The code, already normalised ([`crate::normalized_invite_code`]).
    Code(&'a str),
    Id(Uuid),
}

impl InviteKey<'_> {
    /// The key's share of the `WHERE`, over the bind `$2`.
    fn predicate(self) -> &'static str {
        match self {
            InviteKey::Code(_) => "i.code_hash = momo_invite_code_hash($2)",
            InviteKey::Id(_) => "i.id = $2",
        }
    }
}

/// Why an invite cannot be used. A door words it its own way; the page an invite link opens says nothing of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InviteEnd {
    /// The workspace is gone.
    WorkspaceGone,
    /// A role no invite may grant. The column refuses `owner`; a role added later is not open by default.
    RoleNotJoinable,
    Revoked,
    Expired,
    Exhausted,
    /// Whoever made it could not make it today. The answer is the revoked invite's, with no reason of its own.
    MakerLostStanding,
    /// Its role is paused ([`crate::GUEST_INVITES_ENABLED`]).
    RolePaused,
}

/// One invite as it counts, whatever is written on it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InviteLife {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub role: String,
    pub created_by: Uuid,
    pub max_uses: i32,
    pub used_count: i32,
    pub expires_at_ms: i64,
    pub card: InviteCard,
    /// `None` while the invite can be used.
    pub end: Option<InviteEnd>,
}

impl InviteLife {
    pub fn is_live(&self) -> bool {
        self.end.is_none()
    }
}

/// The invite this key names in `workspace_id`, and whether it can be used now. Reads only: no lock, no write, and it
/// answers for a dead invite as readily as for a live one. `None` when the workspace has no such invite.
///
/// The transaction must be the workspace's own (`momo_db::with_tenant_tx`).
pub async fn read_invite_life(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    key: InviteKey<'_>,
) -> Result<Option<InviteLife>, DbError> {
    type Row = (
        Uuid,
        String,
        Uuid,
        i32,
        i32,
        i64,
        Value,
        Option<String>,
        bool,
    );
    let sql = format!(
        "SELECT i.id, \
                i.role::text, \
                i.created_by, \
                {seats}, \
                i.used_count, \
                floor(extract(epoch from {ends_at}) * 1000)::bigint, \
                i.metadata, \
                {row_end}, \
                EXISTS (SELECT 1 FROM workspace w \
                         WHERE w.id = i.workspace_id AND w.deleted_at IS NULL) \
           FROM invite_code i \
          WHERE i.workspace_id = $1 AND {named}",
        seats = seats_sql(),
        ends_at = ends_at_sql(),
        row_end = row_end_sql(),
        named = key.predicate(),
    );
    let query = sqlx::query_as::<_, Row>(&sql).bind(workspace_id);
    let query = match key {
        InviteKey::Code(code) => query.bind(code),
        InviteKey::Id(id) => query.bind(id),
    };
    let row = query.fetch_optional(&mut *conn).await?;
    // Asked whatever the row says, and of nobody when there is none: how long the answer takes is not to tell one end
    // from another, nor from a code nobody made (ADR-0243 D3).
    let maker = row.as_ref().map_or(Uuid::nil(), |row| row.2);
    let standing = active_workspace_role(conn, workspace_id, maker).await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let (id, role, created_by, max_uses, used_count, expires_at_ms, metadata, row_end, open) = row;

    let end = if !open {
        Some(InviteEnd::WorkspaceGone)
    } else if !mintable_invite_roles(Some(WorkspaceRole::Owner)).contains(&role.as_str()) {
        Some(InviteEnd::RoleNotJoinable)
    } else if let Some(end) = row_end {
        Some(match end.as_str() {
            "expired" => InviteEnd::Expired,
            "exhausted" => InviteEnd::Exhausted,
            _ => InviteEnd::Revoked,
        })
    } else if !may_mint_invite(standing, &role) {
        Some(InviteEnd::MakerLostStanding)
    } else if invite_role_paused(&role) {
        Some(InviteEnd::RolePaused)
    } else {
        None
    };

    Ok(Some(InviteLife {
        id,
        workspace_id,
        role,
        created_by,
        max_uses,
        used_count,
        expires_at_ms,
        card: InviteCard::from_metadata(&metadata),
        end,
    }))
}

/// Why [`hold_live_invite`] has nothing to give.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InviteUnusable {
    /// The workspace has no such invite.
    Unknown,
    Ended(InviteEnd),
}

/// An invite that can be used, with its row locked until this transaction ends. Only [`hold_live_invite`] makes one.
#[derive(Debug)]
#[must_use = "an invite is held to be used"]
pub struct LiveInvite(InviteLife);

impl LiveInvite {
    pub fn life(&self) -> &InviteLife {
        &self.0
    }
}

/// Lock the invite this key names and judge it. The question is [`read_invite_life`]'s, asked after the lock: a
/// transaction that waited for the row reads what the one before it left there.
pub async fn hold_live_invite(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    key: InviteKey<'_>,
) -> Result<Result<LiveInvite, InviteUnusable>, DbError> {
    lock_membership_state_shared(conn, workspace_id).await?;
    let sql = format!(
        "SELECT i.id FROM invite_code i WHERE i.workspace_id = $1 AND {} FOR UPDATE",
        key.predicate()
    );
    let query = sqlx::query_scalar::<_, Uuid>(&sql).bind(workspace_id);
    let query = match key {
        InviteKey::Code(code) => query.bind(code),
        InviteKey::Id(id) => query.bind(id),
    };
    let Some(id) = query.fetch_optional(&mut *conn).await? else {
        return Ok(Err(InviteUnusable::Unknown));
    };
    Ok(
        match read_invite_life(conn, workspace_id, InviteKey::Id(id)).await? {
            None => Err(InviteUnusable::Unknown),
            Some(life) => match life.end {
                None => Ok(LiveInvite(life)),
                Some(end) => Err(InviteUnusable::Ended(end)),
            },
        },
    )
}

/// Use the invite up by one, for this member: the durable record of who spent it, then the count. Answers the
/// redemption, or `None` — with nothing written — when this member spent it before.
///
/// The address is folded in SQL, as every row that holds one is (#1248).
pub async fn spend_invite(
    conn: &mut PgConnection,
    live: LiveInvite,
    member_id: Uuid,
    email: Option<&str>,
    user_agent: Option<&str>,
) -> Result<Option<Uuid>, DbError> {
    let LiveInvite(invite) = live;
    let redemption_id: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO invite_code_redemption \
           (workspace_id, invite_code_id, member_id, email, user_agent) \
         VALUES ($1, $2, $3, lower(btrim($4)), $5) \
         ON CONFLICT (invite_code_id, member_id) DO NOTHING \
         RETURNING id",
    )
    .bind(invite.workspace_id)
    .bind(invite.id)
    .bind(member_id)
    .bind(email)
    .bind(user_agent)
    .fetch_optional(&mut *conn)
    .await?;
    if redemption_id.is_some() {
        sqlx::query(
            "UPDATE invite_code \
                SET used_count = used_count + 1, \
                    last_used_at = now(), \
                    updated_at = now() \
              WHERE id = $1",
        )
        .bind(invite.id)
        .execute(&mut *conn)
        .await?;
    }
    Ok(redemption_id)
}

// ---------------------------------------------------------------------------
// when somebody's standing changes
// ---------------------------------------------------------------------------

/// `invite_code.revocation_reason`, and `reason` in the audit row, of an invite that ended with its maker's standing.
pub const INVITE_ENDED_WITH_STANDING: &str = "inviter_standing_lost";

/// One invite [`end_invites_beyond_standing_in_tx`] ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EndedInvite {
    pub id: Uuid,
    pub role: String,
}

/// End the invites `maker` made and may not make on both sides of a change of their standing: `before` it and `after`
/// it. `None` is no standing at all (suspended, removed, gone). What they may make throughout is left alone.
///
/// Asking about both sides is what keeps an ended invite ended. A member who becomes an admin again made nothing as a
/// member, so whatever is still open from before then is closed as they come back.
///
/// Call it in the transaction that makes the change, with the membership lock held exclusively, whatever the change is:
/// a change that takes nothing away finds nothing to end. An invite that is already over keeps the end it had.
pub async fn end_invites_beyond_standing_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    maker: Uuid,
    before: Option<WorkspaceRole>,
    after: Option<WorkspaceRole>,
    ended_by: Uuid,
) -> Result<Vec<EndedInvite>, DbError> {
    let kept: Vec<&str> = mintable_invite_roles(before)
        .iter()
        .copied()
        .filter(|role| may_mint_invite(after, role))
        .collect();
    let ended: Vec<(Uuid, String)> = sqlx::query_as(&format!(
        "UPDATE invite_code i \
            SET revoked_at = now(), \
                revoked_by = $3, \
                revocation_reason = $4, \
                updated_at = now() \
          WHERE i.workspace_id = $1 \
            AND i.created_by = $2 \
            AND i.role::text <> ALL ($5) \
            AND {row_end} IS NULL \
        RETURNING i.id, i.role::text",
        row_end = row_end_sql(),
    ))
    .bind(workspace_id)
    .bind(maker)
    .bind(ended_by)
    .bind(INVITE_ENDED_WITH_STANDING)
    .bind(kept)
    .fetch_all(&mut *conn)
    .await?;
    Ok(ended
        .into_iter()
        .map(|(id, role)| EndedInvite { id, role })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000_000;

    #[test]
    fn an_owner_makes_every_invite_an_admin_every_one_but_the_admins_and_nobody_else_any() {
        use WorkspaceRole::{Admin, Guest, Member, Owner};
        for (standing, may) in [
            (Some(Owner), [true, true, true]),
            (Some(Admin), [false, true, true]),
            (Some(Member), [false; 3]),
            (Some(Guest), [false; 3]),
            (None, [false; 3]),
        ] {
            for (role, may) in ["admin", "member", "guest"].into_iter().zip(may) {
                assert_eq!(may_mint_invite(standing, role), may, "{standing:?} {role}");
            }
            assert!(!may_mint_invite(standing, "owner"), "{standing:?}");
        }
    }

    #[test]
    fn an_admin_invite_is_for_one_person_and_seven_days() {
        let week = NOW + ADMIN_INVITE_DAYS * DAY_MS;
        assert_eq!(checked_invite_terms("admin", 1, None, NOW), Ok(None));
        assert_eq!(
            checked_invite_terms("admin", 1, Some(week), NOW),
            Ok(Some(week))
        );
        assert_eq!(
            checked_invite_terms("admin", 2, None, NOW),
            Err(InviteSpecInvalid::AdminMaxUses)
        );
        assert_eq!(
            checked_invite_terms("admin", 1, Some(week + EXPIRY_LEEWAY_MS + 1), NOW),
            Err(InviteSpecInvalid::AdminExpiresAtMs)
        );
    }

    #[test]
    fn any_other_invite_stands_thirty_days_at_most() {
        let month = NOW + INVITE_DAYS_MAX * DAY_MS;
        for role in ["member", "guest"] {
            assert_eq!(
                checked_invite_terms(role, 10_000, Some(month), NOW),
                Ok(Some(month))
            );
            assert_eq!(
                checked_invite_terms(role, 1, Some(month + EXPIRY_LEEWAY_MS + 1), NOW),
                Err(InviteSpecInvalid::ExpiresTooFar),
                "{role}"
            );
        }
        assert_eq!(
            checked_invite_terms("member", 10_001, None, NOW),
            Err(InviteSpecInvalid::MaxUses)
        );
        assert_eq!(
            checked_invite_terms("member", 1, Some(NOW), NOW),
            Err(InviteSpecInvalid::ExpiresAtMs)
        );
    }

    /// A phone whose clock runs a little ahead asks for "seven days" and means seven days.
    #[test]
    fn a_clock_running_ahead_gets_the_longest_allowed_and_not_a_refusal() {
        for (role, days) in [("admin", ADMIN_INVITE_DAYS), ("member", INVITE_DAYS_MAX)] {
            let latest = NOW + days * DAY_MS;
            for ahead in [1, EXPIRY_LEEWAY_MS] {
                assert_eq!(
                    checked_invite_terms(role, 1, Some(latest + ahead), NOW),
                    Ok(Some(latest)),
                    "{role} {ahead}"
                );
            }
        }
    }

    #[test]
    fn the_card_holds_a_known_language_and_a_time_zone_and_no_other_key() {
        let card = InviteCard::from_request(Some(" ko-KR "), Some("Asia/Seoul")).unwrap();
        assert_eq!(
            card.metadata(),
            json!({"card": {"locale": "ko-KR", "timeZone": "Asia/Seoul"}})
        );
        assert_eq!(InviteCard::from_metadata(&card.metadata()), card);
        for (locale, time_zone) in [(None, None), (Some(""), Some("  "))] {
            let blank = InviteCard::from_request(locale, time_zone).unwrap();
            assert_eq!(blank, InviteCard::default());
            assert_eq!(blank.metadata(), json!({}));
        }
        for unknown in ["ko", "ko-kr", "en-GB", "de-DE", "<b>"] {
            assert_eq!(
                InviteCard::from_request(Some(unknown), None),
                Err(InviteSpecInvalid::Locale),
                "{unknown}"
            );
        }
        // An old row, and a row of another shape, say nothing; a known half is still read.
        for (stored, locale) in [
            (json!({}), None),
            (json!({"card": "ko-KR"}), None),
            (json!({"card": {"locale": 7, "timeZone": null}}), None),
            (json!({"card": {"locale": "xx-XX"}, "source": "x"}), None),
            (
                json!({"card": {"locale": "ja-JP", "more": 1}}),
                Some("ja-JP"),
            ),
        ] {
            let read = InviteCard::from_metadata(&stored);
            assert_eq!(read.locale(), locale, "{stored}");
            assert_eq!(read.time_zone(), None, "{stored}");
        }
    }

    /// The rules are in one place while no statement about invites is anywhere else. One of another file's own would
    /// have conditions of its own: ask [`read_invite_life`] or [`hold_live_invite`] there.
    #[test]
    fn no_other_file_has_a_statement_about_invites() {
        fn sources(under: &std::path::Path, into: &mut Vec<std::path::PathBuf>) {
            for entry in std::fs::read_dir(under).expect("read a directory") {
                let path = entry.expect("an entry").path();
                if path.is_dir() {
                    sources(&path, into);
                } else if path.extension().is_some_and(|kind| kind == "rs") {
                    into.push(path);
                }
            }
        }
        let workspace = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut files = Vec::new();
        for kind in ["bins", "crates"] {
            for package in std::fs::read_dir(workspace.join(kind)).expect("read the workspace") {
                let source = package.expect("a package").path().join("src");
                if source.is_dir() {
                    sources(&source, &mut files);
                }
            }
        }
        let mut found: Vec<String> = Vec::new();
        for path in files {
            let text = std::fs::read_to_string(&path).expect("read a source");
            let words: Vec<&str> = text.split_whitespace().collect();
            let stated = words.windows(2).any(|pair| {
                let verb = pair[0].trim_start_matches(['"', '(']);
                let table = pair[1].trim_end_matches(['"', ',', ';', ')', '\\']);
                ["FROM", "JOIN", "INTO", "UPDATE"].contains(&verb)
                    && ["invite_code", "public.invite_code"].contains(&table)
            });
            if stated {
                let name = path.strip_prefix(&workspace).expect("inside").display();
                found.push(name.to_string());
            }
        }
        found.sort();
        let here = [
            "crates/momo-settings/src/invite.rs",
            "crates/momo-settings/src/invite_rules.rs",
        ];
        assert_eq!(found, here);
    }
}
