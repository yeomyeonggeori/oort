//! The two tools that look things up in the Messenger Map (ADR-0230 D3 · 증보 2026-12-30, #8097): find and read, the same
//! two for Cometto, the agents the server runs and the outside agents of the Agent Port.
//!
//! **Reading the map is not reading the workspace.** The words are the product's own and were built into the server, so
//! nothing a person wrote can be in them: a turn that read the map may still raise a card and search the web, and the
//! server, not the caller, puts the mark on what it gives ([`messenger_map::SOURCE_MARK`]). The map gives no permission and
//! approves nothing.
//!
//! One piece of work has one share: [`CALLS_MAX`] calls and [`CHARS_MAX`] characters, whoever makes them. A step of a long
//! work and a run another run handed over belong to the same piece, so the share is counted at the top of the chain of runs
//! ([`momo_agent::chain_root_in_tx`]), under a lock, from the record each call leaves. That record is one `audit_log` row
//! with the tool, a closed word, how many lines and how many characters — never the question, the path or the answer.

use momo_agent::tools::ToolDefinition;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{DbError, PgConnection};
use serde_json::{json, Map, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::messenger_map::{self, MapError, QUERY_MAX_CHARS, READ_CHARS_MAX, SEARCH_CHARS_MAX};
use crate::messenger_map_switches::MapSettings;

pub const TOOL_MAP_SEARCH: &str = "oort_map_search";
pub const TOOL_MAP_READ: &str = "oort_map_read";

/// The two together, for one piece of work.
pub const CALLS_MAX: i64 = 3;
/// What they give together, for one piece of work.
pub const CHARS_MAX: i64 = 6_000;
/// The longest path a call may name.
pub const PATH_MAX_CHARS: usize = 200;

pub const AUDIT_ACTION: &str = "messenger_map.call";
const AUDIT_SCHEMA: &str = "momo.messenger_map.v1";

pub const SEARCH_DESCRIPTION: &str =
    "oort 사용법 · 설정 · 새 소식을 찾는다. 사람이 쓴 말이나 기능 이름을 짧게 넣는다(예: 「답글」, 「알림 끄기」, 「새 기능」). \
     결과는 경로 · 이름 · 짧은 설명이고, 자세한 것은 oort_map_read로 읽는다. 아무것도 안 나오면 이 서버의 oort에 없는 것이다.";
pub const READ_DESCRIPTION: &str =
    "oort_map_search가 준 경로 하나를 읽는다. 어디서 하는지(웹 · 맥, 폰)와 조건이 나온다.";

/// Is it one of the two? Whatever way the model spells the name.
pub fn is_map_tool(name: &str) -> bool {
    canonical(name).is_some()
}

pub fn canonical(name: &str) -> Option<&'static str> {
    let asked = momo_agent::tools::normalize(name);
    [TOOL_MAP_SEARCH, TOOL_MAP_READ]
        .into_iter()
        .find(|known| momo_agent::tools::normalize(known) == asked)
}

/// The two as a model is offered them. None at all while the map is off.
pub fn definitions(settings: &MapSettings) -> Vec<ToolDefinition> {
    if !settings.enabled {
        return Vec::new();
    }
    vec![
        ToolDefinition {
            name: TOOL_MAP_SEARCH,
            description: SEARCH_DESCRIPTION,
            parameters: crate::team_ai_tools::strict(
                json!({"query": {"type": "string", "minLength": 1, "maxLength": QUERY_MAX_CHARS}}),
                &["query"],
            ),
        },
        ToolDefinition {
            name: TOOL_MAP_READ,
            description: READ_DESCRIPTION,
            parameters: crate::team_ai_tools::strict(
                json!({"path": {"type": "string", "minLength": 1, "maxLength": PATH_MAX_CHARS}}),
                &["path"],
            ),
        },
    ]
}

/// Whose call it is. Every id is the server's own, never the model's.
#[derive(Debug, Clone, Copy)]
pub struct MapCall {
    pub workspace_id: Uuid,
    pub run_id: Uuid,
    pub agent_member_id: Uuid,
    /// The credential of an outside agent.
    pub via_token: Option<Uuid>,
}

/// How a call went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MapCode {
    Ok,
    /// Nothing answers it, or there is no such path here.
    NotFound,
    InvalidArguments,
    /// The entry does not fit what is left.
    TooLong,
    /// The share of this piece of work is used up. Nothing was looked up and nothing is counted.
    Spent,
    /// The map is off. Nothing was looked up and nothing is counted.
    Off,
}

