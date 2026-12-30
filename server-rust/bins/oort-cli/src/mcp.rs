//! `oort mcp`: a stdio MCP server that carries each JSON-RPC message to the human MCP door
//! (`POST {server}/v1/mcp/me`, ADR-0216 D5) with a stored developer credential — so the AI
//! tool's configuration names a command and holds **no secret** (ADR-0216 D10: the first of the
//! three ways to attach a tool).
//!
//! * **Which credential is the folder's to say** ([`Speaker`], ADR-0216 증보 D35): the connection
//!   attached to the folder this was started in. A folder nothing is attached to gets a server with no
//!   tools and nothing is sent; one whose connection cannot be used gets an error that says why. The
//!   one login is used only when the command says `--anywhere`, and then only in an unattached folder.
//! * **It never changes its mind** (D36): the folder is asked again for every message, and once it
//!   answers something else than at the start, nothing is sent any more. The process stays and answers
//!   every request with "open the tool again" — one that ended would be started again by its tool, and
//!   the same conversation would go on in another project.
//! * **stdout is JSON-RPC and nothing else**, one object per line, flushed per line. Anything a
//!   person should read goes to standard error and never includes a token or message content.
//! * **The era is the client's.** A request carrying the 2026-07-28 `_meta` protocol version is
//!   forwarded as that era (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`). Every other request
//!   is the 2025-11-25 era: the server accepts nothing else once a legacy session starts, so the
//!   client's `initialize` proposal is rewritten to that version (and the rewrite is said on
//!   standard error) and every later request carries the matching header. The server's own
//!   answer, including the version it settled on, goes back untouched.
//! * **The server's JSON-RPC answers are passed through**, whatever the HTTP status: the door's
//!   `-32601` for a method it does not have is the client's to read. Two things are changed in a
//!   result and nothing in an error: the handshake of an attached folder says which folder it was
//!   opened in, and an answer of the 2026-07-28 era in the door's own shape is put in the
//!   specification's ([`to_specification`]). A failure that has no JSON-RPC body (no login, a network
//!   fault, a 5xx page) is turned into one — from a closed vocabulary, never from the wire.
//! * Requests are handled one at a time, in order. A refresh happens under the store lock like
//!   every other command's.

use std::io::{BufRead, Write};
use std::path::PathBuf;

use reqwest::header::{ACCEPT, CONTENT_TYPE};
use serde_json::{json, Map, Value};

use crate::api::{refusal, Reply, Route};
use crate::attachments::{Row, LIST_NEWER, LIST_UNREADABLE};
use crate::choice::{choose_at, Choice, Chosen};
use crate::cli::McpArgs;
use crate::error::{CliError, Kind};
use crate::folder::{started_in, FOLDER_UNREADABLE};
use crate::output::{note, sanitize};
use crate::session::{Active, Ctx};

pub const LEGACY_VERSION: &str = "2025-11-25";
pub const MODERN_VERSION: &str = "2026-07-28";
const META_VERSION_KEY: &str = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_INFO_KEY: &str = "io.modelcontextprotocol/clientInfo";
const META_CLIENT_CAPABILITIES_KEY: &str = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER_INFO_KEY: &str = "io.modelcontextprotocol/serverInfo";
/// The two eras' handshakes.
const INITIALIZE: &str = "initialize";
const DISCOVER: &str = "server/discover";
/// The door's own bounds on `clientInfo` (`momo_mcp`: `name` and `title` ≤ 128, `version` ≤ 64).
const MAX_CLIENT_NAME_CHARS: usize = 128;
const MAX_CLIENT_VERSION_CHARS: usize = 64;
/// The door buffers at most this much (`momo_mcp::MAX_BODY_BYTES`); a longer line is refused here.
pub const MAX_LINE_BYTES: usize = 64 * 1024;

/// ADR-0218 appendix A / ADR-0186 v8: the one request allowed past [`MAX_LINE_BYTES`] is a
/// `tools/call` of `oort_action_propose` naming `expression.create`, up to 6 MiB (four 1 MiB
/// generated candidates as base64 plus the envelope). Pinned equal to
/// `momo_mcp::MAX_EXPRESSION_REQUEST_BYTES` by `tests/wire_constants.rs`.
pub const MAX_EXPRESSION_LINE_BYTES: usize = 6 * 1024 * 1024;
/// The action id that budget belongs to (pinned to `momo_mcp::EXPRESSION_CREATE_ACTION_ID`).
pub const EXPRESSION_CREATE_ACTION_ID: &str = "expression.create";
const PROPOSE_TOOL: &str = "oort_action_propose";

/// Is this stdin line exactly an `expression.create` proposal? Only then may it be longer than
/// [`MAX_LINE_BYTES`]; the server proves the same shape again before it reads past 64 KiB.
fn is_expression_create_proposal(line: &str) -> bool {
    let Ok(request) = serde_json::from_str::<Value>(line) else {
        return false;
    };
    request.get("method").and_then(Value::as_str) == Some("tools/call")
        && request.pointer("/params/name").and_then(Value::as_str) == Some(PROPOSE_TOOL)
        && request
            .pointer("/params/arguments/actionId")
            .and_then(Value::as_str)
            == Some(EXPRESSION_CREATE_ACTION_ID)
}

