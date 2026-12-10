//! Kometto's 「정해진 말」 — the closed list a sleeping default team AI speaks from (#6773).
//!
//! The rule is the ADR-0201 증보 on the default agent 「코메토」 (정해진 말 조항): the six sentences
//! below are the confirmed list of that amendment (2026-12-10), copied verbatim.
//!
//! What this file guarantees, and how:
//!
//! * **The list is closed.** [`ScriptedLine`] is an enum with six members (A1 ~ A6). A sentence that
//!   is not a member has no way to be written by [`post_scripted_in_tx`], the one writer.
//! * **Every scripted message carries the mark.** The mark is `props.source` =
//!   [`KOMETTO_SCRIPTED_SOURCE`] plus `props.scripted` (line, word key, place values, doors). It is
//!   put on by [`scripted_props`] **after** any caller props, so a caller cannot write a scripted line
//!   without it or overwrite it. The `agent_worker.` prefix is in the server's provenance namespace
//!   (`routes::messages::is_server_provenance_entry`), so a client's own send cannot forge it.
//! * **Place values are inert.** A sentence's names (the default identity's current display name,
//!   the person's) go through one rule, [`inert_slot_value`] — length cap, no line break, no
//!   mention, link or markdown-link fragment — and the same value is the body's and the params'.
//! * **The body stands on its own.** The Korean sentence is the message body, so a build that knows
//!   nothing of the word key or the doors still shows a whole sentence; no sentence points at a
//!   button (「아래」, 「이 단추」 …).
//! * **No model, no ledger.** Nothing here calls a provider or writes `usage_ledger`; the message
//!   goes through the one send path (`channel_seq` bump + `message` + broadcast outbox, the
//!   caller's transaction).
//!
//! Who speaks from this list is decided by [`is_default_identity_in_tx`] — one function, so the
//! seating issue's value can replace its rule in one place.

use chrono::{DateTime, Utc};
use momo_db::{DbError, PgConnection};
use momo_messaging::{
    active_workspace_role, send_run_line_in_tx, MessageType, NewMessage, SentMessage, WorkspaceRole,
};
use serde_json::{json, Map, Value};
use uuid::Uuid;

use momo_agent::inert_display_name;

/// The display name the default identity is seated with, and the value of the self slot when its
/// current display name is blank or inert to nothing.
pub const DEFAULT_IDENTITY_DISPLAY_NAME: &str = "코메토";

/// The `message.props` key a scripted message carries its line, word key, place values and doors
/// under. Server-owned: a client's send that carries it has it dropped (the server's props rule).
pub const SCRIPTED_PROPS_KEY: &str = "scripted";

/// The longest a place value (the default identity's own name, a person's name) may be, in
/// characters, after it is made inert ([`inert_slot_value`]).
pub const SLOT_VALUE_MAX_CHARS: usize = 64;

/// The handle the default identity is seated with (owner-confirmed 2026-12-10, new workspaces
/// only). **Provisional rule** for [`is_default_identity_in_tx`] until the seating issue lands its
/// own value; existing workspaces keep `oort-helper` and never match.
pub const DEFAULT_IDENTITY_HANDLE: &str = "kometto";

/// `props.source` of every scripted message — the mark. Server-owned by its prefix.
pub const KOMETTO_SCRIPTED_SOURCE: &str = "agent_worker.kometto.scripted.v1";

/// Same person, same thread, same line: at most one scripted message per window.
pub const SCRIPTED_THROTTLE_SECONDS: i64 = 600;

/// Audit actions of the call path (A3 · A4).
pub const SCRIPTED_POSTED_ACTION: &str = "agent.kometto.scripted_posted";
pub const SCRIPTED_THROTTLED_ACTION: &str = "agent.kometto.scripted_throttled";
/// The call came from someone who is not an active person (an agent, a delegation): no line.
pub const SCRIPTED_SKIPPED_ACTION: &str = "agent.kometto.scripted_skipped";
pub const SCRIPTED_AUDIT_SCHEMA: &str = "momo.agent.kometto_scripted.v1";

/// The closed list (owner-confirmed 2026-12-10). The numbers are the mockup's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ScriptedLine {
    /// A1 — the first owner's greeting.
    GreetingFirstOwner,
    /// A2 — the greeting of a person who joined by invitation, once per person.
    GreetingInvitee,
    /// A3 — called while there is no AI.
    NoAi,
    /// A4 — called while the attached AI cannot be reached.
    AiUnreachable,
    /// A5 — heard 「조용히」. Declared here; wired by the self-speaking issue.
    QuietOn,
    /// A6 — heard 「다시 말해도 돼」. Declared here; wired by the self-speaking issue.
    QuietOff,
}