impl MapCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            MapCode::Ok => "ok",
            MapCode::NotFound => "not_found",
            MapCode::InvalidArguments => "invalid_arguments",
            MapCode::TooLong => "too_long",
            MapCode::Spent => "spent",
            MapCode::Off => "off",
        }
    }

    /// What the model is told when there is no text of the map to give.
    const fn sentence(self) -> &'static str {
        match self {
            MapCode::Ok => "",
            MapCode::NotFound => {
                "oort 안내에 없어요. 이 서버의 oort에 없는 기능일 수 있으니, 있다고 말하지 말고 모른다고 해."
            }
            MapCode::InvalidArguments => "인자가 맞지 않아요.",
            MapCode::TooLong => "남은 몫보다 길어서 읽을 수 없어요. 찾은 것만으로 답해.",
            MapCode::Spent => "이번 일에서 안내를 볼 수 있는 몫을 다 썼어요. 지금까지 본 것으로 답해.",
            MapCode::Off => "이 서버에서는 안내를 볼 수 없어요.",
        }
    }
}

/// The answer to one call.
#[derive(Clone, PartialEq, Eq)]
pub struct MapReply {
    pub code: MapCode,
    /// The map's own words under the server's mark. Empty unless `code` is `Ok`.
    pub text: String,
    pub hits: usize,
    /// May this piece of work look anything up again?
    pub more: bool,
}

impl std::fmt::Debug for MapReply {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "MapReply({}, chars={})",
            self.code.as_str(),
            self.text.chars().count()
        )
    }
}

impl MapReply {
    fn none(code: MapCode, more: bool) -> MapReply {
        MapReply {
            code,
            text: String::new(),
            hits: 0,
            more,
        }
    }

    /// As the next turn of a model carries it.
    pub fn for_model(&self, tool: &str) -> String {
        match self.code {
            MapCode::Ok => format!("[{tool} 결과]\n{}", self.text),
            code => format!("[{tool} — {}] {}", code.as_str(), code.sentence()),
        }
    }
}

/// Look one thing up for this run, within what is left of its share.
pub async fn answer_in_tx(
    conn: &mut PgConnection,
    call: MapCall,
    settings: &MapSettings,
    tool: &str,
    args: &Value,
) -> Result<MapReply, DbError> {
    let Some(tool) = canonical(tool).filter(|_| settings.enabled) else {
        return Ok(MapReply::none(MapCode::Off, false));
    };
    let root = momo_agent::chain_root_in_tx(&mut *conn, call.workspace_id, call.run_id).await?;
    // Calls made side by side take what is left one after another.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('messenger_map:' || $1::text, 0))")
        .bind(root)
        .execute(&mut *conn)
        .await?;
    let spent = sqlx::query(
        "SELECT count(*)::bigint AS calls, \
                COALESCE(sum((detail->>'chars')::bigint), 0)::bigint AS chars \
           FROM audit_log \
          WHERE target_type = 'run' AND target_id = $2 AND workspace_id = $1 AND action = $3",
    )
    .bind(call.workspace_id)
    .bind(root)
    .bind(AUDIT_ACTION)
    .fetch_one(&mut *conn)
    .await?;
    let calls: i64 = spent.try_get("calls").map_err(DbError::from)?;
    let chars: i64 = spent.try_get("chars").map_err(DbError::from)?;
    let left = CHARS_MAX - chars;
    if calls >= CALLS_MAX || left <= 0 {
        return Ok(MapReply::none(MapCode::Spent, false));
    }
    let left = usize::try_from(left).unwrap_or(0);
    let mut reply = look_up(settings, tool, args, left);
    let given = reply.text.chars().count();
    reply.more = calls + 1 < CALLS_MAX && given < left;
    write_audit(
        &mut *conn,
        &AuditEntry::new(call.workspace_id, AUDIT_ACTION)
            .by(call.agent_member_id)
            .target("run", root)
            .run(call.run_id)
            .via_token(call.via_token)
            .with_schema(
                AUDIT_SCHEMA,
                json!({"tool": tool, "code": reply.code.as_str(), "hits": reply.hits, "chars": given}),
            ),
    )
    .await?;
    Ok(reply)
}

/// The look itself: no database, no clock.
fn look_up(settings: &MapSettings, tool: &str, args: &Value, left: usize) -> MapReply {
    let map = messenger_map::load_embedded();
    let refused = |error: MapError| {
        let code = match error {
            MapError::NotFound => MapCode::NotFound,
            MapError::TooLong => MapCode::TooLong,
            _ => MapCode::InvalidArguments,
        };
        MapReply::none(code, true)
    };
    let (key, limit) = match tool {
        TOOL_MAP_SEARCH => ("query", QUERY_MAX_CHARS),
        _ => ("path", PATH_MAX_CHARS),
    };
    let Some(asked) = only_text(args.as_object(), key).filter(|text| text.chars().count() <= limit)
    else {
        return MapReply::none(MapCode::InvalidArguments, true);
    };
    if tool == TOOL_MAP_SEARCH {
        return match map.search_for(settings, asked, left.min(SEARCH_CHARS_MAX)) {
            Ok(found) if found.hits.is_empty() => MapReply::none(MapCode::NotFound, true),
            Ok(found) => MapReply {
                code: MapCode::Ok,
                hits: found.hits.len(),
                text: found.rendered,
                more: true,
            },
            Err(error) => refused(error),
        };
    }
    match map.read_for(settings, asked, left.min(READ_CHARS_MAX)) {
        Ok(page) => MapReply {
            code: MapCode::Ok,
            hits: 1,
            text: page.rendered,
            more: true,
        },
        Err(error) => refused(error),
    }
}