const RPC_PARSE_ERROR: i64 = -32700;
const RPC_INVALID_REQUEST: i64 = -32600;
const RPC_METHOD_NOT_FOUND: i64 = -32601;
const RPC_INTERNAL: i64 = -32603;
const RPC_LOGIN_REQUIRED: i64 = -32001;
const RPC_NOT_ALLOWED: i64 = -32003;
const RPC_NOT_FOUND: i64 = -32004;
const RPC_RATE_LIMITED: i64 = -32029;

/// What to do with one line from the client.
#[derive(Debug, PartialEq)]
pub enum Plan {
    /// Answer on the spot (the line was not a request the door could be asked).
    Local(Value),
    /// Nothing to do (a response to a request nobody made, a blank line).
    Ignore,
    /// Send to the door.
    Forward(Forward),
}

#[derive(Debug, PartialEq)]
pub struct Forward {
    pub method: String,
    /// The version its `_meta` names; `None` for a request of the 2025-11-25 era.
    pub modern: Option<String>,
    /// The version an `initialize` proposed.
    pub proposed: Option<String>,
    pub body: Vec<u8>,
    pub headers: Vec<(&'static str, String)>,
    /// `None` for a notification: the door's answer is not forwarded to anyone.
    pub id: Option<Value>,
    pub rewritten_from: Option<String>,
    /// The client's `clientInfo` carried fields the door does not accept, and they were dropped.
    pub trimmed_client_info: bool,
}

fn rpc_error(id: Value, code: i64, message: &str, data: Option<Value>) -> Value {
    let mut error = json!({ "code": code, "message": message });
    if let Some(data) = data {
        error["data"] = data;
    }
    json!({ "jsonrpc": "2.0", "id": id, "error": error })
}

/// A client's `clientInfo` as the door accepts it: `name`, `version` and, when there is one,
/// `title` — nothing else.
///
/// The MCP specification's `Implementation` also carries `description`, `websiteUrl` and `icons`,
/// and Claude Code sends the first two; the door's check is closed-world over three keys and
/// answers `-32602` to anything more, so a real client would never get past `initialize`. The
/// extra fields only describe the client to its server, so the bridge sends the three the door
/// reads (cut to the door's bounds). Returns whether anything was dropped or cut.
fn trim_implementation_info(info: &mut Value) -> bool {
    fn text(value: Option<&Value>, max: usize) -> Option<String> {
        value
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(|text| text.chars().take(max).collect())
    }
    let Value::Object(map) = info else {
        return false;
    };
    let name = text(map.get("name"), MAX_CLIENT_NAME_CHARS).unwrap_or_else(|| "unknown".into());
    let version = text(map.get("version"), MAX_CLIENT_VERSION_CHARS).unwrap_or_else(|| "0".into());
    let title = text(map.get("title"), MAX_CLIENT_NAME_CHARS);
    let mut trimmed = serde_json::Map::new();
    trimmed.insert("name".into(), Value::String(name));
    if let Some(title) = title {
        trimmed.insert("title".into(), Value::String(title));
    }
    trimmed.insert("version".into(), Value::String(version));
    let changed = *map != trimmed;
    *map = trimmed;
    changed
}

/// Of a request's `_meta`, only the three entries the door reads go on (ADR-0216 증보 D37). A tool writes more there for
/// servers of its own: Codex 0.177 puts the paths of the folders it works in on every tool call, and this computer's
/// folders are not the server's to know.
fn keep_the_doors_meta(request: &mut Map<String, Value>) {
    const READ: [&str; 3] = [
        META_VERSION_KEY,
        META_CLIENT_INFO_KEY,
        META_CLIENT_CAPABILITIES_KEY,
    ];
    let Some(Value::Object(params)) = request.get_mut("params") else {
        return;
    };
    let empty = match params.get_mut("_meta") {
        Some(Value::Object(meta)) => {
            meta.retain(|key, _| READ.contains(&key.as_str()));
            meta.is_empty()
        }
        Some(_) => true,
        None => false,
    };
    if empty {
        params.remove("_meta");
    }
}

/// Decide what a line from the client becomes.
pub fn plan(line: &str) -> Plan {
    let value: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(_) => {
            return Plan::Local(rpc_error(Value::Null, RPC_PARSE_ERROR, "parse error", None));
        }
    };
    let Value::Object(mut object) = value else {
        // A batch (or a bare scalar): this protocol has none, and what cannot be looked at as one request is not
        // carried unlooked at.
        return Plan::Local(rpc_error(
            Value::Null,
            RPC_INVALID_REQUEST,
            "one request a line",
            None,
        ));
    };
    let Some(method) = object
        .get("method")
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        // A response (to something the door never asked) or junk: nothing to carry.
        return Plan::Ignore;
    };
    let id = object.get("id").cloned();
    keep_the_doors_meta(&mut object);

    let modern_version = object
        .get("params")
        .and_then(|params| params.get("_meta"))
        .and_then(|meta| meta.get(META_VERSION_KEY))
        .and_then(Value::as_str)
        .map(str::to_string);

    let mut proposed_version = None;
    let mut rewritten_from = None;
    let mut trimmed_client_info = false;
    let mut headers: Vec<(&'static str, String)> = Vec::new();
    match &modern_version {
        Some(version) => {
            headers.push(("MCP-Protocol-Version", version.clone()));
            headers.push(("Mcp-Method", method.clone()));
            if method == "tools/call" {
                if let Some(name) = object
                    .get("params")
                    .and_then(|params| params.get("name"))
                    .and_then(Value::as_str)
                {
                    headers.push(("Mcp-Name", name.to_string()));
                }
            }
        }
        None => {
            headers.push(("MCP-Protocol-Version", LEGACY_VERSION.to_string()));
            if method == INITIALIZE {
                if let Some(Value::Object(params)) = object.get_mut("params") {
                    if let Some(Value::String(proposed)) = params.get("protocolVersion") {
                        proposed_version = Some(proposed.clone());
                        if proposed != LEGACY_VERSION {
                            rewritten_from = Some(proposed.clone());
                            params.insert(
                                "protocolVersion".to_string(),
                                Value::String(LEGACY_VERSION.to_string()),
                            );
                        }
                    }
                }
            }
        }
    }
    if method == INITIALIZE {
        if let Some(info) = object
            .get_mut("params")
            .and_then(|params| params.get_mut("clientInfo"))
        {
            trimmed_client_info |= trim_implementation_info(info);
        }
    }
    if let Some(info) = object
        .get_mut("params")
        .and_then(|params| params.get_mut("_meta"))
        .and_then(|meta| meta.get_mut(META_CLIENT_INFO_KEY))
    {
        trimmed_client_info |= trim_implementation_info(info);
    }
    let Ok(body) = serde_json::to_vec(&Value::Object(object)) else {
        return Plan::Local(rpc_error(
            id.unwrap_or(Value::Null),
            RPC_INTERNAL,
            "request could not be encoded",
            None,
        ));
    };
    Plan::Forward(Forward {
        method,
        modern: modern_version,
        proposed: proposed_version,
        body,
        headers,
        id,
        rewritten_from,
        trimmed_client_info,
    })
}