/// Every member of the list, in the mockup's order. The conformance test compares this with an
/// independent table of the confirmed sentences.
pub const SCRIPTED_LINES: [ScriptedLine; 6] = [
    ScriptedLine::GreetingFirstOwner,
    ScriptedLine::GreetingInvitee,
    ScriptedLine::NoAi,
    ScriptedLine::AiUnreachable,
    ScriptedLine::QuietOn,
    ScriptedLine::QuietOff,
];

/// The place value of the person's display name (A2).
const NAME_SLOT: &str = "{이름}";
/// The place value of the default identity's **current** display name (A1 · A2): a sentence says
/// the name the member has now, not the name it was seated with.
const SELF_SLOT: &str = "{self}";
/// The copula after the self slot (「예요」 / 「이에요」), chosen by the name's last letter ([`copula`]).
const COPULA_SLOT: &str = "{예요}";

impl ScriptedLine {
    /// The mockup's number.
    pub fn number(self) -> &'static str {
        match self {
            Self::GreetingFirstOwner => "A1",
            Self::GreetingInvitee => "A2",
            Self::NoAi => "A3",
            Self::AiUnreachable => "A4",
            Self::QuietOn => "A5",
            Self::QuietOff => "A6",
        }
    }

    /// The word key a screen draws the sentence from, in the viewer's language.
    pub fn key(self) -> &'static str {
        match self {
            Self::GreetingFirstOwner => "kometto.scripted.greetingFirstOwner",
            Self::GreetingInvitee => "kometto.scripted.greetingInvitee",
            Self::NoAi => "kometto.scripted.noAi",
            Self::AiUnreachable => "kometto.scripted.aiUnreachable",
            Self::QuietOn => "kometto.scripted.quietOn",
            Self::QuietOff => "kometto.scripted.quietOff",
        }
    }

    /// The Korean sentence of the confirmed list with its place values open: `{self}` (the default
    /// identity's current name, followed in A1 by `{예요}`, its copula) and `{이름}` (the person's
    /// name). Rendered with the seated name 「코메토」 it is the confirmed sentence letter for letter.
    pub fn template(self) -> &'static str {
        match self {
            Self::GreetingFirstOwner => {
                "안녕하세요, {self}{예요}. 지금은 AI가 없어서 정해진 말만 할 수 있고, AI를 붙이면 그때부터 직접 답해요."
            }
            Self::GreetingInvitee => {
                "{이름} 님, 안녕하세요. 저는 {self}이고, 지금은 정해진 말만 할 수 있어요."
            }
            Self::NoAi => {
                "아직 AI가 없어서 답을 지어내지 않을게요. AI를 붙이면 그때 답할 수 있어요."
            }
            Self::AiUnreachable => {
                "지금은 AI에 닿지 못해서 답하지 못해요. 관리자가 AI 화면에서 연결을 확인할 수 있어요."
            }
            Self::QuietOn => "알겠어요. 이 채널에서는 부를 때만 말할게요.",
            Self::QuietOff => "알겠어요. 이 채널에서 다시 먼저 말할 수 있어요.",
        }
    }

    /// The doors this line may carry, before the reader's rights narrow them ([`doors_for`]).
    pub fn door_candidates(self) -> &'static [Door] {
        match self {
            Self::GreetingFirstOwner => &[Door::AttachAi],
            Self::NoAi => &[Door::AttachAi, Door::InviteTeammates, Door::LocalAgent],
            Self::AiUnreachable => &[Door::OpenAi],
            Self::GreetingInvitee | Self::QuietOn | Self::QuietOff => &[],
        }
    }

    /// Does the sentence carry the person's name?
    pub fn takes_name(self) -> bool {
        self.template().contains(NAME_SLOT)
    }

    /// Does the sentence carry the default identity's own name?
    pub fn takes_self(self) -> bool {
        self.template().contains(SELF_SLOT)
    }

    /// The line a stored word key names, or `None` for a key outside the list.
    pub fn from_key(key: &str) -> Option<Self> {
        SCRIPTED_LINES.into_iter().find(|line| line.key() == key)
    }
}

/// A place a scripted line may open (owner-confirmed: four kinds).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Door {
    /// 「AI 붙이기」
    AttachAi,
    /// 「팀원 초대」
    InviteTeammates,
    /// 「내 컴퓨터의 에이전트」
    LocalAgent,
    /// 「AI 열기」
    OpenAi,
}

/// Every door kind.
pub const DOORS: [Door; 4] = [
    Door::AttachAi,
    Door::InviteTeammates,
    Door::LocalAgent,
    Door::OpenAi,
];