/// The one argument a call may carry.
fn only_text<'a>(args: Option<&'a Map<String, Value>>, key: &str) -> Option<&'a str> {
    let args = args.filter(|args| args.len() == 1)?;
    args.get(key)?.as_str()
}

/// The ability line of a prompt (ADR-0230 증보 2026-12-30), and of no prompt whose request is not offered the two tools.
pub fn prompt_line(cards: bool) -> String {
    let card = if cards {
        " 바꾸는 카드를 줄 수 있는 것이면 길을 설명하는 대신 카드로 줘. 이 둘은 읽기 도구가 아니라서 쓴 뒤에도 카드를 줄 수 있어."
    } else {
        ""
    };
    format!(
        "oort의 사용법 · 설정 · 새 소식 · 꾸미기를 묻거나 추천해 달라고 하면 `{TOOL_MAP_SEARCH}`로 찾고 `{TOOL_MAP_READ}`로 읽은 \
         뒤에 답해. 찾은 것만 말하고, 못 찾으면 모른다고 말해. 추천은 찾은 것 가운데 하나둘만, 어디서 켜거나 하는지와 함께 \
         말해.{card}"
    )
}

/// Is this [`prompt_line`]'s, for a turn that is offered the tools no longer?
pub fn is_prompt_line(text: &str) -> bool {
    [true, false]
        .map(prompt_line)
        .iter()
        .any(|line| line == text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn on() -> MapSettings {
        MapSettings::on_with(&[])
    }

    #[test]
    fn off_there_is_no_tool_and_on_there_are_two_that_are_no_workspace_read() {
        assert!(definitions(&MapSettings::default()).is_empty());
        let names: Vec<&str> = definitions(&on()).iter().map(|tool| tool.name).collect();
        assert_eq!(names, [TOOL_MAP_SEARCH, TOOL_MAP_READ]);
        for name in names {
            assert!(is_map_tool(name) && is_map_tool(&name.to_uppercase().replace('_', "-")));
            // Were it one of these, reading the map would take the cards and the web search away.
            assert!(!crate::team_ai_tools::is_read_tool(name));
            assert!(!momo_agent::tools::is_private_tool(name));
            assert!(!momo_agent::is_executable(name));
        }
        assert!(!is_map_tool("oort_memory_search") && !is_map_tool("search_messages"));
    }

    #[test]
    fn a_look_takes_one_argument_of_its_own_and_gives_what_the_mark_stands_on() {
        let look = |tool, args: Value| look_up(&on(), tool, &args, CHARS_MAX as usize);
        let found = look(TOOL_MAP_SEARCH, json!({"query": "답글로 달아"}));
        assert_eq!((found.code, found.hits >= 1), (MapCode::Ok, true));
        assert!(found.text.starts_with(messenger_map::SOURCE_MARK));
        assert!(found.for_model(TOOL_MAP_SEARCH).contains("help/reply"));
        let read = look(TOOL_MAP_READ, json!({"path": "help/reply"}));
        assert!(read.code == MapCode::Ok && read.text.contains("폰: "));
        for (tool, args, code) in [
            (
                TOOL_MAP_SEARCH,
                json!({"query": "투표 만들기"}),
                MapCode::NotFound,
            ),
            (
                TOOL_MAP_SEARCH,
                json!({"query": "가".repeat(201)}),
                MapCode::InvalidArguments,
            ),
            (
                TOOL_MAP_SEARCH,
                json!({"path": "help/reply"}),
                MapCode::InvalidArguments,
            ),
            (
                TOOL_MAP_SEARCH,
                json!({"query": "답글", "run": "x"}),
                MapCode::InvalidArguments,
            ),
            (TOOL_MAP_SEARCH, json!("답글"), MapCode::InvalidArguments),
            (
                TOOL_MAP_READ,
                json!({"path": "help/nothing"}),
                MapCode::NotFound,
            ),
            (
                TOOL_MAP_READ,
                json!({"path": "/etc/passwd"}),
                MapCode::InvalidArguments,
            ),
        ] {
            let reply = look(tool, args.clone());
            assert_eq!(
                (reply.code, reply.text.as_str()),
                (code, ""),
                "{tool} {args}"
            );
            assert!(!reply.for_model(tool).contains(messenger_map::SOURCE_MARK));
        }
        let tight = look_up(&on(), TOOL_MAP_READ, &json!({"path": "help/reply"}), 100);
        assert_eq!((tight.code, tight.text.as_str()), (MapCode::TooLong, ""));
    }

    #[test]
    fn the_prompt_names_both_and_speaks_of_cards_only_where_there_are_some() {
        for cards in [false, true] {
            let line = prompt_line(cards);
            assert!(line.contains(TOOL_MAP_SEARCH) && line.contains(TOOL_MAP_READ));
            assert_eq!(line.contains("카드"), cards);
            assert!(!line.contains('\n') && is_prompt_line(&line));
        }
    }
}