/// A failure of this CLI (no login, the network, a refresh) or a door refusal that carried no
/// JSON-RPC body, as a JSON-RPC error. The message is ours, plus at most the server's own
/// sentence — control characters already replaced and cut to a bounded length by
/// [`crate::api::refusal`] — never a token, never anything the client sent.
fn error_to_rpc(id: Value, error: &CliError) -> Value {
    let code = match error.kind {
        Kind::LoginRequired => RPC_LOGIN_REQUIRED,
        Kind::Forbidden => RPC_NOT_ALLOWED,
        Kind::NotFound => RPC_NOT_FOUND,
        Kind::RateLimited => RPC_RATE_LIMITED,
        _ => RPC_INTERNAL,
    };
    let data = error
        .retry_after_seconds
        .map(|seconds| json!({ "retryAfterSeconds": seconds }));
    rpc_error(id, code, &error.message, data)
}

/// Put a 2026-07-28 result that the door wrote in its own shape into the specification's.
///
/// Older doors repeated the method in `resultType`. The current door says `complete` but
/// still includes the compatibility `cache` and, on discovery, `protocolVersion` and
/// `serverInfo`. Normalize both shapes, leaving legacy and already normalized results alone.
fn to_specification(forward: &Forward, result: &mut Map<String, Value>) {
    let kind = result.get("resultType").and_then(Value::as_str);
    if forward.modern.is_none()
        || !(kind == Some(&forward.method)
            || (kind == Some("complete") && result.contains_key("cache")))
    {
        return;
    }
    result.insert("resultType".into(), json!("complete"));
    let cache = result.remove("cache").unwrap_or_default();
    if forward.method == "tools/call" {
        return;
    }
    let seconds = cache["ttlSeconds"].as_u64().unwrap_or(0);
    result
        .entry("ttlMs")
        .or_insert_with(|| json!(seconds.saturating_mul(1000)));
    let scope = cache["scope"].as_str().unwrap_or("private");
    result.entry("cacheScope").or_insert_with(|| json!(scope));
    if forward.method == DISCOVER {
        // One command line serves every folder, and what it answers is this folder's: never kept.
        result.insert("ttlMs".into(), json!(0));
        if let Some(version) = result.remove("protocolVersion") {
            result
                .entry("supportedVersions")
                .or_insert_with(|| json!([version]));
        }
        if let Some(info) = result.remove("serverInfo") {
            if let Some(meta) = result
                .entry("_meta")
                .or_insert_with(|| json!({}))
                .as_object_mut()
            {
                meta.entry(META_SERVER_INFO_KEY).or_insert(info);
            }
        }
    }
}