impl Door {
    /// The wire id a screen draws the button from.
    pub fn kind(self) -> &'static str {
        match self {
            Self::AttachAi => "attach_ai",
            Self::InviteTeammates => "invite_teammates",
            Self::LocalAgent => "local_agent",
            Self::OpenAi => "open_ai",
        }
    }

    /// The Korean label (a fallback; a screen draws its own word for the kind).
    pub fn label(self) -> &'static str {
        match self {
            Self::AttachAi => "AI 붙이기",
            Self::InviteTeammates => "팀원 초대",
            Self::LocalAgent => "내 컴퓨터의 에이전트",
            Self::OpenAi => "AI 열기",
        }
    }

    /// The in-app place the door opens.
    pub fn href(self) -> &'static str {
        match self {
            Self::AttachAi | Self::OpenAi => momo_agent::PROVIDER_REQUIRED_ACTION_HREF,
            Self::InviteTeammates => "/settings?section=invites",
            Self::LocalAgent => "/settings?section=code",
        }
    }

    /// May a person with `role` go through this door? (ADR-0201 증보 2026-12-10, 문의 규칙.)
    /// 「AI 붙이기」 follows the start card of the same name: every non-guest (the screen shows the team
    /// AI's road to whoever may set it and the personal agent's road to everyone else). 「AI 열기」 is
    /// an admin's. Invitations are a workspace owner's or admin's (`require_admin`); a personal agent
    /// is any non-guest person's (`personal_agents::require_owner`).
    pub fn open_to(self, role: WorkspaceRole) -> bool {
        let guest = matches!(role, WorkspaceRole::Guest);
        match self {
            Self::AttachAi | Self::LocalAgent => !guest,
            Self::OpenAi | Self::InviteTeammates => role.is_admin(),
        }
    }
}

/// The doors `line` carries for a reader with `role` (no role → none). The sentence never changes
/// with the set; an empty set is a whole message.
pub fn doors_for(line: ScriptedLine, role: Option<WorkspaceRole>) -> Vec<Door> {
    let Some(role) = role else {
        return Vec::new();
    };
    line.door_candidates()
        .iter()
        .copied()
        .filter(|door| door.open_to(role))
        .collect()
}

/// The two place values a scripted sentence may carry, each already made inert by
/// [`inert_slot_value`] — the same value goes into the body and into `props.scripted.params`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlotValues {
    /// The default identity's current display name (`{self}`).
    pub self_name: String,
    /// The person's display name (`{이름}`).
    pub name: String,
}

impl SlotValues {
    /// `self_display` is the default identity's display name; the person's name is their display
    /// name, else their handle, else 「팀원」 (each candidate made inert first, so a name that is
    /// nothing but a mention or a link falls through to the next one).
    pub fn new(
        self_display: Option<&str>,
        person_display: Option<&str>,
        person_handle: Option<&str>,
    ) -> Self {
        Self {
            self_name: inert_slot_value(&[self_display], DEFAULT_IDENTITY_DISPLAY_NAME),
            name: inert_slot_value(&[person_display, person_handle], "팀원"),
        }
    }

    /// The seated name and the fallback person name — what a sentence reads like before any name
    /// is known.
    pub fn seated() -> Self {
        Self::new(None, None, None)
    }
}

