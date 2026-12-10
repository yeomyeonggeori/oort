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

/// The place value a sentence may carry: the person's display name, in A2 only.
const NAME_SLOT: &str = "{이름}";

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

    /// The Korean sentence, verbatim from the confirmed list. `{이름}` is the only place value.
    pub fn template(self) -> &'static str {
        match self {
            Self::GreetingFirstOwner => {
                "안녕하세요, 코메토예요. 지금은 AI가 없어서 정해진 말만 할 수 있고, AI를 붙이면 그때부터 직접 답해요."
            }
            Self::GreetingInvitee => {
                "{이름} 님, 안녕하세요. 저는 코메토이고, 지금은 정해진 말만 할 수 있어요."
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

    /// May a person with `role` go through this door? The same sets the doors' own routes apply:
    /// the team key and invitations are a workspace owner's or admin's (`require_admin`); a personal
    /// agent is any non-guest person's (`personal_agents::require_owner`).
    pub fn open_to(self, role: WorkspaceRole) -> bool {
        match self {
            Self::AttachAi | Self::OpenAi | Self::InviteTeammates => role.is_admin(),
            Self::LocalAgent => !matches!(role, WorkspaceRole::Guest),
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

/// The body: the confirmed sentence, with the name put in its place when the line takes one.
/// The name is made inert first (it is the person's own text, and the body is rendered as
/// markdown) and trimmed; a blank name reads as 「팀원」 rather than an empty gap.
pub fn scripted_body(line: ScriptedLine, name: Option<&str>) -> String {
    let template = line.template();
    if !line.takes_name() {
        return template.to_string();
    }
    template.replace(NAME_SLOT, &name_value(name))
}

fn name_value(name: Option<&str>) -> String {
    name.map(str::trim)
        .filter(|name| !name.is_empty())
        .map(inert_display_name)
        .unwrap_or_else(|| "팀원".to_string())
}

/// `message.props` of a scripted message: `extra` (the caller's facts — run, thread, recipient)
/// first, then the mark, so no caller key can replace it.
pub fn scripted_props(
    line: ScriptedLine,
    name: Option<&str>,
    doors: &[Door],
    extra: Value,
) -> Value {
    let mut props = match extra {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let params = if line.takes_name() {
        json!({ "name": name_value(name) })
    } else {
        json!({})
    };
    let doors: Vec<Value> = doors
        .iter()
        .map(|door| json!({ "kind": door.kind(), "label": door.label(), "href": door.href() }))
        .collect();
    props.insert("source".into(), json!(KOMETTO_SCRIPTED_SOURCE));
    props.insert(
        "scripted".into(),
        json!({
            "line": line.number(),
            "key": line.key(),
            "params": params,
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
    /// The default identity's member id — the message is the agent's own, a `text` line.
    pub author_member_id: Uuid,
    pub line: ScriptedLine,
    /// The person's display name, for the lines that take one.
    pub name: Option<&'a str>,
    pub doors: Vec<Door>,
    pub root_id: Option<Uuid>,
    pub client_msg_id: Option<Uuid>,
    pub run_id: Option<Uuid>,
    /// Facts the caller adds to the props (never the mark).
    pub extra_props: Value,
}

/// **The one writer.** A `text` message authored by the agent member, through the single send path
/// in the caller's transaction (`channel_seq` + `message` + outbox commit together).
pub async fn post_scripted_in_tx(
    conn: &mut PgConnection,
    post: ScriptedPost<'_>,
) -> Result<SentMessage, DbError> {
    let body = scripted_body(post.line, post.name);
    let props = scripted_props(post.line, post.name, &post.doors, post.extra_props);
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
                line.template(),
                sentence,
                "{number} differs from the confirmed list"
            );
        }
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
        for line in SCRIPTED_LINES {
            let body = scripted_body(line, Some("민수"));
            assert!(!body.trim().is_empty(), "{}", line.number());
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
    fn only_the_invitee_greeting_takes_a_name_and_it_is_inert() {
        let taking: Vec<_> = SCRIPTED_LINES
            .iter()
            .filter(|line| line.takes_name())
            .map(|line| line.number())
            .collect();
        assert_eq!(taking, vec!["A2"]);
        assert_eq!(
            scripted_body(ScriptedLine::GreetingInvitee, Some("  민수 ")),
            "민수 님, 안녕하세요. 저는 코메토이고, 지금은 정해진 말만 할 수 있어요."
        );
        // A name is the person's own text: it cannot become a link in the rendered body.
        let planted = scripted_body(
            ScriptedLine::GreetingInvitee,
            Some("[x](https://e.example)"),
        );
        assert!(
            !planted.contains("[x]") && !planted.contains("https://"),
            "{planted}"
        );
        // A blank name does not leave a gap.
        assert!(scripted_body(ScriptedLine::GreetingInvitee, Some("  "))
            .starts_with("팀원 님, 안녕하세요."));
        // The other lines ignore a name.
        assert_eq!(
            scripted_body(ScriptedLine::NoAi, Some("민수")),
            ScriptedLine::NoAi.template()
        );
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
        // A plain member cannot invite nor attach the team's AI: one door left.
        assert_eq!(a3(Some(Member)), vec![Door::LocalAgent]);
        // A guest has no personal agent either: no door, same sentence.
        assert!(a3(Some(Guest)).is_empty());
        assert!(a3(None).is_empty());
        let a4 = |role| doors_for(ScriptedLine::AiUnreachable, role);
        assert_eq!(a4(Some(Admin)), vec![Door::OpenAi]);
        assert!(a4(Some(Member)).is_empty());
        assert!(a4(Some(Guest)).is_empty());
    }

    #[test]
    fn the_mark_is_written_last_and_cannot_be_replaced() {
        let props = scripted_props(
            ScriptedLine::NoAi,
            None,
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
            Some("민수"),
            &[],
            json!(null),
        );
        assert_eq!(named["scripted"]["params"], json!({ "name": "민수" }));
        assert_eq!(named["scripted"]["doors"], json!([]));
    }

    #[test]
    fn the_source_is_in_the_server_provenance_namespace() {
        // `routes::messages::SERVER_SOURCE_PREFIXES` — a client's `source` with this prefix is dropped.
        assert!(KOMETTO_SCRIPTED_SOURCE.starts_with("agent_worker."));
    }
}