/// The door's answer as the client gets it: in the specification's shape, and with `opened_in` said
/// first in the handshake.
fn finish(forward: &Forward, mut response: Value, opened_in: Option<&str>) -> Value {
    if let Some(Value::Object(result)) = response.get_mut("result") {
        to_specification(forward, result);
        if let (Some(line), INITIALIZE | DISCOVER) = (opened_in, forward.method.as_str()) {
            let words = match result.get("instructions").and_then(Value::as_str) {
                Some(theirs) => format!("{line}\n\n{theirs}"),
                None => line.to_string(),
            };
            result.insert("instructions".into(), Value::String(words));
        }
    }
    response
}

/// Said in the handshake of an attached folder (D35): the tool, not this process, knows which repository it is
/// working in, so it is told which one this connection is for.
fn opened_in(folder: &str) -> String {
    format!(
        "이 연결은 「{folder}」에서 열렸어요. 지금 일하는 저장소가 여기가 아니면 업무를 가져가지 마세요."
    )
}

/// The answers of a server that has nothing to offer here: no tools, no words of its own.
fn quiet(forward: &Forward) -> Option<Value> {
    let id = forward.id.clone()?;
    let info = json!({ "name": "oort", "version": env!("CARGO_PKG_VERSION") });
    let modern = forward.modern.as_deref();
    let result = match forward.method.as_str() {
        // Nothing here differs between versions, so the client's own is the right one.
        INITIALIZE => json!({
            "protocolVersion": forward.proposed.as_deref().unwrap_or(LEGACY_VERSION),
            "capabilities": {},
            "serverInfo": info,
        }),
        DISCOVER => json!({
            "resultType": "complete",
            "supportedVersions": [modern.unwrap_or(MODERN_VERSION)],
            "capabilities": {},
            "_meta": { META_SERVER_INFO_KEY: info },
            "ttlMs": 0,
            "cacheScope": "private",
        }),
        "ping" if modern.is_none() => json!({}),
        // Asked by a client that does not look at the capabilities first (Codex).
        "tools/list" if modern.is_none() => json!({ "tools": [] }),
        "tools/list" => json!({
            "resultType": "complete",
            "tools": [],
            "ttlMs": 0,
            "cacheScope": "private",
        }),
        _ => {
            return Some(rpc_error(
                id,
                RPC_METHOD_NOT_FOUND,
                "method not found",
                None,
            ))
        }
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

/// What the folder answers, as far as it decides who speaks.
#[derive(Debug, PartialEq)]
enum Found {
    /// Nothing is attached here, or nothing of this tool's.
    Quiet,
    /// Something is attached here and cannot be used.
    Closed(CliError),
    Attached(Box<Row>),
    /// `--anywhere` in an unattached folder.
    Login,
}

impl Found {
    fn of(choice: Choice, args: &McpArgs) -> Found {
        match choice {
            Choice::Attached(row) => Found::Attached(row),
            Choice::Closed(error) => Found::Closed(error),
            Choice::OtherTool(error) if args.anywhere => Found::Closed(error),
            Choice::Unattached if args.anywhere => Found::Login,
            Choice::OtherTool(_) | Choice::Unattached => Found::Quiet,
        }
    }

    /// Is this what was found at the start? The same connection attached once more is; why a folder is closed may change.
    fn is_still(&self, start: &Found) -> bool {
        match (self, start) {
            (Found::Attached(now), Found::Attached(then)) => {
                Row {
                    attached_at_ms: then.attached_at_ms,
                    ..(**now).clone()
                } == **then
            }
            (Found::Closed(_), Found::Closed(_)) => true,
            _ => self == start,
        }
    }
}

/// Who answers in this folder.
enum Speaker {
    /// Nobody: a server without tools.
    Quiet,
    /// Every request is told why not, the handshake first.
    Closed(CliError),
    /// The folder's own connection, and the line its handshake says.
    Attached(Box<Active>, String),
    /// The one login. Not used before the server has said that it is not limited to one project.
    Login { active: Box<Active>, checked: bool },
}

impl Speaker {
    fn of(ctx: &Ctx, found: &Found, name: &str) -> Result<Speaker, CliError> {
        Ok(match found {
            Found::Quiet => Speaker::Quiet,
            Found::Closed(error) => Speaker::Closed(error.clone()),
            Found::Attached(row) => match Active::attached(ctx, row) {
                Ok(active) => Speaker::Attached(Box::new(active), opened_in(name)),
                Err(error) => Speaker::Closed(error),
            },
            Found::Login => Speaker::Login {
                // No login is an exit before the first byte, not a server that answers every call with an
                // error: the client shows our standard error next to "failed to start".
                active: Box::new(Active::resolve(ctx)?),
                checked: false,
            },
        })
    }

    /// What the client gets for one request, `None` for a notification.
    fn answer(&mut self, ctx: &Ctx, forward: &Forward) -> Option<Value> {
        if let Speaker::Login {
            active,
            checked: checked @ false,
        } = self
        {
            match active.refuse_a_projects(ctx) {
                Ok(()) => *checked = true,
                Err(error) if error.code == crate::session::LIMITED_TO_A_PROJECT => {
                    note(&format!("oort mcp: {}", error.message));
                    *self = Speaker::Closed(error);
                }
                // Not known yet: nothing is sent, and the next request asks again.
                Err(error) => return refuse(forward, &error),
            }
        }
        match self {
            Speaker::Quiet => quiet(forward),
            Speaker::Closed(error) => refuse(forward, error),
            Speaker::Attached(active, line) => carry(active, ctx, forward, Some(line)),
            Speaker::Login { active, .. } => carry(active, ctx, forward, None),
        }
    }
}

fn refuse(forward: &Forward, error: &CliError) -> Option<Value> {
    Some(error_to_rpc(forward.id.clone()?, error))
}

/// One `oort mcp`, from the first line to the end of its input (D36).
struct Opened<'a> {
    ctx: &'a Ctx,
    args: &'a McpArgs,
    /// The real path of the folder it was started in. Opened again for every message and never asked for again: a branch
    /// that took the folder away and brought it back brings the connection back too.
    folder: Result<PathBuf, CliError>,
    start: Found,
    /// The folder has answered something else since: this, and nothing else, until the input ends.
    over: Option<CliError>,
    speaker: Speaker,
}

impl Opened<'_> {
    fn here<'a>(ctx: &'a Ctx, args: &'a McpArgs) -> Result<Opened<'a>, CliError> {
        let folder = started_in();
        let Chosen { here, choice } = choose_at(ctx, || folder.clone(), args.tool);
        let name = here.map(|here| here.name()).unwrap_or_default();
        let start = Found::of(choice, args);
        Ok(Opened {
            ctx,
            args,
            folder,
            speaker: Speaker::of(ctx, &start, &name)?,
            start,
            over: None,
        })
    }

    fn answer(&mut self, forward: &Forward) -> Option<Value> {
        if let Some(error) = &self.over {
            return refuse(forward, error);
        }
        let choice = choose_at(self.ctx, || self.folder.clone(), self.args.tool).choice;
        let now = Found::of(choice, self.args);
        if !now.is_still(&self.start) {
            match now {
                // The folder or the list could not be looked at just now. Nothing is sent, and the next one looks again.
                Found::Closed(error) if could_not_look(&error) => return refuse(forward, &error),
                _ => {}
            }
            let error = CliError::new(
                Kind::LoginRequired,
                "attachment_reopen",
                "이 폴더의 연결이 이 도구를 열 때와 달라졌어요. 도구를 새로 열어 주세요. 그때까지 아무것도 보내지 않아요.",
            );
            note(&format!("oort mcp: {}", error.message));
            // What was held goes with it.
            self.speaker = Speaker::Quiet;
            return refuse(forward, self.over.insert(error));
        }
        if let Found::Closed(error) = now {
            self.speaker = Speaker::Closed(error);
        }
        self.speaker.answer(self.ctx, forward)
    }
}