/// **The one rule for a place value** (ADR-0201 증보 2026-12-10, 자리 값). A display name is a
/// person's (or an admin's) own text and the scripted message goes out under the mark to everyone
/// in the channel, so before it is put in a sentence it is made inert:
///
/// * line breaks become a space; every other control or invisible formatting character, and the
///   braces a place value is written with, are removed;
/// * a fragment (split on white space) that would read as a mention (contains `@` or `<`), a
///   markdown link (starts with `[`) or a link (contains `://` or starts with `www.`) is removed;
/// * block markers at the very start (`#` `>` `-` `+` `*` `=` `|`) are removed, since A2 opens
///   with the name;
/// * the markdown characters left over are made inert ([`inert_display_name`]);
/// * at most [`SLOT_VALUE_MAX_CHARS`] characters are kept.
///
/// The candidates are tried in order and the first that is not empty after all of that is the
/// value; if none is left, `fallback`.
pub fn inert_slot_value(candidates: &[Option<&str>], fallback: &str) -> String {
    candidates
        .iter()
        .flatten()
        .map(|raw| inert_one_slot_value(raw))
        .find(|value| !value.is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

fn inert_one_slot_value(raw: &str) -> String {
    let flat: String = raw
        .chars()
        .filter_map(|c| match c {
            '\n' | '\r' | '\t' | '\u{0B}' | '\u{0C}' | '\u{85}' | '\u{2028}' | '\u{2029}' => {
                Some(' ')
            }
            // A brace cannot open a place value of its own inside the sentence.
            '{' | '}' => None,
            c if c.is_control() || is_invisible_format(c) => None,
            c => Some(c),
        })
        .collect();
    let kept: Vec<&str> = flat
        .split_whitespace()
        .filter(|fragment| !reads_as_mention_or_link(fragment))
        .collect();
    let joined = kept.join(" ");
    let unblocked = joined.trim_start_matches(|c: char| {
        matches!(c, '#' | '>' | '-' | '+' | '*' | '=' | '|') || c.is_whitespace()
    });
    let inert = inert_display_name(unblocked);
    let capped: String = inert.chars().take(SLOT_VALUE_MAX_CHARS).collect();
    capped.trim().to_string()
}

/// Zero-width and bidirectional formatting characters: invisible, and able to reorder what a reader
/// sees.
fn is_invisible_format(c: char) -> bool {
    matches!(
        c,
        '\u{AD}'
            | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{2069}'
            | '\u{FEFF}'
    )
}

fn reads_as_mention_or_link(fragment: &str) -> bool {
    let lower = fragment.to_lowercase();
    fragment.contains('@')
        || fragment.contains('<')
        || fragment.starts_with('[')
        || fragment.contains("://")
        || lower.starts_with("www.")
}

/// 「예요」 or 「이에요」 after `name`, by its last letter (ADR-0201 증보 2026-12-10, 글의 언어): a
/// Hangul syllable without a final consonant takes 「예요」, with one 「이에요」; a digit by how it is
/// read (0 1 3 6 7 8 → 「이에요」, 2 4 5 9 → 「예요」); a Latin `l` `m` `n` → 「이에요」; anything else
/// 「예요」. An approximation for Latin letters — a miss only makes the Korean body's particle awkward.
pub fn copula(name: &str) -> &'static str {
    match name.chars().last() {
        Some(c @ '\u{AC00}'..='\u{D7A3}') => {
            if (u32::from(c) - 0xAC00) % 28 == 0 {
                "예요"
            } else {
                "이에요"
            }
        }
        Some('0' | '1' | '3' | '6' | '7' | '8') => "이에요",
        Some(c) if matches!(c.to_ascii_lowercase(), 'l' | 'm' | 'n') => "이에요",
        _ => "예요",
    }
}

/// The body: the confirmed sentence with its place values put in. The values come from
/// [`SlotValues`], already inert (the body is rendered as markdown).
pub fn scripted_body(line: ScriptedLine, slots: &SlotValues) -> String {
    let mut body = line.template().to_string();
    if line.takes_self() {
        body = body
            .replace(COPULA_SLOT, copula(&slots.self_name))
            .replace(SELF_SLOT, &slots.self_name);
    }
    if line.takes_name() {
        body = body.replace(NAME_SLOT, &slots.name);
    }
    body
}

/// `message.props` of a scripted message: `extra` (the caller's facts — run, thread, recipient)
/// first, then the mark, so no caller key can replace it.
pub fn scripted_props(
    line: ScriptedLine,
    slots: &SlotValues,
    doors: &[Door],
    extra: Value,
) -> Value {
    let mut props = match extra {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let mut params = Map::new();
    if line.takes_self() {
        params.insert("self".into(), json!(slots.self_name));
    }
    if line.takes_name() {
        params.insert("name".into(), json!(slots.name));
    }
    let doors: Vec<Value> = doors
        .iter()
        .map(|door| json!({ "kind": door.kind(), "label": door.label(), "href": door.href() }))
        .collect();
    props.insert("source".into(), json!(KOMETTO_SCRIPTED_SOURCE));
    props.insert(
        SCRIPTED_PROPS_KEY.into(),
        json!({
            "line": line.number(),
            "key": line.key(),
            "params": Value::Object(params),
            "doors": doors,
        }),
    );
    Value::Object(props)
}

/// One scripted message to write.
#[derive(Debug, Clone)]
pub struct ScriptedPost<'a> {
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    /// The default identity's member id — the message is the agent's own, a `text` line. Its current
    /// display name is read in the writer's transaction for `{self}`.
    pub author_member_id: Uuid,
    pub line: ScriptedLine,
    /// The person's display name and handle, for the lines that take a name.
    pub name: Option<&'a str>,
    pub handle: Option<&'a str>,
    pub doors: Vec<Door>,
    pub root_id: Option<Uuid>,
    pub client_msg_id: Option<Uuid>,
    pub run_id: Option<Uuid>,
    /// Facts the caller adds to the props (never the mark).
    pub extra_props: Value,
}

/// **The one writer.** A `text` message authored by the agent member, through the single send path
/// in the caller's transaction (`channel_seq` + `message` + outbox commit together). The author's
/// display name is read here, so every sentence says the name the member has now.
pub async fn post_scripted_in_tx(
    conn: &mut PgConnection,
    post: ScriptedPost<'_>,
) -> Result<SentMessage, DbError> {
    let self_display: Option<String> =
        sqlx::query_scalar("SELECT display_name FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(post.workspace_id)
            .bind(post.author_member_id)
            .fetch_optional(&mut *conn)
            .await?;
    let slots = SlotValues::new(self_display.as_deref(), post.name, post.handle);
    let body = scripted_body(post.line, &slots);
    let props = scripted_props(post.line, &slots, &post.doors, post.extra_props);
    send_run_line_in_tx(
        conn,
        post.workspace_id,
        NewMessage {
            channel_id: post.channel_id,
            author_member_id: post.author_member_id,
            message_type: MessageType::Text,
            body: Some(body),
            props,
            root_id: post.root_id,
            reply_to_id: None,
            client_msg_id: post.client_msg_id,
            run_id: post.run_id,
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await
}

/// Is `agent_member_id` this workspace's **default identity** — the member that speaks from the
/// closed list while it has no AI? **The one judgement**: every scripted path asks it, and the
/// seating issue swaps its rule here.
///
/// Today's rule: the workspace's team AI (`workspace.settings`, server-written) **and** seated with
/// [`DEFAULT_IDENTITY_HANDLE`]. A workspace whose helper was turned on before the default identity
/// existed keeps `oort-helper` and its own sentences; a person's agent that happens to hold the
/// handle is not the team AI and never matches.
pub async fn is_default_identity_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    if !crate::team_ai::read_state_in_tx(conn, workspace_id)
        .await?
        .is_team_ai(agent_member_id)
    {
        return Ok(false);
    }
    let seated: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
            SELECT 1 FROM member \
             WHERE workspace_id = $1 AND id = $2 AND kind = 'agent' \
               AND deleted_at IS NULL AND handle = $3 \
         )",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(DEFAULT_IDENTITY_HANDLE)
    .fetch_one(&mut *conn)
    .await?;
    Ok(seated)
}

/// The reader's workspace role, for [`doors_for`] (`None` for someone who is not an active member).
pub async fn reader_role_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Option<WorkspaceRole>, DbError> {
    active_workspace_role(conn, workspace_id, member_id).await
}

/// The thread a message was said in (its `root_id`), or `None` for a top-level message or one that
/// is gone.
pub async fn trigger_thread_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    let root: Option<Option<Uuid>> =
        sqlx::query_scalar("SELECT root_id FROM message WHERE workspace_id = $1 AND id = $2")
            .bind(workspace_id)
            .bind(message_id)
            .fetch_optional(&mut *conn)
            .await?;
    Ok(root.flatten())
}

/// One throttle question for a call path line (A3 · A4).
#[derive(Debug, Clone, Copy)]
pub struct RecentScripted {
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub author_member_id: Uuid,
    pub line: ScriptedLine,
    pub recipient_member_id: Uuid,
    /// The thread the line stands in (its root), or the channel for a main-flow line.
    pub thread_key: Uuid,
    /// A test's clock (the worker's seam). `None` in production: the window is then measured on the
    /// database's own clock, the same clock `message.created_at` is written on.
    pub now: Option<DateTime<Utc>>,
}

/// Take the advisory lock for this (author, channel, thread, person, line), then report whether a
/// scripted message with the same facts was written inside [`SCRIPTED_THROTTLE_SECONDS`] before
/// `now` (the database clock unless a test passes its own). The lock makes the lookup and the write that follows it one decision.
pub async fn lock_and_find_recent_scripted_in_tx(
    conn: &mut PgConnection,
    recent: RecentScripted,
) -> Result<bool, DbError> {
    let key = format!(
        "kometto_scripted:{}:{}:{}:{}:{}",
        recent.author_member_id,
        recent.channel_id,
        recent.thread_key,
        recent.recipient_member_id,
        recent.line.key()
    );
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1::text))")
        .bind(&key)
        .execute(&mut *conn)
        .await?;
    let found: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
            SELECT 1 FROM message \
             WHERE workspace_id = $1 \
               AND channel_id = $2 \
               AND author_member_id = $3 \
               AND props->>'source' = $4 \
               AND props->'scripted'->>'key' = $5 \
               AND props->>'notice_for_member_id' = $6 \
               AND props->>'notice_thread_key' = $7 \
               AND created_at > COALESCE($8::timestamptz, now()) - make_interval(secs => $9) \
         )",
    )
    .bind(recent.workspace_id)
    .bind(recent.channel_id)
    .bind(recent.author_member_id)
    .bind(KOMETTO_SCRIPTED_SOURCE)
    .bind(recent.line.key())
    .bind(recent.recipient_member_id.to_string())
    .bind(recent.thread_key.to_string())
    .bind(recent.now)
    .bind(SCRIPTED_THROTTLE_SECONDS as f64)
    .fetch_one(&mut *conn)
    .await?;
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The confirmed list (2026-12-10, the ADR-0201 증보's 정해진 말), typed out again **by hand** — not
    /// derived from the enum — so a changed letter, a dropped line or an added line on either side
    /// turns this red.
    const CONFIRMED: [(&str, &str); 6] = [
        (
            "A1",
            "안녕하세요, 코메토예요. 지금은 AI가 없어서 정해진 말만 할 수 있고, AI를 붙이면 그때부터 직접 답해요.",
        ),
        (
            "A2",
            "{이름} 님, 안녕하세요. 저는 코메토이고, 지금은 정해진 말만 할 수 있어요.",
        ),
        (
            "A3",
            "아직 AI가 없어서 답을 지어내지 않을게요. AI를 붙이면 그때 답할 수 있어요.",
        ),
        (
            "A4",
            "지금은 AI에 닿지 못해서 답하지 못해요. 관리자가 AI 화면에서 연결을 확인할 수 있어요.",
        ),
        ("A5", "알겠어요. 이 채널에서는 부를 때만 말할게요."),
        ("A6", "알겠어요. 이 채널에서 다시 먼저 말할 수 있어요."),
    ];

    /// The confirmed sentences with the self slot at its seated value and the person's name left as
    /// the slot itself — so the rendered body must equal the table letter for letter.
    fn as_confirmed() -> SlotValues {
        SlotValues {
            self_name: "코메토".to_string(),
            name: "{이름}".to_string(),
        }
    }

    #[test]
    fn the_list_is_exactly_the_confirmed_six() {
        assert_eq!(
            SCRIPTED_LINES.len(),
            CONFIRMED.len(),
            "six lines, no more, no fewer"
        );
        for (line, (number, sentence)) in SCRIPTED_LINES.iter().zip(CONFIRMED) {
            assert_eq!(line.number(), number);
            assert_eq!(
                scripted_body(*line, &as_confirmed()),
                sentence,
                "{number} differs from the confirmed list"
            );
        }
        // The seated name is the one the sentences were confirmed with.
        assert_eq!(DEFAULT_IDENTITY_DISPLAY_NAME, "코메토");
        assert_eq!(
            SlotValues::seated().self_name,
            DEFAULT_IDENTITY_DISPLAY_NAME
        );
        let numbers: std::collections::HashSet<_> =
            SCRIPTED_LINES.iter().map(|line| line.number()).collect();
        assert_eq!(numbers.len(), 6, "no line appears twice");
    }

    #[test]
    fn every_line_has_its_own_word_key_in_one_namespace() {
        let keys: std::collections::HashSet<_> =
            SCRIPTED_LINES.iter().map(|line| line.key()).collect();
        assert_eq!(keys.len(), 6);
        for line in SCRIPTED_LINES {
            assert!(
                line.key().starts_with("kometto.scripted."),
                "{}",
                line.key()
            );
            assert_eq!(ScriptedLine::from_key(line.key()), Some(line));
        }
        assert_eq!(ScriptedLine::from_key("kometto.scripted.unknown"), None);
    }

    #[test]
    fn no_body_points_at_a_button_and_none_is_empty() {
        // An old build shows the body alone (no doors): the sentence must not lean on one.
        let slots = SlotValues::new(None, Some("민수"), None);
        for line in SCRIPTED_LINES {
            let body = scripted_body(line, &slots);
            assert!(!body.trim().is_empty(), "{}", line.number());
            assert!(
                !body.contains('{'),
                "an open slot in {}: {body}",
                line.number()
            );
            for pointer in [
                "아래",
                "이 단추",
                "단추",
                "버튼",
                "눌러",
                "클릭",
                "오른쪽",
                "위의",
            ] {
                assert!(
                    !body.contains(pointer),
                    "{} points at a button ({pointer}): {body}",
                    line.number()
                );
            }
        }
    }

    #[test]
    fn the_greetings_take_the_names_and_the_other_lines_none() {
        let taking_name: Vec<_> = SCRIPTED_LINES
            .iter()
            .filter(|line| line.takes_name())
            .map(|line| line.number())
            .collect();
        assert_eq!(taking_name, vec!["A2"]);
        let taking_self: Vec<_> = SCRIPTED_LINES
            .iter()
            .filter(|line| line.takes_self())
            .map(|line| line.number())
            .collect();
        assert_eq!(taking_self, vec!["A1", "A2"]);
        assert_eq!(
            scripted_body(
                ScriptedLine::GreetingInvitee,
                &SlotValues::new(Some("코메토"), Some("  민수 "), None)
            ),
            "민수 님, 안녕하세요. 저는 코메토이고, 지금은 정해진 말만 할 수 있어요."
        );
        // The name the member has now, with its copula; 「이고」 does not change.
        let renamed = SlotValues::new(Some("별님"), Some("민수"), None);
        assert_eq!(
            scripted_body(ScriptedLine::GreetingFirstOwner, &renamed),
            "안녕하세요, 별님이에요. 지금은 AI가 없어서 정해진 말만 할 수 있고, AI를 붙이면 그때부터 직접 답해요."
        );
        assert!(scripted_body(ScriptedLine::GreetingInvitee, &renamed).contains("저는 별님이고,"));
        // A blank name falls back: display name → handle → 「팀원」; a blank self → the seated name.
        assert!(scripted_body(
            ScriptedLine::GreetingInvitee,
            &SlotValues::new(Some(" "), Some("  "), Some("minsu"))
        )
        .starts_with("minsu 님, 안녕하세요. 저는 코메토이고"));
        assert!(scripted_body(
            ScriptedLine::GreetingInvitee,
            &SlotValues::new(None, Some("  "), None)
        )
        .starts_with("팀원 님, 안녕하세요."));
        // The other lines ignore both.
        assert_eq!(
            scripted_body(ScriptedLine::NoAi, &renamed),
            ScriptedLine::NoAi.template()
        );
    }

    /// The copula table (ADR-0201 증보 2026-12-10, 글의 언어) — the same examples a screen's Korean
    /// dictionary is held to.
    #[test]
    fn the_copula_follows_the_last_letter() {
        for (name, expected) in [
            ("코메토", "예요"),
            ("별님", "이에요"),
            ("하늘", "이에요"),
            ("오르트", "예요"),
            ("봇0", "이에요"),
            ("봇1", "이에요"),
            ("봇2", "예요"),
            ("봇3", "이에요"),
            ("봇4", "예요"),
            ("봇5", "예요"),
            ("봇6", "이에요"),
            ("봇7", "이에요"),
            ("봇8", "이에요"),
            ("봇9", "예요"),
            ("Sam", "이에요"),
            ("Ben", "이에요"),
            ("Paul", "이에요"),
            ("PAUL", "이에요"),
            ("Kometto", "예요"),
            ("Max", "예요"),
            ("☆", "예요"),
            ("", "예요"),
        ] {
            assert_eq!(copula(name), expected, "{name}");
        }
    }

    /// A display name is someone's own text and goes out under the mark: a hostile one is inert in
    /// the body **and** in the params a screen draws from (one rule, [`inert_slot_value`]).
    #[test]
    fn a_hostile_name_is_inert_in_the_body_and_the_params() {
        let victim = Uuid::from_u128(0x6773);
        let mention_by_id = format!("<@{victim}>");
        let long_tail = "가".repeat(200);
        let hostile = [
            "민수\n@everyone",
            mention_by_id.as_str(),
            "x@victim [링크](https://e.example) www.e.example http://e.example",
            "\u{202E}거꾸로\u{200B}",
            long_tail.as_str(),
        ]
        .join(" ");
        let slots = SlotValues::new(Some(&hostile), Some(&hostile), None);
        for value in [&slots.self_name, &slots.name] {
            assert!(value.chars().count() <= SLOT_VALUE_MAX_CHARS, "{value}");
            assert!(value.starts_with("민수 거꾸로 가"), "{value}");
            for gone in ["@", "<", "[", "://", "www.", "\n", "\u{202E}", "\u{200B}"] {
                assert!(!value.contains(gone), "{gone:?} left in {value}");
            }
        }
        for line in [
            ScriptedLine::GreetingFirstOwner,
            ScriptedLine::GreetingInvitee,
        ] {
            let body = scripted_body(line, &slots);
            assert!(
                !momo_messaging::contains_mention(&body, "victim", "victim", victim),
                "{body}"
            );
            assert!(!body.contains('\n') && !body.contains("https://"), "{body}");
            let props = scripted_props(line, &slots, &[], json!({}));
            for (key, value) in props["scripted"]["params"].as_object().unwrap() {
                let value = value.as_str().unwrap();
                assert!(body.contains(value), "{key} differs from the body");
                assert!(
                    !value.contains('@') && !value.contains('<'),
                    "{key}: {value}"
                );
            }
        }
        // A name that is nothing but a mention or a link falls through to the next candidate.
        let only_noise = SlotValues::new(Some("@here"), Some("<@x> [a](b)"), Some("minsu"));
        assert_eq!(only_noise.self_name, DEFAULT_IDENTITY_DISPLAY_NAME);
        assert_eq!(only_noise.name, "minsu");
        // A block marker at the start cannot turn A2 into a heading or a quote.
        assert_eq!(SlotValues::new(None, Some("# > 민수"), None).name, "민수");
        // A name cannot carry a place value of its own into the sentence.
        let slot_like = SlotValues::new(Some("{이름}"), Some("민수"), None);
        assert_eq!(slot_like.self_name, "이름");
        let a2 = scripted_body(ScriptedLine::GreetingInvitee, &slot_like);
        assert_eq!(
            a2,
            "민수 님, 안녕하세요. 저는 이름이고, 지금은 정해진 말만 할 수 있어요."
        );
        // Markdown left inside a word is made inert.
        assert!(!SlotValues::new(None, Some("민`수`"), None)
            .name
            .contains('`'));
    }

    #[test]
    fn four_door_kinds_and_the_candidates_per_line() {
        let kinds: std::collections::HashSet<_> = DOORS.iter().map(|door| door.kind()).collect();
        assert_eq!(kinds.len(), 4);
        assert_eq!(
            ScriptedLine::GreetingFirstOwner.door_candidates(),
            &[Door::AttachAi]
        );
        assert_eq!(
            ScriptedLine::NoAi.door_candidates(),
            &[Door::AttachAi, Door::InviteTeammates, Door::LocalAgent]
        );
        assert_eq!(
            ScriptedLine::AiUnreachable.door_candidates(),
            &[Door::OpenAi]
        );
        for line in [
            ScriptedLine::GreetingInvitee,
            ScriptedLine::QuietOn,
            ScriptedLine::QuietOff,
        ] {
            assert!(line.door_candidates().is_empty(), "{}", line.number());
        }
        for door in DOORS {
            assert!(
                door.href().starts_with("/settings?section="),
                "{}",
                door.kind()
            );
        }
    }

    #[test]
    fn doors_follow_the_readers_role() {
        use WorkspaceRole::*;
        let a3 = |role| doors_for(ScriptedLine::NoAi, role);
        assert_eq!(
            a3(Some(Owner)),
            vec![Door::AttachAi, Door::InviteTeammates, Door::LocalAgent]
        );
        assert_eq!(
            a3(Some(Admin)),
            vec![Door::AttachAi, Door::InviteTeammates, Door::LocalAgent]
        );
        // A plain member cannot invite; 「AI 붙이기」 is every non-guest's (the screen shows them the
        // road they have).
        assert_eq!(a3(Some(Member)), vec![Door::AttachAi, Door::LocalAgent]);
        // A guest has no personal agent either: no door, same sentence.
        assert!(a3(Some(Guest)).is_empty());
        assert!(a3(None).is_empty());
        let a1 = |role| doors_for(ScriptedLine::GreetingFirstOwner, role);
        assert_eq!(a1(Some(Owner)), vec![Door::AttachAi]);
        assert_eq!(a1(Some(Member)), vec![Door::AttachAi]);
        assert!(a1(Some(Guest)).is_empty());
        let a4 = |role| doors_for(ScriptedLine::AiUnreachable, role);
        assert_eq!(a4(Some(Owner)), vec![Door::OpenAi]);
        assert_eq!(a4(Some(Admin)), vec![Door::OpenAi]);
        assert!(a4(Some(Member)).is_empty());
        assert!(a4(Some(Guest)).is_empty());
    }

    #[test]
    fn the_mark_is_written_last_and_cannot_be_replaced() {
        let props = scripted_props(
            ScriptedLine::NoAi,
            &SlotValues::seated(),
            &[Door::LocalAgent],
            json!({ "source": "client", "scripted": "fake", "run_id": "r" }),
        );
        assert_eq!(props["source"], KOMETTO_SCRIPTED_SOURCE);
        assert_eq!(props["scripted"]["line"], "A3");
        assert_eq!(props["scripted"]["key"], "kometto.scripted.noAi");
        assert_eq!(props["scripted"]["params"], json!({}));
        assert_eq!(
            props["scripted"]["doors"],
            json!([{ "kind": "local_agent", "label": "내 컴퓨터의 에이전트", "href": "/settings?section=code" }])
        );
        assert_eq!(props["run_id"], "r", "the caller's facts stay");
        let named = scripted_props(
            ScriptedLine::GreetingInvitee,
            &SlotValues::new(Some("코메토"), Some("민수"), None),
            &[],
            json!(null),
        );
        assert_eq!(
            named["scripted"]["params"],
            json!({ "self": "코메토", "name": "민수" })
        );
        assert_eq!(named["scripted"]["doors"], json!([]));
    }

    #[test]
    fn the_mark_lives_under_the_server_owned_key() {
        let props = scripted_props(ScriptedLine::NoAi, &SlotValues::seated(), &[], json!({}));
        assert!(props.get(SCRIPTED_PROPS_KEY).is_some());
        assert_eq!(SCRIPTED_PROPS_KEY, "scripted");
    }

    #[test]
    fn the_source_is_in_the_server_provenance_namespace() {
        // `routes::messages::SERVER_SOURCE_PREFIXES` — a client's `source` with this prefix is dropped.
        assert!(KOMETTO_SCRIPTED_SOURCE.starts_with("agent_worker."));
    }
}