/// An error about looking, and not about what was seen.
fn could_not_look(error: &CliError) -> bool {
    [FOLDER_UNREADABLE, LIST_UNREADABLE, LIST_NEWER].contains(&error.code.as_str())
}

/// Send one message to the door and give back what the client gets.
fn carry(
    active: &mut Active,
    ctx: &Ctx,
    forward: &Forward,
    opened_in: Option<&str>,
) -> Option<Value> {
    let url = active.api().url(&Route::Mcp.fill("", None, None));
    let sent = active.send(ctx, &|api, token| {
        let mut request = api
            .client()
            .post(&url)
            .bearer_auth(token.expose())
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "application/json, text/event-stream");
        for (name, value) in &forward.headers {
            request = request.header(*name, value);
        }
        request.body(forward.body.clone())
    });
    match (sent, &forward.id) {
        (Ok(reply), _) => {
            answer(forward, &reply).map(|response| finish(forward, response, opened_in))
        }
        (Err(error), Some(id)) => Some(error_to_rpc(id.clone(), &error)),
        (Err(error), None) => {
            note(&format!(
                "oort mcp: 알림을 보내지 못했어요({}).",
                error.code
            ));
            None
        }
    }
}

/// What goes back to the client for the door's answer, if anything.
pub fn answer(forward: &Forward, reply: &Reply) -> Option<Value> {
    // A notification is never answered, whatever the door said; a request always is, or its
    // client would wait for ever.
    let id = forward.id.clone()?;
    if let Ok(Value::Object(object)) = serde_json::from_slice::<Value>(&reply.body) {
        let is_response = object.get("jsonrpc").and_then(Value::as_str) == Some("2.0")
            && (object.contains_key("result") || object.contains_key("error"));
        if is_response {
            return Some(Value::Object(object));
        }
    }
    if (200..300).contains(&reply.status) {
        return Some(rpc_error(
            id,
            RPC_INTERNAL,
            "서버 응답을 읽을 수 없어요.",
            None,
        ));
    }
    Some(error_to_rpc(id, &refusal(reply)))
}

/// One bounded line.
#[derive(Debug, PartialEq)]
pub enum Line {
    Eof,
    TooLong,
    Text(String),
}

pub fn read_line<R: BufRead>(reader: &mut R, max: usize) -> std::io::Result<Line> {
    let mut buffer: Vec<u8> = Vec::new();
    let mut too_long = false;
    let mut saw_anything = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if !saw_anything {
                return Ok(Line::Eof);
            }
            break;
        }
        saw_anything = true;
        let (chunk, done) = match available.iter().position(|byte| *byte == b'\n') {
            Some(position) => (&available[..position], Some(position + 1)),
            None => (available, None),
        };
        if !too_long {
            if buffer.len() + chunk.len() > max {
                too_long = true;
                buffer.clear();
            } else {
                buffer.extend_from_slice(chunk);
            }
        }
        let consumed = done.unwrap_or(available.len());
        reader.consume(consumed);
        if done.is_some() {
            break;
        }
    }
    if too_long {
        return Ok(Line::TooLong);
    }
    while buffer.last() == Some(&b'\r') {
        buffer.pop();
    }
    Ok(Line::Text(String::from_utf8_lossy(&buffer).into_owned()))
}

fn write_json(value: &Value) -> std::io::Result<()> {
    let stdout = std::io::stdout();
    let mut handle = stdout.lock();
    let mut line = serde_json::to_vec(value).map_err(std::io::Error::other)?;
    line.push(b'\n');
    handle.write_all(&line)?;
    handle.flush()
}

pub fn serve(ctx: &Ctx, args: &McpArgs) -> Result<(), CliError> {
    let mut opened = Opened::here(ctx, args)?;
    if let Speaker::Closed(error) = &opened.speaker {
        note(&format!("oort mcp: {}", error.message));
    }
    let stdin = std::io::stdin();
    let mut input = stdin.lock();
    let mut said_client_info = false;
    loop {
        let line = match read_line(&mut input, MAX_EXPRESSION_LINE_BYTES) {
            Ok(Line::Eof) => return Ok(()),
            Ok(Line::Text(text))
                if text.len() > MAX_LINE_BYTES && !is_expression_create_proposal(&text) =>
            {
                let response = rpc_error(
                    Value::Null,
                    RPC_INVALID_REQUEST,
                    "request is too large",
                    None,
                );
                if write_json(&response).is_err() {
                    return Ok(());
                }
                continue;
            }
            Ok(Line::TooLong) => {
                let response = rpc_error(
                    Value::Null,
                    RPC_INVALID_REQUEST,
                    "request is too large",
                    None,
                );
                if write_json(&response).is_err() {
                    return Ok(());
                }
                continue;
            }
            Ok(Line::Text(text)) => text,
            Err(_) => return Ok(()),
        };
        if line.trim().is_empty() {
            continue;
        }
        let response = match plan(&line) {
            Plan::Ignore => None,
            Plan::Local(response) => Some(response),
            Plan::Forward(forward) => {
                let speaker = &opened.speaker;
                let sends = matches!(speaker, Speaker::Attached(..) | Speaker::Login { .. });
                if sends && forward.trimmed_client_info && !said_client_info {
                    said_client_info = true;
                    note("oort mcp: clientInfo는 name·title·version만 보내요(서버가 그 밖의 필드를 받지 않아요).");
                }
                if let (true, Some(proposed)) = (sends, &forward.rewritten_from) {
                    note(&format!(
                        "oort mcp: initialize의 protocolVersion {}을 {LEGACY_VERSION}으로 맞춰 보내요.",
                        sanitize(proposed)
                    ));
                }
                opened.answer(&forward)
            }
        };
        if let Some(response) = response {
            if write_json(&response).is_err() {
                return Ok(());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;

    fn forward(line: &str) -> Forward {
        match plan(line) {
            Plan::Forward(forward) => forward,
            other => panic!("expected a forward, got {other:?}"),
        }
    }

    fn header<'a>(forward: &'a Forward, name: &str) -> Option<&'a str> {
        forward
            .headers
            .iter()
            .find(|(candidate, _)| candidate.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    fn body(forward: &Forward) -> Value {
        serde_json::from_slice(&forward.body).expect("a JSON body")
    }

    #[test]
    fn a_legacy_initialize_is_proposed_as_the_one_version_the_door_speaks() {
        let line = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"c","version":"1"}}}"#;
        let sent = forward(line);
        assert_eq!(body(&sent)["params"]["protocolVersion"], LEGACY_VERSION);
        assert_eq!(sent.rewritten_from.as_deref(), Some("2025-06-18"));
        assert_eq!(header(&sent, "MCP-Protocol-Version"), Some(LEGACY_VERSION));
        assert_eq!(
            header(&sent, "Mcp-Method"),
            None,
            "no mirror headers in the legacy era"
        );
        // everything else of the request is the client's, untouched
        assert_eq!(body(&sent)["params"]["clientInfo"]["name"], "c");
        assert_eq!(body(&sent)["id"], 1);

        let already = forward(
            r#"{"jsonrpc":"2.0","id":"a","method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"c","version":"1"}}}"#,
        );
        assert_eq!(already.rewritten_from, None);
    }

    #[test]
    fn a_real_clients_client_info_is_cut_to_the_three_keys_the_door_reads() {
        // The shape Claude Code 2.1.312 sent (captured against the real door): the specification's
        // `description` and `websiteUrl` are more than the door's closed check lets through.
        let info = r#"{"name":"claude-code","title":"Claude Code","version":"2.1.312","description":"Anthropic's agentic coding tool","websiteUrl":"https://claude.com/claude-code","icons":[]}"#;
        let legacy = forward(&format!(
            r#"{{"jsonrpc":"2.0","id":0,"method":"initialize","params":{{"protocolVersion":"2025-11-25","capabilities":{{}},"clientInfo":{info}}}}}"#
        ));
        assert_eq!(
            body(&legacy)["params"]["clientInfo"],
            json!({"name":"claude-code","title":"Claude Code","version":"2.1.312"})
        );
        assert!(legacy.trimmed_client_info);
        assert_eq!(
            body(&legacy)["params"]["capabilities"],
            json!({}),
            "nothing else of the request changes"
        );

        let modern = forward(&format!(
            r#"{{"jsonrpc":"2.0","id":"p","method":"server/discover","params":{{"_meta":{{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{info},"io.modelcontextprotocol/clientCapabilities":{{"roots":{{}}}}}}}}}}"#
        ));
        let meta = &body(&modern)["params"]["_meta"];
        assert_eq!(
            meta["io.modelcontextprotocol/clientInfo"],
            json!({"name":"claude-code","title":"Claude Code","version":"2.1.312"})
        );
        assert_eq!(
            meta["io.modelcontextprotocol/clientCapabilities"],
            json!({"roots":{}})
        );
        assert!(modern.trimmed_client_info);

        // a clientInfo the door already accepts is not touched, and is not reported as touched
        let plain = forward(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"inspector-cli","version":"2.12.0"}}}"#,
        );
        assert_eq!(
            body(&plain)["params"]["clientInfo"],
            json!({"name":"inspector-cli","version":"2.12.0"})
        );
        assert!(!plain.trimmed_client_info);

        // the door's bounds and its two required keys
        let odd = forward(&format!(
            r#"{{"jsonrpc":"2.0","id":2,"method":"initialize","params":{{"protocolVersion":"2025-11-25","capabilities":{{}},"clientInfo":{{"name":"{}","version":""}}}}}}"#,
            "n".repeat(300)
        ));
        let cut = &body(&odd)["params"]["clientInfo"];
        assert_eq!(
            cut["name"].as_str().map(|name| name.chars().count()),
            Some(128)
        );
        assert_eq!(cut["version"], "0");
    }

    #[test]
    fn every_later_legacy_request_carries_the_version_header_and_no_mirror_headers() {
        for line in [
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#,
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"oort_me_whoami","arguments":{}}}"#,
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            r#"{"jsonrpc":"2.0","id":4,"method":"ping"}"#,
        ] {
            let sent = forward(line);
            assert_eq!(
                header(&sent, "MCP-Protocol-Version"),
                Some(LEGACY_VERSION),
                "{line}"
            );
            assert_eq!(header(&sent, "Mcp-Method"), None, "{line}");
            assert_eq!(header(&sent, "Mcp-Name"), None, "{line}");
        }
    }

    #[test]
    fn a_modern_request_keeps_its_era_and_gets_its_mirror_headers() {
        let call = forward(
            r#"{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"oort_me_read","arguments":{"channelId":"c"},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}"#,
        );
        assert_eq!(header(&call, "MCP-Protocol-Version"), Some("2026-07-28"));
        assert_eq!(header(&call, "Mcp-Method"), Some("tools/call"));
        assert_eq!(header(&call, "Mcp-Name"), Some("oort_me_read"));
        assert_eq!(call.rewritten_from, None);
        let list = forward(
            r#"{"jsonrpc":"2.0","id":10,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}"#,
        );
        assert_eq!(header(&list, "Mcp-Method"), Some("tools/list"));
        assert_eq!(header(&list, "Mcp-Name"), None);
    }

    #[test]
    fn a_notification_has_no_id_and_so_nothing_is_ever_answered() {
        let sent = forward(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#);
        assert_eq!(sent.id, None);
        let accepted = Reply {
            status: 202,
            retry_after_seconds: None,
            body: Vec::new(),
        };
        assert_eq!(answer(&sent, &accepted), None);
        // even a body-bearing failure of a notification is not forwarded to the client
        let failed = Reply {
            status: 500,
            retry_after_seconds: None,
            body: b"oops".to_vec(),
        };
        assert_eq!(answer(&sent, &failed), None);
    }

    #[test]
    fn lines_that_are_not_requests_are_not_forwarded() {
        match plan("not json") {
            Plan::Local(response) => {
                assert_eq!(response["error"]["code"], RPC_PARSE_ERROR);
                assert_eq!(response["id"], Value::Null);
            }
            other => panic!("{other:?}"),
        }
        // a response from the client (we never asked anything), and an object with no method
        assert_eq!(
            plan(r#"{"jsonrpc":"2.0","id":1,"result":{}}"#),
            Plan::Ignore
        );
        assert_eq!(plan(r#"{"hello":1}"#), Plan::Ignore);
    }

    fn request(id: i64) -> Forward {
        forward(&format!(
            r#"{{"jsonrpc":"2.0","id":{id},"method":"tools/list"}}"#
        ))
    }

    #[test]
    fn the_doors_json_rpc_answers_pass_through_whatever_the_http_status() {
        let ok = Reply {
            status: 200,
            retry_after_seconds: None,
            body: br#"{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}"#.to_vec(),
        };
        assert_eq!(
            answer(&request(1), &ok),
            Some(json!({"jsonrpc":"2.0","id":1,"result":{"tools":[]}}))
        );
        let missing = Reply {
            status: 400,
            retry_after_seconds: None,
            body:
                br#"{"jsonrpc":"2.0","id":2,"error":{"code":-32601,"message":"method not found"}}"#
                    .to_vec(),
        };
        let passed = answer(&request(2), &missing).expect("passed through");
        assert_eq!(passed["error"]["code"], -32601);
        let limited = Reply {
            status: 429,
            retry_after_seconds: Some(9),
            body: br#"{"jsonrpc":"2.0","id":3,"error":{"code":-32029,"message":"rate limit exceeded"}}"#.to_vec(),
        };
        assert_eq!(
            answer(&request(3), &limited).expect("passed")["error"]["code"],
            -32029
        );
    }

    #[test]
    fn a_failure_without_a_json_rpc_body_becomes_a_bounded_printable_error() {
        // The server's own words may be anything, escape sequences and a flood included; what
        // reaches the client's model is one sentence of printable text of bounded length.
        let wire = format!("SERVERSAYS\u{1b}[2J\u{7}{}", "x".repeat(5000));
        for (status, expected_code) in [
            (401, RPC_LOGIN_REQUIRED),
            (403, RPC_NOT_ALLOWED),
            (429, RPC_RATE_LIMITED),
            (502, RPC_INTERNAL),
        ] {
            let reply = Reply {
                status,
                retry_after_seconds: (status == 429).then_some(4),
                body: json!({ "error": { "message": wire, "code": "dev_scope_denied" } })
                    .to_string()
                    .into_bytes(),
            };
            let response = answer(&request(7), &reply).expect("an error response");
            assert_eq!(response["id"], 7);
            assert_eq!(response["error"]["code"], expected_code, "{status}");
            let message = response["error"]["message"].as_str().expect("a message");
            assert!(
                !message.chars().any(char::is_control),
                "{status}: {message:?}"
            );
            assert!(
                message.chars().count() < 400,
                "{status}: {} chars",
                message.chars().count()
            );
        }
        // an empty-bodied 429 is still an answer for a request, with the wait carried as data
        let limited = Reply {
            status: 429,
            retry_after_seconds: Some(4),
            body: Vec::new(),
        };
        let response = answer(&request(8), &limited).expect("a request is always answered");
        assert_eq!(response["error"]["code"], RPC_RATE_LIMITED);
        assert_eq!(response["error"]["data"]["retryAfterSeconds"], 4);
        // and so is a success with nothing in it: the client must not wait for ever
        let empty = Reply {
            status: 200,
            retry_after_seconds: None,
            body: Vec::new(),
        };
        assert_eq!(
            answer(&request(9), &empty).expect("answered")["error"]["code"],
            RPC_INTERNAL
        );
    }

    #[test]
    fn a_line_is_read_up_to_a_bound_and_the_overlong_one_is_skipped_whole() {
        let mut input = Cursor::new(b"first\r\nsecond\n".to_vec());
        assert_eq!(
            read_line(&mut input, 64).unwrap(),
            Line::Text("first".into())
        );
        assert_eq!(
            read_line(&mut input, 64).unwrap(),
            Line::Text("second".into())
        );
        assert_eq!(read_line(&mut input, 64).unwrap(), Line::Eof);

        let mut long = vec![b'a'; 100];
        long.push(b'\n');
        long.extend_from_slice(b"after\n");
        let mut input = Cursor::new(long);
        assert_eq!(read_line(&mut input, 64).unwrap(), Line::TooLong);
        assert_eq!(
            read_line(&mut input, 64).unwrap(),
            Line::Text("after".into()),
            "the next line is intact"
        );

        let mut input = Cursor::new(b"no newline at the end".to_vec());
        assert_eq!(
            read_line(&mut input, 64).unwrap(),
            Line::Text("no newline at the end".into())
        );
        assert_eq!(read_line(&mut input, 64).unwrap(), Line::Eof);
    }
}
